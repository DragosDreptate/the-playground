import { escapeHtml } from "@/lib/html";

/**
 * Encadré « Connexion : activité suspecte » du rapport quotidien.
 *
 * Surveille l'abus du formulaire de connexion par email : depuis le 2026-11-28,
 * un robot y saisit des adresses de tiers, qui reçoivent un lien qu'ils n'ont
 * pas demandé (cf. advisory privé GHSA-8vjq-xhxv-9m5j). Sa signature est
 * bloquée au sign-in ; cet encadré sert à voir s'il s'adapte ou si une autre
 * attaque démarre.
 *
 * Ce fichier ne contient que des fonctions pures (fenêtre « hier » à Paris,
 * lecture des horodatages Resend, verdict, rendu). La collecte est dans
 * `fetch-sign-in-abuse.ts`.
 */

/**
 * Seuil du verdict rouge, sur la journée. Avant l'attaque, 0 à 3 liens par jour
 * partaient vers des adresses sans compte, et BotID se trompait sur ~3 vrais
 * utilisateurs par mois.
 */
export const SIGN_IN_ABUSE_ALERT_THRESHOLD = 5;

/** Chaque mesure vaut `null` quand sa source n'a pas répondu. */
export type SignInAbuseReport = {
  magicLinks: { sent: number; toUnknownAddresses: number } | null;
  unfinishedAccounts: number | null;
  /**
   * `blocked` : tentatives refusées sans BotID (signature de robot connue, ou
   * appel direct de l'endpoint du lien magique). `botid` : détections BotID.
   */
  detections: { blocked: number; botid: number } | null;
};

export type SignInAbuseVerdict = "ok" | "alert" | "incomplete";

/**
 * Rouge dès qu'un seuil est franchi, même si une autre source manque : une
 * alerte partielle reste une alerte. Sinon « incomplet » si une source manque,
 * pour ne jamais afficher un faux « rien à signaler ».
 */
export function signInAbuseVerdict(report: SignInAbuseReport): SignInAbuseVerdict {
  const overThreshold =
    (report.magicLinks?.toUnknownAddresses ?? 0) >= SIGN_IN_ABUSE_ALERT_THRESHOLD ||
    (report.detections?.botid ?? 0) >= SIGN_IN_ABUSE_ALERT_THRESHOLD;
  if (overThreshold) return "alert";
  if (
    report.magicLinks === null ||
    report.unfinishedAccounts === null ||
    report.detections === null
  ) {
    return "incomplete";
  }
  return "ok";
}

// ─── Fenêtre « hier » en heure de Paris ─────────────────────────
// Même période que les tiles du dashboard (`-1dStart` → `-1dEnd`, fuseau du
// projet PostHog = Europe/Paris).

const PARIS = "Europe/Paris";

function parisDate(at: Date): string {
  // en-CA formate en YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: PARIS,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(at);
}

function parisOffsetMs(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PARIS,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return asUtc - Math.floor(at.getTime() / 60_000) * 60_000;
}

/**
 * Minuit à Paris pour une date `YYYY-MM-DD`, en instant UTC. Le décalage lu à
 * minuit UTC est celui de minuit à Paris : les changements d'heure ont lieu à
 * 1 h UTC, jamais entre les deux.
 */
function startOfParisDay(day: string): Date {
  const [y, m, d] = day.split("-").map(Number);
  const utcMidnight = new Date(Date.UTC(y, m - 1, d));
  return new Date(utcMidnight.getTime() - parisOffsetMs(utcMidnight));
}

function previousDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

export type ParisDayWindow = {
  /** Jour couvert (hier à Paris), `YYYY-MM-DD`. */
  day: string;
  /** Lendemain de `day` (aujourd'hui à Paris), `YYYY-MM-DD`. */
  nextDay: string;
  /** Début inclus, instant UTC. */
  start: Date;
  /** Fin exclue, instant UTC. */
  end: Date;
};

export function parisYesterdayWindow(now: Date): ParisDayWindow {
  const today = parisDate(now);
  const day = previousDay(today);
  return { day, nextDay: today, start: startOfParisDay(day), end: startOfParisDay(today) };
}

