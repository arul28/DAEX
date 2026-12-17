// ---------------------------------------------------------------------------
// Curated domain-level tool execution for DAEX Voice (`gemini-live-1`).
//
// Routes every call in-process through DAEX's existing production services
// (`adeActions`), preserving single-writer semantics, Windows/Linux parity
// (`readFileWithinRootSecure`, `resolvePathWithinRoot`, `laneDisplayName`),
// and strict secret/permission boundaries.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import type {
  AgentChatGeminiVoiceToolResult,
  VoiceSurfaceKind,
  VoiceUiAction,
} from "../../../shared/types";
import { ADE_DIR_NAME_PATTERN } from "../../../shared/adeDirNames";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { captureError } from "../../../shared/sentry/capture";
import type { AdeActionDomain } from "../adeActions/domains";
import type { Logger } from "../logging/logger";
import { isPathInside } from "../shared/pathCompare";
import { readFileWithinRootSecure, resolvePathWithinRoot } from "../shared/utils";
import { scrubVoiceFileContent, scrubVoiceTraceText, type VoiceLiveTraceSnapshot } from "./voiceLiveTrace";

export { GEMINI_VOICE_TOOL_DECLARATIONS } from "./geminiVoiceToolSchemas";

const TOOL_TIMEOUT_MS = 12_000;
const MAX_VIDEO_FRAME_RAW_BYTES = 44 * 1024;
const MAX_PASSTHROUGH_IMAGE_BYTES = 6 * 1024 * 1024;
const MAX_REPO_FILE_BYTES = 512 * 1024;
const MAX_FILE_READ_LINES = 140;
const MAX_SEARCH_MATCHES = 20;

const SECRET_FILE_BASENAME = /^(?:\.env(?:\..+)?|credentials(?:\..+)?|local\.secret\.yaml|id_(?:rsa|ed25519|ecdsa|dsa)|\.npmrc|\.netrc|\.pypirc|\.git-credentials|auth\.json)$/i;
const SECRET_FILE_EXT = /\.(?:pem|p8|p12|pfx|key|jks|keystore|kdbx)$/i;
const SECRET_SUBPATH = new RegExp(
  `(?:^|/)(?:\\.git/config|\\.git-credentials|${ADE_DIR_NAME_PATTERN}/(?:secrets(?:/|$)|local\\.secret\\.yaml$)|\\.aws/credentials|\\.docker/config\\.json|\\.ssh(?:/|$)|\\.kube/config)`,
  "i",
);

function isSecretFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  return SECRET_FILE_BASENAME.test(base)
    || SECRET_FILE_EXT.test(base)
    || SECRET_SUBPATH.test(normalized);
}

export type VoiceActionServicesMap = Partial<Record<AdeActionDomain, Record<string, unknown> | null | undefined>>;

export type GeminiVoiceToolContext = {
  sessionId: string;
  laneId: string | null;
  worktreePath: string | null;
  projectRoot: string | null;
  projectName?: string | null;
  isScout: boolean;
  isWorking: boolean;
  logger?: Pick<Logger, "warn">;
  getLiveTrace: () => VoiceLiveTraceSnapshot;
  getActionServices: () => VoiceActionServicesMap | null;
  sendToChat: (prompt: string, contextNote?: string) => Promise<{ ok: boolean; status: string; error?: string }>;
  stopAgent: () => Promise<{ ok: boolean; message: string }>;
  requestEndCall: () => void;
  renameChat: (title: string) => Promise<void>;
  readOtherChat: (targetSessionId: string, limit?: number) => Promise<unknown>;
  messageOtherChat: (targetSessionId: string, text: string) => Promise<void>;
};

type WrapFn = (
  ok: boolean,
  label: string,
  detail: string | undefined,
  result: Record<string, unknown>,
  extra?: {
    uiAction?: VoiceUiAction;
    videoFrame?: { mimeType: "image/jpeg" | "image/png"; dataBase64: string; surfaceLabel: string };
    shouldEndCall?: boolean;
    followedTurnStarted?: boolean;
  },
) => AgentChatGeminiVoiceToolResult;

function asString(value: unknown, maxLen = 400): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function asNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function sinceCutoffMs(since: string): number | null {
  if (since !== "today" && since !== "week") return null;
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  return since === "today" ? startOfToday : startOfToday - 6 * 86_400_000;
}

