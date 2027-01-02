/* ──────────────────────────────────────────────────────────────────────────
   `daex cloud health <machine>`, `daex cloud wake <machine> --wait` and
   `daex doctor --machine <name>`: one read-only look at another computer.

   - its DAEX Cloud state and the provider's live status (`cloud.health`), for
     a cloud computer; nothing for a paired machine of your own;
   - whether its brain answers over the authenticated sync route, by asking it
     `machine.bootIdentity` through `machines.call` with no wake;
   - whether that brain kept its memory through the last sleep (it started
     before the computer woke) or booted cold (it started after).

   `--wait` asks for the wake first, then reads again every few seconds until
   the computer accepts work or the timeout ends. Nothing here changes the computer
   except that one wake.
   ────────────────────────────────────────────────────────────────────────── */

import type { CloudMachineState } from "../../desktop/src/shared/adeCloud";
import { JsonRpcError } from "./jsonrpc";
import { CliToolError } from "./lib/cliActionResult";

export type MachineHealthSource = "cloud-health" | "cloud-wake" | "doctor";

export type MachineHealthPlan = {
  kind: "machine-health";
  machine: string;
  source: MachineHealthSource;
  /** `cloud wake --wait`: how long to wait for the brain once the wake is asked; 0 reads once. */
  waitMs: number;
};

export type BootIdentity = {
  version: string | null;
  buildHash: string | null;
  pid: number | null;
  brainStartedAt: number | null;
  platform: string | null;
  workRefusal: string | null;
};

export type BootKind = "resumed" | "cold" | "unknown";

export type MachineHealthPhase = "ready" | "asleep" | "starting" | "running" | "signed_out" | "unreachable" | "refused" | "timed_out";

export type MachineHealthReport = {
  machine: { name: string | null; instanceId: string | null; machineKey: string | null; selector: string };
  ready: boolean;
  phase: MachineHealthPhase;
  /** A cloud computer's state (`running`, `asleep`, `starting`, …); null for a paired machine. */
  state: CloudMachineState | null;
  computer: Record<string, unknown> | null;
  route: { ready: boolean; error: string | null };
  boot: { kind: BootKind; previous: BootIdentity | null; current: BootIdentity | null };
  wake: { message: string | null } | null;
  waitedMs: number;
};

