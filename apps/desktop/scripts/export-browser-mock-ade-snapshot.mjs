#!/usr/bin/env node
/**
 * Reads `.ade/ade.db` for a project and writes
 * `src/renderer/browser-mock-ade-snapshot.generated.json` for the Vite-in-browser
 * mock (`window.ade` / browserMock).
 *
 * Usage:
 *   node ./scripts/export-browser-mock-ade-snapshot.mjs [PROJECT_ROOT]
 *   ADE_PROJECT_ROOT=/path/to/repo node ./scripts/export-browser-mock-ade-snapshot.mjs
 *   node ./scripts/export-browser-mock-ade-snapshot.mjs --optional
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { fetchGithubActivityForBrowser, GITHUB_STATS_DEADLINE_MS } from "./browserMockGithubActivity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_ROOT = path.resolve(__dirname, "../src/renderer");
const OUT_FILE = path.join(
  RENDERER_ROOT,
  "browser-mock-ade-snapshot.generated.json",
);
const REPO_ROOT_FROM_SCRIPT = path.resolve(__dirname, "../../..");
const USAGE_SNAPSHOT_CACHE_VERSION = 2;
const USAGE_SNAPSHOT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Global UTF-8 byte budget for the generated Vite mock JSON.
 * `browserMock.ts` loads this file eagerly via `import.meta.glob`, so an
 * unbounded 100 MB+ export exhausts Vite/esbuild heap during `predev:vite`.
 */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_PR_ROWS = 250;
const MAX_PR_SNAPSHOTS = 80;
const MAX_CHAT_TRANSCRIPT_SESSIONS = 40;
const MAX_CHAT_TRANSCRIPT_EVENTS_PER_SESSION = 300;
const MAX_CHAT_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

export function utf8ByteLength(text) {
  return Buffer.byteLength(String(text ?? ""), "utf8");
}

/**
 * Truncate a JS string so its UTF-8 encoding fits within `maxBytes` without
 * splitting UTF-16 surrogate pairs.
 */
export function truncateUtf8String(value, maxBytes) {
  const str = String(value ?? "");
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < str.length; ) {
    const codePoint = str.codePointAt(i);
    const charLen = codePoint > 0xffff ? 2 : 1;
    const charBytes =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += charLen;
    endIndex = i;
  }
  return str.slice(0, endIndex);
}

export function resolveMaxSnapshotBytes(env = process.env) {
  const raw = env?.ADE_BROWSER_MOCK_MAX_BYTES;
  if (raw == null || String(raw).trim() === "") return DEFAULT_MAX_SNAPSHOT_BYTES;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.floor(parsed) <= 0) return DEFAULT_MAX_SNAPSHOT_BYTES;
  return Math.floor(parsed);
}

export function isEntryScript(argv1, moduleUrl, platform = process.platform) {
  if (!argv1) return false;
  try {
    const entryPath = realpathSync.native(path.resolve(argv1));
    const modulePath = realpathSync.native(fileURLToPath(moduleUrl));
    if (platform === "win32") {
      return entryPath.toLowerCase() === modulePath.toLowerCase();
    }
    return entryPath === modulePath;
  } catch {
    try {
      const entryUrl = pathToFileURL(path.resolve(argv1)).href;
      return platform === "win32"
        ? entryUrl.toLowerCase() === moduleUrl.toLowerCase()
        : entryUrl === moduleUrl;
    } catch {
      return false;
    }
  }
}

function resolveWorktreeParentRoot(dir) {
  const normalized = path.resolve(dir);
  const sep = path.sep;
  const parts = normalized.split(sep);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i] === "worktrees" && i > 0 && parts[i - 1] === ".ade") {
      const root = parts.slice(0, i - 1).join(sep) || sep;
      return path.resolve(root);
    }
  }
  return null;
}

function resolveProjectRoot(positionalRoot) {
  if (process.env.ADE_PROJECT_ROOT) {
    return path.resolve(process.env.ADE_PROJECT_ROOT);
  }
  if (positionalRoot) {
    return path.resolve(positionalRoot);
  }
  const cwd = process.cwd();
  const candidates = [
    cwd,
    path.resolve(cwd, ".."),
    path.resolve(cwd, "../.."),
    path.resolve(cwd, "../../.."),
    REPO_ROOT_FROM_SCRIPT,
  ];
  const worktreeParent = resolveWorktreeParentRoot(cwd) ?? resolveWorktreeParentRoot(REPO_ROOT_FROM_SCRIPT);
  if (worktreeParent) candidates.push(worktreeParent);
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, ".ade", "ade.db"))) {
      return candidate;
    }
  }
  return REPO_ROOT_FROM_SCRIPT;
}

