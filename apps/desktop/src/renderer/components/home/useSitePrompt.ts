import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { adeFreeModelByAlias, adeFreeModelById, isAdeFreeModelId } from "../../../shared/adeFreeModels";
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
import { changeSitePromptBox, noteSitePromptTaken, stopSitePromptSend, useSitePromptBox, type SitePromptBox, type SitePromptHint } from "../../lib/sitePromptBox";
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
/** A moment offline, or another project picked and taken back. */
const MOMENT_MS = 3_000;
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
  useSitePromptBox.setState({ box: { id: prompt.id, text: prompt.prompt, model: prompt.model, computer: prompt.computer, sendsItself, picks: "wait", hint: null } });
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
  /** The account's projects couldn't be read: what the box says about it. */
  projectsError: string | null;
  modelsFailed: boolean;
  readModelsAgain: () => void;
  /** Nothing this account has can run a chat by itself: the person picks a model. */
  noDefaultModel: boolean;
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
  connectionReading: boolean;
  send: () => void;
};

type Check =
  | { go: true }
  /** Waits `within` this long (else the whole limit), then stops and says `say`; null when the box says it already. */
  | { wait: SitePromptBlock; within?: number; say?: string | null }
  /** `change`: what the box holds from here. */
  | { stop: SitePromptBlock; say: string | null; until?: SitePromptHint["until"]; change?: Partial<SitePromptBox> };

const PRESS_SEND = "Press Send to start.";

/** Puts the computer picked on daex.dev in the box. Null once it has it. */
function checkComputer(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  if (facts.os === box.computer) return null;
  if (box.computer === "mac" && !facts.macOffered) {
    return {
      stop: "mac_unavailable",
      say: `A ${BRAND.CLOUD_NAME} Mac isn't available right now. Send to use Linux.`,
      until: "os",
      change: { computer: "linux", picks: "wait" },
    };
  }
  facts.setOs(box.computer);
  return { wait: "account" };
}

/** Whether the model the box sends (the one picked on daex.dev, unless the person picked another) is in it and runs for this account now. */
function checkModel(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  const store = useHomeComposerDraftStore.getState();
  const picked = facts.pickedModelId !== null || store.requestedPayer !== null;
  const asked = !picked && box.model ? adeFreeModelByAlias(box.model) : null;
  if (!picked && box.model && (!asked || !facts.cloudModelIds.includes(asked.id))) {
    store.requestModel(null);
    const say = `${asked?.displayName ?? "That model"} isn't available right now. Send to use the model shown.`;
    return { stop: "model_unavailable", say, until: "model", change: { model: null, picks: "wait" } };
  }
  if (!picked && !asked && facts.noDefaultModel) {
    return { stop: "model_unavailable", say: "Choose a model first.", until: "default_model", change: { picks: "set" } };
  }
  if (asked && facts.modelId !== asked.id) {
    // The box lost it when the person went to another page and came back.
    if (store.requestedModelId !== asked.id) store.requestModel(asked.id);
    return { wait: "models" };
  }
  const modelId = facts.modelId;
  const free = facts.account?.freeModels;
  if (isAdeFreeModelId(modelId) && free && !daexFreeModelsRunNow(free)) {
    // A press goes on to what the account can do about it.
    const say = free.locked?.sentence || `${adeFreeModelById(modelId)?.displayName ?? "That model"} isn't available right now. Pick another model.`;
    return { stop: "model_unavailable", say, until: "free_models", change: { picks: "set" } };
  }
  return asked || picked || facts.cloudModelIds.includes(modelId) ? null : { wait: "models" };
}

