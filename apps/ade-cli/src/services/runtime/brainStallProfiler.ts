import * as inspector from "node:inspector";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { captureProblem } from "../../../../desktop/src/shared/sentry/capture";
import { BRAIN_LOOP_WATCHDOG_NEAR_MISS_MS } from "./brainLoopWatchdog";
import { BRAIN_LOOP_FREEZE_LIMITS, brainLoopFreezeCause } from "./brainLoopWatchdogWorker";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * Names the code behind a brain freeze.
 *
 * The loop watchdog (`brainLoopWatchdog.ts`) sees that the event loop froze
 * and how much CPU it spent, but not which code froze it. Freezes repeat (a
 * poll that runs a slow query every 30 s froze one brain for 10 s every 40 s),
 * so after a freeze this profiles the process for a minute, in process (no
 * debug port). A freeze shows in the profile as a long run of samples with
 * JavaScript on the stack and no idle sample between them: a blocking call
 * (SQLite, a sync file read, a sync spawn) keeps its JavaScript caller on the
 * stack while it waits, so both busy and waiting freezes are named.
 *
 * At most one profile an hour, and only after a freeze, so a healthy brain
 * never profiles. A cause becomes a Sentry issue only when the watchdog saw
 * another freeze start during the profile, at most once per cause in a
 * brain's life, and only when the brain froze itself: while the machine is
 * paging the brain back in from swap, any code it happens to be in stalls,
 * and the profile names that code for nothing.
 *
 * The brain is a minified bundle, so the profile's own names (`Zji
 * cli.cjs:1263:132`) change with every build; an issue titled or grouped by
 * them is a new issue, and an email, per build (ADE-BRAIN-8D … 95). The issue
 * is grouped by what kind of work held the loop (a SQLite query, a process
 * start, a file call, network interfaces, garbage collection, ADE's own
 * code), which every build names the same. The heaviest stack goes along as
 * the event's stack trace, which Sentry maps back to ADE's source through the
 * bundle's source map, so each event still shows the code to fix.
 */

const PROFILE_MS = 60_000;
const PROFILE_COOLDOWN_MS = 60 * 60_000;
/** Sampling interval in microseconds; coarse on purpose, a freeze is seconds long. */
const PROFILE_SAMPLING_US = 2_000;
/** A run of busy samples at least this long is a freeze, not ordinary work. */
const MIN_RUN_MS = 1_000;
/**
 * A single wall-clock sample gap longer than this on a non-native JS frame
 * indicates an OS/gVisor VM preemption, sleep, or swap pause rather than JS
 * code spinning the CPU (V8 samples every 2 ms while JS executes). Filtered
 * out per sample before selecting the blamed culprit (ADE-BRAIN-9K / AC).
 */
const OS_PAUSE_SINGLE_DELTA_MS = 1_000;
const OS_PAUSE_SINGLE_DELTA_US = OS_PAUSE_SINGLE_DELTA_MS * 1_000;
/**
 * Minimum major page faults during a 60 s profile before concentrating the
 * fault rate onto a single freeze run (`summary.frozenMs`). Prevents a handful
 * of unrelated faults spread across the minute (e.g. 5 faults + a 3 s CPU
 * stall -> 50/30 s) from masking a real CPU freeze while still catching brief
 * swap bursts (e.g. 42 faults in 4.68 s -> 269/30 s).
 */
const BURST_MIN_MAJOR_FAULTS = 15;
/** Frames kept from the heaviest stack, leaf first. */
const STACK_FRAMES_KEPT = 12;
/** Frames the event's stack trace carries: enough to reach the ADE code that called in. */
const TRACE_FRAMES_KEPT = 40;
const TOP_FRAMES_KEPT = 5;
/**
 * How long a finished profile waits for the watchdog's word on a freeze that
 * started inside it. The watchdog holds a lag that looks like a sleep for up
 * to 3 s (`BRAIN_LOOP_SLEEP_PROOF_GRACE_MS`) before it says it was a freeze.
 */
const LATE_STALL_WAIT_MS = 10_000;

type CallFrame = { functionName: string; url: string; lineNumber: number; columnNumber: number };
type ProfileNode = { id: number; callFrame: CallFrame; children?: number[] };
type BrainCpuProfile = {
  nodes: ProfileNode[];
  samples?: number[];
  timeDeltas?: number[];
};

export type LongestRunGcShare = "none" | "up_to_half" | "over_half" | "mixed_tie";

function classifyLongestRunGcShare(gcUs: number, nonPauseTotalUs: number): Exclude<LongestRunGcShare, "mixed_tie"> {
  if (gcUs <= 0 || nonPauseTotalUs <= 0) return "none";
  return gcUs * 2 > nonPauseTotalUs ? "over_half" : "up_to_half";
}

type BrainStallProfileSummary = {
  /** Time covered by active (non-OS-pause) busy runs: the freezes the profile caught. */
  frozenMs: number;
  /** Filtered >1 s JS-leaf OS/VM preemption gap time excluded from freeze attribution. */
  osPauseMs: number;
  runs: number;
  longestRunMs: number;
  /** Largest single sample-to-sample wall-clock gap inside blamed runs (ms). */
  maxSampleDeltaMs: number;
  /** True when a non-OS-pause stall contained a single sample gap >1 s (e.g. blocking native call or native preemption). */
  singleGap: boolean;
  /** Sampled wall-time GC share inside the longest blamed stall run (GC reports only; not GC CPU time or causation). */
  longestRunGcShare: LongestRunGcShare | null;
  /** The deepest ADE frame of the heaviest stack: the code to fix. */
  culprit: string | null;
  /** The frame the culprit was inside: `all` (SQLite), `readFileSync`, `spawnSync`, or ADE code itself. */
  leaf: string | null;
  /** The leaf's function name alone, for grouping in Sentry. */
  leafName: string | null;
  /** The heaviest stack in the freezes, leaf first. */
  stack: string[];
  /** The frames with the most self time in the freezes. */
  topFrames: Array<{ frame: string; ms: number }>;
  /** What kind of work held the loop; the same in every build. */
  cause: BrainStallCause;
  /** The innermost frame of the heaviest stack whose name survives minification (`getStatus`), or null. */
  anchor: string | null;
  /** The heaviest stack as the profile has it, leaf first, for the event's stack trace. */
  frames: CallFrame[];
  /** Stable grouping for one cause: the same in every build. */
  fingerprint: string[];
};

/**
 * What kind of work held the loop. `library:<package>` names a dependency's
 * own code; everything else is a closed list.
 */
type BrainStallCause = FixedBrainStallCause | `library:${string}`;

/** The words after "Brain froze in" for each cause; a new cause must name its title here. */
const FIXED_CAUSE_TITLES = {
  sqlite: "a SQLite query",
  "process-spawn": "a child process call",
  "file-system": "a synchronous file call",
  "network-interfaces": "reading the network interfaces",
  os: "an operating system call",
  "garbage-collection": "garbage collection",
  crypto: "hashing or crypto",
  network: "a network request",
  "worker-message": "a worker message",
  "module-load": "loading a module",
  "node-internals": "Node's own code",
  "ade-code": `${BRAND.NAME} code`,
  "os-pause": "an OS pause or preemption",
  unknown: "unknown code",
} as const;

type FixedBrainStallCause = keyof typeof FIXED_CAUSE_TITLES;

function causeTitle(cause: BrainStallCause): string {
  return cause.startsWith("library:")
    ? `the ${cause.slice("library:".length)} package`
    : FIXED_CAUSE_TITLES[cause as FixedBrainStallCause];
}

const IDLE = "(idle)";
const GARBAGE_COLLECTOR = "(garbage collector)";
const NON_CODE = new Set(["(root)", "(program)", GARBAGE_COLLECTOR, IDLE]);
/** Frames that cannot name a freeze. Garbage collection can: a freeze that is mostly GC is named after it. */
const NOT_A_CAUSE = new Set(["(root)", "(program)", IDLE]);

function fileName(url: string): string {
  if (!url) return "";
  if (url.startsWith("node:")) return url;
  const parts = url.split(/[\\/]/);
  return parts[parts.length - 1] ?? url;
}

function frameLabel(frame: CallFrame): string {
  const name = frame.functionName || "(anonymous)";
  const file = fileName(frame.url);
  return file ? `${name} ${file}:${frame.lineNumber + 1}:${frame.columnNumber + 1}` : name;
}

/** ADE's own code: a script with a file, not Node's internals and not native. */
function isAdeFrame(frame: CallFrame): boolean {
  return Boolean(frame.url) && !frame.url.startsWith("node:") && !NON_CODE.has(frame.functionName);
}

/** A minified bundle renames most functions to two or three letters: those do not group across releases. */
function stableName(name: string): boolean {
  return name.length >= 4 && name !== "(anonymous)";
}

/** node:sqlite's native statement and database methods, as the profiler names them (no script). */
const SQLITE_NATIVE_METHODS = new Set(["prepare", "all", "get", "run", "exec", "iterate", "loadExtension"]);

function isInspectorFrame(frame: CallFrame): boolean {
  return frame.url === "node:inspector"
    || frame.url.startsWith("node:inspector/")
    || nodeModuleOf(frame.url) === "inspector";
}

/** `fs` for `node:fs`, `child_process` for `node:internal/child_process`, `crypto` for `node:internal/crypto/hash`. */
function nodeModuleOf(url: string): string | null {
  if (!url.startsWith("node:")) return null;
  const parts = url.slice("node:".length).split("/");
  if (parts[0] === "internal" || parts[0] === "electron") {
    // `node:internal/deps/undici/undici` is undici; `node:internal/fs/utils` is fs.
    return parts[1] === "deps" ? parts[2] ?? null : parts[1] ?? null;
  }
  return parts[0] ?? null;
}

/** The npm package a script belongs to, from the last `node_modules` in its path. */
function packageOf(url: string): string | null {
  const match = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/](?!.*[\\/]node_modules[\\/])/.exec(url);
  return match ? match[1]!.replace(/\\/g, "/") : null;
}

const MODULE_LOADER_NODE_MODULES = new Set(["module", "modules"]);

function causeOfNodeModule(module: string, frames: readonly CallFrame[]): BrainStallCause {
  if (MODULE_LOADER_NODE_MODULES.has(module)) return "module-load";
  if (module === "fs") return "file-system";
  if (module === "child_process") return "process-spawn";
  if (module === "os") return frames.some((frame) => frame.functionName === "networkInterfaces") ? "network-interfaces" : "os";
  if (module === "crypto") return "crypto";
  if (/^(?:net|http|https|_http_\w+|tls|_tls_\w+|dns|undici)$/.test(module)) return "network";
  if (module === "worker" || module === "worker_threads") return "worker-message";
  return "node-internals";
}

/** Bounded, privacy-safe attribution key for module-load stalls (package name or stable function name, never a path). */
function moduleLoadAttribution(frames: readonly CallFrame[], anchor: string | null): string | null {
  for (const frame of frames.slice(0, TRACE_FRAMES_KEPT)) {
    if (!isAdeFrame(frame)) continue;
    const pkg = packageOf(frame.url);
    if (pkg) return pkg.slice(0, 64);
  }
  if (!anchor) return null;
  const trimmed = anchor.trim();
  if (!trimmed || /[\\/:]/.test(trimmed)) return null;
  return trimmed.slice(0, 64);
}

/**
 * What the heaviest stack was doing, read from the leaf outwards: the first
 * Node module on it before ADE's own code (a native call is named by the Node
 * function that made it), then node:sqlite's native methods, then whose
 * script the code is. Node module-loader frames anywhere in the Node-internal
 * prefix take precedence over leaf `fs` helpers (such as `internalModuleStat`)
 * so cold ESM/CJS resolution stalls are attributed to module loading rather
 * than collapsing into generic `file-system` or `node-internals` buckets.
 */
function stallCause(frames: readonly CallFrame[]): BrainStallCause {
  const leaf = frames[0];
  if (!leaf) return "unknown";
  if (leaf.functionName === GARBAGE_COLLECTOR) return "garbage-collection";
  let firstNodeModule: string | null = null;
  for (const frame of frames) {
    if (isAdeFrame(frame)) break;
    const module = nodeModuleOf(frame.url);
    if (!module) continue;
    if (MODULE_LOADER_NODE_MODULES.has(module)) return "module-load";
    firstNodeModule ??= module;
  }
  if (firstNodeModule) return causeOfNodeModule(firstNodeModule, frames);
  if (!leaf.url && SQLITE_NATIVE_METHODS.has(leaf.functionName)) return "sqlite";
  const code = frames.find(isAdeFrame);
  if (!code) return "unknown";
  const pkg = packageOf(code.url);
  return pkg ? `library:${pkg}` : "ade-code";
}

/** The script path a stack trace would print for a profile URL (`file:///…` → `/…`, `C:\…` on Windows). */
function scriptPathOf(url: string): string {
  if (!url.startsWith("file:")) return url;
  try {
    return fileURLToPath(url);
  } catch {
    return url;
  }
}

