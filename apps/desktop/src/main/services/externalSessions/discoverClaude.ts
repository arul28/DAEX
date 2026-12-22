import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { nativePermissionToCliMode } from "../../../shared/modelPermissions";
import type { AgentChatPermissionMode } from "../../../shared/types/chat";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import {
  asEpochMs,
  asRecord,
  asString,
  EXTERNAL_SESSION_HEAD_GROW_BYTES,
  claudeProjectSlugForCwd,
  cleanSessionTitle,
  countExternalSessionUserMessages,
  createBatchYielder,
  createFileRecordCache,
  cwdIsInScope,
  firstUserTextFromRecords,
  isUuidLike,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  parseJsonlTextRecords,
  readFileWindow,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  resolveHomeDir,
  safeReadDir,
  sessionFileCandidate,
  slugMatchesScopeRoots,
  sortDiscoveryRecords,
  sortFileCandidatesByMtime,
  type ExternalSessionConfigHome,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
  type ExternalSessionFileCandidate,
} from "./discoveryUtils";
import { providerConfigHomeDirs } from "./adeConfigHomes";
import { scanJsonlBackward } from "./events/paging";

/**
 * Head reads that classify SDK origin before any other work. Almost every file
 * is decided by the first; a pasted image can push the first entrypoint megabytes down.
 */
const CLAUDE_ORIGIN_HEAD_BYTES = [16 * 1024, 128 * 1024, 1024 * 1024, 8 * 1024 * 1024] as const;
/** Initial head/tail windows for surviving sessions; files <= 128 KiB are read whole. */
const CLAUDE_HEAD_INITIAL_BYTES = 64 * 1024;
const CLAUDE_TAIL_INITIAL_BYTES = 64 * 1024;
/** Bounded growth when a needed field sits past the initial window. */
const CLAUDE_TAIL_GROW_BYTES = 256 * 1024;
/** How far into a transcript the walk for the first record uuid may go. */
const CLAUDE_CHAIN_HEAD_MAX_BYTES = 2 * 1024 * 1024;
const CLAUDE_CHAIN_WINDOW_BYTES = 64 * 1024;
/** Window for the pointers to earlier sessions, and for continuation prefix verification. */
const CLAUDE_CHAIN_PROBE_WINDOW_BYTES = 512 * 1024;
/** Overlap between successive windows so a uuid split across the seam is still seen. */
const CLAUDE_CHAIN_WINDOW_OVERLAP_BYTES = 256;
/** Window read from each side when sampling shared record uuids mid-file. */
const CLAUDE_CHAIN_SAMPLE_BYTES = 64 * 1024;
const CLAUDE_CHAIN_SAMPLE_FRACTIONS = [0.25, 0.5, 0.75] as const;
/** Entrypoint rows inspected at the head of a transcript to classify its origin. */
const CLAUDE_ENTRYPOINT_SAMPLE_SIZE = 20;
/** Entrypoints that settle the origin early when they all agree. */
const CLAUDE_ENTRYPOINT_AGREEING_SIZE = 3;
const CLAUDE_ENTRYPOINT_PATTERN = /"entrypoint"\s*:\s*"([^"]+)"/gu;
const CLAUDE_CWD_PATTERN = /"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/u;
const CLAUDE_UUID_PATTERN = /"uuid"\s*:\s*"([0-9a-fA-F-]{36})"/gu;
const CLAUDE_ANCESTOR_PATTERN = /"session_id"\s*:\s*"([0-9a-fA-F-]{36})"/gu;

type ClaudeSessionCandidate = ExternalSessionFileCandidate<{
  id: string;
  configHome: ExternalSessionConfigHome;
}>;

type ClaudeChainSignature = {
  /** uuid of the first record that carries one; identifies the continuation chain. */
  chainKey: string | null;
  /** Snake-case `session_id` pointers to the session this transcript continues. */
  ancestorIds: string[];
  /** uuid of the last record that carries one. */
  lastUuid: string | null;
};

type ClaudeParsedDetails = {
  cwd: string | null;
  title: string | null;
  preview: string | null;
  messages: ReturnType<typeof recentExternalSessionMessagesFromRecords>;
  createdAt: number | null;
  messageCount: number | null;
  launch: TerminalResumeLaunchConfig | null;
  /** False when the windows missed the newest model or access mode, so `launch` can be old or incomplete. */
  launchIsLatest: boolean;
  signature: ClaudeChainSignature;
};