async function callDomain(
  services: VoiceActionServicesMap | null,
  domain: AdeActionDomain,
  action: string,
  ...callArgs: unknown[]
): Promise<unknown> {
  const svc = services?.[domain];
  const fn = svc && typeof svc[action] === "function" ? (svc[action] as (...a: unknown[]) => unknown) : null;
  if (!fn) throw new Error(`${domain}.${action} is unavailable on this host.`);
  return await Promise.race([
    Promise.resolve(fn(...callArgs)),
    new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${domain}.${action} timed out.`)), TOOL_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

function extractDiffFiles(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as { staged?: unknown; unstaged?: unknown; files?: unknown };
  if (Array.isArray(obj.staged) || Array.isArray(obj.unstaged)) {
    const staged = Array.isArray(obj.staged) ? obj.staged : [];
    const unstaged = Array.isArray(obj.unstaged) ? obj.unstaged : [];
    const byPath = new Map<string, Record<string, unknown>>();
    for (const entry of [...staged, ...unstaged]) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const key = String(rec.path ?? rec.filePath ?? byPath.size);
      if (!byPath.has(key)) byPath.set(key, rec);
    }
    return [...byPath.values()];
  }
  return Array.isArray(obj.files) ? (obj.files as Array<Record<string, unknown>>) : [];
}

/**
 * Prepares an image for the WebRTC DataChannel. When running inside Electron
 * main, downscales to ≤44 KiB JPEG immediately; when running in a headless
 * Node brain (`apps/ade-cli`), returns a bounded PNG/JPEG payload that the
 * renderer compresses via `OffscreenCanvas`/`<canvas>` before sending.
 */
function prepareFrameForVoice(
  base64OrDataUrl: string,
): { mimeType: "image/jpeg" | "image/png"; dataBase64: string } | null {
  const cleaned = base64OrDataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!cleaned) return null;
  const rawBuf = Buffer.from(cleaned, "base64");
  if (rawBuf.length === 0) return null;
  const isJpeg = rawBuf[0] === 0xff && rawBuf[1] === 0xd8;
  const isPng = rawBuf.length >= 8 && rawBuf[0] === 0x89 && rawBuf[1] === 0x50 && rawBuf[2] === 0x4e && rawBuf[3] === 0x47;
  if (isJpeg && rawBuf.length <= MAX_VIDEO_FRAME_RAW_BYTES) {
    return { mimeType: "image/jpeg", dataBase64: cleaned };
  }
  try {
    // Electron `nativeImage` is available in Electron main; absent in headless Node brains.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as {
      nativeImage?: {
        createFromBuffer: (buf: Buffer) => {
          isEmpty: () => boolean;
          getSize: () => { width: number; height: number };
          resize: (opts: { width: number }) => { toJPEG: (q: number) => Buffer };
          toJPEG: (q: number) => Buffer;
        };
      };
    };
    const nativeImage = electron?.nativeImage;
    if (nativeImage) {
      const img = nativeImage.createFromBuffer(rawBuf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        for (const [maxW, quality] of [[1024, 72], [768, 65], [640, 55], [480, 48]] as const) {
          const target = size.width > maxW ? img.resize({ width: maxW }) : img;
          const jpeg = target.toJPEG(quality);
          if (jpeg.length > 0 && jpeg.length <= MAX_VIDEO_FRAME_RAW_BYTES) {
            return { mimeType: "image/jpeg", dataBase64: jpeg.toString("base64") };
          }
        }
      }
    }
  } catch {
    // Headless Node brain: hand bounded raw image to renderer for canvas compression.
  }
  if ((isJpeg || isPng) && rawBuf.length <= MAX_PASSTHROUGH_IMAGE_BYTES) {
    return { mimeType: isJpeg ? "image/jpeg" : "image/png", dataBase64: cleaned };
  }
  return null;
}

function summarizeDomOrText(obs: Record<string, unknown> | null): string {
  if (!obs) return "";
  if (typeof obs.text === "string" && obs.text.trim()) return scrubVoiceTraceText(obs.text, 1_600);
  if (typeof obs.domSummary === "string" && obs.domSummary.trim()) return scrubVoiceTraceText(obs.domSummary, 1_600);
  if (typeof obs.summary === "string" && obs.summary.trim()) return scrubVoiceTraceText(obs.summary, 1_600);
  const dom = obs.dom as Record<string, unknown> | undefined;
  if (dom && typeof dom === "object") {
    const parts: string[] = [];
    if (typeof dom.text === "string" && dom.text.trim()) parts.push(dom.text.trim());
    if (Array.isArray(dom.elements)) {
      const labels = dom.elements
        .slice(0, 30)
        .map((el) => {
          if (!el || typeof el !== "object") return "";
          const rec = el as Record<string, unknown>;
          return [rec.role, rec.label ?? rec.text ?? rec.name].filter(Boolean).join(": ");
        })
        .filter(Boolean);
      if (labels.length > 0) parts.push(labels.join(" | "));
    }
    if (parts.length > 0) return scrubVoiceTraceText(parts.join(" — "), 1_600);
  }
  return "";
}

async function resolvePrId(
  services: VoiceActionServicesMap | null,
  rawPrId: string,
  laneId: string | null,
): Promise<{ prId: string | null; prNumber: number | null; repo: { owner: string; name: string } | null }> {
  const detectedRepo = services?.github?.detectRepo
    ? await callDomain(services, "github", "detectRepo").catch(() => null) as { owner?: string; name?: string } | null
    : null;
  const repo = detectedRepo?.owner && detectedRepo?.name
    ? { owner: detectedRepo.owner, name: detectedRepo.name }
    : null;

  if (!rawPrId && laneId) {
    const lanePr = await callDomain(services, "pr", "getForLane", laneId).catch(() => null) as {
      id?: string;
      number?: number;
      githubPrNumber?: number;
    } | null;
    if (lanePr?.id) {
      return { prId: lanePr.id, prNumber: lanePr.githubPrNumber ?? lanePr.number ?? null, repo };
    }
  }

  const cleaned = rawPrId.replace(/^#/, "").trim();
  if (!cleaned) return { prId: null, prNumber: null, repo };
  if (/^\d+$/.test(cleaned)) {
    const prNumber = Number.parseInt(cleaned, 10);
    const all = await callDomain(services, "pr", "listAll").catch(() => []) as Array<{
      id?: string;
      githubPrNumber?: number;
      number?: number;
    }>;
    const match = Array.isArray(all)
      ? all.find((p) => (p.githubPrNumber ?? p.number) === prNumber && typeof p.id === "string")
      : null;
    if (match?.id) return { prId: match.id, prNumber, repo };
    if (repo) return { prId: `gh:${repo.owner}/${repo.name}#${prNumber}`, prNumber, repo };
    return { prId: null, prNumber, repo };
  }
  return { prId: cleaned, prNumber: null, repo };
}

async function handleGitRead(
  ctx: GeminiVoiceToolContext,
  services: VoiceActionServicesMap | null,
  params: Record<string, unknown>,
  wrap: WrapFn,
): Promise<AgentChatGeminiVoiceToolResult> {
  const op = asString(params.op) || "status";
  const laneId = ctx.laneId;
  const projectName = ctx.projectName ?? (ctx.projectRoot ? path.basename(ctx.projectRoot) : null);
  if (!laneId) {
    return wrap(false, `git ${op}`, "no lane attached", {
      projectName,
      error: "This chat is not attached to a git lane.",
    });
  }
  if (op === "log") {
    const since = asString(params.since) || "all";
    const limit = Math.min(100, Math.max(1, Math.floor(asNumber(params.limit) ?? (since === "today" ? 50 : 20))));
    const raw = await callDomain(services, "git", "listRecentCommits", { laneId, limit });
    const commits = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    const cutoff = sinceCutoffMs(since);
    const filtered = commits.filter((c) => {
      if (cutoff == null) return true;
      const dateStr = String(c.date ?? c.authoredAt ?? c.committedAt ?? c.timestamp ?? "");
      const ts = Date.parse(dateStr);
      if (!Number.isFinite(ts)) return since !== "today";
      return ts >= cutoff;
    });
    const compact = filtered.slice(0, 25).map((c) => ({
      hash: String(c.shortHash ?? c.hash ?? "").slice(0, 8),
      subject: scrubVoiceTraceText(String(c.subject ?? c.message ?? ""), 120),
      author: String(c.authorName ?? c.author ?? ""),
      date: String(c.date ?? c.authoredAt ?? ""),
    }));
    const label = since === "today" ? "git log (today)" : since === "week" ? "git log (7d)" : "git log";
    return wrap(true, label, `${filtered.length} ${filtered.length === 1 ? "commit" : "commits"}`, {
      projectName,
      worktreePath: ctx.worktreePath,
      since,
      count: filtered.length,
      commits: compact,
    });
  }
  if (op === "branches") {
    const raw = await callDomain(services, "git", "listBranches", { laneId });
    const branches = Array.isArray(raw) ? raw.slice(0, 30) : [];
    return wrap(true, "git branches", `${branches.length} branches`, { projectName, branches });
  }
  if (op === "diff") {
    const raw = await callDomain(services, "diff", "getChanges", laneId);
    const files = extractDiffFiles(raw);
    return wrap(true, "git diff", `${files.length} changed ${files.length === 1 ? "file" : "files"}`, {
      projectName,
      changedCount: files.length,
      files: files.slice(0, 30),
    });
  }
  const [sync, changes] = await Promise.all([
    callDomain(services, "git", "getSyncStatus", { laneId }).catch(() => null),
    callDomain(services, "diff", "getChanges", laneId).catch(() => null),
  ]);
  const changedFiles = extractDiffFiles(changes).length;
  return wrap(true, "git status", `${changedFiles} changed`, {
    projectName,
    sync,
    changedFiles,
  });
}

async function handleRepoRead(
  ctx: GeminiVoiceToolContext,
  services: VoiceActionServicesMap | null,
  params: Record<string, unknown>,
  wrap: WrapFn,
): Promise<AgentChatGeminiVoiceToolResult> {
  const op = asString(params.op) || "search";
  const root = ctx.worktreePath || ctx.projectRoot;
  if (!root) {
    return wrap(false, `repo ${op}`, "no worktree", { error: "No repository worktree is open for this chat." });
  }
  if (op === "read_file") {
    const rel = asString(params.path, 300);
    if (!rel || isSecretFilePath(rel)) {
      return wrap(false, `read ${rel || "file"}`, "blocked", {
        error: "Path is outside the lane worktree or refers to a protected secret file.",
      });
    }
    let resolved: string;
    try {
      resolved = resolvePathWithinRoot(root, rel, { allowMissing: false });
    } catch {
      return wrap(false, `read ${rel}`, "blocked", {
        error: "Path is outside the lane worktree or does not exist.",
      });
    }
    const relFromRoot = path.relative(resolvePathWithinRoot(root, ".", { allowMissing: false }), resolved);
    if (isSecretFilePath(relFromRoot) || isSecretFilePath(resolved)) {
      return wrap(false, `read ${rel}`, "blocked", {
        error: "Path resolves to a protected secret file.",
      });
    }
    const buf = readFileWithinRootSecure(root, rel, { maxBytes: MAX_REPO_FILE_BYTES });
    const content = buf.toString("utf8");
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, Math.floor(asNumber(params.startLine) ?? 1));
    const requestedEnd = Math.floor(asNumber(params.endLine) ?? start + 79);
    const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + MAX_FILE_READ_LINES - 1)));
    const slice = lines.slice(start - 1, end).join("\n");
    return wrap(true, path.basename(resolved), `L${start}–${end}`, {
      path: rel,
      totalLines: lines.length,
      startLine: start,
      endLine: end,
      content: scrubVoiceFileContent(slice, 4_000),
    });
  }
  if (op === "list_files") {
    const rel = asString(params.path, 300) || ".";
    if (rel !== "." && isSecretFilePath(rel)) {
      return wrap(false, `list ${rel}`, "blocked", {
        error: "Path refers to a protected directory or secret file.",
      });
    }
    let resolved: string;
    try {
      resolved = resolvePathWithinRoot(root, rel, { allowMissing: false });
    } catch {
      return wrap(false, `list ${rel}`, "blocked", {
        error: "Path is outside the lane worktree or does not exist.",
      });
    }
    const realRoot = resolvePathWithinRoot(root, ".", { allowMissing: false });
    const relFromRoot = path.relative(realRoot, resolved);
    if (relFromRoot && (isSecretFilePath(relFromRoot) || isSecretFilePath(resolved))) {
      return wrap(false, `list ${rel}`, "blocked", {
        error: "Path resolves to a protected directory.",
      });
    }
    const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
    const visible = entries
      .filter((e) => {
        if (e.name.startsWith(".git")) return false;
        const childRel = relFromRoot ? `${relFromRoot.replace(/\\/g, "/")}/${e.name}` : e.name;
        return !isSecretFilePath(e.name) && !isSecretFilePath(childRel);
      })
      .slice(0, 60)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    return wrap(true, `list ${rel}`, `${visible.length} entries`, { path: rel, entries: visible });
  }

  const query = asString(params.query, 160);
  if (!query) return wrap(false, "code search", "empty query", { error: "A search query is required." });
  const workspacesRaw = await callDomain(services, "file", "listWorkspaces", { includeArchived: false }).catch(() => []);
  const workspaces = Array.isArray(workspacesRaw)
    ? (workspacesRaw as Array<{ id?: string; laneId?: string | null; rootPath?: string }>)
    : [];
  const matchedWs = workspaces.find((ws) => (ctx.laneId && ws.laneId === ctx.laneId))
    ?? workspaces.find((ws) => ws.rootPath && isPathInside(root, ws.rootPath) && isPathInside(ws.rootPath, root))
    ?? workspaces[0];
  if (!matchedWs?.id) {
    return wrap(false, "code search", "no workspace", { error: "No indexed workspace is available for this lane." });
  }
  const raw = await callDomain(services, "file", "searchText", {
    workspaceId: matchedWs.id,
    query,
    limit: MAX_SEARCH_MATCHES,
  });
  const hits = Array.isArray(raw) ? raw : [];
  const safeHits = hits
    .filter((h) => {
      const p = String((h as Record<string, unknown>)?.path ?? (h as Record<string, unknown>)?.filePath ?? "");
      if (!p || isSecretFilePath(p)) return false;
      try {
        const resolvedHit = resolvePathWithinRoot(root, p, { allowMissing: false });
        const relHit = path.relative(resolvePathWithinRoot(root, ".", { allowMissing: false }), resolvedHit);
        if (isSecretFilePath(relHit) || isSecretFilePath(resolvedHit)) return false;
      } catch {
        // Unresolved or external path: drop rather than leaking a secret target.
        return false;
      }
      return true;
    })
    .slice(0, MAX_SEARCH_MATCHES)
    .map((h) => {
      if (!h || typeof h !== "object") return h;
      const rec = h as Record<string, unknown>;
      return typeof rec.preview === "string"
        ? { ...rec, preview: scrubVoiceTraceText(rec.preview, 240) }
        : rec;
    });
  return wrap(true, `search "${query.slice(0, 24)}"`, `${safeHits.length} matches`, {
    query,
    count: safeHits.length,
    matches: safeHits,
  });
}

