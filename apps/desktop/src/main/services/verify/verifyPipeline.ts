/**
 * One review, from a claimed run to findings. Three reviewers read the change, each its own way; what
 * they suspect is counted once; a scientist writes a script for each, which the engine itself runs twice
 * with and twice without the pull request; a judge has the last word on what the scripts left open.
 *
 * The agents only read. Everything that runs, runs here, in checkouts of its own (`verifyWorkspace.ts`),
 * and only when the run's policy lets code of the pull request run at all.
 */
import path from "node:path";
import { runWithConcurrency } from "../../../shared/concurrency";
import { verifyHasIosUiChanges, verifyHasUiChanges, verifyIsIosSimulatorStartCommand, verifyReviewedPaths, verifyVisualProofPlan, type VerifyVisualProofPlan } from "../../../shared/verify/verifyPolicy";
import {
  VERIFY_LIMITS,
  pendingVerifySteps,
  verifyFindingsThatFit,
  type VerifyChatRole,
  type VerifyFinding,
  type VerifyRecheck,
  type VerifyReproScript,
  type VerifyRunAssignment,
  type VerifyRunStep,
  type VerifyRunUpdate,
  type VerifyStepId,
} from "../../../shared/verify/verifyTypes";
import type { HostedPrProofUploader } from "../prs/prBodyProofStaging";
import { resolveHeadlessChromiumBinary } from "../scenes/headlessScenePreviewRenderer";
import { parseVerifyDiff, prioritizeVerifyDiffFiles, shardVerifyDiff, shuffledFor, type VerifyDiffFile, type VerifyShard } from "./verifyDiff";
import { bootVerifyApp, bootVerifyIosSimulator, type VerifyIosSimulator } from "./verifyEnvironment";
import {
  candidatesIn, checkedFilesIn, classifyProof, dedupeCandidates, isSameBug, judgeVerdictsIn, judgedFindings, scientistAnswerIn, verdictOfPair,
  type ScriptRun, type VerifyCandidate,
} from "./verifyFindings";
import { VERIFY_LENSES, WRAP_UP_PROMPT, detectivePrompt, judgePrompt, keepLookingPrompt, scientistPrompt, scriptFeedbackPrompt, type VerifyLens } from "./verifyPrompts";
import {
  VERIFY_MAX_RUN_PROOF_UPLOADS,
  captureVerifyVisualProof,
  collectVerifyProofFiles,
  formatVerifyBrowserTrace,
  prepareSafeProofDir,
  publicText,
  uploadVerifyProofMedia,
  type CapturedProofArtifact,
  type VerifyVisualCaptureResult,
  type VerifyVisualProofSpec,
} from "./verifyProof";
import { createVerifyCheckout, verifyDiffText, verifyTargetMovedOn, withoutSecrets, type VerifyApp, type VerifyCheckout, type VerifyCommits } from "./verifyWorkspace";

export { publicText };

export type VerifyAgents = {
  /** A new read-only chat in the run's lane. */
  open(role: VerifyChatRole, label: string): Promise<string>;
  /** One turn. `finished: false`: the time was up, and `text` is what it had written. */
  ask(sessionId: string, prompt: string, options: { timeoutMs: number; signal: AbortSignal }): Promise<{ text: string; finished: boolean }>;
};

export type VerifyPipelineIo = {
  projectRoot: string;
  /** An empty folder of this run, for its checkouts. */
  workDir: string;
  commits: VerifyCommits;
  agents: VerifyAgents;
  /** The project's own secrets by name; only names the run's policy lists are asked for. */
  readSecrets(names: readonly string[]): Record<string, string>;
  /** Tells the server; called on each change. */
  report(update: VerifyRunUpdate): void;
  /** Uploads a verified proof screenshot/video and returns its public HTTPS URL. Optional: omitted or failing never fails the review. */
  uploadProofMedia?: HostedPrProofUploader | null;
  /** Optional seam for tests; defaults to live headless Chromium / iOS Simulator capture. */
  captureVisualProof?: typeof captureVerifyVisualProof;
  /** Optional seam for tests; defaults to live Verify-owned iOS Simulator provisioning on macOS. */
  bootIosSimulator?: typeof bootVerifyIosSimulator;
  signal: AbortSignal;
  log(event: string, meta: Record<string, unknown>): void;
};

export type VerifyReview = { findings: VerifyFinding[]; rechecks: VerifyRecheck[]; steps: VerifyRunStep[] };

const MAX_CANDIDATES = 12;
/** Cap simultaneous discovery shards so giant PRs (100+ files) don't thrash CPU or provider rate limits. */
export const VERIFY_DETECTIVE_CONCURRENCY = 4;
const SCIENTISTS_AT_ONCE = 3;
const SCRIPT_MS = 60_000;
const VISUAL_CAPTURE_MS = 35_000;
/** Kept back from each agent's time so it can write down what it has. */
const WRAP_UP_MS = 40_000;
/** How much of the run's time is over when each stage has to end. */
const ENDS_AT = { detectives: 0.45, scientist: 0.72, base: 0.9, judge: 1 };

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Steps as a person sees them, reported on each change. */
export function createStepBoard(report: (update: VerifyRunUpdate) => void) {
  const steps = pendingVerifySteps();
  return {
    steps,
    set(id: VerifyStepId, status: VerifyRunStep["status"], detail: string | null = null): void {
      const step = steps.find((entry) => entry.id === id)!;
      const now = Date.now();
      step.status = status;
      step.startedAt ??= status === "skipped" ? null : now;
      step.endedAt = status === "running" || status === "pending" ? null : now;
      step.detail = detail ?? step.detail;
      report({ steps: steps.map((entry) => ({ ...entry })) });
    },
  };
}

