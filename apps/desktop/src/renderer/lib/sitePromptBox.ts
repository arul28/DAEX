import { create } from "zustand";
import type { SitePromptComputer } from "../../shared/sitePrompt";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";

/**
 * The prompt from daex.dev that Home's box holds now, and whether it still
 * sends itself. In memory only: the words themselves live in the box, which
 * keeps them through a reload, and a reloaded page waits for the person.
 */
export type SitePromptBox = {
  id: string;
  text: string;
  /** The free model picked on daex.dev, by its alias; null for the default one. */
  model: string | null;
  computer: SitePromptComputer;
  sendsItself: boolean;
  /** The box has that model and computer now: a press sends what it shows. */
  picksSet: boolean;
};

export const useSitePromptBox = create<{ box: SitePromptBox | null }>(() => ({ box: null }));

/** A chat this soon after the send is the one the prompt started. */
const STARTED_BY_IT_MS = 10 * 60_000;
let sentAt: number | null = null;
/** Home took a prompt from daex.dev since this page opened, for the account signed in now. */
let taken = false;

registerAccountOwnedCache("home: prompt from daex.dev", () => {
  sentAt = null;
  taken = false;
  useSitePromptBox.setState({ box: null });
});

export function sitePromptInBox(): boolean {
  return useSitePromptBox.getState().box !== null;
}

export function noteSitePromptTaken(): void {
  taken = true;
}

export function sitePromptWasTaken(): boolean {
  return taken;
}

/** From here on only a press sends it. */
export function stopSitePromptSend(change: Partial<Pick<SitePromptBox, "model" | "computer" | "picksSet">> = {}): void {
  const { box } = useSitePromptBox.getState();
  if (box) useSitePromptBox.setState({ box: { ...box, ...change, sendsItself: false } });
}

/** Send pressed before the box has the prompt's model and computer: it goes once they are set. False when they are. */
export function sendSitePromptOnceReady(text: string): boolean {
  const { box } = useSitePromptBox.getState();
  if (!box || box.picksSet) return false;
  if (!box.sendsItself || box.text !== text) useSitePromptBox.setState({ box: { ...box, text, sendsItself: true } });
  return true;
}

export function noteSitePromptSent(): void {
  sentAt = Date.now();
  useSitePromptBox.setState({ box: null });
}

/** Whether the cloud chat that starts now is the one a prompt from daex.dev asked for. Answers yes once. */
export function takeSitePromptStart(): boolean {
  const started = sentAt !== null && Date.now() - sentAt <= STARTED_BY_IT_MS;
  sentAt = null;
  return started;
}
