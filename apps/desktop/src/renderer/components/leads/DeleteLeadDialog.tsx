import { useEffect, useMemo, useRef, useState } from "react";
import { Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { rootAppStoreApi, useAppStoreApi } from "../../state/appStore";
import { cancelCrossMachineOptimisticChatSession } from "../../state/crossMachineLanes";
import { borrowedRunnersWarningForLead, useBorrowedWarning } from "../cloudLane/cloudRunnerDeleteNotice";
import { useLaneDeleteRun } from "../lanes/laneDelete/LaneDeleteDialog";
import {
  jumpToLaneDeleteBlocker,
  LaneDeleteFooterStatus,
  LaneDeleteForm,
} from "../lanes/laneDelete/LaneDeleteForm";
import { useLaneDelete, type LaneDeleteTarget } from "../lanes/laneDelete/laneDeletePlan";
import { Dialog } from "../ui/dialog";
import { LeadAvatar } from "./LeadAvatar";
import { chatKey, leadAttempt, leadProgress } from "./deleteLeadAttempt";
import {
  buildLeadLaneRows, isTerminal, leadSources, parentOf, readLeadSource, requireSource,
  type LeadLaneRow, type LeadSource,
} from "./deleteLeadPlan";

type DeleteLeadDialogProps = {
  session: TerminalSessionSummary;
  /** The machine the Lead runs on. */
  binding: OpenProjectBinding | null;
  localSessions: readonly TerminalSessionSummary[];
  localLanes: readonly LaneSummary[];
  onClose: () => void;
  /** Deletes the Lead chat itself, with no question of its own. Throws when it could not. */
  onDeleteLeadChat: (
    session: TerminalSessionSummary,
    binding: OpenProjectBinding | null,
    options: { keepSubagents: boolean },
  ) => Promise<void>;
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const count = (n: number, noun: string) => n ? `${n} ${noun}${n === 1 ? "" : "s"}` : null;

export function DeleteLeadDialog(props: DeleteLeadDialogProps) {
  const { binding, onClose, onDeleteLeadChat } = props;
  const [session] = useState(props.session);
  const title = primarySessionLabel(session);
  const store = useAppStoreApi();
  const latest = useRef(props);
  latest.current = props;
  const [pin] = useState(() => binding ?? store.getState().projectBinding);
  const current = () => {
    const tab = store.getState().projectBinding;
    const now = latest.current;
    if (now.session.id !== session.id || (now.binding ?? tab)?.key !== pin?.key) return [];
    return leadSources(tab, now.localLanes, now.localSessions, rootAppStoreApi.getState().crossMachineLanesByMachineId);
  };
  const [sources, setSources] = useState<LeadSource[]>([]);
  const [loadError, setLoadError] = useState("");
  const [alreadyDeleted, setAlreadyDeleted] = useState(false);
  const [load, setLoad] = useState(0);
  const [running, setRunning] = useState(false);
  const busy = useRef(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [retry, setRetry] = useState(false);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [arrivals, setArrivals] = useState<Set<string>>(new Set());
  const [progress] = useState(leadProgress);
  // Bumped whenever `progress` mutates (partial deletes or confirmed-deleted reconciliation).
  const [, setProgressVersion] = useState(0);
  const deleteLanes = useLaneDeleteRun();

  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    setAlreadyDeleted(false);
    const open = async () => {
      await Promise.resolve();
      if (cancelled) return;
      const original = current();
      const owner = original.find((source) => source.pin.key === pin?.key);
      if (!owner || owner.state === "off") throw new Error("The Lead's computer isn't connected.");
      let leadMissingFromLiveOwner = false;
      const result = await Promise.all(original.map(async (source) => {
        if (source.state === "off") return source;
        const read = await readLeadSource(source, current);
        if (source.state === "live") {
          const liveIds = new Set(read.answer.map((item) => item.id));
          for (const cached of source.sessions) {
            if (!liveIds.has(cached.id)) {
              cancelCrossMachineOptimisticChatSession(source.pin, cached.id);
            }
          }
          if (source.pin.key === pin?.key && !liveIds.has(session.id)) {
            cancelCrossMachineOptimisticChatSession(source.pin, session.id);
            leadMissingFromLiveOwner = true;
          }
        }
        return read.source;
      }));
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
    if (progress.lanes.has(key)) return stays("Deleted");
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
      usedBy: shared ? "Also used outside this Lead." : arrivals.has(key) ? "New lane" : null,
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
  const selectedLaneRows = plan.picked.filter((row) => row.target.place.kind !== "chats" && !progress.lanes.has(row.target.key));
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
      if (progress.chats.has(key)) continue;
      if (row.kind === "chats" && (row.source.state === "gone" || row.source.state === "asleep")
        && state.ticked && !state.choices.keepChats.on && (ticks[key] ?? !arrivals.has(key))) {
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
    if (!forced.size || progress.chats.has(chatKey(row, chat.id))) continue;
    const visited = new Set<string>();
    for (let id = parents.get(chat.id); id && !visited.has(id); id = parents.get(id)) {
      visited.add(id);
      const parent = forced.get(id);
      if (!parent) continue;
      // A kept copy loses the account's other-computer protection once the
      // computer is deleted. Don't promise Keep under a saved parent then.
      if (row.kind === "cloud" && (progress.lanes.has(row.key) || (state.ticked && state.choices.keepChats.on))) {
        conflict = `Keep the parent chat too or leave ${row.laneName} on its computer. Its saved chats go with their parent.`;
        continue;
      }
      if (row.source.state !== "gone" && (row.source.state !== "asleep" || parent.savedKey !== row.source.savedKey)) {
        if (row.source.cloud && (!state.ticked || state.choices.keepChats.on || row.kind === "chats")) protectedComputers.add(row.source);
        continue;
      }
      if (!state.ticked || state.choices.keepChats.on) {
        conflict = `A saved chat in ${row.laneName} goes with its parent. Keep the parent too or turn off Keep chats here.`;
      }
      locked.set(chatKey(row, chat.id), id);
    }
  }
  const display = rows.map((row) => {
    const state = planned.get(row.key)!;
    const { source } = row;
    const done = progress.lanes.has(row.key);
    const chats = row.chats.map((chat) => {
      const { session: item, role } = chat;
      const key = chatKey(row, item.id);
      const chatDeleted = progress.chats.has(key);
      const finished = done || chatDeleted;
      // Only helper ("crew") chats are individually toggleable in chats-only rows or when the Lead's own worktree lane stays.
      const individual = role === "crew" && (row.kind === "chats" || (row.own && !state.ticked));
      const released = progress.released.has(key);
      if (released && !individual && state.ticked && !state.choices.keepChats.on) {
        conflict = `A chat in ${row.laneName} was already released. Keep chats or untick the lane.`;
      }
      const fixed = locked.has(key) || (leadGone && pin?.key === source.pin.key);
      const laneDeleting = row.kind !== "chats" && state.ticked;
      const checked = !finished && !released && (
        role === "lead"
        || (laneDeleting && !state.choices.keepChats.on)
        || (individual && !state.choices.keepChats.on && (fixed || (ticks[key] ?? !arrivals.has(key))))
      );
      if (role !== "lead" && checked && !state.choices.keepChats.on && (state.ticked || row.own)) {
        selected.add(key);
        if (individual) chatIds.push(item.id);
        if (isTerminal(chat)) terminals++;
      }
      return {
        ...chat,
        checked,
        done: chatDeleted,
        isNew: arrivals.has(key),
        onChange: individual && !finished && !released && !fixed && !state.choices.keepChats.on
          ? (on: boolean) => setTicks((prev) => ({ ...prev, [key]: on })) : undefined,
      };
    });
    const leadDetails = {
      own: row.own,
      mark: row.mark,
      still: source.state !== "live",
      permanent: source.state === "gone",
      done,
      chats,
      error: errors[row.key],
      computer: source.cloud ? BRAND.CLOUD_NAME : source.name + (source.state === "off" ? ", off" : ""),
    };
    return { ...state, target: { ...state.target, leadDetails } };
  });

  const borrowedWarning = useBorrowedWarning(sources.filter((s) => s.state === "live").map((s) => s.pin), () =>
    borrowedRunnersWarningForLead(session.id, {
      chatIds,
      laneIds: selectedLaneRows.flatMap(({ target, choices }) => target.place.kind === "local" || !choices.keepChats.on ? [target.laneId] : []),
      instanceIds: selectedLaneRows.flatMap(({ target, choices }) => target.place.kind === "cloud" && !choices.keepChats.on ? [target.place.instanceId] : []),
      leadComputerGone: leadGone,
    }, sources.flatMap((source) => source.sessions)));

  const blocked = loadError || conflict || (!own ? "Checking chats…" : plan.blocked);

  const mergeAdded = (addedMap: Map<string, Map<string, TerminalSessionSummary>>, failure: Record<string, string>) => {
    if (!addedMap.size || !pin) return;
    const next = sources.map((source) => {
      const extras = addedMap.get(source.pin.key);
      return extras ? { ...source, sessions: [...source.sessions, ...extras.values()] } : source;
    });
    const fresh = new Set<string>();
    let addedCount = 0;
    for (const row of buildLeadLaneRows(session, pin, next)) {
      const previous = rows.find((entry) => entry.key === row.key);
      if (!previous) fresh.add(row.key);
      for (const { session: item } of row.chats) {
        if (previous?.chats.some((chat) => chat.session.id === item.id)) continue;
        fresh.add(chatKey(row, item.id));
        addedCount++;
        if (row.kind !== "chats") plan.setTicked(row.key, false);
      }
    }
    setSources(next);
    setArrivals((before) => new Set([...before, ...fresh]));
    failure.lead = `${count(addedCount, "new chat")} arrived. Review ${addedCount === 1 ? "it" : "them"}, then try again.`;
  };

  const confirm = async () => {
    if (!pin || !own || blocked || busy.current) return;
    busy.current = true;
    setRunning(true);
    setErrors({});
    const failure: Record<string, string> = {};
    try {
      const attempt = leadAttempt({
        lead: session, pin, sources, rows, current, picks: picked, selected, locked, progress, protectedComputers,
        deleteLead: () => onDeleteLeadChat(session, pin, { keepSubagents: !leadGone }),
        deleteOwnLane: async (ownPick) => {
          const res = await deleteLanes([ownPick], undefined, { preflight: false, inlineFailures: true });
          if (!res.done) {
            const firstStays = res.outcomes[0]?.stays.join(" ");
            throw new Error(firstStays || `Couldn't delete ${ownPick.target.laneName}.`);
          }
        },
      });

      // 1. Preflight ALL selected lanes and affected computers BEFORE deleting anything.
      const pre = await attempt.preflight();
      if (Object.keys(pre.freshWork).length) plan.applyFreshWork(pre.freshWork);
      if (attempt.confirmedDeleted.size > 0) setProgressVersion((n) => n + 1);
      if (!pre.ok) {
        Object.assign(failure, pre.issues);
        if (pre.leadError) failure.lead = pre.leadError;
        mergeAdded(attempt.added, failure);
        // Freeze choices on blocked lanes so retry never silently changes scope.
        for (const pick of picked) {
          if (pre.issues[pick.target.key] && pick.target.place.kind !== "chats") {
            plan.setChoice("localBranch", pick.choices.localBranch, pick.target.key);
            plan.setChoice("githubBranch", pick.choices.githubBranch, pick.target.key);
            plan.setChoice("keepChats", pick.choices.keepChats, pick.target.key);
          }
        }
        const jumpKey = Object.keys(pre.issues)[0];
        if (jumpKey) window.requestAnimationFrame(() => jumpToLaneDeleteBlocker(jumpKey));
        return;
      }

      // 2. Preflight passed — run deletions (with execution-time checks still active for races).
      const result = await deleteLanes(
        attempt.picks,
        { name: title, remove: attempt.removeLead },
        { preflight: false, inlineFailures: true },
      );
      if (result.done) return onClose();
      for (const { pick, deleted, stays } of result.outcomes) {
        const { key, place } = pick.target;
        if (deleted) {
          if (place.kind !== "chats") {
            progress.lanes.add(key);
            if (!pick.choices.keepChats) {
              const row = rows.find((entry) => entry.key === key)!;
              for (const chat of row.chats) progress.chats.add(chatKey(row, chat.session.id));
            }
          }
          continue;
        }
        failure[key] = stays.join(" ") || "This lane stayed.";
        if (place.kind !== "chats") {
          // Freeze effective choices before another work check so retry never silently changes scope.
          plan.setChoice("localBranch", pick.choices.localBranch, key);
          plan.setChoice("githubBranch", pick.choices.githubBranch, key);
          plan.setChoice("keepChats", pick.choices.keepChats, key);
          const source = rows.find((row) => row.key === key)!.source;
          try {
            requireSource(source, current());
            plan.checkAgain(key);
          } catch (error) {
            failure[key] = message(error);
          }
        }
      }
      // Cross-check live sources against Recently Deleted so any chats confirmed already
      // deleted on a remote machine immediately drop from pending counts on Retry.
      await attempt.reconcileConfirmedDeleted();
      for (const row of rows) {
        if (row.source.state !== "live") continue;
        for (const chat of row.chats) {
          if (attempt.confirmedDeleted.has(chatKey(row, chat.session.id))) {
            cancelCrossMachineOptimisticChatSession(row.source.pin, chat.session.id);
          }
        }
      }
      setProgressVersion((n) => n + 1);
      if (attempt.added.size) {
        mergeAdded(attempt.added, failure);
      } else if (!Object.keys(failure).length) {
        failure.lead = result.subjectError || "The Lead couldn't be deleted.";
      }
      const firstRowFailure = Object.keys(failure).find((key) => key !== "lead");
      if (firstRowFailure) window.requestAnimationFrame(() => jumpToLaneDeleteBlocker(firstRowFailure));
    } catch (error) {
      failure.lead = message(error);
    } finally {
      setErrors(failure);
      setRetry(true);
      setRunning(false);
      busy.current = false;
    }
  };

  const notes = [
    rows.some((row) => row.source.state === "asleep" && row.kind !== "cloud")
      && "There may be more chats on the sleeping computer.",
  ].filter(Boolean).join(" ");

  const stayedLanes = rows.filter((row) =>
    row.kind !== "chats" && !progress.lanes.has(row.key) && !(planned.get(row.key)?.ticked ?? false),
  ).length;
  const helperChatCount = selected.size - terminals;
  const liveParts = [
    "Lead",
    count(selectedLaneRows.length, "lane"),
    count(helperChatCount, "chat"),
    count(terminals, "terminal"),
  ].filter(Boolean);
  const summaryText = own
    ? `Deletes ${liveParts.join(", ")}${stayedLanes > 0 ? ` · ${stayedLanes} ${stayedLanes === 1 ? "lane stays" : "lanes stay"}` : ""}`
    : null;

  const deletedCount = progress.lanes.size + progress.chats.size;
  const remainingCount = 1 + selectedLaneRows.length + selected.size;
  const progressSummary = retry && deletedCount > 0
    ? { deleted: deletedCount, remaining: remainingCount, noun: deletedCount === 1 ? "item" : "items" }
    : null;

  const firstErrorKey = Object.keys(errors).find((key) => key !== "lead" && !progress.lanes.has(key));
  const extraBlocker = loadError
    ? { text: loadError, tone: "blocker" as const }
    : conflict
      ? { text: conflict, tone: "blocker" as const }
      : !plan.blockers.length && firstErrorKey
        ? { key: firstErrorKey, text: errors[firstErrorKey]!, tone: "blocker" as const }
        : !plan.blockers.length && errors.lead
          ? { text: errors.lead, tone: "blocker" as const }
          : null;

  const ownLaneWillDelete = own != null && own.kind !== "chats" && (planned.get(own.key)?.ticked ?? false);
  const dialogDescription = ownLaneWillDelete
    ? "Deletes this Lead, its lane, and the lanes you selected."
    : "Deletes this Lead and the lanes you selected. Its own lane stays.";

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !busy.current) onClose(); }}
      title={`Delete ${title}?`}
      description={dialogDescription}
      icon={session.lead ? <LeadAvatar lead={session.lead} seed={title} size={24} /> : <Trash size={16} weight="duotone" />}
      tone="error"
      width={660}
      dismissible={!running}
      testId="delete-lead-dialog"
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
              label: running ? "Deleting…" : retry ? "Retry remaining" : "Delete Lead",
              onClick: () => { void confirm(); },
              disabled: running || !!blocked,
              variant: "solid",
            },
          { label: "Cancel", onClick: onClose, disabled: running, variant: "secondary" },
        ]}
    >
      {retry && !running && errors.lead ? (
        <div className="lane-del-notice" data-tone="error" role="alert" style={{ marginBottom: 12 }}>
          <div className="lane-del-notice-line">
            <span className="lane-del-notice-text"><strong>Lead wasn&apos;t deleted</strong> — {errors.lead}</span>
          </div>
        </div>
      ) : null}
      <LaneDeleteForm
        plan={{ ...plan, rows: display, picked: display.filter((row) => row.ticked) }}
        disabled={running}
        onLeave={() => { if (!busy.current) onClose(); }}
        borrowedWarning={borrowedWarning}
        alwaysList
        completedKeys={progress.lanes}
        rowErrors={errors}
        progressSummary={progressSummary}
        note={notes || undefined}
      />
    </Dialog>
  );
}