const outputOf = (runs: readonly ScriptRun[] | null, folders: readonly string[]): string =>
  publicText((runs?.[0]?.output ?? "").slice(-VERIFY_LIMITS.output), folders).slice(-VERIFY_LIMITS.output);

/** One side of the comparison: its checkout, its dependencies and, when the proof plan boots the app, the app. */
async function openSide(
  assignment: VerifyRunAssignment,
  io: VerifyPipelineIo,
  name: "head" | "base",
  until: number,
  proofPlan: VerifyVisualProofPlan,
  folders: readonly string[],
) {
  const { bootRecipe: recipe, readyCheckUrl } = assignment.config.environmentConfig;
  const checkout: VerifyCheckout = await createVerifyCheckout(io.projectRoot, path.join(io.workDir, name), io.commits[name]);
  let problem: string | null = null;
  const hasServices = checkout.hasServices(recipe);
  if (recipe?.install.length) problem = await checkout.install(recipe.install, { timeoutMs: until - Date.now(), signal: io.signal });
  const installed = Boolean(recipe?.install.length) && !problem;
  let app: VerifyApp | null = null;
  let simulator: VerifyIosSimulator | null = null;
  const secrets = proofPlan.bootApp ? io.readSecrets(assignment.sandbox.secretNames) : {};
  const bootIosSimulatorFn = io.bootIosSimulator ?? bootVerifyIosSimulator;
  const openApp = async (): Promise<void> => {
    if (!proofPlan.bootApp || !recipe?.start || problem) return;
    if (recipe.port) {
      try {
        const booted = await bootVerifyApp({
          cwd: checkout.dir,
          env: checkout.env,
          environment: { bootRecipe: recipe, readyCheckUrl },
          secrets,
          timeoutMs: Math.min(120_000, Math.max(5_000, until - Date.now())),
          signal: io.signal,
          runInstall: false,
          // During PR reviews, keep the app running once its port listens and `readyCheckUrl` (if any)
          // passes — API servers whose `/` returns 404 or PRs breaking `/` (500) or smoke checks must
          // remain booted so Scientist can run HEAD vs BASE scripts against them.
          runContentCheck: false,
          runSmoke: false,
        });
        if (booted.ok && booted.app) {
          app = booted.app;
        } else {
          const failedTier = booted.tiers.find((tier) => tier.status === "failed");
          problem = booted.detail ?? failedTier?.detail ?? "The app did not pass its readiness checks.";
        }
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
      return;
    }
    if (proofPlan.surface === "ios_simulator" || (process.platform === "darwin" && verifyIsIosSimulatorStartCommand(recipe.start))) {
      try {
        const booted = await bootIosSimulatorFn({
          cwd: checkout.dir,
          env: checkout.env,
          startCommand: recipe.start,
          secrets,
          timeoutMs: Math.min(180_000, Math.max(15_000, until - Date.now())),
          signal: io.signal,
        });
        if (booted.ok && booted.simulator) {
          simulator = booted.simulator;
        } else {
          problem = booted.detail ?? "The Verify-owned iOS Simulator could not start.";
        }
      } catch (error) {
        problem = error instanceof Error ? error.message : String(error);
      }
    }
  };
  const chrome = proofPlan.bootApp || proofPlan.captureVisualProof ? resolveHeadlessChromiumBinary() : null;
  const captureFn = io.captureVisualProof ?? captureVerifyVisualProof;
  let last: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work);
    last = next.catch(() => undefined);
    return next;
  };
  return {
    checkout, installed, hasServices, chrome: Boolean(chrome), secrets, openApp,
    hasApp: () => app !== null || simulator !== null,
    hasWebApp: () => app !== null,
    hasSimulator: () => simulator !== null,
    appUrl: () => app?.url ?? null,
    simulatorUdid: () => simulator?.udid ?? null,
    problem: () => problem,
    /** One script at a time: they share the checkout, and often a port. */
    runTwice(script: VerifyReproScript, proofDir?: string): Promise<ScriptRun[] | null> {
      return serialize(async () => {
        io.signal.throwIfAborted();
        const timeoutMs = Math.min(SCRIPT_MS, until - Date.now());
        if (timeoutMs < 2_000) return [];
        let safeProofDir: string | null = null;
        if (proofDir) {
          safeProofDir = await prepareSafeProofDir(io.workDir, proofDir, io.projectRoot);
          if (!safeProofDir) {
            io.log("verify.proof_dir_rejected", { side: name, proofDir: publicText(proofDir, folders) });
          }
        }
        const runs = await checkout.runTwice(script, {
          timeoutMs,
          signal: io.signal,
          appRuns: app !== null || simulator !== null,
          env: {
            ...(app ? { DAEX_VERIFY_URL: app.url } : {}),
            ...(app && chrome ? { DAEX_VERIFY_CHROME: chrome } : {}),
            ...(simulator ? { DAEX_VERIFY_SIMULATOR_UDID: simulator.udid } : {}),
            ...(safeProofDir ? { DAEX_VERIFY_PROOF_DIR: safeProofDir } : {}),
          },
        });
        // The app holds the project's secrets and may answer the script with one. What a script prints can end up on GitHub.
        return runs && runs.map((run) => ({ ...run, output: withoutSecrets(run.output, secrets) }));
      });
    },
    /** Runs a visual proof capture serially against this side's booted app (or owned iOS Simulator). */
    captureVisual(candidateId: string, spec: VerifyVisualProofSpec, captureUntil = until): Promise<VerifyVisualCaptureResult | null> {
      return serialize(async () => {
        io.signal.throwIfAborted();
        const timeoutMs = Math.min(VISUAL_CAPTURE_MS, captureUntil - Date.now());
        if (timeoutMs < 5_000) return null;
        // An injected captureVisualProof seam may run in tests on machines without Chromium installed.
        if (spec.surface === "browser" && (!app || (app.isAlive && !app.isAlive()) || (!chrome && !io.captureVisualProof))) return null;
        if (spec.surface === "ios_simulator" && !simulator && !io.captureVisualProof) return null;
        const rawOutputDir = path.join(io.workDir, "proof", candidateId, name);
        const outputDir = await prepareSafeProofDir(io.workDir, rawOutputDir, io.projectRoot);
        if (!outputDir) {
          io.log("verify.proof_dir_rejected", { side: name, candidateId });
          return null;
        }
        try {
          const captured = await captureFn({
            appUrl: app?.url ?? null,
            ownedSimulatorUdid: simulator?.udid ?? null,
            spec,
            outputDir,
            side: name,
            folders,
            secrets,
            chromiumPath: chrome,
            timeoutMs,
            signal: io.signal,
            log: io.log,
          });
          if (captured.note && !captured.artifacts.length) {
            io.log("verify.visual_proof_note", { side: name, candidateId, note: captured.note });
          }
          return captured;
        } catch (error) {
          io.signal.throwIfAborted();
          io.log("verify.visual_proof_failed", { side: name, candidateId, error: error instanceof Error ? error.message : String(error) });
          return null;
        }
      });
    },
    /** Ends the app, any Verify-owned iOS Simulator, and the services beside it. */
    async close(): Promise<void> {
      await app?.stop().catch(() => undefined);
      app = null;
      await simulator?.stop().catch(() => undefined);
      simulator = null;
      if (!(await checkout.stopServices())) io.log("verify.services_kept", { side: name });
    },
  };
}
type Side = Awaited<ReturnType<typeof openSide>>;