type ClaudeCachedFile = {
  isSdk: boolean;
  /** Populated only when the file passed the origin filter and needed full parsing. */
  details?: ClaudeParsedDetails;
};

const claudeFileCache = createFileRecordCache<ClaudeCachedFile>(4_000);
const claudePrefixCheckCache = new Map<string, boolean>();
const CLAUDE_PREFIX_CACHE_MAX = 1_000;

type ClaudeChainMember = {
  candidate: ClaudeSessionCandidate;
  signature: ClaudeChainSignature;
  /** Index of this member's row in the result array, so a leaf can replace it. */
  recordIndex: number;
};

type ClaudeChain = { members: ClaudeChainMember[] };

export function claudeConfigDir(args: ExternalSessionDiscoveryArgs = {}): string {
  const env = args.env ?? (args.homeDir ? undefined : process.env);
  const configured = typeof env?.CLAUDE_CONFIG_DIR === "string"
    ? env.CLAUDE_CONFIG_DIR.trim()
    : "";
  // Resolved: a relative env value would otherwise yield relative roots that
  // never match the absolute paths lsof and the providers report.
  return path.resolve(configured || path.join(resolveHomeDir(args), ".claude"));
}

/**
 * Every Claude config directory ADE can be holding transcripts in, with the
 * launch identity that writes to each. See `providerConfigHomeDirs`.
 *
 * `route` homes are deliberately absent: an ad-hoc harness route is a chat
 * transport, never a terminal CLI, so it holds no CLI session to import.
 */
export function claudeConfigHomeDirs(args: ExternalSessionDiscoveryArgs = {}): ExternalSessionConfigHome[] {
  return providerConfigHomeDirs("claude", claudeConfigDir(args), args);
}

/**
 * The homes worth scanning for transcripts: a home that never wrote a
 * `projects/` folder holds no Claude session (this also keeps a Codex preset
 * home, which has `sessions/` instead, out of the scan).
 */
export function claudeProjectHomes(args: ExternalSessionDiscoveryArgs): ExternalSessionConfigHome[] {
  return claudeConfigHomeDirs(args)
    .filter((home) => safeReadDir(path.join(home.dir, "projects")).length > 0);
}

export function claudeSessionPath(args: {
  sessionId: string;
  cwd: string;
  configDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const configDir = args.configDir?.trim()
    || claudeConfigDir({ homeDir: args.homeDir, env: args.env });
  return path.join(configDir, "projects", claudeProjectSlugForCwd(args.cwd), `${args.sessionId}.jsonl`);
}

function explicitClaudeTitleFromRecords(records: unknown[]): string | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = asRecord(records[index]);
    if (!record) continue;
    const title = cleanSessionTitle(asString(record.aiTitle))
      ?? cleanSessionTitle(asString(record.customTitle))
      ?? cleanSessionTitle(asString(record.sessionTitle))
      ?? cleanSessionTitle(asString(record.summary))
      ?? cleanSessionTitle(asString(record.title));
    if (title) return title;
  }
  return null;
}

function isIgnoredClaudeLaunchRecord(record: Record<string, unknown>): boolean {
  return record.isMeta === true || record.isSidechain === true;
}

export function latestClaudeModel(records: unknown[]): string | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = asRecord(records[index]);
    if (!record || isIgnoredClaudeLaunchRecord(record)) continue;
    const message = asRecord(record.message);
    if (asString(message?.role) !== "assistant") continue;
    const model = asString(message?.model);
    // `<synthetic>` marks a message Claude Code wrote itself (errors, limits).
    if (model && !model.startsWith("<")) return model;
  }
  return null;
}

function latestClaudeEffort(records: unknown[]): string | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = asRecord(records[index]);
    if (!record || isIgnoredClaudeLaunchRecord(record)) continue;
    const isAssistant = asString(record.type) === "assistant"
      || asString(asRecord(record.message)?.role) === "assistant";
    if (!isAssistant) continue;
    const effort = asString(record.effort);
    if (effort) return effort;
  }
  return null;
}

/** Claude writes the access mode on each prompt, and some versions also on a record of its own. */
function latestClaudePermissionMode(records: unknown[]): AgentChatPermissionMode | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = asRecord(records[index]);
    if (!record || isIgnoredClaudeLaunchRecord(record)) continue;
    const type = asString(record.type);
    if (type !== "permission-mode" && type !== "user") continue;
    const raw = asString(record.permissionMode);
    if (!raw) continue;
    const mapped = nativePermissionToCliMode("claude", raw);
    if (mapped) return mapped as AgentChatPermissionMode;
  }
  return null;
}