async function handlePrsAndIssuesRead(
  ctx: GeminiVoiceToolContext,
  services: VoiceActionServicesMap | null,
  params: Record<string, unknown>,
  wrap: WrapFn,
): Promise<AgentChatGeminiVoiceToolResult> {
  const op = asString(params.op) || "lane_pr";
  const projectName = ctx.projectName ?? (ctx.projectRoot ? path.basename(ctx.projectRoot) : null);
  if (op === "list_prs") {
    const rawState = asString(params.state).toLowerCase();
    const state: "open" | "merged" | "closed" | "all" =
      rawState === "merged" || rawState === "closed" || rawState === "all" ? rawState : "open";
    const rawSince = asString(params.since).toLowerCase();
    const since: "today" | "week" | "all" =
      rawSince === "today" || rawSince === "week" ? rawSince : "all";

    const detectedRepo = services?.github?.detectRepo
      ? await callDomain(services, "github", "detectRepo").catch(() => null) as { owner?: string; name?: string } | null
      : null;
    const repo = detectedRepo?.owner && detectedRepo?.name
      ? { owner: detectedRepo.owner, name: detectedRepo.name }
      : null;
    const githubRepo = repo ? `${repo.owner}/${repo.name}` : null;
    const cutoffMs = sinceCutoffMs(since);

    type NormalizedPr = {
      number: number;
      title: string;
      state: "open" | "draft" | "merged" | "closed";
      author: string | null;
      branch: string | null;
      mergedAt: string | null;
      updatedAt: string | null;
      url: string | null;
    };

    const normalizePr = (row: Record<string, unknown>): NormalizedPr | null => {
      const num = Number(row.number ?? row.prNumber ?? row.githubPrNumber);
      if (!Number.isFinite(num) || num <= 0) return null;
      const mergedAtRaw = row.merged_at ?? row.mergedAt;
      const mergedAt = typeof mergedAtRaw === "string" && mergedAtRaw.trim() ? mergedAtRaw.trim() : null;
      const rawSt = String(row.state ?? "").toLowerCase();
      const isDraft = Boolean(row.draft ?? row.isDraft) || rawSt === "draft";
      const prState: NormalizedPr["state"] = mergedAt || rawSt === "merged"
        ? "merged"
        : rawSt === "closed"
          ? "closed"
          : isDraft
            ? "draft"
            : "open";
      const userObj = row.user && typeof row.user === "object" ? (row.user as Record<string, unknown>) : null;
      const headObj = row.head && typeof row.head === "object" ? (row.head as Record<string, unknown>) : null;
      const authorRaw = userObj?.login ?? row.author ?? row.authorLogin;
      const branchRaw = headObj?.ref ?? row.branch ?? row.headBranch ?? row.branchName;
      const updatedRaw = row.updated_at ?? row.updatedAt;
      const urlRaw = row.html_url ?? row.url ?? row.githubUrl;
      return {
        number: num,
        title: scrubVoiceTraceText(String(row.title ?? `PR #${num}`), 120),
        state: prState,
        author: typeof authorRaw === "string" && authorRaw.trim() ? authorRaw.trim() : null,
        branch: typeof branchRaw === "string" && branchRaw.trim() ? branchRaw.trim() : null,
        mergedAt,
        updatedAt: typeof updatedRaw === "string" && updatedRaw.trim() ? updatedRaw.trim() : null,
        url: typeof urlRaw === "string" && urlRaw.trim() ? urlRaw.trim() : null,
      };
    };

    if (services?.github?.detectRepo && !repo) {
      const localPrs = await callDomain(services, "pr", "listAll").catch(() => []);
      const localList = Array.isArray(localPrs) ? localPrs : [];
      if (localList.length === 0) {
        return wrap(true, "Pull requests", "no GitHub repo", {
          projectName,
          githubRepo: null,
          hasGitHubRemote: false,
          state,
          since,
          count: 0,
          prs: [],
          note: `The active project${projectName ? ` ("${projectName}")` : ""} is a local-only repository with no GitHub remote linked, so GitHub PRs cannot be checked from this project.`,
        });
      }
    }

    let rawList: unknown[] = [];
    let source: "github" | "local_cache" = "github";
    if (state === "open") {
      const openRaw = await callDomain(services, "pr", "listOpenPullRequests").catch(async () => {
        source = "local_cache";
        return await callDomain(services, "pr", "listAll");
      });
      rawList = Array.isArray(openRaw) ? openRaw : [];
    } else if (repo && services?.github?.listRepoPulls) {
      const updatedSinceIso = cutoffMs != null ? new Date(cutoffMs - 6 * 3_600_000).toISOString() : undefined;
      const ghRaw = await callDomain(services, "github", "listRepoPulls", repo.owner, repo.name, {
        state: state === "all" ? "all" : "closed",
        sort: "updated",
        perPage: 100,
        maxPages: 3,
        ...(updatedSinceIso ? { updatedSince: updatedSinceIso } : {}),
      }).catch(async () => {
        source = "local_cache";
        return await callDomain(services, "pr", "listAll");
      });
      rawList = Array.isArray(ghRaw) ? ghRaw : [];
    } else {
      source = "local_cache";
      const cached = await callDomain(services, "pr", "listAll").catch(() => []);
      rawList = Array.isArray(cached) ? cached : [];
    }

    const filtered = rawList
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map(normalizePr)
      .filter((item): item is NormalizedPr => item != null)
      .filter((item) => {
        if (state === "all") return true;
        if (state === "merged") return item.state === "merged";
        if (state === "closed") return item.state === "closed";
        return item.state === "open" || item.state === "draft";
      })
      .filter((item) => {
        if (cutoffMs == null) return true;
        const dateStr = state === "merged" ? (item.mergedAt ?? item.updatedAt) : (item.updatedAt ?? item.mergedAt);
        const ts = dateStr ? Date.parse(dateStr) : Number.NaN;
        return Number.isFinite(ts) && ts >= cutoffMs;
      });

    const titleLabel = state === "merged"
      ? (since === "today" ? "Merged PRs (today)" : since === "week" ? "Merged PRs (7d)" : "Merged PRs")
      : state === "closed"
        ? "Closed PRs"
        : state === "all"
          ? "Pull requests (all)"
          : "Pull requests";
    return wrap(true, titleLabel, `${filtered.length} ${state === "all" ? "total" : state}`, {
      projectName,
      githubRepo,
      hasGitHubRemote: Boolean(repo),
      state,
      since,
      source,
      count: filtered.length,
      prs: filtered.slice(0, 30),
    });
  }

  if (op === "lane_pr") {
    if (!ctx.laneId) return wrap(false, "Lane PR", "no lane", { projectName, error: "No lane attached." });
    const pr = await callDomain(services, "pr", "getForLane", ctx.laneId);
    const prNum = (pr as { githubPrNumber?: unknown; number?: unknown } | null)?.githubPrNumber
      ?? (pr as { number?: unknown } | null)?.number;
    return wrap(true, "Lane PR", prNum ? `#${prNum}` : pr ? "found" : "none", { projectName, pr });
  }

  if (op === "pr_checks" || op === "pr_comments") {
    const resolved = await resolvePrId(services, asString(params.prId), ctx.laneId);
    if (!resolved.prId) {
      return wrap(false, op === "pr_checks" ? "PR checks" : "PR comments", "no PR found", {
        error: "Specify a PR id or number.",
      });
    }
    const action = op === "pr_checks" ? "getChecks" : "getComments";
    const data = await callDomain(services, "pr", action, resolved.prId);
    const items = Array.isArray(data) ? data.slice(0, 25) : data;
    const count = Array.isArray(items) ? items.length : undefined;
    return wrap(true, op === "pr_checks" ? "PR checks" : "PR comments", count != null ? `${count} items` : "loaded", {
      projectName,
      prId: resolved.prId,
      data: items,
    });
  }

  if (op === "get_issue") {
    const reference = asString(params.reference, 80);
    if (!reference) return wrap(false, "Issue lookup", "missing ref", { error: "An issue reference is required." });
    const issue = await callDomain(services, "issues", "get", { reference });
    return wrap(true, `Issue ${reference}`, "loaded", { projectName, issue });
  }

  const query = asString(params.query, 120);
  const raw = await callDomain(services, "issues", "list", query ? { query, limit: 15 } : { limit: 15 });
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { issues?: unknown[] } | null)?.issues)
      ? (raw as { issues: unknown[] }).issues
      : [];
  const arr = list.slice(0, 15);
  return wrap(true, "Issues", `${arr.length} found`, { projectName, count: arr.length, issues: arr });
}