/**
 * An agent's turn that ends in time: when its time is up it is told to write down what it has.
 * `finished`: it got to do that. `cut`: it was told to, so it may not have read everything.
 */
async function askInTime(io: VerifyPipelineIo, sessionId: string, prompt: string, until: number): Promise<{ text: string; finished: boolean; cut: boolean }> {
  const left = until - Date.now();
  if (left <= 0) return { text: "", finished: false, cut: true };
  const wrapUp = Math.min(WRAP_UP_MS, left / 4);
  const first = await io.agents.ask(sessionId, prompt, { timeoutMs: Math.max(5_000, left - wrapUp), signal: io.signal });
  if (first.finished) return { ...first, cut: false };
  const rest = await io.agents.ask(sessionId, WRAP_UP_PROMPT, { timeoutMs: Math.max(5_000, until - Date.now()), signal: io.signal }).catch((error: unknown) => {
    io.signal.throwIfAborted();
    io.log("verify.wrap_up_failed", { sessionId, error: String(error) });
    return { text: "", finished: false };
  });
  return { text: `${first.text}\n${rest.text}`, finished: rest.finished, cut: true };
}

async function detect(assignment: VerifyRunAssignment, io: VerifyPipelineIo, lens: VerifyLens, shard: VerifyShard, label: string, until: number) {
  const sessionId = await io.agents.open("detective", label);
  const first = await askInTime(io, sessionId, detectivePrompt(assignment, lens, shard, assignment.priorFindings), until);
  let { text, finished, cut } = first;
  const paths = shard.files.map((file) => file.path);
  const unread = () => { const checked = checkedFilesIn(text, paths); return paths.filter((file) => !checked.has(file)); };
  // A reviewer that found one good bug likes to stop there. It is sent back once for what it did not read.
  if (first.finished && unread().length) {
    if (until - Date.now() > WRAP_UP_MS) {
      const more = await askInTime(io, sessionId, keepLookingPrompt(unread()), until);
      text += `\n${more.text}`;
      finished = more.finished;
      cut ||= more.cut;
    } else cut = true;
  }
  // A file marked as read says nothing of bugs the reviewer did not get to write down, and another
  // reviewer's mark on a file says nothing of what this one would have seen there.
  return { candidates: candidatesIn(text), read: [...checkedFilesIn(text, paths)], done: finished && !(cut && unread().length) };
}

type Tested = {
  candidate: VerifyCandidate;
  explanation: string;
  outcome: "static" | "on_head" | "dropped";
  script: VerifyReproScript | null;
  head: ScriptRun[] | null;
  visualProof?: VerifyVisualProofSpec | null;
  visualProofRejected?: boolean;
  headArtifacts?: CapturedProofArtifact[];
  browserTrace?: string;
  /** Nobody got to an answer. */
  untested?: boolean;
};

