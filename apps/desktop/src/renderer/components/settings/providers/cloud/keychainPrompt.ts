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

type Store = ProviderLoginKeyringStore | null | undefined;

/** Whether reading this store can make the OS ask the person. */
export function keyringAsks(store: Store): boolean {
  return store === "keychain" || store === "keyring";
}

/** One sentence for a confirm that already asks something else; "" when the store never asks. */
export function keyringAskLine(store: Store): string {
  return store === "keychain"
    ? "On this Mac, macOS may ask you to allow it first: only continue if you're at this Mac."
    : store === "keyring"
      ? "Your keyring may ask you to unlock it first: only continue if you're at this computer."
      : "";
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