function claudeLaunchFromWindows(
  prefix: unknown[],
  suffix: unknown[],
): TerminalResumeLaunchConfig | null {
  const model = latestClaudeModel(suffix) ?? latestClaudeModel(prefix);
  const reasoningEffort = latestClaudeEffort(suffix) ?? latestClaudeEffort(prefix);
  // The opening mode is no answer: the person can have changed it since.
  const permissionMode = latestClaudePermissionMode(suffix);
  if (!model && !reasoningEffort && !permissionMode) return null;
  return {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

/** The settings of the newest turn, for an exact lookup whose windows missed them. */
async function latestClaudeLaunchFromFile(filePath: string): Promise<TerminalResumeLaunchConfig | null> {
  let model: string | null = null;
  let reasoningEffort: string | null = null;
  let permissionMode: AgentChatPermissionMode | null = null;
  const scan = await scanJsonlBackward(filePath, {
    markers: ['"permissionMode"', '"model"'],
    visit: (record) => {
      permissionMode ??= latestClaudePermissionMode([record]);
      if (!model) {
        model = latestClaudeModel([record]);
        if (model) reasoningEffort = latestClaudeEffort([record]);
      }
      return Boolean(model && permissionMode);
    },
  });
  return scan && {
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

/**
 * The folder Claude files this session under.
 *
 * Every record carries the shell's cwd *at that moment*, so a session that
 * started at a lane root and later ran `cd apps/desktop` records the subfolder
 * last. Claude keys the session by its project folder
 * (`projects/<slug(cwd)>/`), and `claude --resume` finds it only from that
 * folder — so the newest recorded cwd whose slug names the file's project
 * folder wins. The newest cwd of any kind is the fallback (a hand-moved file).
 */
function claudeSessionCwd(records: unknown[], projectDirName: string | null): string | null {
  let latest: string | null = null;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const cwd = normalizeProviderCwd(asString(asRecord(records[index])?.cwd));
    if (!cwd) continue;
    if (!projectDirName) return cwd;
    if (claudeProjectSlugForCwd(cwd) === projectDirName) return cwd;
    latest ??= cwd;
  }
  return latest;
}

function fallbackCwdFromRawText(text: string): string | null {
  const match = CLAUDE_CWD_PATTERN.exec(text);
  if (!match?.[1]) return null;
  try {
    return normalizeProviderCwd(JSON.parse(`"${match[1]}"`) as string);
  } catch {
    return normalizeProviderCwd(match[1]);
  }
}

/**
 * A transcript is SDK-origin when the entrypoints it *starts* with are SDK ones,
 * which is how ADE's own Claude chats look. Classifying on any single `sdk` row
 * instead would hide a real CLI session the moment one SDK-driven turn landed in
 * it; those sessions resume fine and must stay listed. Null without entrypoints.
 */
function isSdkMajority(entrypoints: string[]): boolean | null {
  const sample = entrypoints.slice(0, CLAUDE_ENTRYPOINT_SAMPLE_SIZE);
  if (!sample.length) return null;
  return sample.filter((entrypoint) => entrypoint.toLowerCase().startsWith("sdk")).length * 2 > sample.length;
}

/**
 * The origin that the start of a transcript shows, and whether more of the file
 * can change it. Reads raw text, not parsed records, so a huge record 1 (a
 * pasted image) never hides an entrypoint.
 */
function claudeOriginFromHead(text: string): { isSdk: boolean; settled: boolean } {
  const entrypoints = Array.from(text.matchAll(CLAUDE_ENTRYPOINT_PATTERN), (match) => match[1]!.trim());
  const isSdk = isSdkMajority(entrypoints) === true;
  return {
    isSdk,
    settled: entrypoints.length >= CLAUDE_ENTRYPOINT_SAMPLE_SIZE
      || (entrypoints.length >= CLAUDE_ENTRYPOINT_AGREEING_SIZE
        && entrypoints.every((entrypoint) => isSdkMajority([entrypoint]) === isSdk)),
  };
}

export function isClaudeSdkOriginTranscript(records: Record<string, unknown>[]): boolean {
  return isSdkMajority(records.flatMap((record) => asString(record.entrypoint) ?? [])) === true;
}

/**
 * Only `<projectSlug>/<uuid>.jsonl` is a resumable CLI session. Sidecar
 * transcripts live under `<sessionId>/subagents/**` (workflow runs included) and
 * outnumber real sessions roughly nine to one, so discovery never descends into
 * a project subdirectory, and non-uuid names such as `agent-*.jsonl` are ignored.
 */
function claudeTopLevelSessionId(entry: fs.Dirent): string | null {
  if (!entry.isFile() || !entry.name.endsWith(".jsonl")) return null;
  const id = entry.name.slice(0, -".jsonl".length);
  return isUuidLike(id) ? id : null;
}

/**
 * Field-level scan rather than a per-line `JSON.parse`. A single tool result can
 * be larger than these windows, which leaves a window with no complete line and
 * would otherwise report a transcript as having no records at all.
 * `"parentUuid"` cannot match: the pattern anchors on the opening quote.
 */
function scanUuidField(text: string | null, field: "uuid" | "session_id"): string[] {
  if (!text) return [];
  const pattern = field === "uuid" ? CLAUDE_UUID_PATTERN : CLAUDE_ANCESTOR_PATTERN;
  pattern.lastIndex = 0;
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match[1]) out.push(match[1]);
  }
  return out;
}

function readFdBytes(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  return buf.subarray(0, fs.readSync(fd, buf, 0, length, Math.max(0, offset)));
}

function readFdText(fd: number, offset: number, length: number): string {
  return readFdBytes(fd, offset, length).toString("utf8");
}

/**
 * Chain identity from already-read head/tail text, scanning forward on the same
 * open fd only if `chainKey` sat past the read head (oversized record 1).
 */
function extractClaudeChainSignature(
  candidate: ClaudeSessionCandidate,
  fd: number | null,
  headText: string,
  headBytesRead: number,
  tailText: string,
): ClaudeChainSignature {
  const ancestorIds = new Set<string>();
  for (const ancestorId of scanUuidField(headText, "session_id")) {
    if (ancestorId !== candidate.id && isUuidLike(ancestorId)) ancestorIds.add(ancestorId);
  }
  // A resumed session can name its parent well past the first records.
  const ancestorCeiling = Math.min(candidate.size, CLAUDE_CHAIN_PROBE_WINDOW_BYTES);
  if (fd !== null && headBytesRead < ancestorCeiling) {
    const from = Math.max(0, headBytesRead - CLAUDE_CHAIN_WINDOW_OVERLAP_BYTES);
    for (const ancestorId of scanUuidField(readFdText(fd, from, ancestorCeiling - from), "session_id")) {
      if (ancestorId !== candidate.id && isUuidLike(ancestorId)) ancestorIds.add(ancestorId);
    }
  }
  let chainKey = scanUuidField(headText, "uuid")[0] ?? null;
  if (!chainKey && fd !== null && headBytesRead < candidate.size) {
    const headCeiling = Math.min(candidate.size, CLAUDE_CHAIN_HEAD_MAX_BYTES);
    let offset = Math.max(0, headBytesRead - CLAUDE_CHAIN_WINDOW_OVERLAP_BYTES);
    while (offset < headCeiling) {
      const len = Math.min(CLAUDE_CHAIN_WINDOW_BYTES, headCeiling - offset);
      const chunk = readFdText(fd, offset, len);
      if (!chunk) break;
      for (const ancestorId of scanUuidField(chunk, "session_id")) {
        if (ancestorId !== candidate.id && isUuidLike(ancestorId)) ancestorIds.add(ancestorId);
      }
      chainKey = scanUuidField(chunk, "uuid")[0] ?? null;
      if (chainKey) break;
      if (offset + len >= headCeiling) break;
      offset += len - CLAUDE_CHAIN_WINDOW_OVERLAP_BYTES;
    }
  }
  const tailUuids = scanUuidField(tailText, "uuid");
  return { chainKey, ancestorIds: [...ancestorIds], lastUuid: tailUuids.at(-1) ?? null };
}

function claudeChainSignatureFromDisk(candidate: ClaudeSessionCandidate): ClaudeChainSignature {
  const cached = claudeFileCache.get(candidate.filePath, candidate.size, candidate.mtimeMs);
  if (cached?.details) return cached.details.signature;
  let fd: number | null = null;
  try {
    fd = fs.openSync(candidate.filePath, "r");
    const headLen = Math.min(candidate.size, CLAUDE_CHAIN_WINDOW_BYTES);
    const headText = readFdText(fd, 0, headLen);
    const tailLen = Math.min(candidate.size, CLAUDE_CHAIN_WINDOW_BYTES);
    const tailText = candidate.size <= headLen
      ? headText
      : readFdText(fd, Math.max(0, candidate.size - tailLen), tailLen);
    return extractClaudeChainSignature(candidate, fd, headText, headLen, tailText);
  } catch {
    return { chainKey: null, ancestorIds: [], lastUuid: null };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort close
      }
    }
  }
}

