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
  /**
   * That model and computer: `wait` while they are on their way into the box,
   * `set` once it has them, `stopped` when something is in the way. Only
   * `wait` holds a press back.
   */
  picks: "wait" | "set" | "stopped";
  /** Why it did not send itself, for the line above the box. */
  hint: SitePromptHint | null;
};

/** `until`: what makes the line old, besides the prompt going: another pick by the person, or what it asked for. */
export type SitePromptHint = {
  text: string;
  until?: "os" | "model" | "default_model" | "free_models";
  os: SitePromptComputer | null;
  pickedModelId: string | null;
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

export function changeSitePromptBox(change: Partial<SitePromptBox>): void {
  const { box } = useSitePromptBox.getState();
  if (box) useSitePromptBox.setState({ box: { ...box, ...change } });
}

/** From here on only a press sends it. */
export function stopSitePromptSend(change: Partial<SitePromptBox> = {}): void {
  changeSitePromptBox({ ...change, sendsItself: false });
}

/** Send pressed before the box has the prompt's model and computer: it goes once they are set. False when the press goes as the box is. */
export function sendSitePromptOnceReady(text: string): boolean {
  const { box } = useSitePromptBox.getState();
  if (!box || box.picks !== "wait") return false;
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
