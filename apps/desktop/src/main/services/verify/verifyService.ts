/**
 * DAEX Verify on this computer: takes the reviews the account's server lined up for it, runs them
 * (`verifyPipeline.ts`) and hands back what came of them. The server decides what is reviewed and posts
 * to GitHub (`account-directory/src/cloud/verify.ts`), so this holds no GitHub App key and no setting.
 *
 * It asks for work when a GitHub event arrives, when the person asks for a review here, and now and
 * then in case an event was missed. Each review gets a lane and chats of its own, marked so that no
 * list of the person's work shows them.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { isAdeFreeModelId } from "../../../shared/adeFreeModels";
import { CloudApiError, type createCloudApiClient } from "../../../shared/cloudApiClient";
import { githubRepoRefFromRemoteUrl } from "../../../shared/githubRemote";
import { getModelById, resolveChatProviderForDescriptor } from "../../../shared/modelRegistry";
import type {
  AgentChatCreateArgs, AgentChatInterruptArgs, AgentChatSession, AgentChatTranscriptEntry, CreateLaneArgs, DeleteLaneArgs, LaneTemplate, ModelConfig,
} from "../../../shared/types";
import { defaultBackgroundModelId } from "../../../shared/backgroundModel";
import { verifyRepoRefOf } from "../../../shared/verify/verifyRoutes";
import {
  VERIFY_SHA, finalizeVerifySteps, parseVerifyRepoConfig,
  type VerifyBootTest, type VerifyBootTestRequest, type VerifyClaim, type VerifyEngineStatus, type VerifyEnvironmentProposal, type VerifyFeedbackRequest,
  type VerifyRepoConfigChange, type VerifyRun, type VerifyRunAssignment, type VerifyRunUpdate, type VerifyStepId,
} from "../../../shared/verify/verifyTypes";
import { resolveAutomationModelRoute } from "../automations/automationModelRoute";
import { sideChatReadOnlySettings } from "../chat/sideChatService";
import { runGit } from "../git/git";
import { runGitWithGithubAuthFallbackOrThrow } from "../git/gitTransportAuth";
import type { Logger } from "../logging/logger";
import { removeTreeOffProcess } from "../shared/removeTreeOffProcess";
import type { AdeDb } from "../state/kvDb";
import { AdeExpectedError } from "../../../shared/expectedError";
import { detectVerifyEnvironment, testVerifyBoot } from "./verifyEnvironment";
import { createStepBoard, publicText, runVerifyReview, type VerifyAgents } from "./verifyPipeline";
import { commitOf, createVerifyCheckout, dropVerifyRefs, fetchVerifyCommits, withoutSecrets, type VerifyCheckout } from "./verifyWorkspace";

const MINUTE = 60_000;
/** How often a computer that runs this repository's reviews asks without an event. */
const WATCH_MS = 2 * MINUTE;
const IDLE_MS = 6 * 60 * MINUTE;
const RETRY_MS = 5 * MINUTE;
/** How often an event makes a computer ask that runs no reviews of this repository. */
const UNWATCHED_MS = 10 * MINUTE;
/** The relay tells this computer and the server at about the same time. */
const EVENT_DELAYS_MS = [1_500, 20_000] as const;
const REPORT_MS = 1_000;
/** The server gives up on a computer that is silent for ten minutes. */
const HEARTBEAT_MS = 45_000;
const BOOT_TEST_MS = 5 * MINUTE;
const KEPT_LANES = 10;
const PR_EVENTS: ReadonlySet<string> = new Set(["pull_request", "issue_comment"]);

export type VerifyChats = {
  createSession(args: AgentChatCreateArgs): Promise<Pick<AgentChatSession, "id">>;
  runSessionTurn(args: { sessionId: string; text: string; displayText?: string; timeoutMs?: number | null }): Promise<{ outputText: string; status?: string; errorMessage?: string | null }>;
  getChatTranscript(args: { sessionId: string; limit?: number; maxChars?: number }): Promise<{ entries: AgentChatTranscriptEntry[] }>;
  interrupt(args: AgentChatInterruptArgs): Promise<unknown>;
};

