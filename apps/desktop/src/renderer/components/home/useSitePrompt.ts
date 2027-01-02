import { useCallback, useEffect, useRef, useState } from "react";
import { adeFreeModelByAlias } from "../../../shared/adeFreeModels";
import type { CloudAccountState } from "../../../shared/adeCloud";
import type { CloudComputerOs } from "../../../shared/cloudMac";
import { daexFreeModelsRunNow } from "../../../shared/freeModels";
import { BRAND } from "../../../shared/brand";
import { peekHomePromptHandoff } from "../../lib/homePromptHandoff";
import {
  bindSitePrompts,
  claimSitePrompt,
  onSitePromptArrival,
  sitePromptSendsByItself,
  waitingSitePrompt,
  type WaitingSitePrompt,
} from "../../lib/sitePromptArrival";
import { noteSitePromptTaken, stopSitePromptSend, useSitePromptBox, type SitePromptBox } from "../../lib/sitePromptBox";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountProjectListUserId } from "../../state/accountProjectListClient";
import { readAccountProjectList } from "../../state/accountProjectListStore";
import { refreshCloudAccount } from "../../state/cloudAccountStore";
import { captureWebSitePrompt, type SitePromptBlock } from "../../webclient/preConnectAnalytics";
import { showToast } from "../app/toast/toastStore";
import { HOME_CLOUD_OPTION_ID } from "./homeCloudTarget";
import { useHomeComposerDraftStore, type HomeMode } from "./homeLayout";
import { DEFAULT_HOME_NEW_PROJECT_SELECTION } from "./homeProjectPickerModel";

/** How long the box waits for the account, its models and its projects before it asks for a press. */
const SEND_LIMIT_MS = 45_000;
/** A brand-new account can read as held for a moment, until the server has checked it. */
const BLOCK_GRACE_MS = 6_000;
/** The accounts and keys are still being read for a moment too. */
const CONNECTION_GRACE_MS = 15_000;
const CHECK_EVERY_MS = 250;

/** A page that redraws its box mounts it again at once; a person who left does not. */
const LEFT_AFTER_MS = 2_000;
let leftTimer: ReturnType<typeof setTimeout> | null = null;

const sameWords = (left: string, right: string): boolean => left.replace(/\s+/g, " ").trim() === right.replace(/\s+/g, " ").trim();

// The box was emptied (sent, cleared, or another account signed in): it holds no prompt from daex.dev.
useHomeComposerDraftStore.subscribe((state) => {
  if (useSitePromptBox.getState().box && !state.draft.trim()) useSitePromptBox.setState({ box: null });
});

/** Puts the prompt in Home's box with a new project on DAEX Cloud and what was picked with it. Words already there stay, above it. */
function placeSitePrompt(prompt: WaitingSitePrompt): void {
  noteSitePromptTaken();
  const store = useHomeComposerDraftStore.getState();
  const typed = store.draft.trim().length > 0 || store.attachments.length > 0;
  if (typed && !sameWords(store.draft, prompt.prompt)) {
    store.setDraft(store.draft.trim() ? `${store.draft}\n\n${prompt.prompt}` : prompt.prompt);
    showToast({ title: "Your prompt is in the box", message: "It's under what you had there." });
    captureWebSitePrompt({ outcome: "blocked", reason: "draft_kept" });
    return;
  }
  const sendsItself = sitePromptSendsByItself(prompt);
  const target = { ...DEFAULT_HOME_NEW_PROJECT_SELECTION };
  store.setDraft(prompt.prompt);
  store.requestModel(adeFreeModelByAlias(prompt.model)?.id ?? null);
  useHomeComposerDraftStore.setState({
    restoredDestination: { target, machine: { project: target.id, key: HOME_CLOUD_OPTION_ID } },
  });
  useSitePromptBox.setState({ box: { id: prompt.id, text: prompt.prompt, model: prompt.model, computer: prompt.computer, sendsItself, picksSet: false } });
  if (!sendsItself) captureWebSitePrompt({ outcome: "blocked", reason: prompt.trusted ? "too_old" : "not_trusted" });
}

/**
 * DAEX Web's Home takes a prompt that came from daex.dev into its box, once,
 * for the account it waits for, in the tab the person looks at. Returns the
 * layout Home shows: the Dashboard has no box, so Home opens on Focus for it,
 * until the person presses the switch (`leaveFocus`).
 */
