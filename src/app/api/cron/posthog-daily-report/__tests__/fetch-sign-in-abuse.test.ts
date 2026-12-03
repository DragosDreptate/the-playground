import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captureException = vi.fn();
const captureMessage = vi.fn();
vi.mock("@sentry/nextjs", () => ({
  captureException: (...args: unknown[]) => captureException(...args),
  captureMessage: (...args: unknown[]) => captureMessage(...args),
}));

const SUBJECTS: Record<string, string> = {
  fr: "Votre lien de connexion — The Playground",
  en: "Your sign-in link — The Playground",
};
vi.mock("next-intl/server", () => ({
  getTranslations: async ({ locale }: { locale: string }) => () => SUBJECTS[locale],
}));

const findMany = vi.fn();
const count = vi.fn();
vi.mock("@/infrastructure/db/prisma", () => ({
  prisma: { user: { findMany: (...a: unknown[]) => findMany(...a), count: (...a: unknown[]) => count(...a) } },
}));

const queryPostHog = vi.fn();
vi.mock("@/infrastructure/services/audit/posthog-query", () => ({
  queryPostHog: (...a: unknown[]) => queryPostHog(...a),
}));

import { collectSignInAbuseReport, fetchSignInAbuseReport } from "../fetch-sign-in-abuse";

// Rapport du 02/12 à 9h07 (Paris) : couvre le 01/12, soit 30/11 23:00Z → 01/12 23:00Z.
const NOW = new Date("2026-12-02T08:07:00Z");

function email(id: string, to: string, createdAt: string, subject = SUBJECTS.en) {
  return { id, to: [to], subject, created_at: createdAt };
}

function resendPage(data: unknown[], hasMore: boolean) {
  return new Response(JSON.stringify({ object: "list", has_more: hasMore, data }), { status: 200 });
}