/**
 * The heaviest stack as a V8 stack trace, so the SDK attaches the bundle's
 * debug id and Sentry resolves each frame through the source map. A profile
 * frame's position is where its function starts, which resolves to that
 * function in ADE's source.
 */
function stallStackTrace(title: string, frames: readonly CallFrame[]): string | null {
  const lines = frames.slice(0, TRACE_FRAMES_KEPT).flatMap((frame) => {
    if (NON_CODE.has(frame.functionName)) return [];
    if (!frame.url) return frame.functionName ? [`    at ${frame.functionName} (native)`] : [];
    const location = `${scriptPathOf(frame.url)}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
    return [frame.functionName ? `    at ${frame.functionName} (${location})` : `    at ${location}`];
  });
  return lines.length > 0 ? `AdeProblem: ${title}\n${lines.join("\n")}` : null;
}

export function summarizeBrainStallProfile(profile: BrainCpuProfile): BrainStallProfileSummary | null {
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  if (samples.length === 0) return null;
  const byId = new Map(profile.nodes.map((node) => [node.id, node] as const));
  const parentOf = new Map<number, number>();
  for (const node of profile.nodes) for (const child of node.children ?? []) parentOf.set(child, node.id);

  // Samples taken while `node:inspector` (`Profiler.stop` / `Session.post`) is
  // running on the stack are profiler overhead, not an application freeze.
  const inspectorNodeCache = new Map<number, boolean>();
  const isProfilerSelfNode = (nodeId: number): boolean => {
    const cached = inspectorNodeCache.get(nodeId);
    if (cached !== undefined) return cached;
    const visited = new Set<number>();
    let cur: number | undefined = nodeId;
    let found = false;
    while (cur != null) {
      const ancestorCached = inspectorNodeCache.get(cur);
      if (ancestorCached !== undefined) {
        found = ancestorCached;
        break;
      }
      if (visited.has(cur)) break;
      visited.add(cur);
      const node = byId.get(cur);
      if (!node || node.callFrame.functionName === "(root)") break;
      if (isInspectorFrame(node.callFrame)) {
        found = true;
        break;
      }
      cur = parentOf.get(cur);
    }
    inspectorNodeCache.set(nodeId, found);
    return found;
  };

  // Long runs of busy samples, as [start, end) sample indexes.
  // Each sample `i` in [start, end - 1) owns the internal interval `deltas[i + 1]`
  // to the next busy sample, so `runNonPauseUs + runOsPauseUs === runUs` and the
  // trailing idle exit delta `deltas[end]` is never leaked into the run.
  const runs: Array<{ start: number; end: number; ms: number; nonPauseMs: number; osPauseMs: number }> = [];
  let start = -1;
  let runUs = 0;
  const closeRun = (end: number) => {
    if (start >= 0 && runUs / 1_000 >= MIN_RUN_MS) {
      let runNonPauseUs = 0;
      let runOsPauseUs = 0;
      for (let i = start; i < end - 1; i += 1) {
        const sampleUs = Math.max(0, deltas[i + 1] ?? 0);
        const node = byId.get(samples[i]!);
        if (node && isAdeFrame(node.callFrame) && sampleUs > OS_PAUSE_SINGLE_DELTA_US) {
          runOsPauseUs += sampleUs;
        } else {
          runNonPauseUs += sampleUs;
        }
      }
      runs.push({
        start,
        end,
        ms: runUs / 1_000,
        nonPauseMs: runNonPauseUs / 1_000,
        osPauseMs: runOsPauseUs / 1_000,
      });
    }
    start = -1;
    runUs = 0;
  };
  for (let index = 0; index < samples.length; index += 1) {
    const id = samples[index]!;
    const node = byId.get(id);
    const idle = !node || node.callFrame.functionName === IDLE || isProfilerSelfNode(id);
    if (idle) {
      closeRun(index);
      continue;
    }
    if (start < 0) start = index;
    else runUs += Math.max(0, deltas[index] ?? 0);
  }
  closeRun(samples.length);
  if (runs.length === 0) return null;

  // Exclude pure OS-pause runs before picking near-miss freezes so a 4 s VM
  // pause cannot outweigh and mask a real 1.5 s JS or native stall. Fall back
  // to all runs when no run has >= MIN_RUN_MS of active work so `os-pause`
  // still reports cleanly.
  const activeRuns = runs.filter((run) => run.nonPauseMs >= MIN_RUN_MS);
  const candidateRuns = activeRuns.length > 0 ? activeRuns : runs;
  const nearMisses = candidateRuns.filter((run) => (
    activeRuns.length > 0
      ? run.nonPauseMs >= BRAIN_LOOP_WATCHDOG_NEAR_MISS_MS
      : run.ms >= BRAIN_LOOP_WATCHDOG_NEAR_MISS_MS
  ));
  const blamed = nearMisses.length > 0 ? nearMisses : candidateRuns;
  // Time per leaf node and self time per frame, inside those runs only.
  // Filter single >1 s wall-clock gaps on JS frames (OS/gVisor VM pauses)
  // before choosing the heaviest frame so multiple VM pauses in one profile
  // never blame an innocent JS function (ADE-BRAIN-9K / AC), while blocking
  // native/Node syscalls (SQLite, fs, child_process, GC) stay attributable.
  const leafUs = new Map<number, number>();
  const selfUs = new Map<string, number>();
  let maxAllSampleDeltaUs = 0;
  let maxNonPauseSampleDeltaUs = 0;
  let osPauseUs = 0;
  let longestNonPauseBlamedRunUs = 0;
  let longestRunGcShare: LongestRunGcShare = "none";
  let hasLongestNonPauseRun = false;
  let blamedActiveUs = 0;
  let blamedNonPauseUs = 0;
  for (const run of blamed) {
    let runNonPauseTotalUs = 0;
    let runGcUs = 0;
    for (let index = run.start; index < run.end - 1; index += 1) {
      const id = samples[index]!;
      const us = Math.max(0, deltas[index + 1] ?? 0);
      if (us > maxAllSampleDeltaUs) maxAllSampleDeltaUs = us;
      const node = byId.get(id);
      if (node && isAdeFrame(node.callFrame) && us > OS_PAUSE_SINGLE_DELTA_US) {
        osPauseUs += us;
        continue;
      }
      if (us > maxNonPauseSampleDeltaUs) maxNonPauseSampleDeltaUs = us;
      runNonPauseTotalUs += us;
      blamedNonPauseUs += us;
      leafUs.set(id, (leafUs.get(id) ?? 0) + us);
      if (node?.callFrame.functionName === GARBAGE_COLLECTOR) {
        runGcUs += us;
      }
      if (node && !NOT_A_CAUSE.has(node.callFrame.functionName)) {
        blamedActiveUs += us;
        const label = frameLabel(node.callFrame);
        selfUs.set(label, (selfUs.get(label) ?? 0) + us);
      }
    }
    if (runNonPauseTotalUs > 0) {
      const runShare = classifyLongestRunGcShare(runGcUs, runNonPauseTotalUs);
      if (!hasLongestNonPauseRun || runNonPauseTotalUs > longestNonPauseBlamedRunUs) {
        longestNonPauseBlamedRunUs = runNonPauseTotalUs;
        longestRunGcShare = runShare;
        hasLongestNonPauseRun = true;
      } else if (runNonPauseTotalUs === longestNonPauseBlamedRunUs && longestRunGcShare !== runShare) {
        longestRunGcShare = "mixed_tie";
      }
    }
  }
  // The heaviest stack: the leaf node with the most non-pause time, then its callers.
  let heaviest: number | null = null;
  for (const [id, us] of leafUs) {
    const node = byId.get(id);
    if (!node || NOT_A_CAUSE.has(node.callFrame.functionName)) continue;
    if (heaviest == null || us > (leafUs.get(heaviest) ?? 0)) heaviest = id;
  }
  const minBlamedNonPauseMs = nearMisses.length > 0 ? BRAIN_LOOP_WATCHDOG_NEAR_MISS_MS : MIN_RUN_MS;
  const osPaused = osPauseUs > 0 && longestNonPauseBlamedRunUs / 1_000 < minBlamedNonPauseMs;
  // Only classify as `unknown` when non-cause samples (`(program)` / `(root)`)
  // dominate the non-pause blamed time (>50%), so a few `(program)` ticks inside
  // a real JS stall still preserve its culprit while a 3 s `(program)` gap with
  // 10 ms of JS does not blame an unrelated helper.
  const unattributedGap = !osPaused && (
    heaviest == null
    || (blamedNonPauseUs > 0 && blamedActiveUs / blamedNonPauseUs < 0.5)
  );
  const frames: CallFrame[] = [];
  if (!osPaused && !unattributedGap) {
    for (let id: number | undefined = heaviest ?? undefined; id != null; id = parentOf.get(id)) {
      const node = byId.get(id);
      if (!node || node.callFrame.functionName === "(root)") break;
      frames.push(node.callFrame);
    }
  }
  const culpritFrame = frames.find(isAdeFrame) ?? null;
  const leafFrame = frames[0] ?? null;
  const cause: BrainStallCause = osPaused ? "os-pause" : unattributedGap ? "unknown" : stallCause(frames);
  const anchor = frames.slice(0, TRACE_FRAMES_KEPT).find((frame) => isAdeFrame(frame) && stableName(frame.functionName))?.functionName ?? null;
  // The cause alone for Node's and SQLite's work: the stack trace says which
  // ADE code asked. ADE's own code, a package's code, and Node module-loader
  // stalls are split by a bounded, privacy-safe attribution key (originating
  // package or stable caller function) so distinct freezes do not collapse into
  // one opaque Sentry bucket.
  const attributionKey = cause === "module-load"
    ? moduleLoadAttribution(frames, anchor)
    : (cause === "ade-code" || cause.startsWith("library:"))
      ? anchor
      : null;
  const fingerprint = ["brain-stall", cause, ...(attributionKey ? [attributionKey] : [])];
  const totalOsPauseMs = Math.round(runs.reduce((sum, run) => sum + run.osPauseMs, 0));
  const rawFrozenMs = Math.round(runs.reduce((sum, run) => sum + run.ms, 0));
  const rawLongestRunMs = Math.round(Math.max(...runs.map((run) => run.ms)));
  const nonPauseRuns = activeRuns.length > 0 ? activeRuns : runs;
  const nonPauseFrozenMs = Math.round(nonPauseRuns.reduce((sum, run) => sum + run.nonPauseMs, 0));
  const nonPauseLongestRunMs = Math.round(Math.max(...nonPauseRuns.map((run) => run.nonPauseMs)));
  // When OS pauses were filtered out and a real stall remains, report non-pause
  // freeze durations and active run count so machinePressure & Sentry reflect
  // real work rather than filtered VM pauses.
  const useNonPauseDurations = totalOsPauseMs > 0 && !osPaused;
  const maxNonPauseSampleDeltaMs = Math.round(maxNonPauseSampleDeltaUs / 1_000);
  const maxSampleDeltaMs = Math.round((useNonPauseDurations ? maxNonPauseSampleDeltaUs : maxAllSampleDeltaUs) / 1_000);
  return {
    frozenMs: useNonPauseDurations ? nonPauseFrozenMs : rawFrozenMs,
    osPauseMs: totalOsPauseMs,
    runs: useNonPauseDurations ? activeRuns.length : runs.length,
    longestRunMs: useNonPauseDurations ? nonPauseLongestRunMs : rawLongestRunMs,
    maxSampleDeltaMs,
    singleGap: cause !== "os-pause" && maxNonPauseSampleDeltaMs > OS_PAUSE_SINGLE_DELTA_MS,
    longestRunGcShare: cause === "garbage-collection" ? longestRunGcShare : null,
    culprit: culpritFrame ? frameLabel(culpritFrame) : null,
    leaf: leafFrame ? frameLabel(leafFrame) : null,
    leafName: leafFrame ? leafFrame.functionName || "(anonymous)" : null,
    stack: frames.slice(0, STACK_FRAMES_KEPT).map(frameLabel),
    topFrames: [...selfUs]
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP_FRAMES_KEPT)
      .map(([frame, us]) => ({ frame, ms: Math.round(us / 1_000) })),
    cause,
    anchor,
    frames,
    fingerprint,
  };
}

export type BrainStallProfiler = {
  /**
   * The watchdog saw a freeze that started `startedAgoMs` ago: profile the
   * next minute, unless one ran within the hour.
   */
  noteStall(stall: { startedAgoMs: number }): void;
  dispose(): void;
};

type UsageSample = { majorFaults: number; cpuMs: number; atMs: number };

type MachinePressure = {
  freezeCause: ReturnType<typeof brainLoopFreezeCause>;
  majorFaultsPer30s: number | null;
  cpuMs: number;
};

function usageNow(): UsageSample {
  const usage = process.resourceUsage();
  return {
    majorFaults: usage.majorPageFault,
    cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1_000,
    atMs: performance.now(),
  };
}

/**
 * Who froze the brain during the profile, by the watchdog's own rule
 * (brainLoopFreezeCause): memory when it read pages back from swap at a
 * starved rate. Only major faults count here: the minor-fault rule needs the
 * CPU share of the freeze alone, and the profile's minute also holds idle
 * time. libuv counts every Windows fault as major, so Windows is never
 * judged memory-starved.
 */
function machinePressure(
  start: UsageSample,
  end: UsageSample,
  summary: Pick<BrainStallProfileSummary, "frozenMs" | "runs"> | null,
): MachinePressure {
  const windowMs = Math.max(1, end.atMs - start.atMs);
  const majorFaults = Math.max(0, end.majorFaults - start.majorFaults);
  const cpuMs = Math.max(0, end.cpuMs - start.cpuMs);
  const faultsMeaningful = process.platform !== "win32";
  // When a single freeze run occurred during the 60 s profile with enough
  // major faults to represent a real swap burst (not a handful of stray faults
  // over the minute), judge against `summary.frozenMs` so brief swap bursts
  // (e.g. 42 faults in 4.68 s = 269/30 s) are not diluted across 60 s of idle time.
  const faultWindowMs = summary
    && summary.runs === 1
    && summary.frozenMs > 0
    && majorFaults >= BURST_MIN_MAJOR_FAULTS
    ? Math.min(windowMs, summary.frozenMs)
    : windowMs;
  return {
    freezeCause: brainLoopFreezeCause({
      majorFaults: faultsMeaningful ? majorFaults : null,
      minorFaults: null,
      cpuMs,
      windowMs: faultWindowMs,
      syncFsCallBlockedMs: null,
    }, BRAIN_LOOP_FREEZE_LIMITS),
    majorFaultsPer30s: faultsMeaningful ? Math.round((majorFaults * 30_000) / faultWindowMs) : null,
    cpuMs: Math.round(cpuMs),
  };
}

/**
 * True when an `ade-code` freeze summary whose heaviest leaf is a JS/ADE frame
 * spans >= 3 s of wall time while the entire 60 s profile burned less than half
 * that amount of CPU AND exhibits independent scheduler/preemption gap evidence
 * (`osPauseMs > 0` or `maxSampleDeltaMs >= 500`) — characteristic of OS
 * preemption / Defender / VM scheduling stalls on Windows where libuv's
 * page-fault counters cannot diagnose pressure (`ADE-BRAIN-9K`). Requiring both
 * `isAdeFrame(frames[0])` and gap evidence ensures short-slice synchronous waits
 * such as repeated `Atomics.wait(..., 25)` lock contention remain reportable.
 */
export function isLowCpuOsPreemption(
  summary: Pick<BrainStallProfileSummary, "cause" | "frozenMs" | "frames" | "osPauseMs" | "maxSampleDeltaMs">,
  pressure: Pick<MachinePressure, "cpuMs"> | null,
): boolean {
  return summary.cause === "ade-code"
    && summary.frames.length > 0
    && isAdeFrame(summary.frames[0]!)
    && (summary.osPauseMs > 0 || summary.maxSampleDeltaMs >= 500)
    && pressure != null
    && summary.frozenMs >= 3_000
    && pressure.cpuMs < summary.frozenMs * 0.5;
}

/**
 * `log` gets the summary as a log line (`brain.stall_profile`); the logger
 * mirrors it to Sentry Logs.
 */
export function createBrainStallProfiler(deps: {
  log: (event: string, meta: Record<string, unknown>) => void;
}): BrainStallProfiler {
  let lastStartedAt: number | null = null;
  let session: inspector.Session | null = null;
  /** Process counters when the profile started: what paging the minute cost. */
  let usageAtStart: UsageSample | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Freezes the watchdog saw while the profile ran. */
  let stallsInProfile = 0;
  /** A finished profile that caught a freeze, waiting for the watchdog's late word on it. */
  let awaitingStall: {
    summary: BrainStallProfileSummary;
    pressure: MachinePressure | null;
    stoppedAt: number;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let disposed = false;
  const reportedCauses = new Set<string>();

  const stopAwaitingStall = () => {
    if (awaitingStall) clearTimeout(awaitingStall.timer);
    awaitingStall = null;
  };

  const post = (target: inspector.Session, method: string, params?: Record<string, unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      target.post(method, params, (error, result) => (error ? reject(error) : resolve(result)));
    });

  const logFailure = (error: unknown) => {
    // Stopping the brain disconnects the session under a profile in flight.
    if (disposed) return;
    deps.log("brain.stall_profile_failed", { error: error instanceof Error ? error.message : String(error) });
  };

  const end = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    try {
      session?.disconnect();
    } catch {
      // Already gone.
    }
    session = null;
  };

  /** A freeze in the profile long enough to be a near miss. */
  const reportable = (summary: BrainStallProfileSummary) => summary.longestRunMs >= BRAIN_LOOP_WATCHDOG_NEAR_MISS_MS;


  /** One Sentry issue for each cause the brain owns. */
  const report = (summary: BrainStallProfileSummary, pressure: MachinePressure | null) => {
    if (
      pressure?.freezeCause === "memory"
      || summary.cause === "os-pause"
      || isLowCpuOsPreemption(summary, pressure)
    ) return;
    const key = summary.fingerprint.join("|");
    if (reportedCauses.has(key)) return;
    reportedCauses.add(key);
    const title = `Brain froze in ${causeTitle(summary.cause)}`;
    const memory = process.memoryUsage();
    captureProblem(title, {
      level: "warning",
      stack: stallStackTrace(title, summary.frames),
      fingerprint: summary.fingerprint,
      tags: {
        stall_cause: summary.cause,
        stall_leaf: summary.leafName,
        stall_anchor: summary.anchor,
        // A wrapped fs read can sit above Node's loader and group with
        // ordinary file I/O. Record loader presence without changing the
        // cause, fingerprint or capture budget, or sending module paths.
        stall_loader_on_stack: summary.cause === "file-system"
          ? summary.frames.slice(0, TRACE_FRAMES_KEPT).some((frame) => MODULE_LOADER_NODE_MODULES.has(nodeModuleOf(frame.url) ?? ""))
          : undefined,
        // Sampled wall-time share of GC inside the longest blamed stall run
        // (not GC CPU time or causation); attached only to existing GC reports.
        stall_longest_run_gc_share: summary.cause === "garbage-collection"
          ? summary.longestRunGcShare ?? undefined
          : undefined,
        stall_single_gap: summary.singleGap ? "true" : "false",
      },
      extra: {
        // The minified names, for a build whose source map Sentry lacks.
        culprit: summary.culprit,
        leaf: summary.leaf,
        frozenMs: summary.frozenMs,
        osPauseMs: summary.osPauseMs,
        runs: summary.runs,
        longestRunMs: summary.longestRunMs,
        maxSampleDeltaMs: summary.maxSampleDeltaMs,
        stack: summary.stack,
        topFrames: summary.topFrames,
        freezeCause: pressure?.freezeCause ?? null,
        majorFaultsPer30s: pressure?.majorFaultsPer30s ?? null,
        cpuMsInProfile: pressure?.cpuMs ?? null,
        // A garbage-collection freeze is about the heap's size.
        heapUsedMb: Math.round(memory.heapUsed / 1_048_576),
        heapTotalMb: Math.round(memory.heapTotal / 1_048_576),
        rssMb: Math.round(memory.rss / 1_048_576),
      },
    });
  };

  const finish = async (target: inspector.Session) => {
    try {
      const stopped = (await post(target, "Profiler.stop")) as { profile?: BrainCpuProfile } | undefined;
      // Read after the stop: a freeze noted while it ran is in the profile.
      const sawStall = stallsInProfile > 0;
      const usageAtEnd = usageAtStart ? usageNow() : null;
      const summary = stopped?.profile ? summarizeBrainStallProfile(stopped.profile) : null;
      const pressure = usageAtStart && usageAtEnd ? machinePressure(usageAtStart, usageAtEnd, summary) : null;
      if (!summary) {
        deps.log("brain.stall_profile", { caught: false, profiledMs: PROFILE_MS, stallsInProfile, ...pressure });
        return;
      }
      const lowCpuPreemption = pressure?.freezeCause !== "memory" && isLowCpuOsPreemption(summary, pressure);
      deps.log("brain.stall_profile", {
        caught: true,
        profiledMs: PROFILE_MS,
        stallsInProfile,
        ...pressure,
        ...(lowCpuPreemption ? { freezeCause: "os-pause" } : {}),
        frozenMs: summary.frozenMs,
        osPauseMs: summary.osPauseMs,
        runs: summary.runs,
        longestRunMs: summary.longestRunMs,
        maxSampleDeltaMs: summary.maxSampleDeltaMs,
        singleGap: summary.singleGap,
        cause: lowCpuPreemption ? "os-pause" : summary.cause,
        culprit: summary.culprit,
        leaf: summary.leaf,
        stack: summary.stack.join(" < "),
        topFrames: summary.topFrames.map((entry) => `${entry.frame} ${entry.ms}ms`).join(" | "),
      });
      if (!reportable(summary) || pressure?.freezeCause === "memory" || summary.cause === "os-pause" || lowCpuPreemption || disposed) return;
      if (sawStall) {
        report(summary, pressure);
        return;
      }
      // A freeze that ended just before the stop reaches `noteStall` later
      // (one loop turn, or seconds for a lag the watchdog held).
      stopAwaitingStall();
      const timer = setTimeout(stopAwaitingStall, LATE_STALL_WAIT_MS);
      timer.unref?.();
      awaitingStall = { summary, pressure, stoppedAt: performance.now(), timer };
    } catch (error) {
      logFailure(error);
    } finally {
      if (session === target) end();
    }
  };

  return {
    noteStall({ startedAgoMs }) {
      if (disposed) return;
      if (session) {
        stallsInProfile += 1;
        return;
      }
      if (awaitingStall && performance.now() - startedAgoMs <= awaitingStall.stoppedAt) {
        const { summary, pressure } = awaitingStall;
        stopAwaitingStall();
        report(summary, pressure);
        return;
      }
      if (process.env.ADE_DISABLE_STALL_PROFILE === "1") return;
      const startedAt = Date.now();
      if (lastStartedAt != null && startedAt - lastStartedAt < PROFILE_COOLDOWN_MS) return;
      lastStartedAt = startedAt;
      stallsInProfile = 0;
      let target: inspector.Session;
      try {
        target = new inspector.Session();
        target.connect();
      } catch (error) {
        logFailure(error);
        return;
      }
      session = target;
      void (async () => {
        try {
          await post(target, "Profiler.enable");
          await post(target, "Profiler.setSamplingInterval", { interval: PROFILE_SAMPLING_US });
          await post(target, "Profiler.start");
          usageAtStart = usageNow();
        } catch (error) {
          logFailure(error);
          if (session === target) end();
          return;
        }
        if (disposed || session !== target) return;
        timer = setTimeout(() => void finish(target), PROFILE_MS);
        timer.unref?.();
      })();
    },
    dispose() {
      disposed = true;
      stopAwaitingStall();
      end();
    },
  };
}