async function handleLookAtSurface(
  ctx: GeminiVoiceToolContext,
  services: VoiceActionServicesMap | null,
  params: Record<string, unknown>,
  wrap: WrapFn,
): Promise<AgentChatGeminiVoiceToolResult> {
  const requested = asString(params.surface) || "auto";
  const candidates: VoiceSurfaceKind[] = requested === "auto"
    ? ["browser", "app_control", "ios", "android"]
    : [requested as VoiceSurfaceKind];

  const extractRawImage = async (obs: Record<string, unknown> | null): Promise<string> => {
    if (!obs) return "";
    const inline = obs.dataUrl
      ?? obs.screenshotDataUrl
      ?? obs.base64
      ?? (obs.screenshot as { dataUrl?: unknown; base64?: unknown } | undefined)?.dataUrl
      ?? (obs.screenshot as { base64?: unknown } | undefined)?.base64;
    if (typeof inline === "string" && inline.trim()) return inline.trim();
    const filePath = asString(obs.filePath ?? obs.path, 500);
    if (filePath) {
      try {
        const stat = await fs.promises.stat(filePath);
        if (stat.isFile() && stat.size > 0 && stat.size <= MAX_PASSTHROUGH_IMAGE_BYTES) {
          return (await fs.promises.readFile(filePath)).toString("base64");
        }
      } catch {
        // File unreadable; proceed with text summary only.
      }
    }
    return "";
  };

  for (const surface of candidates) {
    if (surface === "ios" && process.platform !== "darwin") {
      if (requested === "ios") {
        return wrap(false, "iOS Simulator", "macOS only", {
          error: "Local iOS Simulator inspection is only available on macOS. Browser, App Control, and Android work on Windows and Linux.",
        });
      }
      continue;
    }
    try {
      if (surface === "browser" && services?.built_in_browser) {
        const obs = await callDomain(services, "built_in_browser", "observe", {
          chatSessionId: ctx.sessionId,
          ...(ctx.laneId ? { laneId: ctx.laneId } : {}),
          includeScreenshot: true,
          includeDataUrl: true,
          includeDom: true,
        }) as Record<string, unknown> | null;
        if (!obs || obs.ok === false) {
          if (requested !== "auto") {
            return wrap(false, "Look at browser", "not open", {
              error: typeof obs?.error === "string" && obs.error.trim()
                ? obs.error.trim()
                : "No active DAEX Browser tab is open right now.",
            });
          }
          continue;
        }
        const frame = prepareFrameForVoice(await extractRawImage(obs));
        const textSummary = summarizeDomOrText(obs);
        const title = asString(obs.title, 120) || asString(obs.url, 120);
        if (!frame && !textSummary && !title) {
          if (requested !== "auto") {
            return wrap(false, "Look at browser", "no content", {
              error: "DAEX Browser did not return a frame or page summary.",
            });
          }
          continue;
        }
        return wrap(
          true,
          "Looking at DAEX Browser",
          (title || "DAEX Browser").slice(0, 48),
          {
            surface: "browser",
            url: obs.url ?? null,
            title: obs.title ?? null,
            frameAttached: Boolean(frame),
            textSummary,
          },
          frame ? { videoFrame: { ...frame, surfaceLabel: "DAEX Browser" } } : undefined,
        );
      }
      if (surface === "app_control" && services?.app_control) {
        const obs = await callDomain(services, "app_control", "observe", {
          ...(ctx.laneId ? { laneId: ctx.laneId } : {}),
          includeScreenshot: true,
          includeDataUrl: true,
          includeDom: true,
        }) as Record<string, unknown> | null;
        if (!obs || obs.ok === false) {
          if (requested !== "auto") {
            return wrap(false, "Look at App Control", "not open", {
              error: typeof obs?.error === "string" && obs.error.trim()
                ? obs.error.trim()
                : "No active App Control session is open right now.",
            });
          }
          continue;
        }
        const frame = prepareFrameForVoice(await extractRawImage(obs));
        const summary = summarizeDomOrText(obs);
        if (!frame && !summary && !asString(obs.title, 120)) {
          if (requested !== "auto") {
            return wrap(false, "Look at App Control", "no content", {
              error: "App Control did not return a frame or UI summary.",
            });
          }
          continue;
        }
        return wrap(
          true,
          "Looking at App Control",
          frame ? "frame sent" : "summary",
          {
            surface: "app_control",
            title: obs.title ?? null,
            frameAttached: Boolean(frame),
            summary,
          },
          frame ? { videoFrame: { ...frame, surfaceLabel: "App Control" } } : undefined,
        );
      }
      if (surface === "ios" && services?.ios_simulator && ctx.laneId) {
        // In auto mode, only capture an iOS Simulator if this lane actually has
        // an active simulator session — avoid screenshotting an unrelated booted
        // simulator on the Mac when the user didn't open iOS in this lane.
        if (requested === "auto" && typeof services.ios_simulator.getStatus === "function") {
          const status = await callDomain(services, "ios_simulator", "getStatus", {
            laneId: ctx.laneId,
          }).catch(() => null) as { activeSession?: unknown; deviceSession?: unknown } | null;
          if (!status?.activeSession && !status?.deviceSession) {
            continue;
          }
        }
        const shot = await callDomain(services, "ios_simulator", "screenshot", {
          laneId: ctx.laneId,
          proof: false,
        }) as Record<string, unknown> | null;
        const frame = shot && shot.ok !== false ? prepareFrameForVoice(await extractRawImage(shot)) : null;
        if (!frame) {
          if (requested !== "auto") {
            return wrap(false, "Look at iOS Simulator", "no frame", {
              error: typeof shot?.error === "string" && shot.error.trim()
                ? shot.error.trim()
                : "No active iOS Simulator frame could be captured right now.",
            });
          }
          continue;
        }
        return wrap(
          true,
          "Looking at iOS Simulator",
          "frame sent",
          { surface: "ios", frameAttached: true },
          { videoFrame: { ...frame, surfaceLabel: "iOS Simulator" } },
        );
      }
      if (surface === "android" && services?.android_emulator && ctx.laneId) {
        if (requested === "auto" && typeof services.android_emulator.getStatus === "function") {
          const status = await callDomain(services, "android_emulator", "getStatus", {
            laneId: ctx.laneId,
          }).catch(() => null) as { lane?: { state?: unknown } | null } | null;
          if (status?.lane?.state !== "booted") {
            continue;
          }
        }
        const shot = await callDomain(services, "android_emulator", "screenshot", {
          laneId: ctx.laneId,
          proof: false,
        }) as Record<string, unknown> | null;
        const frame = shot && shot.ok !== false ? prepareFrameForVoice(await extractRawImage(shot)) : null;
        if (!frame) {
          if (requested !== "auto") {
            return wrap(false, "Look at Android Emulator", "no frame", {
              error: typeof shot?.error === "string" && shot.error.trim()
                ? shot.error.trim()
                : "No active Android Emulator frame could be captured right now.",
            });
          }
          continue;
        }
        return wrap(
          true,
          "Looking at Android Emulator",
          "frame sent",
          { surface: "android", frameAttached: true },
          { videoFrame: { ...frame, surfaceLabel: "Android Emulator" } },
        );
      }
    } catch {
      if (requested !== "auto") {
        return wrap(false, `Look at ${surface}`, "not open", {
          error: `No active ${surface} surface is open right now.`,
        });
      }
    }
  }
  return wrap(false, "Surface look", "none open", {
    error: "No inspectable Browser, App Control, Simulator, or Android Emulator surface is currently open.",
  });
}

