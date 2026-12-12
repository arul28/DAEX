import { useEffect, useRef, useState } from "react";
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
  applyModel: (modelId: string) => boolean | "pending";
  applyDraft: (text: string) => void;
  attachFiles: (files: readonly File[]) => Promise<boolean>;
  focusComposer: () => void;
  submit: () => void;
}): void {
  const argsRef = useRef(args);
  argsRef.current = args;

  const [eventTick, setEventTick] = useState(0);
  const [pendingSubmit, setPendingSubmit] = useState<{
    text: string;
    expectedCleanText: string;
    submitVersion: number;
    target: HomePromptHandoffTarget;
  } | null>(null);
  const stagingEpochRef = useRef(0);

  useEffect(() => () => {
    stagingEpochRef.current += 1;
  }, []);

  useEffect(() => {
    if (!args.enabled) return undefined;
    const onHandoff = () => setEventTick((tick) => tick + 1);
    window.addEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
    return () => window.removeEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
  }, [args.enabled]);

  useEffect(() => {
    const current = argsRef.current;
    if (!current.enabled || !current.ready) return;

    const handoff: HomePromptHandoff | null = claimHomePromptHandoff((candidate) =>
      matchesCurrentDestination(candidate.target, current),
    );
    if (!handoff) return;

    const modelResult = handoff.modelId ? current.applyModel(handoff.modelId) : true;
    // Always apply the Home draft (even empty text for file-only sends) so
    // restored unsent Work drafts and attachments are isolated before submit.
    current.applyDraft(handoff.text);
    const expectedCleanText = stripHomeHandoffAttachmentChips(handoff.text);
    const claimedSubmitVersion = current.getSubmitVersion();

    const canAutoSubmit = modelResult === true
      && (current.sendBlockedReason == null || current.isSendBlockedExempt(handoff.text));

    if (handoff.files.length > 0) {
      const epoch = ++stagingEpochRef.current;
      void current.attachFiles(handoff.files)
        .then((staged) => {
          if (stagingEpochRef.current !== epoch) return;
          const latest = argsRef.current;
          if (!latest.enabled || !matchesCurrentDestination(handoff.target, latest)) return;
          // Cancel auto-submit if the user edited the draft or sent explicitly while files staged.
          if (
            latest.getSubmitVersion() !== claimedSubmitVersion
            || stripHomeHandoffAttachmentChips(latest.getDraftText()) !== expectedCleanText
          ) {
            return;
          }
          if (
            !staged
            || !canAutoSubmit
            || (latest.sendBlockedReason != null && !latest.isSendBlockedExempt(handoff.text))
          ) {
            latest.focusComposer();
            return;
          }
          setPendingSubmit({
            text: handoff.text,
            expectedCleanText,
            submitVersion: claimedSubmitVersion,
            target: handoff.target,
          });
        })
        .catch(() => {
          if (stagingEpochRef.current !== epoch) return;
          const latest = argsRef.current;
          if (!latest.enabled || !matchesCurrentDestination(handoff.target, latest)) return;
          latest.focusComposer();
        });
      return;
    }

    if (!canAutoSubmit) {
      current.focusComposer();
      return;
    }

    setPendingSubmit({
      text: handoff.text,
      expectedCleanText,
      submitVersion: claimedSubmitVersion,
      target: handoff.target,
    });
  }, [
    args.enabled,
    args.ready,
    args.isPersonal,
    args.projectRoot,
    args.bindingKey,
    args.accountProjectId,
    eventTick,
  ]);

  useEffect(() => {
    if (pendingSubmit == null) return undefined;
    const current = argsRef.current;
    if (
      !matchesCurrentDestination(pendingSubmit.target, current)
      || current.getSubmitVersion() !== pendingSubmit.submitVersion
      || stripHomeHandoffAttachmentChips(current.getDraftText()) !== pendingSubmit.expectedCleanText
    ) {
      setPendingSubmit(null);
      return undefined;
    }
    if (!args.enabled || !args.ready || args.busy || args.attachmentTransferPending) return undefined;
    if (args.sendBlockedReason != null && !current.isSendBlockedExempt(pendingSubmit.text)) {
      setPendingSubmit(null);
      current.focusComposer();
      return undefined;
    }
    const { text: textToSend, expectedCleanText, submitVersion, target } = pendingSubmit;
    // Wait two frames so React commits the applied model + draft before submit reads them.
    let frameA = 0;
    let frameB = 0;
    frameA = requestAnimationFrame(() => {
      frameB = requestAnimationFrame(() => {
        const latest = argsRef.current;
        if (
          !matchesCurrentDestination(target, latest)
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
        if (latest.sendBlockedReason != null && !latest.isSendBlockedExempt(textToSend)) {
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
