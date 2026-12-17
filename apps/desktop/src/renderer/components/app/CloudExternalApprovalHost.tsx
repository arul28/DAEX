/**
 * App-level native approval card for DAEX Cloud actions invoked outside a
 * DAEX chat (terminal CLI or DAEX MCP). Every desktop window displays the same
 * pending approval; answering in any window (or via the paired iPhone push
 * notification) clears it everywhere.
 *
 * Mirrors `BrowserAgentAccessPrompt.tsx`: Enter/Esc are disarmed briefly after
 * mount so a person typing in a composer never approves spend by accident.
 *
 * Privacy: `Dialog` leaves `title`/`description`/`actions` unmasked for replay
 * (`data-ph-unmask=""`) while masking `titleContent` and `children`. Every
 * dynamic string that can carry a machine name, lane name, launch id, or
 * repository name lives inside `titleContent` or `children`.
 */
import { useEffect, useRef, useState } from "react";
import { Cloud } from "@phosphor-icons/react";
import type {
  CloudExternalApprovalInput,
  CloudExternalApprovalRequest,
} from "../../../shared/cloudExternalApproval";
import { Dialog, type DialogAction } from "../ui/dialog";
import { Banner } from "../ui/notice/Banner";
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
      .catch(() => {
        // Main process logs fetch errors; live pushes still arrive when connected.
      });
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
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [activeActionKey, setActiveActionKey] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const respond = (answer: CloudExternalApprovalInput, actionKey: string) => {
    if (submittingRef.current) return;
    const fn = window.ade?.cloud?.respondExternalApproval;
    if (!fn) {
      setSubmitError(`${BRAND.NAME} couldn't reach the runtime to record your answer.`);
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setActiveActionKey(actionKey);
    setSubmitError(null);
    void fn(request.id, answer).catch((error: unknown) => {
      submittingRef.current = false;
      setSubmitting(false);
      setActiveActionKey(null);
      setSubmitError(error instanceof Error ? error.message : String(error));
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
      if (!armed() || submittingRef.current) return;
      respondRef.current({ decision: "accept", choice: "yes" }, "confirm");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const alwaysOptions = request.laneCard?.alwaysAllowOptions ?? [];
  const actions: DialogAction[] = [
    {
      label: "Not now",
      variant: "secondary",
      disabled: submitting,
      busy: activeActionKey === "decline",
      onClick: () => respond({ decision: "decline" }, "decline"),
    },
  ];
  if (request.alternative) {
    actions.push({
      label: request.alternative.label,
      variant: "secondary",
      disabled: submitting,
      busy: activeActionKey === "alternative",
      onClick: () => respond({ decision: "accept", choice: "alternative" }, "alternative"),
    });
  }
  actions.push({
    label: request.confirmLabel,
    variant: "solid",
    disabled: submitting,
    busy: activeActionKey === "confirm",
    onClick: () => respond({ decision: "accept", choice: "yes" }, "confirm"),
  });

  const detailNotes = [
    request.confirmDetail ? `${request.confirmLabel}: ${request.confirmDetail}` : null,
    request.alternative?.detail ? `${request.alternative.label}: ${request.alternative.detail}` : null,
  ].filter((line): line is string => Boolean(line));

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !submitting) respond({ decision: "decline" }, "decline");
      }}
      role="alertdialog"
      size="md"
      tone="accent"
      icon={<Cloud size={16} weight="fill" />}
      title={`${BRAND.CLOUD_NAME} approval`}
      titleContent={<span>{request.question}</span>}
      description={`${BRAND.CLOUD_NAME} · ${request.callerLabel}`}
      hideClose
      dismissible={!submitting}
      closeOnScrimClick={false}
      preventAutoFocus
      onEscapeKeyDown={(event) => {
        if (!armed() || submitting) event.preventDefault();
      }}
      testId={DIALOG_TEST_ID}
      actions={actions}
    >
      <div className="flex flex-col gap-2.5 text-[13px] leading-[1.45] text-[var(--color-fg-muted)]">
        <p className="m-0 whitespace-pre-line text-[var(--color-fg)]">{request.body}</p>
        {detailNotes.map((line) => (
          <p key={line} className="m-0 text-[12px] text-[var(--color-fg-muted)]">
            {line}
          </p>
        ))}
        {request.launchId ? (
          <p className="m-0 font-mono text-[11px] text-[var(--color-fg-muted)]">
            Launch id: {request.launchId}
          </p>
        ) : null}
        {alwaysOptions.length > 0 ? (
          <div className="mt-1 flex flex-col gap-1.5 border-t border-[var(--color-border)] pt-2.5">
            <div className="flex flex-wrap gap-2">
              {alwaysOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  disabled={submitting}
                  onClick={() => respond({ decision: "accept", choice: option.value }, option.value)}
                  className="cursor-pointer rounded-md border border-[var(--color-border)] bg-transparent px-2.5 py-1 text-left text-[12px] font-medium text-[var(--color-fg)] transition-colors hover:bg-[var(--color-bg-subtle)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {option.label}
                </button>
              ))}
            </div>
            {request.laneCard?.alwaysAllowNote ? (
              <p className="m-0 text-[11.5px] text-[var(--color-fg-muted)]">
                {request.laneCard.alwaysAllowNote}
              </p>
            ) : null}
          </div>
        ) : null}
        {waitingCount > 0 ? (
          <p className="m-0 text-[12px] text-[var(--color-fg-muted)]">
            {waitingCount} more {waitingCount === 1 ? "approval is" : "approvals are"} waiting.
          </p>
        ) : null}
        {submitError ? (
          <Banner
            layout="inline"
            model={{
              id: "cloud-external-approval-error",
              tone: "error",
              title: "Could not submit your answer",
              error: submitError,
              report: {
                surface: "cloud_external_approval",
                code: "respond_failed",
                technicalDetail: submitError,
              },
            }}
          />
        ) : null}
      </div>
    </Dialog>
  );
}
