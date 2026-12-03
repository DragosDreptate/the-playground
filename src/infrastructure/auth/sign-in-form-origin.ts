import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Marque une demande de lien magique comme venant de notre formulaire de
 * connexion (server action `signInWithEmail`).
 *
 * Auth.js expose aussi l'endpoint `POST /api/auth/signin/resend`, que
 * l'application n'utilise jamais : seul le formulaire déclenche l'envoi. Un
 * robot qui l'appelle directement échappe à toutes les protections du
 * formulaire (BotID, domaines jetables côté action…). Le callback `signIn`
 * refuse donc toute demande d'envoi qui ne porte pas cette marque.
 *
 * Pourquoi un contexte en mémoire et pas un en-tête HTTP : le `signIn()` serveur
 * de next-auth appelle Auth.js dans le même processus, sous le contexte de la
 * server action, ce qui propage cette marque. Un en-tête (ex. `Next-Action`)
 * se fabrique à la main depuis l'extérieur ; ce contexte, non.
 */
const signInFormContext = new AsyncLocalStorage<true>();

export function runFromSignInForm<T>(fn: () => Promise<T>): Promise<T> {
  return signInFormContext.run(true, fn);
}

export function isFromSignInForm(): boolean {
  return signInFormContext.getStore() === true;
}
