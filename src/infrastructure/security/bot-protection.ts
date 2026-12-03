import * as Sentry from "@sentry/nextjs";
import { checkBotId } from "botid/server";
import { after } from "next/server";
import { getLocale } from "next-intl/server";
import { resolveBlockedSignInDistinctId } from "@/lib/auth/blocked-sign-in";
import { getRequestObservability } from "@/lib/auth/request-observability";
import { captureServerEvent, getPosthogDistinctId } from "@/lib/posthog-server";

/**
 * Vérifie, via Vercel BotID, si la requête en cours est classée comme bot.
 *
 * À appeler au début d'une server action / route handler dont le path est
 * déclaré dans `initBotId({ protect: [...] })` (src/instrumentation-client.ts).
 * Sans cette déclaration côté client, `checkBotId()` échoue.
 *
 * Comportement volontaire :
 * - **Fail-open** : toute erreur (panne BotID, classification indisponible) renvoie
 *   `false`. On ne bloque jamais un humain à cause d'une indisponibilité du service.
 *   Les autres garde-fous (blocklist sign-in, domaines jetables) restent actifs.
 *   L'erreur est remontée à Sentry pour qu'une panne durable (qui neutraliserait
 *   la protection en silence) reste observable.
 * - En local, BotID renvoie toujours `isBot: false` (cf. doc « local development
 *   behavior »), donc le développement et les tests E2E ne sont pas impactés.
 */
export async function isLikelyBot(): Promise<boolean> {
  try {
    const { isBot } = await checkBotId();
    return isBot;
  } catch (error) {
    Sentry.captureException(error);
    return false;
  }
}

/** Provider de connexion à l'origine de la détection BotID. */
export type BotBlockProvider = "google" | "github" | "linkedin" | "resend";

/**
 * Mode d'application de BotID au sign-in, piloté par la variable d'environnement
 * `BOTID_MODE` (modifiable dans Vercel, prise en compte au prochain déploiement) :
 *
 * - `enforce` (défaut) : détecte, journalise **et bloque** le bot.
 * - `observe` : détecte et journalise, mais **laisse passer** — sert à mesurer le
 *   taux de faux positifs en prod sans pénaliser de vrais utilisateurs.
 * - `off` : kill switch de BotID — aucun appel BotID, aucune détection BotID
 *   journalisée.
 *
 * Toute valeur absente ou invalide retombe sur `enforce` (sécurité par défaut).
 * Le mode ne concerne QUE BotID : une signature de robot connue
 * (`hasKnownBotSignature`) est bloquée et journalisée dans tous les modes, `off`
 * compris (décision du 2026-12-02 dans spec/decisions.md).
 */
export type BotIdMode = "enforce" | "observe" | "off";

export function getBotIdMode(): BotIdMode {
  const mode = process.env.BOTID_MODE;
  return mode === "observe" || mode === "off" ? mode : "enforce";
}

/**
 * Signature d'un robot connu : user-agent entouré de guillemets
 * (`"Mozilla/5.0 …"`). Aucun navigateur n'envoie ce format, c'est un défaut de
 * configuration de l'outil d'automatisation. Repéré le 2026-11-28 sur un robot
 * qui fait envoyer des liens magiques à des adresses tierces, jamais vu avant
 * sur 90 jours de trafic. Un humain ne peut pas la porter : le blocage ne
 * dépend donc pas de `BOTID_MODE` (cf. GHSA-8vjq-xhxv-9m5j).
 */
export function hasKnownBotSignature(userAgent: string): boolean {
  return userAgent.startsWith('"');
}

/**
 * Ce qui a classé la requête comme bot, journalisé dans `bot_detected` :
 * - `signature` : signature de robot connue (`hasKnownBotSignature`) ;
 * - `direct_endpoint` : demande de lien magique hors de notre formulaire ;
 * - `botid` : Vercel BotID.
 */
type BotDetector = "signature" | "direct_endpoint" | "botid";

/**
 * Journalise une demande de lien magique refusée parce qu'elle n'est pas
 * passée par notre formulaire (appel direct de `/api/auth/signin/resend`, cf.
 * `sign-in-form-origin.ts`). Le refus lui-même est fait par l'appelant.
 */
export async function recordDirectMagicLinkRequest(input: { email?: string }): Promise<void> {
  await recordBotDetection({
    provider: "resend",
    ...input,
    mode: getBotIdMode(),
    detector: "direct_endpoint",
    blocked: true,
  });
}

