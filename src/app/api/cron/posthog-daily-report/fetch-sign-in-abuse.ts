import * as Sentry from "@sentry/nextjs";
import { getTranslations } from "next-intl/server";
import { routing } from "@/i18n/routing";
import { prisma } from "@/infrastructure/db/prisma";
import { queryPostHog } from "@/infrastructure/services/audit/posthog-query";
import {
  parisYesterdayWindow,
  parseResendTimestamp,
  type ParisDayWindow,
  type SignInAbuseReport,
} from "./sign-in-abuse";

/**
 * Collecte de l'encadré « Connexion : activité suspecte » (cf. sign-in-abuse.ts).
 *
 * Trois sources, interrogées en parallèle, chacune best-effort : une source qui
 * échoue renvoie `null` (affiché « indisponible »), jamais 0, et ne fait pas
 * échouer le rapport.
 * - Resend : les liens de connexion envoyés hier. C'est la seule trace des
 *   envois (le lien magique n'est pas journalisé ailleurs, et les tokens sont
 *   purgés chaque nuit).
 * - Base : quels destinataires ont un compte, et les comptes créés hier sans
 *   profil complété.
 * - PostHog : les `bot_detected` de la connexion par email, par détecteur.
 */

const RESEND_EMAILS_URL = "https://api.resend.com/emails";
/** 10 pages de 100 : très au-delà d'une journée (plan gratuit = 100 envois/jour). */
const MAX_RESEND_PAGES = 10;
/** Resend limite à 2 requêtes/s. */
const RESEND_PAGE_DELAY_MS = 600;

type ResendEmail = { id: string; to: string[]; subject: string; created_at: string };

export async function fetchSignInAbuseReport(now: Date = new Date()): Promise<SignInAbuseReport> {
  const window = parisYesterdayWindow(now);
  const [magicLinks, unfinishedAccounts, detections] = await Promise.all([
    fetchMagicLinks(window),
    countUnfinishedAccounts(window),
    fetchDetections(window),
  ]);
  return { magicLinks, unfinishedAccounts, detections };
}

const ALL_UNAVAILABLE: SignInAbuseReport = {
  magicLinks: null,
  unfinishedAccounts: null,
  detections: null,
};

/**
 * Délai laissé à l'encadré. Le cron a 60 s (`maxDuration`) pour tout faire, dont
 * ~7-12 s de rejeu du dashboard : au-delà de ce délai, l'encadré s'affiche
 * « données incomplètes » et le rapport part quand même.
 */
export const SIGN_IN_ABUSE_DEADLINE_MS = 15_000;

/**
 * Point d'entrée du cron : ne lève jamais et rend la main avant `deadlineMs`.
 * Sur échec ou dépassement, toutes les mesures sont `null` (« indisponible »).
 */
export async function collectSignInAbuseReport({
  now = new Date(),
  deadlineMs = SIGN_IN_ABUSE_DEADLINE_MS,
}: { now?: Date; deadlineMs?: number } = {}): Promise<SignInAbuseReport> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<SignInAbuseReport>((resolve) => {
    timer = setTimeout(() => {
      Sentry.captureMessage(
        `[cron] posthog-daily-report: encadré connexion abandonné après ${deadlineMs} ms`,
        "warning"
      );
      resolve(ALL_UNAVAILABLE);
    }, deadlineMs);
  });
  try {
    return await Promise.race([fetchSignInAbuseReport(now), deadline]);
  } catch (error) {
    Sentry.captureException(error, { tags: { cron: "posthog-daily-report", source: "sign-in-abuse" } });
    return ALL_UNAVAILABLE;
  } finally {
    clearTimeout(timer);
  }
}

async function magicLinkSubjects(): Promise<Set<string>> {
  const subjects = await Promise.all(
    routing.locales.map(async (locale) =>
      (await getTranslations({ locale, namespace: "Email.magicLink" }))("subject")
    )
  );
  return new Set(subjects);
}

