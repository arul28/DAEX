import { create } from "zustand";
import type { SitePromptComputer } from "../../shared/sitePrompt";

/**
 * The prompt from daex.dev that Home's box holds now, and whether it still
 * sends itself. In memory only: the words themselves live in the box, which
 * keeps them through a reload, and a reloaded page waits for the person.
 */
export type SitePromptBox = {
  text: string;
  /** The free model picked on daex.dev, by its alias; null for the default one. */
  model: string | null;
  computer: SitePromptComputer;
  sendsItself: boolean;
};

export const useSitePromptBox = create<{ box: SitePromptBox | null }>(() => ({ box: null }));

/** A chat this soon after the send is the one the prompt started. */
const STARTED_BY_IT_MS = 10 * 60_000;
let sentAt: number | null = null;

export function sitePromptInBox(): boolean {
  return useSitePromptBox.getState().box !== null;
}

/** From here on only a press sends it. */
export function stopSitePromptSend(): void {
  const { box } = useSitePromptBox.getState();
  if (box?.sendsItself) useSitePromptBox.setState({ box: { ...box, sendsItself: false } });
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