/**
 * Inspect one Claude transcript with one open fd and bounded reads:
 * 1) Check cache keyed by path + size + mtimeMs.
 * 2) Decide SDK origin from a 16 KiB raw head read, which grows (bounded)
 *    until the entrypoints settle it, BEFORE any tail read, JSON parsing, or
 *    chain-signature work.
 * 3) Only for files that pass the origin filter, parse bounded head + tail
 *    (reading whole when <= 128 KiB for an exact prompt count; else null).
 */
function inspectClaudeCandidate(
  candidate: ClaudeSessionCandidate,
  wantSdk: boolean | null,
  scanStats: ExternalSessionDiscoveryArgs["scanStats"],
): ClaudeCachedFile | null {
  const cached = claudeFileCache.get(candidate.filePath, candidate.size, candidate.mtimeMs);
  if (cached) {
    if (wantSdk !== null && cached.isSdk !== wantSdk) return cached;
    if (cached.details) return cached;
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(candidate.filePath, "r");
    if (scanStats) scanStats.filesRead += 1;
    const wholeThreshold = CLAUDE_HEAD_INITIAL_BYTES + CLAUDE_TAIL_INITIAL_BYTES;
    const isSmallWhole = candidate.size <= wholeThreshold;

    let headText = "";
    let headBytesRead = 0;
    // The head arrives in pieces; the decoder keeps a character whole when two pieces split it.
    const headDecoder = new StringDecoder("utf8");
    const file = fd;
    const growHead = (toBytes: number): void => {
      const end = Math.min(candidate.size, toBytes);
      if (end <= headBytesRead) return;
      headText += headDecoder.write(readFdBytes(file, headBytesRead, end - headBytesRead));
      headBytesRead = end;
    };
    let isSdk = cached?.isSdk ?? false;
    if (!cached) {
      for (const originBytes of isSmallWhole ? [candidate.size] : CLAUDE_ORIGIN_HEAD_BYTES) {
        growHead(originBytes);
        const origin = claudeOriginFromHead(headText);
        isSdk = origin.isSdk;
        if (origin.settled || headBytesRead >= candidate.size) break;
      }
    }

    if (wantSdk !== null && isSdk !== wantSdk) {
      const entry: ClaudeCachedFile = cached ?? { isSdk };
      claudeFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, entry);
      return entry;
    }

    // Read head + tail (or full file when small) on the same open fd.
    let coveredWholeFile = false;
    let tailBytesRead = CLAUDE_TAIL_INITIAL_BYTES;
    let tailText = "";
    let prefix: Record<string, unknown>[] = [];
    let suffix: Record<string, unknown>[] = [];
    const takeWholeFile = (): void => {
      growHead(candidate.size);
      tailText = headText;
      coveredWholeFile = true;
      prefix = parseJsonlTextRecords(headText);
      suffix = prefix;
    };
    const readTail = (bytes: number): void => {
      tailBytesRead = bytes;
      tailText = readFdText(file, candidate.size - bytes, bytes);
      suffix = parseJsonlTextRecords(tailText, true);
    };

    const projectDirName = path.basename(path.dirname(candidate.filePath));
    if (isSmallWhole) {
      takeWholeFile();
    } else {
      readTail(CLAUDE_TAIL_INITIAL_BYTES);
      // Grow the head window (bounded) while a needed head field is missing.
      for (const headBytes of [CLAUDE_HEAD_INITIAL_BYTES, ...EXTERNAL_SESSION_HEAD_GROW_BYTES]) {
        if (Math.max(headBytesRead, headBytes) + tailBytesRead >= candidate.size) {
          takeWholeFile();
          break;
        }
        growHead(headBytes);
        prefix = parseJsonlTextRecords(headText);
        if (firstUserTextFromRecords(prefix) && claudeSessionCwd([...prefix, ...suffix], projectDirName)) break;
      }
    }

    // Grow the tail window once (bounded) when it misses recent messages, the model or a record uuid.
    if (!coveredWholeFile && (
      !recentExternalSessionMessagesFromRecords(suffix).length
      || !latestClaudeModel(suffix)
      || !scanUuidField(tailText, "uuid").length
    )) {
      if (headBytesRead + CLAUDE_TAIL_GROW_BYTES >= candidate.size) takeWholeFile();
      else readTail(CLAUDE_TAIL_GROW_BYTES);
    }

    const combined = coveredWholeFile ? prefix : [...prefix, ...suffix];
    const cwd = claudeSessionCwd(combined, projectDirName)
      ?? fallbackCwdFromRawText(tailText)
      ?? fallbackCwdFromRawText(headText);
    const createdAt = combined.map((record) => asEpochMs(record.timestamp)).find((at) => at != null) ?? null;

    const details: ClaudeParsedDetails = {
      cwd,
      title: explicitClaudeTitleFromRecords(combined),
      preview: firstUserTextFromRecords(prefix),
      messages: recentExternalSessionMessagesFromRecords(suffix),
      createdAt,
      messageCount: coveredWholeFile ? countExternalSessionUserMessages(prefix, "claude") : null,
      launch: claudeLaunchFromWindows(prefix, suffix),
      launchIsLatest: coveredWholeFile || Boolean(latestClaudeModel(suffix) && latestClaudePermissionMode(suffix)),
      signature: extractClaudeChainSignature(candidate, fd, headText, headBytesRead, tailText),
    };
    const entry: ClaudeCachedFile = { isSdk, details };
    claudeFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, entry);
    return entry;
  } catch {
    if (scanStats) scanStats.unreadable += 1;
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort close
      }
    }
  }
}

