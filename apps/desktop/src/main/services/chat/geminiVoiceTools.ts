// ---------------------------------------------------------------------------
// Curated domain-level tools for DAEX Voice (`gemini-live-1`).
//
// Keeps the model's tool count tight (~12 high-leverage tools + Google Search)
// while routing every call in-process through DAEX's existing production
// services (`adeActions`), preserving single-writer semantics, cross-platform
// Windows parity (`pathCompare.ts`, zero raw POSIX shell strings), and strict
// secret/permission boundaries.
// ---------------------------------------------------------------------------

import fs from "node:fs";
import path from "node:path";
import type {
  AgentChatGeminiVoiceToolResult,
  GeminiVoiceToolDeclaration,
  VoiceSurfaceKind,
  VoiceUiAction,
} from "../../../shared/types";
import type { AdeActionDomain } from "../adeActions/domains";
import { isPathInside } from "../shared/pathCompare";
import { scrubVoiceTraceText, type VoiceLiveTraceSnapshot } from "./voiceLiveTrace";

const TOOL_TIMEOUT_MS = 12_000;
const MAX_VIDEO_FRAME_RAW_BYTES = 44 * 1024;
const MAX_FILE_READ_LINES = 140;
const MAX_SEARCH_MATCHES = 20;

const SECRET_FILE_BASENAME = /^(?:\.env(?:\..+)?|credentials(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)|\.npmrc|\.netrc|auth\.json)$/i;
const SECRET_FILE_EXT = /\.(?:pem|p8|p12|pfx|key|jks|keystore|kdbx)$/i;

function isSecretFilePath(filePath: string): boolean {
  const base = path.basename(filePath);
  return SECRET_FILE_BASENAME.test(base) || SECRET_FILE_EXT.test(base);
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
  getLiveTrace: () => VoiceLiveTraceSnapshot;
  getActionServices: () => VoiceActionServicesMap | null;
  sendToChat: (prompt: string, contextNote?: string) => Promise<{ ok: boolean; status: string; error?: string }>;
  stopAgent: () => Promise<{ ok: boolean; message: string }>;
  requestEndCall: () => void;
  renameChat: (title: string) => Promise<void>;
  readOtherChat: (targetSessionId: string, limit?: number) => Promise<unknown>;
  messageOtherChat: (targetSessionId: string, text: string) => Promise<void>;
};

