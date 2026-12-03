import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const checkBotId = vi.fn();
vi.mock("botid/server", () => ({
  checkBotId: () => checkBotId(),
}));

const captureException = vi.fn();
vi.mock("@sentry/nextjs", () => ({
  captureException: (error: unknown) => captureException(error),
}));

// `after()` exécute son callback immédiatement dans les tests pour observer
// l'envoi de l'event sans dépendre du lifecycle de requête Next.js.
const after = vi.fn((cb: () => unknown) => cb());
vi.mock("next/server", () => ({
  after: (cb: () => unknown) => after(cb),
}));

const getLocale = vi.fn();
vi.mock("next-intl/server", () => ({
  getLocale: () => getLocale(),
}));

const getRequestObservability = vi.fn();
vi.mock("@/lib/auth/request-observability", () => ({
  getRequestObservability: () => getRequestObservability(),
}));

const captureServerEvent = vi.fn();
const getPosthogDistinctId = vi.fn();
vi.mock("@/lib/posthog-server", () => ({
  captureServerEvent: (...args: unknown[]) => captureServerEvent(...args),
  getPosthogDistinctId: () => getPosthogDistinctId(),
}));

import {
  blockKnownBotSignature,
  evaluateBotSignIn,
  getBotIdMode,
  hasKnownBotSignature,
  isLikelyBot,
  recordDirectMagicLinkRequest,
} from "../bot-protection";

describe("recordDirectMagicLinkRequest (demande de lien hors formulaire)", () => {
  beforeEach(() => {
    captureServerEvent.mockReset();
    getLocale.mockReset();
    getPosthogDistinctId.mockReset();
    getRequestObservability.mockReset();
    getLocale.mockResolvedValue("en");
    getPosthogDistinctId.mockResolvedValue(null);
    getRequestObservability.mockResolvedValue({ user_agent: "curl/8.7.1", referer: "unknown" });
  });

  describe("given une demande d'envoi arrivée hors du formulaire (sans cookie PostHog)", () => {
    it("should journaliser un blocage detector=direct_endpoint, regroupé par domaine", async () => {
      await recordDirectMagicLinkRequest({ email: "victim@example.com" });
      expect(captureServerEvent).toHaveBeenCalledWith(
        "blocked:example.com",
        "bot_detected",
        expect.objectContaining({
          provider: "resend",
          detector: "direct_endpoint",
          blocked: true,
          email_domain: "example.com",
          user_agent: "curl/8.7.1",
        })
      );
    });

    it("should ne jamais utiliser l'adresse du tiers comme identifiant PostHog", async () => {
      await recordDirectMagicLinkRequest({ email: "victim@example.com" });
      expect(captureServerEvent).not.toHaveBeenCalledWith("victim@example.com", expect.anything(), expect.anything());
    });
  });
});

describe("blockKnownBotSignature (formulaire et appel direct de l'endpoint Auth.js)", () => {
  beforeEach(() => {
    captureServerEvent.mockReset();
    getLocale.mockReset();
    getPosthogDistinctId.mockReset();
    getRequestObservability.mockReset();
    getLocale.mockResolvedValue("en");
    getPosthogDistinctId.mockResolvedValue(null);
  });

  describe("given une requête qui porte la signature du robot", () => {
    beforeEach(() => {
      getRequestObservability.mockResolvedValue({
        user_agent: '"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0 Safari/537.36"',
        referer: "unknown",
      });
    });

    it("should demander le blocage et journaliser detector=signature", async () => {
      await expect(
        blockKnownBotSignature({ provider: "resend", email: "victim@example.com" })
      ).resolves.toBe(true);
      expect(captureServerEvent).toHaveBeenCalledWith(
        "blocked:example.com",
        "bot_detected",
        expect.objectContaining({ detector: "signature", blocked: true, email_domain: "example.com" })
      );
    });
  });

  describe("given un navigateur ordinaire", () => {
    beforeEach(() => {
      getRequestObservability.mockResolvedValue({
        user_agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0 Safari/537.36",
        referer: "unknown",
      });
    });

    it("should laisser passer sans rien journaliser", async () => {
      await expect(blockKnownBotSignature({ provider: "resend" })).resolves.toBe(false);
      expect(captureServerEvent).not.toHaveBeenCalled();
    });
  });
});

