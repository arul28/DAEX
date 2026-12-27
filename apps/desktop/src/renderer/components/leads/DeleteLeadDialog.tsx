import { useEffect, useMemo, useRef, useState } from "react";
import { Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { primarySessionLabel } from "../../lib/sessions";
import { rootAppStoreApi, useAppStoreApi } from "../../state/appStore";
import { borrowedRunnersWarningForLead, useBorrowedWarning } from "../cloudLane/cloudRunnerDeleteNotice";
import { useLaneDeleteRun } from "../lanes/laneDelete/LaneDeleteDialog";
import { LaneDeleteForm } from "../lanes/laneDelete/LaneDeleteForm";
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
  const [load, setLoad] = useState(0);
  const [running, setRunning] = useState(false);
  const busy = useRef(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [retry, setRetry] = useState(false);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [arrivals, setArrivals] = useState<Set<string>>(new Set());
  const [progress] = useState(leadProgress);
  const deleteLanes = useLaneDeleteRun();

  useEffect(() => {
    let cancelled = false;
    setLoadError("");
    const open = async () => {
      await Promise.resolve();
      if (cancelled) return;
      const original = current();
      const owner = original.find((source) => source.pin.key === pin?.key);
      if (!owner || owner.state === "off") throw new Error("The Lead's computer isn't connected.");
      const result = await Promise.all(original.map(async (source) => {
        if (source.state === "off") return source;
        return (await readLeadSource(source, current)).source;
      }));
      if (!cancelled) setSources(result);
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
        ...base, place: forced ? { ...chats, cantKeep: "Their computer is gone, so they go too." } : chats,
        fixed: { ticked: true, why: forced ? "Its saved chats go with the Lead." : "The lane stays. Only the ticked chats go." },
      };
    }
    const shared = row.chats.some(({ role }) => role === "other");
    return {
      ...base,
      usedBy: shared ? "Also used outside this Lead." : arrivals.has(key) ? "New lane" : null,
      ...(row.kind === "cloud" && source.cloud
        ? { place: { kind: "cloud" as const, instanceId: source.cloud.instanceId, hasLane: true, pin: source.pin },
            origin: source.cloud.projectOrigin,
            unseenChats: source.state === "asleep" ? `${laneName} is asleep. Deleting it also deletes any chats missing from this list.` : null }
        : {
            place: { kind: "local" as const, pin: source.pin },
            expectedSessionIds: row.chats.map(({ session }) => session.id),
          }),
    };
  };
  const plan = useLaneDelete({ targets: rows.map(targetFor), active: true, mayBeEmpty: true });
  const planned = new Map(plan.rows.map((row) => [row.target.key, row]));
  const picked = plan.picks();
  const lanes = picked.filter(({ target }) => target.place.kind !== "chats");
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
      const individual = row.kind === "chats";
      const released = progress.released.has(key);
      if (released && !individual && state.ticked && !state.choices.keepChats.on) {
        conflict = `A chat in ${row.laneName} was already released. Keep chats or untick the lane.`;
      }
      const fixed = locked.has(key) || (leadGone && pin?.key === source.pin.key);
      const checked = !finished && !released && (!individual || role === "lead" ||
        (state.ticked && !state.choices.keepChats.on && (fixed || (ticks[key] ?? !arrivals.has(key)))));
      if (role !== "lead" && checked && state.ticked && !state.choices.keepChats.on) {
        selected.add(key);
        if (individual) chatIds.push(item.id);
        if (isTerminal(chat)) terminals++;
      }
      return {
        ...chat, checked, done: chatDeleted, isNew: arrivals.has(key),
        onChange: individual && role !== "lead" && !finished && !released && !fixed && state.ticked && !state.choices.keepChats.on
          ? (on: boolean) => setTicks((prev) => ({ ...prev, [key]: on })) : undefined,
      };
    });
    const leadDetails = {
      own: row.own, mark: row.mark, still: source.state !== "live", done, chats, error: errors[row.key],
      computer: source.cloud ? BRAND.CLOUD_NAME : source.name + (source.state === "off" ? ", off" : ""),
    };
    return { ...state, target: { ...state.target, leadDetails } };
  });
  const borrowedWarning = useBorrowedWarning(sources.filter((s) => s.state === "live").map((s) => s.pin), () =>
    borrowedRunnersWarningForLead(session.id, {
      chatIds,
      laneIds: lanes.flatMap(({ target, choices }) => target.place.kind === "local" || !choices.keepChats ? [target.laneId] : []),
      instanceIds: lanes.flatMap(({ target, choices }) => target.place.kind === "cloud" && !choices.keepChats ? [target.place.instanceId] : []),
      leadComputerGone: leadGone,
    }, sources.flatMap((source) => source.sessions)));

  const blocked = loadError || conflict || (!own ? "Checking chats…" : plan.blocked);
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
      });
      const result = await deleteLanes(attempt.picks, { name: title, remove: attempt.removeLead });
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
          // Freeze the effective branch choice before another work check can make it eligible.
          plan.setChoice("githubBranch", pick.choices.githubBranch, key);
          const source = rows.find((row) => row.key === key)!.source;
          try {
            requireSource(source, current());
            plan.checkAgain(key);
          } catch (error) {
            failure[key] = message(error);
          }
        }
      }
      if (attempt.added.size) {
        const next = sources.map((source) => {
          const extras = attempt.added.get(source.pin.key);
          return extras ? { ...source, sessions: [...source.sessions, ...extras.values()] } : source;
        });
        const fresh = new Set<string>();
        let added = 0;
        for (const row of buildLeadLaneRows(session, pin, next)) {
          const previous = rows.find((entry) => entry.key === row.key);
          if (!previous) fresh.add(row.key);
          for (const { session: item } of row.chats) {
            if (previous?.chats.some((chat) => chat.session.id === item.id)) continue;
            fresh.add(chatKey(row, item.id));
            added++;
            if (row.kind !== "chats") plan.setTicked(row.key, false);
          }
        }
        setSources(next);
        setArrivals((before) => new Set([...before, ...fresh]));
        failure.lead = `${count(added, "new chat")}. Check ${added === 1 ? "it" : "them"}, then try again.`;
      } else if (!Object.keys(failure).length) {
        failure.lead = result.subjectError || "The Lead couldn't be deleted.";
      }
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
    rows.some((row) => row.source.state === "gone") && "Deleting chats on a deleted computer can't be undone.",
    rows.some((row) => row.source.state === "asleep" && row.kind !== "cloud") && "There can be more chats on the sleeping computer.",
  ].filter(Boolean).join(" ");
  const parts = [count(lanes.length, "lane"), count(selected.size - terminals, "chat"), count(terminals, "terminal")].filter(Boolean);
  const suffix = parts.length > 1 ? `, ${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts.length ? ` and ${parts[0]}` : "";
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !busy.current) onClose(); }}
      title={`Delete ${title}?`}
      description="The Lead's chat goes. Its own lane stays."
      icon={session.lead ? <LeadAvatar lead={session.lead} seed={title} size={24} /> : <Trash size={16} weight="duotone" />}
      tone="error"
      size="md"
      testId="delete-lead-dialog"
      footerStart={blocked ? <span className="lane-del-note">{blocked}</span> : undefined}
      actions={[
        loadError ? { label: "Check again", onClick: () => setLoad((n) => n + 1) } : {
          label: running ? "Deleting…" : `${retry ? "Retry: delete" : "Delete"} Lead${suffix}`,
          onClick: () => { void confirm(); },
          disabled: running || !!blocked,
          variant: "solid",
        },
        { label: "Cancel", onClick: onClose, disabled: running, variant: "secondary" },
      ]}
    >
      {retry && !running ? <p role="alert">Lead not deleted. {errors.lead}</p> : null}
      <LaneDeleteForm
        plan={{ ...plan, rows: display, picked: display.filter((row) => row.ticked) }}
        disabled={running}
        onLeave={() => { if (!busy.current) onClose(); }}
        borrowedWarning={borrowedWarning}
        alwaysList
        note={notes || undefined}
      />
    </Dialog>
  );
}
