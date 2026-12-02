import { describe, expect, it } from "vitest";
import {
  SIGN_IN_ABUSE_ALERT_THRESHOLD,
  buildSignInAbuseSection,
  buildSignInAbuseSlackLine,
  parisYesterdayWindow,
  parseResendTimestamp,
  signInAbuseVerdict,
  type SignInAbuseReport,
} from "../sign-in-abuse";

const calmDay: SignInAbuseReport = {
  magicLinks: { sent: 4, toUnknownAddresses: 1 },
  unfinishedAccounts: 1,
  detections: { signature: 0, botid: 0 },
};

describe("parisYesterdayWindow", () => {
  it.each([
    // [maintenant (UTC), jour couvert, début UTC, fin UTC]
    ["2026-12-02T08:07:00Z", "2026-12-01", "2026-11-30T23:00:00.000Z", "2026-12-01T23:00:00.000Z"],
    ["2026-07-15T08:07:00Z", "2026-07-14", "2026-07-13T22:00:00.000Z", "2026-07-14T22:00:00.000Z"],
    // Lendemain du passage à l'heure d'été (29/03/2026) : journée de 23 h.
    ["2026-03-30T08:07:00Z", "2026-03-29", "2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z"],
    // Lendemain du passage à l'heure d'hiver (25/10/2026) : journée de 25 h.
    ["2026-10-26T08:07:00Z", "2026-10-25", "2026-10-24T22:00:00.000Z", "2026-10-25T23:00:00.000Z"],
    // 23h30 UTC le 01/12 = 00h30 le 02/12 à Paris : « hier » est déjà le 01/12.
    ["2026-12-01T23:30:00Z", "2026-12-01", "2026-11-30T23:00:00.000Z", "2026-12-01T23:00:00.000Z"],
    // Changement de mois.
    ["2026-12-01T08:07:00Z", "2026-11-30", "2026-11-29T23:00:00.000Z", "2026-11-30T23:00:00.000Z"],
  ])("given maintenant = %s, should couvrir le %s à Paris", (now, day, start, end) => {
    const window = parisYesterdayWindow(new Date(now));
    expect(window.day).toBe(day);
    expect(window.start.toISOString()).toBe(start);
    expect(window.end.toISOString()).toBe(end);
  });

  it("should donner le lendemain du jour couvert pour les bornes HogQL", () => {
    expect(parisYesterdayWindow(new Date("2026-12-01T08:07:00Z")).nextDay).toBe("2026-12-01");
  });
});

describe("parseResendTimestamp", () => {
  it.each([
    ["2026-12-01 15:13:36.509285+00", "2026-12-01T15:13:36.000Z"],
    ["2026-12-01 15:13:36+00", "2026-12-01T15:13:36.000Z"],
    ["2026-12-01T15:13:36.5Z", "2026-12-01T15:13:36.000Z"],
  ])("should lire %s comme %s", (raw, expected) => {
    expect(parseResendTimestamp(raw)?.toISOString()).toBe(expected);
  });

  it.each(["", "pas une date", "2026-13-45 99:99:99+00"])(
    "should renvoyer null pour %j",
    (raw) => {
      expect(parseResendTimestamp(raw)).toBeNull();
    }
  );
});

describe("signInAbuseVerdict", () => {
  const T = SIGN_IN_ABUSE_ALERT_THRESHOLD;

  it.each<[string, SignInAbuseReport, string]>([
    ["une journée calme", calmDay, "ok"],
    [
      "des blocages par signature seuls (robot bloqué, rien de neuf)",
      { ...calmDay, detections: { signature: 30, botid: 0 } },
      "ok",
    ],
    [
      `${T} liens vers des adresses sans compte`,
      { ...calmDay, magicLinks: { sent: T, toUnknownAddresses: T } },
      "alert",
    ],
    [
      `${T - 1} liens vers des adresses sans compte`,
      { ...calmDay, magicLinks: { sent: T - 1, toUnknownAddresses: T - 1 } },
      "ok",
    ],
    [`${T} détections BotID`, { ...calmDay, detections: { signature: 0, botid: T } }, "alert"],
    ["Resend indisponible", { ...calmDay, magicLinks: null }, "incomplete"],
    ["la base indisponible", { ...calmDay, unfinishedAccounts: null }, "incomplete"],
    ["PostHog indisponible", { ...calmDay, detections: null }, "incomplete"],
    [
      "PostHog indisponible mais un seuil Resend franchi",
      { magicLinks: { sent: 9, toUnknownAddresses: 9 }, unfinishedAccounts: 2, detections: null },
      "alert",
    ],
  ])("given %s, should rendre %s", (_label, report, expected) => {
    expect(signInAbuseVerdict(report)).toBe(expected);
  });
});

describe("buildSignInAbuseSection", () => {
  it("should afficher les cinq mesures et « Rien à signaler » une journée calme", () => {
    const html = buildSignInAbuseSection({
      magicLinks: { sent: 4, toUnknownAddresses: 1 },
      unfinishedAccounts: 2,
      detections: { signature: 7, botid: 0 },
    });
    expect(html).toContain("Connexion : activité suspecte");
    expect(html).toContain("Rien à signaler.");
    expect(html).toContain("Liens de connexion envoyés");
    expect(html).toContain(">4<");
    expect(html).toContain(">7<");
  });

  it("should marquer « indisponible » une source muette, jamais 0", () => {
    const html = buildSignInAbuseSection({ ...calmDay, detections: null });
    expect(html).toContain("Données incomplètes");
    expect(html.match(/indisponible/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("should pointer vers le dossier d'incident en cas d'alerte", () => {
    const html = buildSignInAbuseSection({ ...calmDay, detections: { signature: 0, botid: 12 } });
    expect(html).toContain("Activité suspecte");
    expect(html).toContain("2026-12-02-incident-liens-magiques-robot.md");
  });
});

describe("buildSignInAbuseSlackLine", () => {
  it("should résumer la journée sans alerte", () => {
    expect(buildSignInAbuseSlackLine(calmDay)).toBe(
      "🛡️ Connexion : *1* liens vers des adresses sans compte · *0* bloqués (signature) · *0* détections BotID"
    );
  });

  it("should signaler l'alerte", () => {
    const line = buildSignInAbuseSlackLine({ ...calmDay, detections: { signature: 0, botid: 9 } });
    expect(line.startsWith("🚨")).toBe(true);
    expect(line).toContain("activité suspecte");
  });

  it("should signaler les données incomplètes", () => {
    expect(buildSignInAbuseSlackLine({ ...calmDay, magicLinks: null })).toContain(
      "*indisponible* liens"
    );
  });
});
