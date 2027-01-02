import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { parseAttachmentTokens } from "../../../shared/attachmentLabels";
import type { CloudSizeId } from "../../../shared/cloudTiers";
import type { AgentChatFileRef } from "../../../shared/types";
import { stripPendingAttachmentTokens } from "./composerPendingAttachmentChip";
import {
  claimHomePromptHandoff,
  clearPendingHomeOperation,
  clearHomeSendCover,
  getHomeSendCover,
  HOME_PROMPT_HANDOFF_EVENT,
  homePromptNeedsSight,
  peekHomePromptHandoff,
  matchesHomePromptProjectTarget,
  noteHomePromptGate,
  setHomeSendCoverPhase,
  subscribeHomeSendCover,
  type HomePromptGate,
  type HomePromptHandoff,
  type HomePromptHandoffTarget,
  type HomePromptLaunch,
} from "../../lib/homePromptHandoff";
import { accountProjectListUserId } from "../../state/accountProjectListClient";
import { whenChatLaunchTaken } from "../../state/chatLaunchStore";

function matchesCurrentDestination(
  target: HomePromptHandoffTarget,
  scope: {
    isPersonal: boolean;
    projectRoot: string | null;
    bindingKey: string | null;
    accountProjectId: string | null;
  },
): boolean {
  if (scope.isPersonal) return target.kind === "personal";
  return matchesHomePromptProjectTarget(target, {
    rootPath: scope.projectRoot,
    bindingKey: scope.bindingKey,
    accountProjectId: scope.accountProjectId,
  });
}

/** What Home picked for a DAEX Cloud start. `operationId` is the launch id, so a retry of the same send is the same launch. */
export type HomeCloudLaunchOptions = {
  readonly checkoutMode?: "primary";
  readonly sizeId?: CloudSizeId;
  readonly os?: "linux" | "mac";
  readonly operationId?: string;
};

export function homeCloudLaunchOptions(launch: HomePromptLaunch, laneId: string | null | undefined): HomeCloudLaunchOptions {
  return {
    ...(!laneId?.trim() && launch.laneMode === "primary" ? { checkoutMode: "primary" as const } : {}),
    ...(launch.cloudSizeId ? { sizeId: launch.cloudSizeId } : {}),
    ...(launch.cloudOs ? { os: launch.cloudOs } : {}),
    ...(launch.operationId ? { operationId: launch.operationId } : {}),
  };
}

export function stripHomeHandoffAttachmentChips(text: string): string {
  let out = stripPendingAttachmentTokens(text);
  for (const token of parseAttachmentTokens(out).reverse()) {
    out = out.slice(0, token.start) + out.slice(token.end);
  }
  return out.trim();
}

/**
 * Claims and submits a prompt handed off from the Home composer once the
 * destination draft pane (Work tab or Personal Chats) is ready.
 *
 * Returns the prompt while it is on its way, so the pane can show it as the
 * new chat's first message instead of the draft page filling and sending.
 *
 * When a send block is active (for example a DAEX Cloud Free Plan GitHub hold
 * or a missing provider login), the draft text and files stay intact in the
 * composer so the existing inline tray/card handles resolution cleanly.
 */