async function removeStaleSnapshot(reason) {
  try {
    await fs.unlink(OUT_FILE);
    console.warn(`[export-browser-mock-ade] Removed stale snapshot: ${reason}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function hasTable(db, name) {
  const row = db
    .prepare(
      "select 1 as ok from sqlite_master where type = 'table' and name = ?",
    )
    .get(name);
  return Boolean(row);
}

function safeJson(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

function normalizeRelExport(rel) {
  let s = String(rel ?? "").trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  if (s === "." || s === "/") return "";
  return s.replace(/\/+$/, "");
}

function languageIdFromPathExport(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".ts" || ext === ".tsx") return "typescript";
  if (ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") return "javascript";
  if (ext === ".json") return "json";
  if (ext === ".yml" || ext === ".yaml") return "yaml";
  if (ext === ".md") return "markdown";
  if (ext === ".py") return "python";
  if (ext === ".rs") return "rust";
  if (ext === ".go") return "go";
  if (ext === ".java") return "java";
  if (ext === ".c" || ext === ".h" || ext === ".cpp" || ext === ".hpp") return "cpp";
  if (ext === ".sh") return "shell";
  if (ext === ".css") return "css";
  if (ext === ".html") return "html";
  if (ext === ".swift") return "swift";
  return "plaintext";
}

function hasNullByteBuffer(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Walk each lane worktree on disk (export-time only) and embed shallow listTree-compatible rows
 * plus optional text file payloads for the Vite browser mock.
 */
function buildFilesBrowserSnapshot(lanes) {
  const MAX_DIRS = 220;
  const MAX_CONTENT_FILES = 48;
  const MAX_CONTENT_BYTES = 120_000;
  const trees = {};
  const contents = {};
  let dirsVisited = 0;
  let contentFiles = 0;
  let contentBytes = 0;

  const shouldCaptureContent = (relPath, size) => {
    if (size > 100_000) return false;
    return /\.(md|txt|json|ya?ml|ts|tsx|mjs|cjs|css|html|swift)$/i.test(relPath);
  };

  for (const lane of lanes) {
    const wsId = String(lane.id);
    const absRoot = path.resolve(String(lane.worktreePath ?? ""));
    const treeForWs = {};
    const contentsForWs = {};

    if (!existsSync(absRoot)) {
      trees[wsId] = treeForWs;
      contents[wsId] = contentsForWs;
      continue;
    }
    let rootStat;
    try {
      rootStat = statSync(absRoot);
    } catch {
      trees[wsId] = treeForWs;
      contents[wsId] = contentsForWs;
      continue;
    }
    if (!rootStat.isDirectory()) {
      trees[wsId] = treeForWs;
      contents[wsId] = contentsForWs;
      continue;
    }

    const queue = [];
    const seenDirs = new Set();
    const enqueue = (relKey) => {
      const key = normalizeRelExport(relKey);
      if (seenDirs.has(key)) return;
      seenDirs.add(key);
      queue.push(key);
    };
    enqueue("");

    while (queue.length && dirsVisited < MAX_DIRS) {
      const relParent = queue.shift();
      dirsVisited += 1;
      const absDir = relParent ? path.join(absRoot, relParent) : absRoot;
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        treeForWs[relParent] = [];
        continue;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
      });

      const nodes = [];
      for (const ent of entries) {
        const name = ent.name;
        if (name === ".git") continue;
        if (!relParent && (name === "node_modules" || name === ".ade")) continue;

        const rel = relParent ? `${relParent}/${name}` : name;
        const normalizedRel = normalizeRelExport(rel);

        if (ent.isDirectory()) {
          nodes.push({
            name,
            path: normalizedRel,
            type: "directory",
            changeStatus: null,
          });
          enqueue(normalizedRel);
        } else {
          nodes.push({
            name,
            path: normalizedRel,
            type: "file",
            changeStatus: null,
          });
          let st;
          try {
            st = statSync(path.join(absRoot, normalizedRel));
          } catch {
            continue;
          }
          if (
            contentFiles < MAX_CONTENT_FILES
            && contentBytes < MAX_CONTENT_BYTES
            && shouldCaptureContent(normalizedRel, st.size)
            && st.size > 0
          ) {
            try {
              const buf = readFileSync(path.join(absRoot, normalizedRel));
              if (hasNullByteBuffer(buf)) continue;
              const text = buf.toString("utf8");
              const textBytes = utf8ByteLength(text);
              if (textBytes > 100_000 || contentBytes + textBytes > MAX_CONTENT_BYTES) continue;
              contentsForWs[normalizedRel] = {
                content: text,
                encoding: "utf-8",
                size: st.size,
                languageId: languageIdFromPathExport(normalizedRel),
                isBinary: false,
              };
              contentFiles += 1;
              contentBytes += textBytes;
            } catch {
              // ignore unreadable files
            }
          }
        }
      }
      treeForWs[relParent] = nodes;
    }

    trees[wsId] = treeForWs;
    contents[wsId] = contentsForWs;
  }

  return { filesTreeByWorkspace: trees, filesContentsByWorkspace: contents };
}


function isChatToolType(toolType) {
  const normalized = String(toolType ?? "").trim().toLowerCase();
  return Boolean(
    normalized
      && (
        normalized === "codex-chat"
        || normalized === "claude-chat"
        || normalized === "opencode-chat"
        || normalized === "cursor"
        || normalized.endsWith("-chat")
      ),
  );
}

function transcriptPathCandidates(session, projectRoot) {
  const candidates = [];
  const rawPath = String(session.transcriptPath ?? "").trim();
  if (rawPath) {
    candidates.push(path.isAbsolute(rawPath) ? rawPath : path.resolve(projectRoot, rawPath));
  }
  candidates.push(
    path.join(projectRoot, ".ade", "transcripts", `${session.id}.chat.jsonl`),
    path.join(projectRoot, ".ade", "transcripts", "chat", `${session.id}.jsonl`),
  );
  return Array.from(new Set(candidates));
}

async function readTranscriptTail(filePath, maxTailBytes = MAX_CHAT_TRANSCRIPT_TAIL_BYTES) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    if (stat.size <= maxTailBytes) {
      return await handle.readFile({ encoding: "utf8" });
    }
    const windowStart = Math.max(0, stat.size - maxTailBytes);
    // Read one preceding byte when windowStart > 0 so we know whether the
    // window begins right after a newline (complete first event) or mid-line.
    const readStart = windowStart > 0 ? windowStart - 1 : 0;
    const length = stat.size - readStart;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, readStart + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (offset === 0) return "";
    const startsOnLineBoundary = windowStart === 0 || buffer[0] === 0x0a;
    const slice = windowStart > 0 ? buffer.subarray(1, offset) : buffer.subarray(0, offset);
    const text = slice.toString("utf8");
    if (startsOnLineBoundary) return text;
    // Discard the leading partial line (and any split leading UTF-8 code point).
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
  } finally {
    await handle.close();
  }
}

function parseChatTranscript(raw, sessionId, maxEvents = MAX_CHAT_TRANSCRIPT_EVENTS_PER_SESSION) {
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.length) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.type === "session_init") continue;
      if (parsed?.sessionId !== sessionId || !parsed?.event || typeof parsed.event !== "object") continue;
      events.push(parsed);
    } catch {
      // Ignore malformed transcript lines, matching the runtime transcript parser.
    }
  }
  return events.length > maxEvents
    ? events.slice(-maxEvents)
    : events;
}

async function buildChatTranscripts(sessions, projectRoot) {
  const transcripts = {};
  const chatSessions = sessions
    .filter((entry) => isChatToolType(entry.toolType))
    .slice(0, MAX_CHAT_TRANSCRIPT_SESSIONS);
  for (const session of chatSessions) {
    for (const candidate of transcriptPathCandidates(session, projectRoot)) {
      try {
        const raw = await readTranscriptTail(candidate);
        transcripts[session.id] = {
          path: candidate,
          events: parseChatTranscript(raw, session.id),
        };
        break;
      } catch (error) {
        if (error?.code !== "ENOENT") {
          console.warn(`[export-browser-mock-ade] Could not read transcript ${candidate}: ${error.message ?? error}`);
        }
      }
    }
  }
  return transcripts;
}

function allRows(db, sql, params = []) {
  return db.prepare(sql).all(...params);
}

function getRow(db, sql, params = []) {
  return db.prepare(sql).get(...params);
}

function maybeAll(db, table, sql, params = []) {
  return hasTable(db, table) ? allRows(db, sql, params) : [];
}

function normalizeBranchRef(ref) {
  const raw = String(ref ?? "main").trim() || "main";
  return raw.startsWith("refs/") ? raw : `refs/heads/${raw.replace(/^refs\/heads\//, "")}`;
}

function rowToPr(row) {
  return {
    id: String(row.id),
    laneId: String(row.lane_id),
    projectId: String(row.project_id),
    repoOwner: String(row.repo_owner ?? ""),
    repoName: String(row.repo_name ?? ""),
    githubPrNumber: Number(row.github_pr_number ?? 0),
    githubUrl: String(row.github_url ?? ""),
    githubNodeId: row.github_node_id ?? null,
    title: String(row.title ?? ""),
    state: row.state ?? "open",
    baseBranch: String(row.base_branch ?? "main"),
    headBranch: String(row.head_branch ?? ""),
    checksStatus: row.checks_status ?? "none",
    // ADE-135: the rollup's explanation and the required contexts that never
    // reported travel with the status, so an exported "not_run" can be
    // rendered with its reason instead of a bare muted badge.
    checksReason: row.checks_reason ?? null,
    checksMissingRequired: (() => {
      const parsed = safeJson(row.checks_missing_required, []);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    })(),
    reviewStatus: row.review_status ?? "none",
    additions: Number(row.additions ?? 0),
    deletions: Number(row.deletions ?? 0),
    lastSyncedAt: row.last_synced_at ?? null,
    createdAt: String(row.created_at ?? new Date().toISOString()),
    updatedAt: String(row.updated_at ?? row.created_at ?? new Date().toISOString()),
    creationStrategy: row.creation_strategy ?? null,
  };
}

function normalizeEscapedMarkdownNewlines(text) {
  if (typeof text !== "string" || !text.includes("\\")) return text;
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n")
    .replace(/\\t/g, "\t");
}

function normalizePrSnapshot(row) {
  const detail = safeJson(row.detail_json, null);
  const normalizedDetail =
    detail && typeof detail.body === "string"
      ? { ...detail, body: normalizeEscapedMarkdownNewlines(detail.body) }
      : detail;
  return {
    prId: String(row.pr_id),
    detail: normalizedDetail,
    status: safeJson(row.status_json, null),
    checks: safeJson(row.checks_json, []),
    reviews: safeJson(row.reviews_json, []),
    comments: safeJson(row.comments_json, []),
    files: safeJson(row.files_json, []),
    commits: safeJson(row.commits_json, []),
    updatedAt: row.updated_at ?? null,
  };
}

function latestConflictByLane(db, projectId) {
  const out = new Map();
  const rows = maybeAll(
    db,
    "conflict_predictions",
    `
      select lane_a_id, status, conflicting_files_json, overlap_files_json, predicted_at
      from conflict_predictions
      where project_id = ?
      order by predicted_at desc
    `,
    [projectId],
  );
  for (const row of rows) {
    if (!row.lane_a_id || out.has(row.lane_a_id)) continue;
    out.set(row.lane_a_id, {
      status: row.status,
      conflictingFiles: safeJson(row.conflicting_files_json, []),
      overlapFiles: safeJson(row.overlap_files_json, []),
      predictedAt: row.predicted_at ?? null,
    });
  }
  return out;
}

function buildRebaseNeeds({ db, lanes, prs, projectId }) {
  const conflicts = latestConflictByLane(db, projectId);
  const prByLane = new Map(prs.map((pr) => [pr.laneId, pr]));
  return lanes
    .filter((lane) => lane.laneType !== "primary")
    .map((lane) => {
      const state = lane.status ?? {};
      const conflict = conflicts.get(lane.id);
      const conflictFiles = Array.isArray(conflict?.conflictingFiles)
        ? conflict.conflictingFiles.map((file) => (typeof file === "string" ? file : file?.path)).filter(Boolean)
        : [];
      const behindBy = Number(state.behind ?? 0);
      const conflictPredicted = conflict?.status === "conflict" || conflictFiles.length > 0;
      if (behindBy <= 0 && !conflictPredicted) {
        return null;
      }
      return {
        laneId: lane.id,
        laneName: lane.name,
        kind: "lane_base",
        baseBranch: lane.baseRef ?? "main",
        behindBy,
        conflictPredicted,
        conflictingFiles: conflictFiles,
        prId: prByLane.get(lane.id)?.id ?? null,
      };
    })
    .filter(Boolean);
}

function isBotAuthor(author) {
  if (!author || typeof author !== "string") return false;
  const normalized = author.toLowerCase();
  return (
    normalized.endsWith("[bot]") ||
    normalized.endsWith("-bot") ||
    normalized === "dependabot" ||
    normalized.includes("dependabot")
  );
}

function buildGithubSnapshot({
  prs,
  lanes,
  prSnapshots = [],
}) {
  const snapshotByPrId = new Map(
    prSnapshots.map((snapshot) => [String(snapshot.prId), snapshot]),
  );
  return {
    repo: prs[0] ? { owner: prs[0].repoOwner, name: prs[0].repoName } : null,
    viewerLogin: null,
    syncedAt: new Date().toISOString(),
    repoPullRequests: prs.map((pr) => {
      const lane = lanes.find((candidate) => candidate.id === pr.laneId);
      const snapshot = snapshotByPrId.get(pr.id) ?? null;
      const detail = snapshot?.detail ?? null;
      const author =
        typeof detail?.author?.login === "string" ? detail.author.login : null;
      const labels = Array.isArray(detail?.labels) ? detail.labels : [];
      const comments = Array.isArray(snapshot?.comments) ? snapshot.comments : [];
      return {
        id: pr.id,
        scope: "repo",
        repoOwner: pr.repoOwner,
        repoName: pr.repoName,
        githubPrNumber: pr.githubPrNumber,
        githubUrl: pr.githubUrl,
        title: pr.title,
        state: pr.state,
        isDraft: pr.state === "draft",
        baseBranch: pr.baseBranch,
        headBranch: pr.headBranch,
        author,
        createdAt: pr.createdAt,
        updatedAt: pr.updatedAt,
        linkedPrId: pr.id,
        linkedLaneId: pr.laneId,
        linkedLaneName: lane?.name ?? pr.laneId,
        adeKind: "single",
        labels,
        isBot: isBotAuthor(author),
        commentCount: comments.length,
      };
    }),
    externalPullRequests: [],
  };
}

function buildOperations(db, projectId) {
  return maybeAll(
    db,
    "operations",
    `
      select
        o.id as id,
        o.lane_id as laneId,
        l.name as laneName,
        o.kind as kind,
        o.started_at as startedAt,
        o.ended_at as endedAt,
        o.status as status,
        o.pre_head_sha as preHeadSha,
        o.post_head_sha as postHeadSha,
        o.metadata_json as metadataJson
      from operations o
      left join lanes l on l.id = o.lane_id
      where o.project_id = ?
      order by o.started_at desc
      limit 500
    `,
    [projectId],
  );
}

function buildSessions(db, projectId) {
  return maybeAll(
    db,
    "terminal_sessions",
    `
      select ts.*, l.name as lane_name, l.lane_type as lane_type
      from terminal_sessions ts
      inner join lanes l on l.id = ts.lane_id
      where ts.archived_at is null
        and l.project_id = ?
      order by coalesce(ts.last_output_at, ts.ended_at, ts.started_at) desc
      limit 200
    `,
    [projectId],
  ).map((row) => ({
    id: row.id,
    laneId: row.lane_id,
    laneName: row.lane_name ?? row.lane_id,
    laneType: row.lane_type ?? null,
    ptyId: row.pty_id ?? null,
    tracked: Boolean(row.tracked),
    pinned: Boolean(row.pinned),
    manuallyNamed: Boolean(row.manually_named),
    goal: row.goal ?? null,
    toolType: row.tool_type ?? null,
    title: row.title ?? row.goal ?? "Session",
    status: row.status ?? "disposed",
    startedAt: row.started_at,
    endedAt: row.ended_at ?? null,
    archivedAt: row.archived_at ?? null,
    exitCode: row.exit_code ?? null,
    transcriptPath: row.transcript_path ?? "",
    headShaStart: row.head_sha_start ?? null,
    headShaEnd: row.head_sha_end ?? null,
    lastOutputPreview: row.last_output_preview ?? null,
    summary: row.summary ?? null,
    runtimeState: row.status === "running" ? "running" : "exited",
    resumeCommand: row.resume_command ?? null,
    resumeMetadata: safeJson(row.resume_metadata_json, null),
    chatSessionId: row.chat_session_id ?? null,
    workGroup: (() => {
      const parsed = safeJson(row.work_group_json, null);
      if (
        parsed
        && typeof parsed === "object"
        && !Array.isArray(parsed)
        && typeof parsed.id === "string"
        && parsed.id.trim().length > 0
        && typeof parsed.name === "string"
        && parsed.name.trim().length > 0
      ) {
        return parsed;
      }
      return null;
    })(),
    settledAt: row.settled_at ?? null,
    snoozedUntil: row.snoozed_until ?? null,
    statusNote: row.status_note ?? null,
    lastActivityAt: row.last_output_at ?? row.ended_at ?? row.started_at ?? null,
  }));
}


function emptyUsageSnapshot() {
  return {
    windows: [],
    pacing: {
      status: "on-track",
      projectedWeeklyPercent: 0,
      weekElapsedPercent: 0,
      expectedPercent: 0,
      deltaPercent: 0,
      etaHours: null,
      willLastToReset: true,
      resetsInHours: 168,
    },
    costs: [],
    adeCosts: [],
    extraUsage: [],
    lastPolledAt: new Date().toISOString(),
    errors: [],
  };
}

function buildUsageSnapshot() {
  const cachePath = path.join(os.homedir(), ".ade", "cache", "usage-snapshot.json");
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (parsed?.version === USAGE_SNAPSHOT_CACHE_VERSION && parsed?.snapshot && Array.isArray(parsed.snapshot.costs)) {
      const lastPolledAt = Date.parse(parsed.snapshot.lastPolledAt ?? "");
      if (!Number.isFinite(lastPolledAt) || Date.now() - lastPolledAt > USAGE_SNAPSHOT_CACHE_TTL_MS) {
        return emptyUsageSnapshot();
      }
      return parsed.snapshot;
    }
  } catch {
    // The native app will fill this cache after the first local scan.
  }
  return emptyUsageSnapshot();
}

/** `now` is taken once, before GitHub is read, so every range ends where the fetched data does. */
function usageRangeForPreset(preset, now = new Date()) {
  const until = now.toISOString();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (preset === "today") return { preset, since: startOfToday.toISOString(), until };
  if (preset === "7d") {
    const since = new Date(startOfToday);
    since.setDate(since.getDate() - 6);
    return { preset, since: since.toISOString(), until };
  }
  if (preset === "30d") {
    const since = new Date(startOfToday);
    since.setDate(since.getDate() - 29);
    return { preset, since: since.toISOString(), until };
  }
  return { preset: "all", since: null, until };
}

function nonNegativeInt(value) {
  const numberValue = Number(value ?? 0);
  return Number.isFinite(numberValue) ? Math.max(0, Math.floor(numberValue)) : 0;
}

function roundUsd(value) {
  const numberValue = Number(value ?? 0);
  return Number.isFinite(numberValue) ? Math.round(Math.max(0, numberValue) * 100) / 100 : 0;
}

function makeBrowserDailySkeleton(range) {
  const until = new Date(range.until);
  const untilMs = Number.isFinite(until.getTime()) ? until.getTime() : Date.now();
  const maxDays = range.preset === "today" ? 1 : range.preset === "7d" ? 7 : range.preset === "all" ? 90 : 30;
  const startMs = range.since
    ? Math.max(Date.parse(range.since), untilMs - (maxDays - 1) * 86_400_000)
    : untilMs - (maxDays - 1) * 86_400_000;
  const start = new Date(startMs);
  start.setHours(0, 0, 0, 0);

  const points = [];
  for (let index = 0; index < maxDays; index += 1) {
    const date = new Date(start.getTime() + index * 86_400_000);
    if (date.getTime() > untilMs + 86_400_000) break;
    points.push({
      date: date.toISOString().slice(0, 10),
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      commits: 0,
      prs: 0,
      insertions: 0,
      deletions: 0,
      filesChanged: 0,
      sessions: 0,
    });
  }
  return points;
}

function getCtoState(db, projectId) {
  const identityRow = hasTable(db, "cto_identity_state")
    ? getRow(db, "select payload_json from cto_identity_state where project_id = ? order by updated_at desc limit 1", [projectId])
    : null;
  return {
    identity: safeJson(identityRow?.payload_json, null),
    recentSessions: [],
  };
}

function inUsageRange(iso, range) {
  const timestamp = Date.parse(iso ?? "");
  if (!Number.isFinite(timestamp)) return false;
  if (range.since && timestamp < Date.parse(range.since)) return false;
  return timestamp <= Date.parse(range.until);
}

function addStatsDaily(points, dateIso, patch) {
  const date = Number.isFinite(Date.parse(dateIso ?? "")) ? new Date(Date.parse(dateIso)).toISOString().slice(0, 10) : null;
  if (!date) return;
  const point = points.find((candidate) => candidate.date === date);
  if (!point) return;
  point.commits += nonNegativeInt(patch.commits);
  point.prs += nonNegativeInt(patch.prs);
  point.insertions += nonNegativeInt(patch.insertions);
  point.deletions += nonNegativeInt(patch.deletions);
  point.filesChanged += nonNegativeInt(patch.filesChanged);
}

/** One preset's GitHub numbers, sliced from the activity fetched once. */
function buildGithubStatsForBrowser(range, activity) {
  const daily = makeBrowserDailySkeleton(range);
  // Strictly later: rows that share the oldest time seen may sit on a page that never arrived.
  const tooFarBack = activity.coveredSince && (!range.since || Date.parse(range.since) <= Date.parse(activity.coveredSince));
  const error = activity.error ?? (tooFarBack ? `gh did not finish in ${GITHUB_STATS_DEADLINE_MS / 1000} s; complete only since ${activity.coveredSince.slice(0, 10)}` : null);
  if (error) {
    return {
      repo: null,
      available: false,
      lastFetchedAt: null,
      error,
      commitsCreated: 0,
      prsTracked: 0,
      prsOpen: 0,
      prsMerged: 0,
      prsClosed: 0,
      prAdditions: 0,
      prDeletions: 0,
      filesChanged: 0,
      daily,
    };
  }
  const { prRows } = activity;
  const mergedPrs = prRows.filter((pr) => inUsageRange(pr.mergedAt, range));
  const closedPrs = prRows.filter((pr) => inUsageRange(pr.closedAt, range));
  const createdPrs = prRows.filter((pr) => inUsageRange(pr.createdAt, range));
  const commits = activity.commitDates.filter((date) => inUsageRange(date, range));
  for (const date of commits) addStatsDaily(daily, date, { commits: 1 });
  for (const pr of createdPrs) addStatsDaily(daily, pr.createdAt, { prs: 1 });
  for (const pr of mergedPrs) {
    addStatsDaily(daily, pr.mergedAt, {
      insertions: pr.additions,
      deletions: pr.deletions,
      filesChanged: pr.changedFiles,
    });
  }
  return {
    repo: activity.repo,
    available: true,
    lastFetchedAt: new Date().toISOString(),
    error: null,
    commitsCreated: commits.length,
    prsTracked: createdPrs.length,
    prsOpen: createdPrs.filter((pr) => String(pr.state ?? "").toUpperCase() === "OPEN").length,
    prsMerged: mergedPrs.length,
    prsClosed: closedPrs.filter((pr) => String(pr.state ?? "").toUpperCase() === "CLOSED").length,
    prAdditions: mergedPrs.reduce((sum, pr) => sum + nonNegativeInt(pr.additions), 0),
    prDeletions: mergedPrs.reduce((sum, pr) => sum + nonNegativeInt(pr.deletions), 0),
    filesChanged: mergedPrs.reduce((sum, pr) => sum + nonNegativeInt(pr.changedFiles), 0),
    daily,
  };
}

function buildUsageStatsFromSnapshot(usageSnapshot, preset) {
  const providerMap = new Map();
  const modelMap = new Map();
  const dailyTokens = new Map();
  const costs = Array.isArray(usageSnapshot?.costs) ? usageSnapshot.costs : [];
  for (const cost of costs) {
    if (!cost || typeof cost.provider !== "string") continue;
    const breakdown = cost.tokenBreakdownByPreset?.[preset] ?? cost.tokenBreakdown;
    if (!breakdown || typeof breakdown !== "object") continue;
    const rangeCost = Number(cost.costUsdByPreset?.[preset] ?? (preset === "today" ? cost.todayCostUsd : cost.last30dCostUsd) ?? 0);
    const providerTotal = Object.values(breakdown).reduce((sum, entry) => (
      sum + nonNegativeInt(entry?.input) + nonNegativeInt(entry?.output) + nonNegativeInt(entry?.cached) + nonNegativeInt(entry?.cacheWrite)
    ), 0);
    const provider = providerMap.get(cost.provider) ?? {
      provider: cost.provider,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      rangeCostUsd: 0,
      todayCostUsd: Number(cost.todayCostUsd ?? 0),
      last30dCostUsd: Number(cost.last30dCostUsd ?? 0),
    };
    provider.rangeCostUsd += Number.isFinite(rangeCost) ? rangeCost : 0;
    for (const [model, entry] of Object.entries(breakdown)) {
      const input = nonNegativeInt(entry?.input);
      const output = nonNegativeInt(entry?.output);
      const cached = nonNegativeInt(entry?.cached) + nonNegativeInt(entry?.cacheWrite);
      const total = input + output + cached;
      const share = providerTotal > 0 ? total / providerTotal : 0;
      const modelCost = Number(entry?.costUsd ?? rangeCost * share) || 0;
      provider.inputTokens += input;
      provider.outputTokens += output;
      provider.cachedTokens += cached;
      provider.totalTokens += total;
      const modelKey = `${cost.provider}\u0000${model}`;
      const modelSummary = modelMap.get(modelKey) ?? {
        provider: cost.provider,
        model,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      modelSummary.inputTokens += input;
      modelSummary.outputTokens += output;
      modelSummary.cachedTokens += cached;
      modelSummary.totalTokens += total;
      modelSummary.costUsd += modelCost;
      modelMap.set(modelKey, modelSummary);
    }
    providerMap.set(cost.provider, provider);

    const daily = cost.dailyTokensByPreset?.[preset] ?? {};
    for (const [date, value] of Object.entries(daily)) {
      dailyTokens.set(date, (dailyTokens.get(date) ?? 0) + nonNegativeInt(value));
    }
  }
  const providers = Array.from(providerMap.values())
    .map((provider) => ({ ...provider, rangeCostUsd: roundUsd(provider.rangeCostUsd) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.rangeCostUsd - a.rangeCostUsd);
  const models = Array.from(modelMap.values())
    .map((model) => ({ ...model, costUsd: roundUsd(model.costUsd) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);
  return {
    providers,
    models,
    inputTokens: providers.reduce((sum, provider) => sum + provider.inputTokens, 0),
    outputTokens: providers.reduce((sum, provider) => sum + provider.outputTokens, 0),
    cachedTokens: providers.reduce((sum, provider) => sum + provider.cachedTokens, 0),
    costRangeUsd: roundUsd(providers.reduce((sum, provider) => sum + provider.rangeCostUsd, 0)),
    cost30dUsd: roundUsd(providers.reduce((sum, provider) => sum + provider.last30dCostUsd, 0)),
    costTodayUsd: roundUsd(providers.reduce((sum, provider) => sum + provider.todayCostUsd, 0)),
    dailyTokens,
  };
}

function mergeUsageTokensIntoDaily(points, dailyTokens) {
  for (const point of points) {
    const tokens = nonNegativeInt(dailyTokens.get(point.date));
    point.inputTokens += tokens;
    point.totalTokens += tokens;
  }
}

function buildStatsDashboardStats(preset, usageSnapshot, githubActivity, now) {
  const range = usageRangeForPreset(preset, now);
  const github = buildGithubStatsForBrowser(range, githubActivity);
  const usage = buildUsageStatsFromSnapshot(usageSnapshot, preset);
  mergeUsageTokensIntoDaily(github.daily, usage.dailyTokens);
  const totalTokens = usage.inputTokens + usage.outputTokens + usage.cachedTokens;
  return {
    generatedAt: new Date().toISOString(),
    range,
    summary: {
      totalTokens,
      tokenTotalSource: "provider_logs",
      observedProviderTokens: totalTokens,
      observedProviderInputTokens: usage.inputTokens,
      observedProviderOutputTokens: usage.outputTokens,
      observedProviderCachedTokens: usage.cachedTokens,
      observedProviderCostRangeUsd: usage.costRangeUsd,
      observedProviderCost30dUsd: usage.cost30dUsd,
      observedProviderCostTodayUsd: usage.costTodayUsd,
      adeRuntimeTokens: 0,
      adeRuntimeInputTokens: 0,
      adeRuntimeOutputTokens: 0,
      adeRuntimeCachedTokens: 0,
      adeRuntimeCostRangeUsd: 0,
      adeRuntimeCost30dUsd: 0,
      adeRuntimeCostTodayUsd: 0,
      adeTotalTokens: 0,
      adeTotalCostRangeUsd: 0,
      trackedAdeTokens: 0,
      trackedAdeInputTokens: 0,
      trackedAdeOutputTokens: 0,
      trackedAdeCalls: 0,
      trackedAdeDurationMs: 0,
      workerTokens: 0,
      workerCostUsd: 0,
      chatSessions: 0,
      terminalSessions: 0,
      activeLanes: 0,
      lanesCreated: 0,
      lanesArchived: 0,
      lanesDeleted: 0,
      commitsCreated: github.commitsCreated,
      pushOperations: 0,
      prLandings: github.prsMerged,
      prsTracked: github.prsTracked,
      prsOpen: github.prsOpen,
      prsMerged: github.prsMerged,
      prsClosed: github.prsClosed,
      prAdditions: github.prAdditions,
      prDeletions: github.prDeletions,
      filesChanged: github.filesChanged,
      insertions: github.prAdditions,
      deletions: github.prDeletions,
      artifactsCaptured: 0,
      automationRuns: 0,
      workerRuns: 0,
    },
    providers: usage.providers,
    models: usage.models,
    adeProviders: [],
    adeModels: [],
    agentProviders: [],
    agentModels: [],
    features: [],
    lanes: [],
    activities: [],
    daily: github.daily,
    github: {
      repo: github.repo,
      available: github.available,
      lastFetchedAt: github.lastFetchedAt,
      error: github.error,
    },
    sourceNotes: [],
  };
}

function buildAutomations(db, projectId) {
  const runs = maybeAll(
    db,
    "automation_runs",
    "select * from automation_runs where project_id = ? order by started_at desc limit 100",
    [projectId],
  ).map((row) => ({
    id: row.id,
    automationId: row.automation_id,
    chatSessionId: row.chat_session_id,
    triggerType: row.trigger_type,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    status: row.status,
    executionKind: row.execution_kind,
    actionsCompleted: Number(row.actions_completed ?? 0),
    actionsTotal: Number(row.actions_total ?? 0),
    errorMessage: row.error_message,
    spendUsd: row.spend_usd,
    confidence: safeJson(row.confidence_json, null),
    triggerMetadata: safeJson(row.trigger_metadata, null),
    summary: row.summary,
    billingCode: row.billing_code,
  }));
  const ingressEvents = maybeAll(
    db,
    "automation_ingress_events",
    "select * from automation_ingress_events where project_id = ? order by received_at desc limit 100",
    [projectId],
  ).map((row) => ({
    id: row.id,
    source: row.source,
    eventKey: row.event_key,
    automationIds: safeJson(row.automation_ids_json, []),
    triggerType: row.trigger_type,
    eventName: row.event_name,
    status: row.status,
    summary: row.summary,
    errorMessage: row.error_message,
    cursor: row.cursor,
    receivedAt: row.received_at,
  }));
  return { rules: [], runs, ingressEvents };
}

function truncateStringsDeep(value, maxStringBytes, depth = 0) {
  if (typeof value === "string") {
    return truncateUtf8String(value, maxStringBytes);
  }
  if (value == null || typeof value !== "object" || depth > 12) return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = truncateStringsDeep(value[i], maxStringBytes, depth + 1);
    }
    return value;
  }
  for (const key of Object.keys(value)) {
    value[key] = truncateStringsDeep(value[key], maxStringBytes, depth + 1);
  }
  return value;
}

function trimOperationMetadataJson(rawJson, maxBytes) {
  if (typeof rawJson !== "string") return rawJson;
  if (utf8ByteLength(rawJson) <= maxBytes) return rawJson;
  const parsed = safeJson(rawJson, null);
  if (parsed == null || typeof parsed !== "object") return null;
  for (const strLimit of [128, 48, 16]) {
    const trimmed = truncateStringsDeep(structuredClone(parsed), strLimit);
    const encoded = JSON.stringify(trimmed);
    if (utf8ByteLength(encoded) <= maxBytes) return encoded;
  }
  if (!Array.isArray(parsed)) {
    const compact = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value == null || typeof value === "boolean" || typeof value === "number") {
        compact[key] = value;
      } else if (typeof value === "string") {
        compact[key] = truncateUtf8String(value, 64);
      }
      if (utf8ByteLength(JSON.stringify(compact)) > maxBytes) {
        delete compact[key];
        break;
      }
    }
    const encoded = JSON.stringify(compact);
    if (utf8ByteLength(encoded) <= maxBytes) return encoded;
  }
  return null;
}

function trimPrSnapshotDetail(entry, { bodyBytes, commentBytes, patchBytes, maxFiles, maxComments, maxReviews, maxChecks, maxCommits }) {
  if (!entry || typeof entry !== "object") return entry;
  if (entry.detail && typeof entry.detail === "object" && typeof entry.detail.body === "string") {
    entry.detail.body = truncateUtf8String(entry.detail.body, bodyBytes);
  }
  if (Array.isArray(entry.comments)) {
    const keptComments = maxComments > 0 ? entry.comments.slice(-maxComments) : [];
    entry.comments = keptComments.map((comment) => {
      if (comment && typeof comment === "object" && typeof comment.body === "string") {
        return { ...comment, body: truncateUtf8String(comment.body, commentBytes) };
      }
      return comment;
    });
  }
  if (Array.isArray(entry.files)) {
    entry.files = entry.files.slice(0, Math.max(0, maxFiles)).map((file) => {
      if (file && typeof file === "object" && typeof file.patch === "string") {
        return patchBytes > 0
          ? { ...file, patch: truncateUtf8String(file.patch, patchBytes) }
          : { ...file, patch: "" };
      }
      return file;
    });
  }
  if (Array.isArray(entry.reviews)) {
    const keptReviews = maxReviews > 0 ? entry.reviews.slice(-maxReviews) : [];
    entry.reviews = keptReviews.map((review) => {
      if (review && typeof review === "object" && typeof review.body === "string") {
        return { ...review, body: truncateUtf8String(review.body, commentBytes) };
      }
      return review;
    });
  }
  if (Array.isArray(entry.checks)) entry.checks = entry.checks.slice(0, Math.max(0, maxChecks));
  if (Array.isArray(entry.commits)) entry.commits = maxCommits > 0 ? entry.commits.slice(-maxCommits) : [];
  return entry;
}

function orderedTranscriptIds(snapshot) {
  const transcripts = snapshot.chatTranscripts;
  if (!transcripts || typeof transcripts !== "object") return [];
  const present = new Set(Object.keys(transcripts));
  const ordered = [];
  if (Array.isArray(snapshot.sessions)) {
    for (const session of snapshot.sessions) {
      const id = String(session?.id ?? "");
      if (id && present.has(id)) {
        ordered.push(id);
        present.delete(id);
      }
    }
  }
  for (const id of present) ordered.push(id);
  return ordered;
}

function trimChatTranscripts(snapshot, { maxSessions, maxEventsPerSession, maxStringBytes }) {
  const transcripts = snapshot.chatTranscripts;
  if (!transcripts || typeof transcripts !== "object") return;
  const keptIds = orderedTranscriptIds(snapshot).slice(0, Math.max(0, maxSessions));
  const next = {};
  for (const id of keptIds) {
    const entry = transcripts[id];
    if (!entry || typeof entry !== "object") continue;
    const rawEvents = Array.isArray(entry.events) ? entry.events : [];
    const sliced = maxEventsPerSession > 0 ? rawEvents.slice(-maxEventsPerSession) : [];
    const events = maxStringBytes > 0
      ? sliced.map((ev) => truncateStringsDeep(ev, maxStringBytes))
      : sliced;
    next[id] = { ...entry, events };
  }
  snapshot.chatTranscripts = next;
}

function trimFilesContents(snapshot, targetTotalEntries, maxFileBytes) {
  const byWs = snapshot.filesContentsByWorkspace;
  if (!byWs || typeof byWs !== "object") return;
  const entries = [];
  for (const [wsId, files] of Object.entries(byWs)) {
    if (!files || typeof files !== "object") continue;
    for (const [relPath, payload] of Object.entries(files)) {
      const content = typeof payload?.content === "string" ? payload.content : "";
      entries.push({ wsId, relPath, bytes: utf8ByteLength(content), payload });
    }
  }
  // Keep smaller, representative files first when shrinking so the Files preview
  // retains breadth instead of one single huge file consuming the budget.
  entries.sort((a, b) => a.bytes - b.bytes);
  const kept = entries.slice(0, Math.max(0, targetTotalEntries));
  const next = {};
  for (const wsId of Object.keys(byWs)) next[wsId] = {};
  for (const item of kept) {
    const payload = item.payload && typeof item.payload === "object"
      ? {
          ...item.payload,
          ...(typeof item.payload.content === "string" && maxFileBytes >= 0
            ? { content: truncateUtf8String(item.payload.content, maxFileBytes) }
            : {}),
        }
      : item.payload;
    next[item.wsId][item.relPath] = payload;
  }
  snapshot.filesContentsByWorkspace = next;
}

function trimFilesTrees(snapshot, maxDirsPerWorkspace, maxNodesPerDir) {
  const byWs = snapshot.filesTreeByWorkspace;
  if (!byWs || typeof byWs !== "object") return;
  const next = {};
  for (const [wsId, tree] of Object.entries(byWs)) {
    if (!tree || typeof tree !== "object") {
      next[wsId] = {};
      continue;
    }
    const keys = Object.keys(tree).sort((a, b) => {
      if (a === "" && b !== "") return -1;
      if (b === "" && a !== "") return 1;
      const depthA = a ? a.split("/").length : 0;
      const depthB = b ? b.split("/").length : 0;
      return depthA - depthB || a.localeCompare(b);
    });
    const trimmedTree = {};
    for (const key of keys.slice(0, Math.max(0, maxDirsPerWorkspace))) {
      const nodes = Array.isArray(tree[key]) ? tree[key] : [];
      trimmedTree[key] = nodes.slice(0, Math.max(0, maxNodesPerDir));
    }
    next[wsId] = trimmedTree;
  }
  snapshot.filesTreeByWorkspace = next;
}

function sampleKeepCount(length, minKeep) {
  if (length <= minKeep) return length;
  return Math.max(minKeep, Math.floor(length / 2));
}

function shrinkPrsAndGithub(snapshot, maxPrs) {
  if (!Array.isArray(snapshot.prs)) return;
  const activeLaneIds = new Set(
    Array.isArray(snapshot.lanes) ? snapshot.lanes.map((lane) => String(lane?.id ?? "")) : [],
  );
  const prioritized = [
    ...snapshot.prs.filter((pr) => activeLaneIds.has(String(pr?.laneId ?? ""))),
    ...snapshot.prs.filter((pr) => !activeLaneIds.has(String(pr?.laneId ?? ""))),
  ].slice(0, Math.max(0, maxPrs));
  snapshot.prs = prioritized;
  const keptPrIds = new Set(prioritized.map((pr) => String(pr?.id ?? "")));
  if (Array.isArray(snapshot.prSnapshots)) {
    snapshot.prSnapshots = snapshot.prSnapshots.filter((entry) => keptPrIds.has(String(entry?.prId ?? "")));
  }
  if (snapshot.githubSnapshot && typeof snapshot.githubSnapshot === "object") {
    if (Array.isArray(snapshot.githubSnapshot.repoPullRequests)) {
      snapshot.githubSnapshot.repoPullRequests = snapshot.githubSnapshot.repoPullRequests
        .filter((pr) => keptPrIds.has(String(pr?.id ?? "")))
        .slice(0, Math.max(0, maxPrs));
    }
    if (Array.isArray(snapshot.githubSnapshot.externalPullRequests)) {
      snapshot.githubSnapshot.externalPullRequests = snapshot.githubSnapshot.externalPullRequests.slice(0, Math.max(0, maxPrs));
    }
  }
}

function shrinkSessionsAndTranscripts(snapshot, maxSessions) {
  if (!Array.isArray(snapshot.sessions)) return;
  const prioritized = [
    ...snapshot.sessions.filter((session) => session?.pinned || session?.status === "running"),
    ...snapshot.sessions.filter((session) => !session?.pinned && session?.status !== "running"),
  ].slice(0, Math.max(0, maxSessions));
  snapshot.sessions = prioritized;
  if (snapshot.chatTranscripts && typeof snapshot.chatTranscripts === "object") {
    const keptIds = new Set(prioritized.map((session) => String(session?.id ?? "")));
    for (const id of Object.keys(snapshot.chatTranscripts)) {
      if (!keptIds.has(id)) delete snapshot.chatTranscripts[id];
    }
  }
}

function shrinkLanes(snapshot, maxLanes) {
  if (!Array.isArray(snapshot.lanes)) return;
  const primary = snapshot.lanes.filter((lane) => lane?.laneType === "primary");
  const others = snapshot.lanes.filter((lane) => lane?.laneType !== "primary");
  snapshot.lanes = [...primary, ...others].slice(0, Math.max(0, maxLanes));
  const keptLaneIds = new Set(snapshot.lanes.map((lane) => String(lane?.id ?? "")));
  if (Array.isArray(snapshot.rebaseNeeds)) {
    snapshot.rebaseNeeds = snapshot.rebaseNeeds.filter((need) => keptLaneIds.has(String(need?.laneId ?? "")));
  }
  if (snapshot.filesTreeByWorkspace && typeof snapshot.filesTreeByWorkspace === "object") {
    for (const wsId of Object.keys(snapshot.filesTreeByWorkspace)) {
      if (!keptLaneIds.has(wsId)) delete snapshot.filesTreeByWorkspace[wsId];
    }
  }
  if (snapshot.filesContentsByWorkspace && typeof snapshot.filesContentsByWorkspace === "object") {
    for (const wsId of Object.keys(snapshot.filesContentsByWorkspace)) {
      if (!keptLaneIds.has(wsId)) delete snapshot.filesContentsByWorkspace[wsId];
    }
  }
}

/**
 * Serialize `snapshot` as compact JSON strictly within `maxBytes` UTF-8 bytes.
 *
 * Trims progressively so a realistic `ade-web` preview keeps representative
 * recent data across lanes, PRs, sessions, transcripts, operations, and files
 * before dropping optional collections completely under tight budgets.
 */
export function serializeSnapshotWithinBudget(snapshot, maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES) {
  if (!Number.isFinite(maxBytes) || Math.floor(maxBytes) <= 0) {
    throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
  }
  const budget = Math.floor(maxBytes);
  const encode = (value) => `${JSON.stringify(value)}\n`;

  const initialJson = encode(snapshot);
  const initialBytes = utf8ByteLength(initialJson);
  if (initialBytes <= budget) {
    return {
      json: initialJson,
      bytes: initialBytes,
      initialBytes,
      budget,
      trimmed: false,
      trimmedSections: [],
      snapshot,
    };
  }

  const working = structuredClone(snapshot);
  const trimmedSections = new Set();
  const check = () => {
    const json = encode(working);
    const bytes = utf8ByteLength(json);
    return bytes <= budget
      ? {
          json,
          bytes,
          initialBytes,
          budget,
          trimmed: true,
          trimmedSections: Array.from(trimmedSections),
          snapshot: working,
        }
      : null;
  };

  // Stage 1: bound oversized string leaves and bulky nested payloads while
  // keeping representative rows across every surface.
  if (working.chatTranscripts && typeof working.chatTranscripts === "object" && Object.keys(working.chatTranscripts).length > 0) {
    trimChatTranscripts(working, { maxSessions: 24, maxEventsPerSession: 120, maxStringBytes: 2048 });
    trimmedSections.add("chatTranscripts");
    const hit = check();
    if (hit) return hit;
  }
  if (Array.isArray(working.prSnapshots) && working.prSnapshots.length > 0) {
    working.prSnapshots = working.prSnapshots.map((entry) =>
      trimPrSnapshotDetail(entry, {
        bodyBytes: 2048,
        commentBytes: 600,
        patchBytes: 512,
        maxFiles: 25,
        maxComments: 20,
        maxReviews: 20,
        maxChecks: 25,
        maxCommits: 15,
      }));
    trimmedSections.add("prSnapshots");
    const hit = check();
    if (hit) return hit;
  }
  if (Array.isArray(working.operations) && working.operations.length > 0) {
    for (const op of working.operations) {
      if (op && typeof op === "object" && typeof op.metadataJson === "string") {
        op.metadataJson = trimOperationMetadataJson(op.metadataJson, 512);
      }
    }
    trimmedSections.add("operations");
    const hit = check();
    if (hit) return hit;
  }
  if (Array.isArray(working.sessions) && working.sessions.length > 0) {
    for (const session of working.sessions) {
      if (!session || typeof session !== "object") continue;
      if (typeof session.lastOutputPreview === "string") {
        session.lastOutputPreview = truncateUtf8String(session.lastOutputPreview, 512);
      }
      if (typeof session.summary === "string") {
        session.summary = truncateUtf8String(session.summary, 512);
      }
      if (session.resumeMetadata != null && utf8ByteLength(JSON.stringify(session.resumeMetadata)) > 512) {
        session.resumeMetadata = null;
      }
    }
    trimmedSections.add("sessions");
    const hit = check();
    if (hit) return hit;
  }
  if (working.automations && typeof working.automations === "object") {
    if (Array.isArray(working.automations.runs)) {
      for (const run of working.automations.runs) {
        if (!run || typeof run !== "object") continue;
        if (typeof run.summary === "string") run.summary = truncateUtf8String(run.summary, 512);
        if (typeof run.errorMessage === "string") run.errorMessage = truncateUtf8String(run.errorMessage, 512);
        if (run.triggerMetadata != null && utf8ByteLength(JSON.stringify(run.triggerMetadata)) > 512) {
          run.triggerMetadata = null;
        }
      }
    }
    if (Array.isArray(working.automations.ingressEvents)) {
      for (const ev of working.automations.ingressEvents) {
        if (!ev || typeof ev !== "object") continue;
        if (typeof ev.summary === "string") ev.summary = truncateUtf8String(ev.summary, 512);
        if (typeof ev.errorMessage === "string") ev.errorMessage = truncateUtf8String(ev.errorMessage, 512);
      }
    }
    trimmedSections.add("automations");
    const hit = check();
    if (hit) return hit;
  }

  // Stage 2: proportional sampling rounds across bulky collections, keeping
  // recent representative items across all surfaces rather than zeroing one
  // surface while another consumes the whole budget.
  const transcriptTiers = [
    { maxSessions: 16, maxEventsPerSession: 60, maxStringBytes: 1024 },
    { maxSessions: 8, maxEventsPerSession: 25, maxStringBytes: 512 },
    { maxSessions: 4, maxEventsPerSession: 10, maxStringBytes: 256 },
    { maxSessions: 2, maxEventsPerSession: 4, maxStringBytes: 128 },
  ];
  const fileContentTiers = [
    { entries: 24, maxFileBytes: 16_384 },
    { entries: 12, maxFileBytes: 8_192 },
    { entries: 4, maxFileBytes: 4_096 },
    { entries: 0, maxFileBytes: 0 },
  ];
  const prSnapshotTiers = [
    { maxCount: 40, bodyBytes: 1024, commentBytes: 300, patchBytes: 0, maxFiles: 12, maxComments: 8, maxReviews: 8, maxChecks: 12, maxCommits: 8 },
    { maxCount: 16, bodyBytes: 512, commentBytes: 160, patchBytes: 0, maxFiles: 6, maxComments: 4, maxReviews: 4, maxChecks: 6, maxCommits: 4 },
    { maxCount: 6, bodyBytes: 256, commentBytes: 120, patchBytes: 0, maxFiles: 3, maxComments: 2, maxReviews: 2, maxChecks: 4, maxCommits: 2 },
    { maxCount: 2, bodyBytes: 128, commentBytes: 0, patchBytes: 0, maxFiles: 0, maxComments: 0, maxReviews: 0, maxChecks: 2, maxCommits: 0 },
  ];
  const fileTreeTiers = [
    { maxDirs: 60, maxNodes: 80 },
    { maxDirs: 20, maxNodes: 40 },
    { maxDirs: 6, maxNodes: 20 },
    { maxDirs: 1, maxNodes: 12 },
  ];

  for (let round = 0; round < 4; round += 1) {
    if (working.chatTranscripts && Object.keys(working.chatTranscripts).length > 0) {
      trimChatTranscripts(working, transcriptTiers[round]);
      trimmedSections.add("chatTranscripts");
      const hit = check();
      if (hit) return hit;
    }
    if (working.filesContentsByWorkspace && Object.keys(working.filesContentsByWorkspace).length > 0) {
      trimFilesContents(working, fileContentTiers[round].entries, fileContentTiers[round].maxFileBytes);
      trimmedSections.add("filesContentsByWorkspace");
      const hit = check();
      if (hit) return hit;
    }
    if (Array.isArray(working.prSnapshots) && working.prSnapshots.length > 0) {
      const tier = prSnapshotTiers[round];
      working.prSnapshots = working.prSnapshots
        .slice(0, tier.maxCount)
        .map((entry) => trimPrSnapshotDetail(entry, tier));
      trimmedSections.add("prSnapshots");
      const hit = check();
      if (hit) return hit;
    }
    if (working.filesTreeByWorkspace && Object.keys(working.filesTreeByWorkspace).length > 0) {
      trimFilesTrees(working, fileTreeTiers[round].maxDirs, fileTreeTiers[round].maxNodes);
      trimmedSections.add("filesTreeByWorkspace");
      const hit = check();
      if (hit) return hit;
    }
    if (Array.isArray(working.operations) && working.operations.length > 10) {
      working.operations = working.operations.slice(0, sampleKeepCount(working.operations.length, 10));
      trimmedSections.add("operations");
      const hit = check();
      if (hit) return hit;
    }
    if (working.automations && typeof working.automations === "object") {
      if (Array.isArray(working.automations.runs) && working.automations.runs.length > 5) {
        working.automations.runs = working.automations.runs.slice(0, sampleKeepCount(working.automations.runs.length, 5));
        trimmedSections.add("automations");
      }
      if (Array.isArray(working.automations.ingressEvents) && working.automations.ingressEvents.length > 5) {
        working.automations.ingressEvents = working.automations.ingressEvents.slice(0, sampleKeepCount(working.automations.ingressEvents.length, 5));
        trimmedSections.add("automations");
      }
      const hit = check();
      if (hit) return hit;
    }
    if (Array.isArray(working.sessions) && working.sessions.length > 10) {
      shrinkSessionsAndTranscripts(working, sampleKeepCount(working.sessions.length, 10));
      trimmedSections.add("sessions");
      const hit = check();
      if (hit) return hit;
    }
    if (Array.isArray(working.prs) && working.prs.length > 10) {
      shrinkPrsAndGithub(working, sampleKeepCount(working.prs.length, 10));
      trimmedSections.add("prs");
      const hit = check();
      if (hit) return hit;
    }
  }

  // Stage 3: hard shed of optional collections in priority order when budget is
  // tight, preserving core project/lane metadata for as long as possible.
  // Each step returns whether it mutated `working` so sparse snapshots never
  // grow and `encode(working)` runs at most once per mutating step.
  const shedSteps = [
    ["chatTranscripts", () => {
      if (!working.chatTranscripts || Object.keys(working.chatTranscripts).length === 0) return false;
      working.chatTranscripts = {};
      return true;
    }],
    ["filesContentsByWorkspace", () => {
      if (!working.filesContentsByWorkspace || Object.keys(working.filesContentsByWorkspace).length === 0) return false;
      working.filesContentsByWorkspace = {};
      return true;
    }],
    ["prSnapshots", () => {
      if (!Array.isArray(working.prSnapshots) || working.prSnapshots.length === 0) return false;
      working.prSnapshots = [];
      return true;
    }],
    ["filesTreeByWorkspace", () => {
      if (!working.filesTreeByWorkspace || Object.keys(working.filesTreeByWorkspace).length === 0) return false;
      working.filesTreeByWorkspace = {};
      return true;
    }],
    ["operations", () => {
      if (!Array.isArray(working.operations) || working.operations.length === 0) return false;
      working.operations = [];
      return true;
    }],
    ["automations", () => {
      const a = working.automations;
      if (!a || typeof a !== "object") return false;
      const hasData = (Array.isArray(a.rules) && a.rules.length > 0)
        || (Array.isArray(a.runs) && a.runs.length > 0)
        || (Array.isArray(a.ingressEvents) && a.ingressEvents.length > 0);
      if (!hasData) return false;
      working.automations = { rules: [], runs: [], ingressEvents: [] };
      return true;
    }],
    ["sessions", () => {
      if (!Array.isArray(working.sessions) || working.sessions.length <= 5) return false;
      shrinkSessionsAndTranscripts(working, 5);
      return true;
    }],
    ["sessions", () => {
      if (!Array.isArray(working.sessions) || working.sessions.length === 0) return false;
      shrinkSessionsAndTranscripts(working, 0);
      return true;
    }],
    ["prs", () => {
      if (!Array.isArray(working.prs) || working.prs.length <= 5) return false;
      shrinkPrsAndGithub(working, 5);
      return true;
    }],
    ["prs", () => {
      if (!Array.isArray(working.prs) || working.prs.length === 0) return false;
      shrinkPrsAndGithub(working, 0);
      return true;
    }],
    ["adeUsageStatsByPreset", () => {
      if (!working.adeUsageStatsByPreset || Object.keys(working.adeUsageStatsByPreset).length === 0) return false;
      working.adeUsageStatsByPreset = {};
      return true;
    }],
    ["usageSnapshot", () => {
      if (!working.usageSnapshot || typeof working.usageSnapshot !== "object") return false;
      const replacement = emptyUsageSnapshot();
      if (utf8ByteLength(JSON.stringify(working.usageSnapshot)) <= utf8ByteLength(JSON.stringify(replacement))) {
        return false;
      }
      working.usageSnapshot = replacement;
      return true;
    }],
    ["ctoState", () => {
      if (!working.ctoState || typeof working.ctoState !== "object") return false;
      const hasData = working.ctoState.identity != null
        || (Array.isArray(working.ctoState.recentSessions) && working.ctoState.recentSessions.length > 0);
      if (!hasData) return false;
      working.ctoState = { identity: null, recentSessions: [] };
      return true;
    }],
    ["rebaseNeeds", () => {
      if (!Array.isArray(working.rebaseNeeds) || working.rebaseNeeds.length === 0) return false;
      working.rebaseNeeds = [];
      return true;
    }],
    ["lanes", () => {
      if (!Array.isArray(working.lanes) || working.lanes.length <= 5) return false;
      shrinkLanes(working, 5);
      return true;
    }],
    ["lanes", () => {
      if (!Array.isArray(working.lanes) || working.lanes.length <= 1) return false;
      shrinkLanes(working, 1);
      return true;
    }],
    ["lanes", () => {
      if (!Array.isArray(working.lanes) || working.lanes.length === 0) return false;
      shrinkLanes(working, 0);
      return true;
    }],
  ];
  for (const [section, step] of shedSteps) {
    if (step()) {
      trimmedSections.add(section);
      const hit = check();
      if (hit) return hit;
    }
  }

  // Stage 4: cap any remaining oversized strings (e.g. a huge project/lane string).
  for (const maxStrBytes of [512, 128, 32, 8, 0]) {
    truncateStringsDeep(working, maxStrBytes);
    trimmedSections.add("strings");
    const hit = check();
    if (hit) return hit;
  }

  const finalBytes = utf8ByteLength(encode(working));
  throw new RangeError(
    `Snapshot cannot fit within ${budget} UTF-8 bytes even after maximum trimming (minimum size: ${finalBytes} bytes).`,
  );
}

async function main() {
  const args = process.argv.slice(2);
  const optional = args.includes("--optional");
  const positionalRoot = args.find((arg) => !arg.startsWith("-"));
  const projectRoot = resolveProjectRoot(positionalRoot);
  const dbPath = path.join(projectRoot, ".ade", "ade.db");
  const maxSnapshotBytes = resolveMaxSnapshotBytes(process.env);

  if (!existsSync(dbPath)) {
    const message =
      `[export-browser-mock-ade] No database at ${dbPath}\n` +
      "Open the project in ADE (Electron) once, or set ADE_PROJECT_ROOT to a repo with .ade/ade.db";
    if (optional) {
      await removeStaleSnapshot("no .ade/ade.db found");
      console.warn(`${message}\n[export-browser-mock-ade] Continuing with built-in browser mock data.`);
      process.exit(0);
    }
    console.error(message);
    process.exit(1);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true, open: true });
  let projectRow;
  let lanes;
  let prs;
  let prSnapshots;
  let rebaseNeeds;
  let githubSnapshot;
  let operations;
  let sessions;
  let automations;
  let ctoState;
  try {
    db.exec("PRAGMA busy_timeout = 5000");

    if (!hasTable(db, "projects") || !hasTable(db, "lanes")) {
      const message = "[export-browser-mock-ade] projects/lanes tables missing; is this a valid ADE database?";
      if (optional) {
        await removeStaleSnapshot("invalid ADE database");
        console.warn(`${message}\n[export-browser-mock-ade] Continuing with built-in browser mock data.`);
        return;
      }
      console.error(message);
      process.exitCode = 1;
      return;
    }

    projectRow =
      getRow(
        db,
        `select id, display_name as displayName, root_path as rootPath, default_base_ref as defaultBaseRef,
                created_at as createdAt, last_opened_at as lastOpenedAt
         from projects
         where root_path = ?
         order by last_opened_at desc, created_at desc
         limit 1`,
        [projectRoot],
      ) ??
      getRow(
        db,
        `select id, display_name as displayName, root_path as rootPath, default_base_ref as defaultBaseRef,
                created_at as createdAt, last_opened_at as lastOpenedAt
         from projects
         order by last_opened_at desc, created_at desc
         limit 1`,
      );

    if (!projectRow) {
      const message = `[export-browser-mock-ade] No project row for root_path=${projectRoot}`;
      if (optional) {
        await removeStaleSnapshot("no project row found");
        console.warn(`${message}\n[export-browser-mock-ade] Continuing with built-in browser mock data.`);
        return;
      }
      console.error(message);
      process.exitCode = 1;
      return;
    }

    const projectId = String(projectRow.id);
    const hasLaneSnapshots = hasTable(db, "lane_state_snapshots");

    const laneRows = allRows(
      db,
      `select id, name, description, lane_type, base_ref, branch_ref, worktree_path, attached_root_path,
              is_edit_protected, parent_lane_id, color, icon, tags_json, folder,
              status, created_at, archived_at
       from lanes
       where project_id = ?
         and coalesce(status, 'active') != 'archived'
         and archived_at is null
       order by
         case when lane_type = 'primary' then 0 else 1 end,
         created_at asc,
         name asc`,
      [projectId],
    );

    const laneStateRows = hasLaneSnapshots
      ? allRows(
          db,
          `select lane_id, dirty, ahead, behind, remote_behind, rebase_in_progress
           from lane_state_snapshots`,
        )
      : [];
    const laneStateById = new Map(laneStateRows.map((row) => [row.lane_id, row]));

    lanes = laneRows.map((row) => {
      const laneId = String(row.id);
      const snap = laneStateById.get(laneId);
      return {
        id: laneId,
        name: String(row.name),
        description: row.description,
        laneType: row.lane_type,
        baseRef: String(row.base_ref ?? projectRow.defaultBaseRef ?? "main"),
        branchRef: normalizeBranchRef(row.branch_ref),
        worktreePath: String(row.worktree_path ?? projectRoot),
        attachedRootPath: row.attached_root_path,
        isEditProtected: Boolean(row.is_edit_protected),
        parentLaneId: row.parent_lane_id,
        color: row.color,
        icon: row.icon,
        tags: safeJson(row.tags_json, []),
        folder: row.folder,
        status: {
          dirty: Boolean(snap?.dirty),
          ahead: Number(snap?.ahead ?? 0),
          behind: Number(snap?.behind ?? 0),
          remoteBehind: Number(snap?.remote_behind ?? -1),
          rebaseInProgress: Boolean(snap?.rebase_in_progress),
        },
        createdAt: String(row.created_at),
        archivedAt: row.archived_at,
      };
    });

    prs = maybeAll(
      db,
      "pull_requests",
      "select * from pull_requests where project_id = ? order by updated_at desc limit ?",
      [projectId, MAX_PR_ROWS],
    ).map(rowToPr);

    prSnapshots = maybeAll(
      db,
      "pull_request_snapshots",
      `
        select s.*
        from pull_request_snapshots s
        join pull_requests p on p.id = s.pr_id and p.project_id = ?
        order by p.updated_at desc
        limit ?
      `,
      [projectId, MAX_PR_SNAPSHOTS],
    ).map(normalizePrSnapshot);

    rebaseNeeds = buildRebaseNeeds({ db, lanes, prs, projectId });
    githubSnapshot = buildGithubSnapshot({
      prs,
      lanes,
      prSnapshots,
    });
    operations = buildOperations(db, projectId);
    sessions = buildSessions(db, projectId);
    automations = buildAutomations(db, projectId);
    ctoState = getCtoState(db, projectId);
  } finally {
    db.close();
  }

  const usageSnapshot = buildUsageSnapshot();
  const statsNow = new Date();
  const githubActivity = await fetchGithubActivityForBrowser({ cwd: projectRoot });
  const adeUsageStatsByPreset = Object.fromEntries(
    ["today", "7d", "30d", "all"].map((preset) => [preset, buildStatsDashboardStats(preset, usageSnapshot, githubActivity, statsNow)]),
  );

  const chatTranscripts = await buildChatTranscripts(sessions, projectRoot);

  const { filesTreeByWorkspace, filesContentsByWorkspace } = buildFilesBrowserSnapshot(lanes);

  const rawSnapshot = {
    version: 2,
    statsDashboardVersion: 1,
    exportedAt: new Date().toISOString(),
    project: {
      id: String(projectRow.id),
      name: String(projectRow.displayName),
      rootPath: String(projectRow.rootPath),
      gitDefaultBranch: String(projectRow.defaultBaseRef ?? "main"),
      createdAt: projectRow.createdAt
        ? String(projectRow.createdAt)
        : new Date().toISOString(),
    },
    lanes,
    prs,
    prSnapshots,
    rebaseNeeds,
    githubSnapshot,
    operations,
    sessions,
    chatTranscripts,
    usageSnapshot,
    adeUsageStatsByPreset,
    ctoState,
    automations,
    filesTreeByWorkspace,
    filesContentsByWorkspace,
    stripInlineDemo: true,
  };

  let result;
  try {
    result = serializeSnapshotWithinBudget(rawSnapshot, maxSnapshotBytes);
  } catch (error) {
    if (optional && error instanceof RangeError) {
      await removeStaleSnapshot("snapshot could not fit within byte budget");
      console.warn(
        `[export-browser-mock-ade] ${error.message}\n` +
          "[export-browser-mock-ade] Continuing with built-in browser mock data.",
      );
      return;
    }
    throw error;
  }
  const finalSnapshot = result.snapshot;
  const filesTreeWorkspaceCount = Object.keys(finalSnapshot.filesTreeByWorkspace ?? {}).length;
  const filesTreeDirKeys = Object.values(finalSnapshot.filesTreeByWorkspace ?? {}).reduce(
    (acc, m) => acc + Object.keys(m ?? {}).length,
    0,
  );
  const filesContentEntryCount = Object.values(finalSnapshot.filesContentsByWorkspace ?? {}).reduce(
    (acc, m) => acc + Object.keys(m ?? {}).length,
    0,
  );

  await fs.writeFile(OUT_FILE, result.json, "utf8");
  const budgetNote = result.trimmed
    ? ` (trimmed from ${result.initialBytes} B to fit ${result.budget} B budget: ${result.trimmedSections.join(", ")})`
    : ` (budget=${result.budget} B)`;
  console.log(
    `[export-browser-mock-ade] Wrote browser snapshot for ${projectRow.displayName} → ${OUT_FILE} [${result.bytes} B${budgetNote}]\n` +
      `  lanes=${finalSnapshot.lanes.length} prs=${finalSnapshot.prs.length} prSnapshots=${finalSnapshot.prSnapshots.length} operations=${finalSnapshot.operations.length} sessions=${finalSnapshot.sessions.length} chatTranscripts=${Object.keys(finalSnapshot.chatTranscripts).length}\n` +
      `  filesWorkspaces=${finalSnapshot.lanes.length} filesTreeWorkspaces=${filesTreeWorkspaceCount} filesTreeDirs=${filesTreeDirKeys} filesWithEmbeddedText=${filesContentEntryCount}\n` +
      "Restart Vite or refresh the browser to pick up the updated data.",
  );
}

if (isEntryScript(process.argv[1], import.meta.url)) {
  await main();
}
