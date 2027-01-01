import { useEffect, useState } from "react";
import { THIS_MACHINE_ID, THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { plainErrorText } from "../../lib/plainError";
import { primarySessionLabel } from "../../lib/sessions";
import { useLatestCallback } from "../../lib/stableIdentity";
import { rootAppStoreApi } from "../../state/appStore";
import { showToast } from "../app/toast/toastStore";
import type { NewBotAdopt } from "../bots/NewBotSheet";
import { collectLeadManagedChildren, promoteSessionToLead, setSessionLead } from "./leadApi";

type LeadTarget = { session: TerminalSessionSummary; binding: OpenProjectBinding | null };

/** Each project's mounted Work page, and the reviews that wait for a page that is not open (any more), one window at a time. */
const reviewPages = new Map<string, (target: LeadTarget) => void>();
const waitingReviews = new Map<string, LeadTarget[]>();

function nextWaitingReview(projectKey: string): LeadTarget | null {
  const next = waitingReviews.get(projectKey)?.shift() ?? null;
  if (!waitingReviews.get(projectKey)?.length) waitingReviews.delete(projectKey);
  return next;
}

/** Opens Delete Lead again on the project's Work page, now or once it is there. */
function reviewLeadDelete(projectKey: string, target: LeadTarget): void {
  const open = reviewPages.get(projectKey);
  if (open) open(target);
  else waitingReviews.set(projectKey, [...(waitingReviews.get(projectKey) ?? []), target]);
}

/** What the Work tab's menus do to a Lead, and which of its three surfaces (customizer, delete dialog, scout sheet) is open. */
export function useLeadActions({
  listSessions,
  lanes,
  projectBinding,
  resolvePin,
  onDeletePlainChat,
}: {
  listSessions: readonly TerminalSessionSummary[];
  lanes: readonly LaneSummary[];
  projectBinding: OpenProjectBinding | null;
  /** The machine a session runs on, for a menu that did not say. */
  resolvePin: (session: TerminalSessionSummary) => OpenProjectBinding | null;
  /** A Lead that manages nothing is deleted like any chat. */
  onDeletePlainChat: (session: TerminalSessionSummary, pin: OpenProjectBinding | null) => void;
}) {
  const [customizeTarget, setCustomizeTarget] = useState<(LeadTarget & { anchor: { x: number; y: number } }) | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LeadTarget | null>(null);
  const [adoptAsScout, setAdoptAsScout] = useState<NewBotAdopt | null>(null);

  const projectKey = projectBinding?.key ?? "";
  useEffect(() => {
    reviewPages.set(projectKey, setDeleteTarget);
    const waiting = nextWaitingReview(projectKey);
    if (waiting) setDeleteTarget(waiting);
    return () => {
      if (reviewPages.get(projectKey) === setDeleteTarget) reviewPages.delete(projectKey);
    };
  }, [projectKey]);

  const promote = useLatestCallback((session: TerminalSessionSummary, pin?: OpenProjectBinding | null) => {
    void promoteSessionToLead(session, pin ?? resolvePin(session));
  });

  const demote = useLatestCallback((session: TerminalSessionSummary, pin?: OpenProjectBinding | null) => {
    void setSessionLead(
      { sessionId: session.id, lead: null },
      pin ?? resolvePin(session),
      session.lead ?? null,
    ).catch((error: unknown) => {
      showToast({
        title: "Couldn't demote Lead",
        message: plainErrorText(error, "Please try again."),
        tone: "error",
      });
    });
  });

  const customize = useLatestCallback((
    session: TerminalSessionSummary,
    anchor: { x: number; y: number },
    pin?: OpenProjectBinding | null,
  ) => {
    setCustomizeTarget({ session, anchor, binding: pin ?? resolvePin(session) });
  });

  const saveAsScout = useLatestCallback((
    session: TerminalSessionSummary,
    runtimePin?: OpenProjectBinding | null,
    machineName?: string | null,
    machineId?: string | null,
  ) => {
    const pin = runtimePin ?? resolvePin(session);
    const remote = pin?.kind === "remote" ? pin : null;
    setAdoptAsScout({
      machineId: machineId || (remote ? remote.targetId : THIS_MACHINE_ID),
      machineKey: remote ? remote.targetId : null,
      machineName: machineName || (remote ? remote.runtimeName || "Remote" : THIS_MACHINE_NAME),
      sessionId: session.id,
      title: primarySessionLabel(session),
    });
  });

  const deleteLead = useLatestCallback((session: TerminalSessionSummary, runtimePin?: OpenProjectBinding | null) => {
    const pin = runtimePin ?? resolvePin(session);
    const managed = collectLeadManagedChildren({
      leadSessionId: session.id,
      localSessions: listSessions,
      localLanes: lanes,
      localBinding: projectBinding,
      crossMachineSlices: rootAppStoreApi.getState().crossMachineLanesByMachineId,
    });
    if (managed.length === 0) onDeletePlainChat(session, pin);
    else setDeleteTarget({ session, binding: pin });
  });

  return {
    promote,
    demote,
    customize,
    saveAsScout,
    deleteLead,
    customizeTarget,
    closeCustomize: () => setCustomizeTarget(null),
    deleteTarget,
    closeDelete: () => setDeleteTarget(nextWaitingReview(projectKey)),
    /** Delete Lead again, for a delete that left something: with nothing left to manage, there is still the window's own check. */
    reviewDelete: (session: TerminalSessionSummary, binding: OpenProjectBinding | null) => reviewLeadDelete(projectKey, { session, binding }),
    adoptAsScout,
    closeAdoptAsScout: () => setAdoptAsScout(null),
  };
}