/**
 * Refuse une requête qui porte une signature de robot connue : journalise la
 * détection (`bot_detected`, `detector: "signature"`) et renvoie `true` si
 * l'appelant doit bloquer. Deux appelants : `evaluateBotSignIn` (formulaires de
 * connexion) et le callback `signIn` d'Auth.js, qui couvre l'appel direct de
 * l'endpoint `/api/auth/signin/resend` sans passer par le formulaire.
 */
export async function blockKnownBotSignature(input: {
  provider: BotBlockProvider;
  email?: string;
}): Promise<boolean> {
  const { user_agent } = await getRequestObservability();
  if (!hasKnownBotSignature(user_agent)) return false;
  await recordBotDetection({
    ...input,
    mode: getBotIdMode(),
    detector: "signature",
    blocked: true,
  });
  return true;
}

/**
 * Évalue une tentative de sign-in : signature de robot connue, puis BotID selon
 * `BOTID_MODE`.
 *
 * Retourne `shouldBlock` : l'appelant bloque (redirect OAuth / état d'erreur
 * email) seulement si vrai.
 * - Signature connue (`hasKnownBotSignature`) : bloquée dans tous les modes,
 *   sans appel BotID.
 * - BotID : toute détection (modes `enforce` et `observe`) est journalisée ; en
 *   mode `off`, aucun appel BotID n'est fait et rien n'est journalisé.
 */
export async function evaluateBotSignIn(input: {
  provider: BotBlockProvider;
  email?: string;
}): Promise<{ shouldBlock: boolean }> {
  if (await blockKnownBotSignature(input)) return { shouldBlock: true };

  const mode = getBotIdMode();
  if (mode === "off") return { shouldBlock: false };

  if (!(await isLikelyBot())) return { shouldBlock: false };

  const blocked = mode === "enforce";
  await recordBotDetection({ ...input, mode, detector: "botid", blocked });
  return { shouldBlock: blocked };
}

/**
 * Journalise une détection de bot dans PostHog (event `bot_detected`).
 *
 * Objectif : mesurer le taux de détection et distinguer un faux positif récurrent
 * (ex. profil Firefox/Linux mal classé) d'une vraie attaque, sans avoir à
 * corréler à la main les navigations `?error=BotDetected` dans PostHog. La
 * propriété `blocked` distingue un vrai blocage d'une simple observation
 * (`observe`). La propriété `detector` distingue la signature connue de BotID :
 * des détections `botid` qui réapparaissent sur la connexion par email alors
 * que la signature est bloquée indiquent que le robot s'est adapté.
 *
 * - Le contexte (user-agent, referer, locale, `distinct_id` navigateur) est lu
 *   **dans le request context**, avant `after()`, pour rester fiable.
 * - L'envoi réseau est détaché via `after()` : il ne bloque pas la réponse et
 *   survit au `redirect()` qui suit côté OAuth. C'est ce qui évite le bug
 *   fire-and-forget connu (events serveur perdus par intermittence sur Vercel).
 * - Le `distinct_id` du cookie PostHog rattache l'event au parcours client
 *   (la page communauté visitée avant la tentative), rendant l'alerte
 *   directement actionnable.
 */
async function recordBotDetection(input: {
  provider: BotBlockProvider;
  email?: string;
  mode: BotIdMode;
  detector: BotDetector;
  blocked: boolean;
}): Promise<void> {
  // Télémétrie best-effort : ne doit JAMAIS faire échouer le sign-in. La collecte
  // de contexte (notamment getLocale, non protégé en interne contrairement à
  // getRequestObservability/getPosthogDistinctId) est donc entièrement gardée.
  try {
    const [{ user_agent, referer }, locale, distinctId] = await Promise.all([
      getRequestObservability(),
      getLocale(),
      getPosthogDistinctId(),
    ]);

    const emailDomain = input.email ? (input.email.split("@")[1] ?? "unknown") : undefined;
    const properties = {
      provider: input.provider,
      detector: input.detector,
      mode: input.mode,
      blocked: input.blocked,
      locale,
      user_agent,
      referer,
      ...(emailDomain ? { email_domain: emailDomain } : {}),
    };

    // Sans cookie PostHog (robot, appel direct de l'endpoint), on regroupe par
    // domaine comme pour `sign_in_blocked` : jamais l'adresse d'un tiers comme
    // identifiant, et une seule person par domaine quel que soit le volume.
    const eventDistinctId = emailDomain
      ? resolveBlockedSignInDistinctId(distinctId, emailDomain)
      : (distinctId ?? "anonymous_bot");

    after(() => captureServerEvent(eventDistinctId, "bot_detected", properties));
  } catch (error) {
    Sentry.captureException(error);
  }
}