/**
 * Parcourt la liste Resend (du plus récent au plus ancien) jusqu'à dépasser le
 * début de la fenêtre, et garde les destinataires des liens de connexion.
 */
async function fetchMagicLinkRecipients(
  window: ParisDayWindow,
  apiKey: string
): Promise<string[]> {
  const subjects = await magicLinkSubjects();
  const recipients: string[] = [];
  let after: string | undefined;

  for (let page = 0; page < MAX_RESEND_PAGES; page++) {
    if (page > 0) await new Promise((resolve) => setTimeout(resolve, RESEND_PAGE_DELAY_MS));
    const url = `${RESEND_EMAILS_URL}?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend API ${res.status}`);
    const body = (await res.json()) as { data?: ResendEmail[]; has_more?: boolean };
    const emails = body.data ?? [];

    let reachedOlder = false;
    for (const email of emails) {
      const sentAt = parseResendTimestamp(email.created_at);
      if (!sentAt) continue;
      if (sentAt < window.start) {
        reachedOlder = true;
        continue;
      }
      if (sentAt >= window.end || !subjects.has(email.subject)) continue;
      recipients.push(...email.to.map((to) => to.trim().toLowerCase()));
    }

    if (reachedOlder || !body.has_more || emails.length === 0) return recipients;
    after = emails[emails.length - 1].id;
  }

  Sentry.captureMessage(
    `[cron] posthog-daily-report: plus de ${MAX_RESEND_PAGES} pages Resend, liens de connexion possiblement sous-comptés`,
    "warning"
  );
  return recipients;
}

async function fetchMagicLinks(window: ParisDayWindow): Promise<SignInAbuseReport["magicLinks"]> {
  const apiKey = process.env.AUTH_RESEND_KEY;
  if (!apiKey) return null;
  try {
    const recipients = await fetchMagicLinkRecipients(window, apiKey);
    if (recipients.length === 0) return { sent: 0, toUnknownAddresses: 0 };

    const users = await prisma.user.findMany({
      where: { email: { in: [...new Set(recipients)] } },
      select: { email: true },
    });
    const known = new Set(users.map((user) => user.email.toLowerCase()));
    return {
      sent: recipients.length,
      toUnknownAddresses: recipients.filter((to) => !known.has(to)).length,
    };
  } catch (error) {
    Sentry.captureException(error, { tags: { cron: "posthog-daily-report", source: "resend" } });
    return null;
  }
}

async function countUnfinishedAccounts(window: ParisDayWindow): Promise<number | null> {
  try {
    return await prisma.user.count({
      where: {
        createdAt: { gte: window.start, lt: window.end },
        onboardingCompleted: false,
      },
    });
  } catch (error) {
    Sentry.captureException(error, { tags: { cron: "posthog-daily-report", source: "db" } });
    return null;
  }
}

/**
 * Une agrégation sans GROUP BY renvoie toujours une ligne : une réponse vide
 * signale donc un échec de `queryPostHog` (fail-soft), pas une journée calme.
 * Les littéraux de date HogQL sont lus dans le fuseau du projet (Europe/Paris).
 * `blocked` compte les refus sans BotID (`signature`, `direct_endpoint`). Un
 * `bot_detected` sans `detector` date d'avant l'ajout de ce champ : c'est une
 * détection BotID.
 */
async function fetchDetections(window: ParisDayWindow): Promise<SignInAbuseReport["detections"]> {
  const rows = await queryPostHog(`
    SELECT
      countIf(properties.detector IN ('signature', 'direct_endpoint')),
      countIf(properties.detector IS NULL OR properties.detector = 'botid')
    FROM events
    WHERE event = 'bot_detected'
      AND properties.provider = 'resend'
      AND timestamp >= '${window.day} 00:00:00'
      AND timestamp < '${window.nextDay} 00:00:00'
  `);
  const row = rows[0];
  if (!Array.isArray(row)) return null;
  const [blocked, botid] = row.map(Number);
  if (!Number.isFinite(blocked) || !Number.isFinite(botid)) return null;
  return { blocked, botid };
}
