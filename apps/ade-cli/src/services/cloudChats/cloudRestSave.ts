/**
 * The save an ADE Cloud computer makes before it rests (sleeps, stops or is
 * deleted), so every client can read the lane with no computer awake:
 *
 * 1. The saved chat copies get their last parts (`uploadPendingCloudChats`).
 * 2. Copies of shells and agent CLIs (`PUT /cloud/sessions/:m/:s`): a shell's
 *    last `CLOUD_SESSION_MAX_LINES` lines as text, a CLI's stored terminal
 *    screen (xterm), the `CLOUD_SESSION_MAX_PER_COMPUTER` newest. A copy
 *    whose terminal wrote nothing since the last save is not sent again.
 * 3. A Git summary per lane (`PUT /cloud/git/:m/:lane`) with the lane's pull
 *    requests, sent only when it changed.
 * 3b. The `@` menu per project (`PUT /cloud/mentions/:m`,
 *    `cloudMentionSnapshot.ts`): the rows the menu lists, the models it
 *    offers and each lane's file names, so a chat's menu reads the same while
 *    the computer sleeps. Sent
 *    only when it changed.
 * 0. A backup of each lane's work that is not on GitHub yet
 *    (`cloudLaneBackup.ts`), then a report of every lane's state, which a
 *    cleanup reads to delete the computer with no wake. Before the copies:
 *    code is what a person needs back most.
 * 4. A fork capsule per chat and agent CLI whose provider has its own
 *    history (Claude, Codex, OpenCode chats; Claude Code and Codex CLIs), at
 *    every save: a computer the idle cleanup deletes with no wake has only
 *    what its last save sent. The capsule holds only that history
 *    (`prepareCloudRestCapsule`): no Git check and no bundle, since the lane
 *    backup carries the code. A chat that did not change since its last
 *    capsule is not sent again. A new computer, or the person's own machine,
 *    restores the chat from it with the same chat id. Every other provider
 *    needs none: the restore replays the saved transcript.
 *
 * 4c. The proof each saved chat cites or posted to a PR (`cloudProofSave.ts`): a picture as
 *    WebP, a video as one still, once per file, at most
 *    `PROOF_TRIES_PER_SAVE` a save (`buildChatProofTasks`). A client shows it with no wake.
 *
 * Only projects whose runtime is open count: a project nobody opened since
 * boot has no new terminal output and no new chat turns.
 *
 * Runs at the idle step (`cloudKeepAwake` `saveForRest`), in `prepare-stop`,
 * and as `ade cloud save-for-rest [--capsules] --json` (capsules are always
 * on; the flag only names the cleanup in the log).
 * Text is redacted (`redactSecrets`) before it leaves the computer, and no
 * log line names a chat's text, a lane name or a path.
 */

import { reportBrainServiceProblem } from "../../sentry/brainServiceProblem";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync, gzip as gzipCallback } from "node:zlib";
import type {
  CloudGitChangedFile,
  CloudGitSummaryInput,
  CloudLanePr,
  CloudSaveForRestReport,
  CloudSessionRowInput,
} from "../../../../account-directory/src/cloud/contract";
import {
  CLOUD_CAPSULE_MAX_BYTES,
  CLOUD_CAPSULE_MAX_PART_BYTES,
  CLOUD_GIT_MAX_CHANGED,
  CLOUD_LANE_MAX_PRS,
  CLOUD_LANE_PR_MAX_CHATS,
  CLOUD_SESSION_MAX_BYTES,
  CLOUD_SESSION_MAX_LINES,
  CLOUD_SESSION_MAX_PER_COMPUTER,
  cloudLaneColorOf,
} from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { cliSessionRoute } from "../../../../desktop/src/shared/cliSessionRoute";
import { nativeSubagentCopyId } from "../../../../desktop/src/shared/cloudSavedChats";
import {
  ROUTINE_EVENT_FILTERS_PER_TOPIC,
  ROUTINE_EVENT_NUMBERS_MAX,
  normalizeRoutineEventFilter,
  routineEventFilterFromTrigger,
  type RoutineEventFilter,
} from "../../../../desktop/src/shared/routineEventFilter";
import { buildCloudMentionSnapshot, savedMentionModels, type CloudMentionSnapshotModels } from "../../../../desktop/src/shared/cloudMentionSnapshot";
import { normalizeGitRemoteIdentity } from "../../../../desktop/src/shared/crossMachineHandoff";
import type { FilesQuickOpenItem } from "../../../../desktop/src/shared/types/files";
import { isChatToolType } from "../../../../desktop/src/shared/sessionSpawnNesting";
import { isTrackedAgentCliToolType, type TerminalSessionSummary } from "../../../../desktop/src/shared/types/sessions";
import { readGitOriginUrl } from "../../../../desktop/src/main/services/projects/recentProjectSummary";
import type { LanePullRequest } from "../../../../desktop/src/main/services/prs/prService";
import { LINEAR_AGENT_SESSIONS_KV_KEY } from "../../../../desktop/src/main/services/cto/linearAgentService";
import { protectCloudScreen, replayCloudTerminal } from "../../../../desktop/src/main/services/pty/cloudTerminalSnapshot";
import { redactSecrets } from "../../../../desktop/src/main/services/shared/utils";
import { redactedWorkGroup } from "../../../../desktop/src/shared/workGroups";
import { cloudLaneOfMainCheckout } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import type { AdeRuntime } from "../../bootstrap";
import { canonicalGithubRepoHere } from "../projects/accountProjectAliases";
import { restPrWakeWatches } from "../power/cloudRestWake";
import { readRuntimePrWatchSnapshots } from "../runtime/runtimeWorkSummary";
import {
  CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED,
  CROSS_MACHINE_FORK_SIDEFILES_MAX_UNCOMPRESSED,
  gunzipFromBase64Async,
  gzipToBase64,
} from "../../../../desktop/src/main/services/chat/crossMachineForkTransport";
import type { AgentChatCrossMachineForkTransport, AgentChatCrossMachineHandoffCapsule } from "../../../../desktop/src/shared/types/chat";
import { redactProviderHistoryFile, type CloudChatUploadPendingResult } from "./cloudChatUploader";
import { parseSavedTranscript, transcriptEndOf, type CapsuleTranscriptEnd } from "./cloudChatRestore";
import { runLaneBackups, type BackupLane } from "./cloudLaneBackup";
import { buildChatProofTasks, findProofFfmpeg, type ProofFfmpeg } from "./cloudProofSave";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

/** Uploads at once, across copies, summaries and capsule parts. */
const UPLOAD_PARALLEL = 4;
/** File names read per lane for the `@` menu's copy; the copy keeps what fits its size. */
const MENTION_FILES_READ = 30_000;
/** The wait for the models of that copy: a computer whose model list nobody opened yet builds it now. */
const MENTION_MODELS_READ_MS = 15_000;
/** A shell's tail is read at most this large before it is cut to its last lines. */
const SHELL_TAIL_READ_BYTES = 4 * 1024 * 1024;
/** Chat providers whose own history travels in a capsule (CONTRACTS §8). */
const CAPSULE_CHAT_PROVIDERS: ReadonlySet<string> = new Set(["claude", "codex", "opencode"]);
/** CLI tool types whose conversation travels in a capsule. */
const CAPSULE_CLI_TOOLS: ReadonlySet<string> = new Set(["claude", "codex"]);

/** The screen and native conversation are independently uploaded. Pair them
 * across retries without putting terminal output or provider ids in the row. */
function cliHistoryRevision(row: TerminalSessionSummary, endOffset: number | undefined): string | undefined {
  if (!row.toolType || !CAPSULE_CLI_TOOLS.has(row.toolType)) return undefined;
  return createHash("sha256").update(JSON.stringify([
    row.id, row.toolType, row.startedAt, row.lastActivityAt, row.status, endOffset, row.resumeMetadata?.targetId, cliSessionRoute(row),
  ])).digest("hex").slice(0, 32);
}

const GIT_TIMEOUT_MS = 15_000;
/** A capsule's preparation starts only with this much of the save's time left; it never runs past the save's end. */
const CAPSULE_PREPARE_MIN_MS = 2_000;
const STATE_FILE = "rest-save.json";
/**
 * Repack once when the saved format changes, even without new turns.
 * All providers redact history. Codex paginated forks also need their
 * parent turns before the original computer can go away.
 */
const capsuleMarkVersion = (provider: string) => provider === "codex" ? "codex-independent-2" : "redacted-1";
const cliCapsuleMark = (provider: string, revision: string) => `${capsuleMarkVersion(provider)}|cli|${revision}`;

export type CloudRestSaveOptions = {
  /**
   * Time for the whole save, counted from the call: a save that waits behind
   * an earlier one has that much less. Work not started by then waits for the
   * next save.
   */
  budgetMs: number;
  reason: string;
  /** The idle step: false once someone used the computer, so the save stops early. */
  stillIdle?: () => boolean;
  /** Only the lane backups: a push waits for them, and the rest could use up its time. */
  backupsOnly?: boolean;
};

export type CloudRestSaveDeps = {
  adeHome: string;
  instanceId: string;
  logger: Logger;
  api: () => Promise<CloudApiClient | null>;
  machineKey: () => string | null;
  /** A null entry means a registered Cloud project did not open. Save the
   * others but never replace machine-wide subscriptions with a partial list. */
  openRuntimes: () => Promise<Array<{ projectId: string; runtime: AdeRuntime } | null>>;
  /** Every project's pending chat parts (`uploadPendingCloudChats`). */
  flushChats: (timeoutMs: number) => Promise<CloudChatUploadPendingResult>;
  /** The signed-in account's user id: an account topic names it. */
  accountUserId: () => string | null;
  /** The relay hook the person's texts to a scout here wait on, or null: one wakes this computer. */
  textsHookId?: () => string | null;
  /**
   * One native subagent's saved copy, as a chat row under its parent
   * (`uploadSubagentCloudCopy`). Left out, no subagent is saved.
   */
  uploadSubagentCopy?: (parentSessionId: string, copy: { chatId: string; text: string; title: string | null; lastActivityAt: string | null }) => Promise<boolean>;
  /** The chats with a saved copy on the account server, by the copy's generation (`savedCloudChats`). Left out, no proof is saved. */
  savedChats?: () => ReadonlyMap<string, number>;
  /** When a client last changed a CLI's or shell's saved copy itself (`savedSessionEditedAt`): that copy is saved again. */
  sessionEditedAt?: (sessionId: string) => number | undefined;
  /** The ffmpeg that makes proof pictures (`findProofFfmpeg`); tests pass their own. */
  proofFfmpeg?: () => Promise<ProofFfmpeg | null>;
  /** Every lane on the computer for its backup (`cloudLaneBackup.ts`). Left out, no backup is made. */
  backupLanes?: () => Promise<{ complete: boolean; lanes: BackupLane[] }>;
  /** Archives or brings back the lane as the person did while the computer slept (`applyLaneArchiveAsks`). Never throws. */
  applyLaneArchive?: () => Promise<unknown>;
  /**
   * After each save's PR wake step: whether the server watches this
   * computer's PRs while it rests. False (no GitHub App sign-in, an older
   * server, a failed send, or a watch list that could not be read) means the
   * server may not watch all of them. The computer never wakes on a timer just
   * to poll.
   */
  onPrWakesSynced?: (serverWatched: boolean) => void;
  /**
   * Hands undelivered waking remote outbox entries to the account's message
   * queue before the computer rests so they arrive without this computer
   * staying awake. Left out, nothing is handed off.
   */
  handoffRemoteWakes?: (api: CloudApiClient, options: { deadline: number; stillIdle: () => boolean }) => Promise<{ queued: number; remaining: number }>;
};

