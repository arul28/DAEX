import { useEffect, useMemo, useRef, useState } from "react";
import { Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { captureError } from "../../../shared/sentry/capture";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { rootAppStoreApi, useAppStoreApi, type AppStoreApi } from "../../state/appStore";
import { cancelCrossMachineOptimisticChatSession } from "../../state/crossMachineLanes";
import { deletePartsSummary, showDeleteRow, type DeletePart } from "../app/toast/deleteRow";
import { openDeletedLanesAction } from "../app/toast/savedLaneActions";
import type { ToastCardAction } from "../app/toast/toastStore";
import { borrowedRunnersWarningForLead, useBorrowedWarning } from "../cloudLane/cloudRunnerDeleteNotice";
import { useLaneDeleteRun } from "../lanes/laneDelete/LaneDeleteDialog";
import {
  formatSelectedRemoteBranchesSummary,
  LaneDeleteBulkRemoteBar,
  LaneDeleteFooterStatus,
  LaneDeleteForm,
} from "../lanes/laneDelete/LaneDeleteForm";
import { leadDeleteReport, type LaneDeleteOutcome } from "../lanes/laneDelete/laneDeleteRun";
import { useLaneDelete, type LaneDeletePick, type LaneDeleteTarget } from "../lanes/laneDelete/laneDeletePlan";
import { Dialog } from "../ui/dialog";
import { LeadAvatar } from "./LeadAvatar";
import { chatKey, leadAttempt, leadProgress } from "./deleteLeadAttempt";
import {
  buildLeadLaneRows, isTerminal, leadSources, parentOf, readLeadSource, resolveLeadSourcesForDelete,
  type LeadLaneRow, type LeadSource,
} from "./deleteLeadPlan";

type DeleteLeadDialogProps = {
  session: TerminalSessionSummary;
  /** The machine the Lead runs on. */
  binding: OpenProjectBinding | null;
  localSessions: readonly TerminalSessionSummary[];
  localLanes: readonly LaneSummary[];
  /** Live reader for the active tab's lanes and sessions so background deletion stays fresh after the dialog unmounts. */
  getLocalState?: () => { lanes: readonly LaneSummary[]; sessions: readonly TerminalSessionSummary[] };
  onClose: () => void;
  /** Deletes the Lead chat itself, with no question and no notice of its own. Resolves with its Undo; throws when it could not. */
  onDeleteLeadChat: (
    session: TerminalSessionSummary,
    binding: OpenProjectBinding | null,
    options: { keepSubagents: boolean; allowAtRest?: boolean; beforeRetry?: () => Promise<void | "proceed" | "already_deleted"> },
  ) => Promise<ToastCardAction | null>;
  /** Finalizes local UI state when a Lead delete with a lost reply is confirmed in Recently Deleted. Resolves with its Undo. */
  onLeadReconciledDeleted?: (session: TerminalSessionSummary, binding: OpenProjectBinding | null) => Promise<ToastCardAction | null>;
  /** Opens this window again, for a delete that left something. */
  onReview: (session: TerminalSessionSummary, binding: OpenProjectBinding | null) => void;
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const count = (n: number, noun: string) => n ? `${n} ${noun}${n === 1 ? "" : "s"}` : null;

/** Tracks Lead deletes currently running in the background so reopening the dialog never spawns a duplicate delete. */
const inFlightLeadDeletes = new Set<string>();
const leadDeleteKey = (pinKey: string, sessionId: string) => `${pinKey}\u0000${sessionId}`;

/**
 * Decides whether a Lead on a sleeping cloud computer can safely be deleted at
 * rest (without waking the computer) and which other cloud computers must stay
 * alive to protect kept descendants from account-side saved-delete cascades.
 */
export function evaluateSleepingLeadAtRest(input: {
  own: LeadLaneRow | undefined;
  rows: readonly LeadLaneRow[];
  selectedChats: ReadonlySet<string>;
  deletingCloudRowKeys: ReadonlySet<string>;
}): { leadDeletesAtRest: boolean; extraProtectedComputers: LeadSource[] } {
  const { own, rows, selectedChats, deletingCloudRowKeys } = input;
  if (own?.source.state !== "asleep") {
    return { leadDeletesAtRest: false, extraProtectedComputers: [] };
  }
  const extraProtectedComputers: LeadSource[] = [];
  for (const row of rows) {
    const { source } = row;
    for (const { session: item, role } of row.chats) {
      if (role !== "crew") continue;
      const key = chatKey(row, item.id);
      if (selectedChats.has(key)) continue;
      // A kept descendant on the same sleeping computer, on a gone computer, or
      // on a cloud computer scheduled for deletion in this same operation would
      // lose other-computer protection and cascade if the Lead deleted at rest.
      const sameSleepingComputer = source.state === "asleep"
        && own.source.savedKey != null
        && source.savedKey === own.source.savedKey;
      const cloudComputerBeingDeleted = row.kind === "cloud" && deletingCloudRowKeys.has(row.key);
      const unverifiedCloudComputer = source.cloud != null && (source.state === "off" || source.state === "unavailable");
      if (source.state === "gone" || sameSleepingComputer || cloudComputerBeingDeleted || unverifiedCloudComputer) {
        return { leadDeletesAtRest: false, extraProtectedComputers: [] };
      }
      if (source.cloud) {
        extraProtectedComputers.push(source);
      }
    }
  }
  return { leadDeletesAtRest: true, extraProtectedComputers };
}

/** What the delete takes, in the order it goes: each lane's chats, then the lane, and the Lead's own lane and the Lead last. */
function leadDeleteParts(
  rows: readonly LeadLaneRow[],
  picks: readonly LaneDeletePick[],
  selected: ReadonlySet<string>,
  lead: TerminalSessionSummary,
): Omit<DeletePart, "state">[] {
  const picked = new Map(picks.map((pick) => [pick.target.key, pick]));
  return [...rows].sort((a, b) => Number(a.own) - Number(b.own)).flatMap((row) => {
    const pick = picked.get(row.key);
    const within = pick ? { within: row.key } : {};
    return [
      ...row.chats.flatMap((chat): Omit<DeletePart, "state">[] => {
        const key = chatKey(row, chat.session.id);
        if (chat.role === "lead" || !selected.has(key)) return [];
        return [{ key, name: primarySessionLabel(chat.session), kind: isTerminal(chat) ? "terminal" : "chat", ...within }];
      }),
      ...(pick && pick.target.place.kind !== "chats" ? [{ key: row.key, name: row.laneName, kind: "lane" as const }] : []),
      ...(row.own
        ? [{ key: chatKey(row, lead.id), name: "The Lead", kind: "chat" as const, ...(pick && pick.target.place.kind !== "chats" ? within : {}) }]
        : []),
    ];
  });
}

/**
 * Runs a confirmed Lead delete after the dialog has closed, completely detached
 * from the dialog's React lifecycle so unmounting never freezes live source
 * snapshots or triggers stale component state writes.
 */
async function runDeleteLeadInBackground(input: {
  session: TerminalSessionSummary;
  title: string;
  pin: OpenProjectBinding;
  store: AppStoreApi;
  getLocalState: () => { lanes: readonly LaneSummary[]; sessions: readonly TerminalSessionSummary[] };
  sources: readonly LeadSource[];
  rows: readonly LeadLaneRow[];
  picks: readonly LaneDeletePick[];
  selected: ReadonlySet<string>;
  locked: ReadonlyMap<string, string>;
  protectedComputers: ReadonlySet<LeadSource>;
  leadGone: boolean;
  leadDeletesAtRest: boolean;
  onDeleteLeadChat: DeleteLeadDialogProps["onDeleteLeadChat"];
  onLeadReconciledDeleted?: DeleteLeadDialogProps["onLeadReconciledDeleted"];
  onReview: DeleteLeadDialogProps["onReview"];
  deleteLanes: ReturnType<typeof useLaneDeleteRun>;
}): Promise<void> {
  const {
    session, title, pin, store, getLocalState, sources, rows, picks, selected, locked,
    protectedComputers, leadGone, leadDeletesAtRest, onDeleteLeadChat, onLeadReconciledDeleted, onReview, deleteLanes,
  } = input;
  const flightKey = leadDeleteKey(pin.key, session.id);
  if (inFlightLeadDeletes.has(flightKey)) return;
  inFlightLeadDeletes.add(flightKey);
  const progress = leadProgress();
  const current = () => {
    const tab = store.getState().projectBinding;
    const local = getLocalState();
    return leadSources(tab, local.lanes, local.sessions, rootAppStoreApi.getState().crossMachineLanesByMachineId);
  };

  const parts = leadDeleteParts(rows, picks, selected, session);
  const row = showDeleteRow({
    id: `lead-delete:${session.id}`,
    title: `Deleting ${title}`,
    row: { kind: "lead", name: title, lead: session.lead ?? null },
    parts,
    step: "Checking for unsaved work",
  });
  const leadKeys = new Set(rows.filter((entry) => entry.own).map((entry) => chatKey(entry, session.id)));
  const review: ToastCardAction = { label: "Review", onClick: () => onReview(session, pin) };
  const failed = (why: string) => row.finish({
    tone: "error",
    title: `${title} stays`,
    message: why,
    durationMs: 0,
    actions: [review],
    report: leadDeleteReport(why),
    replayMask: { title: true, message: true },
  }, "stays");
  let undo: ToastCardAction | null = null;
  let ownLane: LaneDeleteOutcome[] = [];

  try {
    const attempt = leadAttempt({
      lead: session,
      pin,
      sources,
      rows,
      current,
      picks,
      selected,
      locked,
      progress,
      protectedComputers,
      leadDeletesAtRest,
      onProgress: () => row.sync((part) => progress.chats.has(part.key) || (progress.leadDeleted === true && leadKeys.has(part.key))),
      deleteLead: async (beforeRetry) => {
        undo = await onDeleteLeadChat(session, pin, {
          keepSubagents: !leadGone,
          allowAtRest: leadDeletesAtRest,
          beforeRetry,
        });
      },
      onLeadReconciledDeleted: onLeadReconciledDeleted
        ? async () => { undo = await onLeadReconciledDeleted(session, pin); }
        : undefined,
      deleteOwnLane: async (ownPick) => {
        const res = await deleteLanes([ownPick], undefined, { preflight: false, row, step: true });
        ownLane = res.outcomes;
        if (!res.done) {
          const firstStays = res.outcomes[0]?.stays.join(" ");
          throw new Error(firstStays || `Couldn't delete ${ownPick.target.laneName}.`);
        }
      },
    });

    // 1. Preflight ALL selected lanes and affected computers BEFORE deleting anything.
    const pre = await attempt.preflight();
    if (!pre.ok) {
      // New chats are why everything else reads as changed too.
      const why = attempt.added.size
        ? "New chats arrived. Check them first."
        : [...new Set([pre.leadError, ...Object.values(pre.issues)].filter(Boolean))].join(" ");
      failed(why || "Check it again and try once more.");
      return;
    }

    // 2. Preflight passed — run deletions (with execution-time checks still active for races).
    const result = await deleteLanes(
      attempt.picks,
      {
        name: title,
        remove: async () => {
          await attempt.removeLead();
          return ownLane;
        },
        gone: () => ({
          summary: deletePartsSummary(parts),
          actions: [
            ...(undo ? [undo] : []),
            // A sleeping or deleted computer has no list of its own to open.
            ...(sources.some((source) => source.pin.key === pin.key && source.state === "live")
              ? [{ ...openDeletedLanesAction(pin), label: "See deleted" }] : []),
          ],
        }),
        retry: review,
      },
      { preflight: false, row },
    );
    if (!result.done) {
      await attempt.reconcileConfirmedDeleted();
      for (const row of rows) {
        if (row.source.state !== "live") continue;
        for (const chat of row.chats) {
          if (attempt.confirmedDeleted.has(chatKey(row, chat.session.id))) {
            cancelCrossMachineOptimisticChatSession(row.source.pin, chat.session.id);
          }
        }
      }
      if (progress.leadDeleted) {
        cancelCrossMachineOptimisticChatSession(pin, session.id);
      }
    }
  } catch (error) {
    captureError(error, { fingerprint: ["leads", "delete-lead-background"] });
    failed(message(error));
  } finally {
    inFlightLeadDeletes.delete(flightKey);
  }
}

export function DeleteLeadDialog(props: DeleteLeadDialogProps) {
  const { binding, onClose, onDeleteLeadChat, onLeadReconciledDeleted, onReview } = props;
  const [session] = useState(props.session);
  const title = primarySessionLabel(session);
  const store = useAppStoreApi();
  const latest = useRef(props);
  latest.current = props;
  const [pin] = useState(() => binding ?? store.getState().projectBinding);
  const getLocalState = () => (
    latest.current.getLocalState
      ? latest.current.getLocalState()
      : { lanes: latest.current.localLanes, sessions: latest.current.localSessions }
  );
  const current = () => {
    const tab = store.getState().projectBinding;
    const now = latest.current;
    if (now.session.id !== session.id || (now.binding ?? tab)?.key !== pin?.key) return [];
    const local = getLocalState();
    return leadSources(tab, local.lanes, local.sessions, rootAppStoreApi.getState().crossMachineLanesByMachineId);
  };
  const [sources, setSources] = useState<LeadSource[]>([]);
  const [loadError, setLoadError] = useState("");
  const [alreadyDeleted, setAlreadyDeleted] = useState(false);
  const [load, setLoad] = useState(0);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const submitted = useRef(false);
  const deleteLanes = useLaneDeleteRun();

  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    setAlreadyDeleted(false);
    const open = async () => {
      await Promise.resolve();
      if (cancelled) return;
      let leadMissingFromLiveOwner = false;
      const result = await resolveLeadSourcesForDelete(pin, current, readLeadSource, (source, answer) => {
        if (source.state !== "live") return;
        const liveIds = new Set(answer.map((item) => item.id));
        for (const cached of source.sessions) {
          if (!liveIds.has(cached.id)) {
            cancelCrossMachineOptimisticChatSession(source.pin, cached.id);
          }
        }
        if (source.pin.key === pin?.key && !liveIds.has(session.id)) {
          cancelCrossMachineOptimisticChatSession(source.pin, session.id);
          leadMissingFromLiveOwner = true;
        }
      });
      if (cancelled) return;
      if (leadMissingFromLiveOwner) {
        setAlreadyDeleted(true);
        setLoadError("This Lead was already deleted on its computer.");
        return;
      }
      setSources(result);
    };
    void open().catch((error) => { if (!cancelled) setLoadError(message(error)); });
    return () => { cancelled = true; };
    // The window keeps the original inventory, including parents that disappear during a partial delete.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, pin?.key]);

  const rows = useMemo(() => pin ? buildLeadLaneRows(session, pin, sources) : [],
    // The pin and session are fixed for this window.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, pin?.key, sources]);
  const own = rows.find((row) => row.own);
  const leadGone = own?.source.state === "gone";
  const targetFor = (row: LeadLaneRow): LaneDeleteTarget => {
    const { key, laneId, laneName, branchRef, source } = row;
    const base = { key, laneId, laneName, branchRef, usedBy: null, machineName: source.name };
    const chats = { kind: "chats" as const, remove: async () => { throw new Error("Confirm which chats to delete."); } };
    const stays = (why: string) => ({ ...base, place: chats, fixed: { ticked: false, why } });
    if (source.state === "off") return stays(`Nothing on ${source.name} goes. Its chats stay.`);
    if (row.kind === "unknown") return stays("This lane isn't loaded, so it stays.");
    if (row.kind === "chats") {
      const forced = leadGone && source.pin.key === pin?.key;
      return {
        ...base,
        place: forced
          ? { ...chats, cantKeep: "Their computer is gone, so they go too." }
          : { ...chats, individualTicks: true },
        fixed: { ticked: true, why: forced ? "Its saved chats go with the Lead." : "The lane stays. Only the ticked chats go." },
      };
    }
    const shared = row.chats.some(({ role }) => role === "other");
    return {
      ...base,
      usedBy: shared ? "Also used outside this Lead." : null,
      ...(row.kind === "cloud" && source.cloud
        ? {
          place: { kind: "cloud" as const, instanceId: source.cloud.instanceId, hasLane: true, pin: source.pin },
          origin: source.cloud.projectOrigin,
          unseenChats: source.state === "asleep" ? `${laneName} is asleep. Deleting it also deletes any chats missing from this list.` : null,
        }
        : {
          place: { kind: "local" as const, pin: source.pin },
          expectedSessionIds: row.chats.map(({ session: item }) => item.id),
        }),
    };
  };
  const plan = useLaneDelete({ targets: rows.map(targetFor), active: true, mayBeEmpty: true });
  const planned = new Map(plan.rows.map((row) => [row.target.key, row]));
  const picked = plan.picks();
  // Use `plan.picked` for live counts and borrowed warnings even while blockers are still unconfirmed.
  const selectedLaneRows = plan.picked.filter((row) => row.target.place.kind !== "chats");
  const selected = new Set<string>();
  const chatIds: string[] = [];
  let terminals = 0;
  // Deleting a saved chat also removes its saved descendants, even across lane rows.
  const forced = new Map<string, LeadSource>();
  const parents = new Map<string, string>();
  if (leadGone) forced.set(session.id, own.source);
  for (const row of rows) {
    const state = planned.get(row.key)!;
    for (const { session: chat, role } of row.chats) {
      const key = chatKey(row, chat.id);
      const parent = parentOf(chat);
      if (role !== "crew" || !parent) continue;
      parents.set(chat.id, parent);
      if ((row.kind === "chats" || (row.own && !state.ticked))
        && (row.source.state === "gone" || row.source.state === "asleep")
        && (row.kind !== "chats" || state.ticked)
        && !state.choices.keepChats.on
        && (ticks[key] ?? true)) {
        forced.set(chat.id, row.source);
      }
    }
  }
  let conflict = "";
  // Map each descendant to the outermost saved delete that takes it. The
  // account protects children on other live computers, including sleeping ones.
  const locked = new Map<string, string>();
  const protectedComputers = new Set<LeadSource>();
  for (const row of rows) for (const { session: chat } of row.chats) {
    const state = planned.get(row.key)!;
    if (!forced.size) continue;
    const visited = new Set<string>();
    for (let id = parents.get(chat.id); id && !visited.has(id); id = parents.get(id)) {
      visited.add(id);
      const parent = forced.get(id);
      if (!parent) continue;
      // A kept copy loses the account's other-computer protection once the
      // computer is deleted. Don't promise Keep under a saved parent then.
      if (row.kind === "cloud" && state.ticked && state.choices.keepChats.on) {
        conflict = `Keep the parent chat too or leave ${row.laneName} on its computer. Its saved chats go with their parent.`;
        continue;
      }
      if (row.source.state !== "gone" && (row.source.state !== "asleep" || parent.savedKey !== row.source.savedKey)) {
        if (row.source.cloud && (!state.ticked || state.choices.keepChats.on || row.kind === "chats")) protectedComputers.add(row.source);
        continue;
      }
      const childKey = chatKey(row, chat.id);
      const childIndividual = row.kind === "chats" || (row.own && !state.ticked);
      const childCascadesCleanly = !state.choices.keepChats.on && (
        (row.kind !== "chats" && state.ticked)
        || (childIndividual && (row.kind !== "chats" || state.ticked))
      );
      if (!childCascadesCleanly) {
        conflict = `A saved chat in ${row.laneName} goes with its parent. Keep the parent too or turn off Keep chats here.`;
      }
      locked.set(childKey, id);
    }
  }
  const deletingCloudRowKeys = new Set<string>();
  const display = rows.map((row) => {
    const state = planned.get(row.key)!;
    const { source } = row;
    if (row.kind === "cloud" && state.ticked) deletingCloudRowKeys.add(row.key);
    const chats = row.chats.map((chat) => {
      const { session: item, role } = chat;
      const key = chatKey(row, item.id);
      // Only helper ("crew") chats are individually toggleable in chats-only rows or when the Lead's own worktree lane stays.
      const individual = role === "crew" && (row.kind === "chats" || (row.own && !state.ticked));
      const fixed = locked.has(key) || (leadGone && pin?.key === source.pin.key);
      const laneDeleting = row.kind !== "chats" && state.ticked;
      const checked = role === "lead"
        || (laneDeleting && !state.choices.keepChats.on)
        || (individual && !state.choices.keepChats.on && (fixed || (ticks[key] ?? true)));
      if (role !== "lead" && checked && !state.choices.keepChats.on && (state.ticked || row.own)) {
        selected.add(key);
        if (individual) chatIds.push(item.id);
        if (isTerminal(chat)) terminals++;
      }
      return {
        ...chat,
        checked,
        done: false,
        isNew: false,
        onChange: individual && !fixed && !state.choices.keepChats.on
          ? (on: boolean) => setTicks((prev) => ({ ...prev, [key]: on })) : undefined,
      };
    });
    const leadDetails = {
      own: row.own,
      mark: row.mark,
      still: source.state !== "live",
      permanent: source.state === "gone",
      done: false,
      chats,
      computer: (source.cloud ? BRAND.CLOUD_NAME : source.name) + (source.state === "off" ? ", off" : ""),
    };
    return { ...state, target: { ...state.target, leadDetails } };
  });
  const { leadDeletesAtRest, extraProtectedComputers } = evaluateSleepingLeadAtRest({
    own,
    rows,
    selectedChats: selected,
    deletingCloudRowKeys,
  });
  for (const protectedSource of extraProtectedComputers) protectedComputers.add(protectedSource);

  const borrowedWarning = useBorrowedWarning(sources.filter((s) => s.state === "live").map((s) => s.pin), () =>
    borrowedRunnersWarningForLead(session.id, {
      chatIds,
      laneIds: selectedLaneRows.flatMap(({ target, choices }) => target.place.kind === "local" || !choices.keepChats.on ? [target.laneId] : []),
      instanceIds: selectedLaneRows.flatMap(({ target, choices }) => target.place.kind === "cloud" && !choices.keepChats.on ? [target.place.instanceId] : []),
      leadComputerGone: leadGone,
    }, sources.flatMap((source) => source.sessions)));

  const alreadyDeleting = pin != null && inFlightLeadDeletes.has(leadDeleteKey(pin.key, session.id));
  const blocked = alreadyDeleting ? "Already deleting this Lead…" : loadError || conflict || (!own ? "Checking chats…" : plan.blocked);

  const confirm = () => {
    if (!pin || !own || blocked || submitted.current) return;
    submitted.current = true;
    // Capture a live getter bound to the parent (when provided) before unmounting.
    const liveLocalState = props.getLocalState ?? (() => ({ lanes: props.localLanes, sessions: props.localSessions }));
    // Close before any async work: the corner's delete card follows the delete and the person can walk away.
    onClose();
    void runDeleteLeadInBackground({
      session,
      title,
      pin,
      store,
      getLocalState: liveLocalState,
      sources,
      rows,
      picks: picked,
      selected,
      locked,
      protectedComputers,
      leadGone,
      leadDeletesAtRest,
      onDeleteLeadChat,
      onLeadReconciledDeleted,
      onReview,
      deleteLanes,
    });
  };

  const notes = [
    rows.some((row) => row.source.state === "asleep" && row.kind !== "cloud")
      && "There may be more chats on the sleeping computer.",
  ].filter(Boolean).join(" ");

  const displayPlan = { ...plan, rows: display, picked: display.filter((row) => row.ticked) };
  const stayedLanes = rows.filter((row) =>
    row.kind !== "chats" && !(planned.get(row.key)?.ticked ?? false),
  ).length;
  const helperChatCount = selected.size - terminals;
  const remoteBranchesSummary = formatSelectedRemoteBranchesSummary(displayPlan);
  const liveParts = [
    "Lead",
    count(selectedLaneRows.length, "lane"),
    remoteBranchesSummary,
    count(helperChatCount, "chat"),
    count(terminals, "terminal"),
  ].filter(Boolean);
  const summaryText = own
    ? `Deletes ${liveParts.join(", ")}${stayedLanes > 0 ? ` · ${stayedLanes} ${stayedLanes === 1 ? "lane stays" : "lanes stay"}` : ""}`
    : null;

  const extraBlocker = loadError
    ? { text: loadError, tone: "blocker" as const }
    : conflict
      ? { text: conflict, tone: "blocker" as const }
      : null;

  const ownLaneWillDelete = own != null && own.kind !== "chats" && (planned.get(own.key)?.ticked ?? false);
  const dialogDescription = ownLaneWillDelete
    ? "Deletes this Lead, its lane, and the lanes you selected."
    : "Deletes this Lead and the lanes you selected. Its own lane stays.";

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={`Delete ${title}?`}
      description={dialogDescription}
      icon={session.lead ? <LeadAvatar lead={session.lead} seed={title} size={24} /> : <Trash size={16} weight="duotone" />}
      tone="error"
      width={660}
      testId="delete-lead-dialog"
      footerTop={!alreadyDeleted && !loadError ? <LaneDeleteBulkRemoteBar plan={displayPlan} /> : undefined}
      footerStart={(
        <LaneDeleteFooterStatus
          plan={plan}
          summaryText={summaryText}
          extraBlocker={extraBlocker}
        />
      )}
      actions={alreadyDeleted
        ? [{ label: "Close", onClick: onClose, variant: "solid" }]
        : [
          loadError
            ? { label: "Check again", onClick: () => setLoad((n) => n + 1), variant: "solid" }
            : {
              label: "Delete Lead",
              onClick: confirm,
              disabled: !!blocked,
              variant: "solid",
            },
          { label: "Cancel", onClick: onClose, variant: "secondary" },
        ]}
    >
      <LaneDeleteForm
        plan={displayPlan}
        onLeave={onClose}
        borrowedWarning={borrowedWarning}
        alwaysList
        note={notes || undefined}
      />
    </Dialog>
  );
}