export type VerifyServiceDeps = {
  projectRoot: string;
  /** The project's cache folder; reviews keep their checkouts in a folder inside. */
  cacheDir: string;
  db: Pick<AdeDb, "all">;
  logger: Pick<Logger, "info" | "warn">;
  readOriginUrl(): string | null;
  machineKey(): string;
  /** The account's server, or null while nobody is signed in. */
  api(): ReturnType<typeof createCloudApiClient> | null;
  laneService: {
    create(args: CreateLaneArgs, options: { origin: "verify"; signal: AbortSignal }): Promise<{ id: string }>;
    delete(args: DeleteLaneArgs, options: { automatic: true }): Promise<unknown>;
  };
  chat: VerifyChats | null;
  /** One of the project's own secrets, never the person's vault. Null when there is none by that name. */
  readProjectSecret(name: string): string | null;
  laneTemplate(): LaneTemplate | null;
  defaultBranch(): string;
  /** Whether this runtime may take reviews by itself: the computer's own one, not an embedded one. */
  takesReviews: boolean;
  subscribeToSignIn?(listener: () => void): () => void;
  onRunEnded?(outcome: "completed" | "cancelled" | "failed"): void;
};

type Live = { runId: string; prNumber: number; startedAt: number; step: VerifyStepId | null; abort: AbortController; usesApp: boolean };

const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** How long closing waits for what a review started to end. */
const DISPOSE_MS = 4_000;
/** Longer than any review can take: a folder older than this was left behind. */
const LEFTOVER_MS = 3 * 60 * 60_000;

/** How the name of a temporary folder for checkouts starts. */
const TEMPORARY = "daex-verify-";

const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The chat settings of the repository's model. A plan is as good as a key here: the person picked it for this. */
function modelOf(config: ModelConfig | null | undefined) {
  const route = resolveAutomationModelRoute(config ?? undefined);
  const descriptor = route?.descriptor ?? getModelById(config?.modelId ?? defaultBackgroundModelId());
  if (!descriptor) throw new AdeExpectedError("Pick a model for Verify.", "user");
  if (isAdeFreeModelId(descriptor.id)) throw new AdeExpectedError("DAEX Free Models answer chats, not reviews. Pick another model for Verify.", "user");
  const { provider, model } = resolveChatProviderForDescriptor(descriptor);
  return { provider, model, modelId: descriptor.id, ...route?.selection, ...(config?.thinkingLevel ? { reasoningEffort: config.thinkingLevel } : {}) };
}

/** What an assistant wrote since the last message to it. The turn's own result may hold only its last part. */
function lastReplyIn(entries: readonly AgentChatTranscriptEntry[]): string {
  const asked = entries.map((entry) => entry.role).lastIndexOf("user");
  return entries.slice(asked + 1).filter((entry) => entry.role === "assistant").map((entry) => entry.text).join("\n");
}

