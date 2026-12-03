import * as Sentry from "@sentry/nextjs";
import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import LinkedIn from "next-auth/providers/linkedin";
import ResendProvider from "next-auth/providers/resend";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { getTranslations } from "next-intl/server";
import { prisma } from "@/infrastructure/db/prisma";
import { createSafeResend } from "@/lib/email/safe-resend";
import { MagicLinkEmail } from "@/infrastructure/services/email/templates/magic-link";
import { isUploadedUrl } from "@/lib/blob";
import { prismaUserRepository } from "@/infrastructure/repositories/prisma-user-repository";
import { detectLocaleForMagicLink } from "@/lib/auth/magic-link-url";
import { classifyAuthError, resolveAuthErrorCode } from "@/lib/auth/error-kinds";
import { getRequestObservability } from "@/lib/auth/request-observability";
import { after } from "next/server";
import { captureServerEvent, getPosthogDistinctId } from "@/lib/posthog-server";
import { resolveBlockedSignInDistinctId } from "@/lib/auth/blocked-sign-in";
import { createReusableVerificationToken } from "@/infrastructure/auth/reusable-verification-token";
import {
  checkBlockedSignIn,
  type BlockMatch,
} from "@/infrastructure/auth/dynamic-blocklist";
import {
  extractDomain,
  isDisposableEmailDomain,
} from "@/lib/email/disposable-domains";
import {
  blockKnownBotSignature,
  recordDirectMagicLinkRequest,
} from "@/infrastructure/security/bot-protection";
import { isFromSignInForm } from "@/infrastructure/auth/sign-in-form-origin";

// Validité du magic link. On le rend volontairement court (vs 24h par défaut
// Auth.js) parce que le token est désormais réutilisable pendant cette fenêtre,
// pour absorber le prefetch des scanners email corporate (Defender, Mimecast…)
// sans bloquer l'utilisateur humain qui cliquera ensuite. Cf. spec
// /spec/magic-link-reusable-token.md.
const MAGIC_LINK_MAX_AGE_SECONDS = 60 * 15;

// Fenêtre pendant laquelle un User est considéré "nouveau" dans le session
// callback. Dérivée de MAGIC_LINK_MAX_AGE_SECONDS : si un scanner email crée
// le User à T+0 et que l'humain clique près de l'expiration, il faut que
// isNewUser reste vrai jusqu'à la fin de la fenêtre de validité du token.
const NEW_USER_WINDOW_MS = MAGIC_LINK_MAX_AGE_SECONDS * 1000;

// Adapter custom : on garde toutes les méthodes standard du PrismaAdapter
// (createUser, getUserByEmail, etc.) et on override uniquement
// useVerificationToken pour rendre le magic link réutilisable pendant sa
// fenêtre de validité (cf. createReusableVerificationToken).
const basePrismaAdapter = PrismaAdapter(prisma);
const adapter: typeof basePrismaAdapter = {
  ...basePrismaAdapter,
  useVerificationToken: createReusableVerificationToken(prisma),
};

/** Raison d'un rejet de sign-in journalisé (blocklist + domaine jetable). */
type RejectReason = BlockMatch | "disposable";

/**
 * Journalise un rejet de sign-in dans Sentry AVANT le `return false` du callback.
 *
 * Le `return false` lève un AccessDenied anonyme (le hook logger.error ne reçoit
 * que l'Error, sans identité) ; on capte donc ICI qui est rejeté et pourquoi.
 * L'identité va dans le titre (domaine) et les tags (email complet, raison,
 * provider) car ce sont les seuls champs que les notifs Sentry email/Slack
 * affichent, ce qui évite d'aller fouiller les logs.
 *
 * - Niveau warning : déclenche la règle « new issue » (notif) sans high-priority.
 * - `context: auth` : conservé par le beforeSend.
 * - fingerprint borné à (raison, domaine) : un scanner faisant tourner les
 *   adresses ne crée qu'UNE issue par domaine, pas une avalanche de notifs ;
 *   l'AccessDenied doublon, lui, est dropé par le beforeSend.
 */
