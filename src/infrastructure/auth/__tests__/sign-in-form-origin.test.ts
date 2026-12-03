import { describe, expect, it } from "vitest";
import { isFromSignInForm, runFromSignInForm } from "../sign-in-form-origin";

describe("sign-in-form-origin (marque des demandes de lien venant du formulaire)", () => {
  describe("given une demande hors du formulaire (appel direct de l'endpoint)", () => {
    it("should ne pas porter la marque", () => {
      expect(isFromSignInForm()).toBe(false);
    });
  });

  describe("given une demande lancée par le formulaire", () => {
    it("should porter la marque, y compris après des await (contexte propagé)", async () => {
      const seen = await runFromSignInForm(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        await Promise.resolve();
        return isFromSignInForm();
      });
      expect(seen).toBe(true);
    });

    it("should renvoyer le résultat et laisser remonter les erreurs (redirect Next.js)", async () => {
      await expect(runFromSignInForm(async () => 42)).resolves.toBe(42);
      const redirect = new Error("NEXT_REDIRECT");
      await expect(
        runFromSignInForm(async () => {
          throw redirect;
        })
      ).rejects.toBe(redirect);
    });

    it("should ne plus porter la marque une fois la demande terminée", async () => {
      await runFromSignInForm(async () => undefined);
      expect(isFromSignInForm()).toBe(false);
    });
  });
});