async function test(
  assignment: VerifyRunAssignment,
  io: VerifyPipelineIo,
  candidate: VerifyCandidate,
  side: Side | null,
  until: number,
  proofPlan: VerifyVisualProofPlan,
  folders: readonly string[],
): Promise<Tested> {
  const sessionId = await io.agents.open("scientist", `${candidate.file.split("/").at(-1)}:${candidate.line}`);
  let prompt = scientistPrompt(assignment, candidate, {
    platform: process.platform,
    installed: side?.installed ?? false,
    appUrl: side?.hasWebApp() ?? false,
    chrome: side?.chrome ?? false,
    simulator: side?.hasSimulator() ?? false,
    proofMode: proofPlan.effectiveMode,
    visualSurface: proofPlan.captureVisualProof ? proofPlan.surface : null,
  });
  let tested: Tested = { candidate, explanation: candidate.explanation, outcome: "static", script: null, head: null };
  const scriptProofDir = proofPlan.captureVisualProof ? path.join(io.workDir, "proof", candidate.id, "script-head") : undefined;
  for (let turn = 0; turn < 2; turn += 1) {
    const { text } = await askInTime(io, sessionId, prompt, until);
    const answer = scientistAnswerIn(text);
    if (!answer) return { ...tested, untested: true };
    const visualProof = proofPlan.captureVisualProof ? answer.visualProof ?? tested.visualProof ?? null : null;
    const visualProofRejected = proofPlan.captureVisualProof && !visualProof && (answer.visualProofRejected || tested.visualProofRejected);
    tested = {
      ...tested,
      explanation: answer.explanation || tested.explanation,
      ...(visualProof ? { visualProof, visualProofRejected: false } : visualProofRejected ? { visualProofRejected: true } : {}),
    };
    if (answer.verdict === "refuted") return { ...tested, outcome: "dropped", untested: false };
    if (answer.verdict === "static" || !answer.script || !side) return { ...tested, outcome: "static" };
    const head = await side.runTwice(answer.script, scriptProofDir) ?? [];
    if (!head.length) return { ...tested, outcome: "static", untested: true };
    const verdict = verdictOfPair(head);
    if (verdict === "bug") {
      const scriptArtifacts = scriptProofDir
        ? await collectVerifyProofFiles(scriptProofDir, { side: "head", trustedRoot: io.workDir, projectRoot: io.projectRoot, folders, secrets: side.secrets, log: io.log })
        : [];
      return { ...tested, outcome: "on_head", script: answer.script, head, ...(scriptArtifacts.length ? { headArtifacts: scriptArtifacts } : {}), untested: false };
    }
    // Ran to its end twice and saw the right behavior: after a second try that is an answer. Without the
    // dependencies or the app it is none: there may have been nothing to look at.
    const settled = verdict === "ok" && !side.problem();
    tested = { ...tested, outcome: settled ? "dropped" : "static", untested: !settled };
    if (until - Date.now() < 20_000) return tested;
    prompt = scriptFeedbackPrompt(head, verdict);
  }
  return tested;
}

/** Builds a fallback visual proof spec in `always` mode when Scientist proved a UI bug without emitting a flow spec. */
function effectiveVisualProofSpec(tested: Tested, proofPlan: VerifyVisualProofPlan): VerifyVisualProofSpec | null {
  if (!proofPlan.captureVisualProof || !proofPlan.surface) return null;
  if (tested.visualProof) return tested.visualProof;
  // Never replace an invalid/rejected Scientist spec with an unrelated fallback screenshot of `/`.
  if (tested.visualProofRejected) return null;
  // Only fall back when the candidate's file matches the planned visual surface (e.g. never capture a
  // web browser screenshot of `/` for a bug in an iOS `.swift` file).
  const candidateOnSurface = proofPlan.surface === "browser"
    ? !verifyHasIosUiChanges([tested.candidate.file]) && verifyHasUiChanges([tested.candidate.file])
    : verifyHasUiChanges([tested.candidate.file]);
  if (proofPlan.effectiveMode === "always" && candidateOnSurface) {
    return {
      surface: proofPlan.surface,
      path: "/",
      viewport: { width: 1280, height: 800 },
      steps: [],
      captureBefore: false,
      recordVideo: false,
      caption: tested.candidate.title,
    };
  }
  return null;
}

/** Orders HEAD and BASE artifacts for clean paired comparison (HEAD failure -> BASE baseline -> before/video/script). */
function orderPairedProofArtifacts(head: readonly CapturedProofArtifact[], base: readonly CapturedProofArtifact[]): CapturedProofArtifact[] {
  const headAfter = head.filter((entry) => entry.stage === "after");
  const baseAfter = base.filter((entry) => entry.stage === "after");
  const headBefore = head.filter((entry) => entry.stage === "before");
  const headRecording = head.filter((entry) => entry.stage === "recording");
  const headScript = head.filter((entry) => entry.stage === "script");
  const baseScript = base.filter((entry) => entry.stage === "script");
  if (headAfter.length && baseAfter.length) {
    return [...headAfter, ...baseAfter, ...headRecording, ...headBefore, ...headScript, ...baseScript].slice(0, VERIFY_LIMITS.proofMedia);
  }
  return [...headBefore, ...headAfter, ...headRecording, ...headScript, ...baseAfter, ...baseScript].slice(0, VERIFY_LIMITS.proofMedia);
}