export function useSitePromptHome(mode: HomeMode): { mode: HomeMode; leaveFocus: () => void } {
  const owner = useHomeComposerDraftStore((state) => state.ownerUserId);
  const [holds, setHolds] = useState(false);
  useEffect(() => {
    if (!owner || !isWebClientMode()) return undefined;
    let here = true;
    const claim = () => {
      if (document.visibilityState !== "visible") return;
      bindSitePrompts(owner);
      const waiting = waitingSitePrompt(owner);
      if (!waiting) return;
      void claimSitePrompt(
        owner,
        waiting.id,
        () => here && useHomeComposerDraftStore.getState().ownerUserId === owner,
        (prompt) => {
          setHolds(true);
          placeSitePrompt(prompt);
        },
      );
    };
    claim();
    const stopArrivals = onSitePromptArrival(claim);
    document.addEventListener("visibilitychange", claim);
    return () => {
      here = false;
      stopArrivals();
      document.removeEventListener("visibilitychange", claim);
    };
  }, [owner]);
  const leaveFocus = useCallback(() => setHolds(false), []);
  return { mode: holds && mode === "dashboard" ? "chat" : mode, leaveFocus };
}

type SitePromptSendFacts = {
  draft: () => string;
  /** The box is set to a new project on DAEX Cloud. */
  newCloudProject: boolean;
  submitting: boolean;
  account: CloudAccountState | null;
  cloudModelIds: readonly string[];
  /** Why this account can't use DAEX Cloud, in the server's words. */
  cloudBlock: string | null;
  accountReadFailed: boolean;
  /** The model the box would send. */
  modelId: string;
  /** The model the person picked in the box, if they did. */
  pickedModelId: string | null;
  os: CloudComputerOs;
  macOffered: boolean;
  setOs: (os: CloudComputerOs) => void;
  /** What stands before Send, which the box already shows. */
  blocked: "cloud_gate" | "account_notice" | null;
  connectionBlock: string | null;
  send: () => void;
};

type Check =
  | { go: true }
  | { wait: SitePromptBlock }
  /** `change`: what the box holds from here. `until`: the person's own pick that makes the hint old. */
  | { stop: SitePromptBlock; hint: string | null; change?: Parameters<typeof stopSitePromptSend>[0]; until?: "os" | "model" };

/** Puts the computer picked on daex.dev in the box. Null once it has it. */
function checkComputer(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  if (facts.os === box.computer) return null;
  if (box.computer === "mac" && !facts.macOffered) {
    return {
      stop: "mac_unavailable",
      hint: `A ${BRAND.CLOUD_NAME} Mac isn't available right now. Send to use Linux.`,
      change: { computer: "linux" },
      until: "os",
    };
  }
  facts.setOs(box.computer);
  return { wait: "account" };
}

/** Whether the model picked on daex.dev is in the box and runs for this account now. Null when it does. */
function checkModel(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  if (!box.model) return facts.cloudModelIds.includes(facts.modelId) ? null : { wait: "models" };
  // Another model picked in the box since goes before the one from daex.dev.
  if (facts.pickedModelId) return null;
  const model = adeFreeModelByAlias(box.model);
  const name = model?.displayName ?? "That model";
  if (!model || !facts.cloudModelIds.includes(model.id)) {
    useHomeComposerDraftStore.getState().requestModel(null);
    return { stop: "model_unavailable", hint: `${name} isn't available right now. Send to use the model shown.`, change: { model: null }, until: "model" };
  }
  const free = facts.account?.freeModels;
  if (free && !daexFreeModelsRunNow(free)) {
    // A press goes on to what the account can do about it.
    return {
      stop: "model_unavailable",
      hint: free.locked?.sentence || `${name} isn't available right now. Pick another model.`,
      change: { picksSet: true },
      until: "model",
    };
  }
  return facts.modelId === model.id ? null : { wait: "models" };
}

/** Whether the box has the model and the computer picked on daex.dev. Null when it has both. */
function checkPicks(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  if (facts.cloudBlock) return { stop: "cloud_gate", hint: facts.cloudBlock };
  if (!facts.account) return { wait: facts.accountReadFailed ? "account_unread" : "account" };
  if (facts.cloudModelIds.length === 0) return { wait: "models" };
  return checkComputer(box, facts) ?? checkModel(box, facts);
}

function checkSend(box: SitePromptBox, facts: SitePromptSendFacts): Check {
  if (!sameWords(facts.draft(), box.text)) return { stop: "edited", hint: null };
  if (navigator.onLine === false) return { wait: "offline" };
  if (!facts.newCloudProject) return { wait: "edited" };
  if (facts.submitting || peekHomePromptHandoff()) return { wait: "other_prompt" };
  if (readAccountProjectList().state !== "ready" || !accountProjectListUserId()) return { wait: "projects" };
  const picks = checkPicks(box, facts);
  if (picks) return picks;
  if (facts.blocked) return { wait: facts.blocked };
  if (facts.connectionBlock) return { wait: "connection" };
  return { go: true };
}