async function reportRejectedSignIn(
  reason: RejectReason,
  identity: {
    email?: string | null;
    oauthId?: string | null;
    provider?: string | null;
  }
) {
  // Domaine normalisé (minuscules, sans point FQDN) : sinon « Evil.COM » et
  // « evil.com » fingerprinteraient en 2 issues distinctes => avalanche.
  const emailDomain =
    (identity.email ? extractDomain(identity.email) : null) ?? "unknown";
  const observability = await getRequestObservability();
  Sentry.captureMessage(`auth: connexion bloquée [${reason}] ${emailDomain}`, {
    level: "warning",
    fingerprint: ["auth-sign-in-blocked", reason, emailDomain],
    tags: {
      context: "auth",
      auth_event: "sign_in_blocked",
      blocked_reason: reason,
      email_domain: emailDomain,
      provider: identity.provider ?? "unknown",
      blocked_email: identity.email ?? "unknown",
    },
    extra: {
      provider_account_id: identity.oauthId ?? null,
      ...observability,
    },
  });

  // Miroir analytics du warning Sentry : le warning sert à l'ALERTE, cet event
  // PostHog sert à la MESURE (volume de rejets, géo/parcours qui a précédé).
  // Capté côté serveur pour couvrir aussi les hits directs sur l'endpoint (bots
  // qui ne passent pas par le formulaire). `after` pour qu'il parte après la
  // réponse malgré l'AccessDenied. Minimisation PII : seulement domaine + raison
  // (pas l'email complet ni l'oauthId, qui restent dans Sentry pour l'alerte).
  // Best-effort : ne doit JAMAIS casser le sign-in.
  try {
    const distinctId = await getPosthogDistinctId();
    after(() =>
      captureServerEvent(
        resolveBlockedSignInDistinctId(distinctId, emailDomain),
        "sign_in_blocked",
        {
          blocked_reason: reason,
          email_domain: emailDomain,
          provider: identity.provider ?? "unknown",
          ...observability,
        }
      )
    );
  } catch (error) {
    Sentry.captureException(error);
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  debug: process.env.NODE_ENV !== "production",
  // Nécessaire sur Vercel (preview + prod) : fait confiance au header X-Forwarded-Host
  // du proxy Vercel, ce qui évite l'erreur "UntrustedHost" sur les URLs preview dynamiques.
  trustHost: true,
  adapter,
  providers: [
    // allowDangerousEmailAccountLinking : si un User existe déjà avec le même email
    // (créé via magic link ou autre provider), Auth.js linke automatiquement le
    // compte OAuth au lieu de jeter `OAuthAccountNotLinked`. Sans cette flag,
    // l'utilisateur reste bloqué silencieusement sur /auth/sign-in?error=... sans
    // feedback. Risque : un attaquant qui contrôlerait un compte OAuth avec un
    // email primaire correspondant à un User existant pourrait usurper. Mitigé
    // pour Google (email_verified=true requis via OIDC) et pour GitHub (verif
    // email obligatoire avant de marquer une adresse comme primary). LinkedIn
    // est OIDC et renvoie également email_verified : même mitigation que Google.
    //
    // issuer : GitHub renvoie désormais `iss=https://github.com/login/oauth` au
    // callback (RFC 9207). @auth/core < 0.41.3 ne déclare pas d'issuer pour
    // GitHub et compare ce paramètre à son fallback `https://authjs.dev` =>
    // rejet (CallbackRouteError / OAUTH_INVALID_RESPONSE). Même valeur que le
    // fix upstream de @auth/core 0.41.3. À retirer quand @auth/core >= 0.41.3 :
    // sinon notre valeur reste prioritaire sur celle d'Auth.js.
    GitHub({
      issuer: "https://github.com/login/oauth",
      allowDangerousEmailAccountLinking: true,
    }),
    Google({ allowDangerousEmailAccountLinking: true }),
    LinkedIn({ allowDangerousEmailAccountLinking: true }),
    ResendProvider({
      apiKey: process.env.AUTH_RESEND_KEY,
      from: process.env.EMAIL_FROM ?? "onboarding@resend.dev",
      maxAge: MAGIC_LINK_MAX_AGE_SECONDS,
      async sendVerificationRequest({ identifier, url, request }) {
        const resend = createSafeResend(process.env.AUTH_RESEND_KEY);
        const from = process.env.EMAIL_FROM ?? "onboarding@resend.dev";
        const baseUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";

        // La locale du mail est lue depuis le `callbackUrl` de l'URL Auth.js
        // en priorité (parcours produit), avec repli cookie/header. C'est plus
        // fiable que le seul cookie NEXT_LOCALE qui n'est pas toujours set par
        // next-intl quand on est sur la locale par défaut.
        const locale = detectLocaleForMagicLink(url, request);
        const t = await getTranslations({ locale, namespace: "Email.magicLink" });

        const { error } = await resend.emails.send({
          from,
          to: identifier,
          subject: t("subject"),
          react: MagicLinkEmail({
            url,
            baseUrl,
            strings: {
              preview: t("preview"),
              heading: t("heading"),
              bodyText: t("bodyText"),
              ctaLabel: t("ctaLabel"),
              expiryText: t("expiryText"),
              securityText: t("securityText"),
              footer: t("footer"),
            },
          }),
        });

        if (error) {
          Sentry.captureException(error, {
            tags: { context: "magic_link" },
            extra: {
              email_domain: identifier.split("@")[1] ?? "unknown",
              resend_message: error.message,
              resend_name: error.name,
            },
          });
          throw new Error(`[AUTH] Magic link email failed: ${error.message}`);
        }
      },
    }),
  ],
  pages: {
    signIn: "/auth/sign-in",
    verifyRequest: "/auth/verify-request",
    error: "/auth/error",
  },
  logger: {
    async error(error) {
      console.error("[AUTH ERROR]", error);
      // `error.name` est minifié dans le bundle de prod (« AccessDenied » -> « v »),
      // ce qui faisait classer des rejets blocklist ATTENDUS en « unexpected »
      // (fausses alertes error-level). resolveAuthErrorCode récupère le code
      // canonique depuis le message @auth/core en priorité, repli sur error.name.
      // resolveAuthErrorCode rend un code DÉJÀ borné : le code @auth/core extrait
      // du message (set fini du framework, ex. « adaptererror » = panne DB) ou,
      // à défaut, error.name normalisé (« v » minifié -> « Unknown »). On le pose
      // tel quel : le re-normaliser écraserait les vraies pannes infra sous
      // « Unknown » et les rendrait intriables.
      const code = resolveAuthErrorCode(error);
      const kind = classifyAuthError(code);
      // Les erreurs "attendues dans le flow utilisateur" (token expiré,
      // prefetch scanner, refus OAuth) restent capturées mais en niveau
      // warning pour ne pas spammer les alertes high-priority.
      Sentry.captureException(error, {
        level: kind === "expected_user_flow" ? "warning" : "error",
        tags: {
          context: "auth",
          error_code: code,
          auth_error_kind: kind,
        },
        // Le user-agent distingue un token expiré détonné par un scanner
        // email d'un vrai clic humain tardif (incident réseau d'administration).
        // raw_error_name = nom brut (souvent minifié) gardé pour le débogage.
        extra: {
          raw_error_name: error?.name ?? null,
          ...(await getRequestObservability()),
        },
      });
    },
    async warn(code) {
      console.warn("[AUTH WARN]", code);
      Sentry.captureMessage(`auth:${code}`, {
        level: "warning",
        tags: {
          context: "auth",
          error_code: code,
          auth_error_kind: classifyAuthError(code),
        },
        extra: await getRequestObservability(),
      });
    },
  },
  events: {
    // Trace serveur de chaque sign-in réussi, avec user-agent : permet de
    // distinguer un clic humain d'une détonation de scanner email (incident
    // réseau d'administration — Users fantômes créés 6s après l'envoi du lien).
    // Chaque clic sur un magic link réutilisable apparaît ici. Canal PostHog
    // (pas Sentry) : c'est de la télémétrie steady-state, pas une anomalie.
    async signIn({ user, account, isNewUser }) {
      const requestContext = await getRequestObservability();
      void captureServerEvent(user.id ?? user.email ?? "unknown", "auth_sign_in", {
        ...requestContext,
        provider: account?.provider ?? "unknown",
        is_new_user: isNewUser ?? false,
        // extractDomain (normalisé) et non split('@') : cohérence avec l'event
        // sign_in_blocked pour que les breakdowns/funnels croisés par domaine
        // matchent (sinon « Gmail.com » ≠ « gmail.com » entre les deux events).
        email_domain: (user.email ? extractDomain(user.email) : null) ?? "unknown",
        // Renseigne l'email/nom sur la person dès le serveur : si le client
        // PostHog est bloqué (ad-blocker, ITP), la person reste retrouvable
        // par email au lieu de devenir un profil anonyme introuvable.
        $set: {
          ...(user.email ? { email: user.email } : {}),
          ...(user.name ? { name: user.name } : {}),
        },
      });
    },
  },
  callbacks: {
    async signIn({ user, account, profile, email }) {
      // Demande d'envoi du lien qui ne vient pas de notre formulaire = appel
      // direct de `/api/auth/signin/resend`, que l'application n'utilise jamais
      // (cf. sign-in-form-origin.ts). En tête : contrôle sans IO, et un appel
      // direct ne doit déclencher aucune autre journalisation (alerte Sentry par
      // domaine jetable, notamment). `verificationRequest` ne vaut true qu'à la
      // demande d'envoi : le clic sur le lien (callback) n'est jamais concerné.
      if (
        account?.provider === "resend" &&
        email?.verificationRequest &&
        !isFromSignInForm()
      ) {
        await recordDirectMagicLinkRequest({ email: user.email ?? undefined });
        return false;
      }

      // Anti-abus : refuse la connexion des acteurs malveillants connus
      // (identité OAuth ou email blocklistés).
      const blockMatch = await checkBlockedSignIn(
        user.email,
        account?.providerAccountId
      );
      if (blockMatch) {
        await reportRejectedSignIn(blockMatch, {
          email: user.email,
          oauthId: account?.providerAccountId,
          provider: account?.provider,
        });
        return false;
      }

      // Domaines jetables : pour le magic link, ce callback s'exécute AVANT la
      // génération du token et l'envoi (cf. @auth/core sendToken). Un `return
      // false` ici devient un AccessDenied propre (pas de token orphelin, erreur
      // classée "expected" côté Sentry). Doublon voulu du contrôle de la server
      // action, au plus près de l'envoi.
      if (
        account?.provider === "resend" &&
        user.email &&
        isDisposableEmailDomain(user.email)
      ) {
        await reportRejectedSignIn("disposable", {
          email: user.email,
          provider: account.provider,
        });
        return false;
      }

      // Signature de robot connue : doublon voulu du contrôle de la server action
      // (evaluateBotSignIn), au plus près de l'envoi. Journalisée en
      // `bot_detected` (PostHog) et non via reportRejectedSignIn, dont l'alerte
      // Sentry par domaine ferait une avalanche face à un robot qui change
      // d'adresse à chaque requête.
      if (
        account?.provider === "resend" &&
        (await blockKnownBotSignature({
          provider: "resend",
          email: user.email ?? undefined,
        }))
      ) {
        return false;
      }

      // Synchro image OAuth — ne doit jamais bloquer le sign-in
      try {
        if (user.id && profile) {
          // profile.image = profil normalisé Auth.js
          // profile.picture = champ brut Google (OIDC)
          // profile.avatar_url = champ brut GitHub
          const rawProfile = profile as Record<string, unknown>;
          const imageUrl =
            (typeof rawProfile.image === "string" ? rawProfile.image : null) ??
            (typeof rawProfile.picture === "string" ? rawProfile.picture : null) ??
            (typeof rawProfile.avatar_url === "string" ? rawProfile.avatar_url : null);

          if (imageUrl) {
            const dbUser = await prisma.user.findUnique({
              where: { id: user.id },
              select: { image: true },
            });
            // Ne pas écraser un avatar uploadé manuellement par l'utilisateur
            if (!isUploadedUrl(dbUser?.image)) {
              await prisma.user.update({
                where: { id: user.id },
                data: { image: imageUrl },
              });
            }
          }
        }
      } catch (err) {
        console.error("[AUTH] OAuth image sync failed (non-blocking):", err);
      }

      // Génération du publicId si absent — non bloquant
      try {
        if (user.id) {
          const dbUser = await prisma.user.findUnique({
            where: { id: user.id },
            select: { publicId: true, firstName: true, lastName: true },
          });
          if (dbUser && !dbUser.publicId) {
            await prismaUserRepository.ensurePublicId(
              user.id,
              dbUser.firstName,
              dbUser.lastName
            );
          }
        }
      } catch (err) {
        console.error("[AUTH] publicId generation failed (non-blocking):", err);
        Sentry.captureException(err, { tags: { context: "publicId_generation" } });
      }

      return true;
    },
    session({ session, user }) {
      session.user.id = user.id;
      const dbUser = user as unknown as {
        onboardingCompleted: boolean;
        role: "USER" | "ADMIN";
        dashboardMode: "PARTICIPANT" | "ORGANIZER" | null;
        preferredLocale: string | null;
        createdAt: Date;
      };
      session.user.onboardingCompleted = dbUser.onboardingCompleted;
      session.user.role = dbUser.role;
      session.user.dashboardMode = dbUser.dashboardMode ?? null;
      session.user.preferredLocale = dbUser.preferredLocale ?? null;
      session.user.createdAt = new Date(dbUser.createdAt).getTime();
      const ageMs = Date.now() - new Date(dbUser.createdAt).getTime();
      session.user.isNewUser = ageMs < NEW_USER_WINDOW_MS;
      return session;
    },
  },
});