describe("hasKnownBotSignature", () => {
  it.each([
    ['"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0 Safari/537.36"', true],
    ['"Mozilla/5.0', true],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/158.0.0.0 Safari/537.36", false],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/27.2 Mobile Safari/604.1", false],
    ['Mozilla/5.0 (X11; Linux) "quoted" Firefox/160', false],
    ["unknown", false],
    ["", false],
  ])("should classer %j -> %s", (userAgent, expected) => {
    expect(hasKnownBotSignature(userAgent)).toBe(expected);
  });
});

describe("isLikelyBot (wrapper Vercel BotID)", () => {
  beforeEach(() => {
    checkBotId.mockReset();
    captureException.mockReset();
  });

  describe("given BotID classe la session comme un bot", () => {
    it("should return true", async () => {
      checkBotId.mockResolvedValue({ isBot: true });
      await expect(isLikelyBot()).resolves.toBe(true);
    });
  });

  describe("given BotID classe la session comme un humain", () => {
    it("should return false", async () => {
      checkBotId.mockResolvedValue({ isBot: false });
      await expect(isLikelyBot()).resolves.toBe(false);
    });
  });

  describe("given BotID est indisponible (panne)", () => {
    it("should fail-open et renvoyer false pour ne pas bloquer un humain", async () => {
      checkBotId.mockRejectedValue(new Error("BotID outage"));
      await expect(isLikelyBot()).resolves.toBe(false);
    });

    it("should remonter l'erreur à Sentry pour rendre la panne observable", async () => {
      const outage = new Error("BotID outage");
      checkBotId.mockRejectedValue(outage);
      await isLikelyBot();
      expect(captureException).toHaveBeenCalledWith(outage);
    });
  });
});

describe("getBotIdMode (lecture de BOTID_MODE)", () => {
  const ORIGINAL = process.env.BOTID_MODE;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.BOTID_MODE;
    else process.env.BOTID_MODE = ORIGINAL;
  });

  it.each([
    ["observe", "observe"],
    ["off", "off"],
    ["enforce", "enforce"],
  ] as const)("should mapper %s -> %s", (raw, expected) => {
    process.env.BOTID_MODE = raw;
    expect(getBotIdMode()).toBe(expected);
  });

  it("should retomber sur enforce si la variable est absente", () => {
    delete process.env.BOTID_MODE;
    expect(getBotIdMode()).toBe("enforce");
  });

  it("should retomber sur enforce si la valeur est invalide", () => {
    process.env.BOTID_MODE = "yolo";
    expect(getBotIdMode()).toBe("enforce");
  });
});

