import { useEffect, useRef, useState } from "react";
import {
  claimHomePromptHandoff,
  HOME_PROMPT_HANDOFF_EVENT,
  matchesHomePromptProjectTarget,
  type HomePromptHandoff,
} from "../../lib/homePromptHandoff";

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
  applyModel: (modelId: string) => void;
  applyDraft: (text: string) => void;
  attachFiles: (files: readonly File[]) => void;
  focusComposer: () => void;
  submit: () => void;
}): void {
  const argsRef = useRef(args);
  argsRef.current = args;

  const [eventTick, setEventTick] = useState(0);
  const [pendingSubmitText, setPendingSubmitText] = useState<string | null>(null);

  useEffect(() => {
    if (!args.enabled) return undefined;
    const onHandoff = () => setEventTick((tick) => tick + 1);
    window.addEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
    return () => window.removeEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
  }, [args.enabled]);

  useEffect(() => {
    const current = argsRef.current;
    if (!current.enabled || !current.ready) return;

    const handoff: HomePromptHandoff | null = claimHomePromptHandoff((candidate) => {
      if (current.isPersonal) return candidate.target.kind === "personal";
      return matchesHomePromptProjectTarget(candidate.target, {
        rootPath: current.projectRoot,
        bindingKey: current.bindingKey,
        accountProjectId: current.accountProjectId,
      });
    });
    if (!handoff) return;

    if (handoff.modelId) current.applyModel(handoff.modelId);
    if (handoff.text) current.applyDraft(handoff.text);
    if (handoff.files.length > 0) current.attachFiles(handoff.files);

    if (current.sendBlockedReason != null && !current.isSendBlockedExempt(handoff.text)) {
      current.focusComposer();
      return;
    }

    setPendingSubmitText(handoff.text);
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
    if (pendingSubmitText == null) return undefined;
    if (!args.ready || args.busy || args.attachmentTransferPending) return undefined;
    if (args.sendBlockedReason != null && !argsRef.current.isSendBlockedExempt(pendingSubmitText)) {
      setPendingSubmitText(null);
      argsRef.current.focusComposer();
      return undefined;
    }
    const textToSend = pendingSubmitText;
    // Wait two frames so React commits the applied model + draft before submit reads them.
    let frameA = 0;
    let frameB = 0;
    frameA = requestAnimationFrame(() => {
      frameB = requestAnimationFrame(() => {
        setPendingSubmitText(null);
        const latest = argsRef.current;
        if (!latest.enabled || !latest.ready || latest.busy || latest.attachmentTransferPending) return;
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
  }, [pendingSubmitText, args.ready, args.busy, args.attachmentTransferPending, args.sendBlockedReason]);
}