/** Whether the box has the model and the computer picked on daex.dev. Null when it has both. */
function checkPicks(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  // The box itself says why.
  if (facts.cloudBlock) return { stop: "cloud_gate", say: null };
  // Without a model the box's Send is off.
  const tryAnyway = facts.modelId ? "Press Send to try anyway." : "Choose a model, then press Send.";
  if (!facts.account) {
    return facts.accountReadFailed
      ? { wait: "account_unread", within: BLOCK_GRACE_MS, say: `Couldn't check your account. ${tryAnyway}` }
      : { wait: "account" };
  }
  const computer = checkComputer(box, facts);
  if (computer) return computer;
  if (facts.cloudModelIds.length === 0) {
    return facts.modelsFailed
      ? { wait: "models", within: BLOCK_GRACE_MS, say: `Couldn't check ${BRAND.CLOUD_NAME} models. ${tryAnyway}` }
      : { wait: "models" };
  }
  return checkModel(box, facts);
}

function checkSend(box: SitePromptBox, facts: SitePromptSendFacts): Check {
  if (!sameWords(facts.draft(), box.text)) return { stop: "edited", say: PRESS_SEND, change: { picks: "wait" } };
  if (navigator.onLine === false) return { wait: "offline", within: MOMENT_MS, say: "You're offline. Your prompt is saved here." };
  if (!facts.newCloudProject) return { wait: "edited", within: MOMENT_MS };
  if (facts.submitting || peekHomePromptHandoff()) return { wait: "other_prompt" };
  if (readAccountProjectList().state !== "ready" || !accountProjectListUserId()) {
    return facts.projectsError ? { wait: "projects", within: BLOCK_GRACE_MS, say: facts.projectsError } : { wait: "projects" };
  }
  const picks = checkPicks(box, facts);
  if (picks) return picks;
  if (facts.blocked) return { wait: facts.blocked, within: BLOCK_GRACE_MS, say: null };
  if (facts.connectionBlock) return { wait: "connection", within: facts.connectionReading ? CONNECTION_GRACE_MS : BLOCK_GRACE_MS, say: null };
  return { go: true };
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
const onlineNow = (): boolean => navigator.onLine !== false;

/**
 * Puts what was picked on daex.dev in Home's box, and sends the prompt through
 * the box's own Send once everything that send needs has been read: by itself
 * when daex.dev opened this page, else after one press. Whatever stands in the
 * way ends the wait, leaves the words and the picks in the box, and says so in
 * the line above it; the next press is the box's own. Returns that line; while
 * it waits, that line stands before any other.
 */
export function useSitePromptSend(facts: SitePromptSendFacts): { waiting: boolean; hint: string | null } {
  const box = useSitePromptBox((state) => state.box);
  const online = useSyncExternalStore(subscribeOnline, onlineNow, onlineNow);
  const factsRef = useRef(facts);
  useEffect(() => {
    factsRef.current = facts;
  });
  const { newCloudProject, os, pickedModelId } = facts;
  // The person's own pick in the box takes the place of the one from daex.dev. Back on a new project, the
  // box started over: the picks go in again.
  const wasNewCloudProject = useRef(false);
  useEffect(() => {
    const back = newCloudProject && !wasNewCloudProject.current;
    wasNewCloudProject.current = newCloudProject;
    const now = useSitePromptBox.getState().box;
    if (!now || !newCloudProject) return;
    if (back) {
      if (now.picks !== "wait") changeSitePromptBox({ picks: "wait" });
    } else if (now.picks === "set" && (now.computer !== os || (now.model !== null && pickedModelId !== null))) {
      changeSitePromptBox({ computer: os, model: pickedModelId === null ? now.model : null });
    }
  }, [box, newCloudProject, os, pickedModelId]);
  // Something that stood in the way is gone: the picks get another try, and the line about it goes. Nothing
  // changes when more gets in the way, nor when the box opens again with the same thing still there.
  const offline = !online;
  const noModels = facts.cloudModelIds.length === 0;
  const inTheWay = JSON.stringify([offline, facts.cloudBlock !== null, facts.account === null, facts.projectsError !== null, noModels]);
  const wasInTheWay = useRef<boolean[] | null>(null);
  useEffect(() => {
    const before = wasInTheWay.current;
    const still = JSON.parse(inTheWay) as boolean[];
    wasInTheWay.current = still;
    const { modelsFailed, projectsError } = factsRef.current;
    const cleared = before ? before.some((was, index) => was && !still[index]) : !modelsFailed && !still.slice(0, 4).some(Boolean);
    const now = useSitePromptBox.getState().box;
    if (!cleared || still[0] || !now || now.sendsItself) return;
    const old = now.hint && !now.hint.until && now.hint.text !== projectsError && now.hint.text !== PRESS_SEND;
    const hint = now.hint && old ? { ...now.hint, text: PRESS_SEND } : now.hint;
    if (now.picks === "stopped" || old) changeSitePromptBox({ picks: now.picks === "stopped" ? "wait" : now.picks, hint });
  }, [inTheWay]);
  const open = box && (box.sendsItself || (box.picks === "wait" && newCloudProject)) ? box : null;
  useEffect(() => {
    if (!open) return undefined;
    const startedAt = Date.now();
    const since = new Map<string, number>();
    const stop = (reason: SitePromptBlock, say: string | null, until: SitePromptHint["until"], change: Partial<SitePromptBox>) => {
      const now = factsRef.current;
      stopSitePromptSend({ ...change, hint: say ? { text: say, until, os: now.os, pickedModelId: now.pickedModelId } : null });
      if (open.sendsItself) captureWebSitePrompt({ outcome: "blocked", reason });
    };
    const check = () => {
      if (useSitePromptBox.getState().box !== open) return;
      const now = factsRef.current;
      // With no press and no send of its own, only the picks go in.
      const result = open.sendsItself ? checkSend(open, now) : checkPicks(open, now);
      if (!result) return stopSitePromptSend({ picks: "set" });
      if ("go" in result) {
        // Before the send: nothing that happens in it can start another.
        stopSitePromptSend({ picks: "set", hint: null });
        now.send();
        return;
      }
      if ("stop" in result) return stop(result.stop, result.say, result.until, { picks: "stopped", ...result.change });
      const at = Date.now();
      if (result.within !== undefined) {
        const key = `${result.wait}:${result.within}`;
        if (!since.has(key)) {
          since.set(key, at);
          if (result.wait === "models") now.readModelsAgain();
          else if (result.wait !== "connection" && result.wait !== "offline" && result.wait !== "edited") refreshCloudAccount();
        }
        if (at - since.get(key)! < result.within && at - startedAt < SEND_LIMIT_MS) return;
      } else if (at - startedAt < SEND_LIMIT_MS) return;
      // On another project the picks stay out of its box.
      const picks = open.picks === "set" || (now.newCloudProject && checkPicks(open, now) === null) ? "set" : "stopped";
      const say = result.say === undefined ? (open.sendsItself ? PRESS_SEND : open.hint?.text ?? null) : result.say;
      stop(result.wait, say, undefined, { picks });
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
        stopSitePromptSend({ hint: { text: PRESS_SEND, os: null, pickedModelId: null } });
        captureWebSitePrompt({ outcome: "blocked", reason: "left" });
      }, LEFT_AFTER_MS);
    };
  }, []);
  if (box?.sendsItself) return { waiting: true, hint: "Getting your project ready…" };
  return { waiting: false, hint: box?.hint && newCloudProject && !hintIsOld(box.hint, facts) ? box.hint.text : null };
}

function hintIsOld(hint: SitePromptHint, facts: SitePromptSendFacts): boolean {
  switch (hint.until) {
    case "os":
      return hint.os !== facts.os;
    case "model":
      return hint.pickedModelId !== facts.pickedModelId;
    case "default_model":
      return !facts.noDefaultModel;
    case "free_models": {
      const free = facts.account?.freeModels;
      return hint.pickedModelId !== facts.pickedModelId || !free || daexFreeModelsRunNow(free);
    }
    case undefined:
      return false;
  }
}