export type CloudRestSave = {
  /** Live location and provider-confirmed submit IDs only. No terminal content. */
  saveCli: (runtime: AdeRuntime, projectId: string, sessionId: string, edge: "start" | "end", submitId?: string) => Promise<void>;
  /** One save. Saves run one after another, never two at once. */
  save: (options: CloudRestSaveOptions) => Promise<CloudSaveForRestReport>;
  /**
   * Only the proof these chats cite (step 4c), right after an answer cited
   * it, so a client reads the picture from the account and never wakes this
   * computer for it. In the same line as the saves, sharing their marks, so
   * the rest save sends nothing twice. Resolves with how many went up.
   */
  saveProof: (options: { chatIds: readonly string[]; budgetMs: number }) => Promise<number>;
  /**
   * Only what wakes this computer at rest (steps 5 and 6), for scouts and
   * projects that just came here with a move: their events must find it before
   * the old computer goes. `textsHookId`: the texts of a scout that isn't home
   * yet. Throws when the account server can't be asked at all.
   */
  registerWakes: (options?: { textsHookId?: string | null }) => Promise<{ events: WakesOutcome; prs: WakesOutcome }>;
};

/** `unconfirmed`: the server didn't take, or this computer couldn't read, all of it. `failed`: the server didn't answer. */
export type WakesOutcome = "confirmed" | "unconfirmed" | "failed";

type RestSaveState = {
  v: 1;
  machineKey: string | null;
  /** Session id → what was saved (the terminal's write offset, and the screen file's time for a CLI). */
  sessions: Record<string, string>;
  /** Lane id → hash of the summary saved. */
  git: Record<string, string>;
  /** Project key → hash of the `@` menu saved (its time left out). */
  mentions?: Record<string, string>;
  /** Project key → the last model list its agents gave. It stands in for one that is late, also after a restart. */
  mentionModels?: Record<string, CloudMentionSnapshotModels>;
  /** Chat or CLI id → the activity mark its capsule was made at. */
  capsules: Record<string, string>;
  /** The event-wake topics the server holds for this computer, sorted; null before the first write. */
  eventWakes?: string[] | null;
  /** Versioned digest of the last fully acknowledged event wake registration. */
  eventWakesDigest?: string | null;
  /** How many PR watches the server holds for this computer, as last sent; null before the first send or after a failed one. */
  prWakes?: number | null;
  /**
   * The computer (instance id) that sent the server a whole list of each kind.
   * The server's list is worth more than a part of a new one only for that
   * computer: another one, on a disk that moved or was copied, has none yet.
   */
  wholeListOf: { events?: string; prs?: string };
  /** Subagent copy id → the mark of what was saved (message count and last message id). */
  subagents?: Record<string, string>;
  /** Parent chat id → the activity mark its subagents were last read at. */
  subagentScans?: Record<string, string>;
  /** Chat id → artifact id → the mark of the proof file saved, or found to have nothing to save. */
  proofs?: Record<string, Record<string, string>>;
  /** Chat id → the transcript mark its citations were last read at, with every one settled. */
  proofScans?: Record<string, string>;
};

const emptyState = (machineKey: string | null): RestSaveState => ({
  v: 1,
  machineKey,
  sessions: {},
  git: {},
  capsules: {},
  eventWakes: null,
  eventWakesDigest: null,
  prWakes: null,
  wholeListOf: {},
});

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const gzip = promisify<Buffer, Buffer>(gzipCallback);

/** One history file, redacted (`redactProviderHistoryFile`) and packed again with its new size. */
async function redactHistoryFile<T extends { contentBase64Gzip: string; uncompressedBytes: number }>(file: T, maxBytes: number): Promise<T> {
  const text = (await gunzipFromBase64Async(file.contentBase64Gzip, maxBytes)).toString("utf8");
  return { ...file, ...await gzipToBase64(await redactProviderHistoryFile(text, (value) => redactSecrets(value))) };
}

/** A fork transport with every file redacted; null when the main file no longer fits its cap. */
async function redactForkTransport(transport: AgentChatCrossMachineForkTransport): Promise<AgentChatCrossMachineForkTransport | null> {
  const mainFile = await redactHistoryFile(transport.mainFile, CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED);
  if (mainFile.uncompressedBytes > CROSS_MACHINE_FORK_MAIN_MAX_UNCOMPRESSED) return null;
  const sideFiles: NonNullable<AgentChatCrossMachineForkTransport["sideFiles"]> = [];
  for (const file of transport.sideFiles ?? []) sideFiles.push(await redactHistoryFile(file, CROSS_MACHINE_FORK_SIDEFILES_MAX_UNCOMPRESSED));
  const sideBytes = sideFiles.reduce((total, file) => total + file.uncompressedBytes, 0);
  const { sideFiles: _left, ...rest } = transport;
  // Side files past their cap are left out, the same as when the source packs them (the resume works without them).
  return { ...rest, mainFile, ...(sideFiles.length && sideBytes <= CROSS_MACHINE_FORK_SIDEFILES_MAX_UNCOMPRESSED ? { sideFiles } : {}) };
}

/**
 * The capsule a rest save sends to the account server, with the provider's
 * own history (a chat's `forkTransport`, a CLI's `cli.conversation`) redacted
 * the same way as the saved transcript of that chat. The rest of the capsule
 * is redacted when it is made (`portableText`). A move between the person's
 * own computers is not redacted: it goes from computer to computer and the
 * account server never keeps it. Null when a redacted file no longer fits.
 */
async function redactCapsuleHistory<T extends Omit<AgentChatCrossMachineHandoffCapsule, "transcriptEnvelopes">>(capsule: T): Promise<T | null> {
  let next = capsule;
  if (capsule.forkTransport) {
    const forkTransport = await redactForkTransport(capsule.forkTransport);
    if (!forkTransport) return null;
    next = { ...next, forkTransport };
  }
  if (capsule.cli?.conversation) {
    const conversation = await redactForkTransport(capsule.cli.conversation);
    if (!conversation) return null;
    next = { ...next, cli: { ...capsule.cli, conversation } };
  }
  return next;
}

/**
 * Splits a capsule into its parts: each at most `partBytes`, in order, and
 * none empty. Null when the capsule is over `maxBytes` (it is not saved; the
 * restore replays the saved transcript).
 */
export function splitCapsule(bytes: Uint8Array, partBytes: number = CLOUD_CAPSULE_MAX_PART_BYTES, maxBytes: number = CLOUD_CAPSULE_MAX_BYTES): Uint8Array[] | null {
  if (bytes.byteLength === 0 || bytes.byteLength > maxBytes || partBytes <= 0) return null;
  const parts: Uint8Array[] = [];
  for (let start = 0; start < bytes.byteLength; start += partBytes) {
    parts.push(bytes.subarray(start, Math.min(bytes.byteLength, start + partBytes)));
  }
  return parts;
}

/**
 * Where the chat stood when its capsule was made (`transcriptEnd`), from the
 * capsule's own copy of ADE's transcript: its newest turn event. The restore
 * replays the saved transcript instead of a capsule older than it. A copy
 * that is missing or can't be read reads as "no turn yet": the restore then
 * replays whenever the saved transcript has a turn.
 */
export function capsuleTranscriptEnd(transcript: { contentBase64Gzip: string } | undefined): CapsuleTranscriptEnd {
  if (!transcript) return { at: null, sequence: null };
  try {
    return transcriptEndOf(parseSavedTranscript([gunzipSync(Buffer.from(transcript.contentBase64Gzip, "base64")).toString("utf8")]));
  } catch {
    return { at: null, sequence: null };
  }
}

/** `work`'s answer, or null when it does not settle within `ms` (it goes on unawaited; its failure is dropped). */
async function withinMs<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, ms));
    timer.unref?.();
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
    void work.catch(() => undefined);
  }
}

/** The last `maxLines` lines of `text`, then cut from the front to `maxBytes`. */
export function lastLines(text: string, maxLines: number, maxBytes: number): { text: string; lineCount: number } {
  let lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines);
  let out = lines.join("\n");
  while (Buffer.byteLength(out, "utf8") > maxBytes && lines.length > 1) {
    // Drop about the share of lines that is over, at least one.
    const over = Buffer.byteLength(out, "utf8") - maxBytes;
    const drop = Math.max(1, Math.floor((lines.length * over) / Buffer.byteLength(out, "utf8")));
    lines = lines.slice(drop);
    out = lines.join("\n");
  }
  if (Buffer.byteLength(out, "utf8") > maxBytes) {
    out = Buffer.from(out, "utf8").subarray(-maxBytes).toString("utf8");
  }
  return { text: out, lineCount: lines.length };
}

function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      // A status read takes no index lock, so it never blocks an agent's own git.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? "") }));
  });
}

/** One porcelain v2 status letter: the index's change, else the worktree's. */
function statusLetter(xy: string): string {
  const x = xy[0] ?? ".";
  const y = xy[1] ?? ".";
  return x !== "." ? x : y !== "." ? y : "M";
}

/**
 * A lane's pull requests as its summary keeps them: open ones first, then the
 * newest. Each field is what GitHub or the person last changed, never a time of
 * this read, and the order is fixed: an unchanged list is never sent again.
 */
function cloudLanePrsOf(prs: readonly LanePullRequest[]): CloudLanePr[] {
  const isOpen = (pr: LanePullRequest) => pr.state === "open" || pr.state === "draft";
  const chats = (ids: readonly string[] | undefined) => (ids?.length ? ids.slice(-CLOUD_LANE_PR_MAX_CHATS) : null);
  return [...prs]
    .sort((a, b) => Number(isOpen(b)) - Number(isOpen(a)) || b.githubPrNumber - a.githubPrNumber || a.id.localeCompare(b.id))
    .slice(0, CLOUD_LANE_MAX_PRS)
    .map((pr) => {
      const linked = chats(pr.chatSessionIds);
      const crossLane = chats(pr.crossLaneChatSessionIds);
      const dismissed = chats(pr.dismissedChatSessionIds);
      return {
        number: pr.githubPrNumber,
        title: redactSecrets(pr.title).slice(0, 300) || null,
        state: pr.state,
        repoOwner: pr.repoOwner,
        repoName: pr.repoName,
        headBranch: pr.headBranch || null,
        baseBranch: pr.baseBranch || null,
        headRepoFullName: pr.headRepoFullName,
        updatedAt: Date.parse(pr.updatedAt) || null,
        ...(linked ? { chatSessionIds: linked } : {}),
        ...(crossLane ? { crossLaneChatSessionIds: crossLane } : {}),
        ...(dismissed ? { dismissedChatSessionIds: dismissed } : {}),
      };
    });
}