export async function runVerifyReview(assignment: VerifyRunAssignment, outer: VerifyPipelineIo, board: ReturnType<typeof createStepBoard>): Promise<VerifyReview> {
  const { run, config, sandbox, priorFindings } = assignment;
  const startedAt = Date.now();
  const total = config.computeConfig.timeCapMinutes * 60_000;
  const endOf = (stage: keyof typeof ENDS_AT) => startedAt + total * ENDS_AT[stage];
  const folders = [outer.workDir, outer.projectRoot];
  /** Ends what still runs beside the review when the review itself is over, or failed. */
  const over = new AbortController();
  const io = { ...outer, signal: AbortSignal.any([outer.signal, over.signal]) };
  const beside: Array<Promise<Side | null>> = [];
  const rechecks: VerifyRecheck[] = [];

  const whole = parseVerifyDiff(await verifyDiffText(io.projectRoot, io.commits.base, io.commits.head));
  const reviewed = new Set(verifyReviewedPaths(whole.map((file) => file.path), config.filters));
  let files = whole.filter((file) => reviewed.has(file.path));
  if (assignment.lastReviewedSha && await verifyTargetMovedOn(io.projectRoot, assignment.lastReviewedBaseSha, io.commits.target)) {
    // Only what is new since the last review, and only files this pull request changes: a merge of the
    // target branch brings in other people's work.
    const since = await verifyDiffText(io.projectRoot, assignment.lastReviewedSha, io.commits.head).then(parseVerifyDiff).catch((error: unknown) => {
      // That commit may be gone after a force push: the whole change is read instead.
      io.log("verify.incremental_diff_failed", { runId: run.id, error: String(error) });
      return null;
    });
    if (since) files = since.filter((file) => reviewed.has(file.path));
  }
  const linesOf = new Map(whole.map((file) => [file.path, file.lines]));
  const findingOf = (tested: Tested, tier: VerifyFinding["tier"], base: ScriptRun[] | null): VerifyFinding => {
    const { candidate, script, head, browserTrace } = tested;
    const safeScript = script && publicText(script.content, folders) === script.content && publicText(script.command, folders) === script.command ? script : null;
    const headOut = outputOf(head, folders);
    let combinedHead = headOut;
    if (browserTrace) {
      const cleanTrace = publicText(browserTrace, folders);
      if (!headOut) {
        combinedHead = cleanTrace.slice(0, VERIFY_LIMITS.output);
      } else {
        // Always keep the script's own proof output intact; append browser trace only in remaining space.
        const remainingForTrace = VERIFY_LIMITS.output - headOut.length - 2;
        if (remainingForTrace > 40) {
          combinedHead = `${headOut}\n\n${cleanTrace.slice(0, remainingForTrace)}`;
        }
      }
    }
    return {
      id: candidate.id, tier, severity: candidate.severity, file: candidate.file, line: candidate.line, ...(candidate.endLine ? { endLine: candidate.endLine } : {}),
      inDiff: linesOf.get(candidate.file)?.has(candidate.endLine ?? candidate.line) ?? false,
      title: publicText(candidate.title, folders), explanation: publicText(tested.explanation, folders),
      ...(tier === "PROVEN" && safeScript ? { reproScript: safeScript } : {}),
      ...(tier === "PROVEN" ? { headOutput: combinedHead, baseOutput: outputOf(base, folders) } : {}),
    };
  };

  try {
    const scripted = priorFindings.filter((finding) => finding.reproScript);
    const proofPlan = verifyVisualProofPlan(config, {
      runsCode: sandbox.runsCode,
      changedPaths: files.map((file) => file.path),
      platform: process.platform,
      hasPriorScripted: scripted.length > 0,
    });
    const runsScripts = sandbox.runsCode && (files.length > 0 || scripted.length > 0);
    if (runsScripts) board.set("snapshot_boot", "running", proofPlan.bootApp ? "Booting app for live verification (runs a little longer)" : "Making a copy to run scripts in");
    else board.set("snapshot_boot", "skipped", sandbox.runsCode ? "Nothing to run" : "A fork: its code is only read");
    /** The copy with the pull request, and the earlier bugs checked in it, while the reviewers read. */
    const headSide: Promise<Side | null> = !runsScripts ? Promise.resolve(null) : (async () => {
      let opened: Side | null = null;
      try {
        const side = await openSide(assignment, io, "head", endOf("scientist"), proofPlan, folders);
        opened = side;
        await side.openApp();
        const problem = side.problem();
        // Without the dependencies or the app, a script's `ok` may only mean that it found nothing to look at.
        // Always supply a disposable proof output directory so saved scripts using DAEX_VERIFY_PROOF_DIR keep working on replay.
        for (const finding of scripted) {
          const recheckProofDir = path.join(io.workDir, "proof", "recheck", finding.id);
          const verdict = problem ? null : verdictOfPair(await side.runTwice(finding.reproScript!, recheckProofDir) ?? []);
          if (!verdict) rechecks.push({ findingId: finding.id, status: "unknown" });
          // Anything else, such as code that moved away, is left to the judge.
          else if (verdict === "ok" || verdict === "bug") rechecks.push({ findingId: finding.id, status: verdict === "ok" ? "fixed" : "still_failing" });
        }
        board.set("snapshot_boot", problem ? "failed" : "done", problem ? publicText(problem, folders).slice(0, 280) : side.hasApp() ? "The app runs" : "Ready");
        return side;
      } catch (error) {
        await (opened as Side | null)?.close();
        if (!io.signal.aborted) {
          io.log("verify.checkout_failed", { runId: run.id, error: String(error) });
          for (const finding of scripted) if (!rechecks.some((entry) => entry.findingId === finding.id)) rechecks.push({ findingId: finding.id, status: "unknown" });
          board.set("snapshot_boot", "failed", "The copy to run scripts in could not be made");
        }
        return null;
      }
    })();
    beside.push(headSide);

    /* Detectives */
    const found: VerifyCandidate[] = [];
    const read = new Map(files.map((file) => [file.path, 0]));
    if (files.length) {
      // Prioritize production code files ahead of tests, docs, and lockfiles in every lens,
      // and interleave shard indices across lenses under a bounded concurrency cap so giant PRs don't starve.
      const orders: Record<VerifyLens["id"], VerifyDiffFile[]> = {
        forward: prioritizeVerifyDiffFiles(files),
        reversed: prioritizeVerifyDiffFiles(files, (tier) => [...tier].reverse()),
        callers: prioritizeVerifyDiffFiles(files, (tier) => shuffledFor(tier, run.headSha)),
      };
      const byLens = VERIFY_LENSES.map((lens) => {
        const shards = shardVerifyDiff(orders[lens.id]);
        return shards.map((shard, at) => ({ lens, shard, label: shards.length > 1 ? `${lens.label} ${at + 1}/${shards.length}` : lens.label }));
      });
      const maxShards = Math.max(0, ...byLens.map((entries) => entries.length));
      const jobs: Array<{ lens: VerifyLens; shard: VerifyShard; label: string }> = [];
      for (let at = 0; at < maxShards; at += 1) {
        for (const entries of byLens) if (entries[at]) jobs.push(entries[at]!);
      }
      board.set("detectives", "running", `${plural(jobs.length, "reviewer")} on ${plural(files.length, "file")}`);
      let failed: unknown = null;
      let answered = 0;
      let stopped = 0;
      // Split the detective stage budget evenly across concurrency rounds so queued shards in multi-part
      // diffs always get time to run from their lens instead of starving behind the first 4 reviewers.
      const detectiveRounds = Math.max(1, Math.ceil(jobs.length / VERIFY_DETECTIVE_CONCURRENCY));
      const detectiveStageEnd = endOf("detectives");
      const perDetectiveRoundMs = Math.max(25_000, Math.floor(Math.max(0, detectiveStageEnd - Date.now()) / detectiveRounds));
      await runWithConcurrency(jobs, VERIFY_DETECTIVE_CONCURRENCY, async ({ lens, shard, label }) => {
        try {
          const now = Date.now();
          if (now >= detectiveStageEnd) throw new Error("The time was up before this reviewer could start.");
          const jobDeadline = detectiveRounds === 1 ? detectiveStageEnd : Math.min(detectiveStageEnd, now + perDetectiveRoundMs);
          const result = await detect(assignment, io, lens, shard, label, jobDeadline);
          answered += 1;
          if (!result.done) stopped += 1;
          found.push(...result.candidates);
          for (const file of result.read) read.set(file, (read.get(file) ?? 0) + 1);
        } catch (error) {
          io.signal.throwIfAborted();
          failed = error;
          io.log("verify.detective_failed", { runId: run.id, label, error: String(error) });
        }
      });
      if (!answered) throw failed instanceof Error ? failed : new Error("No reviewer could start.");
      const unread = [...read.values()].filter((count) => count === 0).length;
      // Not "done": a review that left something unread must not end as a clean one (`verifyIsIncomplete`).
      board.set("detectives", answered < jobs.length || stopped || unread ? "failed" : "done", [
        plural(found.length, "possible bug"),
        ...(answered < jobs.length ? [`${jobs.length - answered} of ${plural(jobs.length, "reviewer")} failed`] : []),
        ...(stopped ? [`${stopped} of ${plural(jobs.length, "reviewer")} ran out of time`] : []),
        ...(unread ? [`no reviewer finished ${plural(unread, "file")}`] : []),
      ].join(", "));
    } else {
      board.set("detectives", "skipped", "Nothing new to read");
    }

    const side = await headSide;
    io.signal.throwIfAborted();

    /* Scientist */
    const stateOf = (finding: VerifyFinding) => rechecks.find((entry) => entry.findingId === finding.id)?.status;
    // Known to be open still. One that is fixed hides nothing: the fix may have put another bug there. One that
    // only the judge can settle is compared after it has.
    const known = priorFindings.filter((finding) => stateOf(finding) === "still_failing" || stateOf(finding) === "unknown");
    const suspected = dedupeCandidates(found)
      // `reviewed` names changed files; a bug in a caller is somewhere else and passes.
      .filter((candidate) => (!linesOf.has(candidate.file) || reviewed.has(candidate.file)) && !known.some((bug) => isSameBug(bug, candidate)));
    const candidates = suspected.slice(0, MAX_CANDIDATES);
    // Too many to test each. The judge still reads the rest.
    const unscripted = suspected.slice(MAX_CANDIDATES, VERIFY_LIMITS.findingsPerRun);
    const unheard = suspected.length - candidates.length - unscripted.length;
    // Nobody looks at these, so whatever the judge says of the rest, this is no clean result.
    if (unheard) board.set("detectives", "failed", `${board.steps.find((step) => step.id === "detectives")?.detail}, ${unheard} too many to check`);
    const fresh: VerifyFinding[] = [];
    const capturedByFindingId = new Map<string, CapturedProofArtifact[]>();
    let proofSecrets: Record<string, string> = side?.secrets ?? {};
    if (candidates.length) {
      board.set("scientist", "running", `Testing ${plural(candidates.length, "possible bug")}`);
      const testedByScientist: Tested[] = [];
      const overflow: Tested[] = unscripted.map((candidate) => ({ candidate, explanation: candidate.explanation, outcome: "static", script: null, head: null, untested: true }));
      const openBase = () => {
        const opening = openSide(assignment, io, "base", endOf("base"), proofPlan, folders).catch((error: unknown) => {
          if (!io.signal.aborted) io.log("verify.base_failed", { runId: run.id, error: String(error) });
          return null;
        });
        beside.push(opening);
        return opening;
      };
      // Made ready meanwhile, unless the two apps, or their services, would want the same port.
      const early = side && !proofPlan.bootApp && !side.hasServices ? openBase() : null;
      await runWithConcurrency(candidates, SCIENTISTS_AT_ONCE, async (candidate) => {
        try {
          if (Date.now() >= endOf("scientist")) throw new Error("The time was up before this one could be tested.");
          testedByScientist.push(await test(assignment, io, candidate, side, endOf("scientist"), proofPlan, folders));
        } catch (error) {
          io.signal.throwIfAborted();
          io.log("verify.scientist_failed", { runId: run.id, error: String(error) });
          // Nobody confirmed it: the judge reads it, and drops it unless it can trace it.
          testedByScientist.push({ candidate, explanation: candidate.explanation, outcome: "static", script: null, head: null, untested: true });
        }
      });

      // Capture HEAD live visual proof while HEAD's app is still running (before closing HEAD to boot BASE).
      // Skip unscripted overflow candidates, prioritize `on_head` findings ahead of `static` ones, and
      // strictly reserve BASE time whenever `on_head` scripts still need to run on BASE so optional screenshots
      // never starve BASE verification.
      const headSpecs = new Map<string, VerifyVisualProofSpec>();
      const tested: Tested[] = [...testedByScientist, ...overflow];
      const shown = tested.filter((entry) => entry.outcome === "on_head");
      if (side && proofPlan.captureVisualProof) {
        const prioritized = [
          ...testedByScientist.filter((entry) => entry.outcome === "on_head"),
          ...testedByScientist.filter((entry) => entry.outcome === "static"),
        ];
        const now = Date.now();
        const baseRemaining = endOf("base") - now;
        const reserveForBase = shown.length > 0 ? Math.max(45_000, Math.floor(Math.max(0, baseRemaining) * 0.65)) : 15_000;
        const headCaptureBudgetMs = Math.min(45_000, Math.max(0, baseRemaining - reserveForBase));
        const headCaptureDeadline = now + headCaptureBudgetMs;
        for (const entry of prioritized) {
          if (headCaptureDeadline - Date.now() < 5_000) break;
          const spec = effectiveVisualProofSpec(entry, proofPlan);
          if (!spec) continue;
          const captured = await side.captureVisual(entry.candidate.id, spec, headCaptureDeadline);
          if (captured) {
            if (captured.artifacts.length) {
              // Record the spec for paired BASE capture only when HEAD actually captured visual artifacts.
              headSpecs.set(entry.candidate.id, spec);
              entry.headArtifacts = [...(entry.headArtifacts ?? []), ...captured.artifacts];
            }
            const trace = formatVerifyBrowserTrace(captured);
            if (trace) entry.browserTrace = trace;
          }
        }
      }

      let untested = tested.filter((entry) => entry.untested).length;
      if (shown.length) {
        await side!.close();
        const base = await (early ?? openBase());
        io.signal.throwIfAborted();
        await base?.openApp();
        if (base) proofSecrets = { ...proofSecrets, ...base.secrets };
        // Pass 1: run ALL BASE repro scripts before ANY BASE visual captures so interactive browser steps
        // from an earlier finding never mutate BASE app state or steal script time from later findings.
        const provenBaseCaptures: Array<{ candidateId: string; headArtifacts: CapturedProofArtifact[]; baseArtifacts: CapturedProofArtifact[]; spec: VerifyVisualProofSpec }> = [];
        for (const entry of shown) {
          // The same conditions on both sides, or the difference may be the conditions.
          const fair = base && base.installed === side!.installed && !base.problem() === !side!.problem();
          const baseProofDir = proofPlan.captureVisualProof ? path.join(io.workDir, "proof", entry.candidate.id, "script-base") : undefined;
          const runs = fair ? await base.runTwice(entry.script!, baseProofDir) : null;
          const proof = classifyProof("bug", verdictOfPair(runs ?? []));
          if (proof === "proven") {
            const baseArtifacts: CapturedProofArtifact[] = [];
            if (base && proofPlan.captureVisualProof && baseProofDir) {
              baseArtifacts.push(...await collectVerifyProofFiles(baseProofDir, {
                side: "base",
                trustedRoot: io.workDir,
                projectRoot: io.projectRoot,
                folders,
                secrets: base.secrets,
                log: io.log,
              }));
            }
            const ordered = orderPairedProofArtifacts(entry.headArtifacts ?? [], baseArtifacts);
            if (ordered.length) capturedByFindingId.set(entry.candidate.id, ordered);
            const spec = headSpecs.get(entry.candidate.id);
            if (base && proofPlan.captureVisualProof && spec) {
              provenBaseCaptures.push({
                candidateId: entry.candidate.id,
                headArtifacts: entry.headArtifacts ?? [],
                baseArtifacts,
                spec,
              });
            }
            fresh.push(findingOf(entry, "PROVEN", runs));
          } else if (proof === "static") {
            untested += 1;
            const ordered = orderPairedProofArtifacts(entry.headArtifacts ?? [], []);
            if (ordered.length) capturedByFindingId.set(entry.candidate.id, ordered);
            fresh.push(findingOf(entry, "VERIFIED_STATIC", null));
          }
        }
        // Pass 2: capture paired BASE visual proof after every BASE script has finished cleanly.
        for (const item of provenBaseCaptures) {
          if (endOf("base") - Date.now() < 5_000) break;
          const baseCapture = await base!.captureVisual(item.candidateId, { ...item.spec, captureBefore: false, recordVideo: false }, endOf("base"));
          if (baseCapture?.artifacts.length) {
            item.baseArtifacts.push(...baseCapture.artifacts);
            const ordered = orderPairedProofArtifacts(item.headArtifacts, item.baseArtifacts);
            if (ordered.length) capturedByFindingId.set(item.candidateId, ordered);
          }
        }
      }
      for (const entry of tested.filter((item) => item.outcome === "static")) {
        const ordered = orderPairedProofArtifacts(entry.headArtifacts ?? [], []);
        if (ordered.length) capturedByFindingId.set(entry.candidate.id, ordered);
        fresh.push(findingOf(entry, "VERIFIED_STATIC", null));
      }
      const proven = fresh.filter((finding) => finding.tier === "PROVEN").length;
      // Not "done": where only proven bugs are shown, one that no script got to would pass as no bug (`verifyIsIncomplete`).
      board.set("scientist", untested ? "failed" : "done", `${proven} proven, ${fresh.length - proven} read only, ${candidates.length + unscripted.length - fresh.length} ruled out${untested ? `, ${untested} not tested to the end` : ""}`);
    } else {
      board.set("scientist", "skipped", "Nothing to test");
    }

    /* Judge */
    const earlier = priorFindings.filter((finding) => !rechecks.some((entry) => entry.findingId === finding.id));
    let kept: VerifyFinding[] = [];
    let renewed: ReadonlyMap<string, VerifyFinding> = new Map();
    let renewedFrom: ReadonlyMap<string, string> = new Map();
    if (fresh.length || earlier.length) {
      board.set("judge", "running");
      const verdicts: ReturnType<typeof judgeVerdictsIn> = new Map();
      // A proven bug stays without an answer, but the judge was not through with its work then.
      const unanswered = (finding: VerifyFinding) => !verdicts.has(finding.id);
      let finished = false;
      try {
        if (Date.now() >= endOf("judge")) throw new Error("The time was up before the judge could start.");
        const sessionId = await io.agents.open("judge", "Judge");
        for (let [asked, old] = [fresh, earlier], turn = 0; turn < 2 && (asked.length || old.length); turn += 1) {
          const answer = await askInTime(io, sessionId, judgePrompt(assignment, asked, old), endOf("judge"));
          finished = answer.finished;
          for (const [id, verdict] of judgeVerdictsIn(answer.text)) verdicts.set(id, verdict);
          [asked, old] = [fresh.filter(unanswered), earlier.filter(unanswered)];
        }
      } catch (error) {
        io.signal.throwIfAborted();
        io.log("verify.judge_failed", { runId: run.id, error: String(error) });
      }
      ({ kept, renewed, renewedFrom } = judgedFindings(fresh, verdicts, earlier));
      for (const finding of earlier) {
        const verdict = verdicts.get(finding.id);
        rechecks.push({ findingId: finding.id, status: verdict?.keep || renewed.has(finding.id) ? "still_failing" : verdict?.reason === "FIXED" ? "fixed" : "unknown" });
      }
      const left = fresh.filter(unanswered).length + earlier.filter(unanswered).length;
      board.set("judge", finished && !left ? "done" : "failed", !verdicts.size ? "The judge did not answer. Only proven bugs are kept"
        : `${plural(kept.length + renewed.size, "bug")} kept${left ? `, no answer about ${left}` : finished ? "" : ", stopped before its end"}`);
    } else {
      board.set("judge", "skipped", "Nothing to judge");
    }
    const open = priorFindings.filter((finding) => stateOf(finding) !== "fixed");
    // Against the earlier reports as they were: next to a renewed one, the judge has told this one apart.
    const news = kept.filter((finding) => !open.some((bug) => isSameBug(bug, finding)));

    // Upload captured visual proof ONLY for surviving findings under a bounded overall deadline so a
    // slow or stalled proof store cannot hold a finished review far past its time cap.
    const surviving = [...news, ...open.map((finding) => renewed.get(finding.id) ?? finding)];
    if (capturedByFindingId.size > 0 && io.uploadProofMedia) {
      const runBudget = { remaining: VERIFY_MAX_RUN_PROOF_UPLOADS, consecutiveFailures: 0 };
      const uploadDeadline = Math.min(Date.now() + 45_000, Math.max(Date.now() + 15_000, endOf("judge") + 15_000));
      for (let at = 0; at < surviving.length; at += 1) {
        if (io.signal.aborted || runBudget.remaining <= 0 || runBudget.consecutiveFailures >= 2 || uploadDeadline - Date.now() < 1_000) break;
        const finding = surviving[at]!;
        const sourceId = renewedFrom.get(finding.id) ?? finding.id;
        const artifacts = capturedByFindingId.get(sourceId);
        if (!artifacts?.length) continue;
        const uploaded = await uploadVerifyProofMedia({
          artifacts,
          uploader: io.uploadProofMedia,
          runBudget,
          deadlineMs: uploadDeadline,
          folders,
          secrets: proofSecrets,
          signal: io.signal,
          log: io.log,
        });
        if (uploaded.length) surviving[at] = { ...finding, proofMedia: uploaded };
      }
    }
    return { findings: verifyFindingsThatFit(surviving), rechecks, steps: board.steps };
  } finally {
    over.abort();
    for (const side of await Promise.all(beside)) await side?.close().catch(() => undefined);
  }
}