export async function executeGeminiVoiceTool(
  ctx: GeminiVoiceToolContext,
  args: { callId: string; name: string; arguments?: Record<string, unknown> },
): Promise<AgentChatGeminiVoiceToolResult> {
  const startedAt = Date.now();
  const params = args.arguments ?? {};
  const services = ctx.getActionServices();

  const wrap: WrapFn = (ok, label, detail, result, extra) => ({
    ok,
    result,
    lookup: {
      id: args.callId,
      tool: args.name,
      label,
      ...(detail ? { detail } : {}),
      ok,
      durationMs: Math.max(0, Date.now() - startedAt),
    },
    ...(extra?.uiAction ? { uiAction: extra.uiAction } : {}),
    ...(extra?.videoFrame ? { videoFrame: extra.videoFrame } : {}),
    ...(extra?.shouldEndCall ? { shouldEndCall: true } : {}),
    ...(extra?.followedTurnStarted ? { followedTurnStarted: true } : {}),
  });

  try {
    switch (args.name) {
      case "inspect_active_turn": {
        const trace = ctx.getLiveTrace();
        const detail = ctx.isWorking
          ? (trace.currentPlanStep || trace.lastCommand?.summary || `${trace.editedFiles.length} files edited`)
          : (trace.lastError ? "hit an error" : "idle");
        return wrap(true, "Active turn trace", detail, { working: ctx.isWorking, ...trace });
      }

      case "git_read":
        return await handleGitRead(ctx, services, params, wrap);

      case "repo_read":
        return await handleRepoRead(ctx, services, params, wrap);

      case "prs_and_issues_read":
        return await handlePrsAndIssuesRead(ctx, services, params, wrap);

      case "workspace_read": {
        const op = asString(params.op) || "list_lanes";
        if (op === "read_this_chat" || op === "read_chat") {
          const targetSessionId = op === "read_this_chat"
            ? ctx.sessionId
            : (asString(params.targetSessionId, 120) || ctx.sessionId);
          const limit = Math.min(60, Math.max(4, Math.floor(asNumber(params.limit) ?? 24)));
          const detail = await ctx.readOtherChat(targetSessionId, limit);
          const count = Array.isArray(detail) ? detail.length : undefined;
          const isCurrent = targetSessionId === ctx.sessionId;
          return wrap(
            true,
            isCurrent ? "Thread history" : "Read chat",
            count != null ? `${count} ${count === 1 ? "message" : "messages"}` : targetSessionId.slice(0, 8),
            { sessionId: targetSessionId, isCurrentThread: isCurrent, messages: detail },
          );
        }
        if (op === "list_lanes") {
          const lanes = await callDomain(services, "lane", "list");
          const arr = Array.isArray(lanes)
            ? lanes.slice(0, 25).map((item) => {
                if (!item || typeof item !== "object") return item;
                const rec = item as Record<string, unknown>;
                const name = typeof rec.name === "string" ? rec.name : "";
                const laneType = typeof rec.laneType === "string" ? rec.laneType : null;
                return { ...rec, name: laneDisplayName({ name, laneType }) };
              })
            : [];
          return wrap(true, "Lanes", `${arr.length} lanes`, { count: arr.length, lanes: arr });
        }
        if (op === "list_chats") {
          const chats = await callDomain(services, "chat", "listSessions", { includeArchived: false });
          const arr = Array.isArray(chats)
            ? chats.slice(0, 25).map((c) => {
                const row = c as Record<string, unknown>;
                return {
                  id: row.sessionId ?? row.id,
                  title: row.title,
                  provider: row.provider,
                  laneId: row.laneId,
                  status: row.status,
                  needsAttention: row.needsAttention,
                  statusNote: row.statusNote,
                };
              })
            : [];
          return wrap(true, "Chats", `${arr.length} active`, { count: arr.length, chats: arr });
        }
        const query = asString(params.query, 160);
        if (!query) return wrap(false, "Workspace search", "empty query", { error: "A search query is required." });
        const results = await callDomain(services, "search", "query", { query, limit: 15 });
        return wrap(true, `Search "${query.slice(0, 20)}"`, "done", { results });
      }

      case "dev_and_terminal_read": {
        const op = asString(params.op) || "list_dev_servers";
        if (op === "list_dev_servers") {
          const raw = await callDomain(services, "work_tools", "listDevServers", ctx.laneId ? { laneId: ctx.laneId } : {});
          const arr = Array.isArray(raw)
            ? raw
            : Array.isArray((raw as { servers?: unknown[] } | null)?.servers)
              ? (raw as { servers: unknown[] }).servers
              : [];
          return wrap(true, "Dev servers", `${arr.length} running`, { servers: arr });
        }
        if (op === "probe_port") {
          const port = asNumber(params.port);
          if (!port || port < 1 || port > 65535) return wrap(false, "Probe port", "invalid port", { error: "Provide a valid port number." });
          const listening = await callDomain(services, "work_tools", "probePort", { port });
          return wrap(true, `Port ${port}`, listening ? "open" : "closed", { port, listening: Boolean(listening) });
        }
        if (op === "list_terminals") {
          const terms = await callDomain(services, "terminal", "list", ctx.laneId ? { laneId: ctx.laneId } : {});
          const arr = Array.isArray(terms) ? terms : [];
          return wrap(true, "Terminals", `${arr.length} open`, { terminals: arr });
        }
        const terminalId = asString(params.terminalId, 120);
        if (!terminalId) return wrap(false, "Terminal log", "missing id", { error: "Provide terminalId." });
        const raw = await callDomain(services, "terminal", "read", { terminalId, maxBytes: 12_000 }) as {
          data?: unknown;
          status?: unknown;
          exitCode?: unknown;
        } | string | null;
        const dataText = typeof raw === "string" ? raw : (typeof raw?.data === "string" ? raw.data : "");
        return wrap(true, "Terminal output", typeof raw === "object" && raw?.status ? String(raw.status) : "read", {
          terminalId,
          status: typeof raw === "object" ? raw?.status ?? null : null,
          exitCode: typeof raw === "object" ? raw?.exitCode ?? null : null,
          output: scrubVoiceFileContent(dataText, 2_400),
        });
      }

      case "look_at_surface":
        return await handleLookAtSurface(ctx, services, params, wrap);

      case "navigate_ui": {
        const kind = asString(params.kind);
        let uiAction: VoiceUiAction | null = null;
        let label = "Navigate UI";
        let detail = "";
        if (kind === "open_file") {
          const p = asString(params.path, 300);
          if (!p || isSecretFilePath(p)) return wrap(false, "Open file", "blocked", { error: "Invalid or protected path." });
          const line = asNumber(params.line);
          uiAction = { kind: "open_file", path: p, ...(line ? { line: Math.max(1, Math.floor(line)) } : {}) };
          label = `Open ${path.basename(p)}`;
          detail = line ? `line ${Math.floor(line)}` : p;
        } else if (kind === "open_diff") {
          const p = asString(params.path, 300) || undefined;
          uiAction = { kind: "open_diff", ...(p ? { path: p } : {}) };
          label = "Open diff";
          detail = p ? path.basename(p) : "changes";
        } else if (kind === "open_pr") {
          const prNumber = asNumber(params.prNumber);
          uiAction = { kind: "open_pr", ...(prNumber ? { prNumber: Math.floor(prNumber) } : {}) };
          label = prNumber ? `Open PR #${Math.floor(prNumber)}` : "Open PRs";
        } else if (kind === "open_url") {
          const rawUrl = asString(params.url, 500);
          let parsed: URL;
          try {
            parsed = new URL(rawUrl);
          } catch {
            return wrap(false, "Open URL", "invalid", { error: "URL must be valid http(s)." });
          }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return wrap(false, "Open URL", "blocked scheme", { error: "Only http and https URLs are allowed." });
          }
          uiAction = { kind: "open_url", url: parsed.toString() };
          label = "Open in browser";
          detail = parsed.host;
        } else if (kind === "open_panel") {
          const panel = asString(params.panel) as Extract<VoiceUiAction, { kind: "open_panel" }>["panel"];
          if (!["browser", "app_control", "ios", "android", "files", "git"].includes(panel)) {
            return wrap(false, "Open panel", "unknown panel", { error: "Unsupported panel name." });
          }
          uiAction = { kind: "open_panel", panel };
          label = `Open ${panel.replace("_", " ")}`;
        } else if (kind === "switch_lane") {
          const laneId = asString(params.laneId, 120);
          if (!laneId) return wrap(false, "Switch lane", "missing id", { error: "Provide laneId." });
          uiAction = { kind: "switch_lane", laneId };
          label = "Switch lane";
        }
        if (!uiAction) return wrap(false, "Navigate UI", "invalid", { error: "Unsupported navigation action." });
        return wrap(true, label, detail || undefined, { ok: true, action: uiAction }, { uiAction });
      }

      case "manage_dev_or_watch": {
        const op = asString(params.op);
        if (op === "stop_dev_server") {
          const port = asNumber(params.port);
          if (!port || port < 1 || port > 65535) return wrap(false, "Stop dev server", "missing port", { error: "Provide a valid port." });
          const stopRes = await callDomain(services, "work_tools", "stopDevServer", {
            chatSessionId: ctx.sessionId,
            port: Math.floor(port),
            ...(ctx.laneId ? { laneId: ctx.laneId } : {}),
          }) as { ok?: boolean; error?: string; reason?: string } | null;
          if (stopRes && stopRes.ok === false) {
            const errMsg = stopRes.error || stopRes.reason || "Could not stop dev server.";
            return wrap(false, `Stop server :${Math.floor(port)}`, scrubVoiceTraceText(errMsg, 48), {
              ok: false,
              port: Math.floor(port),
              error: errMsg,
            });
          }
          return wrap(true, `Stop server :${Math.floor(port)}`, "stopped", { ok: true, port: Math.floor(port) });
        }
        if (op === "watch_pr") {
          const prNumber = asNumber(params.prNumber);
          const resolved = await resolvePrId(services, prNumber ? String(Math.floor(prNumber)) : "", ctx.laneId);
          if (!resolved.prId) {
            return wrap(false, "Watch PR", "no PR found", { error: "No matching PR found to watch." });
          }
          await callDomain(services, "pr", "setChatWatch", {
            prId: resolved.prId,
            sessionId: ctx.sessionId,
            mode: "watch",
            armedBy: "agent",
          });
          return wrap(true, resolved.prNumber ? `Watch PR #${resolved.prNumber}` : "Watch PR", "armed", {
            ok: true,
            prId: resolved.prId,
          });
        }
        if (op === "watch_terminal") {
          const terminalId = asString(params.terminalId, 120);
          if (!terminalId) return wrap(false, "Watch terminal", "missing id", { error: "Provide terminalId." });
          await callDomain(services, "terminal", "watch", {
            chatSessionId: ctx.sessionId,
            terminalId,
            armedBy: "agent",
          });
          return wrap(true, "Watch terminal", "armed", { ok: true, terminalId });
        }
        return wrap(false, "Workspace watch", "unknown op", { error: "Unsupported manage_dev_or_watch op." });
      }

      case "route_chat": {
        const op = asString(params.op);
        if (op === "rename_chat") {
          const title = asString(params.title, 100);
          if (!title) return wrap(false, "Rename chat", "empty title", { error: "Provide a title." });
          await ctx.renameChat(title);
          return wrap(true, "Renamed chat", title, { ok: true, title });
        }
        if (op === "message_other_chat") {
          const targetSessionId = asString(params.targetSessionId, 120);
          const text = asString(params.text, 1_000);
          if (!targetSessionId || !text) {
            return wrap(false, "Message chat", "missing args", { error: "Provide targetSessionId and text." });
          }
          if (targetSessionId === ctx.sessionId) {
            return wrap(false, "Message chat", "use send_to_chat", { error: "Use send_to_chat for the current chat." });
          }
          await ctx.messageOtherChat(targetSessionId, text);
          return wrap(true, "Sent note to chat", targetSessionId.slice(0, 8), { ok: true });
        }
        return wrap(false, "Route chat", "unknown op", { error: "Unsupported route_chat op." });
      }

      case "send_to_chat": {
        const prompt = asString(params.prompt, 4_000);
        const contextNote = asString(params.context, 1_500) || undefined;
        if (!prompt) return wrap(false, "Handoff to chat", "empty prompt", { error: "Provide the request prompt." });
        const sent = await ctx.sendToChat(prompt, contextNote);
        if (!sent.ok) {
          return wrap(false, "Handoff failed", sent.error || "failed", { ok: false, error: sent.error || "Could not reach chat." });
        }
        return wrap(true, "Handed to agent", sent.status, { ok: true, status: sent.status }, { followedTurnStarted: true });
      }

      case "stop_agent": {
        const stopped = await ctx.stopAgent();
        return wrap(stopped.ok, "Stop agent", stopped.message, stopped);
      }

      case "end_call": {
        ctx.requestEndCall();
        return wrap(true, "End call", "ending", { ok: true }, { shouldEndCall: true });
      }

      default:
        return wrap(false, args.name, "unknown tool", { error: `Unknown tool "${args.name}".` });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger?.warn("daex_voice.tool_failed", { tool: args.name, error: scrubVoiceTraceText(message, 200) });
    const expected = /unavailable on this host|not connected|File is too large|ENOENT|No active/i.test(message);
    if (!expected) {
      captureError(error, {
        fingerprint: ["daex_voice", "tool_failed", args.name],
        tags: { area: "daex_voice", tool: args.name },
        handled: true,
      });
    }
    return wrap(false, args.name.replaceAll("_", " "), scrubVoiceTraceText(message, 80), {
      error: scrubVoiceTraceText(message, 240),
    });
  }
}