describe("evaluateBotSignIn (modes BotID + journalisation)", () => {
  const ORIGINAL_MODE = process.env.BOTID_MODE;

  beforeEach(() => {
    after.mockClear();
    checkBotId.mockReset();
    captureServerEvent.mockReset();
    captureException.mockReset();
    getLocale.mockReset();
    getRequestObservability.mockReset();
    getPosthogDistinctId.mockReset();
    getLocale.mockResolvedValue("fr");
    getRequestObservability.mockResolvedValue({
      user_agent: "Mozilla/5.0 (X11; Linux) Firefox/126",
      referer: "https://the-playground.fr/en/circles/tech-speak-her",
    });
    getPosthogDistinctId.mockResolvedValue("ph-distinct-123");
  });

  afterEach(() => {
    if (ORIGINAL_MODE === undefined) delete process.env.BOTID_MODE;
    else process.env.BOTID_MODE = ORIGINAL_MODE;
  });

  describe("given mode enforce et un bot détecté", () => {
    beforeEach(() => {
      process.env.BOTID_MODE = "enforce";
      checkBotId.mockResolvedValue({ isBot: true });
    });

    it("should demander le blocage", async () => {
      await expect(evaluateBotSignIn({ provider: "google" })).resolves.toEqual({
        shouldBlock: true,
      });
    });

    it("should bloquer quand même si la journalisation échoue (télémétrie best-effort)", async () => {
      // getLocale n'est pas protégé en interne : s'il throw, le sign-in ne doit
      // pas planter et le blocage doit rester effectif.
      getLocale.mockRejectedValue(new Error("i18n context indisponible"));

      await expect(evaluateBotSignIn({ provider: "google" })).resolves.toEqual({
        shouldBlock: true,
      });
      expect(captureException).toHaveBeenCalled();
    });

    it("should émettre bot_detected avec blocked=true et le contexte de requête", async () => {
      await evaluateBotSignIn({ provider: "google" });

      expect(captureServerEvent).toHaveBeenCalledWith(
        "ph-distinct-123",
        "bot_detected",
        {
          provider: "google",
          detector: "botid",
          mode: "enforce",
          blocked: true,
          locale: "fr",
          user_agent: "Mozilla/5.0 (X11; Linux) Firefox/126",
          referer: "https://the-playground.fr/en/circles/tech-speak-her",
        }
      );
    });

    it("should détacher l'envoi via after() pour survivre au redirect", async () => {
      await evaluateBotSignIn({ provider: "google" });
      expect(after).toHaveBeenCalledTimes(1);
    });

    it("should ajouter le email_domain pour le flux magic link sans exposer l'adresse", async () => {
      await evaluateBotSignIn({ provider: "resend", email: "spammer@ibymail.com" });

      expect(captureServerEvent).toHaveBeenCalledWith(
        "ph-distinct-123",
        "bot_detected",
        expect.objectContaining({ provider: "resend", email_domain: "ibymail.com" })
      );
    });
  });

  describe("given mode observe et un bot détecté", () => {
    beforeEach(() => {
      process.env.BOTID_MODE = "observe";
      checkBotId.mockResolvedValue({ isBot: true });
    });

    it("should journaliser mais NE PAS bloquer (mesure des faux positifs)", async () => {
      const result = await evaluateBotSignIn({ provider: "google" });

      expect(result).toEqual({ shouldBlock: false });
      expect(captureServerEvent).toHaveBeenCalledWith(
        "ph-distinct-123",
        "bot_detected",
        expect.objectContaining({ mode: "observe", blocked: false })
      );
    });
  });

  describe("given mode off", () => {
    beforeEach(() => {
      process.env.BOTID_MODE = "off";
      checkBotId.mockResolvedValue({ isBot: true });
    });

    it("should ne jamais appeler BotID ni journaliser (kill switch)", async () => {
      const result = await evaluateBotSignIn({ provider: "google" });

      expect(result).toEqual({ shouldBlock: false });
      expect(checkBotId).not.toHaveBeenCalled();
      expect(captureServerEvent).not.toHaveBeenCalled();
    });
  });

  describe("given une session humaine (non-bot) en mode enforce", () => {
    beforeEach(() => {
      process.env.BOTID_MODE = "enforce";
      checkBotId.mockResolvedValue({ isBot: false });
    });

    it("should laisser passer sans journaliser", async () => {
      const result = await evaluateBotSignIn({ provider: "google" });

      expect(result).toEqual({ shouldBlock: false });
      expect(captureServerEvent).not.toHaveBeenCalled();
    });
  });

  describe("given une signature de robot connue (user-agent entre guillemets)", () => {
    const BOT_USER_AGENT =
      '"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"';

    beforeEach(() => {
      getRequestObservability.mockResolvedValue({
        user_agent: BOT_USER_AGENT,
        referer: "https://the-playground.fr/en/auth/sign-in",
      });
    });

    it.each(["enforce", "observe", "off"] as const)(
      "should bloquer en mode %s sans appeler BotID",
      async (mode) => {
        process.env.BOTID_MODE = mode;

        const result = await evaluateBotSignIn({ provider: "resend", email: "victim@example.com" });

        expect(result).toEqual({ shouldBlock: true });
        expect(checkBotId).not.toHaveBeenCalled();
      }
    );

    it("should émettre bot_detected avec detector=signature et blocked=true, même en mode observe", async () => {
      process.env.BOTID_MODE = "observe";

      await evaluateBotSignIn({ provider: "resend", email: "victim@example.com" });

      expect(captureServerEvent).toHaveBeenCalledWith(
        "ph-distinct-123",
        "bot_detected",
        expect.objectContaining({
          provider: "resend",
          detector: "signature",
          mode: "observe",
          blocked: true,
          email_domain: "example.com",
        })
      );
    });
  });

  describe("given le cookie PostHog est absent (navigateur neuf / PostHog bloqué)", () => {
    beforeEach(() => {
      process.env.BOTID_MODE = "enforce";
      checkBotId.mockResolvedValue({ isBot: true });
      getPosthogDistinctId.mockResolvedValue(null);
    });

    it("should regrouper par domaine de l'email, jamais l'adresse complète", async () => {
      await evaluateBotSignIn({ provider: "resend", email: "spammer@ibymail.com" });

      expect(captureServerEvent).toHaveBeenCalledWith(
        "blocked:ibymail.com",
        "bot_detected",
        expect.any(Object)
      );
    });

    it("should retomber sur 'anonymous_bot' quand ni cookie ni email", async () => {
      await evaluateBotSignIn({ provider: "github" });

      expect(captureServerEvent).toHaveBeenCalledWith(
        "anonymous_bot",
        "bot_detected",
        expect.any(Object)
      );
    });
  });
});