/**
 * True when `shorter`'s records are a prefix of (or identical to) `longer`'s.
 *
 * Both checks are needed. A resumed session appends in place, so a continuation
 * copy holds the shorter file's final record; a real `--fork-session` or rewind
 * branch does not. But a longer file can still contain the shorter file's last
 * record while having dropped records in between, so uuids sampled across the
 * shorter file must also appear in the longer one at the same rough offsets.
 * Copies rewrite `sessionId` in place with a same-length uuid, which keeps byte
 * offsets aligned to within a few KB of the sampling windows.
 */
function isClaudeContinuationPrefix(
  shorter: ClaudeSessionCandidate,
  shorterSignature: ClaudeChainSignature,
  longer: ClaudeSessionCandidate,
): boolean {
  if (!shorterSignature.lastUuid || shorter.size > longer.size) return false;
  const cacheKey = `${shorter.filePath}:${shorter.size}:${shorter.mtimeMs}->${longer.filePath}:${longer.size}:${longer.mtimeMs}`;
  const cached = claudePrefixCheckCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let result = true;
  const probeStart = Math.max(0, shorter.size - Math.floor(CLAUDE_CHAIN_PROBE_WINDOW_BYTES / 2));
  const probe = readFileWindow(longer.filePath, probeStart, CLAUDE_CHAIN_PROBE_WINDOW_BYTES);
  if (!probe?.includes(shorterSignature.lastUuid)) {
    result = false;
  } else {
    for (const fraction of CLAUDE_CHAIN_SAMPLE_FRACTIONS) {
      const offset = Math.floor(shorter.size * fraction);
      const sampled = scanUuidField(readFileWindow(shorter.filePath, offset, CLAUDE_CHAIN_SAMPLE_BYTES), "uuid");
      const against = scanUuidField(readFileWindow(
        longer.filePath,
        Math.max(0, offset - CLAUDE_CHAIN_SAMPLE_BYTES),
        CLAUDE_CHAIN_SAMPLE_BYTES * 3,
      ), "uuid");
      // One record can span the whole window; a sample with no uuid on either side says nothing.
      if (!sampled.length || !against.length) continue;
      if (!sampled.some((uuid) => against.includes(uuid))) {
        result = false;
        break;
      }
    }
  }
  if (claudePrefixCheckCache.size >= CLAUDE_PREFIX_CACHE_MAX) claudePrefixCheckCache.clear();
  claudePrefixCheckCache.set(cacheKey, result);
  return result;
}

