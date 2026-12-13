import { useEffect, useRef, useState } from "react";
import type { AgentChatFileRef } from "../../../shared/types";
import {
  claimHomePromptHandoff,
  HOME_PROMPT_HANDOFF_EVENT,
  matchesHomePromptProjectTarget,
  type HomePromptHandoff,
  type HomePromptHandoffTarget,
} from "../../lib/homePromptHandoff";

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

export function stripHomeHandoffAttachmentChips(text: string): string {
  return text
    .replace(/\[\[daex-pending-attachment:[A-Za-z0-9._:-]{1,160}\]\] ?/g, "")
    .replace(/\[(?:Image #\d+|File #\d+: [^\]]+)\]/g, "")
    .trim();
}

/**
 * Claims and submits a prompt handed off from the Home composer once the
 * destination draft pane (Work tab or Personal Chats) is ready.
 *
 * When a send block is active (for example a DAEX Cloud Free Plan GitHub hold
 * or a missing provider login), the draft text and files stay intact in the
 * composer so the existing inline tray/card handles resolution cleanly.
 */
export function useHomePromptHandoff(args: {
  enabled: boolean;
  ready: boolean;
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
  submit: () => void;
}): void {
  const argsRef = useRef(args);
  argsRef.current = args;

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
    if (!current.prepareDestination() || !current.ready) return;

    const handoff: HomePromptHandoff | null = claimHomePromptHandoff((candidate) =>
      matchesCurrentDestination(candidate.target, current),
    );
    if (!handoff) return;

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
      current.focusComposer();
      return;
    }

    setPendingSubmit(nextSubmit);
  }, [
    args.enabled,
    args.ready,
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
      return undefined;
    }
    if (!args.enabled || !args.ready || args.busy || args.attachmentTransferPending) return undefined;
    if (args.sendBlockedReason != null && !current.isSendBlockedExempt(pendingSubmit.handoff.text)) {
      setPendingSubmit(null);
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
          return;
        }
        if (!latest.enabled || !latest.ready || latest.busy || latest.attachmentTransferPending) {
          return;
        }
        setPendingSubmit(null);
        if (!latest.launchMatches(handoff)
          || (latest.sendBlockedReason != null && !latest.isSendBlockedExempt(handoff.text))) {
          latest.focusComposer();
          return;
        }
        latest.submit();
      });
    });
    return () => {
      cancelAnimationFrame(frameA);
      cancelAnimationFrame(frameB);
    };
  }, [
    pendingSubmit,
    args.enabled,
    args.ready,
    args.busy,
    args.attachmentTransferPending,
    args.sendBlockedReason,
    args.isPersonal,
    args.projectRoot,
    args.bindingKey,
    args.accountProjectId,
  ]);
}