/** What can settle by itself in a moment, and how long that gets. */
const GRACE_MS: Partial<Record<SitePromptBlock, number>> = {
  account_unread: BLOCK_GRACE_MS,
  cloud_gate: BLOCK_GRACE_MS,
  account_notice: BLOCK_GRACE_MS,
  connection: CONNECTION_GRACE_MS,
};

/**
 * Puts what was picked on daex.dev in Home's box, and sends the prompt through
 * the box's own Send once everything that send needs has been read: by itself
 * when daex.dev opened this page, else after one press. Whatever stands in the
 * way leaves the words and the picks in the box for the person. Returns the
 * line above the box; while it waits, that line stands before any other.
 */
export function useSitePromptSend(facts: SitePromptSendFacts): { waiting: boolean; hint: string | null } {
  const box = useSitePromptBox((state) => state.box);
  const factsRef = useRef(facts);
  useEffect(() => {
    factsRef.current = facts;
  });
  /** A hint stands until the person changes what it is about. */
  const [hint, setHint] = useState<{ text: string; until?: "os" | "model"; os: CloudComputerOs; pickedModelId: string | null } | null>(null);
  const open = box && (box.sendsItself || !box.picksSet) ? box : null;
  useEffect(() => {
    if (!open) return undefined;
    const startedAt = Date.now();
    let graceFrom: number | null = null;
    const say = (text: string | null, until?: "os" | "model") => {
      const { os, pickedModelId } = factsRef.current;
      setHint(text ? { text, until, os, pickedModelId } : null);
    };
    const stop = (reason: SitePromptBlock, text: string | null, change?: Parameters<typeof stopSitePromptSend>[0], until?: "os" | "model") => {
      stopSitePromptSend(change);
      if (open.sendsItself) captureWebSitePrompt({ outcome: "blocked", reason });
      say(text, until);
    };
    const check = () => {
      if (useSitePromptBox.getState().box !== open) return;
      const now = Date.now();
      if (!open.sendsItself) {
        // Only its picks, for the press that comes.
        if (now - startedAt >= SEND_LIMIT_MS || !factsRef.current.newCloudProject) return;
        const picks = checkPicks(open, factsRef.current);
        if (!picks) stopSitePromptSend({ picksSet: true });
        else if ("stop" in picks && picks.change) stop(picks.stop, picks.hint, picks.change, picks.until);
        return;
      }
      const result = checkSend(open, factsRef.current);
      if ("go" in result) {
        // Before the send: nothing that happens in it can start another.
        stopSitePromptSend({ picksSet: true });
        factsRef.current.send();
        return;
      }
      if ("stop" in result) return stop(result.stop, result.hint, result.change, result.until);
      const grace = GRACE_MS[result.wait];
      if (grace !== undefined) {
        if (graceFrom === null) {
          graceFrom = now;
          if (result.wait !== "connection") refreshCloudAccount();
        } else if (now - graceFrom >= grace) {
          if (result.wait === "account_unread") stop(result.wait, "Couldn't check your account. Press Send to try again.");
          // The box itself says what stands before Send.
          else stop(result.wait, null, { picksSet: true });
        }
        return;
      }
      graceFrom = null;
      if (now - startedAt < SEND_LIMIT_MS) return;
      if (result.wait === "offline") stop(result.wait, "You're offline. Your prompt is saved here.");
      // That press goes as the box is.
      else stop(result.wait, "Press Send to start.", { picksSet: true });
    };
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [open]);
  // The person went elsewhere before it could send: it waits in the box for them.
  useEffect(() => {
    if (leftTimer) clearTimeout(leftTimer);
    return () => {
      leftTimer = setTimeout(() => {
        if (!useSitePromptBox.getState().box?.sendsItself) return;
        stopSitePromptSend();
        captureWebSitePrompt({ outcome: "blocked", reason: "left" });
      }, LEFT_AFTER_MS);
    };
  }, []);
  if (box?.sendsItself) return { waiting: true, hint: "Getting your project ready…" };
  const old = hint?.until === "os" ? hint.os !== facts.os : hint?.until === "model" && hint.pickedModelId !== facts.pickedModelId;
  return { waiting: false, hint: box && hint && !old ? hint.text : null };
}