function claudeChainKeys(candidate: ClaudeSessionCandidate, signature: ClaudeChainSignature): string[] {
  const keys = [`id:${candidate.id}`];
  if (signature.chainKey) keys.push(`chain:${signature.chainKey}`);
  for (const ancestorId of signature.ancestorIds) keys.push(`id:${ancestorId}`);
  return keys;
}

/**
 * Returns the chain these keys belong to, merging any chains they join. A
 * transcript can arrive keyed by its first record while an already-listed one
 * pointed at it by `session_id`, so the two groups have to become one.
 */
function claimClaudeChain(index: Map<string, ClaudeChain>, keys: string[]): ClaudeChain {
  const joined = new Set<ClaudeChain>();
  for (const key of keys) {
    const existing = index.get(key);
    if (existing) joined.add(existing);
  }
  if (joined.size === 1) {
    const [only] = joined;
    for (const key of keys) index.set(key, only);
    return only;
  }
  const merged: ClaudeChain = { members: [] };
  for (const chain of joined) merged.members.push(...chain.members);
  if (joined.size) {
    for (const [key, chain] of index) {
      if (joined.has(chain)) index.set(key, merged);
    }
  }
  for (const key of keys) index.set(key, merged);
  return merged;
}

/**
 * Ids a listed row now stands for. Only the leaf of a continuation chain is
 * listed, so an import recorded against an earlier id in the same chain has to
 * be recognizable from the leaf.
 */