/**
 * Lit un `created_at` Resend (`2026-12-01 15:13:36.509285+00` : espace,
 * microsecondes, UTC). Format non ISO dont le parsing natif n'est pas garanti
 * d'un moteur à l'autre : on n'en garde que la date et l'heure à la seconde.
 */
export function parseResendTimestamp(createdAt: string): Date | null {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(createdAt);
  if (!match) return null;
  const date = new Date(`${match[1]}T${match[2]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

// ─── Rendu ──────────────────────────────────────────────────────

/** Advisory privé (lisible par les mainteneurs), seule trace accessible hors du poste local. */
const INCIDENT_ADVISORY_URL =
  "https://github.com/DragosDreptate/the-playground/security/advisories/GHSA-8vjq-xhxv-9m5j";

const VERDICTS: Record<SignInAbuseVerdict, { color: string; background: string; text: string }> = {
  ok: { color: "#166534", background: "#f0fdf4", text: "Rien à signaler." },
  incomplete: {
    color: "#374151",
    background: "#f3f4f6",
    text: "Données incomplètes : une source n'a pas répondu, les chiffres manquants sont marqués « indisponible ».",
  },
  alert: {
    color: "#991b1b",
    background: "#fef2f2",
    text: `Activité suspecte. Si les détections BotID montent, le robot a contourné nos blocages ; sinon une autre attaque a peut-être commencé. Suivi : ${INCIDENT_ADVISORY_URL}`,
  },
};

function formatCount(value: number | null | undefined): string {
  return value == null ? "indisponible" : String(value);
}

/** Encadré HTML (une ligne de la table principale du rapport). */
export function buildSignInAbuseSection(report: SignInAbuseReport): string {
  const verdict = VERDICTS[signInAbuseVerdict(report)];
  const rows: [string, number | null | undefined][] = [
    ["Liens de connexion envoyés", report.magicLinks?.sent],
    ["dont vers des adresses sans compte", report.magicLinks?.toUnknownAddresses],
    ["Comptes créés, profil jamais complété", report.unfinishedAccounts],
    ["Tentatives bloquées (robot connu ou appel direct)", report.detections?.blocked],
    ["Détections BotID (connexion par email)", report.detections?.botid],
  ];
  const rowsHtml = rows
    .map(
      ([label, value]) => `<tr>
<td style="padding:8px 0;font-size:13px;color:#1a1a1a;border-bottom:1px solid #f3f4f6;">${escapeHtml(label)}</td>
<td style="padding:8px 0;font-size:13px;font-weight:600;color:#1a1a1a;text-align:right;border-bottom:1px solid #f3f4f6;">${formatCount(value)}</td>
</tr>`
    )
    .join("\n");

  return `
<tr><td style="padding:32px 32px 0 32px;">
<h2 style="margin:0 0 8px 0;font-size:16px;font-weight:700;color:#1a1a1a;text-transform:uppercase;letter-spacing:1px;">Connexion : activité suspecte</h2>
<p style="margin:0 0 16px 0;padding:12px 16px;font-size:13px;line-height:1.5;color:${verdict.color};background:${verdict.background};border-radius:8px;">${escapeHtml(verdict.text)}</p>
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:separate;border-spacing:0;">
${rowsHtml}
</table>
<p style="margin:8px 0 0 0;font-size:12px;color:#9ca3af;">Alerte à partir de ${SIGN_IN_ABUSE_ALERT_THRESHOLD} liens vers des adresses sans compte, ou ${SIGN_IN_ABUSE_ALERT_THRESHOLD} détections BotID, dans la journée.</p>
</td></tr>
`;
}

/** Ligne du miroir Slack du rapport. */
export function buildSignInAbuseSlackLine(report: SignInAbuseReport): string {
  const verdict = signInAbuseVerdict(report);
  const icon = verdict === "alert" ? "🚨" : "🛡️";
  const status =
    verdict === "alert" ? " · *activité suspecte*" : verdict === "incomplete" ? " · données incomplètes" : "";
  return `${icon} Connexion : *${formatCount(report.magicLinks?.toUnknownAddresses)}* liens vers des adresses sans compte · *${formatCount(report.detections?.blocked)}* tentatives bloquées · *${formatCount(report.detections?.botid)}* détections BotID${status}`;
}