/** A lane's Git summary from `git status --porcelain=v2 --branch -z` and `git diff --numstat -z HEAD`. */
export async function readLaneGitSummary(worktreePath: string, now: number): Promise<CloudGitSummaryInput | null> {
  const status = await runGit(worktreePath, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal"]);
  if (!status.ok) return null;
  let branch: string | null = null;
  let upstream: string | null = null;
  let headSha: string | null = null;
  let ahead = 0;
  let behind = 0;
  const entries: Array<{ path: string; status: string }> = [];
  const fields = status.stdout.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (!field) continue;
    if (field.startsWith("# branch.oid ")) {
      const oid = field.slice("# branch.oid ".length).trim();
      headSha = /^[0-9a-f]{40,64}$/.test(oid) ? oid : null;
    } else if (field.startsWith("# branch.head ")) {
      const head = field.slice("# branch.head ".length).trim();
      branch = head && head !== "(detached)" ? head : null;
    } else if (field.startsWith("# branch.upstream ")) {
      upstream = field.slice("# branch.upstream ".length).trim() || null;
    } else if (field.startsWith("# branch.ab ")) {
      const match = /^\+(\d+) -(\d+)$/.exec(field.slice("# branch.ab ".length).trim());
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
    } else if (field.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const parts = field.split(" ");
      entries.push({ status: statusLetter(parts[1] ?? ""), path: parts.slice(8).join(" ") });
    } else if (field.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path, then the original path as the next field.
      const parts = field.split(" ");
      entries.push({ status: statusLetter(parts[1] ?? ""), path: parts.slice(9).join(" ") });
      index += 1;
    } else if (field.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      entries.push({ status: "U", path: field.split(" ").slice(10).join(" ") });
    } else if (field.startsWith("? ")) {
      entries.push({ status: "?", path: field.slice(2) });
    }
  }
  const counts = new Map<string, { added: number; removed: number }>();
  if (headSha && entries.length) {
    const numstat = await runGit(worktreePath, ["diff", "--numstat", "-z", "HEAD"]);
    if (numstat.ok) {
      const parts = numstat.stdout.split("\0");
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]!;
        const match = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(part);
        if (!match) continue;
        let file = match[3]!;
        // A rename: the old and the new path are the next two fields.
        if (!file) {
          file = parts[index + 2] ?? "";
          index += 2;
        }
        counts.set(file, { added: match[1] === "-" ? 0 : Number(match[1]), removed: match[2] === "-" ? 0 : Number(match[2]) });
      }
    }
  }
  const changed: CloudGitChangedFile[] = entries.slice(0, CLOUD_GIT_MAX_CHANGED).map((entry) => ({
    path: entry.path.slice(0, 1_000),
    status: entry.status,
    added: counts.get(entry.path)?.added ?? 0,
    removed: counts.get(entry.path)?.removed ?? 0,
  }));
  return {
    branch,
    upstream,
    ahead,
    behind,
    headSha,
    dirty: entries.length > 0,
    changed,
    truncated: entries.length > CLOUD_GIT_MAX_CHANGED,
    checkedAt: now,
  };
}

/** Chats whose own runtime keeps native subagent transcripts that `getSubagentTranscript` reads. */
const SUBAGENT_COPY_PROVIDERS = new Set(["claude", "muse", "opencode"]);
/** The newest subagents saved per chat. */
const SUBAGENTS_PER_CHAT = 20;
/** One subagent copy is one part: at most this much text (under `CLOUD_CHAT_MAX_PART_BYTES`). */
const SUBAGENT_COPY_MAX_BYTES = 4 * 1024 * 1024;
/** How much of the parent's transcript is read for its subagent starts. */
const SUBAGENT_SCAN_BYTES = 4 * 1024 * 1024;

/**
 * The native subagents a chat started (`subagent_started` with no
 * `provider`: an ADE child chat has one, and is saved as its own chat), the
 * newest `SUBAGENTS_PER_CHAT`, oldest first.
 */
export function readNativeSubagents(transcriptPath: string): Array<{ agentId: string; taskId: string | null; description: string | null }> {
  let text = "";
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const length = Math.min(size, SUBAGENT_SCAN_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const byAgent = new Map<string, { agentId: string; taskId: string | null; description: string | null }>();
  for (const line of text.split("\n")) {
    if (!line.includes('"subagent_started"')) continue;
    try {
      const event = (JSON.parse(line) as { event?: Record<string, unknown> }).event;
      if (!event || event.type !== "subagent_started" || event.provider) continue;
      const agentId = typeof event.agentId === "string" && event.agentId.trim() ? event.agentId.trim() : null;
      if (!agentId) continue;
      // The newest start of an agent goes last.
      byAgent.delete(agentId);
      byAgent.set(agentId, {
        agentId,
        taskId: typeof event.taskId === "string" ? event.taskId : null,
        description: typeof event.description === "string" ? event.description.slice(0, 300) : null,
      });
    } catch {
      // A line cut by the read window, or not JSON.
    }
  }
  return [...byAgent.values()].slice(-SUBAGENTS_PER_CHAT);
}

/** A subagent message's words: its own text, else the text blocks of its content. */
function subagentMessageText(message: { text?: string | null; message: unknown }): string {
  if (typeof message.text === "string" && message.text.trim()) return message.text;
  const content = (message.message as { content?: unknown } | null)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * The subagent's messages as saved chat events (JSON lines): its prompts as
 * `user_message`, its answers as `text`, the newest that fit in one part.
 */
export function subagentCopyText(
  chatId: string,
  messages: ReadonlyArray<{ type: string; uuid: string; text?: string | null; message: unknown; timestamp?: string | null }>,
): { text: string; lastAt: string | null } {
  const lines: string[] = [];
  let bytes = 0;
  let lastAt: string | null = null;
  const now = new Date().toISOString();
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.type !== "user" && message.type !== "assistant") continue;
    const words = subagentMessageText(message);
    if (!words.trim()) continue;
    const timestamp = message.timestamp || now;
    lastAt ??= message.timestamp ?? null;
    const line = JSON.stringify({
      sessionId: chatId,
      timestamp,
      sequence: index + 1,
      event: message.type === "user" ? { type: "user_message", text: words } : { type: "text", text: words, messageId: message.uuid },
    });
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + size > SUBAGENT_COPY_MAX_BYTES) break;
    bytes += size;
    lines.push(line);
  }
  return { text: lines.reverse().join("\n"), lastAt };
}

/** At most this many topics (`CLOUD_EVENT_WAKE_MAX_TOPICS`). */
const MAX_EVENT_WAKE_TOPICS = 20;
const TOPIC_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
/** Exact GitHub `owner/name` in lower case (matches `account-directory/src/cloud/eventWakes.ts`). */
const EXACT_GITHUB_REPO = /^[a-z0-9](?:[a-z0-9_-]{0,38})\/[a-z0-9._-]{1,100}$/;

function exactGithubRepo(value: string | undefined): string | null {
  const repo = value?.trim().toLowerCase() ?? "";
  if (!EXACT_GITHUB_REPO.test(repo)) return null;
  const name = repo.slice(repo.indexOf("/") + 1);
  return name === "." || name === ".." ? null : repo;
}

type EventWaitFilterProvider = {
  eventWaitFilters?: () => readonly RoutineEventFilter[];
};

type ParsedWaitFilter = {
  base: RoutineEventFilter;
  numbers: number[] | null;
};

/**
 * Parses one chat event-wait filter without allowing unfiltered fallback:
 * - explicit empty `numbers: []` means 0 pending items -> skip (never broaden);
 * - invalid number entries -> skip;
 * - large `numbers` lists are kept sorted/unique here and chunked to `ROUTINE_EVENT_NUMBERS_MAX` per emitted filter.
 */
function parseWaitFilter(raw: unknown): ParsedWaitFilter | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  let numbers: number[] | null = null;
  if (source.numbers !== undefined) {
    if (!Array.isArray(source.numbers) || source.numbers.length === 0) return null;
    const seen = new Set<number>();
    for (const entry of source.numbers) {
      if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry <= 0) return null;
      seen.add(entry);
    }
    numbers = [...seen].sort((a, b) => a - b);
  }
  const withoutNumbers = source.numbers !== undefined ? { ...source, numbers: undefined } : source;
  const base = normalizeRoutineEventFilter(withoutNumbers);
  if (!base?.waitUntil || !Number.isFinite(Date.parse(base.waitUntil))) return null;
  return { base, numbers };
}

type RuleTrigger = Parameters<typeof routineEventFilterFromTrigger>[0];

/**
 * Rules the server can't check in full, as their event types (and webhooks)
 * alone: every event they could act on still wakes, and the topic has a filter
 * list, which a chat wait beside them needs to keep its own. Null when even
 * that can't be said within `ROUTINE_EVENT_FILTERS_PER_TOPIC`.
 */
function typeOnlyFilters(triggers: readonly RuleTrigger[]): RoutineEventFilter[] | null {
  const filters = new Map<string, RoutineEventFilter>();
  for (const { type, webhook } of triggers) {
    const filter = normalizeRoutineEventFilter({ type, ...(webhook ? { webhook: { hookId: webhook.hookId } } : {}) });
    if (!filter) return null;
    filters.set(JSON.stringify(filter), filter);
  }
  return filters.size > 0 && filters.size <= ROUTINE_EVENT_FILTERS_PER_TOPIC ? [...filters.values()] : null;
}

/**
 * The event topics and per-topic filters this computer acts on while resting
 * (CONTRACTS 3.3; topic names in `CloudEventWakesRequest`):
 * - `linear-org:<id>` when an enabled local (`runsHere !== false`) `linear.*`
 *   automation rule or a one-shot chat event wait runs here, with its
 *   `RoutineEventFilter[]` so unmatched workspace noise never wakes this
 *   computer (linked lanes alone never subscribe).
 * - `linear-account:<user>` only when an enabled local `linear.agent_*` rule
 *   or existing Linear agent session runs here (relay sends no facts on this
 *   topic because it is already routed to the delegating user; chat waits
 *   never subscribe here).
 * - `hooks-account:<user>` when an enabled local `webhook` rule or one-shot
 *   chat event wait uses a relay-registered `hook_id`, with its per-hook
 *   `RoutineEventFilter[]` so other hooks or non-matching payloads never wake
 *   this computer.
 * - `github-repo:<owner>/<name>` when a one-shot chat event wait targets that
 *   exact repository, always with `RoutineEventFilter[]` (never unfiltered).
 */
