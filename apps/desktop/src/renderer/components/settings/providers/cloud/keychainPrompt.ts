/**
 * Before anything that makes the OS ask about its password store: macOS may
 * show a Keychain window on this Mac, and a locked Linux keyring asks to be
 * unlocked. The call waits up to 2 minutes for an answer only someone at the
 * computer can give, so DAEX asks first. Credential Manager never asks: no
 * dialog there.
 *
 * Only Antigravity's login is read this way, and only on a click: to copy it
 * into the DAEX account, or to check it before signing it out here. Seeing
 * which account it is never needs it (agy names it).
 */
import { BRAND } from "../../../../../shared/brand";
import type { ProviderLoginKeyringStore } from "../../../../../shared/types/providerLogins";
import { confirmDialog } from "../../../ui/dialog";
import { keyringWords } from "./adeCloudSignInModel";

type Store = ProviderLoginKeyringStore | null | undefined;

/** Whether reading this store can make the OS ask the person (`KEYRING_WORDS.asks`). */
export function keyringAsks(store: Store): store is ProviderLoginKeyringStore {
  return keyringWords(store).asks !== "";
}

/** One sentence for a confirm that already asks something else (`KEYRING_WORDS.askLine`); "" when the store never asks. */
export function keyringAskLine(store: Store): string {
  return keyringWords(store).askLine;
}

/** "Are you at this Mac?" before a read that can prompt; true at once when the store never asks. */
export function confirmKeyringPrompt(store: Store, what: string): Promise<boolean> {
  if (!keyringAsks(store)) return Promise.resolve(true);
  const mac = store === "keychain";
  return confirmDialog({
    title: mac ? "Are you at this Mac?" : "Are you at this computer?",
    message: [
      what,
      mac ? "macOS may show a window on this Mac asking you to allow it." : "Your keyring may ask you to unlock it on this computer.",
      `Only continue if you're at it and can answer. ${BRAND.NAME} waits up to 2 minutes, then stops.`,
    ].join(" "),
    confirmLabel: mac ? "I'm at this Mac" : "I'm at this computer",
    tone: "warning",
    icon: true,
  });
}