function addClaudeLineage(record: ExternalSessionDiscoveryRecord, ids: Array<string | null | undefined>): void {
  const lineage = new Set(record.lineageIds ?? []);
  for (const id of ids) {
    const clean = id?.trim();
    if (clean && clean !== record.id) lineage.add(clean);
  }
  if (lineage.size) record.lineageIds = [...lineage];
}

/** Older session files read for ancestors of the recent ones when listing stops at `updatedSinceMs`. */
const CLAUDE_OLDER_ANCESTOR_SCAN_LIMIT = 200;

export async function discoverClaudeSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const limit = normalizeExternalSessionLimit(args.limit);
  const lookupId = args.sessionId?.trim() || null;
  if (lookupId && !isUuidLike(lookupId)) return [];
  const yielder = createBatchYielder(args.scanStats);
  try {
    const candidates: ClaudeSessionCandidate[] = [];

    // Every config home ADE can have run claude under, not just `~/.claude`:
    // account, preset and API-key homes all hold their own transcripts.
    for (const configHome of claudeProjectHomes(args)) {
      const projectsDir = path.join(configHome.dir, "projects");
      for (const projectEntry of safeReadDir(projectsDir)) {
        if (!projectEntry.isDirectory()) continue;
        if (!slugMatchesScopeRoots(projectEntry.name, args.scopeRoots, claudeProjectSlugForCwd)) continue;
        const projectDir = path.join(projectsDir, projectEntry.name);
        if (lookupId) {
          const candidate = sessionFileCandidate(
            path.join(projectDir, `${lookupId}.jsonl`),
            { id: lookupId, configHome },
          );
          if (candidate) candidates.push(candidate);
          continue;
        }
        for (const entry of safeReadDir(projectDir)) {
          const id = claudeTopLevelSessionId(entry);
          if (!id) continue;
          const candidate = sessionFileCandidate(path.join(projectDir, entry.name), { id, configHome });
          if (candidate) candidates.push(candidate);
        }
        const y = yielder.maybeYield();
        if (y) await y;
      }
    }

    const newestById = new Map<string, ClaudeSessionCandidate>();
    for (const candidate of sortFileCandidatesByMtime(candidates, candidates.length)) {
      if (!newestById.has(candidate.id)) newestById.set(candidate.id, candidate);
    }

    const records: ExternalSessionDiscoveryRecord[] = [];
    // Continuation chains cross project directories — a session moved with `/cd`
    // lands in another slug — so chains are tracked globally, not per project dir.
    const chainIndex = new Map<string, ClaudeChain>();
    // The same objects as the chain members, so a leaf that replaces one updates both.
    const processedCandidates: ClaudeChainMember[] = [];
    const updatedSince = lookupId ? null : args.updatedSinceMs ?? null;
    const orderedCandidates = [...newestById.values()];
    const wantSdk: boolean | null = args.recovery
      ? true
      : args.includeAdeOwned ? null : false;

    for (let candidateIndex = 0; candidateIndex < orderedCandidates.length; candidateIndex += 1) {
      const candidate = orderedCandidates[candidateIndex]!;
      const y = yielder.maybeYield();
      if (y) await y;

      // Newest first, so the first file older than the hint ends the list.
      if (updatedSince != null && candidate.mtimeMs < updatedSince) {
        if (processedCandidates.length) {
          const largestRecent = Math.max(...processedCandidates.map((entry) => entry.candidate.size));
          const olderCandidates = orderedCandidates
            .slice(candidateIndex, candidateIndex + CLAUDE_OLDER_ANCESTOR_SCAN_LIMIT)
            .filter((older) => older.size <= largestRecent);
          for (const olderCandidate of olderCandidates) {
            const oy = yielder.maybeYield();
            if (oy) await oy;
            const olderSignature = claudeChainSignatureFromDisk(olderCandidate);
            if (!olderSignature.chainKey) continue;
            for (const recent of processedCandidates) {
              if (
                recent.signature.chainKey !== olderSignature.chainKey
                || !isClaudeContinuationPrefix(olderCandidate, olderSignature, recent.candidate)
              ) continue;
              addClaudeLineage(records[recent.recordIndex]!, [olderCandidate.id, ...olderSignature.ancestorIds]);
            }
          }
        }
        break;
      }

      const inspected = inspectClaudeCandidate(candidate, wantSdk, args.scanStats);
      if (inspected && args.scanStats) args.scanStats.readable += 1;
      // A cached file can carry details from a scan that wanted the other origin.
      if (!inspected?.details || (wantSdk !== null && inspected.isSdk !== wantSdk)) continue;
      const details = inspected.details;
      if (!cwdIsInScope(details.cwd, args.scopeRoots)) continue;
      if (lookupId && !details.launchIsLatest) {
        const latest = await latestClaudeLaunchFromFile(candidate.filePath);
        if (latest) {
          details.launch = { ...details.launch, ...latest };
          details.launchIsLatest = true;
        }
      }

      const record = recordWithFile({
        provider: "claude",
        id: candidate.id,
        cwd: details.cwd,
        title: details.title,
        preview: details.preview,
        messages: details.messages,
        createdAt: details.createdAt,
        messageCount: args.recovery?.isHeld?.(candidate.id) ? null : details.messageCount,
        launch: details.launch,
        filePath: candidate.filePath,
        sourceMtimeMs: candidate.mtimeMs,
        sizeBytes: candidate.size,
        // The home the transcript was found in, so an import launches the resume
        // under the same account instead of the provider's default one.
        configHome: candidate.configHome,
      });
      if (args.recovery) record.recoveryOrigin = { startedBy: "sdk", parentSessionId: null };

      // An exact lookup already names the session the caller wants; it must resolve
      // even when that session is an ancestor of a newer continuation.
      const signature = lookupId ? null : details.signature;
      const chain = signature
        ? claimClaudeChain(chainIndex, claudeChainKeys(candidate, signature))
        : null;
      if (chain && signature) {
        const listedLeaf = chain.members.find(
          (member) => isClaudeContinuationPrefix(candidate, signature, member.candidate),
        );
        if (listedLeaf) {
          addClaudeLineage(records[listedLeaf.recordIndex]!, [candidate.id, ...signature.ancestorIds]);
          continue;
        }
        const listedAncestor = chain.members.find(
          (member) => isClaudeContinuationPrefix(member.candidate, member.signature, candidate),
        );
        if (listedAncestor) {
          const superseded = records[listedAncestor.recordIndex]!;
          addClaudeLineage(record, [
            ...(superseded.lineageIds ?? []),
            superseded.id,
            ...signature.ancestorIds,
          ]);
          records[listedAncestor.recordIndex] = record;
          listedAncestor.candidate = candidate;
          listedAncestor.signature = signature;
          continue;
        }
        // Diverging members are real forks. Both stay listed.
      }

      if (signature) addClaudeLineage(record, signature.ancestorIds);
      records.push(record);
      if (signature) {
        const member: ClaudeChainMember = { candidate, signature, recordIndex: records.length - 1 };
        processedCandidates.push(member);
        chain?.members.push(member);
      }
      if (records.length >= limit) break;
    }

    return sortDiscoveryRecords(records, limit);
  } finally {
    yielder.finish();
  }
}
