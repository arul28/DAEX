import fs from "node:fs";
import path from "node:path";
import { nativePermissionToCliMode } from "../../../shared/modelPermissions";
import type { AgentChatPermissionMode } from "../../../shared/types/chat";
import type { TerminalResumeLaunchConfig } from "../../../shared/types/sessions";
import {
  asEpochMs,
  asRecord,
  asString,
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
  readBoundedJsonlFile,
  readFileWindow,
  recentExternalSessionMessagesFromRecords,
  recordWithFile,
  resolveHomeDir,
  safeReadDir,
  safeStat,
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

/** Small initial head read to classify SDK origin before doing any other work. */
const CLAUDE_SDK_PROBE_BYTES = 16 * 1024;
/** Window size for bounded probes when record 1 is oversized (e.g. a pasted image). */
const CLAUDE_PROBE_CHUNK_BYTES = 32 * 1024;
const CLAUDE_ENTRYPOINT_PROBE_OFFSETS = [
  128 * 1024,
  256 * 1024,
  512 * 1024,
  1024 * 1024,
  2 * 1024 * 1024,
  4 * 1024 * 1024,
] as const;
/** Initial head/tail windows for surviving sessions; files <= 128 KiB are read whole. */
const CLAUDE_HEAD_INITIAL_BYTES = 64 * 1024;
const CLAUDE_TAIL_INITIAL_BYTES = 64 * 1024;
/** Bounded growth when a needed field sits past the initial window. */
const CLAUDE_HEAD_GROW_SIZES = [512 * 1024, 2 * 1024 * 1024] as const;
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

export function claudeScanRecords(filePath: string, size?: number): {
  prefix: unknown[];
  suffix: unknown[];
  combined: unknown[];
  all: unknown[] | null;
} {
  const fileSize = typeof size === "number" ? size : (safeStat(filePath)?.size ?? 0);
  const bounded = readBoundedJsonlFile(filePath, fileSize, CLAUDE_HEAD_INITIAL_BYTES, CLAUDE_TAIL_INITIAL_BYTES);
  if (!bounded) return { prefix: [], suffix: [], combined: [], all: null };
  if (bounded.all) {
    return { prefix: bounded.all, suffix: bounded.all, combined: bounded.all, all: bounded.all };
  }
  return {
    prefix: bounded.head,
    suffix: bounded.tail,
    combined: [...bounded.head, ...bounded.tail],
    all: null,
  };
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

function latestClaudePermissionMode(records: unknown[]): AgentChatPermissionMode | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = asRecord(records[index]);
    if (!record || isIgnoredClaudeLaunchRecord(record)) continue;
    if (asString(record.type) !== "permission-mode") continue;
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
  const permissionMode = latestClaudePermissionMode(suffix) ?? latestClaudePermissionMode(prefix);
  if (!model && !reasoningEffort && !permissionMode) return null;
  return {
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
 * Raw-text majority check over the first `CLAUDE_ENTRYPOINT_SAMPLE_SIZE`
 * `"entrypoint":"..."` matches. Runs before JSON parsing so a huge record 1
 * (e.g. a pasted image) never hides an SDK entrypoint.
 */
function classifyClaudeSdkOriginText(text: string): boolean | null {
  const entrypoints: string[] = [];
  CLAUDE_ENTRYPOINT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CLAUDE_ENTRYPOINT_PATTERN.exec(text)) !== null) {
    const value = match[1]?.trim().toLowerCase();
    if (value) entrypoints.push(value);
    if (entrypoints.length >= CLAUDE_ENTRYPOINT_SAMPLE_SIZE) break;
  }
  if (!entrypoints.length) return null;
  const sdkCount = entrypoints.filter((entrypoint) => entrypoint.startsWith("sdk")).length;
  return sdkCount * 2 > entrypoints.length;
}

/**
 * A transcript is SDK-origin when the entrypoints it *starts* with are SDK ones,
 * which is how ADE's own Claude chats look. Classifying on any single `sdk` row
 * instead would hide a real CLI session the moment one SDK-driven turn landed in
 * it; those sessions resume fine and must stay listed.
 */
export function isClaudeSdkOriginTranscript(records: unknown[]): boolean {
  const entrypoints: string[] = [];
  for (const item of records) {
    const entrypoint = asString(asRecord(item)?.entrypoint)?.toLowerCase();
    if (entrypoint) entrypoints.push(entrypoint);
    if (entrypoints.length >= CLAUDE_ENTRYPOINT_SAMPLE_SIZE) break;
  }
  if (!entrypoints.length) return false;
  const sdkCount = entrypoints.filter((entrypoint) => entrypoint.startsWith("sdk")).length;
  return sdkCount * 2 > entrypoints.length;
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

function readFdText(fd: number, offset: number, length: number): string {
  if (length <= 0) return "";
  const buf = Buffer.allocUnsafe(length);
  const bytesRead = fs.readSync(fd, buf, 0, length, Math.max(0, offset));
  return bytesRead > 0 ? buf.subarray(0, bytesRead).toString("utf8") : "";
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
 * 2) Decide SDK origin from a 16 KiB raw head read (growing via bounded probes
 *    only when a pasted image pushed `"entrypoint"` past 16 KiB) BEFORE any
 *    tail read, JSON parsing, or chain-signature work.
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
    let isSdk: boolean;

    if (cached) {
      isSdk = cached.isSdk;
    } else {
      const initLen = isSmallWhole ? candidate.size : Math.min(candidate.size, CLAUDE_SDK_PROBE_BYTES);
      headText = readFdText(fd, 0, initLen);
      headBytesRead = initLen;
      let classified = classifyClaudeSdkOriginText(headText);
      if (classified === null && candidate.size > initLen) {
        let lastCheckedEnd = initLen;
        for (const offset of CLAUDE_ENTRYPOINT_PROBE_OFFSETS) {
          if (offset >= candidate.size) break;
          const len = Math.min(CLAUDE_PROBE_CHUNK_BYTES, candidate.size - offset);
          const chunk = readFdText(fd, offset, len);
          lastCheckedEnd = offset + len;
          classified = classifyClaudeSdkOriginText(chunk);
          if (classified !== null) break;
        }
        if (classified === null && candidate.size > lastCheckedEnd) {
          const tailStart = Math.max(0, candidate.size - CLAUDE_PROBE_CHUNK_BYTES);
          classified = classifyClaudeSdkOriginText(readFdText(fd, tailStart, candidate.size - tailStart));
        }
      }
      isSdk = classified === true;
    }

    if (wantSdk !== null && isSdk !== wantSdk) {
      const entry: ClaudeCachedFile = cached ?? { isSdk };
      claudeFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, entry);
      return entry;
    }

    // Read head + tail (or full file when small) on the same open fd.
    let coveredWholeFile = isSmallWhole;
    if (isSmallWhole) {
      if (headBytesRead < candidate.size) {
        headText = readFdText(fd, 0, candidate.size);
        headBytesRead = candidate.size;
      }
    } else if (headBytesRead < CLAUDE_HEAD_INITIAL_BYTES) {
      const extraLen = Math.min(CLAUDE_HEAD_INITIAL_BYTES, candidate.size) - headBytesRead;
      if (extraLen > 0) {
        headText += readFdText(fd, headBytesRead, extraLen);
        headBytesRead += extraLen;
      }
    }

    let tailBytesRead = isSmallWhole ? candidate.size : Math.min(CLAUDE_TAIL_INITIAL_BYTES, candidate.size);
    let tailText = isSmallWhole
      ? headText
      : readFdText(fd, Math.max(0, candidate.size - tailBytesRead), tailBytesRead);

    let prefix = parseJsonlTextRecords(headText);
    let suffix = isSmallWhole ? prefix : parseJsonlTextRecords(tailText, true);

    const projectDirName = path.basename(path.dirname(candidate.filePath));

    // Grow head window (bounded) only when a needed head field is missing.
    if (!coveredWholeFile) {
      let preview = firstUserTextFromRecords(prefix);
      let cwd = claudeSessionCwd([...prefix, ...suffix], projectDirName);
      if (!preview || !cwd) {
        for (const targetSize of CLAUDE_HEAD_GROW_SIZES) {
          if (headBytesRead >= candidate.size) break;
          const nextEnd = Math.min(candidate.size, targetSize);
          if (nextEnd <= headBytesRead) continue;
          headText += readFdText(fd, headBytesRead, nextEnd - headBytesRead);
          headBytesRead = nextEnd;
          if (headBytesRead + tailBytesRead >= candidate.size) {
            // Head now reaches into the tail; read full file cleanly once.
            if (headBytesRead < candidate.size) {
              headText += readFdText(fd, headBytesRead, candidate.size - headBytesRead);
              headBytesRead = candidate.size;
            }
            tailText = headText;
            tailBytesRead = candidate.size;
            coveredWholeFile = true;
            prefix = parseJsonlTextRecords(headText);
            suffix = prefix;
            break;
          }
          prefix = parseJsonlTextRecords(headText);
          preview = firstUserTextFromRecords(prefix);
          cwd = claudeSessionCwd([...prefix, ...suffix], projectDirName);
          if (preview && cwd) break;
        }
      }
    }

    // Grow tail window once (bounded) if recent messages or model are missing.
    if (!coveredWholeFile && tailBytesRead < CLAUDE_TAIL_GROW_BYTES) {
      const hasMessages = recentExternalSessionMessagesFromRecords(suffix).length > 0;
      const hasModel = latestClaudeModel(suffix) != null;
      const hasLastUuid = scanUuidField(tailText, "uuid").length > 0;
      if (!hasMessages || !hasModel || !hasLastUuid) {
        const nextTailLen = Math.min(candidate.size, CLAUDE_TAIL_GROW_BYTES);
        if (headBytesRead + nextTailLen >= candidate.size) {
          if (headBytesRead < candidate.size) {
            headText += readFdText(fd, headBytesRead, candidate.size - headBytesRead);
            headBytesRead = candidate.size;
          }
          tailText = headText;
          tailBytesRead = candidate.size;
          coveredWholeFile = true;
          prefix = parseJsonlTextRecords(headText);
          suffix = prefix;
        } else {
          tailBytesRead = nextTailLen;
          tailText = readFdText(fd, candidate.size - tailBytesRead, tailBytesRead);
          suffix = parseJsonlTextRecords(tailText, true);
        }
      }
    }

    const combined = coveredWholeFile ? prefix : [...prefix, ...suffix];
    const cwd = claudeSessionCwd(combined, projectDirName)
      ?? fallbackCwdFromRawText(tailText)
      ?? fallbackCwdFromRawText(headText);
    let createdAt: number | null = null;
    for (const item of combined) {
      const record = asRecord(item);
      if (!record) continue;
      createdAt = asEpochMs(record.timestamp);
      if (createdAt != null) break;
    }

    const details: ClaudeParsedDetails = {
      cwd,
      title: explicitClaudeTitleFromRecords(combined),
      preview: firstUserTextFromRecords(prefix),
      messages: recentExternalSessionMessagesFromRecords(suffix),
      createdAt,
      messageCount: coveredWholeFile ? countExternalSessionUserMessages(prefix, "claude") : null,
      launch: claudeLaunchFromWindows(prefix, suffix),
      signature: extractClaudeChainSignature(candidate, fd, headText, headBytesRead, tailText),
    };
    const entry: ClaudeCachedFile = { isSdk, details };
    claudeFileCache.set(candidate.filePath, candidate.size, candidate.mtimeMs, entry);
    return entry;
  } catch {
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
    const processedCandidates: Array<{
      candidate: ClaudeSessionCandidate;
      signature: ClaudeChainSignature;
      recordIndex: number;
    }> = [];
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
      if (!inspected?.details) continue;
      const details = inspected.details;
      if (!cwdIsInScope(details.cwd, args.scopeRoots)) continue;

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
      });
      record.sizeBytes = candidate.size;
      // The home the transcript was found in, so an import launches the resume
      // under the same account instead of the provider's default one.
      record.configHome = candidate.configHome;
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
          const processed = processedCandidates.find((entry) => entry.recordIndex === listedAncestor.recordIndex);
          if (processed) {
            processed.candidate = candidate;
            processed.signature = signature;
          }
          continue;
        }
        // Diverging members are real forks. Both stay listed.
      }

      if (signature) addClaudeLineage(record, signature.ancestorIds);
      records.push(record);
      if (signature) {
        const recordIndex = records.length - 1;
        processedCandidates.push({ candidate, signature, recordIndex });
        if (chain) chain.members.push({ candidate, signature, recordIndex });
      }
      if (records.length >= limit) break;
    }

    return sortDiscoveryRecords(records, limit);
  } finally {
    yielder.finish();
  }
}
