/**
 * The ADE Cloud iPhone on NoMac (`cloudPhoneDriver.ts` has the shape).
 *
 * The server hands this brain a token for one phone; with it this driver calls
 * the phone's own tools at NoMac directly: `ui_look`, `ui_act`, `app_run`,
 * `app_control`, `app_logs`, `screen_record`, `tests_run`, and the workspace's
 * `/sync/upload` + `/sync/fetch` for a packed checkout or app.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import {
  CloudPhoneError,
  CloudPhoneGoneError,
  STOREKIT_RESERVED_PATTERN,
  STOREKIT_UUID_PATTERN,
  envValues,
  readVerifiedStoreKitFile,
  removePackedFile,
  resolvePackedProject,
  sleep,
  textAnswer,
  type CloudPhoneCallGuard,
  type CloudPhoneDriver,
  type CloudPhoneDriverContext,
  type CloudPhoneHeld,
  type CloudPhoneNomacPrefetch,
  type CloudPhonePacked,
  type CloudPhoneRead,
  type CloudPhoneRunInput,
  type CloudPhoneToolAnswer,
  type VerifiedStoreKitFile,
} from "./cloudPhoneDriver";
import { detectCleanGitRemote, prepareNomacDeltaSync, type NomacManifestEntry, type ScopedSync } from "./cloudPhonePack";
import type { CloudPhoneRunEnd } from "./cloudPhoneRun";
import { BRAND } from "../../../shared/brand";

/**
 * One launch argument as this phone's launch reads it back: its launch splits
 * its text into words as a shell does (quotes keep spaces in a word), so a
 * word with a space, a quote or anything else a shell treats specially goes
 * in single quotes, and a single quote in it as `'\''`.
 */
const launchWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`);

/**
 * A build's env values as this phone's build takes them: `KEY=VALUE` pairs
 * split by spaces (simulator-use's README: `env: "API_URL=… MODE=test"`), so
 * no value can hold a space (a launch argument can, in quotes). One with a
 * space is refused with a sentence before anything goes up; text that isn't
 * `KEY=VALUE` at all goes as it is, for the phone's own answer. (Its docs set
 * no count limit since 2026-12; the 20 DAEX once held them to is gone.)
 */
function phoneEnv(text: string): { env: string } | { refused: CloudPhoneToolAnswer } {
  const values = envValues(text);
  const names = Object.keys(values);
  if (!names.length) return { env: text };
  const spaced = names.filter((name) => /\s/.test(values[name] ?? ""));
  if (spaced.length) {
    return {
      refused: textAnswer(
        `This cloud iPhone takes env values without spaces, and ${spaced.join(", ")} has one. Pass a value with spaces as a launch argument instead (the app reads it from UserDefaults): ${BRAND.CLI} apple relaunch --bundle-id <id> -- -${spaced[0]} "${values[spaced[0]!]}"`,
        true,
      ),
    };
  }
  return { env: names.map((name) => `${name}=${values[name]}`).join(" ") };
}

const CALL_POLL_MS = 1_000;
const CALL_POLL_STEPS_MS = [250, 500, 750, 1_000] as const;
const PHONE_BUSY_WAIT_MS = 60_000;
const JOB_STATUS_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
/** Parts of a project (pages of its file list, pieces of its files) sent at a time: more, and the phone refuses them, or the calls of another chat. */
const SYNC_CALLS_AT_ONCE = 2;
/**
 * A saved state's save is read back this long: an empty phone's snapshot is
 * about 1.2 GB and took 3 to 4 minutes (2026-12-09). Its restore restarts the
 * phone (about a minute) and is read back for as long.
 */
const STATE_SAVE_WAIT_MS = 10 * 60_000;
const STATE_RESTORE_WAIT_MS = 10 * 60_000;
const STATE_POLL_STEPS_MS = [1_000, 2_000, 3_000, 5_000] as const;

const pollStepMs = (steps: readonly number[], attempt: number): number =>
  steps[Math.min(attempt, steps.length - 1)]!;
/**
 * NoMac's build takes Debug or Release only (its app_run refuses another after
 * the upload): the sentence for another, or null. The service asks it before a
 * phone starts, the driver before an upload.
 */
export function nomacConfigurationRefusal(configuration: string | undefined): string | null {
  if (!configuration || configuration === "Debug" || configuration === "Release") return null;
  return `This ${BRAND.CLOUD_NAME} iPhone builds Debug or Release only, not "${configuration}". Launch with --configuration Release (or Debug), or build "${configuration}" on a Mac and send it with ${BRAND.CLI} apple install --app <path>.`;
}

/** A saved state's name, as NoMac takes it. */
const STATE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** A fold that timed out is tried once more after this. */
const FOLD_RETRY_MS = 2_000;
/** A tool call is given this long before ADE stops waiting. */
const TOOL_WAIT_MS = 15 * 60_000;
/**
 * A build or test job that keeps reporting it still runs is given longer: a
 * cold Release build of a large app (every package, both simulator
 * architectures) took 10.4 min on a Mac Studio and ran past 15 on NoMac
 * (seen 2026-12-08), so 15 minutes cut real builds off.
 */
const JOB_WAIT_MS = 35 * 60_000;
/**
 * A long build's answer names its job (`Next: job_status {job_id: "…"}`), and
 * one still running says to call job_status again (or job_cancel), or names the
 * job once more in that same line. The job id
 * is read with any quoting, so a reworded hint still follows the job.
 */
const JOB_PATTERN = /Next:\s*job_status\W{0,8}\{?\s*["']?job_id["']?\s*[:=]\s*["']([A-Za-z0-9_.:-]+)["']/;
/** The tools whose answer can hand over a long job; any other answer (an app's logs) is passed on as it is. */
const JOB_TOOLS = new Set(["app_run", "tests_run", "app_control"]);
/** The tools whose job is a build: one at a time per phone, and a new one cancels the one still running (`buildSlots`). */
const BUILD_JOB_TOOLS = new Set(["app_run", "tests_run"]);
const STILL_RUNNING = /\bjob_status again\b|\bor job_cancel\b/i;
const TERMINAL_JOB_TEXT = /^(?:status:\s*)?(?:job\s+(?:already\s+)?(?:finished|completed|done|ended|cancelled|canceled|failed|not found)|no such job)\b/i;
const FAILED_JOB_TEXT = /^(?:status:\s*)?(?:job\s+(?:already\s+)?(?:cancelled|canceled|failed|not found)|no such job)\b/i;
const TERMINAL_JOB_STATES = new Set(["done", "completed", "finished", "succeeded", "failed", "error", "cancelled", "canceled"]);
const FAILED_JOB_STATES = new Set(["failed", "error", "cancelled", "canceled"]);
const CANCELLED_JOB_STATES = new Set(["cancelled", "canceled", "stopped"]);
const RUNNING_JOB_STATES = new Set(["running", "queued", "pending", "starting", "in_progress"]);
const statesOf = (...values: unknown[]) => values.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim().toLowerCase());

/** The last lines of an answer, where NoMac writes about its job: a build log above them can name a job too. */
const tailLinesOf = (rawText: string): string[] => rawText.split("\n").map((line) => line.trim()).filter(Boolean).slice(-6);

/**
 * What an answer's last lines say of a job that still runs, and the ids they name, its own last. NoMac never hands back a
 * finished one, so the hint alone says it runs, unless a line below it says that the job ended. `again`: NoMac's own
 * last words ask to call again, whatever job the output above them names.
 */
function jobHintOf(rawText: string): { again: boolean; jobIds: string[] } {
  const lines = tailLinesOf(rawText);
  const tail = lines.slice(lines.reduce((after, line, index) => (TERMINAL_JOB_TEXT.test(line) ? index + 1 : after), 0)).join("\n");
  const named = [...tail.matchAll(new RegExp(JOB_PATTERN, "g"))];
  const last = named.at(-1);
  return { again: STILL_RUNNING.test(last ? tail.slice(last.index + last[0].length) : tail), jobIds: named.map((match) => match[1]!) };
}

/**
 * Shared terminal-state classifier used by `answerOf` and `isNomacJobStillRunning` (#28).
 * Restricts textual job-state interpretation strictly to `job_status` responses (`isJobStatus = true`)
 * so ordinary application stdout (e.g. `History: last job failed`) is preserved verbatim without false failures.
 * `followed`: the job that was asked about. A hint that names another one is the app's or a test's own output.
 */
function classifyNomacJobBody(
  body: Record<string, unknown> | null,
  rawText: string,
  isJobStatus = false,
  followed: string | null = null,
): { terminalState: string | null; failed: boolean; running: boolean } {
  const result = body?.result as { isError?: unknown; status?: unknown; state?: unknown } | undefined;
  const jobRecord = body?.job && typeof body.job === "object" ? body.job as Record<string, unknown> : undefined;
  // Normalize both `status` and `state` at every supported level (`body`, `result`, `job`) (#28).
  const callStates = statesOf(body?.state, body?.status);
  const jobStates = statesOf(result?.state, result?.status, jobRecord?.state, jobRecord?.status);
  const failedState = [...callStates, ...jobStates].find((s) => FAILED_JOB_STATES.has(s));
  // The answer around the result says how the call ended (`state: "done"`), also when the job it hands over still runs.
  // Read as the job's end, a build that still ran came back as built and a test run as finished.
  const hint = jobHintOf(rawText);
  const saysRunning = jobStates.some((s) => RUNNING_JOB_STATES.has(s));
  const hintRuns = hint.again || (followed ? hint.jobIds.includes(followed) : hint.jobIds.length > 0);
  const callEnded = (s: string): boolean => TERMINAL_JOB_STATES.has(s) && !(s === "done" && (saysRunning || hintRuns));
  const terminalState = failedState ?? jobStates.find((s) => TERMINAL_JOB_STATES.has(s)) ?? callStates.find(callEnded) ?? null;
  let textFailed = false;
  // A build's own output can say "job failed" too: with the hint below it, the job goes on.
  if (isJobStatus && !saysRunning && !hintRuns) {
    textFailed = tailLinesOf(rawText).some((line) => FAILED_JOB_TEXT.test(line));
  }
  return {
    terminalState,
    failed: result?.isError === true || failedState != null || textFailed,
    // The job's own state, or the hint below its output, says that it goes on.
    running: terminalState == null && (saysRunning || hintRuns),
  };
}
const FILE_LINK = /https:\/\/nomac\.app\/api\/v1\/simulator\/files\/[A-Za-z0-9_.-]+/g;

// NoMac incremental manifest sync limits (matching `@nomac/cli` `phone-sync.mjs`).
const SYNC_PAGE_ENTRIES = 1_000;
const SYNC_PAGE_BYTES = 192 * 1024;
const SYNC_ENVELOPE_OVERHEAD_BYTES = 512;
const SYNC_MIN_PAGE_BYTES = 16 * 1024;
const SYNC_MAX_PAGES = 256;
const SYNC_INLINE_CHUNK = 256 * 1024;
/** Deltas larger than 1 MiB go in 1 PUT via `/sync/upload` instead of many sequential 256 KiB inline chunks. */
const SYNC_INLINE_MAX = 1 * 1024 * 1024;
const FINISHED_JOBS_CAP = 256;

export function pageManifestEntries(
  entries: readonly NomacManifestEntry[],
  maxPageBytes = SYNC_PAGE_BYTES,
): NomacManifestEntry[][] {
  const budget = Math.max(4_096, maxPageBytes - SYNC_ENVELOPE_OVERHEAD_BYTES);
  const out: NomacManifestEntry[][] = [[]];
  let bytes = 0;
  for (const entry of entries) {
    // Measure actual serialized UTF-8 bytes rather than UTF-16 code units.
    const size = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
    if (out.at(-1)!.length >= SYNC_PAGE_ENTRIES || (bytes + size > budget && out.at(-1)!.length > 0)) {
      out.push([]);
      bytes = 0;
    }
    out.at(-1)!.push(entry);
    bytes += size;
  }
  return out;
}

/**
 * v0.19.4 `job_status` terminal-stop discipline: determines strictly whether a
 * `job_status` response means the job is still running. Never returns true for
 * errors, structured terminal states, or finished/cancelled responses so we
 * never re-poll an already-finished job and trigger the 10s penalty.
 */
export function isNomacJobStillRunning(answer: NomacAnswer, result: CloudPhoneToolAnswer, job: string | null = null): boolean {
  if (answer.status !== 200 || !answer.body?.result || result.failed) return false;
  const classified = classifyNomacJobBody(answer.body, result.text, true, job);
  return classified.running && !classified.failed;
}

type NomacAnswer = { status: number; body: Record<string, unknown> | null };

/** NoMac's states of a phone that still runs. */
const LIVE_STATES = new Set(["queued", "provisioning", "ready"]);

/** Answers to a phone tool call that mean the phone is gone (ended, its token no longer good). */
const PHONE_GONE = new Set([401, 404, 410]);
const PHONE_STOPPING_PATTERN = /\b(?:this )?phone is stopping\b|\b(?:phone|session)_stopping\b/i;

function isPhoneStoppingAnswer(answer: NomacAnswer): boolean {
  if (answer.status === 200) return false;
  const error = answer.body?.error as { code?: unknown; message?: unknown } | string | undefined;
  const candidates = [
    answer.body?.message,
    typeof error === "string" ? error : error?.code,
    typeof error === "object" ? error?.message : undefined,
  ];
  return candidates.some((value) => typeof value === "string" && PHONE_STOPPING_PATTERN.test(value));
}

/** The code of a refusal: NoMac's own, or the HTTP status. */
function errorCodeOf(answer: NomacAnswer): string {
  const error = answer.body?.error as { code?: unknown } | string | undefined;
  return typeof error === "string" ? error : typeof error?.code === "string" ? error.code : `http_${answer.status}`;
}

/** Why the phone did not do it: NoMac sends a text, or a code with a message. */
function whyOf(answer: NomacAnswer, otherwise: unknown): string {
  const error = answer.body?.error as { code?: unknown; message?: unknown } | string | undefined;
  if (typeof error === "string" && error) return error;
  const words = typeof error === "object" && error ? [error.code, error.message].filter((value): value is string => typeof value === "string" && value.length > 0) : [];
  return words.join(": ") || String(otherwise ?? "unknown");
}

const isPhoneBusy = (answer: NomacAnswer): boolean => answer.status === 429 && errorCodeOf(answer) === "phone_busy";
const isOutcomeUnknown = (answer: NomacAnswer): boolean => answer.status === 503 && errorCodeOf(answer) === "outcome_unknown";

/** Why and when a NoMac session ended, as it answers it. */
function endOf(session: Record<string, unknown>): CloudPhoneRunEnd {
  const ended = session.ended as { reason?: unknown; at?: unknown } | null | undefined;
  const why = [ended?.reason, session.end_reason, session.failure_code].find((value): value is string => typeof value === "string" && value.length > 0) ?? null;
  const at = [ended?.at, session.shutdown_at].map((value) => (typeof value === "string" ? Date.parse(value) : Number.NaN)).find(Number.isFinite) ?? null;
  return { why, at };
}

/** A session read in the driver's words. 409 (busy with another call) still runs: unreadable, never gone. One with all its calls in use is on (`busy`). */
function readOf(answer: NomacAnswer): CloudPhoneRead {
  if (isPhoneBusy(answer)) return { state: "ready", busy: true };
  const session = answer.body?.session as Record<string, unknown> | undefined;
  const state = session && typeof session === "object" ? session.state : undefined;
  if (answer.status === 200 && typeof state === "string") {
    if (state === "ready") return { state: "ready" };
    return LIVE_STATES.has(state) ? { state: "starting" } : { state: "ended", end: endOf(session!) };
  }
  const code = `http_${answer.status}`;
  return answer.status === 401 || answer.status === 404 || answer.status === 410 ? { state: "gone", code } : { state: "unreadable", code };
}

/**
 * NoMac's hints name its own tools ("use ui_look with screenshot"), which an
 * agent here cannot call: each becomes the `daex apple` command that does it.
 * Most specific first.
 */
const NOMAC_TOOL_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/`?\bui_look`?(?:\s*[({]\s*|\s+with\s+)`?screenshot(?:_file)?`?(?:\s*[:=]\s*true)?(?:\s*[)}])?`?/gi, `\`${BRAND.CLI} apple screenshot\``],
  [/`?\bui_look\b`?/g, `\`${BRAND.CLI} apple snapshot\``],
  [/`?\bui_act\b`?/g, `\`${BRAND.CLI} apple act\``],
  [/`?\bapp_logs\b`?/g, `\`${BRAND.CLI} apple logs\``],
  [/`?\bapp_run\b`?/g, `\`${BRAND.CLI} apple launch\``],
  [/`?\bscreen_record\b`?/g, `\`${BRAND.CLI} apple record start\``],
  [/`?\btests_run\b`?/g, `\`${BRAND.CLI} apple test\``],
  [/\bPass path:/g, "Pass --path <folder>:"],
];

