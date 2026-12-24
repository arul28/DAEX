import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";

/**
 * Where the Scouts tab was: the scout or chat open in it (`/bots/<id>`,
 * `/bots/chat/<machine>/<session>`, with the query). The tab's page unmounts
 * when the person goes to another tab, and every way back (the top tab, the
 * sidebar's Scouts, closing a New Tab) asks for plain `/bots`, which showed
 * the chats home instead of the scout they left. `BotsPage` reads this on a
 * plain `/bots` entry from outside the tab. A link to a scout or chat names
 * its own path, so it wins.
 *
 * Memory only, and the account's: a sign-out or a change of account forgets
 * it (the scouts are the account's), so another account never lands on it.
 */
let lastPath: string | null = null;

registerAccountOwnedCache("botsTabMemory", () => {
  lastPath = null;
});

/**
 * Notes the tab's location; plain `/bots` (the chats home) has nothing to
 * bring back. A call link's `call` stays out: coming back to the tab must
 * never open the microphone.
 */
export function rememberBotsTabPath(pathname: string, search: string): void {
  const params = new URLSearchParams(search);
  params.delete("call");
  const kept = params.toString();
  lastPath = pathname === "/bots" || pathname === "/bots/" ? null : `${pathname}${kept ? `?${kept}` : ""}`;
}

export function readBotsTabPath(): string | null {
  return lastPath;
}

export function forgetBotsTabPath(): void {
  lastPath = null;
}