export const GEMINI_VOICE_TOOL_DECLARATIONS: readonly GeminiVoiceToolDeclaration[] = [
  { type: "google_search" },
  {
    type: "function",
    name: "inspect_active_turn",
    description:
      "Inspect what the current chat's backing agent is doing right now: turn status, current plan step, recently edited files, last command & exit code / failing test tail, errors, and recent trace events.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "git_read",
    description:
      "Read-only git and diff inspection for this lane: recent commits (optionally filtered to today), working-tree changes/diff summary, sync status (ahead/behind), or branches.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["log", "status", "diff", "branches"],
          description: "Which read-only git view to inspect.",
        },
        since: {
          type: "string",
          enum: ["today", "week", "all"],
          description: "Optional time filter for `log` (e.g. `today` for commits made today).",
        },
        limit: {
          type: "number",
          description: "Maximum commits to inspect for `log` (default 20, max 100).",
        },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "repo_read",
    description:
      "Read-only repository access inside the current lane worktree: search code text, read a file slice, or list files in a folder. Secret files (.env, keys) are refused.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["search", "read_file", "list_files"] },
        query: { type: "string", description: "Search string for `search`." },
        path: { type: "string", description: "Relative path inside the lane worktree for `read_file` or `list_files`." },
        startLine: { type: "number", description: "1-based start line for `read_file` (default 1)." },
        endLine: { type: "number", description: "1-based end line for `read_file` (max 140 lines)." },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "prs_and_issues_read",
    description:
      "Read-only inspection of GitHub pull requests (open, merged, closed, or all — with optional today/week date filter), CI checks, PR review comments, and connected Linear/Jira/GitHub issues.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["list_prs", "lane_pr", "pr_checks", "pr_comments", "list_issues", "get_issue"],
        },
        state: {
          type: "string",
          enum: ["open", "merged", "closed", "all"],
          description: "Filter for `list_prs` (default `open`; use `merged` when asked about merged PRs).",
        },
        since: {
          type: "string",
          enum: ["today", "week", "all"],
          description: "Optional local date filter for `list_prs` (e.g. `today` for PRs merged or updated today).",
        },
        prId: { type: "string", description: "Optional PR ID or PR number." },
        reference: { type: "string", description: "Issue identifier (e.g. LIN-123, #45, PROJ-9) for `get_issue`." },
        query: { type: "string", description: "Optional search filter for `list_issues`." },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "workspace_read",
    description:
      "Read-only DAEX workspace overview: read older messages from this chat thread (`read_this_chat`), list lanes, list active or waiting-on-you chats, read another chat's recent messages (`read_chat`), or search across workspace chats/PRs/files.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["read_this_chat", "list_lanes", "list_chats", "read_chat", "search_workspace"] },
        targetSessionId: { type: "string", description: "Chat session ID for `read_chat` (defaults to current chat if omitted)." },
        limit: { type: "number", description: "Maximum messages to read for `read_this_chat` / `read_chat` (default 24, max 60)." },
        query: { type: "string", description: "Search query for `search_workspace`." },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "dev_and_terminal_read",
    description:
      "Read-only inspection of running dev servers, open local ports, active terminals, and recent scrubbed terminal output.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["list_dev_servers", "probe_port", "list_terminals", "read_terminal"] },
        port: { type: "number", description: "Port number for `probe_port`." },
        terminalId: { type: "string", description: "Terminal ID for `read_terminal`." },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "look_at_surface",
    description:
      "On-demand read-only visual look at an open surface in this lane (DAEX Browser, App Control, Android Emulator, or iOS Simulator). Captures a single fresh frame and UI/DOM summary without clicking or typing.",
    parameters: {
      type: "object",
      properties: {
        surface: {
          type: "string",
          enum: ["auto", "browser", "app_control", "ios", "android"],
          description: "Which surface to inspect (`auto` picks the active open surface).",
        },
      },
    },
  },
  {
    type: "function",
    name: "navigate_ui",
    description:
      "Safe, reversible Desktop UI navigation: open a file, diff, PR, URL, Work panel (browser/app_control/ios/android/files/git), or switch lanes in front of the user.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["open_file", "open_diff", "open_pr", "open_url", "open_panel", "switch_lane"],
        },
        path: { type: "string", description: "File path for `open_file` or `open_diff`." },
        line: { type: "number", description: "Optional 1-based line number for `open_file`." },
        prNumber: { type: "number", description: "Optional PR number for `open_pr`." },
        url: { type: "string", description: "HTTP(S) URL for `open_url`." },
        panel: {
          type: "string",
          enum: ["browser", "app_control", "ios", "android", "files", "git"],
          description: "Panel name for `open_panel`.",
        },
        laneId: { type: "string", description: "Lane ID for `switch_lane`." },
      },
      required: ["kind"],
    },
  },
  {
    type: "function",
    name: "manage_dev_or_watch",
    description:
      "Safe reversible workspace helpers: stop a lane dev server started by an agent, arm a PR CI watch, or arm a terminal completion watch.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["stop_dev_server", "watch_pr", "watch_terminal"] },
        port: { type: "number", description: "Port for `stop_dev_server`." },
        prNumber: { type: "number", description: "PR number for `watch_pr`." },
        terminalId: { type: "string", description: "Terminal ID for `watch_terminal`." },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "route_chat",
    description:
      "Rename this chat or send a quick note to another lane's chat. Never use this for Scout multi-step orchestration — use `send_to_chat` instead.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["rename_chat", "message_other_chat"] },
        title: { type: "string", description: "New title for `rename_chat`." },
        targetSessionId: { type: "string", description: "Target chat session ID for `message_other_chat`." },
        text: { type: "string", description: "Message text for `message_other_chat`." },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "send_to_chat",
    description:
      "Hand off code edits, file changes, shell/test runs, git commits/pushes, deep debugging, or Scout orchestration to the backing chat agent. Always include a concise `context` summary of any lookups you just ran.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The user's request for the backing agent." },
        context: {
          type: "string",
          description: "Optional concise context from read-only lookups you just ran so the agent doesn't repeat them.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    type: "function",
    name: "stop_agent",
    description: "Interrupt/stop the backing chat agent's currently running turn.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    type: "function",
    name: "end_call",
    description: "End this voice call cleanly after saying a short goodbye.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
];

