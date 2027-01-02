import { useEffect, useRef, useState } from "react";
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
import { stopSitePromptSend, useSitePromptBox, type SitePromptBox } from "../../lib/sitePromptBox";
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
  if (!state.draft.trim() && useSitePromptBox.getState().box) useSitePromptBox.setState({ box: null });
});

/** Puts the prompt in Home's box with a new project on DAEX Cloud and what was picked with it. Words already there stay, above it. */
function placeSitePrompt(prompt: WaitingSitePrompt): void {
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
  useSitePromptBox.setState({ box: { text: prompt.prompt, model: prompt.model, computer: prompt.computer, sendsItself } });
  if (!sendsItself) captureWebSitePrompt({ outcome: "blocked", reason: prompt.trusted ? "too_old" : "not_trusted" });
}

/**
 * DAEX Web's Home takes a prompt that came from daex.dev into its box, once,
 * for the account it waits for, in the tab the person looks at. Returns the
 * layout Home shows: the Dashboard has no box, so Home opens on Focus for it.
 */
export function useSitePromptHome(mode: HomeMode): HomeMode {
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
  return holds && mode === "dashboard" ? "chat" : mode;
}

type SitePromptSendFacts = {
  draft: () => string;
  /** The box is set to a new project on DAEX Cloud. */
  newCloudProject: boolean;
  submitting: boolean;
  account: CloudAccountState | null;
  cloudModelIds: readonly string[];
  /** The model the box would send. */
  modelId: string;
  os: CloudComputerOs;
  macOffered: boolean;
  setOs: (os: CloudComputerOs) => void;
  /** What stands before Send, which the box already shows. */
  blocked: "cloud_gate" | "account_notice" | null;
  connectionBlock: string | null;
  send: () => void;
};

type Check = { go: true } | { wait: SitePromptBlock } | { stop: SitePromptBlock; hint: string | null };

/** Whether the model picked on daex.dev runs for this account now; else what to say. */
function checkModel(box: SitePromptBox, facts: SitePromptSendFacts): Check | null {
  if (!box.model) return facts.cloudModelIds.includes(facts.modelId) ? null : { wait: "models" };
  const model = adeFreeModelByAlias(box.model);
  const name = model?.displayName ?? "That model";
  if (!model || !facts.cloudModelIds.includes(model.id)) {
    useHomeComposerDraftStore.getState().requestModel(null);
    return { stop: "model_unavailable", hint: `${name} isn't available right now. Send to use the model shown.` };
  }
  const free = facts.account?.freeModels;
  if (free && !daexFreeModelsRunNow(free)) {
    return { stop: "model_unavailable", hint: free.locked?.sentence || `${name} isn't available right now. Pick another model.` };
  }
  return facts.modelId === model.id ? null : { wait: "models" };
}

function checkSend(box: SitePromptBox, facts: SitePromptSendFacts): Check {
  if (!sameWords(facts.draft(), box.text)) return { stop: "edited", hint: null };
  if (navigator.onLine === false) return { wait: "offline" };
  if (!facts.newCloudProject) return { wait: "edited" };
  if (facts.submitting || peekHomePromptHandoff()) return { wait: "other_prompt" };
  if (readAccountProjectList().state !== "ready" || !accountProjectListUserId()) return { wait: "projects" };
  if (!facts.account) return { wait: "account" };
  if (facts.cloudModelIds.length === 0) return { wait: "models" };
  if (facts.os !== box.computer) {
    if (box.computer === "mac" && !facts.macOffered) {
      return { stop: "mac_unavailable", hint: `A ${BRAND.CLOUD_NAME} Mac isn't available right now. Send to use Linux.` };
    }
    facts.setOs(box.computer);
    return { wait: "account" };
  }
  const model = checkModel(box, facts);
  if (model) return model;
  if (facts.blocked) return { wait: facts.blocked };
  if (facts.connectionBlock) return { wait: "connection" };
  return { go: true };
}

/**
 * Sends the prompt from daex.dev through the box's own Send, once everything
 * that send needs has been read. Whatever stands in the way leaves the words
 * and the picks in the box for the person. Returns the line above the box;
 * while it waits, that line stands before any other.
 */
export function useSitePromptSend(facts: SitePromptSendFacts): { waiting: boolean; hint: string | null } {
  const box = useSitePromptBox((state) => state.box);
  const factsRef = useRef(facts);
  useEffect(() => {
    factsRef.current = facts;
  });
  /** A hint stands until the person changes what it is about. */
  const [hint, setHint] = useState<{ text: string; modelId: string; os: CloudComputerOs } | null>(null);
  const waiting = box?.sendsItself ? box : null;
  useEffect(() => {
    if (!waiting) return undefined;
    const startedAt = Date.now();
    let blockedAt: number | null = null;
    const stop = (reason: SitePromptBlock, text: string | null) => {
      stopSitePromptSend();
      captureWebSitePrompt({ outcome: "blocked", reason });
      const { modelId, os } = factsRef.current;
      setHint(text ? { text, modelId, os } : null);
    };
    const check = () => {
      if (useSitePromptBox.getState().box !== waiting) return;
      const result = checkSend(waiting, factsRef.current);
      if ("go" in result) {
        // Before the send: nothing that happens in it can start another.
        stopSitePromptSend();
        factsRef.current.send();
        return;
      }
      if ("stop" in result) return stop(result.stop, result.hint);
      const now = Date.now();
      if (result.wait === "cloud_gate" || result.wait === "account_notice" || result.wait === "connection") {
        const connection = result.wait === "connection";
        if (blockedAt === null) {
          blockedAt = now;
          if (!connection) refreshCloudAccount();
        } else if (now - blockedAt >= (connection ? CONNECTION_GRACE_MS : BLOCK_GRACE_MS)) stop(result.wait, null);
        return;
      }
      blockedAt = null;
      if (now - startedAt < SEND_LIMIT_MS) return;
      stop(result.wait, result.wait === "offline" ? "You're offline. Your prompt is saved here." : "Press Send to start.");
    };
    const timer = setInterval(check, CHECK_EVERY_MS);
    return () => clearInterval(timer);
  }, [waiting]);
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
  if (waiting) return { waiting: true, hint: "Getting your project ready…" };
  return { waiting: false, hint: box && hint && hint.modelId === facts.modelId && hint.os === facts.os ? hint.text : null };
}