type RequestFn = (method: string, params: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>;

export type MachineHealthDeps = {
  request: RequestFn;
  unwrap: (value: unknown) => unknown;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** A phase line for the person (stderr); unset under `--json`. */
  progress?: ((line: string) => void) | null;
};

/** How often `--wait` reads again. */
const MACHINE_HEALTH_POLL_MS = 3_000;
/** The longest `--wait` may ask for. */
export const MACHINE_HEALTH_MAX_WAIT_MS = 30 * 60_000;
export const MACHINE_HEALTH_DEFAULT_WAIT_MS = 5 * 60_000;
/** Clocks of two computers and the server differ a little: closer than this is "the same time". */
const CLOCK_SLACK_MS = 5_000;
/** The wake itself may wait for the person's yes on a card (5 minutes) and the server's start. */
const WAKE_CALL_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;
const CLOUD_READ_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readBootIdentity(value: unknown): BootIdentity | null {
  if (!isRecord(value)) return null;
  const identity: BootIdentity = {
    version: text(value.version),
    buildHash: text(value.buildHash),
    pid: finite(value.pid),
    brainStartedAt: finite(value.brainStartedAt),
    platform: text(value.platform),
    workRefusal: text(value.workRefusal),
  };
  return identity.pid == null && identity.brainStartedAt == null && identity.version == null ? null : identity;
}

/**
 * Resumed or cold. The same brain (pid and start) as before the wake kept its
 * memory; another one booted. With nothing read before, the brain's start
 * against the moment the computer woke (`since`): before it, the memory
 * survived the sleep; after it, the computer booted cold.
 */
function bootKindOf(input: { previous: BootIdentity | null; current: BootIdentity | null; since: number | null }): BootKind {
  const { previous, current, since } = input;
  if (!current) return "unknown";
  if (previous?.pid != null && previous.brainStartedAt != null && current.pid != null && current.brainStartedAt != null) {
    const same = previous.pid === current.pid && Math.abs(previous.brainStartedAt - current.brainStartedAt) < CLOCK_SLACK_MS;
    return same ? "resumed" : "cold";
  }
  if (current.brainStartedAt == null || since == null) return "unknown";
  return current.brainStartedAt < since - CLOCK_SLACK_MS ? "resumed" : "cold";
}

/**
 * A brain there that predates `machine.bootIdentity` still answered, so the
 * route works: it calls the method unknown, asks for a project id (an older
 * router), or keeps it from another machine's agents (an older allow-list).
 */
function isOlderBrainAnswer(message: string): boolean {
  return /method not found|unknown method|unexpected method|unsupported method|machine\.bootIdentity (?:requires params\.projectId|isn.t available to agents on another machine)/i.test(message);
}

const CLOUD_MACHINE_STATES: ReadonlySet<string> = new Set<CloudMachineState>(["running", "asleep", "starting", "stopping", "stopped", "deleting", "error"]);

function readState(value: unknown): CloudMachineState | null {
  return typeof value === "string" && CLOUD_MACHINE_STATES.has(value) ? value as CloudMachineState : null;
}

/**
 * Where a computer that has not answered yet stands: a cloud computer by its
 * state (one this command woke reads as starting until it answers), one that
 * lost its DAEX sign-in as signed out, a paired machine as unreachable.
 */
function phaseOf(cloud: Record<string, unknown> | null, state: CloudMachineState | null, source: MachineHealthSource): MachineHealthPhase {
  if (!cloud) return "unreachable";
  if (cloud.signedOut === true) return "signed_out";
  if (state === "running") return "running";
  if (state === "starting" || source === "cloud-wake") return "starting";
  return "asleep";
}

export async function runMachineHealth(plan: MachineHealthPlan, deps: MachineHealthDeps): Promise<MachineHealthReport> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const say = (line: string) => deps.progress?.(line);
  const startedAt = now();
  const cloudSource = plan.source !== "doctor";
  /** The cloud computer by its id once known, so a renamed one stays the same computer. */
  let cloudSelector = plan.machine;

  const readCloud = async (budgetMs = CLOUD_READ_TIMEOUT_MS): Promise<Record<string, unknown> | null> => {
    try {
      const timeoutMs = Math.max(2_000, Math.min(CLOUD_READ_TIMEOUT_MS, budgetMs));
      const value = deps.unwrap(await deps.request("cloud.call", { action: "health", args: { machine: cloudSelector } }, { timeoutMs }));
      return isRecord(value) ? value : null;
    } catch (error) {
      // `doctor --machine` may name a paired machine of your own: no cloud facts, still a probe.
      // A wake still waits on a brain here that predates `cloud.health`: it only reads less.
      if (cloudSource && !(plan.source === "cloud-wake" && /cloud\.health/.test(errorText(error)))) {
        if (error instanceof CliToolError) throw error;
        if (error instanceof JsonRpcError) throw new CliToolError(error.message, undefined);
        throw new CliToolError(errorText(error), undefined);
      }
      return null;
    }
  };

  const machine: MachineHealthReport["machine"] = { name: null, instanceId: null, machineKey: null, selector: plan.machine };
  let cloud: Record<string, unknown> | null = null;
  /** Keeps the newest cloud read and what it says about the computer's ids. */
  const takeCloud = (next: Record<string, unknown> | null): void => {
    if (!next) return;
    cloud = next;
    const info = isRecord(next.machine) ? next.machine : {};
    machine.name = text(info.name) ?? machine.name;
    machine.instanceId = text(info.instanceId) ?? machine.instanceId;
    // The directory knows a cloud computer by its machine key, which a new one may get only later.
    machine.machineKey = text(info.machineKey) ?? machine.machineKey;
    if (machine.instanceId) cloudSelector = machine.instanceId;
  };
  takeCloud(await readCloud());
  const label = machine.name ?? plan.machine;

  /** Asks the brain there which it is, over sync and with no wake; `budgetMs` caps the wait. */
  const probe = async (budgetMs: number): Promise<{ ready: boolean; identity: BootIdentity | null; error: string | null }> => {
    const timeoutMs = Math.max(2_000, Math.min(PROBE_TIMEOUT_MS, budgetMs));
    try {
      const answer = await deps.request("machines.call", {
        // A paired machine by what was typed.
        machine: machine.machineKey ?? plan.machine,
        scope: { kind: "machine" },
        request: { method: "machine.bootIdentity", params: {} },
        timeoutMs,
        wake: false,
      }, { timeoutMs: timeoutMs + 5_000 });
      const result = isRecord(answer) && "result" in answer ? answer.result : answer;
      return { ready: true, identity: readBootIdentity(result), error: null };
    } catch (error) {
      const message = errorText(error);
      if (isOlderBrainAnswer(message)) return { ready: true, identity: null, error: null };
      return { ready: false, identity: null, error: message };
    }
  };

  const stateOf = (value: Record<string, unknown> | null): CloudMachineState | null => readState(value?.state);
  const computerOf = (value: Record<string, unknown> | null): Record<string, unknown> | null =>
    isRecord(value?.computer) ? value.computer : null;
  const awakeSinceOf = (value: Record<string, unknown> | null): number | null => finite(computerOf(value)?.awakeSince);
  const isSignedOut = (value: Record<string, unknown> | null): boolean => value?.signedOut === true;

  const stateBefore = stateOf(cloud);
  // Read before the wake when it already runs: the same brain after it means its memory was kept.
  let previous: BootIdentity | null = null;
  let wake: MachineHealthReport["wake"] = null;
  /** When this command asked for the wake; the provider's own `awakeSince` wins when it has one. */
  let wakeAskedAt: number | null = null;

  const report = (input: { phase: MachineHealthPhase; route: { ready: boolean; error: string | null }; current: BootIdentity | null }): MachineHealthReport => ({
    machine,
    ready: input.phase === "ready",
    phase: input.phase,
    state: stateOf(cloud),
    computer: computerOf(cloud),
    route: input.route,
    boot: {
      kind: bootKindOf({ previous, current: input.current, since: awakeSinceOf(cloud) ?? wakeAskedAt }),
      previous,
      current: input.current,
    },
    wake,
    waitedMs: Math.max(0, now() - startedAt),
  });

  if (plan.source === "cloud-wake") {
    // A wake uses credits and doesn't bring its sign-in back.
    if (stateBefore !== "running" && isSignedOut(cloud)) {
      return report({ phase: "signed_out", route: { ready: false, error: null }, current: null });
    }
    if (stateBefore === "running") previous = (await probe(PROBE_TIMEOUT_MS)).identity;
    say(`${label}: ${stateBefore === "running" ? "already awake, checking" : "asking for the wake"}…`);
    if (stateBefore !== "running") wakeAskedAt = now();
    let answer: Record<string, unknown>;
    try {
      const asked = deps.unwrap(await deps.request("cloud.call", { action: "wake", args: { machine: cloudSelector } }, { timeoutMs: WAKE_CALL_TIMEOUT_MS }));
      answer = isRecord(asked) ? asked : {};
    } catch (error) {
      answer = { ok: false, message: errorText(error) };
    }
    wake = { message: text(answer.message) };
    // Declined, out of credits, plan mode: the wake's own sentence, in the same report. A lost sign-in is what to fix first.
    if (answer.ok === false) return report({ phase: isSignedOut(cloud) ? "signed_out" : "refused", route: { ready: false, error: wake.message }, current: null });
    if (wake.message) say(`${label}: ${wake.message}`);
    takeCloud(await readCloud().catch(() => null));
  }

  // The wait starts once the wake is asked: the person's yes on a card is not the computer's start.
  const deadline = now() + Math.min(Math.max(plan.waitMs, 0), MACHINE_HEALTH_MAX_WAIT_MS);
  let lastLine: string | null = null;
  for (;;) {
    const state = stateOf(cloud);
    // During an update the old brain can still answer. Don't count it as
    // the new one. Paired machines and older servers may have no Cloud state.
    const asked = state === null || state === "running";
    // A one-time read gives the brain the whole probe budget; a wait, what is left of it.
    const probed = asked ? await probe(plan.waitMs > 0 ? deadline - now() : PROBE_TIMEOUT_MS) : { ready: false, identity: null, error: null };
    const refusal = probed.identity?.workRefusal;
    if (probed.ready && !refusal) {
      const done = report({ phase: "ready", route: { ready: true, error: null }, current: probed.identity });
      if (plan.source === "cloud-wake") say(`${label}: ready (${bootKindWords(done.boot.kind)}) in ${Math.round(done.waitedMs / 1000)}s`);
      return done;
    }
    const phase = phaseOf(cloud, state, plan.source);
    // It can't answer until it signs in again, so a wait would only run out.
    if (phase === "signed_out") return report({ phase, route: { ready: false, error: probed.error }, current: null });
    if (now() >= deadline) {
      return report({ phase: plan.waitMs > 0 ? "timed_out" : phase, route: { ready: probed.ready, error: probed.error }, current: probed.identity });
    }
    const line = refusal
      ? `${label}: waiting for the computer to accept work…`
      : phase === "running"
        ? `${label}: running, waiting for its brain to answer over sync…`
        : `${label}: ${state ?? phase}…`;
    if (line !== lastLine) say(line);
    lastLine = line;
    await sleep(Math.min(MACHINE_HEALTH_POLL_MS, Math.max(0, deadline - now())));
    // Capped by what is left, so a slow status read never runs the wait long.
    if (cloudSource) takeCloud(await readCloud(deadline - now()).catch(() => null));
  }
}

