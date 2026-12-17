/**
 * App-level native approval card for DAEX Cloud actions invoked outside a
 * DAEX chat (terminal CLI or DAEX MCP). Every desktop window displays the same
 * pending approval; answering in any window (or via the paired iPhone push
 * notification) clears it everywhere.
 *
 * Mirrors `BrowserAgentAccessPrompt.tsx`: Enter/Esc are disarmed briefly after
 * mount so a person typing in a composer never approves spend by accident.
 */
import { useEffect, useRef, useState } from "react";
import { Cloud } from "@phosphor-icons/react";
import type {
  CloudExternalApprovalAnswer,
  CloudExternalApprovalRequest,
} from "../../../shared/cloudExternalApproval";
import { Dialog, type DialogAction } from "../ui/dialog";
import { isImeComposing } from "../../lib/imeComposition";
import { BRAND } from "../../../shared/brand";

const KEY_ARM_DELAY_MS = 600;
const DIALOG_TEST_ID = "cloud-external-approval-dialog";

export function CloudExternalApprovalHost(): JSX.Element | null {
  const [approvals, setApprovals] = useState<CloudExternalApprovalRequest[]>([]);

  useEffect(() => {
    const cloudApi = window.ade?.cloud;
    if (!cloudApi?.listExternalApprovals || !cloudApi?.onExternalApprovalsChanged) return;
    let active = true;
    let receivedLiveUpdate = false;
    const unsubscribe = cloudApi.onExternalApprovalsChanged((next) => {
      receivedLiveUpdate = true;
      if (active) setApprovals(next);
    });
    void cloudApi.listExternalApprovals()
      .then((initial) => {
        if (active && !receivedLiveUpdate && Array.isArray(initial)) setApprovals(initial);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const current = approvals[0] ?? null;
  if (!current) return null;
  return (
    <CloudExternalApprovalDialog
      key={current.id}
      request={current}
      waitingCount={approvals.length - 1}
    />
  );
}

function CloudExternalApprovalDialog({
  request,
  waitingCount,
}: {
  request: CloudExternalApprovalRequest;
  waitingCount: number;
}): JSX.Element {
  const openedAt = useRef(Date.now());
  const answered = useRef(false);

  const respond = (answer: CloudExternalApprovalAnswer) => {
    if (answered.current) return;
    answered.current = true;
    const fn = window.ade?.cloud?.respondExternalApproval;
    if (!fn) {
      answered.current = false;
      return;
    }
    void fn(request.id, answer).catch(() => {
      answered.current = false;
    });
  };
  const armed = () => Date.now() - openedAt.current >= KEY_ARM_DELAY_MS;
  const respondRef = useRef(respond);
  respondRef.current = respond;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || isImeComposing(event) || event.repeat) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(`[data-testid="${DIALOG_TEST_ID}"]`)) return;
      if (target.closest("button")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!armed()) return;
      respondRef.current({ decision: "accept", choice: "yes", byPerson: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const alwaysOptions = request.laneCard?.alwaysAllowOptions ?? [];
  const actions: DialogAction[] = [];

  for (const option of alwaysOptions) {
    actions.push({
      label: option.label,
      variant: "link",
      onClick: () => respond({ decision: "accept", choice: option.value, byPerson: true }),
    });
  }
  actions.push({
    label: "Not now",
    variant: "secondary",
    onClick: () => respond({ decision: "decline", byPerson: true }),
  });
  if (request.alternative) {
    actions.push({
      label: request.alternative.label,
      variant: "secondary",
      onClick: () => respond({ decision: "accept", choice: "alternative", byPerson: true }),
    });
  }
  actions.push({
    label: request.confirmLabel,
    variant: "solid",
    onClick: () => respond({ decision: "accept", choice: "yes", byPerson: true }),
  });

  const descriptionLines = [
    `${BRAND.CLOUD_NAME} · ${request.callerLabel}`,
    request.body,
    request.laneCard?.limitNotice ? request.laneCard.limitNotice : null,
    request.launchId ? `Launch id: ${request.launchId}` : null,
    waitingCount > 0
      ? `${waitingCount} more ${waitingCount === 1 ? "approval is" : "approvals are"} waiting.`
      : null,
  ].filter(Boolean);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) respond({ decision: "decline", byPerson: true });
      }}
      role="alertdialog"
      size="md"
      tone="accent"
      icon={<Cloud size={16} weight="fill" />}
      title={request.question}
      description={descriptionLines.join("\n\n")}
      hideClose
      closeOnScrimClick={false}
      preventAutoFocus
      onEscapeKeyDown={(event) => {
        if (!armed()) event.preventDefault();
      }}
      testId={DIALOG_TEST_ID}
      actions={actions}
    />
  );
}
