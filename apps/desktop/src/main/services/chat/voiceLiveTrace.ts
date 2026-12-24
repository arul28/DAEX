// ---------------------------------------------------------------------------
// Live turn trace buffer for DAEX Voice (`gemini-live-1`).
//
// Keeps a small, O(1), secret-scrubbed ring buffer of what each active chat
// turn is actually doing (edited files, commands & exit codes, failing test
// hints, tool calls, plan steps, errors, subagents). Voice can read this via
// `inspect_active_turn` without dumping raw secrets or polluting the chat.
// ---------------------------------------------------------------------------

import type { AgentChatEvent } from "../../../shared/types";
import { cutTextAtCodePoint, tailTextAtCodePoint } from "../../../shared/codePointText";
import { redactSecretTokens } from "../../../shared/secretTokenShapes";
import { userMessageTextWithReview } from "../../../shared/threadComments";

const MAX_TRACE_ENTRIES = 30;
const MAX_EDITED_FILES = 24;
const MAX_TEXT_CHARS = 240;
const MAX_ASSISTANT_BUFFER_CHARS = 1_200;

const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi;
const ENV_ASSIGN_PATTERN = /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|AUTH)[A-Z0-9_]*)\s*=\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|[^\s"'`]+)/gi;

export function scrubVoiceTraceText(raw: string, maxChars = MAX_TEXT_CHARS): string {
  const cleaned = redactSecretTokens(raw, "[redacted]")
    .replace(SECRET_PATTERN, "[redacted]")
    .replace(ENV_ASSIGN_PATTERN, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cutTextAtCodePoint(cleaned, maxChars);
}

/** Scrubs secrets from source/terminal text while preserving newlines and indentation. */
export function scrubVoiceFileContent(raw: string, maxChars = 4_000): string {
  const cleaned = redactSecretTokens(raw, "[redacted]")
    .replace(SECRET_PATTERN, "[redacted]")
    .replace(ENV_ASSIGN_PATTERN, "$1=[redacted]");
  return cutTextAtCodePoint(cleaned, maxChars);
}

const REVIEW_TAGS = /(<\/?(?:ade-review|comment|quote|note)\b[^>]*>)/;

/**
 * A written message with its review comments. Scrubbed whole and then cut,
 * since a cut secret no longer looks like one, and between the review tags, so
 * a secret that ends a comment does not take the tag after it along.
 */
export function scrubVoiceUserMessage(message: { text?: string | null; displayText?: string | null }, maxChars: number): string {
  const whole = (value: string | null | undefined): string | null =>
    value == null ? null : value.split(REVIEW_TAGS).map((part) => scrubVoiceFileContent(part, Number.POSITIVE_INFINITY)).join("");
  return userMessageTextWithReview({ text: whole(message.text), displayText: whole(message.displayText) }, maxChars);
}

export type VoiceLiveTraceEntry = {
  at: number;
  kind: "status" | "plan" | "file" | "command" | "tool" | "error" | "approval" | "subagent";
  summary: string;
};

export type VoiceLiveTraceSnapshot = {
  turnStatus: string;
  currentPlanStep: string | null;
  planSteps: Array<{ text: string; status: string }>;
  editedFiles: string[];
  lastError: string | null;
  lastCommand: { summary: string; status: string; exitCode?: number | null; tail?: string | null } | null;
  recentEvents: VoiceLiveTraceEntry[];
  lastAssistantSnippet: string | null;
};

type SessionTraceState = {
  turnStatus: string;
  planSteps: Array<{ text: string; status: string }>;
  editedFiles: string[];
  lastError: string | null;
  lastCommand: { summary: string; status: string; exitCode?: number | null; tail?: string | null } | null;
  entries: VoiceLiveTraceEntry[];
  assistantBuffer: string;
};

export type VoiceLiveTraceStore = {
  observe: (sessionId: string, event: AgentChatEvent) => void;
  snapshot: (sessionId: string) => VoiceLiveTraceSnapshot;
  clear: (sessionId: string) => void;
};

export function createVoiceLiveTraceStore(): VoiceLiveTraceStore {
  const states = new Map<string, SessionTraceState>();

  const ensure = (sessionId: string): SessionTraceState => {
    let state = states.get(sessionId);
    if (!state) {
      state = {
        turnStatus: "idle",
        planSteps: [],
        editedFiles: [],
        lastError: null,
        lastCommand: null,
        entries: [],
        assistantBuffer: "",
      };
      states.set(sessionId, state);
    }
    return state;
  };

  const push = (state: SessionTraceState, kind: VoiceLiveTraceEntry["kind"], summary: string): void => {
    const clean = scrubVoiceTraceText(summary);
    if (!clean) return;
    state.entries.push({ at: Date.now(), kind, summary: clean });
    if (state.entries.length > MAX_TRACE_ENTRIES) {
      state.entries.splice(0, state.entries.length - MAX_TRACE_ENTRIES);
    }
  };

  const addFile = (state: SessionTraceState, filePath: string): void => {
    const clean = filePath.trim();
    if (!clean) return;
    const existingIdx = state.editedFiles.indexOf(clean);
    if (existingIdx >= 0) state.editedFiles.splice(existingIdx, 1);
    state.editedFiles.push(clean);
    if (state.editedFiles.length > MAX_EDITED_FILES) {
      state.editedFiles.splice(0, state.editedFiles.length - MAX_EDITED_FILES);
    }
  };

  const observe = (sessionId: string, event: AgentChatEvent): void => {
    const state = ensure(sessionId);
    switch (event.type) {
      case "status": {
        state.turnStatus = event.turnStatus;
        if (event.turnStatus === "started") {
          state.planSteps = [];
          state.editedFiles = [];
          state.lastCommand = null;
          state.lastError = null;
          state.assistantBuffer = "";
          push(state, "status", "Turn started");
        } else {
          push(state, "status", `Turn ${event.turnStatus}`);
        }
        return;
      }
      case "done": {
        state.turnStatus = event.status ?? "completed";
        push(state, "status", `Turn ${state.turnStatus}`);
        return;
      }
      case "text": {
        if (event.text) {
          const combined = state.assistantBuffer + event.text;
          // A cut start goes up to the next space: half a secret no longer looks like one.
          state.assistantBuffer = combined.length > MAX_ASSISTANT_BUFFER_CHARS
            ? combined.slice(-MAX_ASSISTANT_BUFFER_CHARS).replace(/^\S*\s/, "")
            : combined;
        }
        return;
      }
      case "plan": {
        state.planSteps = event.steps.slice(0, 12).map((step) => ({
          text: scrubVoiceTraceText(step.text, 120),
          status: step.status,
        }));
        const active = state.planSteps.find((s) => s.status === "in_progress");
        if (active) push(state, "plan", `Plan: ${active.text}`);
        return;
      }
      case "file_change": {
        const filePath = typeof event.path === "string" ? event.path.trim() : "";
        if (filePath) {
          addFile(state, filePath);
          const verb = event.kind === "create" ? "Created" : event.kind === "delete" ? "Deleted" : "Edited";
          push(state, "file", `${verb} ${filePath}`);
        }
        return;
      }
      case "command": {
        const cmdSummary = scrubVoiceTraceText(event.command, 140);
        const exitCode = typeof event.exitCode === "number" ? event.exitCode : null;
        const output = typeof event.output === "string" ? event.output : "";
        const tailLines = output
          ? output.trim().split(/\r?\n/).slice(-4).join(" | ")
          : null;
        const tail = tailLines ? scrubVoiceTraceText(tailLines, 220) : null;
        state.lastCommand = {
          summary: cmdSummary || "command",
          status: event.status,
          exitCode,
          tail,
        };
        if (event.status !== "running") {
          const exitLabel = exitCode != null ? ` (exit ${exitCode})` : "";
          push(state, "command", `Command ${event.status}${exitLabel}: ${cmdSummary}${exitCode && tail ? ` — ${tail}` : ""}`);
        } else {
          push(state, "command", `Running: ${cmdSummary}`);
        }
        return;
      }
      case "tool_call": {
        const tool = event.tool?.trim() || "tool";
        push(state, "tool", `Calling ${tool}`);
        return;
      }
      case "tool_result": {
        const tool = event.tool?.trim() || "tool";
        const res = event.result;
        const record = res && typeof res === "object" && !Array.isArray(res)
          ? res as Record<string, unknown>
          : null;
        const isError = record?.isError === true
          || record?.ok === false
          || typeof record?.error === "string";
        if (isError) {
          const rawErr = typeof record?.error === "string"
            ? record.error
            : typeof record?.message === "string"
              ? record.message
              : typeof res === "string"
                ? res
                : "";
          const snippet = rawErr ? scrubVoiceTraceText(rawErr, 160) : "";
          push(state, "error", `${tool} failed${snippet ? `: ${snippet}` : ""}`);
        }
        return;
      }
      case "error": {
        const clean = scrubVoiceTraceText(event.message, 220);
        state.lastError = clean || "Agent error";
        push(state, "error", `Error: ${state.lastError}`);
        return;
      }
      case "approval_request": {
        push(state, "approval", `Waiting for user input: ${scrubVoiceTraceText(event.description || event.kind || "approval", 120)}`);
        return;
      }
      case "subagent_started": {
        const name = event.label?.trim() || event.description?.trim() || "subagent";
        push(state, "subagent", `Subagent started: ${name}`);
        return;
      }
      case "subagent_result": {
        const name = event.label?.trim() || "subagent";
        const summary = scrubVoiceTraceText(event.finalSummary ?? event.summary ?? "", 160);
        push(state, "subagent", `Subagent ${event.status}: ${name}${summary ? ` — ${summary}` : ""}`);
        return;
      }
      default:
        return;
    }
  };

  const snapshot = (sessionId: string): VoiceLiveTraceSnapshot => {
    const state = states.get(sessionId);
    if (!state) {
      return {
        turnStatus: "idle",
        currentPlanStep: null,
        planSteps: [],
        editedFiles: [],
        lastError: null,
        lastCommand: null,
        recentEvents: [],
        lastAssistantSnippet: null,
      };
    }
    const currentPlanStep = state.planSteps.find((s) => s.status === "in_progress")?.text ?? null;
    const snippet = state.assistantBuffer.trim()
      ? tailTextAtCodePoint(scrubVoiceTraceText(state.assistantBuffer, Number.POSITIVE_INFINITY), 320)
      : null;
    return {
      turnStatus: state.turnStatus,
      currentPlanStep,
      planSteps: state.planSteps.map((s) => ({ ...s })),
      editedFiles: [...state.editedFiles],
      lastError: state.lastError,
      lastCommand: state.lastCommand ? { ...state.lastCommand } : null,
      recentEvents: state.entries.slice(-15).map((e) => ({ ...e })),
      lastAssistantSnippet: snippet,
    };
  };

  const clear = (sessionId: string): void => {
    states.delete(sessionId);
  };

  return { observe, snapshot, clear };
}