function asString(value: unknown, maxLen = 400): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function asNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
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

/**
 * Downscales and JPEG-encodes an image buffer to stay strictly below 44 KiB
 * so base64 JSON frames never exceed WebRTC DataChannel `maxMessageSize`.
 */
function compressImageForDataChannel(base64OrDataUrl: string): string | null {
  const cleaned = base64OrDataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!cleaned) return null;
  const rawBuf = Buffer.from(cleaned, "base64");
  if (rawBuf.length === 0) return null;
  const isJpeg = rawBuf[0] === 0xff && rawBuf[1] === 0xd8;
  if (isJpeg && rawBuf.length <= MAX_VIDEO_FRAME_RAW_BYTES) return cleaned;

  try {
    // Electron `nativeImage` is present in Electron main; unavailable in pure headless Node brain.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as { nativeImage?: { createFromBuffer: (buf: Buffer) => { isEmpty: () => boolean; getSize: () => { width: number; height: number }; resize: (opts: { width: number }) => { toJPEG: (q: number) => Buffer }; toJPEG: (q: number) => Buffer } } };
    const nativeImage = electron?.nativeImage;
    if (nativeImage) {
      const img = nativeImage.createFromBuffer(rawBuf);
      if (!img.isEmpty()) {
        const size = img.getSize();
        for (const [maxW, quality] of [[1024, 72], [768, 65], [640, 55], [480, 48]] as const) {
          const target = size.width > maxW ? img.resize({ width: maxW }) : img;
          const jpeg = target.toJPEG(quality);
          if (jpeg.length > 0 && jpeg.length <= MAX_VIDEO_FRAME_RAW_BYTES) {
            return jpeg.toString("base64");
          }
        }
      }
    }
  } catch {
    // Non-Electron runtime: fall through to bounded JPEG check.
  }
  return isJpeg && rawBuf.length <= MAX_VIDEO_FRAME_RAW_BYTES ? cleaned : null;
}

function resolveWorktreeFile(worktreePath: string, relativePath: string): string | null {
  const cleaned = relativePath.trim();
  if (!cleaned) return null;
  const resolved = path.resolve(worktreePath, cleaned);
  if (!isPathInside(resolved, worktreePath)) return null;
  if (isSecretFilePath(resolved)) return null;
  return resolved;
}

