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
   the brain answers or the timeout ends. Nothing here changes the computer
   except that one wake.
   ────────────────────────────────────────────────────────────────────────── */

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
};

export type BootKind = "resumed" | "cold" | "unknown";

export type MachineHealthPhase = "ready" | "asleep" | "starting" | "running" | "unreachable" | "refused" | "timed_out";

export type MachineHealthReport = {
  machine: { name: string | null; instanceId: string | null; machineKey: string | null; selector: string };
  ready: boolean;
  phase: MachineHealthPhase;
  /** The provider's state word for a cloud computer (`running`, `sleeping`, …); null for a paired machine. */
  state: string | null;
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
export const MACHINE_HEALTH_POLL_MS = 3_000;
/** The longest `--wait` may ask for. */
export const MACHINE_HEALTH_MAX_WAIT_MS = 30 * 60_000;
export const MACHINE_HEALTH_DEFAULT_WAIT_MS = 5 * 60_000;
/** Clocks of two computers and the server differ a little: closer than this is "the same time". */
const CLOCK_SLACK_MS = 5_000;
/** The wake itself may wait for the person's yes on a card (5 minutes) and the server's start. */
const WAKE_CALL_TIMEOUT_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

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

export function readBootIdentity(value: unknown): BootIdentity | null {
  if (!isRecord(value)) return null;
  const identity: BootIdentity = {
    version: text(value.version),
    buildHash: text(value.buildHash),
    pid: finite(value.pid),
    brainStartedAt: finite(value.brainStartedAt),
    platform: text(value.platform),
  };
  return identity.pid == null && identity.brainStartedAt == null && identity.version == null ? null : identity;
}

/**
 * Resumed or cold. The same brain (pid and start) as before the wake kept its
 * memory; another one booted. With nothing read before, the brain's start
 * against the moment the computer woke (`since`): before it, the memory
 * survived the sleep; after it, the computer booted cold.
 */
export function bootKindOf(input: { previous: BootIdentity | null; current: BootIdentity | null; since: number | null }): BootKind {
  const { previous, current, since } = input;
  if (!current) return "unknown";
  if (previous?.pid != null && previous.brainStartedAt != null && current.pid != null && current.brainStartedAt != null) {
    const same = previous.pid === current.pid && Math.abs(previous.brainStartedAt - current.brainStartedAt) < CLOCK_SLACK_MS;
    return same ? "resumed" : "cold";
  }
  if (current.brainStartedAt == null || since == null) return "unknown";
  return current.brainStartedAt < since - CLOCK_SLACK_MS ? "resumed" : "cold";
}

/** An older brain there has no `machine.bootIdentity`: it answered, so the route works. */
function isUnknownMethodAnswer(message: string): boolean {
  return /method not found|unknown method|unexpected method|unsupported method/i.test(message);
}

function stateIsAwake(state: string | null): boolean {
  return state === "running";
}

function stateIsStarting(state: string | null): boolean {
  return state === "starting" || state === "waking" || state === "resuming" || state === "updating" || state === "pending";
}

export async function runMachineHealth(plan: MachineHealthPlan, deps: MachineHealthDeps): Promise<MachineHealthReport> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const say = (line: string) => deps.progress?.(line);
  const startedAt = now();
  const cloudSource = plan.source !== "doctor";

  const readCloud = async (): Promise<Record<string, unknown> | null> => {
    try {
      const value = deps.unwrap(await deps.request("cloud.call", { action: "health", args: { machine: plan.machine } }, { timeoutMs: 30_000 }));
      return isRecord(value) ? value : null;
    } catch (error) {
      // `doctor --machine` may name a paired machine of your own: no cloud facts, still a probe.
      if (cloudSource) throw error;
      return null;
    }
  };

  let cloud = await readCloud();
  const machineInfo = isRecord(cloud?.machine) ? cloud.machine : {};
  const machine = {
    name: text(machineInfo.name),
    instanceId: text(machineInfo.instanceId),
    machineKey: text(machineInfo.machineKey),
    selector: plan.machine,
  };
  // The directory knows a cloud computer by its machine key; a paired machine by what was typed.
  const target = machine.machineKey ?? plan.machine;
  const label = machine.name ?? plan.machine;

  const probe = async (): Promise<{ ready: boolean; identity: BootIdentity | null; error: string | null }> => {
    try {
      const answer = await deps.request("machines.call", {
        machine: target,
        scope: { kind: "machine" },
        request: { method: "machine.bootIdentity", params: {} },
        timeoutMs: PROBE_TIMEOUT_MS,
        wake: false,
      }, { timeoutMs: PROBE_TIMEOUT_MS + 10_000 });
      const result = isRecord(answer) && "result" in answer ? answer.result : answer;
      return { ready: true, identity: readBootIdentity(result), error: null };
    } catch (error) {
      const message = errorText(error);
      if (isUnknownMethodAnswer(message)) return { ready: true, identity: null, error: null };
      return { ready: false, identity: null, error: message };
    }
  };

  const stateOf = (value: Record<string, unknown> | null): string | null => text(value?.state);
  const computerOf = (value: Record<string, unknown> | null): Record<string, unknown> | null =>
    isRecord(value?.computer) ? value.computer : null;
  const awakeSinceOf = (value: Record<string, unknown> | null): number | null => finite(computerOf(value)?.awakeSince);

  const stateBefore = stateOf(cloud);
  // Read before the wake when it already runs: the same brain after it means its memory was kept.
  let previous: BootIdentity | null = null;
  let wake: MachineHealthReport["wake"] = null;
  let wokeAt: number | null = null;

  const report = (input: { phase: MachineHealthPhase; route: { ready: boolean; error: string | null }; current: BootIdentity | null }): MachineHealthReport => ({
    machine,
    ready: input.phase === "ready",
    phase: input.phase,
    state: stateOf(cloud),
    computer: computerOf(cloud),
    route: input.route,
    boot: {
      kind: bootKindOf({ previous, current: input.current, since: wokeAt ?? awakeSinceOf(cloud) }),
      previous,
      current: input.current,
    },
    wake,
    waitedMs: Math.max(0, now() - startedAt),
  });

  if (plan.source === "cloud-wake") {
    if (stateIsAwake(stateBefore)) previous = (await probe()).identity;
    say(`${label}: asking ${stateIsAwake(stateBefore) ? "(already awake)" : "for the wake"}…`);
    const asked = deps.unwrap(await deps.request("cloud.call", { action: "wake", args: { machine: plan.machine } }, { timeoutMs: WAKE_CALL_TIMEOUT_MS }));
    const answer = isRecord(asked) ? asked : {};
    wake = { message: text(answer.message) };
    if (answer.ok === false) {
      return report({ phase: "refused", route: { ready: false, error: wake.message }, current: null });
    }
    if (!stateIsAwake(stateBefore)) wokeAt = now();
    if (wake.message) say(`${label}: ${wake.message}`);
  }

  const deadline = startedAt + Math.min(Math.max(plan.waitMs, 0), MACHINE_HEALTH_MAX_WAIT_MS);
  let lastLine: string | null = null;
  for (;;) {
    const state = stateOf(cloud);
    // A cloud computer that is not running yet has no brain to ask; a paired machine is always asked.
    const asked = !cloudSource || cloud === null || stateIsAwake(state) || plan.source === "cloud-wake";
    const probed = asked ? await probe() : { ready: false, identity: null, error: null };
    if (probed.ready) {
      const done = report({ phase: "ready", route: { ready: true, error: null }, current: probed.identity });
      if (plan.source === "cloud-wake") say(`${label}: ready (${bootKindWords(done.boot.kind)}) in ${Math.round(done.waitedMs / 1000)}s`);
      return done;
    }
    const phase: MachineHealthPhase = cloud && !stateIsAwake(state)
      ? (stateIsStarting(state) || plan.source === "cloud-wake" ? "starting" : "asleep")
      : cloud ? "running" : "unreachable";
    if (now() >= deadline) {
      return report({
        phase: plan.waitMs > 0 ? "timed_out" : phase,
        route: { ready: false, error: probed.error },
        current: null,
      });
    }
    const line = phase === "running" ? `${label}: running, waiting for its brain to answer over sync…` : `${label}: ${state ?? phase}…`;
    if (line !== lastLine) say(line);
    lastLine = line;
    await sleep(Math.min(MACHINE_HEALTH_POLL_MS, Math.max(0, deadline - now())));
    if (cloudSource) cloud = await readCloud().catch(() => cloud);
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
  const previous = report.boot.previous;
  if (previous && current && (previous.pid !== current.pid || previous.version !== current.version)) {
    rows.push(`  before    ${[previous.version ? `v${previous.version}` : null, previous.pid != null ? `pid ${previous.pid}` : null].filter(Boolean).join(" · ")}`);
  }
  rows.push(`  sync      ${report.route.ready ? "answers" : report.route.error ? `no answer: ${report.route.error}` : "not asked (not running)"}`);
  if (report.wake?.message && !report.ready) rows.push(`  wake      ${report.wake.message}`);
  return rows.join("\n");
}