export function eventWakeSubscriptions(
  runtimes: readonly AdeRuntime[],
  userId: string | null,
  logger?: { warn(event: string, meta?: Record<string, unknown>): void } | null,
  /** The hook a texted scout's texts wait on, when that scout lives here (`botTexting.ts`). */
  textsHookId?: string | null,
): { topics: string[]; filters: Record<string, RoutineEventFilter[]>; rulesReadFailed?: boolean; waitsUncovered?: boolean } {
  const topics = new Set<string>();
  const topicFilters = new Map<string, RoutineEventFilter[] | "unfiltered">();
  const topicTriggers = new Map<string, RuleTrigger[]>();
  const waitFiltersByTopic = new Map<string, ParsedWaitFilter[]>();
  const ownUser = userId && TOPIC_ID.test(userId) ? userId : null;
  let rulesReadFailed = false;
  let waitsUncovered = false;

  const recordFilters = (topic: string, triggers: readonly RuleTrigger[]) => {
    topicTriggers.set(topic, [...(topicTriggers.get(topic) ?? []), ...triggers]);
    const existing = topicFilters.get(topic);
    if (existing === "unfiltered") return;
    const list: RoutineEventFilter[] = existing ?? [];
    const seen = new Set(list.map((entry) => JSON.stringify(entry)));
    for (const trigger of triggers) {
      const filter = routineEventFilterFromTrigger(trigger);
      if (!filter) {
        topicFilters.set(topic, "unfiltered");
        return;
      }
      const key = JSON.stringify(filter);
      if (!seen.has(key)) {
        seen.add(key);
        list.push(filter);
      }
      if (list.length > ROUTINE_EVENT_FILTERS_PER_TOPIC) {
        topicFilters.set(topic, "unfiltered");
        return;
      }
    }
    topicFilters.set(topic, list);
  };

  for (const runtime of runtimes) {
    let enabledLocalRules: Array<{ enabled?: boolean; runsHere?: boolean; triggers?: readonly RuleTrigger[] }> = [];
    try {
      const rawRules = runtime.automationService?.listRules?.() ?? runtime.automationService?.list?.() ?? [];
      enabledLocalRules = rawRules.filter((rule) => rule.enabled !== false && rule.runsHere !== false);
    } catch (error) {
      rulesReadFailed = true;
      logger?.warn("cloud.rest_save_rules_read_failed", {
        projectId: runtime.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      enabledLocalRules = [];
    }

    let linearOrgId: string | null = null;
    try {
      const linear = runtime.linearIngressService;
      const organizationId = linear?.getStatus().organizationId ?? null;
      if (linear && organizationId && TOPIC_ID.test(organizationId)) {
        linearOrgId = organizationId;
        const linearTriggers = enabledLocalRules.flatMap((rule) =>
          (rule.triggers ?? []).filter((trigger) => typeof trigger?.type === "string" && trigger.type.startsWith("linear.")),
        );
        if (linearTriggers.length > 0) {
          const orgTopic = `linear-org:${organizationId}`;
          topics.add(orgTopic);
          recordFilters(orgTopic, linearTriggers);
        }
        const hasAgentRule = linearTriggers.some((trigger) => trigger.type.startsWith("linear.agent_"));
        const savedAgentSessions = typeof runtime.db?.getJson === "function"
          ? runtime.db.getJson<Array<{ chatSessionId?: string | null }>>(LINEAR_AGENT_SESSIONS_KV_KEY)
          : null;
        const hasExistingAgentSession = Array.isArray(savedAgentSessions)
          && savedAgentSessions.some((entry) => typeof entry?.chatSessionId === "string" && entry.chatSessionId.trim().length > 0);
        if (ownUser && runtime.linearAgentRuntime && (hasAgentRule || hasExistingAgentSession)) {
          // `linear-account:` carries no facts from the relay (it is already routed
          // to this user's delegated agent sessions), so it stays unfiltered both for
          // enabled `linear.agent_*` rules and for existing sessions accepting replies.
          topics.add(`linear-account:${ownUser}`);
          topicFilters.set(`linear-account:${ownUser}`, "unfiltered");
        }
      }
    } catch (error) {
      // Not "no Linear here": a new list without it would drop the wakes the server holds.
      rulesReadFailed = true;
      logger?.warn("cloud.rest_save_linear_read_failed", { projectId: runtime.projectId, error: errorText(error) });
    }

    const registeredHooks = new Set<string>();
    let hooksReadFailed = false;
    if (ownUser) {
      try {
        const rows = runtime.db.all<{ hook_id: string }>(
          "select hook_id from automation_webhook_hooks where project_id = ? and relay_registered_at is not null",
          [runtime.projectId],
        );
        for (const row of rows) {
          const id = typeof row.hook_id === "string" ? row.hook_id.trim().toLowerCase() : "";
          if (id) registeredHooks.add(id);
        }
        if (registeredHooks.size > 0) {
          const webhookTriggers = enabledLocalRules.flatMap((rule) =>
            (rule.triggers ?? []).filter((trigger) =>
              trigger?.type === "webhook"
              && typeof trigger.webhook?.hookId === "string"
              && registeredHooks.has(trigger.webhook.hookId.trim().toLowerCase()),
            ),
          );
          if (webhookTriggers.length > 0) {
            const hookTopic = `hooks-account:${ownUser}`;
            topics.add(hookTopic);
            recordFilters(hookTopic, webhookTriggers);
          }
        }
      } catch {
        // It matters only to a rule or a wait on a webhook: the server then keeps its last list.
        hooksReadFailed = true;
        if (enabledLocalRules.some((rule) => rule.triggers?.some((trigger) => trigger?.type === "webhook" && trigger.webhook?.hookId))) {
          rulesReadFailed = true;
          logger?.warn("cloud.rest_save_hooks_read_failed", { projectId: runtime.projectId });
        }
      }
    }

    // One-shot chat event waits: always filtered per topic, never introducing an unfiltered fallback.
    let rawWaitFilters: readonly RoutineEventFilter[] = [];
    try {
      const waitProvider = runtime.agentChatService as (typeof runtime.agentChatService & EventWaitFilterProvider) | null | undefined;
      const candidate = waitProvider?.eventWaitFilters?.();
      rawWaitFilters = Array.isArray(candidate) ? candidate : [];
    } catch (error) {
      rulesReadFailed = true;
      logger?.warn("cloud.rest_save_event_waits_read_failed", {
        projectId: runtime.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      rawWaitFilters = [];
    }

    for (const rawWait of rawWaitFilters) {
      const parsed = parseWaitFilter(rawWait);
      if (!parsed) {
        waitsUncovered = true;
        logger?.warn("cloud.rest_save_event_wait_skipped", { projectId: runtime.projectId, reason: "invalid_filter" });
        continue;
      }
      const { base, numbers } = parsed;
      let targetTopic: string | null = null;
      if (base.type.startsWith("github.") || base.type === "github-webhook") {
        const repo = exactGithubRepo(base.repo);
        if (!repo) {
          waitsUncovered = true;
          logger?.warn("cloud.rest_save_event_wait_skipped", { projectId: runtime.projectId, reason: "invalid_github_repo", type: base.type });
          continue;
        }
        const [owner, name] = repo.split("/");
        const current = canonicalGithubRepoHere({ owner, name });
        base.repo = `${current.owner}/${current.name}`.toLowerCase();
        targetTopic = `github-repo:${base.repo}`;
      } else if (base.type.startsWith("linear.") && !base.type.startsWith("linear.agent_")) {
        if (!linearOrgId) { waitsUncovered = true; continue; }
        targetTopic = `linear-org:${linearOrgId}`;
      } else if (base.type === "webhook") {
        if (!ownUser || !base.webhook?.hookId || !registeredHooks.has(base.webhook.hookId)) {
          waitsUncovered = true;
          if (hooksReadFailed) rulesReadFailed = true;
          continue;
        }
        targetTopic = `hooks-account:${ownUser}`;
      } else {
        waitsUncovered = true;
        continue;
      }
      const bucket = waitFiltersByTopic.get(targetTopic) ?? [];
      bucket.push({ base, numbers });
      waitFiltersByTopic.set(targetTopic, bucket);
    }
  }

  if (ownUser && textsHookId) {
    const hookTopic = `hooks-account:${ownUser}`;
    topics.add(hookTopic);
    recordFilters(hookTopic, [{ type: "webhook", webhook: { hookId: textsHookId } }]);
  }

  const savedTopics = new Set(topics);
  // Merge wait filters per topic: coalesce `numbers` across identical bases, chunk to
  // `ROUTINE_EVENT_NUMBERS_MAX`. Waits have their own bounded filter list on
  // the wire, so adding a saved rule never evicts an admitted wait.
  for (const [topic, entries] of waitFiltersByTopic) {
    const existing = topicFilters.get(topic);
    const list = existing === "unfiltered" ? typeOnlyFilters(topicTriggers.get(topic) ?? []) : [...(existing ?? [])];
    if (!list) {
      // The topic still wakes for every event, but without a wait's retries or its exception to the cooldown.
      waitsUncovered = true;
      continue;
    }

    const byBase = new Map<string, { base: RoutineEventFilter; anyNumber: boolean; numbers: Set<number> }>();
    for (const entry of entries) {
      const baseKey = JSON.stringify(entry.base);
      let group = byBase.get(baseKey);
      if (!group) {
        group = { base: entry.base, anyNumber: false, numbers: new Set<number>() };
        byBase.set(baseKey, group);
      }
      if (entry.numbers === null) {
        group.anyNumber = true;
      } else if (!group.anyNumber) {
        for (const num of entry.numbers) group.numbers.add(num);
      }
    }

    const emitted: RoutineEventFilter[] = [];
    for (const baseKey of [...byBase.keys()].sort()) {
      const group = byBase.get(baseKey)!;
      if (group.anyNumber) {
        emitted.push(group.base);
      } else {
        const sortedNumbers = [...group.numbers].sort((a, b) => a - b);
        for (let offset = 0; offset < sortedNumbers.length; offset += ROUTINE_EVENT_NUMBERS_MAX) {
          emitted.push({ ...group.base, numbers: sortedNumbers.slice(offset, offset + ROUTINE_EVENT_NUMBERS_MAX) });
        }
      }
    }

    list.push(...emitted.slice(0, ROUTINE_EVENT_FILTERS_PER_TOPIC));
    if (emitted.length > ROUTINE_EVENT_FILTERS_PER_TOPIC) {
      waitsUncovered = true;
      logger?.warn("cloud.rest_save_event_wait_filters_capped", {
        topicKind: topic.slice(0, topic.indexOf(":")),
        limit: ROUTINE_EVENT_FILTERS_PER_TOPIC,
      });
    }
    if (list.length > 0) {
      topics.add(topic);
      topicFilters.set(topic, list);
    }
  }

  const sortedTopics = [...[...savedTopics].sort(), ...[...topics].filter(topic => !savedTopics.has(topic)).sort()]
    .slice(0, MAX_EVENT_WAKE_TOPICS).sort();
  const filters: Record<string, RoutineEventFilter[]> = {};
  for (const topic of sortedTopics) {
    const entry = topicFilters.get(topic);
    if (Array.isArray(entry) && entry.length > 0) {
      filters[topic] = entry;
    }
  }
  if ([...waitFiltersByTopic.keys()].some(topic => !sortedTopics.includes(topic))) waitsUncovered = true;
  return {
    topics: sortedTopics, filters,
    ...(rulesReadFailed ? { rulesReadFailed: true } : {}),
    ...(waitsUncovered ? { waitsUncovered: true } : {}),
  };
}

/** Sorted topic names only, kept for callers and tests that inspect the topic list. */
export function eventWakeTopics(runtimes: readonly AdeRuntime[], userId: string | null): string[] {
  return eventWakeSubscriptions(runtimes, userId).topics;
}

/** Runs `tasks` at most `limit` at a time; a task started after `deadline` is skipped. */
async function runLimited(tasks: Array<() => Promise<void>>, limit: number, deadline: number): Promise<number> {
  let next = 0;
  let skipped = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++]!;
      if (Date.now() >= deadline) {
        skipped += 1;
        continue;
      }
      await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return skipped;
}

export function createCloudRestSave(deps: CloudRestSaveDeps): CloudRestSave {
  const { logger, instanceId } = deps;
  const statePath = path.join(deps.adeHome, "cloud", STATE_FILE);
  let queue: Promise<unknown> = Promise.resolve();
  const setCoverageProblem = (runtimes: readonly AdeRuntime[], message: string | null) => {
    for (const runtime of runtimes) {
      try {
        runtime.automationService?.eventWaits?.setCloudCoverageProblem?.(message);
      } catch {
        logger.warn("cloud.rest_save_wait_status_failed", { projectId: runtime.projectId });
      }
    }
  };

  const readState = (machineKey: string): RestSaveState => {
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<RestSaveState>;
      // A copy of the disk under a new machine key saves everything again.
      if (parsed?.v === 1 && parsed.machineKey === machineKey) {
        return {
          v: 1,
          machineKey,
          sessions: parsed.sessions ?? {},
          git: parsed.git ?? {},
          capsules: parsed.capsules ?? {},
          eventWakes: Array.isArray(parsed.eventWakes) ? parsed.eventWakes : null,
          eventWakesDigest: typeof parsed.eventWakesDigest === "string" ? parsed.eventWakesDigest : null,
          prWakes: typeof parsed.prWakes === "number" ? parsed.prWakes : null,
          wholeListOf: parsed.wholeListOf ?? listsBeforeNoted(parsed),
          subagents: parsed.subagents ?? {},
          subagentScans: parsed.subagentScans ?? {},
          proofs: parsed.proofs ?? {},
          proofScans: parsed.proofScans ?? {},
          mentions: parsed.mentions ?? {},
          mentionModels: parsed.mentionModels ?? {},
        };
      }
    } catch {
      // Missing or unreadable: save everything.
    }
    return emptyState(machineKey);
  };
  /** From before `wholeListOf`, when only whole lists were sent: this computer's own, if the digest names it. */
  const listsBeforeNoted = (parsed: Partial<RestSaveState>): RestSaveState["wholeListOf"] => {
    try {
      const sentBy = (JSON.parse(parsed.eventWakesDigest ?? "") as { instanceId?: unknown }).instanceId;
      return instanceId && sentBy === instanceId ? { events: instanceId, prs: instanceId } : {};
    } catch {
      return {};
    }
  };
  /** False when it could not be written: the disk still holds the last state. */
  const writeState = (state: RestSaveState): boolean => {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const temp = `${statePath}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temp, statePath);
      return true;
    } catch (error) {
      logger.warn("cloud.rest_save_state_write_failed", { error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  };

  type WakeStep = {
    api: CloudApiClient;
    state: RestSaveState;
    runtimes: readonly AdeRuntime[];
    /** A project here didn't open: the server keeps the whole list it has of this computer (`wholeListOf`), else it gets what is known. */
    partial: boolean;
  };
  /** The events that wake this computer at rest, as the server should hold them. */
  const syncEventWakes = async (step: WakeStep & { textsHookId?: string | null }): Promise<WakesOutcome> => {
    const { api, state, runtimes, partial } = step;
    const { topics, filters, rulesReadFailed, waitsUncovered } = eventWakeSubscriptions(runtimes, deps.accountUserId(), deps.logger, step.textsHookId === undefined ? deps.textsHookId?.() : step.textsHookId);
    if (waitsUncovered) logger.warn("cloud.rest_save_wait_capacity_changed", { topicCount: topics.length });
    // A previous brain cached requests without checking the response. The computer's id is part of
    // it: a move or a copy forks the disk with its machine key, and the new computer has no list yet.
    const digest = JSON.stringify({ version: 2, instanceId, topics, filters });
    let failed = false;
    let confirmed = state.eventWakesDigest === digest;
    // On disk before the server changes: a brain stopped before this save ends must not trust the old list.
    // When that can't be written, the server keeps the list the disk names.
    const forgetInstalled = (): boolean => {
      if (state.eventWakes == null && state.eventWakesDigest == null) return true;
      state.eventWakes = null;
      state.eventWakesDigest = null;
      return writeState(state);
    };
    // What is known is a part: the server's last good subscriptions stay instead of being wiped, where this computer has any.
    const part = partial || rulesReadFailed === true;
    if (!confirmed && !(part && state.wholeListOf.events === instanceId) && forgetInstalled()) {
      // One attempt per natural rest save. Failure never starts a timer,
      // keeps the computer awake, or falls back to an unfiltered topic.
      const needsWaitSupport = Object.values(filters).some(list => list.some(filter => filter.waitUntil));
      const needsWorkflowRunWaitSupport = Object.values(filters).some(list =>
        list.some(filter => filter.waitUntil && filter.type === "github.workflow_run_completed"));
      try {
        const response = await api.putEventWakes(instanceId, topics, filters);
        const installed = Array.isArray(response?.topics) ? response.topics : null;
        confirmed = installed !== null && installed.length === topics.length && topics.every(topic => installed.includes(topic))
          && (!needsWaitSupport || response?.waitFilterVersion === 1)
          && (!needsWorkflowRunWaitSupport || response?.workflowRunWaits === true);
        if (confirmed) {
          state.eventWakes = topics;
          state.eventWakesDigest = digest;
        } else {
          logger.warn("cloud.rest_save_event_wakes_unconfirmed", { requested: topics.length, accepted: installed?.length ?? 0 });
        }
      } catch (error) {
        failed = true;
        // During a rolling deploy, an older directory rejects `github.workflow_run_completed`
        // with 400. Register all other topics/waits cleanly and leave coverage unconfirmed.
        const status = typeof error === "object" && error !== null && "status" in error
          ? (error as { status?: unknown }).status
          : undefined;
        if (needsWorkflowRunWaitSupport && status === 400) {
          const fallbackFilters: Record<string, RoutineEventFilter[]> = {};
          const fallbackTopics: string[] = [];
          for (const topic of topics) {
            const kept = (filters[topic] ?? []).filter(filter =>
              !(filter.waitUntil && filter.type === "github.workflow_run_completed"));
            if (kept.length > 0 || !filters[topic]) {
              fallbackTopics.push(topic);
              if (kept.length > 0) fallbackFilters[topic] = kept;
            }
          }
          try {
            await api.putEventWakes(instanceId, fallbackTopics, fallbackFilters);
          } catch {
            // Keep the original failure state below; coverage stays unconfirmed.
          }
        }
        logger.warn("cloud.rest_save_event_wakes_failed");
      }
    }
    if (confirmed && !part) state.wholeListOf = { ...state.wholeListOf, events: instanceId };
    setCoverageProblem(runtimes, partial || waitsUncovered || rulesReadFailed || !confirmed
      ? "Cloud could not confirm all event wakes. Some waits may miss events while this computer sleeps. Check connections and active waits."
      : null);
    return failed ? "failed" : confirmed && !partial && !rulesReadFailed && !waitsUncovered ? "confirmed" : "unconfirmed";
  };
  /**
   * The PRs the server watches while this computer rests, to wake it on news.
   * The whole list at every rest, so the server's baseline (head, last change,
   * CI pending) is what this computer saw last; an empty list goes once, to
   * clear the server's.
   */
  const syncPrWakes = async (step: WakeStep & { timeLeft: () => number }): Promise<WakesOutcome> => {
    const { api, state, runtimes, partial, timeLeft } = step;
    const reads = runtimes.map((runtime) => readRuntimePrWatchSnapshots(runtime, logger));
    const { watches, capped } = restPrWakeWatches(reads.flatMap((read) => read.watches));
    let serverWatched = false;
    const part = partial || reads.some((read) => read.failed);
    let outcome: WakesOutcome = part ? "unconfirmed" : "confirmed";
    if (part && state.wholeListOf.prs === instanceId) {
      // A part of the list is unknown: sending the rest would drop the server's rows
      // for the PRs that could not be read. The server keeps its last list
      // until the next rest sends a whole one.
      logger.warn("cloud.rest_save_pr_wakes_skipped", { watches: watches.length, reason: "read_failed" });
    } else if ((watches.length > 0 || state.prWakes !== 0) && timeLeft() <= 0) {
      // Out of time: the server keeps its last list.
      outcome = "unconfirmed";
      logger.warn("cloud.rest_save_pr_wakes_skipped", { watches: watches.length, reason: "out_of_time" });
    } else if (watches.length > 0 || state.prWakes !== 0) {
      try {
        // An older server (null) has no PR wakes.
        const answer = await api.setPrWakes(instanceId, watches, { timeoutMs: timeLeft() });
        state.prWakes = watches.length;
        if (!part) state.wholeListOf = { ...state.wholeListOf, prs: instanceId };
        // Past the server's limit, or not read here, some PRs went unsent, and nothing watches them during the rest.
        serverWatched = watches.length > 0 && !capped && !part && answer?.serverWatched === true;
      } catch (error) {
        state.prWakes = null;
        outcome = "failed";
        logger.warn("cloud.rest_save_pr_wakes_failed", { watches: watches.length, error: errorText(error) });
      }
    }
    try {
      deps.onPrWakesSynced?.(serverWatched);
    } catch (error) {
      logger.warn("cloud.rest_save_pr_wakes_listener_failed", { error: errorText(error) });
    }
    return outcome;
  };

  type RuntimeLanes = Awaited<ReturnType<AdeRuntime["laneService"]["list"]>>;
  // Live and rest saves use the same redaction, size limits, lineage, deletion
  // checks and upload marks. A live save only reads the requested session.
  const sessionWriter = (api: CloudApiClient, machineKey: string, state: RestSaveState) => {
    // A null mark means an apparently untouched CLI with no screen.
    const result = { complete: true, uploads: 0, cliCapsuleMarks: new Map<string, string | null>() };
    const projectKeyOf = new Map<AdeRuntime, string | null>();
    const projectKey = (runtime: AdeRuntime): string | null => {
      if (!projectKeyOf.has(runtime)) {
        let key: string | null = null;
        try {
          key = normalizeGitRemoteIdentity(readGitOriginUrl(runtime.projectRoot)) || null;
        } catch {
          key = null;
        }
        projectKeyOf.set(runtime, key);
      }
      return projectKeyOf.get(runtime) ?? null;
    };

    // Each project's lanes, archived ones too, read once per save: the Git step walks the open ones, and a copy's row carries its lane's color.
    // Null: the list could not be read.
    const lanesOf = new Map<AdeRuntime, Promise<RuntimeLanes | null>>();
    const runtimeLanes = (runtime: AdeRuntime): Promise<RuntimeLanes | null> => {
      let lanes = lanesOf.get(runtime);
      if (!lanes) {
        lanes = Promise.resolve().then(() => runtime.laneService.list({ includeArchived: true, includeStatus: false })).catch((error: unknown) => {
          logger.warn("cloud.rest_save_lanes_read_failed", { error: errorText(error) });
          return null;
        });
        lanesOf.set(runtime, lanes);
      }
      return lanes;
    };
    // Undefined: unknown (the lane list could not be read), never "no color".
    const laneColorOf = async (runtime: AdeRuntime, laneId: string | null | undefined): Promise<string | null | undefined> => {
      if (!laneId) return null;
      const shown = cloudLaneOfMainCheckout(runtime.laneService, laneId);
      if (shown) return cloudLaneColorOf(shown.color);
      const lanes = await runtimeLanes(runtime);
      return lanes ? cloudLaneColorOf(lanes.find((lane) => lane.id === laneId)?.color) : undefined;
    };

    const saveSession = async (runtime: AdeRuntime, projectId: string, row: TerminalSessionSummary, deadline: number) => {
      if (row.authOnly || runtime.ptyService?.isAuthOnlyTerminal?.(row.id)) return;
      try {
        const isCli = isTrackedAgentCliToolType(row.toolType);
        const window = runtime.ptyService.getTranscriptWindow(row.id);
        // The transcript stream and disk snapshot can both lag behind a
        // final paint. Fence the mirror before deciding the copy is unchanged.
        let live: string | null = null;
        if (isCli && runtime.ptyService.readCloudTerminalSnapshot) {
          const snapshot = await withinMs(runtime.ptyService.readCloudTerminalSnapshot(row.id, CLOUD_SESSION_MAX_BYTES)
            .then((screen) => ({ screen })), deadline - Date.now());
          if (!snapshot) {
            result.complete = false;
            return;
          }
          live = snapshot.screen;
        }
        let snapshotMark = isCli ? "grid2" : "";
        let snapshotFile: string | null = null;
        if (live != null) {
          snapshotMark += "|" + createHash("sha256").update(live).digest("hex").slice(0, 16);
        } else if (isCli) {
          const file = runtime.ptyService.terminalSnapshotPath(row.id);
          try {
            snapshotMark += "|" + fs.statSync(file).mtimeMs;
            snapshotFile = file;
          } catch {
            // No checkpoint. Replay the bounded raw transcript below.
          }
        }
        // An unknown color keeps the one the copy was last saved with (the end of its mark): a lane list
        // that could not be read never clears a saved color. With no mark either (a lost state file), the copy
        // waits for a rest that can read the lanes, since the server replaces the summary it holds.
        const knownColor = await laneColorOf(runtime, row.laneId);
        const previousMark = state.sessions[row.id];
        if (knownColor === undefined && previousMark === undefined) {
          result.complete = false;
          return;
        }
        const laneColor = knownColor !== undefined ? knownColor : /\|(#[0-9a-f]{6})$/.exec(previousMark ?? "")?.[1] ?? null;
        // A session in the main checkout is saved under the lane this computer holds.
        const shownLane = cloudLaneOfMainCheckout(runtime.laneService, row.laneId);
        // Its pin, snooze, settle, name, and nesting lineage can change with no new text; a row with none keeps the mark it had.
        const rowSpawnKind = row.spawnKind === "subagent" || row.spawnKind === "peer" ? row.spawnKind : null;
        const rowChatSessionId = row.chatSessionId?.trim() || null;
        const rowParentChatId = row.orchestrationParentSessionId?.trim() || null;
        const cliRoute = isCli ? cliSessionRoute(row) : undefined;
        const revision = isCli ? cliHistoryRevision(row, window?.endOffset) : undefined;
        if (revision) result.cliCapsuleMarks.set(row.id, cliCapsuleMark(row.toolType!, revision));
        const workGroup = redactedWorkGroup(row.workGroup, redactSecrets);
        const statusNote = row.statusNote ? redactSecrets(row.statusNote) : null;
        const set = JSON.stringify({
          cliRoute,
          revision,
          pinned: row.pinned || undefined,
          snoozedUntil: row.snoozedUntil || undefined,
          settledAt: row.settledAt || undefined,
          title: row.manuallyNamed ? row.title : undefined,
          laneId: shownLane?.id,
          laneName: shownLane?.name,
          spawnKind: rowSpawnKind || undefined,
          chatSessionId: rowChatSessionId || undefined,
          parentChatId: rowParentChatId || undefined,
          workGroup: workGroup || undefined,
          statusNote: statusNote || undefined,
          editedAt: deps.sessionEditedAt?.(row.id),
        });
        const marks = set === "{}" ? "" : `|${createHash("sha256").update(set).digest("hex").slice(0, 16)}`;
        // The lane's color is in the mark: a lane recolored (or a copy saved before rows carried it) is sent again.
        const markEnd = `${row.status}${marks}${laneColor ? `|${laneColor}` : ""}`;
        const mark = `${window?.endOffset ?? "none"}|${snapshotMark}|${markEnd}`;
        if (state.sessions[row.id] === mark) return;
        let storedMark = mark;
        const format = isCli ? "xterm" : "text";
        let text = live ?? "";
        let lineCount: number;
        if (isCli) {
          let cols: number | undefined;
          let rows: number | undefined;
          if (snapshotFile) {
            try {
              const saved = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
              cols = saved.cols;
              rows = saved.rows;
              const raw = saved.serialized || saved.screenSerialized;
              if (typeof raw === "string") {
                text = protectCloudScreen(raw);
                if (Buffer.byteLength(text) > CLOUD_SESSION_MAX_BYTES) {
                  text = await replayCloudTerminal(raw, CLOUD_SESSION_MAX_BYTES, cols, rows);
                }
              }
            } catch {
              // Retry a torn checkpoint even if its mtime stays unchanged.
              storedMark = "";
            }
          }
          if (live == null && !text) {
            const tail = await runtime.ptyService.readTranscriptTail({
              sessionId: row.id, maxBytes: SHELL_TAIL_READ_BYTES, alignToLineBoundary: true, raw: true,
            });
            text = await replayCloudTerminal(tail, CLOUD_SESSION_MAX_BYTES, cols, rows);
          }
          lineCount = Math.min(CLOUD_SESSION_MAX_LINES, text.split("\n").length);
        } else {
          const tail = await runtime.ptyService.readTranscriptTail({ sessionId: row.id, maxBytes: SHELL_TAIL_READ_BYTES, alignToLineBoundary: true });
          ({ text, lineCount } = lastLines(redactSecrets(tail), CLOUD_SESSION_MAX_LINES, CLOUD_SESSION_MAX_BYTES));
        }
        if (!text.trim()) {
          if (revision) {
            // Keep the last useful screen. A blank one cannot acknowledge
            // the new history, even if the capsule upload succeeded.
            if (previousMark === undefined && window?.endOffset === 0 && !row.resumeMetadata?.targetId) {
              result.cliCapsuleMarks.set(row.id, null);
            } else {
              result.complete = false;
            }
            return;
          }
          state.sessions[row.id] = storedMark;
          return;
        }
        const rowInput: CloudSessionRowInput = {
          ...(cliRoute ? { cliRoute } : {}),
          ...(revision ? { cliHistoryRevision: revision } : {}),
          kind: isCli ? "cli" : "shell",
          title: redactSecrets(row.title ?? "").slice(0, 300) || null,
          laneId: shownLane?.id ?? row.laneId ?? null,
          laneName: redactSecrets(shownLane?.name ?? row.laneName ?? "").slice(0, 200) || null,
          toolType: isCli ? row.toolType ?? null : null,
          projectKey: projectKey(runtime),
          projectId: projectId,
          parentChatId: rowParentChatId,
          spawnKind: rowSpawnKind,
          chatSessionId: rowChatSessionId,
          status: row.status ?? null,
          lastActivityAt: row.lastActivityAt ?? row.startedAt ?? null,
          laneColor,
          pinned: row.pinned === true,
          snoozedUntil: row.snoozedUntil ?? null,
          settledAt: row.settledAt ?? null,
          workGroup,
          startedAt: row.startedAt || null,
          statusNote,
        };
        // Deleted since this save listed it, or while its copy was on the way: nothing else would take that copy off the account again.
        const deleted = () => {
          const current = runtime.sessionService.get(row.id);
          return !current || current.authOnly || runtime.ptyService?.isAuthOnlyTerminal?.(row.id);
        };
        if (deleted()) return;
        await api.putSessionCopy(machineKey, row.id, { instanceId, row: rowInput, format, text, lineCount });
        if (deleted()) {
          await api.deleteSavedSession(machineKey, row.id);
          return;
        }
        state.sessions[row.id] = storedMark;
        result.uploads += 1;
      } catch (error) {
        result.complete = false;
        if (error instanceof CloudApiError && error.status === 400 && error.code === "bad_request") {
          reportBrainServiceProblem("cloud_save", "session_bad_request");
        }
        logger.warn("cloud.rest_save_session_failed", { sessionId: row.id, error: errorText(error) });
      }
    };
    return { saveSession, result, runtimeLanes, projectKey };
  };

  // Keep live work out of the (potentially slow) rest-save queue. Coalesce
  // synchronous edges, including the provider and human events for one start.
  const pendingClis = new Map<string, { submitId?: string; done: Promise<void> }>();
  const saveCli: CloudRestSave["saveCli"] = (runtime, projectId, sessionId, _edge, submitId) => {
    const key = JSON.stringify([projectId, sessionId]);
    const pending = pendingClis.get(key);
    if (pending) {
      if (submitId) pending.submitId = submitId;
      return pending.done;
    }
    const next = Promise.resolve().then(async () => {
      const confirmed = pendingClis.get(key)?.submitId;
      pendingClis.delete(key);
      const machineKey = deps.machineKey();
      if (!machineKey || !instanceId) return;
      const api = await deps.api();
      const row = runtime.sessionService.get(sessionId);
      if (!api || !row?.tracked || row.authOnly || runtime.ptyService?.isAuthOnlyTerminal?.(row.id)
        || row.archivedAt || !isTrackedAgentCliToolType(row.toolType)) return;
      await api.reportCliActivity(machineKey, sessionId, instanceId, confirmed);
    }).catch((error: unknown) => {
      logger.warn("cloud.cli_activity_failed", { sessionId, error: errorText(error) });
    });
    pendingClis.set(key, { submitId, done: next });
    return next;
  };

  const run = async (options: CloudRestSaveOptions, deadline: number): Promise<CloudSaveForRestReport> => {
    const started = Date.now();
    const idle = () => options.stillIdle?.() ?? true;
    const report: CloudSaveForRestReport = { ok: true, capsules: 0, sessions: 0, git: 0, skipped: 0 };
    const api = await deps.api().catch(() => null);
    const machineKey = deps.machineKey();
    if (!api || !machineKey || !instanceId) {
      const open = await deps.openRuntimes().catch(() => []);
      setCoverageProblem(open.flatMap(entry => entry ? [entry.runtime] : []), "Cloud could not register event wakes. Check this computer’s sign-in before it sleeps.");
      return { ...report, ok: false, error: !api ? "not_signed_in" : "no_machine_key" };
    }
    const state = readState(machineKey);
    const projects = await deps.openRuntimes();
    const open = projects.filter(entry => entry !== null);
    const partial = open.length !== projects.length;
    if (partial) logger.warn("cloud.rest_save_projects_unavailable", { missing: projects.length - open.length });
    const runtimes = open.map((entry) => entry.runtime);
    const registryIdOf = new Map(open.map((entry) => [entry.runtime, entry.projectId]));

    // What the person did to the lane while the computer slept, when the wake couldn't ask: this save then says how the lane is now.
    if (!options.backupsOnly && idle()) await deps.applyLaneArchive?.();

    // 1. The chats' last parts, before anything else: they are what a person reads first.
    const flushMs = Math.max(2_000, Math.min(45_000, Math.floor((deadline - Date.now()) / 3)));
    /** Every chat, its subagents and history, and every CLI and shell copy is on the account: an archived lane's computer goes only then. */
    let copiesSaved = false;
    if (!options.backupsOnly) {
      const flushed = await deps.flushChats(flushMs).catch((error: unknown) => {
        logger.warn("cloud.rest_save_chats_failed", { error: errorText(error) });
        return null;
      });
      // Nothing here read the sessions of a project that isn't open.
      copiesSaved = flushed != null && flushed.remaining === 0 && !flushed.timedOut && !partial;
    }
    let tellSaved: (() => Promise<void>) | null = null;

    // 0. Each lane's work not on GitHub, and the report a cleanup reads. A lane the time or a use cuts off counts as not saved.
    if (deps.backupLanes) {
      report.backups = await runLaneBackups({
        api,
        instanceId,
        machineKey,
        logger,
        lanes: deps.backupLanes,
        mayGoOn: () => idle() && Date.now() < deadline,
        confirmedCliDeletes(ids) {
          // Only a durable CLI deletion counts. Missing sessions and hidden
          // or archived rows alone say nothing. Undo in any project wins.
          const deleted = new Set<string>();
          const live = new Set<string>();
          const requested = JSON.stringify(ids);
          for (const runtime of runtimes) {
            const rows = runtime.db.all<{ id: string; deleted: number }>(`
              select id, 0 as deleted from terminal_sessions where id in (select value from json_each(?))
              union all
              select id, reopened_chat_id is null as deleted from deleted_chats
              where kind = 'cli' and provider = 'codex' and origin in ('delete', 'lane_delete')
                and id in (select value from json_each(?))
            `, [requested, requested]);
            for (const row of rows) (row.deleted ? deleted : live).add(row.id);
          }
          return [...deleted].filter((id) => !live.has(id));
        },
        onSaved: (tell) => {
          tellSaved = tell;
        },
      }).catch((error: unknown) => {
        logger.warn("cloud.rest_save_backups_failed", { error: errorText(error) });
        return null;
      });
    }
    if (options.backupsOnly) return report;

    const { saveSession, result, runtimeLanes, projectKey } = sessionWriter(api, machineKey, state);
    const openLanes = async (runtime: AdeRuntime): Promise<RuntimeLanes | null> =>
      (await runtimeLanes(runtime))?.filter((lane) => !lane.archivedAt) ?? null;
    // The sessions an archived lane took with it are saved like the ones in use: its computer goes after this save, and
    // Unarchive brings them back. A session archived on its own before that is not.
    const archivedLanesOf = new Map<AdeRuntime, RuntimeLanes>();
    await Promise.all(runtimes.map(async (runtime) => {
      const lanes = await runtimeLanes(runtime);
      // Not known which sessions an archived lane has: they are left out, so this save doesn't say that it has everything.
      if (!lanes) copiesSaved = false;
      archivedLanesOf.set(runtime, lanes?.filter((lane) => lane.archivedAt) ?? []);
    }));
    /** `limit` null: every one of them, for a step that says whether all is saved. */
    const sessionsToSave = (runtime: AdeRuntime, limit: number | null): TerminalSessionSummary[] => [
      ...runtime.sessionService.list({ limit, includeArchived: false }),
      ...(archivedLanesOf.get(runtime) ?? []).flatMap((lane) =>
        runtime.sessionService.list({ laneId: lane.id, limit, includeArchived: true }).filter((row) => row.archivedAt != null && row.archivedAt >= lane.archivedAt!)),
    ];

    // 2. Shell and CLI copies: the newest across every open project.
    const terminals: Array<{ runtime: AdeRuntime; row: TerminalSessionSummary }> = [];
    for (const runtime of runtimes) {
      let rows: TerminalSessionSummary[] = [];
      try {
        rows = sessionsToSave(runtime, null);
      } catch (error) {
        copiesSaved = false;
        logger.warn("cloud.rest_save_sessions_read_failed", { error: errorText(error) });
      }
      for (const row of rows) {
        if (row.authOnly || runtime.ptyService?.isAuthOnlyTerminal?.(row.id) || !row.tracked || !row.transcriptPath || isChatToolType(row.toolType)) continue;
        terminals.push({ runtime, row });
      }
    }
    const activity = (row: TerminalSessionSummary) => Date.parse(row.lastActivityAt ?? row.startedAt) || 0;
    terminals.sort((a, b) => activity(b.row) - activity(a.row));
    if (terminals.length > CLOUD_SESSION_MAX_PER_COMPUTER) copiesSaved = false;
    const sessionTasks = terminals.slice(0, CLOUD_SESSION_MAX_PER_COMPUTER).map(({ runtime, row }) => async () => {
      if (idle()) await saveSession(runtime, registryIdOf.get(runtime) ?? runtime.projectId, row, deadline);
    });

    // 3. A Git summary per lane with its pull requests, when it changed.
    const gitTasks: Array<() => Promise<void>> = [];
    for (const runtime of runtimes) {
      const lanes = await openLanes(runtime) ?? [];
      // One read for every lane, from what the computer already stored. When it fails, the summaries go without
      // `prs`: the account keeps the list it has. An empty list would say "none" and remove it.
      let prsOfLane: Map<string, LanePullRequest[]> | null = null;
      try {
        prsOfLane = runtime.prService?.listForLanes(lanes.map((lane) => lane.id)) ?? null;
      } catch (error) {
        logger.warn("cloud.rest_save_prs_read_failed", { error: errorText(error) });
      }
      for (const lane of lanes) {
        if (!lane.worktreePath || !fs.existsSync(lane.worktreePath)) continue;
        gitTasks.push(async () => {
          if (!idle()) return;
          try {
            const git = await readLaneGitSummary(lane.worktreePath, Date.now());
            if (!git) return;
            const prs = prsOfLane?.get(lane.id);
            const summary: CloudGitSummaryInput = prs ? { ...git, prs: cloudLanePrsOf(prs) } : git;
            const { checkedAt: _checkedAt, ...shape } = summary;
            const hash = createHash("sha256").update(JSON.stringify(shape)).digest("hex");
            if (state.git[lane.id] === hash) return;
            const answer = await api.putGitSummary(machineKey, lane.id, { instanceId, projectKey: projectKey(runtime), summary });
            state.git[lane.id] = hash;
            if (!answer.kept) report.git += 1;
          } catch (error) {
            logger.warn("cloud.rest_save_git_failed", { laneId: lane.id, error: errorText(error) });
          }
        });
      }
    }

    // 3b. The `@` menu per project, when it changed: its chats' menus read the same while it sleeps.
    const mentionTasks: Array<() => Promise<void>> = [];
    for (const runtime of runtimes) {
      const chat = runtime.agentChatService;
      const key = projectKey(runtime);
      if (!chat?.listMentionSnapshotRows || !key) continue;
      mentionTasks.push(async () => {
        // Every read waits no longer than the save's own end. A late or failed read
        // keeps the menu already saved, and the next save tries again.
        const timeLeft = () => deadline - Date.now();
        if (!idle() || timeLeft() <= 0) return;
        try {
          const [read, modelsNow] = await Promise.all([
            withinMs(chat.listMentionSnapshotRows(), timeLeft()),
            withinMs(chat.listMentionSnapshotModels().then((list) => (
              // No agent was asked for its models since the start, so agents' own are missing: a whole list saved before says more.
              list.mayLackSome && state.mentionModels?.[key]?.truncated === false ? null : savedMentionModels(list)
            )).catch((error: unknown) => {
              logger.warn("cloud.rest_save_models_failed", { error: errorText(error) });
              return null;
            }), Math.min(timeLeft(), MENTION_MODELS_READ_MS)),
          ]);
          if (modelsNow) (state.mentionModels ??= {})[key] = modelsNow;
          // Never a reason to keep the rows and file names back: with no models at all, a device says some may be missing.
          // The last list is older than this save, so it says so too, and takes no newer list's place.
          const kept = state.mentionModels?.[key];
          const models = modelsNow ?? (kept ? { ...kept, truncated: true } : null);
          // A kind that failed to read: only a first save goes out without it, marked
          // partial, and the server keeps a copy it already holds (this computer's record can be lost).
          if (!read || (!read.complete && state.mentions?.[key] != null)) return;
          const lanes = await openLanes(runtime);
          if (!lanes) return;
          // The computer's lane; its main checkout only when it has no other (lane lists leave it out).
          const present = lanes.filter((lane) => lane.worktreePath && fs.existsSync(lane.worktreePath));
          const ownLanes = present.filter((lane) => lane.laneType !== "primary");
          const files: Record<string, FilesQuickOpenItem[]> = {};
          for (const lane of ownLanes.length ? ownLanes : present) {
            if (!idle() || timeLeft() <= 0) return;
            const listed = runtime.fileService
              ? await withinMs(runtime.fileService.listQuickOpenPaths({ workspaceId: lane.id, limit: MENTION_FILES_READ }), timeLeft())
              : [];
            if (!listed) return;
            files[lane.id] = listed;
          }
          const snapshot = buildCloudMentionSnapshot({ savedAt: Date.now(), rows: read.rows, files, models });
          const { savedAt: _savedAt, ...shape } = snapshot;
          const hash = createHash("sha256").update(JSON.stringify(shape)).digest("hex");
          if (state.mentions?.[key] === hash || !idle() || timeLeft() <= 0) return;
          const upload = { instanceId, projectKey: key, snapshot, ...(read.complete ? {} : { partial: true }) };
          const answer = await api.putMentionSnapshot(machineKey, upload, { timeoutMs: timeLeft() });
          // `kept`: the server holds a newer copy (this computer's clock went back) or a whole one, so this one is tried again.
          if (!answer.kept) (state.mentions ??= {})[key] = hash;
        } catch (error) {
          logger.warn("cloud.rest_save_mentions_failed", { error: errorText(error) });
        }
      });
    }

    // 4. Capsules, at every save: a chat's history only, when it changed since its last capsule.
    const capsuleTasks: Array<() => Promise<void>> = [];
    // One history is unpacked and redacted at a time: four large ones at once would each hold
    // their text in memory, and give the rest of the computer a quarter of the pauses.
    let lastRedaction: Promise<unknown> = Promise.resolve();
    const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
      const run = lastRedaction.then(work);
      lastRedaction = run.catch(() => undefined);
      return run;
    };
    for (const runtime of runtimes) {
      const chat = runtime.agentChatService;
      if (!chat) continue;
      let rows: TerminalSessionSummary[] = [];
      try {
        rows = sessionsToSave(runtime, null);
      } catch (error) {
        copiesSaved = false;
        logger.warn("cloud.rest_save_sessions_read_failed", { error: errorText(error) });
      }
      for (const row of rows) {
        const isChat = isChatToolType(row.toolType);
        const isCli = !isChat && Boolean(row.toolType && CAPSULE_CLI_TOOLS.has(row.toolType));
        if (!isChat && !isCli) continue;
        capsuleTasks.push(async () => {
          if (!idle()) return;
          try {
            let provider: string;
            let modelId: string;
            let mark: string;
            let revision: string | undefined;
            if (isChat) {
              const summary = await chat.getSessionSummary(row.id);
              if (!summary || (summary.surface ?? "work") !== "work") return;
              provider = summary.provider;
              if (!CAPSULE_CHAT_PROVIDERS.has(provider)) {
                // Replayed from the saved transcript: no capsule needed.
                report.skipped += 1;
                return;
              }
              modelId = summary.modelId ?? summary.model;
              mark = `${capsuleMarkVersion(provider)}|${summary.lastActivityAt ?? ""}|${modelId}`;
            } else {
              provider = row.toolType === "codex" ? "codex" : "claude";
              modelId = "";
              revision = cliHistoryRevision(row, runtime.ptyService?.getTranscriptWindow(row.id)?.endOffset);
              if (!revision) return;
              mark = cliCapsuleMark(provider, revision);
            }
            if (state.capsules[row.id] === mark) return;
            // The preparation can't be stopped once it runs, so it starts only with time left, and the
            // save waits for it no longer than its own end: a late one is tried again at the next save.
            const left = deadline - Date.now();
            if (left < CAPSULE_PREPARE_MIN_MS) {
              copiesSaved = false;
              return;
            }
            // History only: the lane's code is in its backup, so unpushed or uncommitted work is fine here.
            const prepared = await withinMs(chat.prepareCloudRestCapsule({
              sourceSessionId: row.id,
              handoffId: `cloud-rest-${randomUUID()}`,
              targetModelId: modelId,
            }), left);
            if (!prepared) {
              copiesSaved = false;
              report.skipped += 1;
              logger.warn("cloud.rest_capsule_prepare_late", { sessionId: row.id });
              return;
            }
            const capsule = prepared.capsule;
            const transportKind = isChat
              ? capsule.forkTransport?.kind ?? null
              : capsule.cli?.conversation?.kind ?? null;
            // A chat can replay its transcript. Retry a missing CLI history
            // on the next save even if the terminal screen is unchanged.
            const historyUnavailable = () => {
              report.skipped += 1;
              if (isChat) state.capsules[row.id] = mark;
              else if (row.resumeMetadata?.targetId) copiesSaved = false;
            };
            if (!transportKind) return historyUnavailable();
            // The restore reads the FULL saved transcript, so the capsule leaves out its own newest-3-MiB copy.
            // It keeps where that copy ends: a restore never resumes from a capsule older than the transcript.
            const { transcriptEnvelopes, ...raw } = capsule;
            // Asked again when its turn comes: work, or the end of the time, stops the histories still waiting.
            const kept = await inTurn(async () => (
              idle() && Date.now() < deadline ? await redactCapsuleHistory(raw) : undefined
            ));
            if (kept === undefined) {
              copiesSaved = false;
              report.skipped += 1;
              return;
            }
            if (!kept) {
              // Grew past its cap with the redaction: the restore replays the transcript.
              logger.warn("cloud.rest_capsule_over_cap", { sessionId: row.id, redacted: true });
              return historyUnavailable();
            }
            const transcriptEnd = isChat ? capsuleTranscriptEnd(transcriptEnvelopes) : null;
            const bytes = await gzip(Buffer.from(JSON.stringify({
              v: 1, capsule: kept, ...(transcriptEnd ? { transcriptEnd } : {}),
              ...(revision ? { cliHistoryRevision: revision } : {}),
            }), "utf8"));
            const parts = splitCapsule(bytes);
            if (!parts) {
              logger.warn("cloud.rest_capsule_over_cap", { sessionId: row.id, bytes: bytes.byteLength });
              return historyUnavailable();
            }
            // The capsule saved before stays readable until this one commits (`forkCapsules.ts`), and a
            // restore reads it only when it is not older than the saved transcript. Every request ends by
            // the save's own end: an upload stopped there never commits, and the next save starts it again.
            if (!idle() || Date.now() >= deadline) {
              copiesSaved = false;
              return;
            }
            const timeLeft = () => deadline - Date.now();
            // The upload part 1 started; an older server answers none and the parts go without it.
            let uploadId: string | null = null;
            for (let index = 0; index < parts.length; index += 1) {
              if (timeLeft() <= 0) throw new Error("The save ran out of time before this capsule was uploaded.");
              const put = await api.putCapsulePart(machineKey, row.id, index + 1, instanceId, parts[index]!, { uploadId, timeoutMs: timeLeft() });
              if (index === 0) uploadId = put.uploadId ?? null;
            }
            if (timeLeft() <= 0) throw new Error("The save ran out of time before this capsule was committed.");
            const verifyCli = !isChat && provider === "codex" && transportKind === "codex-rollout";
            const committed = await api.commitCapsule(machineKey, row.id, {
              instanceId,
              ...(uploadId ? { uploadId } : {}),
              ...(verifyCli ? { codexCliVerified: true } : {}),
              parts: parts.length,
              bytes: bytes.byteLength,
              provider,
              transportKind,
              laneId: row.laneId ?? null,
              sessionKind: isChat ? "chat" : "cli",
            }, { timeoutMs: timeLeft() });
            // An older server may accept the bytes without recording the
            // confirmation. Retry even if the terminal screen never changes.
            if (verifyCli && !committed?.codexCliVerified) {
              copiesSaved = false;
              report.skipped += 1;
              return;
            }
            state.capsules[row.id] = mark;
            report.capsules += 1;
          } catch (error) {
            // A chat with a turn running, a server that refused: tried again at the next save.
            copiesSaved = false;
            report.skipped += 1;
            if (error instanceof CloudApiError && error.status === 400 && error.code === "bad_request") {
              reportBrainServiceProblem("cloud_save", "capsule_bad_request");
            }
            logger.warn("cloud.rest_capsule_failed", { sessionId: row.id, error: errorText(error) });
          }
        });
      }
    }

    // 4b. Native subagents (Claude, Muse, OpenCode): each one's transcript as a saved chat under its parent.
    const subagentTasks: Array<() => Promise<void>> = [];
    if (deps.uploadSubagentCopy) {
      const upload = deps.uploadSubagentCopy;
      state.subagents ??= {};
      state.subagentScans ??= {};
      for (const runtime of runtimes) {
        const chat = runtime.agentChatService;
        if (!chat) continue;
        let rows: TerminalSessionSummary[] = [];
        try {
          rows = sessionsToSave(runtime, null);
        } catch (error) {
          copiesSaved = false;
          logger.warn("cloud.rest_save_sessions_read_failed", { error: errorText(error) });
        }
        for (const row of rows) {
          if (!isChatToolType(row.toolType)) continue;
          subagentTasks.push(async () => {
            if (!idle()) return;
            try {
              const summary = await chat.getSessionSummary(row.id);
              if (!summary || !SUBAGENT_COPY_PROVIDERS.has(summary.provider)) return;
              const scanMark = summary.lastActivityAt ?? "";
              if (state.subagentScans![row.id] === scanMark) return;
              const spawned = readNativeSubagents(path.join(runtime.paths.chatTranscriptsDir, `${row.id}.jsonl`));
              // OpenCode's subagents are read through its server; the idle step never starts one.
              if (summary.provider === "opencode" && options.reason === "idle") {
                if (spawned.length) copiesSaved = false;
                return;
              }
              let complete = true;
              for (const sub of spawned) {
                if (!idle() || Date.now() >= deadline) {
                  complete = false;
                  break;
                }
                const messages = await chat.getSubagentTranscript({ sessionId: row.id, agentId: sub.agentId, ...(sub.taskId ? { taskId: sub.taskId } : {}) }).catch(() => {
                  copiesSaved = false;
                  return null;
                });
                if (!messages?.length) continue;
                const chatId = nativeSubagentCopyId(row.id, sub.agentId);
                const mark = `${messages.length}|${messages[messages.length - 1]?.uuid ?? ""}`;
                if (state.subagents![chatId] === mark) continue;
                const copy = subagentCopyText(chatId, messages);
                if (!copy.text) continue;
                if (await upload(row.id, { chatId, text: copy.text, title: sub.description, lastActivityAt: copy.lastAt })) {
                  state.subagents![chatId] = mark;
                } else {
                  complete = false;
                }
              }
              if (complete) state.subagentScans![row.id] = scanMark;
              else copiesSaved = false;
            } catch (error) {
              copiesSaved = false;
              logger.warn("cloud.rest_save_subagents_failed", { sessionId: row.id, error: errorText(error) });
            }
          });
        }
      }
    }

    // 4c. The proof each saved chat cites: once per file, a bounded number per save.
    const proof = buildChatProofTasks({
      runtimes,
      savedChats: deps.savedChats?.() ?? null,
      state,
      api,
      machineKey,
      instanceId,
      deadline,
      idle,
      findFfmpeg: deps.proofFfmpeg ?? findProofFfmpeg,
      logger,
      sessions: sessionsToSave,
    });

    // Git first (small), then capsules (what a continue needs), then the `@` menus (their file lists can be long),
    // the copies and subagents. The chats' proof is optional: it gets only the time left after all of them, so a
    // conversion never starves a save.
    const notStarted = await runLimited([...gitTasks, ...capsuleTasks, ...mentionTasks, ...sessionTasks, ...subagentTasks], UPLOAD_PARALLEL, deadline)
      + await runLimited(proof.tasks, UPLOAD_PARALLEL, deadline);
    if (proof.counts.sent > 0) report.proofs = proof.counts.sent;
    // 5. The events that wake this computer at rest: a Linear workspace or webhook a rule here acts on.
    if (idle()) await syncEventWakes({ api, state, runtimes, partial });
    // 6. The open PRs this computer waits on (`daex prs watch`, `daex prs ship`).
    if (idle()) await syncPrWakes({ api, state, runtimes, partial, timeLeft: () => deadline - Date.now() });
    // 7. Undelivered remote child/scout completions waiting in this brain's
    // outbox: hand them to the account's message queue before resting so they
    // wake their target cloud computer without this computer staying awake.
    if (idle() && deps.handoffRemoteWakes && Date.now() < deadline) {
      try {
        const handed = await deps.handoffRemoteWakes(api, { deadline, stillIdle: idle });
        if (handed.queued > 0 || handed.remaining > 0) {
          logger.info("cloud.rest_save_remote_wakes", {
            reason: options.reason,
            queued: handed.queued,
            remaining: handed.remaining,
          });
        }
      } catch (error) {
        logger.warn("cloud.rest_save_remote_wakes_failed", { error: errorText(error) });
      }
    }
    report.sessions = result.uploads;
    if (!result.complete) copiesSaved = false;
    // Never authorize deletion after the terminal advanced between the two
    // uploads, or when the first screen has no usable history yet. A CLI
    // can discover its native id during preparation, after we listed it.
    for (const [id, mark] of result.cliCapsuleMarks) {
      if (state.capsules[id] !== (mark ?? undefined)) copiesSaved = false;
    }
    // A terminal gone from the list no longer needs its mark.
    const kept = new Set(terminals.map(({ row }) => row.id));
    for (const id of Object.keys(state.sessions)) if (!kept.has(id)) delete state.sessions[id];
    writeState(state);
    if (notStarted > 0) report.error = "The save ran out of time; the rest is saved next time.";
    // Last, with everything of the lanes on the account. Not told, an archived lane's computer sleeps as any other, and the next save tells.
    if (tellSaved && copiesSaved && notStarted === 0 && idle()) {
      await (tellSaved as () => Promise<void>)().catch((error: unknown) => {
        logger.warn("cloud.rest_save_all_saved_failed", { error: errorText(error) });
      });
    }
    logger.info("cloud.rest_save", {
      reason: options.reason,
      capsules: report.capsules,
      sessions: report.sessions,
      git: report.git,
      skipped: report.skipped,
      proofs: report.proofs ?? 0,
      notStarted,
      ms: Date.now() - started,
    });
    return report;
  };

  /** Saves asked for and not started: a cited-proof save stops for them between files. */
  let savesWaiting = 0;
  const runProof = async (chatIds: readonly string[], deadline: number): Promise<number> => {
    const api = await deps.api().catch(() => null);
    const machineKey = deps.machineKey();
    if (!api || !machineKey || !instanceId || chatIds.length === 0) return 0;
    const state = readState(machineKey);
    const open = (await deps.openRuntimes()).filter(entry => entry !== null);
    const proof = buildChatProofTasks({
      runtimes: open.map((entry) => entry.runtime),
      savedChats: deps.savedChats?.() ?? null,
      state,
      api,
      machineKey,
      instanceId,
      deadline,
      // A save before a rest or a stop never waits behind this one past the file in hand.
      idle: () => savesWaiting === 0,
      findFfmpeg: deps.proofFfmpeg ?? findProofFfmpeg,
      logger,
      onlyChats: new Set(chatIds),
    });
    if (proof.tasks.length === 0) return 0;
    await runLimited(proof.tasks, UPLOAD_PARALLEL, deadline);
    writeState(state);
    if (proof.counts.sent > 0) logger.info("cloud.cited_proof_save", { chats: chatIds.length, proofs: proof.counts.sent });
    return proof.counts.sent;
  };

  const runWakes = async (textsHookId: string | null | undefined): Promise<{ events: WakesOutcome; prs: WakesOutcome }> => {
    const api = await deps.api();
    const machineKey = deps.machineKey();
    if (!api || !machineKey) throw new Error("the account server couldn't be asked");
    const state = readState(machineKey);
    const projects = await deps.openRuntimes();
    const runtimes = projects.flatMap((entry) => (entry ? [entry.runtime] : []));
    const step = { api, state, runtimes, partial: runtimes.length !== projects.length };
    const events = await syncEventWakes({ ...step, ...(textsHookId === undefined ? {} : { textsHookId }) });
    const prs = await syncPrWakes({ ...step, timeLeft: () => 30_000 });
    writeState(state);
    return { events, prs };
  };

  return {
    saveCli,
    registerWakes: ({ textsHookId } = {}) => {
      const next = queue.catch(() => undefined).then(() => runWakes(textsHookId));
      queue = next.catch(() => undefined);
      return next;
    },
    save: (options) => {
      // The caller's budget starts now, not when an earlier save ends (the server's exec has its own limit).
      const deadline = Date.now() + Math.max(5_000, options.budgetMs);
      savesWaiting += 1;
      const next = queue.catch(() => undefined).then(() => {
        savesWaiting -= 1;
        return run(options, deadline);
      });
      queue = next;
      return next;
    },
    saveProof: ({ chatIds, budgetMs }) => {
      const next = queue.catch(() => undefined).then(() => runProof(chatIds, Date.now() + Math.max(5_000, budgetMs)));
      queue = next;
      return next.catch((error: unknown) => {
        logger.warn("cloud.cited_proof_save_failed", { error: errorText(error) });
        return 0;
      });
    },
  };
}