export async function executeGeminiVoiceTool(
  ctx: GeminiVoiceToolContext,
  args: { callId: string; name: string; arguments?: Record<string, unknown> },
): Promise<AgentChatGeminiVoiceToolResult> {
  const startedAt = Date.now();
  const params = args.arguments ?? {};
  const services = ctx.getActionServices();

  const wrap = (
    ok: boolean,
    label: string,
    detail: string | undefined,
    result: Record<string, unknown>,
    extra?: {
      uiAction?: VoiceUiAction;
      videoFrame?: { mimeType: "image/jpeg"; dataBase64: string; surfaceLabel: string };
      shouldEndCall?: boolean;
      followedTurnStarted?: boolean;
    },
  ): AgentChatGeminiVoiceToolResult => ({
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
        return wrap(true, "Active turn trace", detail, {
          working: ctx.isWorking,
          ...trace,
        });
      }

      case "git_read": {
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
          const commits = Array.isArray(raw) ? raw as Array<Record<string, unknown>> : [];
          const now = new Date();
          const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
          const startOfWeekMs = startOfTodayMs - 6 * 86_400_000;
          const filtered = commits.filter((c) => {
            if (since === "all") return true;
            const dateStr = String(c.date ?? c.authoredAt ?? c.committedAt ?? c.timestamp ?? "");
            const ts = Date.parse(dateStr);
            if (!Number.isFinite(ts)) return since !== "today";
            return since === "today" ? ts >= startOfTodayMs : ts >= startOfWeekMs;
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
          const raw = await callDomain(services, "diff", "getChanges", { laneId });
          const files = Array.isArray(raw)
            ? raw
            : Array.isArray((raw as { files?: unknown[] } | null)?.files)
              ? (raw as { files: unknown[] }).files
              : [];
          return wrap(true, "git diff", `${files.length} changed ${files.length === 1 ? "file" : "files"}`, {
            projectName,
            changedCount: files.length,
            files: files.slice(0, 30),
          });
        }
        // `status`
        const [sync, changes] = await Promise.all([
          callDomain(services, "git", "getSyncStatus", { laneId }).catch(() => null),
          callDomain(services, "diff", "getChanges", { laneId }).catch(() => null),
        ]);
        const changedFiles = Array.isArray(changes)
          ? changes.length
          : Array.isArray((changes as { files?: unknown[] } | null)?.files)
            ? (changes as { files: unknown[] }).files.length
            : 0;
        return wrap(true, "git status", `${changedFiles} changed`, {
          projectName,
          sync,
          changedFiles,
        });
      }

      case "repo_read": {
        const op = asString(params.op) || "search";
        const root = ctx.worktreePath || ctx.projectRoot;
        if (!root) {
          return wrap(false, `repo ${op}`, "no worktree", { error: "No repository worktree is open for this chat." });
        }
        if (op === "read_file") {
          const rel = asString(params.path, 300);
          const resolved = resolveWorktreeFile(root, rel);
          if (!resolved) {
            return wrap(false, `read ${rel || "file"}`, "blocked", {
              error: "Path is outside the lane worktree or refers to a protected secret file.",
            });
          }
          const content = await fs.promises.readFile(resolved, "utf8");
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
            content: scrubVoiceTraceText(slice, 4_000),
          });
        }
        if (op === "list_files") {
          const rel = asString(params.path, 300) || ".";
          const resolved = resolveWorktreeFile(root, rel) ?? root;
          const entries = await fs.promises.readdir(resolved, { withFileTypes: true });
          const visible = entries
            .filter((e) => !e.name.startsWith(".git") && !isSecretFilePath(e.name))
            .slice(0, 60)
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
          return wrap(true, `list ${rel}`, `${visible.length} entries`, { path: rel, entries: visible });
        }
        // `search` via file domain service
        const query = asString(params.query, 160);
        if (!query) return wrap(false, "code search", "empty query", { error: "A search query is required." });
        const raw = await callDomain(services, "file", "searchText", {
          workspacePath: root,
          query,
          maxResults: MAX_SEARCH_MATCHES,
        });
        const hits = Array.isArray(raw)
          ? raw
          : Array.isArray((raw as { matches?: unknown[]; results?: unknown[] } | null)?.matches)
            ? (raw as { matches: unknown[] }).matches
            : Array.isArray((raw as { results?: unknown[] } | null)?.results)
              ? (raw as { results: unknown[] }).results
              : [];
        const safeHits = hits
          .filter((h) => {
            const p = String((h as Record<string, unknown>)?.path ?? (h as Record<string, unknown>)?.filePath ?? "");
            return !isSecretFilePath(p);
          })
          .slice(0, MAX_SEARCH_MATCHES);
        return wrap(true, `search "${query.slice(0, 24)}"`, `${safeHits.length} matches`, {
          query,
          count: safeHits.length,
          matches: safeHits,
        });
      }

      case "prs_and_issues_read": {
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

          const now = new Date();
          const startOfTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
          const startOfWeekMs = startOfTodayMs - 6 * 86_400_000;
          const cutoffMs = since === "today" ? startOfTodayMs : since === "week" ? startOfWeekMs : null;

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
            const userObj = row.user && typeof row.user === "object" ? row.user as Record<string, unknown> : null;
            const headObj = row.head && typeof row.head === "object" ? row.head as Record<string, unknown> : null;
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

          // Detect local-only projects honestly instead of claiming "0 PRs merged".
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
          } else {
            // Merged, closed, or all: query GitHub directly when available so PRs merged
            // outside DAEX or from other lanes are always included, falling back to local PR history.
            if (repo && services?.github?.listRepoPulls) {
              const updatedSinceIso = cutoffMs != null
                ? new Date(cutoffMs - 6 * 3_600_000).toISOString()
                : undefined;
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
          }

          const normalized = rawList
            .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
            .map(normalizePr)
            .filter((item): item is NormalizedPr => item != null);

          const byState = normalized.filter((item) => {
            if (state === "all") return true;
            if (state === "merged") return item.state === "merged";
            if (state === "closed") return item.state === "closed";
            return item.state === "open" || item.state === "draft";
          });

          const filtered = byState.filter((item) => {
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
          const detailText = `${filtered.length} ${state === "all" ? "total" : state}`;
          return wrap(true, titleLabel, detailText, {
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
          const pr = await callDomain(services, "pr", "getForLane", ctx.laneId).catch(() =>
            callDomain(services, "pr", "getForLane", { laneId: ctx.laneId }),
          );
          return wrap(true, "Lane PR", pr ? `#${(pr as { number?: unknown }).number ?? ""}`.trim() || "found" : "none", {
            projectName,
            pr,
          });
        }
        if (op === "pr_checks" || op === "pr_comments") {
          let prId = asString(params.prId);
          if (!prId && ctx.laneId) {
            const lanePr = await callDomain(services, "pr", "getForLane", ctx.laneId).catch(() => null) as { id?: string; number?: number } | null;
            prId = lanePr?.id ?? (lanePr?.number ? String(lanePr.number) : "");
          }
          if (!prId) return wrap(false, op === "pr_checks" ? "PR checks" : "PR comments", "no PR found", { error: "Specify a PR id or number." });
          const action = op === "pr_checks" ? "getChecks" : "getComments";
          const data = await callDomain(services, "pr", action, prId);
          const items = Array.isArray(data) ? data.slice(0, 25) : data;
          const count = Array.isArray(items) ? items.length : undefined;
          return wrap(true, op === "pr_checks" ? "PR checks" : "PR comments", count != null ? `${count} items` : "loaded", {
            projectName,
            prId,
            data: items,
          });
        }
        if (op === "get_issue") {
          const reference = asString(params.reference, 80);
          if (!reference) return wrap(false, "Issue lookup", "missing ref", { error: "An issue reference is required." });
          const issue = await callDomain(services, "issues", "get", { reference });
          return wrap(true, `Issue ${reference}`, "loaded", { projectName, issue });
        }
        // `list_issues`
        const query = asString(params.query, 120);
        const issues = await callDomain(services, "issues", "list", query ? { query, limit: 15 } : { limit: 15 });
        const arr = Array.isArray(issues) ? issues.slice(0, 15) : [];
        return wrap(true, "Issues", `${arr.length} found`, { projectName, count: arr.length, issues: arr });
      }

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
          const arr = Array.isArray(lanes) ? lanes.slice(0, 25) : [];
          return wrap(true, "Lanes", `${arr.length} lanes`, { count: arr.length, lanes: arr });
        }
        if (op === "list_chats") {
          const chats = await callDomain(services, "chat", "listSessions", { includeArchived: false });
          const arr = Array.isArray(chats)
            ? chats.slice(0, 25).map((c) => {
                const row = c as Record<string, unknown>;
                return {
                  id: row.id,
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
          const servers = await callDomain(services, "work_tools", "listDevServers", ctx.laneId ? { laneId: ctx.laneId } : {});
          const arr = Array.isArray(servers) ? servers : [];
          return wrap(true, "Dev servers", `${arr.length} running`, { servers: arr });
        }
        if (op === "probe_port") {
          const port = asNumber(params.port);
          if (!port || port < 1 || port > 65535) return wrap(false, "Probe port", "invalid port", { error: "Provide a valid port number." });
          const info = await callDomain(services, "work_tools", "probePort", { port });
          return wrap(true, `Port ${port}`, "probed", { port, info });
        }
        if (op === "list_terminals") {
          const terms = await callDomain(services, "terminal", "list", ctx.laneId ? { laneId: ctx.laneId } : {});
          const arr = Array.isArray(terms) ? terms : [];
          return wrap(true, "Terminals", `${arr.length} open`, { terminals: arr });
        }
        const terminalId = asString(params.terminalId, 120);
        if (!terminalId) return wrap(false, "Terminal log", "missing id", { error: "Provide terminalId." });
        const output = await callDomain(services, "terminal", "read", { terminalId, maxLines: 60 });
        const text = typeof output === "string"
          ? scrubVoiceTraceText(output, 2_400)
          : scrubVoiceTraceText(JSON.stringify(output ?? ""), 2_400);
        return wrap(true, "Terminal output", "read", { terminalId, output: text });
      }

      case "look_at_surface": {
        const requested = asString(params.surface) || "auto";
        const candidates: VoiceSurfaceKind[] = requested === "auto"
          ? ["browser", "app_control", "ios", "android"]
          : [requested as VoiceSurfaceKind];

        for (const surface of candidates) {
          if (surface === "ios" && process.platform !== "darwin") {
            if (requested === "ios") {
              return wrap(false, "iOS Simulator", "macOS only", {
                error: "Local iOS Simulator inspection is only available on macOS. Browser, App Control, and Android work on Windows.",
              });
            }
            continue;
          }
          try {
            if (surface === "browser" && services?.built_in_browser) {
              const obs = await callDomain(services, "built_in_browser", "observe", {
                includeScreenshot: true,
                includeDataUrl: true,
                includeDom: true,
              }) as Record<string, unknown> | null;
              const rawImg = String(
                obs?.screenshotDataUrl
                ?? (obs?.screenshot as { dataUrl?: unknown; base64?: unknown } | undefined)?.dataUrl
                ?? (obs?.screenshot as { base64?: unknown } | undefined)?.base64
                ?? "",
              );
              const jpeg = rawImg ? compressImageForDataChannel(rawImg) : null;
              const title = asString(obs?.title, 120) || asString(obs?.url, 120) || "DAEX Browser";
              return wrap(
                true,
                "Looking at DAEX Browser",
                title.slice(0, 48),
                {
                  surface: "browser",
                  url: obs?.url ?? null,
                  title: obs?.title ?? null,
                  frameAttached: Boolean(jpeg),
                  textSummary: scrubVoiceTraceText(String(obs?.text ?? obs?.domSummary ?? obs?.summary ?? ""), 1_600),
                },
                jpeg ? { videoFrame: { mimeType: "image/jpeg", dataBase64: jpeg, surfaceLabel: "DAEX Browser" } } : undefined,
              );
            }
            if (surface === "app_control" && services?.app_control) {
              const obs = await callDomain(services, "app_control", "observe", {
                ...(ctx.laneId ? { laneId: ctx.laneId } : {}),
                includeScreenshot: true,
              }) as Record<string, unknown> | null;
              const rawImg = String(
                obs?.screenshotDataUrl
                ?? (obs?.screenshot as { dataUrl?: unknown; base64?: unknown } | undefined)?.dataUrl
                ?? "",
              );
              const jpeg = rawImg ? compressImageForDataChannel(rawImg) : null;
              return wrap(
                true,
                "Looking at App Control",
                jpeg ? "frame sent" : "summary",
                {
                  surface: "app_control",
                  title: obs?.title ?? null,
                  frameAttached: Boolean(jpeg),
                  summary: scrubVoiceTraceText(String(obs?.summary ?? obs?.text ?? ""), 1_600),
                },
                jpeg ? { videoFrame: { mimeType: "image/jpeg", dataBase64: jpeg, surfaceLabel: "App Control" } } : undefined,
              );
            }
            if (surface === "ios" && services?.ios_simulator && ctx.laneId) {
              const shot = await callDomain(services, "ios_simulator", "screenshot", { laneId: ctx.laneId }) as Record<string, unknown> | null;
              const rawPath = asString(shot?.path ?? shot?.filePath, 500);
              const rawImg = asString(shot?.dataUrl ?? shot?.base64, 5_000_000)
                || (rawPath ? (await fs.promises.readFile(rawPath)).toString("base64") : "");
              const jpeg = rawImg ? compressImageForDataChannel(rawImg) : null;
              return wrap(
                true,
                "Looking at iOS Simulator",
                jpeg ? "frame sent" : "captured",
                { surface: "ios", frameAttached: Boolean(jpeg) },
                jpeg ? { videoFrame: { mimeType: "image/jpeg", dataBase64: jpeg, surfaceLabel: "iOS Simulator" } } : undefined,
              );
            }
            if (surface === "android" && services?.android_emulator && ctx.laneId) {
              const shot = await callDomain(services, "android_emulator", "screenshot", { laneId: ctx.laneId }) as Record<string, unknown> | null;
              const rawPath = asString(shot?.path ?? shot?.filePath, 500);
              const rawImg = asString(shot?.dataUrl ?? shot?.base64, 5_000_000)
                || (rawPath ? (await fs.promises.readFile(rawPath)).toString("base64") : "");
              const jpeg = rawImg ? compressImageForDataChannel(rawImg) : null;
              return wrap(
                true,
                "Looking at Android Emulator",
                jpeg ? "frame sent" : "captured",
                { surface: "android", frameAttached: Boolean(jpeg) },
                jpeg ? { videoFrame: { mimeType: "image/jpeg", dataBase64: jpeg, surfaceLabel: "Android Emulator" } } : undefined,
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
          if (!port) return wrap(false, "Stop dev server", "missing port", { error: "Provide port." });
          await callDomain(services, "work_tools", "stopDevServer", { port, ...(ctx.laneId ? { laneId: ctx.laneId } : {}) });
          return wrap(true, `Stop server :${port}`, "stopped", { ok: true, port });
        }
        if (op === "watch_pr") {
          const prNumber = asNumber(params.prNumber);
          await callDomain(services, "pr", "setChatWatch", {
            sessionId: ctx.sessionId,
            ...(prNumber ? { prNumber: Math.floor(prNumber) } : {}),
            ...(ctx.laneId ? { laneId: ctx.laneId } : {}),
            enabled: true,
          });
          return wrap(true, prNumber ? `Watch PR #${Math.floor(prNumber)}` : "Watch PR", "armed", { ok: true });
        }
        if (op === "watch_terminal") {
          const terminalId = asString(params.terminalId, 120);
          if (!terminalId) return wrap(false, "Watch terminal", "missing id", { error: "Provide terminalId." });
          await callDomain(services, "terminal", "watch", { sessionId: ctx.sessionId, terminalId });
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
    return wrap(false, args.name.replaceAll("_", " "), scrubVoiceTraceText(message, 80), {
      error: scrubVoiceTraceText(message, 240),
    });
  }
}