/**
 * A tool's answer with NoMac's tool names as DAEX commands. Its text is what the phone read from the person's app
 * (screen text, labels, logs, build output), so NoMac's name is never taken out of it: a value of the person's own
 * may be that word. NoMac's refusals are made nameless where they come in (`failureOf`, `CloudPhoneError`).
 */
function withAdeToolNames(text: string): string {
  let out = text;
  for (const [pattern, words] of NOMAC_TOOL_WORDS) out = out.replace(pattern, words);
  return out;
}

/** `followed`: the job that a `job_status` answers for. */
function answerOf(body: Record<string, unknown> | null, followed: string | null = null): CloudPhoneToolAnswer {
  const result = body?.result as { content?: unknown; isError?: unknown; status?: unknown } | undefined;
  const content = Array.isArray(result?.content) ? result.content as Array<Record<string, unknown>> : [];
  const rawText = content.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("\n");
  const images = content.flatMap((block) => block.type === "image" && typeof block.data === "string"
    ? [{ mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/jpeg", data: block.data }]
    : []);
  const notice = body?.stop_notice as { message?: unknown } | null | undefined;
  const { terminalState, failed } = classifyNomacJobBody(body, rawText, followed != null, followed);
  const text = rawText || (failed && terminalState ? `The cloud iPhone job ${terminalState}.` : "");
  return {
    text,
    failed,
    links: [...new Set(text.match(FILE_LINK) ?? [])],
    images,
    stopNotice: typeof notice?.message === "string" ? notice.message : null,
  };
}

/** The bundle id an install answer names, when it names one. */
function bundleIdOf(text: string): string | null {
  // A bundle's file name (`Demo.app`, `ExpoGo-2.32.10.app`) or a version (`v1.2.3`) is never its id, and
  // "bundle" inside a word (`com.bundlekit`) never names one. An id may end in `.app` (`com.example.app`).
  const id = (candidate: string | undefined): string | null => {
    const found = candidate?.replace(/\.$/, "");
    const parts = found?.split(".") ?? [];
    const fileName = /\.app$/i.test(found ?? "") && parts.length === 2;
    return found && !fileName && parts.every((part) => /[A-Za-z]/.test(part)) ? found : null;
  };
  return id(/(?<![\w.-])bundle(?:[\s_-]*id)?\b\s*[:=]?\s*([A-Za-z][\w-]*(?:\.[\w-]+)+)/i.exec(text)?.[1])
    // NoMac's own wording elsewhere: "installed dev.example.App." (app_run), or the id in parentheses.
    ?? id(/\binstalled\s+([A-Za-z][\w-]*(?:\.[\w-]+){2,})/i.exec(text)?.[1])
    ?? id(/\(([A-Za-z][\w-]*(?:\.[\w-]+){2,})\)/.exec(text)?.[1]);
}

/** The folder an app unpacks into on the phone: one per app content, never shared with another build. */
function nomacAppFolder(sha256: string): string {
  const digest = sha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new CloudPhoneError("The app has no valid checksum.", "pack_failed");
  return `app-${digest.slice(0, 32)}`;
}

/**
 * The folder names the phone may unpack `folder` into: the name as asked, or NoMac's own
 * `upload_<first 32 hex of sha-256(name)>` (seen live 2026-12-12). Both are bound to the
 * name asked for, so to this app's contents: never another build's folder.
 */
function nomacUnpackFolders(folder: string): Set<string> {
  return new Set([folder, `upload_${createHash("sha256").update(folder).digest("hex").slice(0, 32)}`]);
}

/**
 * The `.app` the phone found in an unpacked app archive, as the path to install: accepted only
 * as the archive's one top-level bundle, by its own name, directly inside the root this fetch answered,
 * and only when that root is either an absolute POSIX path ending in this archive's own folder
 * (`nomacUnpackFolders`) or a single workspace-relative folder matching `nomacUnpackFolders` (seen live
 * on NoMac `/sync/fetch`: `root="upload_<32hex>"`, `app="upload_<32hex>/App.app"`). `.` parts and `./`
 * are dropped; `..`, a backslash (the phone is a Mac, so it is never a separator there) or any other
 * place is refused, so no other build's leftovers are installed.
 */
function placedAppBundle(placed: { root: string; app: string | null }, folder: string, bundleName: string): string {
  const { root, app } = placed;
  const partsOf = (value: string): string[] => value.split("/").filter((part) => part && part !== ".");
  if (!app || !partsOf(app).length) throw new CloudPhoneError("The cloud iPhone couldn't find the app in what was uploaded.", "fetch_failed");
  const elsewhere = () => new CloudPhoneError(`The cloud iPhone unpacked the app somewhere ${BRAND.NAME} doesn't expect, so it wasn't installed.`, "fetch_failed");
  if (/\\/.test(root) || /\\/.test(app) || root.includes("\0") || app.includes("\0")) throw elsewhere();
  const rootParts = partsOf(root);
  const appParts = partsOf(app);
  if (!rootParts.length || rootParts.includes("..") || appParts.includes("..")) throw elsewhere();
  const allowedFolders = nomacUnpackFolders(folder);
  const isAbsoluteRoot = root.startsWith("/");
  let parts: string[];
  if (isAbsoluteRoot) {
    if (!allowedFolders.has(rootParts[rootParts.length - 1] ?? "")) throw elsewhere();
    parts = app.startsWith("/") ? appParts : [...rootParts, ...appParts];
    if (parts.length !== rootParts.length + 1 || !rootParts.every((part, index) => parts[index] === part)) throw elsewhere();
  } else {
    if (app.startsWith("/") || rootParts.length !== 1 || !allowedFolders.has(rootParts[0]!)) throw elsewhere();
    if (appParts.length === 2 && appParts[0] === rootParts[0]) {
      parts = appParts;
    } else if (appParts.length === 1) {
      parts = [rootParts[0]!, appParts[0]!];
    } else {
      throw elsewhere();
    }
  }
  const last = parts[parts.length - 1]!;
  // A Mac may answer a name decomposed (NFD) that this machine spelled composed: the same name.
  if (!/\.app$/i.test(last) || last.normalize("NFC") !== bundleName.normalize("NFC")) {
    throw new CloudPhoneError(`The cloud iPhone found ${last} instead of ${bundleName}, so it wasn't installed.`, "fetch_failed");
  }
  return isAbsoluteRoot ? `/${parts.join("/")}` : parts.join("/");
}

/** That folder in the phone's unpacked copy. */
const onPhone = (uploadedRoot: string, sub: string | undefined): string => (sub ? `${uploadedRoot}/${sub.replace(/\\/g, "/")}` : uploadedRoot);

/**
 * Packs a single verified in-memory file into a deterministic POSIX ustar `.tar.gz`
 * archive without spawning `tar` or re-reading from disk (zero TOCTOU, full Windows parity).
 */
function packSingleFileTarGz(filename: string, bytes: Buffer): Buffer {
  const nameBytes = Buffer.from(filename, "utf8");
  if (nameBytes.length === 0 || nameBytes.length > 99 || filename.includes("/") || filename.includes("\\") || filename.includes("\0")) {
    throw new CloudPhoneError("StoreKit filename is not valid for upload.", "bad_request");
  }
  const header = Buffer.alloc(512, 0);
  nameBytes.copy(header, 0);
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${bytes.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i]!;
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  const pad = (512 - (bytes.length % 512)) % 512;
  const tar = Buffer.concat([header, bytes, Buffer.alloc(pad + 1024, 0)]);
  return gzipSync(tar);
}

type ShouldStop = () => boolean | Promise<boolean>;

/** How long a call waits for a phone that is busy: `busyWaitMs` (0: not at all), and never past `by`. */
type BusyWait = CloudPhoneCallGuard & { busyWaitMs?: number; by?: number; shouldStop?: ShouldStop };

export function createNomacDriver(ctx: CloudPhoneDriverContext): CloudPhoneDriver {
  const { fetcher } = ctx;

  /**
   * One request to the phone, answered. The phone runs a few calls at a time and refuses the next with `phone_busy`,
   * before it starts: asked again for up to a minute (`busyWaitMs`), and never past the caller's own end (`by`).
   * Passed on, a status question refused once ended a build that ran.
   */
  async function send(url: string, init: RequestInit, wait: BusyWait = {}): Promise<NomacAnswer> {
    const by = Math.min(Date.now() + (wait.busyWaitMs ?? PHONE_BUSY_WAIT_MS), wait.by ?? Number.POSITIVE_INFINITY);
    for (;;) {
      wait.check?.();
      const remaining = wait.deadlineMs === undefined ? 90_000 : Math.ceil(wait.deadlineMs - Date.now());
      if (remaining <= 0) throw new CloudPhoneError("Reading the screen timed out.", "tool_timeout");
      const response = await fetcher(url, { ...init, signal: AbortSignal.timeout(Math.min(90_000, remaining)), redirect: "error" });
      const parsed = await response.json().catch(() => null) as unknown;
      const answer: NomacAnswer = { status: response.status, body: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null };
      if (!isPhoneBusy(answer) || await wait.shouldStop?.() || Date.now() + CALL_POLL_MS > by) return answer;
      await sleep(wait.deadlineMs === undefined ? CALL_POLL_MS : Math.min(CALL_POLL_MS, Math.max(0, wait.deadlineMs - Date.now())));
      if (wait.shouldStop && (await wait.shouldStop() || Date.now() >= by)) return answer;
    }
  }

  /** One call to the phone's NoMac session. A POST that must run once passes an `idempotencyKey` (`newKey()`, or one its retries share). */
  async function nomac(phone: CloudPhoneHeld, method: string, route: string, body?: unknown, idempotencyKey?: string, wait?: BusyWait): Promise<NomacAnswer> {
    if (phone.provider !== "nomac") throw new CloudPhoneError("This cloud iPhone takes its calls another way.", "wrong_provider");
    return await send(`${phone.apiBase}/sessions/${encodeURIComponent(phone.phoneId)}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${phone.token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, wait);
  }

  /** The phone's own state, asked once: a phone that is busy is on, and that is the answer. */
  const readPhone = async (phone: CloudPhoneHeld, guard?: CloudPhoneCallGuard): Promise<CloudPhoneRead> => readOf(await nomac(phone, "GET", "", undefined, undefined, { busyWaitMs: 0, ...guard }));

  const newKey = (): string => `ade-${randomUUID()}`;

  /**
   * Sends the parts of a project, a few at a time. A part that answers false, or fails, stops the ones after it, and
   * nothing is on its way any more when this ends. That the phone is gone counts most: a fresh one is tried then.
   */
  async function sendParts(count: number, sendPart: (index: number) => Promise<boolean>): Promise<void> {
    let next = 0;
    let stopped = false;
    const errors: unknown[] = [];
    const sender = async () => {
      while (next < count && !stopped) {
        try {
          if (!await sendPart(next++)) stopped = true;
        } catch (error) {
          stopped = true;
          errors.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(SYNC_CALLS_AT_ONCE, count) }, sender));
    if (errors.length) throw errors.find((error) => error instanceof CloudPhoneGoneError) ?? errors[0];
  }

  /** Sends a packed file to the link that the phone gave, streamed from disk with its length: up to 2 GB is never held in memory. */
  async function putPacked(uploadUrl: string, packed: { file: string; size: number }, what: string): Promise<void> {
    const file = fs.createReadStream(packed.file);
    try {
      const put = await fetcher(uploadUrl, {
        method: "PUT",
        headers: { "content-length": String(packed.size) },
        body: Readable.toWeb(file) as unknown as BodyInit,
        duplex: "half",
        signal: AbortSignal.timeout(30 * 60_000),
      } as RequestInit);
      if (!put.ok) throw new CloudPhoneError(`Uploading ${what} failed (${put.status}).`, "upload_failed");
    } finally {
      // Windows removes no file that is still open.
      file.destroy();
    }
  }

  /**
   * Whether a refusal means that the phone ended. A 409 alone doesn't say: a phone that runs answers it too when it
   * can't take the call now, so its own state decides. Read as ended, that phone was "started again" and refused the
   * same call once more, and the person read that it had ended.
   */
  async function isGone(phone: CloudPhoneHeld, answer: NomacAnswer, guard?: CloudPhoneCallGuard): Promise<boolean> {
    let gone = PHONE_GONE.has(answer.status) || isPhoneStoppingAnswer(answer);
    if (!gone && answer.status === 409) {
      const read = await readPhone(phone, guard).catch((error: unknown) => {
        if (error instanceof CloudPhoneError && error.code === "phone_stopped") throw error;
        return null;
      });
      gone = read?.state === "gone" || read?.state === "ended";
    }
    if (gone) ctx.logger?.info?.("cloud_phone.gone", { status: answer.status, code: errorCodeOf(answer) });
    return gone;
  }

  /**
   * Jobs already observed in a terminal state (completed, failed, cancelled, or 404),
   * scoped by `${phone.phoneId}\0${job}` so a fresh phone reusing a job id is never masked.
   * Guarantees we never send another `job_status` poll for a finished job (v0.19.4 penalty).
   */
  const finishedJobs = new Set<string>();
  const finishedJobKey = (phone: CloudPhoneHeld, job: string): string => `${phone.phoneId}\0${job}`;
  const isJobFinished = (phone: CloudPhoneHeld, job: string): boolean => finishedJobs.has(finishedJobKey(phone, job));
  function markJobFinished(phone: CloudPhoneHeld, job: string): void {
    finishedJobs.add(finishedJobKey(phone, job));
    if (finishedJobs.size > FINISHED_JOBS_CAP) {
      const oldest = finishedJobs.values().next().value;
      if (oldest !== undefined) finishedJobs.delete(oldest);
    }
  }

  function failureOf(answer: NomacAnswer, doing: string): CloudPhoneError {
    const error = answer.body?.error as { code?: unknown; message?: unknown } | string | undefined;
    const code = errorCodeOf(answer);
    const message = typeof answer.body?.message === "string"
      ? answer.body.message
      : typeof error === "object" && typeof error?.message === "string" ? error.message : null;
    // The answer's keys (never its values): a 200 with no result says what NoMac sent instead.
    ctx.logger?.warn?.("cloud_phone.call_failed", { doing, status: answer.status, code, bodyKeys: answer.body ? Object.keys(answer.body).slice(0, 12) : null });
    return new CloudPhoneError(message ? `${doing}: ${message}` : `${doing} failed (${code}).`, code);
  }

  /** A tool call NoMac held past 45 s answers `running` with its id: read it back until it ends, within `by`. */
  async function calledThrough(phone: CloudPhoneHeld, first: NomacAnswer, doing: string, by: number, shouldStop?: ShouldStop, readGuard?: CloudPhoneCallGuard): Promise<NomacAnswer> {
    let answer = first;
    while ((answer.status === 200 || answer.status === 202) && answer.body?.state === "running" && typeof answer.body.id === "string") {
      if (await shouldStop?.()) return answer;
      // A call finishing in the last interval may carry the only copy of the job ID.
      const remaining = by - Date.now();
      if (remaining <= 0) throw new CloudPhoneError(`${doing} is still running at its time limit.`, "tool_timeout");
      await sleep(Math.min(CALL_POLL_MS, remaining));
      if (await shouldStop?.()) return answer;
      answer = await nomac(phone, "GET", `/calls/${encodeURIComponent(answer.body.id)}`, undefined, undefined, { by, shouldStop, ...readGuard });
    }
    return answer;
  }

  // Only retry the status question. Reuse its key so a lost response can
  // be read back without resubmitting the build or test command.
  async function readJobStatus(
    phone: CloudPhoneHeld, jobId: string, doing: string, by: number, shouldStop: ShouldStop,
  ): Promise<NomacAnswer> {
    const key = newKey();
    const ask = () => nomac(phone, "POST", "/tools/job_status", { job_id: jobId }, key, { by, shouldStop });
    let answer = await ask();
    for (const delay of JOB_STATUS_RETRY_DELAYS_MS) {
      if (!isOutcomeUnknown(answer) || await shouldStop() || Date.now() + delay >= by) break;
      await sleep(delay);
      if (await shouldStop() || Date.now() >= by) break;
      answer = await ask();
    }
    return calledThrough(phone, answer, doing, by, shouldStop);
  }

  /**
   * The build or test this brain runs on each phone: one at a time. One left
   * running kept the account's build folder busy, so the next build (even on a
   * fresh phone) started from an empty folder: a new build or a stop cancels it
   * first. A build takes the phone's slot before its upload and request (two
   * chats share the account's phone), so two at once never both run and one
   * of them untracked: the newer waits for the older's job id, cancels it,
   * then goes.
   */
  type BuildSlot = {
    job: string | null;
    jobKnown: Promise<void>;
    known: () => void;
    cancelling: Promise<boolean> | null;
    /** Still uploading: no request has gone out yet. */
    uploading: boolean;
    /** No more submissions. An already accepted request still needs its job id for cancellation. */
    stopped: boolean;
  };
  const buildSlots = new Map<string, BuildSlot>();
  /** Serialize claims per phone. Stop invalidates all claims already waiting for its slot. */
  const buildClaims = new Map<string, { tail: Promise<void>; generation: number }>();

  /**
   * Cancels the slot's job; one that went through frees the slot in the same
   * step, so its follower (waiting on this) reads it replaced, never the
   * cancel's own answer as the build's.
   */
  function cancelSlot(phone: CloudPhoneHeld, slot: BuildSlot, job: string): Promise<boolean> {
    slot.cancelling ??= cancelJob(phone, job).then((cancelled) => {
      slot.cancelling = null;
      if (cancelled && buildSlots.get(phone.phoneId) === slot) buildSlots.delete(phone.phoneId);
      return cancelled;
    });
    return slot.cancelling;
  }

  async function claimBuild(phone: CloudPhoneHeld, name: string): Promise<BuildSlot> {
    const id = phone.phoneId;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const queue = buildClaims.get(id) ?? { tail: Promise.resolve(), generation: 0 };
    const { tail: before, generation } = queue;
    queue.tail = turn;
    buildClaims.set(id, queue);
    try {
      await before;
      for (;;) {
        if (queue.generation !== generation) throw new CloudPhoneError("The queued build was stopped before it started.", "job_cancelled");
        const current = buildSlots.get(id);
        if (!current) break;
        // Prevent a first submission or busy retry, but wait for an outstanding request's job id.
        if (!current.job) {
          current.stopped = true;
          await current.jobKnown;
          continue;
        }
        const cancelled = await cancelSlot(phone, current, current.job);
        ctx.logger?.info?.("cloud_phone.previous_job_cancelled", { tool: name, cancelled });
        // Cancelled, or ended on its own meanwhile: its slot is free.
        if (buildSlots.get(id) !== current) continue;
        // The cancel failed: the phone may be gone (a fresh one is tried), or the job may have ended.
        const left = await jobLeft(phone, current.job);
        if (buildSlots.get(id) !== current) continue;
        if (left !== "running") {
          buildSlots.delete(id);
          if (left === "gone") throw new CloudPhoneGoneError();
          continue;
        }
        // A build whose cancel failed keeps its slot (and stays stoppable), and this one waits.
        throw new CloudPhoneError("The phone's previous build is still running and could not be stopped. Try again in a moment, or stop the phone.", "build_busy");
      }
      let known!: () => void;
      const jobKnown = new Promise<void>((resolve) => { known = resolve; });
      const slot: BuildSlot = { job: null, jobKnown, known, cancelling: null, uploading: false, stopped: false };
      buildSlots.set(id, slot);
      return slot;
    } finally {
      release();
      if (queue.tail === turn) buildClaims.delete(id);
    }
  }

  async function cancelJob(phone: CloudPhoneHeld, job: string): Promise<boolean> {
    if (isJobFinished(phone, job)) return true;
    try {
      const by = Date.now() + 60_000;
      const first = await nomac(phone, "POST", "/tools/job_cancel", { job_id: job }, newKey(), { by });
      const answer = await calledThrough(phone, first, "Stopping the job", by);
      // HTTP success alone can be a tool refusal or an unfinished cancellation.
      if (answer.status !== 200 || !answer.body?.result || answer.body.state === "running") return false;
      const receipt = answer.body.result as { isError?: unknown; state?: unknown; status?: unknown };
      const jobRecord = answer.body.job && typeof answer.body.job === "object" ? answer.body.job as Record<string, unknown> : undefined;
      const allStates = statesOf(answer.body.state, answer.body.status, receipt.state, receipt.status, jobRecord?.state, jobRecord?.status);
      if (receipt.isError === true || allStates.some((state) => state === "failed" || state === "error" || RUNNING_JOB_STATES.has(state))) return false;
      const result = answerOf(answer.body);
      const hint = jobHintOf(result.text);
      if (hint.again || hint.jobIds.includes(job)) return false;
      const confirmation = /^(?:job(?: ([A-Za-z0-9_.:-]+))? )?(?:cancelled|canceled|stopped)\b/i.exec(result.text.trim());
      if (confirmation?.[1] && confirmation[1] !== job) return false;
      const cancelledState = allStates.some((state) => CANCELLED_JOB_STATES.has(state));
      const receiptOk = statesOf(receipt.status).includes("ok");
      if (!receiptOk && !cancelledState && !confirmation) return false;
      markJobFinished(phone, job);
      return true;
    } catch (error) {
      ctx.logger?.warn?.("cloud_phone.job_cancel_failed", {
        code: error instanceof CloudPhoneError ? error.code : undefined,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      });
      return false;
    }
  }

  // A refused status call describes the request, not the job. Only the job's own end frees its slot.
  function jobEnded(body: Record<string, unknown>, result: CloudPhoneToolAnswer, job: string): boolean {
    // A tool error can supply synthetic text or mask a still-running job.
    const record = body.job && typeof body.job === "object" ? body.job as Record<string, unknown> : undefined;
    const explicit = statesOf(record?.state, record?.status);
    if (explicit.some((state) => RUNNING_JOB_STATES.has(state))) return false;
    if (explicit.some((state) => TERMINAL_JOB_STATES.has(state))) return true;
    const receipt = body.result as { isError?: unknown; state?: unknown; status?: unknown };
    const states = statesOf(receipt.state, receipt.status);
    if (states.some((state) => RUNNING_JOB_STATES.has(state))) return false;
    const call = statesOf(body.state, body.status);
    const statusCallError = states.includes("error") || call.includes("error");
    // A terminal build failure supersedes stale polling instructions. A completed
    // status call alone ("done") says nothing about the job.
    if (!statusCallError && (
      states.some((state) => TERMINAL_JOB_STATES.has(state) && (receipt.isError !== true || state !== "done"))
      || call.some((state) => state !== "done" && TERMINAL_JOB_STATES.has(state))
    )) return true;
    const hint = jobHintOf(result.text);
    if (hint.again || hint.jobIds.includes(job)) return false;
    if (tailLinesOf(result.text).some((line) => TERMINAL_JOB_TEXT.test(line))) return true;
    // Legacy jobs finish with just the tool's output (including MCP isError build failures) and no status error or polling hint.
    return !statusCallError && result.text.trim().length > 0;
  }

  /**
   * After a cancel failed: whether the phone is gone, the job ended, or it
   * may still run. Never polls a job already recorded in `finishedJobs`.
   */
  async function jobLeft(phone: CloudPhoneHeld, job: string): Promise<"running" | "ended" | "gone"> {
    if (isJobFinished(phone, job)) return "ended";
    try {
      const read = await readPhone(phone);
      if (read.state === "gone" || read.state === "ended") return "gone";
      const by = Date.now() + 60_000;
      const shouldStop = () => isJobFinished(phone, job);
      if (shouldStop()) return "ended";
      const answer = await readJobStatus(phone, job, "Reading the previous build", by, shouldStop);
      if (shouldStop()) return "ended";
      if (answer.status === 404 || answer.status === 410) {
        markJobFinished(phone, job);
        return "ended";
      }
      if (answer.status !== 200 || !answer.body?.result) return "running";
      if (!jobEnded(answer.body, answerOf(answer.body, job), job)) return "running";
      markJobFinished(phone, job);
      return "ended";
    } catch (error) {
      ctx.logger?.warn?.("cloud_phone.previous_job_unread", { error: error instanceof Error ? error.message : String(error) });
      return "running";
    }
  }

  /** The account's saved states for this phone's model and label (NoMac's `state` `list`), newest first. */
  async function listStates(phone: CloudPhoneHeld): Promise<Array<Record<string, unknown>>> {
    const listed = await nomac(phone, "POST", "/state", { action: "list" }, newKey());
    if (listed.status !== 200) throw failureOf(listed, "Listing saved states");
    return (Array.isArray(listed.body?.states) ? listed.body.states : []) as Array<Record<string, unknown>>;
  }

  /** When the saved state `name` was last saved (ms), or null when the list has none by that name. Throws when the list fails. */
  async function stateSavedAt(phone: CloudPhoneHeld, name: string): Promise<number | null> {
    const states = await listStates(phone);
    const times = states.filter((state) => state.name === name).map((state) => {
      const raw = state.saved_at;
      return typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : typeof raw === "string" ? Date.parse(raw) : NaN;
    }).filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
  }

  /** The newest progress line of a job's answer, without the hint to call job_status again. */
  const progressLines = (text: string): string[] =>
    text.split("\n").map((line) => line.trim()).filter((line) => line && !/job_status|job_cancel|^Next:/i.test(line));
  const progressLine = (text: string): string | null => progressLines(text).at(-1)?.slice(0, 200) ?? null;

  /**
   * Runs one of the phone's tools to its end: a call past 45 s is read back, a
   * build past 40 s is followed as a job. A phone that ended before the first
   * call answers `CloudPhoneGoneError`, and the service tries a fresh one.
   * `args` may be made once the build holds the phone (its upload), so a
   * build that waits, or is refused, never replaces a running build's files.
   */
  async function tool(
    phone: CloudPhoneHeld,
    name: string,
    args: Record<string, unknown> | (() => Promise<Record<string, unknown>>),
    doing: string,
    guard?: CloudPhoneCallGuard,
  ): Promise<CloudPhoneToolAnswer> {
    // A build holds the phone's slot from before its upload until it ends (or a newer build or a stop takes it).
    const slot = BUILD_JOB_TOOLS.has(name) ? await claimBuild(phone, name) : null;
    const replaced = (): boolean => !!slot && buildSlots.get(phone.phoneId) !== slot;
    const stoppedBeforeStart = () => new CloudPhoneError(`${doing} was stopped before it started: a newer build or a stop replaced it.`, "job_cancelled");
    let job: string | null = null;
    let reported = false;
    try {
      if (slot) slot.uploading = true;
      const body = typeof args === "function" ? await args() : args;
      if (slot) slot.uploading = false;
      // A busy refusal starts nothing. Check again at each submission, never on readback of an accepted call.
      const beforeSend = () => {
        if (slot?.stopped) throw stoppedBeforeStart();
        guard?.check?.();
      };
      // Its limits run from its own request: waiting for an older build to stop doesn't count.
      const by = guard?.deadlineMs ?? Date.now() + TOOL_WAIT_MS;
      let answer = await nomac(phone, "POST", `/tools/${name}`, body, newKey(), { ...guard, check: beforeSend });
      if (await isGone(phone, answer, guard)) throw new CloudPhoneGoneError();
      const commandAccepted = answer.status === 200 || answer.status === 202;
      if (commandAccepted) ctx.touched(phone);
      answer = await calledThrough(phone, answer, doing, by, undefined, name === "ui_look" ? guard : undefined);
      // Once the initial POST /tools/<name> was accepted (200 or 202), ANY subsequent phone-loss or stopping response
      // (including `/calls/<id>` returning `phone_stopping`) must NOT trigger replay via CloudPhoneGoneError (#27).
      if (commandAccepted && await isGone(phone, answer, name === "ui_look" ? guard : undefined)) {
        throw new CloudPhoneError(`${doing} was interrupted because the cloud iPhone stopped while the command was running.`, "phone_ended");
      }
      if (answer.status !== 200 || !answer.body?.result) throw failureOf(answer, doing);
      let result = answerOf(answer.body);
      const initialClassified = classifyNomacJobBody(answer.body, result.text);
      // Never follow a job_id hint after a terminal failure/completion has already been established (#28).
      job = !result.failed && !initialClassified.terminalState && JOB_TOOLS.has(name) ? jobHintOf(result.text).jobIds.at(-1) ?? null : null;
      // One deadline from the call's start (`by` is that start plus the call's wait).
      const jobBy = by - TOOL_WAIT_MS + JOB_WAIT_MS;
      const startedAt = Date.now();
      let logLink: string | null = null;
      let lastReportedLine: string | null | undefined = undefined;
      let lastReportedLogLink: string | null | undefined = undefined;
      const report = (text: string) => {
        logLink = text.match(FILE_LINK)?.at(-1) ?? logLink;
        const line = progressLine(text);
        if (reported && line === lastReportedLine && logLink === lastReportedLogLink) return;
        reported = true;
        lastReportedLine = line;
        lastReportedLogLink = logLink;
        ctx.buildProgress?.(phone, { tool: name, startedAt, line, logLink });
      };
      if (slot) {
        slot.job = job;
        slot.known();
      }
      if (job && slot) report(result.text);
      // A failed cancel leaves this job running. Resume the same read in that case.
      const checkCancellation = async () => {
        while (slot?.cancelling) await slot.cancelling;
        if (replaced()) throw new CloudPhoneError(`${doing} was stopped: a newer build or a stop replaced it.`, "job_cancelled");
      };
      let jobPollAttempt = 0;
      while (job) {
        await checkCancellation();
        // v0.19.4 discipline: never re-poll a job already known to be finished on this phone.
        if (isJobFinished(phone, job)) {
          job = null;
          if (slot) slot.job = null;
          break;
        }
        if (Date.now() >= jobBy) {
          // Stopping the wait alone left the build running on the phone, and the
          // next build there queued behind it until it timed out too: cancel it.
          const cancelled = await cancelJob(phone, job);
          if (cancelled) job = null;
          ctx.logger?.warn?.("cloud_phone.job_timed_out", { tool: name, cancelled });
          // What the build last said it was doing, so a slow build says where it was.
          const lastLines = progressLines(result.text).slice(-4);
          throw new CloudPhoneError(
            [
              `${doing} is still running after ${Math.round(JOB_WAIT_MS / 60_000)} minutes${cancelled ? ", so DAEX stopped it" : ""}. Build it on a Mac to see what is slow.`,
              ...(lastLines.length ? ["Its last progress:", ...lastLines] : []),
              ...(logLink ? [`Full build log (2 hours): ${logLink}`] : []),
            ].join("\n"),
            "tool_timeout",
          );
        }
        // job_status is a tool call too: one that runs past 45 s is read back like any other.
        const currentJob = job;
        const shouldStop = async () => {
          await checkCancellation();
          return isJobFinished(phone, currentJob);
        };
        const askedAt = Date.now();
        const next = await readJobStatus(phone, currentJob, doing, jobBy, shouldStop);
        // Cancelled while that read waited: its answer is the cancel's, not the build's.
        await checkCancellation();
        // Once a command was accepted and assigned a job ID, NEVER throw CloudPhoneGoneError on ANY
        // subsequent phone-loss/stopping/404/409/410 response so `withPhone` never replays an already-accepted
        // side-effecting command on a fresh phone (#27).
        if (isPhoneStoppingAnswer(next)) {
          markJobFinished(phone, currentJob);
          job = null;
          if (slot && slot.job === currentJob) slot.job = null;
          throw new CloudPhoneError(`${doing} was interrupted because the cloud iPhone stopped while the job was running.`, "phone_ended");
        }
        if (next.status === 404 || next.status === 410) {
          markJobFinished(phone, currentJob);
          job = null;
          if (slot && slot.job === currentJob) slot.job = null;
          throw failureOf(next, doing);
        }
        if (next.status !== 200 || !next.body?.result) {
          throw failureOf(next, doing);
        }
        ctx.touched(phone);
        result = answerOf(next.body, currentJob);
        if (isNomacJobStillRunning(next, result, currentJob)) {
          if (slot) report(result.text);
          // NoMac holds this question while the job works. One that waits its turn is answered at once: not asked without a pause.
          const pause = pollStepMs(CALL_POLL_STEPS_MS, jobPollAttempt++) - (Date.now() - askedAt);
          if (pause > 0) await sleep(pause);
        } else if (!jobEnded(next.body, result, currentJob)) {
          // End this caller's wait, but leave the job for cancellation in finally.
          if (!result.failed) throw failureOf(next, doing);
          break;
        } else {
          markJobFinished(phone, currentJob);
          job = null;
          if (slot && slot.job === currentJob) slot.job = null;
        }
      }
      return { ...result, text: withAdeToolNames(result.text) };
    } catch (error) {
      // Recovery would resubmit the superseded upload or build and cancel its replacement.
      if (slot?.stopped && error instanceof CloudPhoneGoneError) throw stoppedBeforeStart();
      throw error;
    } finally {
      if (slot) {
        // Ended before it named a job (a failed or a quick call): a build waiting for it goes.
        slot.known();
        // Finished: only this build's slot goes, never a newer one's. Left while still
        // running (a read back that failed or ran past the deadline): nobody follows it
        // any more, so cancel it, or it holds the phone and the build folder. A cancel
        // that failed keeps the slot, so a stop or the next build tries again.
        if (!replaced()) {
          if (job && slot.job === job) {
            const cancelled = await cancelSlot(phone, slot, job);
            ctx.logger?.warn?.("cloud_phone.job_abandoned", { tool: name, cancelled });
          } else {
            buildSlots.delete(phone.phoneId);
          }
        }
        // A newer build's progress stays.
        const now = buildSlots.get(phone.phoneId);
        if (reported && (now === slot || !now?.job)) ctx.buildProgress?.(phone, null);
      } else if (job) {
        // Another tool's job (an install) left running: cancelled the same way.
        const cancelled = await cancelJob(phone, job);
        ctx.logger?.warn?.("cloud_phone.job_abandoned", { tool: name, cancelled });
      }
    }
  }

  /** Uploads a raw binary chunk to NoMac's inline blob sync endpoint (`PUT /sync/blobs/:sum`). */
  async function nomacPutBlob(phone: CloudPhoneHeld, sum: string, totalSize: number, offset: number, chunk: Buffer): Promise<NomacAnswer> {
    if (phone.provider !== "nomac") throw new CloudPhoneError("This cloud iPhone takes its calls another way.", "wrong_provider");
    return await send(`${phone.apiBase}/sessions/${encodeURIComponent(phone.phoneId)}/sync/blobs/${encodeURIComponent(sum)}?size=${totalSize}&offset=${offset}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${phone.token}`,
        accept: "application/json",
        "content-type": "application/octet-stream",
        "content-length": String(chunk.length),
      },
      body: new Uint8Array(chunk),
    });
  }

  /**
   * Fast Path A: `/sync/git` when `root` is on a clean pushed commit at a
   * public GitHub/GitLab/Bitbucket remote (zero archive upload). The phone
   * checks out the whole commit, so the whole project is compared, never a
   * narrowed list, and its workspace is the checkout's own. Returns the
   * workspace root on success, or null to fall back cleanly (e.g. private repo
   * or checkout became dirty/moved during phone boot).
   */
  async function tryGitSync(phone: CloudPhoneHeld, root: string, prefetch?: CloudPhoneNomacPrefetch): Promise<string | null> {
    let remote: { url: string; ref: string } | null;
    if (prefetch) {
      const prefetched = await prefetch.gitRemote();
      if (!prefetched) {
        remote = null;
      } else {
        // Validate prefetched snapshot against live checkout right after phone boot.
        const fresh = await detectCleanGitRemote(root);
        if (fresh && fresh.url === prefetched.url && fresh.ref === prefetched.ref) {
          remote = prefetched;
        } else {
          ctx.logger?.info?.("cloud_phone.nomac_sync_git_prefetch_stale", { ref: prefetched.ref.slice(0, 12) });
          remote = null;
        }
      }
    } else {
      remote = await detectCleanGitRemote(root);
    }
    if (!remote) return null;
    const answer = await nomac(phone, "POST", "/sync/git", { url: remote.url, ref: remote.ref }, newKey()).catch((error: unknown) => {
      ctx.logger?.warn?.("cloud_phone.nomac_sync_git_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    });
    if (!answer) return null;
    // Older hosts without `/sync/git` answer 404/405/501: fall back cleanly instead of treating the phone as gone.
    if (answer.status === 404 || answer.status === 405 || answer.status === 501) return null;
    if (await isGone(phone, answer)) throw new CloudPhoneGoneError();
    if (answer.status === 200 && typeof answer.body?.root === "string" && answer.body.root) {
      ctx.logger?.info?.("cloud_phone.nomac_sync_git", { ref: remote.ref.slice(0, 12) });
      return answer.body.root;
    }
    return null;
  }

  /**
   * Fast Path B: NoMac incremental manifest/delta sync (`POST /sync` manifest ->
   * pack & upload ONLY changed/missing files -> `POST /sync` place). Avoids
   * packing & uploading full project tarballs on repeat `app_run` / `tests_run`.
   * Returns workspace root on success, or null (unsupported, or a file changed meanwhile) so caller falls back.
   */
  async function tryDeltaSync(phone: CloudPhoneHeld, root: string, input: CloudPhoneRunInput): Promise<string | null> {
    const { scopedSync, nomacPrefetch: prefetch } = input;
    let plan: Awaited<ReturnType<typeof prepareNomacDeltaSync>> | null = null;
    if (prefetch) {
      const prefetched = await prefetch.deltaPlan();
      if (prefetched) {
        const fresh = prefetched.validateFresh
          ? await prefetched.validateFresh().catch(() => false)
          : false;
        if (fresh) {
          plan = prefetched;
        } else {
          ctx.logger?.info?.("cloud_phone.nomac_sync_delta_prefetch_stale", { files: prefetched.entries.length });
        }
      }
    }
    if (!plan) {
      plan = await prepareNomacDeltaSync(root, undefined, undefined, scopedSync).catch((error: unknown) => {
        ctx.logger?.warn?.("cloud_phone.nomac_sync_delta_prepare_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
    }
    if (!plan) return null;
    let pageByteLimit = SYNC_PAGE_BYTES;
    let syncId = "";
    let answered: string[][] = [];
    let synced = false;
    while (!synced) {
      const book = pageManifestEntries(plan.entries, pageByteLimit);
      if (book.length > SYNC_MAX_PAGES) return null;
      syncId = `daex-${randomBytes(16).toString("hex")}`;
      answered = new Array<string[]>(book.length);
      let unsupported = false;
      let payloadTooLarge = false;
      await sendParts(book.length, async (page) => {
        const pageEntries = book[page]!;
        const answer = await nomac(phone, "POST", "/sync", {
          op: "manifest",
          sync: syncId,
          project: plan.projectId,
          page,
          pages: book.length,
          entries: pageEntries,
        });
        // Older hosts without `/sync` manifest answer 404/405/501: fall back cleanly to full archive upload.
        if (answer.status === 404 || answer.status === 405 || answer.status === 501) {
          unsupported = true;
          return false;
        }
        if (answer.status === 413) {
          payloadTooLarge = true;
          return false;
        }
        if (await isGone(phone, answer)) throw new CloudPhoneGoneError();
        if (answer.status !== 200) throw failureOf(answer, "Syncing the project manifest");
        const listed = new Set(pageEntries.map((entry) => entry.path));
        const missingList = Array.isArray(answer.body?.missing) ? answer.body.missing : [];
        answered[page] = missingList.filter((item): item is string => typeof item === "string" && listed.has(item));
        return true;
      });
      if (unsupported) return null;
      if (payloadTooLarge) {
        if (pageByteLimit <= SYNC_MIN_PAGE_BYTES) return null;
        pageByteLimit = Math.max(SYNC_MIN_PAGE_BYTES, Math.floor(pageByteLimit / 2));
        continue;
      }
      synced = true;
    }
    const missing = answered.flat();
    // An agent saved, or deleted, a file between the list and the upload. The archive packed before this call is whole: that one goes.
    const changedMeanwhile = (why: string): null => {
      ctx.logger?.info?.("cloud_phone.nomac_sync_delta_changed", { files: plan.entries.length, sent: missing.length, why: why.slice(0, 200) });
      return null;
    };
    let archive: unknown;
    if (missing.length > 0) {
      let subset: Awaited<ReturnType<typeof plan.packSubset>>;
      try {
        subset = await plan.packSubset(missing);
      } catch (error) {
        // Its code only: the words name the file.
        return changedMeanwhile(String((error as { code?: unknown } | null)?.code ?? "pack_failed"));
      }
      try {
        if (subset.size <= SYNC_INLINE_MAX) {
          const data = await fs.promises.readFile(subset.file);
          const offsets: number[] = [];
          for (let offset = 0; offset < data.length; offset += SYNC_INLINE_CHUNK) offsets.push(offset);
          await sendParts(offsets.length, async (index) => {
            const offset = offsets[index]!;
            const put = await nomacPutBlob(phone, subset.sha256, data.length, offset, data.subarray(offset, Math.min(offset + SYNC_INLINE_CHUNK, data.length)));
            if (await isGone(phone, put)) throw new CloudPhoneGoneError();
            if (put.status < 200 || put.status >= 300) throw failureOf(put, "Uploading changed project files");
            return true;
          });
          archive = { blob: subset.sha256 };
        } else {
          const link = await nomac(phone, "POST", "/sync/upload", { size: subset.size, sha256: subset.sha256 });
          if (await isGone(phone, link)) throw new CloudPhoneGoneError();
          const uploadUrl = link.body?.upload_url;
          if (link.status !== 200 || typeof uploadUrl !== "string" || !uploadUrl.startsWith("https://")) throw failureOf(link, "Uploading changed project files");
          await putPacked(uploadUrl, subset, "changed project files");
          archive = link.body?.archive ?? { sha256: subset.sha256 };
        }
      } finally {
        await removePackedFile(subset.file, ctx.logger, "cloud_phone.nomac_sync_delta_leftover");
      }
    }
    const deadline = Date.now() + 10 * 60_000;
    let placePoll = 0;
    for (;;) {
      const placed = await nomac(phone, "POST", "/sync", { op: "place", sync: syncId, ...(archive ? { archive } : {}) }, undefined, { by: deadline });
      if (await isGone(phone, placed)) throw new CloudPhoneGoneError();
      const why = whyOf(placed, placed.body?.state);
      if (why.startsWith("archive_incomplete")) return changedMeanwhile(why);
      if (placed.status !== 200) throw failureOf(placed, "Applying synced project files");
      if (placed.body?.state === "done" && typeof placed.body.root === "string") {
        ctx.logger?.info?.("cloud_phone.nomac_sync_delta", { files: plan.entries.length, sent: missing.length });
        input.synced = { files: plan.entries.length, bytes: plan.entries.reduce((sum, entry) => sum + entry.size, 0) };
        return placed.body.root;
      }
      if (placed.body?.state !== "running") throw new CloudPhoneError(`Syncing the project failed: ${why}.`, "fetch_failed");
      if (Date.now() >= deadline) throw new CloudPhoneError("Syncing the project took over 10 minutes.", "fetch_timeout");
      await sleep(pollStepMs(CALL_POLL_STEPS_MS, placePoll++));
    }
  }

  /** Syncs the project using `/sync/git` -> incremental delta sync -> lazy full tarball fallback. */
  async function syncProject(phone: CloudPhoneHeld, input: CloudPhoneRunInput): Promise<string> {
    if (input.root) {
      const gitRoot = await tryGitSync(phone, input.root, input.nomacPrefetch);
      input.checkedOut = gitRoot !== null;
      input.synced = undefined;
      if (gitRoot) return gitRoot;
      const deltaRoot = await tryDeltaSync(phone, input.root, input);
      if (deltaRoot) return deltaRoot;
    }
    return (await uploadPacked(phone, await resolvePackedProject(input.project), input.name, "the project")).root;
  }

  /** Uploads a packed archive with the closed link, then has the phone unpack it under `name`. */
  async function uploadPacked(phone: CloudPhoneHeld, packed: CloudPhonePacked, name: string, what: string): Promise<{ root: string; app: string | null }> {
    const link = await nomac(phone, "POST", "/sync/upload", { size: packed.size, sha256: packed.sha256 });
    if (await isGone(phone, link)) throw new CloudPhoneGoneError();
    const uploadUrl = link.body?.upload_url;
    if (link.status !== 200 || typeof uploadUrl !== "string" || !uploadUrl.startsWith("https://")) throw failureOf(link, `Uploading ${what}`);
    await putPacked(uploadUrl, packed, what);
    // The same content unpacked under another name is another fetch; a retry of this one keeps its key.
    const key = `ade-fetch-${createHash("sha256").update(`${packed.sha256}\0${name}`).digest("hex").slice(0, 32)}`;
    // By the clock, not by tries: each one can wait for a busy phone (`send`).
    const deadline = Date.now() + 10 * 60_000;
    let fetchPoll = 0;
    while (Date.now() < deadline) {
      const response = await nomac(phone, "POST", "/sync/fetch", { sha256: packed.sha256, name }, key, { by: deadline });
      const body = response.body;
      if (await isGone(phone, response)) throw new CloudPhoneGoneError();
      if (response.status !== 200) throw failureOf(response, `Unpacking ${what}`);
      const state = body?.state;
      // Only a finished fetch (or a server from before `state`) is read; one still going is polled, any other end failed.
      if ((state === undefined || state === "done") && typeof body?.root === "string") {
        return { root: body.root, app: typeof body.app === "string" ? body.app : null };
      }
      if (state !== undefined && state !== "running" && state !== "queued" && state !== "pending") {
        throw new CloudPhoneError(`Unpacking ${what} failed: ${whyOf(response, state === "done" ? "no folder answered" : state)}.`, "fetch_failed");
      }
      await sleep(pollStepMs(CALL_POLL_STEPS_MS, fetchPoll++));
    }
    throw new CloudPhoneError(`Unpacking ${what} took over 10 minutes.`, "fetch_timeout");
  }

  /** Uploads a verified `.storekit` file into its own content-addressed folder on NoMac and returns its POSIX path. */
  async function uploadStoreKitFile(phone: CloudPhoneHeld, file: VerifiedStoreKitFile): Promise<string> {
    // Use a fixed safe archive member name so long filenames (up to 120 chars on Revyl) or spaces
    // never collide with POSIX ustar's 100-byte name field or shell tokenization on NoMac.
    const memberName = "config.storekit";
    const archive = packSingleFileTarGz(memberName, file.bytes);
    const archiveSha = createHash("sha256").update(archive).digest("hex");
    const folder = `storekit-${archiveSha.slice(0, 32)}`;
    const link = await nomac(phone, "POST", "/sync/upload", { size: archive.length, sha256: archiveSha });
    if (await isGone(phone, link)) throw new CloudPhoneGoneError();
    const uploadUrl = link.body?.upload_url;
    if (link.status !== 200 || typeof uploadUrl !== "string" || !uploadUrl.startsWith("https://")) {
      throw failureOf(link, "Uploading the StoreKit configuration");
    }
    const put = await fetcher(uploadUrl, {
      method: "PUT",
      headers: { "content-length": String(archive.length) },
      body: new Uint8Array(archive),
      signal: AbortSignal.timeout(120_000),
      redirect: "error",
    });
    if (!put.ok) throw new CloudPhoneError(`Uploading the StoreKit configuration failed (${put.status}).`, "upload_failed");
    const key = `ade-fetch-${createHash("sha256").update(`${archiveSha}\0${folder}`).digest("hex").slice(0, 32)}`;
    const deadline = Date.now() + 2 * 60_000;
    let storekitPoll = 0;
    while (Date.now() < deadline) {
      const response = await nomac(phone, "POST", "/sync/fetch", { sha256: archiveSha, name: folder }, key, { by: deadline });
      const body = response.body;
      if (await isGone(phone, response)) throw new CloudPhoneGoneError();
      if (response.status !== 200) throw failureOf(response, "Unpacking the StoreKit configuration");
      const state = body?.state;
      // Only a finished fetch (or a server from before `state`) is read; one still going is polled, any other end failed.
      if ((state === undefined || state === "done") && typeof body?.root === "string") {
        const rawRoot = body.root;
        const rootParts = rawRoot.split("/").filter((part) => part && part !== ".");
        const isAbsoluteRoot = rawRoot.startsWith("/");
        const validRoot = !rawRoot.includes("\0")
          && !/\\/.test(rawRoot)
          && rootParts.length > 0
          && !rootParts.includes("..")
          && (isAbsoluteRoot ? nomacUnpackFolders(folder).has(rootParts[rootParts.length - 1] ?? "") : rootParts.length === 1 && nomacUnpackFolders(folder).has(rootParts[0]!));
        if (!validRoot) {
          throw new CloudPhoneError("The cloud iPhone returned an invalid path for the StoreKit configuration.", "fetch_failed");
        }
        return `${isAbsoluteRoot ? "/" : ""}${rootParts.join("/")}/${memberName}`;
      }
      if (state !== undefined && state !== "running" && state !== "queued" && state !== "pending") {
        throw new CloudPhoneError(
          `Unpacking the StoreKit configuration failed: ${whyOf(response, state === "done" ? "no folder answered" : state)}.`,
          "fetch_failed",
        );
      }
      await sleep(pollStepMs(CALL_POLL_STEPS_MS, storekitPoll++));
    }
    throw new CloudPhoneError("Unpacking the StoreKit configuration timed out.", "fetch_timeout");
  }

  /**
   * A failed build's or test run's full log, saved here at once: NoMac keeps
   * it only while the phone runs (after a stop the link answers `file_gone`).
   * The answer then names the saved file, which outlives the phone.
   */
  async function withSavedLog(answer: CloudPhoneToolAnswer, what: string): Promise<CloudPhoneToolAnswer> {
    if (!answer.failed) return answer;
    const link = answer.text.match(FILE_LINK)?.find((candidate) => /\.log/i.test(Buffer.from(candidate.split("/files/")[1]?.split(".")[0] ?? "", "base64url").toString("utf8")));
    if (!link) return answer;
    try {
      const bytes = await download(link, `${what} log`);
      // A private folder (0700) and a new file only: a shared temp folder may hold a planted path.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-cloud-log-"));
      const file = path.join(dir, `${what.replace(/\W+/g, "-")}-${Date.now()}.log`);
      fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
      return { ...answer, text: `${answer.text}\nFull log saved: ${file}` };
    } catch (error) {
      ctx.logger?.warn?.("cloud_phone.build_log_save_failed", { error: error instanceof Error ? error.message : String(error) });
      return answer;
    }
  }

  /** Downloads a file link the phone answered (7 days for screenshots and recordings). */
  async function download(link: string, what: string): Promise<Buffer> {
    const response = await fetcher(link, { signal: AbortSignal.timeout(5 * 60_000) });
    if (!response.ok) throw new CloudPhoneError(`Downloading the ${what} failed (${response.status}).`, "download_failed");
    return Buffer.from(await response.arrayBuffer());
  }

  return {
    async read(phone) {
      return await readPhone(phone);
    },

    async keepAlive(phone) {
      const answer = await nomac(phone, "POST", "/tools/ui_look", {}, newKey(), { busyWaitMs: 0 });
      // A busy phone is in use: that keeps it on too.
      if (answer.status === 200 || isPhoneBusy(answer)) return "alive";
      if (await isGone(phone, answer)) return "gone";
      throw failureOf(answer, "Keeping the cloud iPhone awake");
    },

    look(phone, input, guard) {
      return tool(phone, "ui_look", { ...(input.find ? { find: input.find } : {}), ...(input.screenshot ? { screenshot: true } : {}), ...(input.full ? { full: true } : {}) }, "Reading the screen", guard);
    },

    act(phone, steps, guard) {
      return tool(phone, "ui_act", { steps }, "Acting on the screen", guard);
    },

    async screenshot(phone) {
      const answer = await tool(phone, "ui_look", { screenshot_file: true }, "Taking a screenshot");
      const found = answer.links.find((candidate) => /\.png/i.test(Buffer.from(candidate.split("/files/")[1]?.split(".")[0] ?? "", "base64url").toString("utf8"))) ?? answer.links[0];
      if (!found) throw new CloudPhoneError("The cloud iPhone did not answer with a screenshot.", "no_screenshot");
      return { bytes: await download(found, "screenshot"), link: found };
    },

    async cancelRunningJob(phone) {
      const queue = buildClaims.get(phone.phoneId);
      if (queue) queue.generation += 1;
      const slot = buildSlots.get(phone.phoneId);
      if (!slot) return false;
      if (!slot.job) {
        slot.stopped = true;
        if (slot.uploading) return false;
        // A request may already be accepted. Wait for its job id, without retrying a busy refusal.
        await slot.jobKnown;
      }
      if (!slot.job || buildSlots.get(phone.phoneId) !== slot) return false;
      // Still followed (and cancelled when its follower gives up) unless the cancel went through.
      return cancelSlot(phone, slot, slot.job);
    },

    async run(phone, input) {
      // This phone's build takes Debug or Release only (its app_run says so after the
      // upload): refused before the upload, so a project's own configuration costs nothing.
      const refused = nomacConfigurationRefusal(input.configuration);
      if (refused) return textAnswer(refused, true);
      // Before the upload: env values this phone can't take cost no upload and no build.
      const env = input.env ? phoneEnv(input.env) : null;
      if (env && "refused" in env) return env.refused;
      return withSavedLog(await tool(phone, "app_run", async () => ({
        path: onPhone(await syncProject(phone, input), input.sub),
        ...(input.scheme ? { scheme: input.scheme } : {}),
        ...(input.configuration ? { configuration: input.configuration } : {}),
        ...(env ? { env: env.env } : {}),
        ...(input.clean ? { clean: true } : {}),
      }), "Building and running the app"), "build");
    },

    async install(phone, input) {
      // Its own folder, named by the app's contents: a reused `app` folder could still hold an earlier
      // build's files (the phone writes only what changed), and its search for a .app could install
      // that one instead. By contents, not by the archive (whose gzip header carries the time), so the
      // same app unpacks into the same folder again instead of a new copy each time. Read before and
      // right after the pack: an app rebuilt in between gets a folder of its archive's own instead.
      const before = await input.app.digest();
      const packed = await input.app.pack();
      const after = before ? await input.app.packedTarDigest() : null;
      const folder = nomacAppFolder(before && before === after ? before : packed.sha256);
      // A call stopped meanwhile (an Expo preview closed) sends nothing more: checked before each step.
      input.app.stillWanted?.();
      const placed = await uploadPacked(phone, packed, folder, "the app");
      const app = placedAppBundle(placed, folder, input.app.bundleName);
      const answer = await tool(phone, "app_control", { action: "install", app }, "Installing the app", { check: input.app.stillWanted });
      const installedId = bundleIdOf(answer.text);
      const expectedId = input.app.bundleId;
      if (!answer.failed && installedId && expectedId && installedId.toLowerCase() !== expectedId.toLowerCase()) {
        throw new CloudPhoneError(`The cloud iPhone installed ${installedId} instead of ${expectedId}.`, "fetch_failed");
      }
      return { answer, bundleId: expectedId ?? installedId };
    },

    async control(phone, input, guard) {
      // Saved states (NoMac's `POST /sessions/:id/state`): the phone's apps, their data,
      // keychain and permissions, kept by the account for its next phone.
      if (input.action === "list_states") {
        const states = await listStates(phone);
        if (!states.length) return textAnswer(`No saved states yet. ${BRAND.CLI} apple state save <name> keeps the phone's apps, their data and sign-ins.`, false);
        return textAnswer(states.slice(0, 50).map((state) => {
          const mb = typeof state.bytes === "number" ? ` · ${Math.round(state.bytes / 1e6)} MB` : "";
          return `${String(state.name ?? "?")} · saved ${String(state.saved_at ?? "?")}${mb}`;
        }).join("\n"), false);
      }
      if (input.action === "delete_state" || input.action === "save_state" || input.action === "restore_state") {
        const name = (input.value ?? "").trim();
        if (!STATE_NAME.test(name)) return textAnswer("Name the saved state: letters, digits, . _ or -, up to 64.", true);
        if (input.action === "delete_state") {
          const deleted = await nomac(phone, "POST", "/state", { action: "delete", name }, newKey());
          if (deleted.status !== 200) throw failureOf(deleted, "Deleting the saved state");
          return textAnswer(`Deleted the saved state "${name}": no phone restores it after this.`, false);
        }
        const action = input.action === "save_state" ? "save" : "restore";
        const doing = action === "save" ? "Saving the phone's state" : "Restoring the phone's state";
        const done = (): CloudPhoneToolAnswer => {
          ctx.touched(phone);
          return textAnswer(action === "save"
            ? `Saved the phone's apps, their data and sign-ins as "${name}". ${BRAND.CLI} apple state restore ${name} puts them back on a later phone.`
            : `Restored "${name}": the phone's apps, their data and sign-ins are back.`, false);
        };
        // One key for the whole call: a retry reaches the same save or restore, never a second one.
        const key = newKey();
        const startedAt = Date.now();
        const by = startedAt + (action === "restore" ? STATE_RESTORE_WAIT_MS : STATE_SAVE_WAIT_MS);
        // A save under a name already saved is done only once its time changes: the old
        // one, saved within the clocks' minute of slack, must not pass for the new one.
        // A list that fails is not "none saved": without the old time a re-save could pass for done.
        let savedBefore: number | null = null;
        if (action === "save") {
          let lastError: unknown = null;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
              savedBefore = await stateSavedAt(phone, name);
              lastError = null;
              break;
            } catch (error) {
              lastError = error;
              await sleep(pollStepMs(STATE_POLL_STEPS_MS, attempt));
            }
          }
          if (lastError) throw lastError;
        }
        const savedNow = async (): Promise<boolean> => {
          const at = await stateSavedAt(phone, name).catch(() => null);
          return at !== null && at !== savedBefore && at >= startedAt - 60_000;
        };
        let statePollAttempt = 0;
        for (;;) {
          // Under way, it answers `running` (with the state's id). A restore's answer, asked again with the
          // same key, turns done once the phone is back; a save's only replays `running`, so a save is read
          // from the list instead: done once its name shows with a save time from this call.
          const answer = await nomac(phone, "POST", "/state", { action, name }, key).catch(() => null);
          const body = answer?.body ?? null;
          const running = typeof body?.state === "string" && /^(running|restoring|saving|pending|starting|restarting)$/i.test(body.state);
          if (answer?.status === 200 && !running && !body?.error) return done();
          if (action === "save" && answer?.status === 200 && running && await savedNow()) return done();
          if (answer && answer.status >= 400 && answer.status < 500 && answer.status !== 409 && answer.status !== 425) throw failureOf(answer, doing);
          if (Date.now() >= by) {
            ctx.logger?.warn?.("cloud_phone.state_timed_out", { action, status: answer?.status ?? null, state: typeof body?.state === "string" ? body.state : null });
            return textAnswer(`${doing} didn't finish in ${Math.round((by - startedAt) / 60_000)} minutes. ${BRAND.CLI} apple state list says whether "${name}" was saved; try once more if it isn't there.`, true);
          }
          await sleep(pollStepMs(STATE_POLL_STEPS_MS, statePollAttempt++));
        }
      }
      // A Duo's fold is `device_use` with `fold`, which answers once that screen is in use (simulator-use's README).
      if (input.action === "fold") {
        const pose = (input.value ?? "").toLowerCase();
        if (pose !== "closed" && pose !== "book" && pose !== "open") return textAnswer("fold is closed, book or open.", true);
        if (phone.device !== "iphone-duo") return textAnswer(`Only an iPhone Duo folds, and this cloud iPhone is ${phone.device}. ${BRAND.CLI} apple stop, then ${BRAND.CLI} apple start --device iphone-duo.`, true);
        let answer = await tool(phone, "device_use", { fold: pose }, "Folding the phone");
        // A fold right after the boot can time out before the hinge settles (seen 2026-12-03): a pose is safe to set
        // again, so once more after a moment.
        if (answer.failed && /did not finish in time|deadline/i.test(answer.text)) {
          await sleep(FOLD_RETRY_MS);
          answer = await tool(phone, "device_use", { fold: pose }, "Folding the phone");
        }
        if (!answer.failed) phone.fold = pose;
        return answer;
      }
      // This phone's launch of an installed app takes launch arguments and no env values: said, never dropped quietly.
      // Its build sets them, and every later launch of the app keeps them (`daex apple launch --env`).
      if (input.env) {
        return textAnswer(`This cloud iPhone sets env values with a build: ${BRAND.CLI} apple launch --env KEY=VALUE builds and starts the app with them, and its later launches keep them. A launch of an installed app takes launch arguments (after --).`, true);
      }
      if (input.action === "storekit") {
        const rawValue = (input.value ?? "").trim();
        if (!rawValue || STOREKIT_RESERVED_PATTERN.test(rawValue)) {
          return tool(phone, "app_control", {
            action: "storekit",
            ...(rawValue ? { value: rawValue.toLowerCase() } : {}),
            ...(input.app ? { app: input.app } : {}),
          }, "The phone's storekit");
        }
        if (STOREKIT_UUID_PATTERN.test(rawValue)) {
          return textAnswer("Pass a local .storekit file path on this cloud iPhone.", true);
        }
        const verified = input.storekitFile ?? await readVerifiedStoreKitFile(rawValue, input.root);
        if ("error" in verified) {
          return textAnswer(verified.error, true);
        }
        const remotePath = await uploadStoreKitFile(phone, verified);
        return tool(phone, "app_control", {
          action: "storekit",
          value: remotePath,
          ...(input.app ? { app: input.app } : {}),
        }, "The phone's storekit");
      }
      // The tokens (one argument each) quoted as its launch reads them back; an older brain sends only `value`, joined.
      const value = input.args?.length ? input.args.map(launchWord).join(" ") : input.value;
      return tool(phone, "app_control", { action: input.action, ...(value !== undefined ? { value } : {}), ...(input.app ? { app: input.app } : {}) }, `The phone's ${input.action}`, guard);
    },

    logs(phone, input) {
      return tool(phone, "app_logs", {
        ...(input.app ? { app: input.app } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.grep ? { grep: input.grep } : {}),
        ...(input.waitFor ? { wait_for: input.waitFor } : {}),
        ...(input.crashes ? { crashes: true } : {}),
      }, "Reading the app's logs");
    },

    async record(phone, action) {
      const answer = await tool(phone, "screen_record", { action }, action === "start" ? "Starting a recording" : "Stopping the recording");
      const link = action === "stop" ? answer.links[0] ?? null : null;
      if (!link || answer.failed) return { answer, video: null };
      return { answer, video: { bytes: await download(link, "recording"), extension: "mp4" } };
    },

    async test(phone, input) {
      return withSavedLog(await tool(phone, "tests_run", async () => ({
        path: onPhone(await syncProject(phone, input), input.sub),
        ...(input.scheme ? { scheme: input.scheme } : {}),
        ...(input.only ? { only: input.only } : {}),
      }), "Running the tests"), "tests");
    },
  };
}
