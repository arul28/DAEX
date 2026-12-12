import { READABLE_TOAST_DURATION_MS, showToast } from "../components/app/toast/toastStore";
import { describeHostStall, describeHostStorageWait } from "../../shared/connectionDiagnosis";
import type { RemoteRuntimeHostStall, RemoteRuntimeHostStorageWait } from "../../shared/types";
import { machineLabelForMachine } from "../state/adeCloudLaneIndex";

/** Older than this, a freeze no longer explains the reconnect just seen. */
const ANNOUNCE_WINDOW_MS = 5 * 60_000;
const announced = new Set<string>();

/** One past freeze of a machine, for the Connection Doctor's short history. */
export type HostStallHistoryEntry = {
  endedAt: number;
  durationMs: number;
  /** Two words or a figure: "CPU 21/8", "restarted", "folder", "busy". */
  cause: string;
};

/** The freezes kept per machine, newest first, and for how long. */
const HISTORY_LIMIT = 5;
const HISTORY_WINDOW_MS = 24 * 60 * 60_000;
const history = new Map<string, HostStallHistoryEntry[]>();

function stallCause(stall: RemoteRuntimeHostStall): string {
  if (stall.blockedPath) return "folder";
  if (stall.restarted) return "restarted";
  const load = stall.loadAverage1m;
  const cores = stall.cpuCount;
  return typeof load === "number" && typeof cores === "number" && load > cores ? `CPU ${Math.round(load)}/${cores}` : "busy";
}

/**
 * Keeps a freeze in this window's short history under each of the machine's
 * ids (its account key and saved target id), once per freeze: the toast says
 * it once and goes, the Connection Doctor lists the last few.
 */
export function recordHostStall(ids: ReadonlyArray<string | null | undefined>, stall: RemoteRuntimeHostStall | null | undefined, now = Date.now()): void {
  if (!stall || now - stall.endedAt > HISTORY_WINDOW_MS) return;
  const entry: HostStallHistoryEntry = { endedAt: stall.endedAt, durationMs: stall.durationMs, cause: stallCause(stall) };
  for (const id of new Set(ids.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))) {
    const kept = (history.get(id) ?? []).filter((past) => now - past.endedAt <= HISTORY_WINDOW_MS);
    // The same freeze comes back with every reconnect, its end rounded through two clocks.
    if (kept.some((past) => Math.abs(past.endedAt - stall.endedAt) < 30_000)) continue;
    history.set(id, [entry, ...kept].sort((a, b) => b.endedAt - a.endedAt).slice(0, HISTORY_LIMIT));
    if (history.size > 64) history.delete(history.keys().next().value as string);
  }
}

/** The machine's last few freezes in this window, newest first. */
export function recentHostStalls(id: string | null | undefined, now = Date.now()): HostStallHistoryEntry[] {
  const key = id?.trim();
  if (!key) return [];
  return (history.get(key) ?? []).filter((entry) => now - entry.endedAt <= HISTORY_WINDOW_MS);
}

function resolveHostToastMachineName(args: {
  machineKey: string | null | undefined;
  targetId?: string | null;
  hostname?: string | null;
  machineName: string | null | undefined;
}): string {
  return machineLabelForMachine({
    machineKey: args.machineKey,
    targetId: args.targetId ?? args.machineKey,
    hostname: args.hostname,
    name: args.machineName ?? "",
  });
}

/**
 * "Studio froze for 12s. Its CPU is overloaded (load 21 on 8 cores)." once per
 * freeze, when a machine is reached again and says it froze. Without it the
 * reconnect read as this device's network failing.
 *
 * A freeze is an event, so it is a toast (see docs/design/notices.md); the
 * machine row keeps a quiet note for the next few minutes.
 */
export function announceHostStall(args: {
  stall: RemoteRuntimeHostStall | null | undefined;
  machineKey: string | null | undefined;
  targetId?: string | null;
  hostname?: string | null;
  machineName: string | null | undefined;
  now?: number;
}): void {
  if (import.meta.env?.MODE === "demo") return;
  const { stall } = args;
  if (!stall || !args.machineKey) return;
  const now = args.now ?? Date.now();
  recordHostStall([args.machineKey, args.targetId], stall, now);
  if (now - stall.endedAt > ANNOUNCE_WINDOW_MS) return;
  // The age travels rounded through two clocks; 30 s buckets keep one freeze
  // one toast across the reconnects that follow it.
  const key = `${args.machineKey}:${Math.round(stall.endedAt / 30_000)}`;
  if (announced.has(key)) return;
  announced.add(key);
  if (announced.size > 64) announced.delete(announced.values().next().value as string);
  const summary = describeHostStall(stall, resolveHostToastMachineName(args));
  showToast({
    id: `host-stall:${args.machineKey}`,
    tone: "warning",
    title: summary.title,
    message: summary.detail,
    durationMs: READABLE_TOAST_DURATION_MS,
  });
}

const announcedWaits = new Set<string>();

/**
 * "Studio is waiting for permission" once per wait, when a machine says one of
 * its project folders stopped answering. The person who can click Allow may be
 * at this device, not that one; the machine row keeps the note until it clears.
 */
export function announceHostStorageWait(args: {
  wait: RemoteRuntimeHostStorageWait | null | undefined;
  machineKey: string | null | undefined;
  targetId?: string | null;
  hostname?: string | null;
  machineName: string | null | undefined;
}): void {
  if (import.meta.env?.MODE === "demo") return;
  const { wait } = args;
  if (!wait || !args.machineKey) return;
  // The start travels as an age through two clocks; 30 s buckets keep one wait one toast.
  const key = `${args.machineKey}:${wait.reason}:${wait.path}:${Math.round(wait.since / 30_000)}`;
  if (announcedWaits.has(key)) return;
  announcedWaits.add(key);
  if (announcedWaits.size > 64) announcedWaits.delete(announcedWaits.values().next().value as string);
  const summary = describeHostStorageWait(wait, resolveHostToastMachineName(args));
  showToast({
    id: `host-storage-wait:${args.machineKey}`,
    tone: "warning",
    title: summary.title,
    message: summary.detail,
    durationMs: READABLE_TOAST_DURATION_MS,
  });
}