export function useHomePromptHandoff(args: {
  enabled: boolean;
  /** The check the pane still waits for, or null when it can take a prompt. */
  waitingFor: HomePromptGate | null;
  /** The pane is mounted out of sight (another page or chat is open): it takes no prompt. */
  parked: boolean;
  isPersonal: boolean;
  projectRoot: string | null;
  bindingKey: string | null;
  accountProjectId: string | null;
  sendBlockedReason: string | null;
  isSendBlockedExempt: (text: string) => boolean;
  busy: boolean;
  attachmentTransferPending: boolean;
  getDraftText: () => string;
  getSubmitVersion: () => number;
  prepareDestination: () => boolean;
  applyLaunch: (handoff: HomePromptHandoff) => boolean;
  launchMatches: (handoff: HomePromptHandoff) => boolean;
  applyDraft: (text: string) => void;
  addAttachments: (attachments: readonly AgentChatFileRef[]) => void;
  focusComposer: () => void;
  /** Sends the draft with what Home picked for it. The options go with this one send only. */
  submit: (handoff: HomePromptHandoff) => void;
  /** Runs when Home handed off a Shell or Import shelf action instead of a chat prompt. */
  onOpenShell?: () => void;
  onOpenImport?: () => void;
  /** Whether a queued prompt is for this pane, before its computer and lane settle. */
  coverMatches: (target: HomePromptHandoffTarget) => boolean;
  /** A pane that can take a Home prompt at all: a Work chat draft or Personal Chats. */
  coverAllowed: boolean;
  /** The pane draws a chat with its first message: the cover can lift. */
  chatShowing: boolean;
  /** The chat it draws. */
  shownSessionId: string | null;
  /** The pane shows why a send stopped (a failure or a hint): the cover lifts so it can be read. */
  stopped: boolean;
}): { handoff: HomePromptHandoff; slow: boolean } | null {
  const argsRef = useRef(args);
  argsRef.current = args;
  const ready = args.waitingFor === null;

  const cover = useSyncExternalStore(subscribeHomeSendCover, getHomeSendCover, getHomeSendCover);
  const dropCover = (id: string) => clearHomeSendCover(id);

  // The send Home keeps open until its chat exists. The prompt left Home, but a
  // launch that fails must still find the project it made.
  const submittedOperationRef = useRef<string | null>(null);
  const [eventTick, setEventTick] = useState(0);
  const [pendingSubmit, setPendingSubmit] = useState<{
    handoff: HomePromptHandoff;
    expectedCleanText: string;
    submitVersion: number;
  } | null>(null);
  useEffect(() => {
    if (!args.enabled) return undefined;
    const onHandoff = () => setEventTick((tick) => tick + 1);
    window.addEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
    return () => window.removeEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
  }, [args.enabled]);

  useEffect(() => {
    const current = argsRef.current;
    if (!current.enabled) return;
    // Out of sight it takes no prompt, so its draft keeps its computer and lane too.
    const prepared = !current.parked && current.prepareDestination();
    if (!prepared || current.waitingFor) {
      const waiting = peekHomePromptHandoff();
      if (waiting && current.coverMatches(waiting.target)) noteHomePromptGate(current.parked ? "parked" : current.waitingFor ?? "destination");
      return;
    }

    const handoff: HomePromptHandoff | null = claimHomePromptHandoff((candidate) =>
      matchesCurrentDestination(candidate.target, current),
    );
    if (!handoff) return;

    if (handoff.action === "shell" || handoff.action === "import") {
      const applied = current.applyLaunch(handoff);
      if (applied) {
        const action = handoff.action;
        requestAnimationFrame(() => {
          const latest = argsRef.current;
          if (action === "shell") latest.onOpenShell?.();
          else latest.onOpenImport?.();
        });
      }
      return;
    }

    const applied = current.applyLaunch(handoff);
    // Always apply the Home draft (even empty text for file-only sends) so
    // restored unsent Work drafts and attachments are isolated before submit.
    current.applyDraft(handoff.text);
    if (handoff.attachments.length > 0) current.addAttachments(handoff.attachments);
    const expectedCleanText = stripHomeHandoffAttachmentChips(handoff.text);
    const claimedSubmitVersion = current.getSubmitVersion();

    // The previous model may have been blocked. Check the new one after React
    // commits the launch.
    const nextSubmit = { handoff, expectedCleanText, submitVersion: claimedSubmitVersion };

    if (!applied) {
      dropCover(handoff.id);
      handoff.onLaunchRejected?.("launch_not_applied");
      current.focusComposer();
      return;
    }

    setHomeSendCoverPhase(handoff.id, "claimed");
    setPendingSubmit(nextSubmit);
  }, [
    args.enabled,
    args.waitingFor,
    args.parked,
    args.isPersonal,
    args.projectRoot,
    args.bindingKey,
    args.accountProjectId,
    args.prepareDestination,
    eventTick,
  ]);

  useEffect(() => {
    if (pendingSubmit == null) return undefined;
    const current = argsRef.current;
    if (
      !matchesCurrentDestination(pendingSubmit.handoff.target, current)
      || current.getSubmitVersion() !== pendingSubmit.submitVersion
      || stripHomeHandoffAttachmentChips(current.getDraftText()) !== pendingSubmit.expectedCleanText
    ) {
      setPendingSubmit(null);
      dropCover(pendingSubmit.handoff.id);
      return undefined;
    }
    if (!args.enabled || !ready || args.busy || args.attachmentTransferPending) return undefined;
    // Taken while in sight, held up since: it is not sent behind another page. The words stay in the draft.
    if (args.parked && homePromptNeedsSight(pendingSubmit.handoff)) {
      setPendingSubmit(null);
      dropCover(pendingSubmit.handoff.id);
      pendingSubmit.handoff.onLaunchRejected?.("expired");
      return undefined;
    }
    if (args.sendBlockedReason != null && !current.isSendBlockedExempt(pendingSubmit.handoff.text)) {
      setPendingSubmit(null);
      dropCover(pendingSubmit.handoff.id);
      pendingSubmit.handoff.onLaunchRejected?.(args.sendBlockedReason);
      current.focusComposer();
      return undefined;
    }
    const { handoff, expectedCleanText, submitVersion } = pendingSubmit;
    // Wait two frames so React commits the applied model + draft before submit reads them.
    let frameA = 0;
    let frameB = 0;
    frameA = requestAnimationFrame(() => {
      frameB = requestAnimationFrame(() => {
        const latest = argsRef.current;
        if (
          !matchesCurrentDestination(handoff.target, latest)
          || latest.getSubmitVersion() !== submitVersion
          || stripHomeHandoffAttachmentChips(latest.getDraftText()) !== expectedCleanText
        ) {
          setPendingSubmit(null);
          dropCover(handoff.id);
          return;
        }
        if (!latest.enabled || latest.waitingFor || latest.busy || latest.attachmentTransferPending) {
          return;
        }
        setPendingSubmit(null);
        if (!latest.launchMatches(handoff)
          || (latest.sendBlockedReason != null && !latest.isSendBlockedExempt(handoff.text))) {
          dropCover(handoff.id);
          handoff.onLaunchRejected?.(latest.sendBlockedReason ?? "launch_mismatch");
          latest.focusComposer();
          return;
        }
        setHomeSendCoverPhase(handoff.id, "submitted");
        latest.submit(handoff);
        submittedOperationRef.current = handoff.launch.operationId ?? null;
        handoff.onLaunchAccepted?.();
      });
    });
    return () => {
      cancelAnimationFrame(frameA);
      cancelAnimationFrame(frameB);
    };
  }, [
    pendingSubmit,
    args.enabled,
    ready,
    args.parked,
    args.busy,
    args.attachmentTransferPending,
    args.sendBlockedReason,
    args.isPersonal,
    args.projectRoot,
    args.bindingKey,
    args.accountProjectId,
  ]);

  // Once sent, the cover lifts when the matching project's chat draws the
  // prompt itself. Scoped via `coverMatches` so parked warm surfaces showing
  // unrelated chats cannot prematurely clear another project's send cover.
  const coverMatchesTarget = Boolean(cover && args.coverMatches(cover.handoff.target));
  const submittedId = coverMatchesTarget && cover?.phase === "submitted" ? cover.handoff.id : null;
  useEffect(() => {
    if (submittedId && (args.chatShowing || args.stopped)) clearHomeSendCover(submittedId);
  }, [args.chatShowing, args.stopped, submittedId]);

  useEffect(() => {
    const operationId = submittedOperationRef.current;
    if (!operationId || !args.chatShowing || !args.shownSessionId) return;
    submittedOperationRef.current = null;
    const userId = accountProjectListUserId();
    whenChatLaunchTaken(args.shownSessionId, () => clearPendingHomeOperation(userId, operationId));
  }, [args.chatShowing, args.shownSessionId]);

  const shown = coverMatchesTarget && args.coverAllowed ? cover : null;
  return useMemo(() => (shown ? { handoff: shown.handoff, slow: shown.slow === true } : null), [shown]);
}