describe("fetchSignInAbuseReport", () => {
  const ORIGINAL_KEY = process.env.AUTH_RESEND_KEY;
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    findMany.mockReset();
    count.mockReset();
    queryPostHog.mockReset();
    captureException.mockReset();
    captureMessage.mockReset();
    process.env.AUTH_RESEND_KEY = "re_test";
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
    queryPostHog.mockResolvedValue([[0, 0]]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (ORIGINAL_KEY === undefined) delete process.env.AUTH_RESEND_KEY;
    else process.env.AUTH_RESEND_KEY = ORIGINAL_KEY;
  });

  describe("given des liens de connexion envoyés hier", () => {
    beforeEach(() => {
      fetchMock.mockResolvedValueOnce(
        resendPage(
          [
            email("e1", "trop.recent@example.com", "2026-12-01 23:30:00.1+00"), // 02/12 à Paris
            email("e2", "victim@example.com", "2026-12-01 15:13:36.509285+00"),
            email("e3", "Member@Example.com", "2026-12-01 09:00:00+00", SUBJECTS.fr),
            email("e4", "rsvp@example.com", "2026-12-01 08:00:00+00", "You've joined Holiday Brunch"),
            email("e5", "victim@example.com", "2026-11-30 23:10:00+00"), // 01/12 00h10 à Paris
            email("e6", "trop.ancien@example.com", "2026-11-30 22:50:00+00"), // 30/11 à Paris
          ],
          true
        )
      );
      findMany.mockResolvedValue([{ email: "member@example.com" }]);
    });

    it("should ne compter que les liens de connexion de la journée à Paris", async () => {
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.magicLinks).toEqual({ sent: 3, toUnknownAddresses: 2 });
    });

    it("should chercher les comptes par adresse normalisée, sans doublon", async () => {
      await fetchSignInAbuseReport(NOW);
      expect(findMany).toHaveBeenCalledWith({
        where: { email: { in: ["victim@example.com", "member@example.com"] } },
        select: { email: true },
      });
    });

    it("should s'arrêter dès qu'une page atteint la veille, sans paginer plus loin", async () => {
      await fetchSignInAbuseReport(NOW);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("given une journée qui tient sur plusieurs pages Resend", () => {
    it("should paginer avec l'id du dernier email de la page", async () => {
      fetchMock
        .mockResolvedValueOnce(resendPage([email("p1", "a@example.com", "2026-12-01 12:00:00+00")], true))
        .mockResolvedValueOnce(resendPage([email("p2", "b@example.com", "2026-11-29 12:00:00+00")], false));

      const report = await fetchSignInAbuseReport(NOW);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1][0])).toContain("after=p1");
      expect(report.magicLinks).toEqual({ sent: 1, toUnknownAddresses: 1 });
    });
  });

  describe("given aucun lien envoyé", () => {
    it("should renvoyer 0 sans interroger la base", async () => {
      fetchMock.mockResolvedValueOnce(resendPage([], false));
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.magicLinks).toEqual({ sent: 0, toUnknownAddresses: 0 });
      expect(findMany).not.toHaveBeenCalled();
    });
  });

  describe("given Resend n'est pas joignable", () => {
    it("should marquer les liens indisponibles (null) et le signaler à Sentry", async () => {
      fetchMock.mockResolvedValueOnce(new Response("boom", { status: 500 }));
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.magicLinks).toBeNull();
      expect(captureException).toHaveBeenCalled();
    });

    it("should renvoyer null sans appeler Resend quand la clé manque (local, CI)", async () => {
      delete process.env.AUTH_RESEND_KEY;
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.magicLinks).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("comptes jamais finalisés", () => {
    beforeEach(() => fetchMock.mockResolvedValue(resendPage([], false)));

    it("should compter les comptes créés dans la journée à Paris sans profil complété", async () => {
      count.mockResolvedValue(4);
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.unfinishedAccounts).toBe(4);
      expect(count).toHaveBeenCalledWith({
        where: {
          createdAt: {
            gte: new Date("2026-11-30T23:00:00.000Z"),
            lt: new Date("2026-12-01T23:00:00.000Z"),
          },
          onboardingCompleted: false,
        },
      });
    });

    it("should renvoyer null si la base échoue", async () => {
      count.mockRejectedValue(new Error("neon down"));
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.unfinishedAccounts).toBeNull();
    });
  });

  describe("collectSignInAbuseReport (point d'entrée du cron)", () => {
    const ALL_NULL = { magicLinks: null, unfinishedAccounts: null, detections: null };

    it("should rendre la main au délai, toutes mesures indisponibles, si une source ne répond pas", async () => {
      fetchMock.mockReturnValue(new Promise(() => {})); // Resend ne répond jamais
      const report = await collectSignInAbuseReport({ now: NOW, deadlineMs: 20 });
      expect(report).toEqual(ALL_NULL);
      expect(captureMessage).toHaveBeenCalledWith(expect.stringContaining("abandonné"), "warning");
    });

    it("should renvoyer le rapport complet quand tout répond à temps", async () => {
      fetchMock.mockResolvedValue(resendPage([], false));
      queryPostHog.mockResolvedValue([[2, 0]]);
      const report = await collectSignInAbuseReport({ now: NOW, deadlineMs: 1_000 });
      expect(report).toEqual({
        magicLinks: { sent: 0, toUnknownAddresses: 0 },
        unfinishedAccounts: 0,
        detections: { blocked: 2, botid: 0 },
      });
      expect(captureMessage).not.toHaveBeenCalled();
    });

    it("should ne jamais lever, même sur une erreur inattendue", async () => {
      fetchMock.mockResolvedValue(resendPage([], false));
      queryPostHog.mockRejectedValue(new Error("inattendu"));
      await expect(collectSignInAbuseReport({ now: NOW, deadlineMs: 1_000 })).resolves.toEqual(ALL_NULL);
      expect(captureException).toHaveBeenCalled();
    });
  });

  describe("détections PostHog", () => {
    beforeEach(() => fetchMock.mockResolvedValue(resendPage([], false)));

    it("should lire tentatives bloquées et BotID sur la journée à Paris", async () => {
      queryPostHog.mockResolvedValue([[12, 3]]);
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.detections).toEqual({ blocked: 12, botid: 3 });
      const hogql = String(queryPostHog.mock.calls[0][0]);
      expect(hogql).toContain("timestamp >= '2026-12-01 00:00:00'");
      expect(hogql).toContain("timestamp < '2026-12-02 00:00:00'");
    });

    it("should traiter une réponse vide comme un échec (null), pas comme 0", async () => {
      queryPostHog.mockResolvedValue([]);
      const report = await fetchSignInAbuseReport(NOW);
      expect(report.detections).toBeNull();
    });
  });
});
