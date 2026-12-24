import type { GeminiVoiceToolDeclaration } from "../../../shared/types";

/**
 * Curated domain-level tool schemas exposed to DAEX Voice (`gemini-live-1`).
 *
 * Kept tight (~12 high-leverage tools + Google Search) so tool selection stays
 * fast and accurate while routing every call in-process through DAEX's real
 * services (`adeActions`).
 */
const TOOL_DECLARATIONS: readonly GeminiVoiceToolDeclaration[] = [
  { type: "google_search" },
  {
    type: "function",
    name: "inspect_active_turn",
    description:
      "Inspect what this thread's active turn is doing right now: turn status, current plan step, recently edited files, last command & exit code / failing test tail, errors, and recent trace events.",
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
      "Read-only repository access inside the current lane worktree: search code text, read a file slice, or list files in a folder. Secret files (.env, keys, git credentials) are refused.",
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
      "Read-only DAEX workspace overview: read the latest or older written messages in this chat thread (`read_this_chat`, including messages typed during this call), list lanes, list active or waiting-on-you chats, read another chat's recent messages (`read_chat`), or search across workspace chats/PRs/files.",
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
      "On-demand read-only visual look at an open app/preview surface in this lane (DAEX Browser, App Control, Android Emulator, or iOS Simulator). Captures a single fresh frame and UI/DOM summary without clicking or typing. Does NOT see DAEX Settings, the chat window, or the user's desktop — only call when the user asks about a preview/browser/simulator/app surface.",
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
      "Run ANY task in this chat thread using its full tools, terminal, or `daex` CLI — including code edits, file changes, shell/test runs, git commits/pushes, PR operations, DAEX workspace actions (creating, archiving, or deleting lanes or chats, secrets, cloud, Linear/Jira), deep debugging, or Scout orchestration. Never tell the user you lack a tool for an action; run it here. Include a concise `context` summary of any lookups you just ran.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The request to run in this chat thread." },
        context: {
          type: "string",
          description: "Optional concise context from read-only lookups you just ran so the thread doesn't repeat them.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    type: "function",
    name: "stop_agent",
    description: "Interrupt/stop this thread's currently running turn.",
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

/** A Scout without a project: the window has no project to open a file, panel or lane in, only web pages. */
const SCOUT_NAVIGATE_UI: GeminiVoiceToolDeclaration = {
  type: "function",
  name: "navigate_ui",
  description: "Open a web page in front of the user.",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["open_url"] },
      url: { type: "string", description: "HTTP(S) URL." },
    },
    required: ["kind", "url"],
  },
};

export function geminiVoiceToolDeclarations(options: { hasProject: boolean }): GeminiVoiceToolDeclaration[] {
  return TOOL_DECLARATIONS.map((tool) => (
    !options.hasProject && tool.type === "function" && tool.name === "navigate_ui" ? SCOUT_NAVIGATE_UI : tool
  ));
}