/** Sends a run's changes in order, those made close together as one, and ends the run here once the server says it is over. */
function createReporter(send: (update: VerifyRunUpdate) => Promise<{ run: VerifyRun }>, abort: AbortController, log: (error: unknown) => void) {
  let waiting: VerifyRunUpdate = {};
  let timer: NodeJS.Timeout | null = null;
  let sending: Promise<unknown> = Promise.resolve();
  const push = async (update: VerifyRunUpdate): Promise<VerifyRun> => {
    const { run } = await send(update);
    if (run.status !== "running" && !update.status) abort.abort(new Error(run.error ?? "The review was stopped."));
    return run;
  };
  const flush = (): void => {
    timer = null;
    // Taken only when it is its turn, so a report that failed can't come back after a newer one went through.
    sending = sending.then(async () => {
      const update = waiting;
      waiting = {};
      // A lost progress report is made good by the next one: each says all of what it covers.
      await push(update).catch((error: unknown) => { waiting = { ...update, ...waiting }; log(error); });
    });
  };
  const heartbeat = setInterval(() => { if (!timer) flush(); }, HEARTBEAT_MS);
  return {
    report(update: VerifyRunUpdate): void {
      waiting = { ...waiting, ...update };
      timer ??= setTimeout(flush, REPORT_MS);
    },
    /** Everything still waiting plus `update`, tried until it arrives or a few tries failed. */
    async settle(update: VerifyRunUpdate): Promise<VerifyRun> {
      if (timer) { clearTimeout(timer); timer = null; }
      await sending;
      const last = { ...waiting, ...update };
      waiting = {};
      for (let tries = 0; ; tries += 1) {
        try {
          return await push(last);
        } catch (error) {
          const refused = error instanceof CloudApiError && error.status >= 400 && error.status < 500 && error.status !== 429;
          if (refused || tries >= 3) throw error;
          await wait(2_000 * 2 ** tries);
        }
      }
    },
    stop(): void {
      clearInterval(heartbeat);
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/** Forbidden environment variables (matched case-insensitively for Windows parity) that must NEVER exist inside a zero-token Cloud Verify sandbox. */
const FORBIDDEN_CLOUD_VERIFY_ENV_KEYS: ReadonlySet<string> = new Set([
  "ADE_LAUNCH_ID",
  "ADE_LAUNCH_JOIN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_OAUTH_TOKEN",
  "GITHUB_PAT",
  "ADE_GITHUB_TOKEN",
  "GIT_ASKPASS",
  "ADE_ACCOUNT_TOKEN",
  "ADE_CLERK_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
]);

/**
 * Fail-closed zero-token check when Verify executes inside a disposable DAEX Cloud
 * sandbox (`ADE_VERIFY_RUNNER=1`). Case-insensitive for Windows parity. Guarantees no
 * personal GitHub token, launch join credential, AI provider key, or account vault token
 * leaked into the process environment.
 */
export function assertZeroTokenVerifyProcessEnv(env: NodeJS.ProcessEnv = process.env): void {
  const runnerEntry = Object.entries(env).find(([key]) => key.toUpperCase() === "ADE_VERIFY_RUNNER");
  if (runnerEntry?.[1]?.trim() !== "1") return;
  for (const [key, value] of Object.entries(env)) {
    if (!value?.trim()) continue;
    const upper = key.toUpperCase();
    if (FORBIDDEN_CLOUD_VERIFY_ENV_KEYS.has(upper) || upper.startsWith("ADE_VAULT_")) {
      throw new Error(`Zero-token Verify sandbox violation: forbidden credential env var ${key} is set.`);
    }
  }
}

export function createVerifyService(deps: VerifyServiceDeps) {
  const { projectRoot, logger } = deps;
  const root = path.join(deps.cacheDir, "verify");
  const live = new Map<string, Live>();
  /** Names of this process's own checkouts and refs, which the sweep at the start leaves alone. */
  const mine = new Set<string>();
  /** A new folder for checkouts. Where the cache folder is a link to somewhere else, nothing there is DAEX's to delete, so it is a temporary one. */
  const newWorkDir = async (name: string): Promise<string> => {
    mine.add(name);
    await fs.promises.mkdir(root, { recursive: true });
    // Made at once, so another DAEX that opens this project sees it is in use.
    const dir = path.join(isAtOwnPlace(projectRoot, root) ? root : await fs.promises.mkdtemp(path.join(os.tmpdir(), TEMPORARY)), name);
    await fs.promises.mkdir(dir, { recursive: true });
    return dir;
  };
  const removeWorkDir = async (dir: string): Promise<void> => {
    if (path.dirname(dir) !== root) await removeTreeOffProcess(path.dirname(dir));
    else if (isAtOwnPlace(projectRoot, dir)) await removeTreeOffProcess(dir);
  };
  const timers = new Set<NodeJS.Timeout>();
  let next: NodeJS.Timeout | null = null;
  let checking: Promise<void> | null = null;
  let askAgain = false;
  /** A question put off by `UNWATCHED_MS` is planned. */
  let askLater = false;
  let watching = false;
  let lastCheckedAt: number | null = null;
  let problem: string | null = null;
  let booting: { abort: AbortController } | null = null;
  /** Reviews and start tests that may have a process of their own running. */
  const working = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => {
    const done = work.then(() => undefined, () => undefined).finally(() => working.delete(done));
    working.add(done);
    return work;
  };
  let disposed = false;

  const warn = (event: string, error: unknown, meta: Record<string, unknown> = {}) => logger.warn(event, { ...meta, error: messageOf(error) });
  const dropRefs = async (refs: readonly string[]): Promise<void> => {
    const kept = await dropVerifyRefs(projectRoot, refs);
    if (kept.length) logger.warn("verify.refs_kept", { refs: kept });
  };
  const repoName = (): string | null => {
    const ref = githubRepoRefFromRemoteUrl(deps.readOriginUrl());
    return ref && verifyRepoRefOf(`${ref.owner}/${ref.name}`) ? `${ref.owner}/${ref.name}` : null;
  };
  const api = () => {
    const client = deps.api();
    if (!client) throw new AdeExpectedError("Sign in to DAEX to use Verify.", "user");
    return client;
  };
  const repoOr = (repo: string | undefined): string => {
    const name = repo?.trim() || repoName();
    if (!name || !verifyRepoRefOf(name)) throw new AdeExpectedError(repo ? "Name the repository as owner/name." : "This project has no GitHub repository.", "user");
    return name;
  };

  const later = (ms: number, run: () => void): void => {
    const timer = setTimeout(() => { timers.delete(timer); run(); }, ms);
    timer.unref?.();
    timers.add(timer);
  };
  const schedule = (ms: number): void => {
    if (disposed) return;
    if (next) { clearTimeout(next); timers.delete(next); }
    next = setTimeout(() => { next = null; void check(); }, ms);
    next.unref?.();
  };

  /* ---- Asking for work ---- */

  async function takeAll(): Promise<number> {
    const repo = repoName();
    const client = deps.api();
    if (!repo || !client) {
      watching = false;
      return IDLE_MS;
    }
    for (;;) {
      // Its app has the project's port. The next review is asked for when it ends.
      if ([...live.values()].some((entry) => entry.usesApp)) return WATCH_MS;
      let claim: VerifyClaim;
      lastCheckedAt = Date.now();
      try {
        claim = await client.verifyClaim({ machineKey: deps.machineKey(), repo });
      } catch (error) {
        // A server without Verify, or an account that may not use this computer.
        const final = error instanceof CloudApiError && (error.status === 404 || error.status === 403);
        problem = final && error.status === 404 ? null : messageOf(error);
        if (final) watching = false;
        else warn("verify.claim_failed", error);
        return final ? IDLE_MS : RETRY_MS;
      }
      problem = null;
      watching = claim.watch;
      if (!claim.assignment) return claim.watch ? WATCH_MS : IDLE_MS;
      if (disposed) {
        // It came after DAEX began to close. Said now, or it would hold a place until the server gives the computer up.
        await client.verifyUpdate(claim.assignment.run.id, { status: "failed", error: "DAEX closed during the review." }).catch((error: unknown) => warn("verify.update_failed", error));
        return IDLE_MS;
      }
      void track(runOne(claim.assignment)).finally(() => void check());
    }
  }

  /** One question at a time. One that comes during another is asked after it. */
  function check(): Promise<void> {
    if (!deps.takesReviews || !deps.chat || disposed) return Promise.resolve();
    if (checking) {
      askAgain = true;
      return checking;
    }
    checking = (async () => {
      let wait = RETRY_MS;
      try {
        do {
          askAgain = false;
          wait = await takeAll();
        } while (askAgain && !disposed);
      } catch (error) {
        warn("verify.check_failed", error);
      } finally {
        checking = null;
        schedule(wait);
      }
    })();
    return checking;
  }

  /* ---- One review ---- */

  function agentsOf({ run, config }: VerifyRunAssignment, laneId: string, report: (update: VerifyRunUpdate) => void): VerifyAgents {
    const chat = deps.chat!;
    const model = modelOf(config.modelConfig);
    const chats: NonNullable<VerifyRunUpdate["chats"]> = [];
    return {
      async open(role, label) {
        const session = await chat.createSession({
          laneId, ...model, sessionProfile: "workflow", surface: "verify", verifyRunId: run.id, title: `${label} · #${run.prNumber}`, rememberLaunchDefaults: false,
          // The surface holds the chat to reads (`isReadOnlyChat`); these match it. No MCP server of the person's or the repository's.
          strictMcpConfig: true, permissionMode: model.provider === "claude" ? "default" : "plan", ...sideChatReadOnlySettings(model.provider),
          // Nobody is there to answer an approval, and the sandbox has no network.
          ...(model.provider === "codex" ? { codexApprovalPolicy: "never" } : {}),
        });
        chats.push({ sessionId: session.id, role, label });
        report({ chats: [...chats] });
        return session.id;
      },
      async ask(sessionId, prompt, { timeoutMs, signal }) {
        signal.throwIfAborted();
        const stop = () => void chat.interrupt({ sessionId }).catch(() => undefined);
        signal.addEventListener("abort", stop, { once: true });
        const startedAt = Date.now();
        let finished = true;
        let output = "";
        try {
          const turn = await chat.runSessionTurn({ sessionId, text: prompt, displayText: `Verify pull request #${run.prNumber}`, timeoutMs });
          output = turn.outputText;
          if (turn.status === "failed") throw new Error(turn.errorMessage || "The model did not answer.");
          finished = turn.status !== "interrupted";
        } catch (error) {
          signal.throwIfAborted();
          // At its time limit the turn is stopped and rejects. Anything earlier is a real failure.
          if (Date.now() - startedAt < timeoutMs - 500) throw error;
          finished = false;
        } finally {
          signal.removeEventListener("abort", stop);
        }
        signal.throwIfAborted();
        const text = await chat.getChatTranscript({ sessionId, limit: 100, maxChars: 120_000 }).then((read) => lastReplyIn(read.entries)).catch((error: unknown) => {
          // The turn's own result may still hold all of it.
          warn("verify.transcript_read_failed", error, { runId: run.id, sessionId });
          return "";
        });
        return { text: text.length >= output.length ? text : output, finished };
      },
    };
  }

  /** Posts the review. Asked again after a failure that may pass: what is on GitHub already is found there and written over. */
  async function publish(client: NonNullable<ReturnType<VerifyServiceDeps["api"]>>, runId: string, signal: AbortSignal) {
    for (let tries = 0; ; tries += 1) {
      signal.throwIfAborted();
      try {
        return await client.verifyPublish(runId);
      } catch (error) {
        // An earlier review of the pull request may still be on its way out, which ends within its two minutes.
        const busy = error instanceof CloudApiError && error.status === 429;
        if (tries >= (busy ? 11 : 2) || (!busy && error instanceof CloudApiError && error.status >= 400 && error.status < 500)) throw error;
        warn("verify.publish_retried", error, { runId });
        await wait(Math.min(5_000 * 2 ** tries, 15_000));
      }
    }
  }

  async function runOne(assignment: VerifyRunAssignment): Promise<void> {
    const { run, sandbox } = assignment;
    const client = deps.api();
    if (!client || live.has(run.id)) return;
    const abort = new AbortController();
    const entry: Live = { runId: run.id, prNumber: run.prNumber, startedAt: Date.now(), step: null, abort, usesApp: assignment.config.environmentConfig.mode === "code_and_ui" };
    live.set(run.id, entry);
    let workDir: string | null = null;
    const reporter = createReporter((update) => client.verifyUpdate(run.id, update), abort, (error) => warn("verify.update_failed", error, { runId: run.id }));
    const report = (update: VerifyRunUpdate): void => {
      if (update.steps) entry.step = update.steps.find((step) => step.status === "running")?.id ?? entry.step;
      reporter.report(update);
    };
    const board = createStepBoard(report);
    let refs: string[] = [];
    const readSecretsMap: Record<string, string> = {};
    logger.info("verify.run_started", { runId: run.id, trigger: run.trigger, fork: run.isFork });
    try {
      assertZeroTokenVerifyProcessEnv();
      const dir = workDir = await newWorkDir(path.basename(run.id));
      const commits = await fetchVerifyCommits(projectRoot, run, abort.signal);
      refs = commits.refs;
      // The target branch may have moved since the event. The next review compares with what this one really saw.
      report({ baseSha: commits.target });
      const lane = await deps.laneService.create({
        name: `Verify #${run.prNumber}`, branchName: `daex-verify/${run.id}`, startPoint: sandbox.runsCode ? commits.head : commits.base,
        createdBy: { kind: "verify", label: `#${run.prNumber}`, verifyRunId: run.id },
      }, { origin: "verify", signal: abort.signal });
      report({ laneId: lane.id, modelId: modelOf(assignment.config.modelConfig).modelId });
      const allowedSecrets = new Set(sandbox.secretNames);
      const review = await runVerifyReview(assignment, {
        projectRoot, workDir: dir, commits, report, signal: abort.signal,
        agents: agentsOf(assignment, lane.id, report),
        readSecrets: (names) => {
          // Defense-in-depth: external fork PRs and non-executing sandboxes NEVER receive any secret.
          if (run.isFork || !sandbox.runsCode) return {};
          return Object.fromEntries(names.flatMap((name) => {
            if (!allowedSecrets.has(name)) return [];
            const value = deps.readProjectSecret(name);
            if (value === null) return [];
            readSecretsMap[name] = value;
            return [[name, value]];
          }));
        },
        log: (event, meta) => logger.warn(event, meta),
      }, board);
      board.set("publish", "running");
      // The findings first: a review that could not be posted is still in the app.
      const told = await reporter.settle({ findings: review.findings, rechecks: review.rechecks });
      if (told.status !== "running") return;
      const { run: posted } = await publish(client, run.id, abort.signal);
      board.set("publish", posted.publish?.stale ? "skipped" : "done", posted.publish?.stale ? "The pull request moved on" : null);
      await reporter.settle({ status: "completed" });
      deps.onRunEnded?.("completed");
      logger.info("verify.run_finished", { runId: run.id, findings: review.findings.length, ms: Date.now() - entry.startedAt });
    } catch (error) {
      if (abort.signal.aborted && !disposed) {
        reporter.stop();
        // Freeze any still-running or pending steps locally so no stale 'running' step can linger.
        const finalized = finalizeVerifySteps(board.steps, Date.now(), "cancelled");
        board.steps.splice(0, board.steps.length, ...finalized);
        deps.onRunEnded?.("cancelled");
        logger.info("verify.run_stopped", { runId: run.id, reason: messageOf(abort.signal.reason) });
        return;
      }
      deps.onRunEnded?.("failed");
      warn("verify.run_failed", error, { runId: run.id });
      const rawWhy = withoutSecrets(
        publicText(disposed ? "DAEX closed during the review." : messageOf(error), [...(workDir ? [workDir] : []), projectRoot]),
        readSecretsMap,
      );
      const why = rawWhy.slice(0, 480);
      const finalized = finalizeVerifySteps(board.steps, Date.now(), "failed");
      board.steps.splice(0, board.steps.length, ...finalized);
      const publishing = board.steps.find((step) => step.id === "publish")?.status === "failed";
      await reporter.settle({ status: "failed", error: why, steps: board.steps }).catch((failure: unknown) => warn("verify.update_failed", failure, { runId: run.id }));
      // The check on the pull request says that the review did not finish, rather than staying on "running".
      if (!publishing && !disposed) await client.verifyPublish(run.id).catch((failure: unknown) => warn("verify.publish_failed", failure, { runId: run.id }));
    } finally {
      reporter.stop();
      live.delete(run.id);
      await dropRefs(refs);
      if (workDir) await removeWorkDir(workDir).catch((error: unknown) => warn("verify.cleanup_failed", error, { runId: run.id }));
      await trimLanes().catch((error: unknown) => warn("verify.lane_cleanup_failed", error));
    }
  }

  /** The newest few reviews keep their lane, so their chats can still be opened; older ones go. */
  async function trimLanes(): Promise<void> {
    const rows = deps.db.all<{ id: string; created_by_json: string }>(
      `select id, created_by_json from lanes where created_by_json like '{"kind":"verify"%' order by created_at desc, id limit 200 offset ?`, [KEPT_LANES]);
    for (const row of rows) {
      if (disposed || [...live.keys()].some((runId) => row.created_by_json.includes(runId))) continue;
      await deps.laneService.delete({ laneId: row.id, deleteBranch: true, deleteRemoteBranch: false, force: true }, { automatic: true })
        .catch((error: unknown) => warn("verify.lane_delete_failed", error, { laneId: row.id }));
    }
  }

  /* ---- The environment ---- */

  async function testBoot({ bootRecipe, readyCheckUrl, verifySecretNames }: VerifyBootTestRequest = {}): Promise<VerifyBootTest> {
    if (booting) throw new AdeExpectedError("A test is already running for this project.", "user");
    const repo = repoOr(undefined);
    const test = { abort: new AbortController() };
    booting = test;
    const name = `boot-${randomUUID()}`;
    const ref = `refs/daex/verify/${name}`;
    let made: string | null = null;
    let checkout: VerifyCheckout | null = null;
    try {
      const dir = made = await newWorkDir(name);
      const client = deps.api();
      const saved = client ? (await client.verifyHome().catch((error: unknown) => { warn("verify.settings_read_failed", error); return null; }))?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase()) ?? null : null;
      const parsed = parseVerifyRepoConfig({ environmentConfig: { bootRecipe, readyCheckUrl, verifySecretNames } }, saved?.config);
      if (!parsed.ok) throw new AdeExpectedError(parsed.message, "user");
      const given = parsed.value.environmentConfig;
      // Nothing saved yet: what the project's files say is what would be proposed, so that is tested.
      const proposed = given.bootRecipe ? null : detectVerifyEnvironment(projectRoot, deps.laneTemplate());
      const environment = proposed?.bootRecipe ? { ...given, bootRecipe: proposed.bootRecipe, readyCheckUrl: given.readyCheckUrl ?? proposed.readyCheckUrl } : given;
      if (!environment.bootRecipe) throw new AdeExpectedError("Say how the app starts first.", "user");
      const branch = deps.defaultBranch().replace(/^origin\//, "");
      await runGitWithGithubAuthFallbackOrThrow(["fetch", "--no-tags", "--no-write-fetch-head", "origin", `+refs/heads/${branch}:${ref}`], { cwd: projectRoot, timeoutMs: 120_000, signal: test.abort.signal });
      const sha = await commitOf(projectRoot, ref);
      if (!sha || !VERIFY_SHA.test(sha)) throw new AdeExpectedError(`The branch ${branch} was not found on GitHub.`, "user");
      checkout = await createVerifyCheckout(projectRoot, dir, sha);
      const secrets = Object.fromEntries(environment.verifySecretNames.flatMap((name) => { const value = deps.readProjectSecret(name); return value === null ? [] : [[name, value]]; }));
      const missing = environment.verifySecretNames.filter((name) => !(name in secrets));
      const result = missing.length
        ? { ok: false, tiers: [], detail: `This computer has no project secret named ${missing.join(", ")}.` }
        : await testVerifyBoot({ cwd: checkout.dir, env: checkout.env, environment, secrets, timeoutMs: BOOT_TEST_MS, signal: test.abort.signal });
      const shown: VerifyBootTest = {
        ok: result.ok, detail: result.detail && publicText(result.detail, [dir, projectRoot]),
        tiers: result.tiers.map((tier) => ({ ...tier, detail: tier.detail && publicText(tier.detail, [dir, projectRoot]) })),
      };
      if (saved && client && !test.abort.signal.aborted) {
        const why = shown.detail ?? shown.tiers.find((tier) => tier.status === "failed")?.detail ?? null;
        await client.verifySnapshotHealth(repo, { health: shown.ok ? "fresh" : "boot_failed", sha, detail: shown.ok ? null : why?.slice(0, 480) ?? null })
          .catch((error: unknown) => warn("verify.health_report_failed", error));
      }
      return shown;
    } finally {
      booting = null;
      if (checkout && !(await checkout.stopServices())) logger.warn("verify.services_kept", {});
      await dropRefs([ref]);
      if (made) await removeWorkDir(made).catch((error: unknown) => warn("verify.cleanup_failed", error));
    }
  }

  async function detectEnvironment(): Promise<VerifyEnvironmentProposal> {
    return detectVerifyEnvironment(projectRoot, deps.laneTemplate());
  }

  /* ---- Start and stop ---- */

  const wake = async (): Promise<{ ok: true }> => {
    void check();
    return { ok: true };
  };
  const unsubscribe = deps.takesReviews ? deps.subscribeToSignIn?.(() => void check()) : undefined;
  if (deps.takesReviews && deps.chat) {
    // What a review left when DAEX was closed in the middle of it. One may have started meanwhile, so its own names are left out.
    // A second DAEX with this project open may be at work too: what is younger than any review can be is left for later.
    const sweep = async (): Promise<void> => {
      // The refs first: a review makes its folder before its refs, so each ref seen here has its folder below.
      const stale = await runGit(["for-each-ref", "--format=%(refname)", "refs/daex/verify"], { cwd: projectRoot, timeoutMs: 15_000 });
      const inUse = new Set(mine);
      let young = false;
      const namesIn = (dir: string) => fs.promises.readdir(dir).catch(() => [] as string[]);
      const isYoung = async (dir: string): Promise<boolean> => {
        const made = await fs.promises.lstat(dir).catch(() => null);
        return made !== null && Date.now() - Math.max(made.birthtimeMs, made.mtimeMs) < LEFTOVER_MS;
      };
      for (const name of await namesIn(root)) {
        if (mine.has(name)) continue;
        if (await isYoung(path.join(root, name))) {
          inUse.add(name);
          young = true;
        } else await removeWorkDir(path.join(root, name));
      }
      // Where the cache folder is a link, the folders are temporary ones (`newWorkDir`).
      for (const holder of (await namesIn(os.tmpdir())).filter((name) => name.startsWith(TEMPORARY))) {
        if (!(await isYoung(path.join(os.tmpdir(), holder)))) continue;
        for (const name of await namesIn(path.join(os.tmpdir(), holder))) {
          inUse.add(name);
          young = true;
        }
      }
      await dropRefs(stale.stdout.split("\n").map((line) => line.trim()).filter((ref) => ref && !inUse.has(ref.split("/")[3] ?? "")));
      if (young && !disposed) later(LEFTOVER_MS, () => void sweep().catch((error: unknown) => warn("verify.cleanup_failed", error)));
    };
    later(20_000, () => void sweep().catch((error: unknown) => warn("verify.startup_cleanup_failed", error)).finally(() => void check()));
  }

  return {
    /** A GitHub webhook reached this computer. */
    noteGithubEvent(eventName: string): void {
      if (!PR_EVENTS.has(eventName) || disposed || !deps.takesReviews) return;
      // Verify may have been turned on from another computer meanwhile, which costs a question now and then.
      const since = Date.now() - (lastCheckedAt ?? 0);
      if (!watching && since < UNWATCHED_MS) {
        // Asked too lately: asked once more when the time is up, however many events come until then.
        if (!askLater) later(UNWATCHED_MS - since, () => { askLater = false; void check(); });
        askLater = true;
        return;
      }
      for (const ms of EVENT_DELAYS_MS) later(ms, () => void check());
    },
    getStatus(): VerifyEngineStatus {
      return {
        repo: repoName(), machineKey: deps.machineKey() || null, signedIn: deps.api() !== null, watching, lastCheckedAt, problem,
        running: [...live.values()].map(({ runId, prNumber, step, startedAt }) => ({ runId, prNumber, step, startedAt })),
      };
    },
    wake,
    detectEnvironment,
    testBoot: (request?: VerifyBootTestRequest) => track(testBoot(request)),
    home: () => api().verifyHome(),
    async saveRepo({ repo, config }: { repo?: string; config: VerifyRepoConfigChange }) {
      const saved = await api().verifySaveRepo(repoOr(repo), config);
      void check();
      return saved;
    },
    async run({ repo, prNumber }: { repo?: string; prNumber: number }) {
      const started = await api().verifyStart(repoOr(repo), { prNumber });
      // Cloud targets (and offline own_machine runs that fell back to DAEX Cloud) dispatch server-side.
      if (started.run.target.kind === "own_machine") void check();
      return started;
    },
    getRun: ({ runId }: { runId: string }) => api().verifyRun(runId),
    async cancelRun({ runId }: { runId: string }) {
      const answer = await api().verifyCancel(runId);
      live.get(runId)?.abort.abort(new Error("Stopped by you."));
      return answer;
    },
    sendFeedback: ({ runId, findingId, ...answer }: { runId: string; findingId: string } & VerifyFeedbackRequest) => api().verifyFeedback(runId, findingId, answer),
    deleteMemoryRule: ({ repo, ruleId }: { repo?: string; ruleId: string }) => api().verifyDeleteRule(repoOr(repo), ruleId),
    async dispose(): Promise<void> {
      disposed = true;
      unsubscribe?.();
      if (next) clearTimeout(next);
      for (const timer of timers) clearTimeout(timer);
      booting?.abort.abort(new Error("DAEX closed."));
      for (const entry of live.values()) entry.abort.abort(new Error("DAEX closed."));
      // An app under test is a process of its own on macOS and Linux and would outlive DAEX.
      if (working.size || checking) await Promise.race([Promise.all([...working, checking]), wait(DISPOSE_MS)]);
    },
  };
}

export type VerifyService = ReturnType<typeof createVerifyService>;