export function bootKindWords(kind: BootKind): string {
  return kind === "resumed" ? "resumed memory" : kind === "cold" ? "cold boot" : "boot unknown";
}

function agoWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** The report in a few short rows. */
export function formatMachineHealth(report: MachineHealthReport, nowMs = Date.now()): string {
  const name = report.machine.name ?? report.machine.selector;
  const head = report.ready
    ? `${name}  ready · ${bootKindWords(report.boot.kind)}`
    : `${name}  ${report.phase.replace("_", " ")}`;
  const rows: string[] = [head];
  if (report.state || report.computer) {
    const computer = report.computer ?? {};
    const awakeSince = finite(computer.awakeSince);
    const restarts = finite(computer.restarts);
    const parts = [
      report.state ?? text(computer.status),
      awakeSince != null ? `awake ${agoWords(nowMs - awakeSince)}` : null,
      restarts != null ? `${restarts} restart${restarts === 1 ? "" : "s"}` : null,
      computer.outOfMemory === true ? "out of memory" : null,
      text(computer.memory) ? `memory ${text(computer.memory)}` : null,
    ].filter(Boolean);
    rows.push(`  computer  ${parts.join(" · ")}`);
  }
  const current = report.boot.current;
  if (current) {
    const build = [current.version ? `v${current.version}` : null, current.buildHash ? `(${current.buildHash.slice(0, 10)})` : null].filter(Boolean).join(" ");
    const started = current.brainStartedAt != null ? `started ${agoWords(nowMs - current.brainStartedAt)} ago` : null;
    rows.push(`  brain     ${[build || null, started].filter(Boolean).join(" · ")}`);
  }
  if (current?.workRefusal) rows.push(`  work      ${current.workRefusal}`);
  const previous = report.boot.previous;
  if (previous && current && (previous.pid !== current.pid || previous.version !== current.version)) {
    rows.push(`  before    ${[previous.version ? `v${previous.version}` : null, previous.pid != null ? `pid ${previous.pid}` : null].filter(Boolean).join(" · ")}`);
  }
  rows.push(`  sync      ${report.route.ready ? "answers" : report.route.error ? `no answer: ${report.route.error}` : "not asked (not running)"}`);
  if (report.phase === "signed_out") rows.push(`  sign-in   lost. Run \`daex cloud sign-in ${report.machine.instanceId ?? report.machine.selector}\`.`);
  if (report.wake?.message && !report.ready) rows.push(`  wake      ${report.wake.message}`);
  return rows.join("\n");
}
