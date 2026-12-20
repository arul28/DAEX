import type { ScreenControlBatchStep, ScreenControlLook } from "../../../../shared/types/cuaScreenControl";
import { runHybridCuaGoal, type HybridCuaExecutionMode, type HybridCuaRunResult } from "./cuaHybridOrchestrator";
import {
  learnFromLiveRun,
  planToScreenControlBatchSteps,
  recordLiveTemplateOutcome,
  tryMatchLiveTemplate,
  type LiveTemplateInputStep,
} from "./paramTemplateMemory";
import type { CuaMotorClient } from "./cuaMotorClients";
import type { AuthorizedCuaMotorMode } from "./cuaMotorPolicy";
import {
  formatBrowserTabsSummary,
  formatWindowsSummary,
  runFastCuaGoal,
  type FastCuaScreenControlAdapter,
  type FastCuaRunOptions,
  type FastCuaTraceEvent,
  type PendingConfirmAction,
} from "./fastCuaLoop";
import { executeDirectVoiceTool, extractSpokenSitesFromGoal, normalizeDirectUrl } from "./voiceFastTools";
import {
  buildSystem1VisualMarks,
  chooseBestUiElement,
  classifyMidRunInterruption,
  triageSpokenUtterance,
  type DecisionRecentTurn,
  type DecisionSpokenTriage,
  type planNextSystem1ChainStep,
} from "./geminiDecisionClient";
import {
  BROWSER_SHORTCUT_MAP,
  discoverInstalledMacApps,
  runSystem1CuaHarness,
  SHARED_SYSTEM1_SHORTCUTS,
  WINDOW_OP_PLACEMENTS,
  type System1VisionMode,
} from "./cuaSystem1Harness";

export type LiveSessionState = "IDLE" | "EXECUTING" | "HELD";

export type LiveHoldReason =
  | "user_stop"
  | "user_objection"
  | "human_takeover"
  | "wrong_target_incident"
  | "transport_closed";

export type UserUtteranceKind =
  | "stop"
  | "objection_shock"
  | "status_check"
  | "acknowledgment"
  | "steer_correction"
  | "new_instruction";

export interface LiveSessionMemoryEntry {
  goal: string;
  app: string;
  windowId?: number;
  region?: string;
  title: string;
  ok: boolean;
  summary: string;
}

export interface LiveTaskResultPayload {
  goal: string;
  ok: boolean;
  verified?: boolean;
  totalMs?: number;
  summary?: string;
  activeApp?: string;
  activeWindow?: string;
  activeSize?: string;
  windowsSummary?: string;
  browserTabsSummary?: string;
  postCheckFailures?: string[];
  videoFrameBase64?: string;
  videoMimeType?: string;
  executedLayer?: string;
  motorLabel?: string;
  turns?: number;
}

export interface LiveVoiceToolOutcome {
  isError: boolean;
  videoFrameBase64?: string;
  videoMimeType?: string;
  result: Record<string, unknown>;
}

export interface LiveReplyCardPayload {
  ok: boolean;
  body: string;
  tier: string;
  ms: number;
  goal?: string;
  needsInput?: boolean;
}

export interface LiveSpokenCommandResult extends HybridCuaRunResult {
  ignoredSideChatter?: boolean;
  incompleteFragment?: boolean;
  normalizedText?: string;
  system1Triage?: DecisionSpokenTriage | null;
}

export interface LiveControlSessionConfig {
  copilot: FastCuaScreenControlAdapter & {
    clearOverlays?: () => void;
    ensureStarted: (mode: "drive" | "assist" | "teach", clearHumanHold?: boolean) => Promise<void>;
    invalidateActive: () => void;
  };
  getMode: () => "drive" | "assist" | "teach";
  getStrategy: () => HybridCuaExecutionMode;
  getGeminiApiKey: () => string;
  getMotorClient: () => CuaMotorClient | null;
  /** Optional heavier fallback motor client used ONLY if the primary fast motor stalls (0ms on normal turns). */
  getFallbackMotorClient?: () => CuaMotorClient | null;
  getAuthorizedMotorMode?: () => AuthorizedCuaMotorMode;
  isMotorGeminiRest?: () => boolean;
  isQuietMode?: () => boolean;
  isConfirmExternalSendsEnabled?: () => boolean;
  isSystem1Enabled?: () => boolean;
  /** Controls System-1 multimodal visual ticks (`off` | `adaptive` | `always`). Defaults to `adaptive`. */
  getSystem1VisionMode?: () => System1VisionMode;
  /** Optional override for installed macOS apps list (defaults to cached `discoverInstalledMacApps()`). */
  getInstalledApps?: () => ReadonlyArray<string>;
  encodeImage: FastCuaRunOptions["encodeImage"];
  imagesDiffer?: FastCuaRunOptions["imagesDiffer"];
  captureVoiceFrame?: (maxW: number, maxBytes: number, fallbackPath?: string) => Promise<string | null>;
  sendToChatFallback?: (goal: string, context: string) => Promise<{ ok: boolean; summary: string }>;
  /** Compact prompt-cached Scout brief appended once to the Layer-2 motor system instruction. */
  scoutBrief?: string;
  /** Optional Layer-3 bridge: query the Scout's memory/archive mid-loop. */
  onAskScout?: (question: string) => Promise<string>;
  /** Optional Layer-3 bridge: hand off engineering/DAEX/MCP tasks to the Scout's main thread. */
  onHandoffScout?: (args: { instruction: string; screenContext: string }) => Promise<{ accepted: boolean; summary: string }>;
  /** Optional hook called whenever a Live Screen run completes (for 1-line Scout chat receipts). */
  onRunCompleted?: (receipt: { utterance: string; summary: string; ok: boolean; handedOff?: boolean }) => void;
  /** Enable parameterized muscle-memory replay & auto-learning around System-2 runs. */
  enableParamTemplates?: boolean;
  onStateChange?: (state: { pillState: "idle" | "acting" | "error"; sessionState: LiveSessionState; detail: string }) => void;
  onConfirmChange?: (confirm: PendingConfirmAction | null) => void;
  onReplyCard?: (card: LiveReplyCardPayload) => void;
  onTaskResult?: (payload: LiveTaskResultPayload, generation: number) => void;
  onTrace?: (event: FastCuaTraceEvent) => void;
  onBarrier?: (phase: string, data?: Record<string, unknown>) => Promise<void> | void;
  /** Injectable runner for deterministic unit/replay testing; defaults to real `runHybridCuaGoal`. */
  runGoalImpl?: typeof runHybridCuaGoal;
  /** Injectable direct tool executor for deterministic testing; defaults to real `executeDirectVoiceTool`. */
  executeDirectImpl?: typeof executeDirectVoiceTool;
  /** Injectable System-1 triage implementation for deterministic testing. */
  triageSpokenImpl?: typeof triageSpokenUtterance;
  /** Injectable System-1 element picker implementation for deterministic testing. */
  chooseElementImpl?: typeof chooseBestUiElement;
  /** Injectable System-1 bounded chainer step planner for deterministic testing. */
  planChainStepImpl?: typeof planNextSystem1ChainStep;
  /** Injectable System-1 mid-run interruption classifier for deterministic testing. */
  classifyInterruptionImpl?: typeof classifyMidRunInterruption;
}

function extractLearnableTemplateSteps(steps: readonly ScreenControlBatchStep[]): LiveTemplateInputStep[] {
  if (!steps.length || steps.length > 8) return [];
  const out: LiveTemplateInputStep[] = [];
  for (const step of steps) {
    if (step.op === "click" && step.target) {
      out.push({
        op: "click",
        target: step.target,
        ...(step.button ? { button: step.button } : {}),
        ...(step.count != null ? { count: step.count } : {}),
      });
      continue;
    }
    if (step.op === "type" && typeof step.text === "string" && step.text.length > 0) {
      out.push({ op: "type", text: step.text });
      continue;
    }
    if (step.op === "press" && typeof step.key === "string" && step.key.length > 0) {
      out.push({
        op: "press",
        key: step.key,
        ...(step.modifiers && step.modifiers.length > 0 ? { modifiers: step.modifiers } : {}),
      });
      continue;
    }
    if (step.op === "wait") continue;
    return [];
  }
  return out;
}

// Immediate hard stop cues (e.g. "stop", "freeze", "don't do that") match even with trailing words,
// whereas "never mind" / "cancel" / "hold on" ONLY mean halt when standalone — NEVER when followed by
// a replacement target like "nevermind, Twitter" or "nevermind open DAEX"!
const STOP_RE =
  /^(?:(?:hey\s+|yo\s+|please\s+|wait\s+|ok(?:ay)?\s+|no\s+)?(?:stop(?:\s+(?:it|everything|now|clicking|typing))?|abort|freeze|quit\s+that|don'?t\s+do\s+that|shut\s+it\s+down)\b|(?:hey\s+|yo\s+|please\s+|wait\s+|ok(?:ay)?\s+|no\s+)?(?:never\s*mind|cancel|hold\s+on)[?!.,\s]*$)/i;

const OBJECTION_SHOCK_RE =
  /^(?!.*\b(?:reopen|restore|undo|bring\s+back|open\s+back)\b).*\b(?:what\s+the\s+(?:fuck|hell)|wtf|why\s+did\s+you\s+(?:do|type|click|send|open|quit|close)|you\s+just\s+(?:sent|typed|closed|quit|clicked)|(?<!\b(?:what|whatever|how|when|where)\s+)(?:he|it)\s+just\s+(?:sent|typed|closed|quit|clicked)|bruh\b.*(?:that\s+was|wrong|stop|sent|agent)|no+[!,.]+\s*(?:stop|don'?t|why|what)|whoa[,\s]+(?:stop|no|whoa)|stop\s+stop|stop\s+typing|stop\s+clicking)\b/i;

const PUSHBACK_CORRECTION_RE =
  /\b(?:no\s+you\s+didn'?t|you\s+didn'?t\s+(?:click|open|do|send|hit|press)|you(?:'re|\s+are)\s+not\s+(?:clicking|doing|opening)|you\s+(?:missed|keep\s+missing)|it(?:'s|\s+is)\s+not\s+open|still\s+not\s+(?:open|live|clicked|sent)|didn'?t\s+(?:work|click|open|register|hit)|try\s+again|wrong\s+(?:one|button|window|tab|chat))\b/i;

const CHECK_IN_RE =
  /^(?:hey\s+|yo\s+|um+\s+|uh+\s+)?(?:are\s+you\s+(?:still\s+)?(?:there|here|working|alive|doing\s+it)|you\s+still\s+(?:there|here|working)|how(?:'s|\s+is)\s+it\s+going|what\s+are\s+you\s+doing|status|hello|hey|bro\s+are\s+you\s+(?:there|doing\s+it))\b[?!.,\s]*$/i;

const ACK_RE =
  /^(?:thanks?|thank\s+you|nice|cool|good|great|ok(?:ay)?|alright|all\s+right|got\s+it|oh|uh\s+huh|mm\s*hmm|yeah|yep|yup|sure|sick|awesome|bet|right|well|so|um+|uh+|er+|ah+|hmm+|mm+|like|whatever)[.,!?\s]*$/i;

const FILLER_ONLY_RE =
  /^(?:(?:um+|uh+|er+|ah+|hmm+|mm+|so|well|like|okay|ok|alright|all\s+right|right|oh|now|yeah|yep|yup)[.,!?\s]*){1,3}$/i;

const CONFIRM_YES_RE =
  /^(?:(?:ok(?:ay)?|alright|yes|yeah|yep|yup|sure|please)[,\s]+)*(?:yes|yeah|yep|yup|sure|confirm(?:ed|ing)?|send(?:\s+it)?|do\s+it|go\s+ahead(?:\s+and\s+(?:send(?:\s+it)?|go\s+live))?|go\s+for\s+it|hit\s+send|press\s+enter|looks\s+good)[?!.,\s]*$/i;

const CONFIRM_NO_RE =
  /^(?:(?:ok(?:ay)?|no|nope|nah)[,\s]+)*(?:no|nope|nah|cancel|don'?t\s+send(?:\s+it)?|never\s*mind|abort|stop|skip\s+it)[?!.,\s]*$/i;

/** Only true questions / explicit clarifications should keep `awaitingUserReply` active (NOT generic `!ok` failures!). */
const ASSISTANT_ASKED_USER_RE =
  /\?\s*$|\b(?:tell\s+me\s+(?:the|which|what)|if\s+you\s+mean|please\s+clarify|which\s+one\s+did\s+you\s+mean|what\s+would\s+you\s+like|did\s+you\s+mean)\b/i;

/** Deterministic structural fingerprint of the current desktop state (text/URL/AX/OCR only — zero image upload). */
export function computeDesktopStateSig(look: ScreenControlLook | null | undefined): string {
  if (!look) return "";
  let activeTabSig = "";
  for (const bw of look.browserTabs ?? []) {
    const tabs = bw.tabs ?? [];
    const active = tabs.find((t) => t.active);
    if (active) {
      activeTabSig = `${bw.windowId}:count=${tabs.length}:${active.index}:${(active.url || "").trim()}:${(active.title || "").trim()}`;
      break;
    }
  }
  const axSig = (look.elements ?? [])
    .map((e) => (e.label || "").trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 28)
    .join("|");
  const ocrSig = (look.texts ?? [])
    .map((t) => (t.text || "").trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 24)
    .join("|");
  return `${look.owner || ""}|${look.windowId ?? ""}|${(look.windowTitle || "").trim()}|${activeTabSig}|${axSig}|${ocrSig}`;
}

/**
 * Context-aware phonetic cleanup for local Parakeet STT mishearings (0ms, $0).
 * Strictly repairs well-known DAEX/macOS terms & open-tab/window names without mangling dictated prose.
 */
export function normalizeSpokenTranscript(
  rawText: string,
  _look?: ScreenControlLook | null,
  _recentMemory?: ReadonlyArray<LiveSessionMemoryEntry>,
): string {
  let out = String(rawText || "").trim();
  if (!out) return "";
  // Repair Parakeet joined words like "OpenSafari" -> "Open Safari" (case-sensitive lookahead so "opened"/"closes" are NEVER split!)
  out = out.replace(/\b([Oo]pen|[Cc]lose|[Cc]lick|[Ff]ocus)(?=[A-Z])/g, "$1 ");
  // Product brand cleanup: "DX" / "day X" -> "DAEX"
  out = out.replace(/\b(?:day\s+x|d-x|dx)\b(?=\s+(?:repo|chat|app|issues|window|screen|tab)|$|[.,!?])/gi, "DAEX");
  out = out.replace(/\b(?:to|in|into|of|on|open|for)\s+(?:the\s+)?(?:day\s+x|d-x|dx)\b/gi, (m) =>
    m.replace(/\b(?:day\s+x|d-x|dx)\b/i, "DAEX"),
  );
  // Generic English STT contraction: "ex out of" -> "X out of"
  out = out.replace(/\b(?:x\s+side\s+of|next\s+out\s+of|ex\s+out\s+of)\b/gi, "X out of");
  return out;
}

const SPOKEN_PLACEMENT_MAP: Record<string, string> = {
  left: "left",
  "left side": "left",
  "left half": "left",
  right: "right",
  "right side": "right",
  "right half": "right",
  top: "top",
  "top half": "top",
  bottom: "bottom",
  "bottom half": "bottom",
  full: "full",
  fullscreen: "full",
  "full screen": "full",
  maximize: "full",
  center: "center",
  "top left": "top_left",
  "top-left": "top_left",
  "top right": "top_right",
  "top-right": "top_right",
  "bottom left": "bottom_left",
  "bottom-left": "bottom_left",
  "bottom right": "bottom_right",
  "bottom-right": "bottom_right",
};

/**
 * Pure 0-LLM deterministic reflex parser for unmistakable single-step spoken commands.
 * NEVER touches compound / multi-step / investigative sentences (those go verbatim to System 1 / System 2!).
 */
export function parseSpokenReflex(
  rawText: string,
  look?: ScreenControlLook | null,
): { name: "window_action" | "navigate_window" | "quick_act" | "clear_overlays"; args: Record<string, unknown> } | null {
  const clean = String(rawText || "")
    .trim()
    .replace(
      /^(?:(?:hey\s+daex|oh|um+|uh+|so|well|now|alright|all\s+right|ok(?:ay)?|please|can\s+you|could\s+you|go\s+ahead\s+and|just)[,\s]+)+/i,
      "",
    )
    // Strip leading mid-word hesitation fillers after a verb ("open up uh Grok Bot" -> "open up Grok Bot")
    .replace(/\b(open(?:\s+up)?|focus|close|go(?:\s+back)?\s+to|switch(?:\s+back)?\s+to)\s+(?:uh+|um+)[,\s]+/gi, "$1 ")
    .replace(/[.?!]+$/, "")
    .trim();
  if (!clean || clean.length > 96) return null;

  // 0. Clear highlights / overlays reflex (instant 0ms!)
  if (
    /^(?:clear|remove|hide|erase|dismiss|get\s+rid\s+of)\s+(?:all\s+)?(?:the\s+)?(?:screen\s+)?(?:overlays?|drawings?|rings?|highlights?|marks?|annotations?|boxes?)$/i.test(
      clean,
    )
  ) {
    return { name: "clear_overlays", args: {} };
  }

  // Never intercept compound or investigative requests — let the persistent smart vision motor own the entire goal!
  if (
    /\b(?:and\s+(?:then\s+)?(?:open|click|type|find|check|go|tell|send|message|scroll|search|sign|log|highlight|put|move|close|tile|draft|paste|copy|make|draw)|then\s+|after\s+that|while\s+|figure\s+out|find\s+out|check\s+if|whether|history|email|login|sign\s*in|tell\s+|message\s+|ask\s+|draft\s+|highlight|ring|circle|click|type|drag|draw|sketch|recreate|copy|paste)\b/i.test(
      clean,
    )
  ) {
    return null;
  }

  // 0.5 Fullscreen / exit fullscreen reflex
  if (
    /^(?:(?:exit|leave|un)\s*)?full\s*screen(?:\s+(?:this|it|the\s+window))?$|^make\s+(?:this|it)\s+full\s*screen$/i.test(
      clean,
    )
  ) {
    return { name: "quick_act", args: { op: "press", key: "f", modifiers: ["cmd", "control"] } };
  }

  // 1. Scroll reflex with optional pane/sidebar targeting ("scroll up in the left sidebar", "scroll down")
  const scrollMatch =
    /^scroll\s+(up|down|left|right)(?:\s+(?:in\s+|on\s+)?(?:the\s+)?(left\s+sidebar|sidebar|left\s+pane|left|right\s+pane|right|center|main(?:\s+pane)?))?$/i.exec(
      clean,
    );
  if (scrollMatch) {
    const dir = scrollMatch[1]!.toLowerCase();
    const rawPane = (scrollMatch[2] || "").toLowerCase();
    const pane = /left|sidebar/.test(rawPane)
      ? "left_sidebar"
      : /right/.test(rawPane)
        ? "right_pane"
        : /center|main/.test(rawPane)
          ? "center"
          : undefined;
    return {
      name: "quick_act",
      args: { op: "scroll", direction: dir, ...(pane ? { pane } : {}) },
    };
  }

  // 2a. "In a new tab, go to Reddit / x.com"
  const newTabPrefixNav =
    /^in\s+(?:a\s+)?new\s+tab[,\s]+(?:go\s+to|navigate\s+to|open(?:\s+up)?|pull\s+up)\s+(.+)$/i.exec(clean);
  if (newTabPrefixNav) {
    const url = normalizeDirectUrl(newTabPrefixNav[1]!.replace(/^(?:the\s+)/i, "").trim());
    if (url) {
      return { name: "navigate_window", args: { url, newTab: true } };
    }
  }

  // 2b. Navigate reflex ("go to twitter", "to twitter", "go back to reddit", "open news.ycombinator.com in a new tab")
  const navMatch =
    /^(?:(?:go(?:\s+back)?\s+)?to|navigate\s+to|open(?:\s+up)?|pull\s+up|switch(?:\s+back)?\s+to)\s+([a-z0-9 ._-]{1,64}?)(?:\s+tab)?(?:\s+in\s+(?:a\s+)?(new\s+tab))?$/i.exec(
      clean,
    );
  if (navMatch) {
    const rawSite = navMatch[1]!.trim().replace(/^(?:the\s+)/i, "");
    const url = normalizeDirectUrl(rawSite);
    if (url) {
      return {
        name: "navigate_window",
        args: { url, ...(navMatch[2] ? { newTab: true } : {}) },
      };
    }
  }

  // 2c. "X out of Ableton[, close it out]" -> window_action(close)
  const xOutMatch =
    /^(?:x\s+out(?:\s+of)?|close(?:\s+out)?(?:\s+of)?)\s+([a-zA-Z0-9][a-zA-Z0-9 ._-]{0,36}?)(?:[,\s]+close\s+it(?:\s+out)?)?$/i.exec(
      clean,
    );
  if (xOutMatch) {
    const rawApp = xOutMatch[1]!.trim().replace(/^(?:the\s+|my\s+)/i, "");
    if (!/^(?:a\s+|this\s+|that\s+|the\s+|it|ads?|these\s+ads?|all\s+these\s+ads?|pop-?ups?|tab|window|dialog|banner)/i.test(rawApp)) {
      return { name: "window_action", args: { action: "close", app: rawApp } };
    }
  }

  // 3. Window open / focus / go back to / tile / close / minimize reflex
  const winMatch =
    /^(open(?:\s+up)?|focus|bring\s+up|switch(?:\s+back)?\s+to|go\s+back\s+to|move|put|tile|snap|close|minimize)\s+([a-zA-Z0-9][a-zA-Z0-9 ._-]{0,36}?)(?:\s+(?:to|on)\s+(?:the\s+)?(left(?:\s+(?:side|half))?|right(?:\s+(?:side|half))?|top(?:\s+(?:half|left|right))?|bottom(?:\s+(?:half|left|right))?|full(?:\s*screen)?|center|top-left|top-right|bottom-left|bottom-right)(?:\s+of\s+the\s+screen)?)?$/i.exec(
      clean,
    );
  if (winMatch) {
    const verb = winMatch[1]!.toLowerCase();
    const rawApp = winMatch[2]!.trim().replace(/^(?:the\s+|my\s+)/i, "");
    const rawPlace = (winMatch[3] || "").toLowerCase().trim();
    const placement = rawPlace ? SPOKEN_PLACEMENT_MAP[rawPlace] : undefined;
    // Don't hijack "open up" (trailing fragment -> app="up"), "open a new tab", "open the vote tab",
    // "open apps" (in-page nav link!), "close this tab", or "go back to the issues"!
    if (
      /^(?:up|down|out|in|back|off|on|a|an|this|that|the|it|here|there|my|some|tab|new\s+tab|window|new\s+window|link|page|history|settings|menu|issues|ads|article|post|chat|thread|arrangement|mode|apps|vote|about|ledger|home|profile|billing|webhooks|developer\s+settings)(?:\s|$)/i.test(
        rawApp,
      ) ||
      /\b(?:tab|page|link|button|section|menu|panel|sidebar|settings|list)\s*$/i.test(rawApp)
    ) {
      return null;
    }
    if ((verb === "move" || verb === "put" || verb === "tile" || verb === "snap") && !placement) {
      return null;
    }
    const lowApp = rawApp.toLowerCase();
    const isKnownWindow = Boolean(look?.windows?.some((w) => (w.app || "").toLowerCase() === lowApp));
    if (!isKnownWindow && look) {
      const matchesOnScreenLabel =
        look.elements?.some((e) => (e.label || "").trim().toLowerCase() === lowApp) ||
        look.texts?.some((t) => (t.text || "").trim().toLowerCase() === lowApp);
      if (matchesOnScreenLabel) {
        // An on-screen link/button matches this exact word — let System 1 click it!
        return null;
      }
    }
    const action = REFLEX_VERB_TO_ACTION[verb] ?? (verb.startsWith("open") ? "open" : "focus");
    return {
      name: "window_action",
      args: { action, app: rawApp, ...(placement ? { placement } : {}) },
    };
  }

  return null;
}

const REFLEX_VERB_TO_ACTION: Record<string, string> = {
  close: "close",
  minimize: "minimize",
  move: "tile",
  put: "tile",
  tile: "tile",
  snap: "tile",
};

const DIRECT_WINDOW_LAYOUT_OPS = new Set(["unfullscreen", "minimize", "close", "quit"]);

type Pass1FastToolSpec = {
  toolName: "window_action" | "navigate_window" | "quick_act" | "clear_overlays";
  toolArgs: Record<string, unknown>;
  fallbackToHarnessOnMiss?: boolean;
};

type SpokenCommandOpts = {
  strategy?: HybridCuaExecutionMode;
  mode?: "drive" | "assist" | "teach";
  audioWav?: Buffer | null;
  forceComplete?: boolean;
  skipSystem1?: boolean;
  _followupDepth?: number;
  _fromQueuedFollowup?: boolean;
};

function makeTier0Result(
  normalizedText: string,
  t0: number,
  overrides: Partial<LiveSpokenCommandResult> & Pick<LiveSpokenCommandResult, "ok" | "verified" | "summary">,
): LiveSpokenCommandResult {
  return {
    turns: 0,
    totalMs: Date.now() - t0,
    finalLook: null,
    executedLayer: "tier0",
    normalizedText,
    ...overrides,
  };
}

function hasStrongConcreteMatch(tr: DecisionSpokenTriage): boolean {
  return (
    tr.actionClass !== "ignore_side_chatter" &&
    tr.actionClass !== "incomplete_fragment" &&
    tr.actionClass !== "needs_full_agent" &&
    tr.actionClassConfidence >= 0.78 &&
    ((tr.targetElement != null && tr.targetElement.confidence >= 0.78) ||
      (tr.targetWindowId != null && (tr.targetWindowConfidence ?? 0) >= 0.80) ||
      (tr.targetTabIndex != null && (tr.targetTabConfidence ?? 0) >= 0.80) ||
      (tr.layoutOp != null && tr.layoutOp !== "none" && (tr.layoutOpConfidence ?? 0) >= 0.80))
  );
}

function isUnintelligibleShortUtterance(text: string, triage: DecisionSpokenTriage, awaitingAnswerNow: boolean): boolean {
  if (awaitingAnswerNow) return false;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  if (wordCount > 5) return false;
  const noResolvedTarget =
    (triage.targetWindowId == null || (triage.targetWindowConfidence ?? 0) < 0.75) &&
    (!triage.targetApp || (triage.targetAppConfidence ?? 0) < 0.75) &&
    (triage.targetTabIndex == null || (triage.targetTabConfidence ?? 0) < 0.75) &&
    (!triage.layoutOp || triage.layoutOp === "none" || (triage.layoutOpConfidence ?? 0) < 0.75) &&
    (!triage.targetElement || triage.targetElement.confidence < 0.78) &&
    extractSpokenSitesFromGoal(text).length === 0;
  return (
    (noResolvedTarget && triage.actionClassConfidence < 0.50 && triage.addressedToAssistant < 0.88) ||
    (noResolvedTarget &&
      (triage.actionClass === "browser_navigate_or_tab" || triage.actionClass === "open_or_focus_app") &&
      triage.actionClassConfidence < 0.72) ||
    (wordCount <= 4 && triage.thoughtComplete < 0.42 && triage.actionClassConfidence < 0.62)
  );
}

/**
 * Pure data-driven Pass-1 triage router for single-step app/window/tab/layout/shortcut commands (5c/5d/5e).
 * Zero duplicated shortcut tables — reads `BROWSER_SHORTCUT_MAP`, `SHARED_SYSTEM1_SHORTCUTS`, and `WINDOW_OP_PLACEMENTS`.
 */
function resolvePass1FastToolCall(
  triage: DecisionSpokenTriage,
  text: string,
  warmBefore: ScreenControlLook | null,
): Pass1FastToolSpec | null {
  // 5c. Fuzzy open/focus window OR launch closed installed macOS app
  if (triage.actionClass === "open_or_focus_app" && triage.actionClassConfidence >= 0.76) {
    if (triage.targetWindowId != null && (triage.targetWindowConfidence ?? 0) >= 0.76) {
      return { toolName: "window_action", toolArgs: { action: "focus", windowId: triage.targetWindowId } };
    }
    if (triage.targetApp && (triage.targetAppConfidence ?? 0) >= 0.76) {
      return {
        toolName: "window_action",
        toolArgs: { action: "open", app: triage.targetApp },
        fallbackToHarnessOnMiss: true,
      };
    }
  }

  // 5d. Fuzzy switch browser tab OR direct single-site navigation
  if (triage.actionClass === "browser_navigate_or_tab" && triage.actionClassConfidence >= 0.76) {
    if (triage.targetTabIndex != null && (triage.targetTabConfidence ?? 0) >= 0.78 && !/\bnew\s+tab\b/i.test(text)) {
      return {
        toolName: "quick_act",
        toolArgs: {
          op: "switch_tab",
          index: triage.targetTabIndex,
          ...(triage.targetTabWindowId != null ? { windowId: triage.targetTabWindowId } : {}),
        },
      };
    }
    const directSites = extractSpokenSitesFromGoal(text);
    if (directSites.length === 1) {
      const site = directSites[0]!;
      return {
        toolName: "navigate_window",
        toolArgs: {
          url: site.url,
          ...(site.newTab ? { newTab: true } : {}),
          ...(triage.targetWindowId != null && (triage.targetWindowConfidence ?? 0) >= 0.75
            ? { windowId: triage.targetWindowId }
            : {}),
        },
      };
    }
  }

  // 5e. Universal OS / browser shortcuts, window layout, scroll, or clear_highlights
  const lop = triage.layoutOp;
  if (!lop || lop === "none" || (triage.layoutOpConfidence ?? 0) < 0.76) return null;
  const hasStrongLayoutOp =
    (triage.layoutOpConfidence ?? 0) >= 0.78 &&
    !/^\s*(?:what|why|how|where|when|who|should|would|could\s+you\s+explain)\b/i.test(text);
  const eligibleLayoutClass =
    triage.actionClass === "window_layout" ||
    triage.actionClass === "scroll_or_overlay" ||
    (triage.actionClass === "browser_navigate_or_tab" && lop in BROWSER_SHORTCUT_MAP && hasStrongLayoutOp);
  if (
    !eligibleLayoutClass ||
    !(triage.actionClassConfidence >= 0.76 || (hasStrongLayoutOp && triage.actionClassConfidence >= 0.50))
  ) {
    return null;
  }

  const wid =
    triage.targetWindowId != null && (triage.targetWindowConfidence ?? 0) >= 0.75
      ? triage.targetWindowId
      : warmBefore?.windowId;

  if (lop === "clear_highlights") return { toolName: "clear_overlays", toolArgs: {} };
  if (
    lop === "scroll_up" ||
    lop === "scroll_down" ||
    lop === "scroll_top" ||
    lop === "scroll_bottom" ||
    ((lop === "scroll_left" || lop === "scroll_right") && /\bscroll\b/i.test(text))
  ) {
    return {
      toolName: "quick_act",
      toolArgs: { op: "scroll", direction: lop.slice(7), goal: text, ...(wid != null ? { windowId: wid } : {}) },
      fallbackToHarnessOnMiss: true,
    };
  }
  const sc = SHARED_SYSTEM1_SHORTCUTS[lop];
  if (sc) {
    return {
      toolName: "quick_act",
      toolArgs: {
        op: "press",
        key: sc.key,
        ...(sc.modifiers ? { modifiers: sc.modifiers } : {}),
        ...(!sc.globalOsKey && wid != null ? { windowId: wid } : {}),
      },
    };
  }
  if (lop === "new_window") {
    const winApp =
      (triage.targetApp && (triage.targetAppConfidence ?? 0) >= 0.70 ? triage.targetApp : undefined) ??
      warmBefore?.windows?.find((w) => w.windowId === wid)?.app;
    if (winApp) return { toolName: "window_action", toolArgs: { action: "new_window", app: winApp } };
  }
  if (DIRECT_WINDOW_LAYOUT_OPS.has(lop) && wid != null) {
    return { toolName: "window_action", toolArgs: { action: lop, windowId: wid } };
  }
  const tilePlacement = WINDOW_OP_PLACEMENTS[lop as keyof typeof WINDOW_OP_PLACEMENTS];
  if (tilePlacement && wid != null) {
    return { toolName: "window_action", toolArgs: { action: "tile", windowId: wid, placement: tilePlacement } };
  }
  return null;
}

function shouldEnterSystem1Harness(triage: DecisionSpokenTriage, goal?: string): boolean {
  // Multi-site + multi-window spatial pairing (e.g. "left one CNN.com, right one Fox.com") can cross-wire
  // independent parallel Decision 2 questions — route straight to System 2's pipelined parallel navigate batch!
  if (
    goal &&
    extractSpokenSitesFromGoal(goal).length >= 2 &&
    /\b(?:left|right|top|bottom|first|second|third|fourth|each\s+window|both\s+windows|one\b.*\b(?:other|right|left|second))\b/i.test(goal)
  ) {
    return false;
  }
  const classProbs = triage.actionClassProbabilities;
  const nonGenerativeProb = classProbs
    ? (classProbs.open_or_focus_app ?? 0) +
      (classProbs.browser_navigate_or_tab ?? 0) +
      (classProbs.window_layout ?? 0) +
      (classProbs.scroll_or_overlay ?? 0) +
      (classProbs.single_ui_click_or_highlight ?? 0) +
      (classProbs.multi_step_nav_chain ?? 0)
    : 0;
  const needsAgentProb =
    classProbs?.needs_full_agent ?? (triage.actionClass === "needs_full_agent" ? triage.actionClassConfidence : 0);
  const splitIntoSystem1 =
    triage.actionClass !== "ignore_side_chatter" &&
    triage.actionClass !== "incomplete_fragment" &&
    triage.addressedToAssistant >= 0.85 &&
    triage.thoughtComplete >= 0.85 &&
    ((triage.actionClass !== "needs_full_agent" && nonGenerativeProb >= 0.72 && needsAgentProb < 0.25) ||
      (nonGenerativeProb >= 0.65 && needsAgentProb < 0.35) ||
      (triage.actionClass === "multi_step_nav_chain" &&
        triage.actionClassConfidence >= 0.52 &&
        needsAgentProb < 0.30));
  return (
    (triage.actionClass === "multi_step_nav_chain" && triage.actionClassConfidence >= 0.68) ||
    (triage.actionClass === "browser_navigate_or_tab" && triage.actionClassConfidence >= 0.68) ||
    (triage.actionClass === "open_or_focus_app" && triage.actionClassConfidence >= 0.76) ||
    splitIntoSystem1
  );
}

/**
 * Deterministic, code-enforced classifier for spoken user utterances.
 * Runs BEFORE tool admission so shock/anger/stop/check-ins/fillers NEVER silently trigger mutations or abort active runs!
 */
export function classifyUserUtterance(
  rawText: string | null | undefined,
  hasActiveRun: boolean,
): UserUtteranceKind {
  const text = String(rawText ?? "").trim();
  if (!text) return "acknowledgment";
  if (OBJECTION_SHOCK_RE.test(text)) return "objection_shock";
  if (STOP_RE.test(text)) return "stop";
  if (CHECK_IN_RE.test(text)) return "status_check";
  if (ACK_RE.test(text) || FILLER_ONLY_RE.test(text)) return "acknowledgment";
  if (hasActiveRun) return "steer_correction";
  return "new_instruction";
}

export function computeVoiceCallKey(name: string, args: Record<string, unknown>): string {
  if (name === "do_on_screen") {
    const normGoal = String(args?.goal || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    return `do_on_screen:${normGoal}`;
  }
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(args || {}).sort()) sorted[k] = args[k];
  return `${name}:${JSON.stringify(sorted)}`;
}

/**
 * Single authoritative Live Voice + CUA Control Plane shared by Skydive Lab, Chaos Engine v4,
 * and production DAEX Voice.
 *
 * Hard invariants enforced in code (NOT just prompts):
 * 1. Monotonic `generation`: every stop/barge-in/takeover revokes prior generations; every async
 *    continuation re-checks `myGen === this.generation` after every `await` (zero stale callbacks).
 * 2. Single desktop writer: serialized `writerChain` holds slots across escalations so two tasks
 *    can never race on the desktop or warm motor client.
 * 3. Authoritative intent admission: `stop`, `objection_shock`, `status_check`, and `acknowledgment`
 *    NEVER authorize mutating tools; shock/stop/takeover enter `HELD` until a fresh clean user turn.
 * 4. Zero autonomous error-retry spirals: after a mutating tool fails in `turnSeq`, the same turn
 *    cannot keep spawning rephrased `do_on_screen` retries without a fresh user utterance.
 * 5. Zero synthetic assistant-promise authorization (no `emptyPromiseNudge`).
 */
export class LiveControlSession {
  private state: LiveSessionState = "IDLE";
  private holdReason: LiveHoldReason | null = null;
  private heldAtTurnSeq = -1;
  private generation = 0;

  private activeAbort: AbortController | null = null;
  private activeGoalNorm = "";
  private activeGoalText = "";
  private activePhaseDetail = "";
  private activeGoalStartedAt = 0;
  private readonly activeToolCallIds = new Map<string, number>();
  private readonly activeSteerQueue: string[] = [];
  private readonly activeFollowUpQueue: string[] = [];

  private lastVoiceTurnSeq = -1;
  private readonly executedKeysInTurn = new Set<string>();
  private readonly failedTurnSeqs = new Set<number>();
  private readonly turnUtteranceKinds = new Map<number, UserUtteranceKind>();
  private readonly turnUtteranceTexts = new Map<number, string>();

  private writerChain: Promise<void> = Promise.resolve();
  private lastCachedLook: { look: ScreenControlLook; at: number } | null = null;
  private prewarmInFlight: Promise<ScreenControlLook | null> | null = null;
  private hasActiveHighlights = false;
  private lastAssistantAskedUser = false;
  private lastSystem1Click: { label: string; at: number } | null = null;
  private lastWorkingApp = "";
  private readonly recentMemory: LiveSessionMemoryEntry[] = [];
  /** Rolling 30s buffer of recent unhandled/ignored speech so "type that out" / delayed dictation never loses words. */
  private readonly recentUnhandledSpeech: Array<{ text: string; at: number }> = [];
  private pendingConfirm: PendingConfirmAction | null = null;
  private spokenTurnSeq = 0;

  constructor(private readonly cfg: LiveControlSessionConfig) {}

  /**
   * Speculative open-mic screen pre-capture (Benson-style): call the instant VAD hears speech start.
   * Deduplicated & non-blocking so Turn 1 skips the ~700ms blocking `LOOK` after the user stops talking!
   */
  prewarmLook(minStaleMs = 1_200): Promise<ScreenControlLook | null> {
    if (this.activeAbort || this.state === "EXECUTING") return Promise.resolve(this.lastCachedLook?.look ?? null);
    if (this.lastCachedLook && Date.now() - this.lastCachedLook.at < minStaleMs) {
      return Promise.resolve(this.lastCachedLook.look);
    }
    if (this.prewarmInFlight) return this.prewarmInFlight;
    let p: Promise<ScreenControlLook | null> | null = null;
    p = (async () => {
      try {
        await this.cfg.copilot.ensureStarted(this.cfg.getMode(), false);
        if (this.activeAbort) return this.lastCachedLook?.look ?? null;
        const t0 = Date.now();
        const look = await this.cfg.copilot.look({ scope: "auto" });
        this.lastCachedLook = { look, at: Date.now() };
        this.emit("step", "session", { event_type: "speculative_prewarm_look", ms: Date.now() - t0, owner: look.owner, windows: look.windows?.length ?? 0 }, Date.now() - t0);
        return look;
      } catch {
        return null;
      } finally {
        if (this.prewarmInFlight === p) this.prewarmInFlight = null;
      }
    })();
    this.prewarmInFlight = p;
    return p;
  }

  /** Automatically clears stale visual highlights when the user moves on to an unrelated command. */
  private maybeAutoClearHighlights(goalText: string, drawOnly = false): void {
    if (!this.hasActiveHighlights || drawOnly) return;
    if (/\b(?:highlight|ring|circle|arrow|keep\s+(?:the\s+)?(?:highlight|ring|mark)|clear\s+(?:all\s+)?(?:highlight|overlay|ring|mark))\b/i.test(goalText)) {
      return;
    }
    try {
      this.cfg.copilot.clearOverlays?.();
      this.hasActiveHighlights = false;
      this.emit("step", "session", { event_type: "auto_cleared_stale_highlights", goal: goalText.slice(0, 64) });
    } catch {
      // ignore if helper isn't active
    }
  }

  getPendingConfirm(): PendingConfirmAction | null {
    return this.pendingConfirm;
  }

  private setPendingConfirm(next: PendingConfirmAction | null): void {
    this.pendingConfirm = next;
    this.cfg.onConfirmChange?.(next);
  }

  getState(): LiveSessionState {
    return this.state;
  }

  getHoldReason(): LiveHoldReason | null {
    return this.holdReason;
  }

  getGeneration(): number {
    return this.generation;
  }

  isExecuting(): boolean {
    return this.activeAbort != null;
  }

  getCachedLook(maxAgeMs = 3_500): ScreenControlLook | null {
    if (!this.lastCachedLook) return null;
    const ageMs = Date.now() - this.lastCachedLook.at;
    if (ageMs > maxAgeMs) return null;
    const lk = this.lastCachedLook.look;
    // Never reuse a >900ms-old sparse/hydrating browser splash screen (e.g. right after `navigate` to X/Notion).
    if (ageMs > 900 && /safari|chrome|brave|edge|arc|firefox/i.test(lk.owner || "") && lk.elements.length < 18 && lk.texts.length < 22) {
      return null;
    }
    return lk;
  }

  setCachedLook(look: ScreenControlLook | null): void {
    this.lastCachedLook = look ? { look, at: Date.now() } : null;
  }

  getRecentMemory(): ReadonlyArray<LiveSessionMemoryEntry> {
    return this.recentMemory;
  }

  private recordUnhandledSpeech(text: string): void {
    const clean = text.trim();
    if (!clean || FILLER_ONLY_RE.test(clean)) return;
    const now = Date.now();
    const cutoff = now - 30_000;
    while (this.recentUnhandledSpeech.length > 0 && this.recentUnhandledSpeech[0]!.at < cutoff) {
      this.recentUnhandledSpeech.shift();
    }
    const last = this.recentUnhandledSpeech[this.recentUnhandledSpeech.length - 1];
    if (last && last.text.toLowerCase() === clean.toLowerCase() && now - last.at < 4_000) return;
    this.recentUnhandledSpeech.push({ text: clean.slice(0, 260), at: now });
    if (this.recentUnhandledSpeech.length > 8) this.recentUnhandledSpeech.shift();
  }

  formatRecentContext(): string | undefined {
    const sections: string[] = [];
    if (this.recentMemory.length > 0) {
      const lines = this.recentMemory.slice(-5).map((r) => {
        const winTag = r.windowId != null ? ` [wid=${r.windowId}${r.region ? ` @ ${r.region}` : ""}]` : "";
        return `- "${r.goal}" -> ${r.ok ? "ok" : "failed"} (${r.app || "?"}${winTag}${r.title ? ` — ${r.title.slice(0, 40)}` : ""}): ${r.summary.slice(0, 100)}`;
      });
      sections.push(
        `RECENT SESSION HISTORY (use for pronouns like "it"/"there", active app is "${this.lastWorkingApp || "unknown"}"):\n${lines.join("\n")}`,
      );
    }
    const now = Date.now();
    const freshUnhandled = this.recentUnhandledSpeech.filter((s) => now - s.at <= 30_000);
    if (freshUnhandled.length > 0) {
      const lines = freshUnhandled.map((s) => `- (${Math.max(1, Math.round((now - s.at) / 1000))}s ago): "${s.text}"`);
      sections.push(
        `RECENT UNHANDLED SPOKEN WORDS (last 30s — ONLY use if the current command explicitly references them like "type that", "put what I just said", or continues a dictated message; otherwise ignore as background speech):\n${lines.join("\n")}`,
      );
    }
    return sections.length > 0 ? sections.join("\n\n") : undefined;
  }

  private emit(kind: FastCuaTraceEvent["kind"], runId: string, data: Record<string, unknown>, ms = 0): void {
    this.cfg.onTrace?.({
      ts: new Date().toISOString(),
      runId,
      kind,
      ms,
      data,
    });
  }

  private notifyPill(pillState: "idle" | "acting" | "error", detail: string): void {
    this.cfg.onStateChange?.({ pillState, sessionState: this.state, detail });
  }

  private notifyRunCompleted(receipt: { utterance: string; summary: string; ok: boolean; handedOff?: boolean }): void {
    if (!this.cfg.onRunCompleted) return;
    try {
      this.cfg.onRunCompleted(receipt);
    } catch {
      // Receipt callbacks must never disrupt the live control session.
    }
  }

  /** Clears a HELD state cleanly so the user can resume speaking commands. */
  resume(): boolean {
    if (this.state !== "HELD") return false;
    this.state = "IDLE";
    this.holdReason = null;
    this.emit("step", "session", { event_type: "hold_cleared_by_resume" });
    this.notifyPill("idle", "Listening…");
    return true;
  }

  /** Resets voice-turn counters on a fresh voice connection while NEVER silently clearing a human hold! */
  resetTransportCounters(): void {
    this.lastVoiceTurnSeq = -1;
    this.executedKeysInTurn.clear();
    this.failedTurnSeqs.clear();
    this.turnUtteranceKinds.clear();
    this.turnUtteranceTexts.clear();
    // If held by human takeover or objection, keep `HELD` and set `heldAtTurnSeq = 0` so only a fresh turn > 0 clears it.
    if (this.state === "HELD") {
      this.heldAtTurnSeq = 0;
    }
  }

  /** Stops all in-flight desktop work immediately, revokes generation, and transitions to HELD (or IDLE). */
  stop(reason: string, holdReason: LiveHoldReason | null = "user_stop", turnSeq?: number): boolean {
    const wasRunning = this.activeAbort != null;
    this.generation += 1;
    this.activeSteerQueue.length = 0;
    this.activeFollowUpQueue.length = 0;
    this.activeToolCallIds.clear();
    if (this.pendingConfirm) {
      this.setPendingConfirm(null);
    }
    if (this.activeAbort) {
      try {
        this.activeAbort.abort(reason);
      } catch {
        // ignore abort listener errors
      }
      this.activeAbort = null;
    }
    this.cfg.copilot.invalidateActive();
    // `invalidateActive()` clears `screenControlService`'s internal `session.look`; drop our cached mirror too
    // so the next preempted turn never dispatches a ref/point click against a wiped session (`screen_control_look_first`).
    this.lastCachedLook = null;
    this.prewarmInFlight = null;
    if (holdReason) {
      this.state = "HELD";
      this.holdReason = holdReason;
      this.heldAtTurnSeq = typeof turnSeq === "number" ? turnSeq : Math.max(this.lastVoiceTurnSeq, 0);
      this.emit("step", "session", { event_type: "session_held", reason, holdReason, generation: this.generation, heldAtTurnSeq: this.heldAtTurnSeq });
    } else {
      this.state = "IDLE";
      this.holdReason = null;
    }
    this.emit("aborted", "session", { reason, wasRunning, generation: this.generation });
    this.notifyPill("idle", holdReason ? `Held (${reason})` : `Stopped (${reason})`);
    return wasRunning;
  }

  /** Called when physical human input triggers the native brake latch. */
  onHumanTakeover(cause: string, latencyUs?: number): void {
    this.emit("aborted", "brake", { cause, ...(latencyUs != null ? { latencyUs } : {}) });
    this.stop(`human_takeover:${cause}`, "human_takeover");
  }

  /** Called when the voice transport disconnects while tasks may be in flight. */
  onTransportClosed(reason: string): void {
    if (this.activeAbort) {
      this.stop(`transport_closed:${reason}`, "transport_closed");
    }
  }

  /**
   * Authoritative user utterance handler. Classifies every spoken turn in code BEFORE tool admission:
   * - `stop` / `objection_shock` -> immediate halt + HELD (blocks any follow-up tool calls!)
   * - `status_check` / `acknowledgment` -> never injects steer, never authorizes mutations
   * - `steer_correction` -> injects clean mid-run steer if no tool call arrived on this turn
   * - `new_instruction` -> clears HELD and grants fresh mutation authority for `turnSeq`
   */
  onUserUtterance(
    rawText: string | null | undefined,
    turnSeq: number,
    opts?: { toolAlreadyCalled?: boolean },
  ): { kind: UserUtteranceKind; halted: boolean; injectedSteer: boolean } {
    const text = String(rawText ?? "").trim();
    if (turnSeq > 0 && this.turnUtteranceTexts.get(turnSeq) === text && this.turnUtteranceKinds.has(turnSeq)) {
      const prevKind = this.turnUtteranceKinds.get(turnSeq)!;
      return { kind: prevKind, halted: prevKind === "stop" || prevKind === "objection_shock", injectedSteer: false };
    }
    const kind = classifyUserUtterance(text, this.activeAbort != null);
    if (turnSeq > 0) {
      this.turnUtteranceKinds.set(turnSeq, kind);
      this.turnUtteranceTexts.set(turnSeq, text);
    }
    this.emit("step", "session", {
      event_type: "utterance_classified",
      turnSeq,
      kind,
      hasActiveRun: this.activeAbort != null,
      state: this.state,
    });

    if (kind === "objection_shock") {
      this.stop("user_objection_shock", "user_objection", turnSeq);
      return { kind, halted: true, injectedSteer: false };
    }
    if (kind === "stop") {
      this.stop("user_verbal_stop", "user_stop", turnSeq);
      return { kind, halted: true, injectedSteer: false };
    }
    if (kind === "status_check" || kind === "acknowledgment") {
      return { kind, halted: false, injectedSteer: false };
    }
    if (kind === "steer_correction") {
      // Allow real short 1-2 word corrections (e.g. "Don't save", "Send it", "Click allow") to steer the active run
      // instead of falling through and aborting it! Pure fillers were already classified as "acknowledgment" above.
      if (!opts?.toolAlreadyCalled && this.activeAbort && text.length >= 2) {
        this.activeSteerQueue.push(text);
        this.emit("step", "session", { event_type: "mid_run_steer", turnSeq, text });
        return { kind, halted: false, injectedSteer: true };
      }
      return { kind, halted: false, injectedSteer: false };
    }
    // Clean `new_instruction`: lifts prior HELD state so this turn may authorize desktop work.
    if (this.state === "HELD") {
      this.state = "IDLE";
      this.holdReason = null;
      this.emit("step", "session", { event_type: "hold_cleared_by_new_instruction", turnSeq });
    }
    return { kind, halted: false, injectedSteer: false };
  }

  /**
   * Handles Gemini Live `toolCallCancellation`. Only cancels the active run if at least one cancelled
   * tool-call ID corresponds to a currently in-flight call (never lets stale IDs abort unrelated new work!).
   */
  onToolCallCancellation(ids: ReadonlyArray<string>): boolean {
    const matched = ids.filter((id) => this.activeToolCallIds.get(id) === this.generation);
    if (matched.length === 0) {
      this.emit("step", "session", { event_type: "ignored_stale_tool_cancel", ids, currentGen: this.generation });
      return false;
    }
    this.stop("ws_tool_cancelled", null);
    return true;
  }

  /** Direct non-voice manual execution (e.g. Lab text box / test buttons / scripted benchmark). */
  runDirectGoal(
    goal: string,
    opts?: {
      mode?: "drive" | "assist" | "teach";
      strategy?: HybridCuaExecutionMode;
      drawOnly?: boolean;
      initialLook?: ScreenControlLook | null;
      clearHold?: boolean;
    },
  ): Promise<HybridCuaRunResult> {
    if (opts?.clearHold !== false && this.state === "HELD") {
      this.state = "IDLE";
      this.holdReason = null;
    }
    if (this.pendingConfirm) {
      this.setPendingConfirm(null);
    }
    this.generation += 1;
    const myGen = this.generation;
    if (this.activeAbort) {
      this.activeAbort.abort("superseded");
      this.activeAbort = null;
      this.cfg.copilot.invalidateActive();
      this.lastCachedLook = null;
      this.prewarmInFlight = null;
    }
    return this.executeGoalInternal(goal, {
      mode: opts?.mode ?? this.cfg.getMode(),
      strategy: opts?.strategy ?? this.cfg.getStrategy(),
      drawOnly: opts?.drawOnly === true,
      initialLook: opts?.initialLook ?? null,
      fromVoice: false,
      expectedGen: myGen,
      turnSeq: 0,
      clearHumanHold: opts?.clearHold !== false,
    });
  }

  /** Executes a paused `ask_confirm` action immediately (<250ms, 0 LLM calls). */
  async confirmPending(): Promise<HybridCuaRunResult> {
    const pending = this.pendingConfirm;
    if (!pending) {
      return { ok: false, verified: false, summary: "No pending confirmation.", turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
    }
    this.setPendingConfirm(null);
    if (this.state === "HELD") {
      this.state = "IDLE";
      this.holdReason = null;
    }
    this.generation += 1;
    const myGen = this.generation;
    const t0 = Date.now();
    this.notifyPill("acting", `Confirming: ${pending.prompt}`);
    try {
      await this.cfg.copilot.ensureStarted(this.cfg.getMode(), true);
      if (this.generation !== myGen) {
        return { ok: false, verified: false, aborted: true, summary: "Aborted.", turns: 0, totalMs: Date.now() - t0, finalLook: null, executedLayer: "tier0" };
      }
      const batchRes = await this.cfg.copilot.batch({
        steps: pending.pendingSteps,
        stopOnError: true,
        finalLook: true,
        scope: "auto",
        ...(pending.windowId != null ? { windowId: pending.windowId } : {}),
      });
      if (batchRes.look) this.lastCachedLook = { look: batchRes.look, at: Date.now() };
      const ms = Date.now() - t0;
      const summary = batchRes.ok
        ? `Confirmed & sent (${(ms / 1000).toFixed(2)}s).`
        : `Confirm action failed: ${batchRes.results.find((r) => !r.ok)?.error || "batch_error"}`;
      this.recordMemory(`confirm: ${pending.prompt}`, batchRes.look, batchRes.ok, summary);
      this.emit("done", `confirm_${Date.now().toString(36)}`, { tier: "CONFIRM", ok: batchRes.ok, verified: batchRes.ok, summary }, ms);
      this.notifyPill(batchRes.ok ? "idle" : "error", summary);
      this.notifyRunCompleted({ utterance: `confirm: ${pending.prompt}`, summary, ok: batchRes.ok });
      return {
        ok: batchRes.ok,
        verified: batchRes.ok,
        summary,
        turns: 0,
        totalMs: ms,
        finalLook: batchRes.look ?? null,
        executedLayer: "tier0",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.notifyPill("error", msg);
      return { ok: false, verified: false, summary: msg, turns: 0, totalMs: Date.now() - t0, finalLook: null, executedLayer: "tier0" };
    }
  }

  /** Cancels any pending `ask_confirm` without touching the desktop. */
  cancelPending(): boolean {
    if (!this.pendingConfirm) return false;
    const prompt = this.pendingConfirm.prompt;
    this.setPendingConfirm(null);
    this.emit("step", "session", { event_type: "confirm_cancelled", prompt });
    this.notifyPill("idle", "Cancelled (draft left unsent).");
    return true;
  }

  private releaseActiveRun(abort: AbortController): void {
    if (this.activeAbort !== abort) return;
    this.activeAbort = null;
    this.activeGoalText = "";
    this.activePhaseDetail = "";
    if (this.state === "EXECUTING") this.state = "IDLE";
  }

  private async awaitWarmLook(maxAgeMs: number, waitMs: number, allowStaleFallback = false): Promise<ScreenControlLook | null> {
    const cached = this.getCachedLook(maxAgeMs);
    if (cached) return cached;
    if (this.prewarmInFlight) {
      const awaited = await Promise.race([
        this.prewarmInFlight,
        new Promise<null>((r) => setTimeout(() => r(null), waitMs)),
      ]);
      if (awaited) return awaited;
    }
    return allowStaleFallback ? (this.lastCachedLook?.look ?? null) : null;
  }

  private async tryHandlePendingConfirm(text: string, t0: number): Promise<LiveSpokenCommandResult | null> {
    if (!this.pendingConfirm) return null;
    if (CONFIRM_YES_RE.test(text)) return await this.confirmPending();
    if (CONFIRM_NO_RE.test(text)) {
      this.cancelPending();
      return makeTier0Result(text, t0, { ok: true, verified: true, summary: "Cancelled — draft left unsent." });
    }
    this.setPendingConfirm(null);
    return null;
  }

  private async drainQueuedSteerOrFollowUp(
    res: LiveSpokenCommandResult,
    followupDepth: number,
    opts?: SpokenCommandOpts,
  ): Promise<LiveSpokenCommandResult> {
    if (res.aborted || res.awaitingConfirm || res.needsClarification || followupDepth >= 4 || this.state === "HELD") {
      return res;
    }
    const nextFollowUp = this.activeFollowUpQueue.shift();
    if (nextFollowUp) {
      this.emit("step", "session", { event_type: "queued_followup_dispatched", queue: "followUp", text: nextFollowUp, depth: followupDepth + 1 });
      const nextRes = await this.handleSpokenCommand(nextFollowUp, {
        mode: opts?.mode,
        strategy: opts?.strategy,
        _followupDepth: followupDepth + 1,
        _fromQueuedFollowup: true,
      });
      const combinedSummary =
        res.summary && nextRes.summary && res.summary !== nextRes.summary
          ? `${res.summary} | Next: ${nextRes.summary}`
          : nextRes.summary || res.summary;
      return { ...nextRes, summary: combinedSummary };
    }
    if (this.activeSteerQueue.length > 0) {
      const queued = this.activeSteerQueue.splice(0, this.activeSteerQueue.length).join(" ").trim();
      if (queued) {
        this.emit("step", "session", { event_type: "queued_followup_dispatched", queue: "steer", text: queued, depth: followupDepth + 1 });
        return await this.handleSpokenCommand(queued, {
          mode: opts?.mode,
          strategy: opts?.strategy,
          _followupDepth: followupDepth + 1,
          _fromQueuedFollowup: true,
        });
      }
    }
    return res;
  }

  private async routeMidRunInterruption(
    text: string,
    turnSeq: number,
    t0: number,
    opts?: SpokenCommandOpts,
  ): Promise<LiveSpokenCommandResult | null> {
    const apiKey = this.cfg.getGeminiApiKey().trim();
    const s1Enabled = this.cfg.isSystem1Enabled ? this.cfg.isSystem1Enabled() : Boolean(apiKey);
    if (s1Enabled && apiKey && !opts?.skipSystem1) {
      const recentTurnsMid: DecisionRecentTurn[] = this.recentMemory.slice(-3).map((m) => ({
        user: m.goal,
        assistant: m.summary,
        ok: m.ok,
        askedUser: ASSISTANT_ASKED_USER_RE.test(m.summary || ""),
      }));
      const classifyMid = this.cfg.classifyInterruptionImpl ?? classifyMidRunInterruption;
      const mid = await classifyMid({
        apiKey,
        activeGoal: this.activeGoalText || this.activeGoalNorm || "active task",
        activePhase: this.activePhaseDetail || undefined,
        utterance: text,
        recentTurns: recentTurnsMid,
      });
      if (mid) {
        this.emit("step", "system1", {
          event_type: "decision_mid_run",
          text: text.slice(0, 100),
          action: mid.action,
          conf: Number(mid.confidence.toFixed(3)),
          complete: Number(mid.thoughtComplete.toFixed(3)),
          activeGoal: (this.activeGoalText || "").slice(0, 80),
          activePhase: (this.activePhaseDetail || "").slice(0, 60),
          tokens: mid.inputTokens,
        }, mid.ms);

        if (!opts?.forceComplete && mid.thoughtComplete < 0.30 && mid.action !== "halt_stop") {
          this.recordUnhandledSpeech(text);
          return makeTier0Result(text, t0, { ok: false, verified: false, incompleteFragment: true, summary: "" });
        }
        if (mid.action === "ignore_chatter" && mid.confidence >= 0.58) {
          this.recordUnhandledSpeech(text);
          return makeTier0Result(text, t0, { ok: true, verified: true, ignoredSideChatter: true, summary: "" });
        }
        if (mid.action === "halt_stop" && mid.confidence >= 0.78) {
          this.stop("system1_mid_run_stop", "user_stop", turnSeq);
          return makeTier0Result(text, t0, { ok: true, verified: true, aborted: true, summary: "Stopped." });
        }
        if (mid.action === "preempt_replace" && (mid.confidence >= 0.72 || (mid.confidence >= 0.58 && mid.thoughtComplete >= 0.85))) {
          const prevGoal = this.activeGoalText || "";
          this.stop("preempted_by_new_command", null, turnSeq);
          // Strictly await writerChain release so the old run is 100% dead before the new turn touches the screen!
          await this.writerChain.catch(() => undefined);
          this.emit("step", "session", {
            event_type: "mid_run_preempted",
            turnSeq,
            prevGoal: prevGoal.slice(0, 80),
            newText: text.slice(0, 100),
          });
          return null;
        }
        if (
          mid.action === "queue_followup" &&
          (mid.confidence >= 0.65 || (mid.confidence >= 0.42 && mid.thoughtComplete >= 0.80)) &&
          this.activeAbort != null
        ) {
          this.activeFollowUpQueue.push(text);
          this.emit("step", "session", { event_type: "mid_run_followup_queued", turnSeq, text: text.slice(0, 100) });
          return makeTier0Result(text, t0, { ok: true, verified: true, summary: `Queued next: "${text}"` });
        }
      }
    }

    if (this.activeAbort != null) {
      const steered = this.onUserUtterance(text, turnSeq, { toolAlreadyCalled: false });
      if (steered.injectedSteer) {
        return makeTier0Result(text, t0, { ok: true, verified: true, summary: `Steered active run: "${text}"` });
      }
    }

    // Run-22 race fix: if the active run finished `ask_confirm` while `classifyMid` was in flight, confirm immediately!
    return await this.tryHandlePendingConfirm(text, t0);
  }

  private async executePass1FastTool(
    spec: Pass1FastToolSpec,
    text: string,
    turnSeq: number,
    t0: number,
    followupDepth: number,
    opts: SpokenCommandOpts | undefined,
    system1Triage: DecisionSpokenTriage | null,
  ): Promise<LiveSpokenCommandResult | null> {
    const { toolName, toolArgs, fallbackToHarnessOnMiss } = spec;
    this.lastAssistantAskedUser = false;
    if (toolName !== "clear_overlays") {
      this.maybeAutoClearHighlights(text, toolName === "quick_act" && toolArgs.op === "ring");
    }
    const outcome = await this.handleVoiceToolCall({
      name: toolName,
      arguments: toolArgs,
      userTurnSeq: turnSeq,
      transport: "ws",
      latestUserText: text,
    });
    if (toolName === "quick_act" && toolArgs.op === "ring" && !outcome.isError) {
      this.hasActiveHighlights = true;
    }
    const r = outcome.result;
    if (r.status !== "started_in_background") {
      const ok = !outcome.isError && r.ok !== false;
      if (!ok && fallbackToHarnessOnMiss) return null;
      const summary = toolName === "clear_overlays" ? "Cleared screen highlights." : String(r.summary || r.error || "Done.");
      const ms = typeof r.elapsedMs === "number" ? r.elapsedMs : Date.now() - t0;
      this.cfg.onReplyCard?.({
        ok,
        body: summary,
        tier: system1Triage ? `System 1 · ${String(r.tier || "T0")}` : String(r.tier || "Reflex"),
        ms,
        goal: text,
      });
      this.notifyRunCompleted({ utterance: text, summary, ok });
      return await this.drainQueuedSteerOrFollowUp(
        makeTier0Result(text, t0, {
          ok,
          verified: Boolean(r.verified ?? ok),
          summary,
          totalMs: ms,
          finalLook: this.lastCachedLook?.look ?? null,
          ...(system1Triage ? { system1Triage } : {}),
        }),
        followupDepth,
        opts,
      );
    }
    if (fallbackToHarnessOnMiss) return null;
    await this.writerChain.catch(() => undefined);
    const last = this.recentMemory[this.recentMemory.length - 1];
    const escalatedRes: LiveSpokenCommandResult = {
      ok: last?.ok ?? true,
      verified: last?.ok ?? true,
      summary: last?.summary ?? "Done.",
      turns: 1,
      totalMs: Date.now() - t0,
      finalLook: this.lastCachedLook?.look ?? null,
      executedLayer: "tier1-motor",
      normalizedText: text,
      ...(system1Triage ? { system1Triage } : {}),
    };
    return await this.drainQueuedSteerOrFollowUp(escalatedRes, followupDepth, opts);
  }

  /** Pass-1 single-element AX/OCR/Vision SoM click or highlight picker (5f). */
  private async resolvePass1ElementPick(
    triage: DecisionSpokenTriage,
    text: string,
    decisionApiKey: string,
  ): Promise<Pass1FastToolSpec | null> {
    const wordCount = text.split(/\s+/).filter(Boolean).length;
    const visionMode = this.cfg.getSystem1VisionMode?.() ?? "adaptive";
    const hasInlineElementPick = Boolean(triage.targetElement && triage.targetElement.confidence >= 0.82);
    const isShortVisualClickCandidate =
      visionMode !== "off" &&
      triage.actionClass === "needs_full_agent" &&
      wordCount <= 8 &&
      /^(?:please\s+|can\s+you\s+|go\s+ahead\s+and\s+)?(?:click|tap|hit|press|highlight|ring|circle)\b/i.test(text) &&
      !/\b(?:and\s+(?:then|type|go|open|close|copy|paste|drag|scroll)|type|write|search|drag|slide|send)\b/i.test(text);
    const eligible =
      (triage.actionClass === "single_ui_click_or_highlight" &&
        (triage.actionClassConfidence >= 0.80 || (hasInlineElementPick && triage.actionClassConfidence >= 0.70))) ||
      isShortVisualClickCandidate;
    if (!eligible) return null;

    const isHighlight = /\b(?:highlight|ring|circle|point\s+at|put\s+a\s+(?:ring|box|highlight))\b/i.test(text);
    let picked = hasInlineElementPick && !isShortVisualClickCandidate ? triage.targetElement! : null;
    let pickedWithVision = false;

    if (!picked) {
      const activeLook = (await this.prewarmLook(4_500)) ?? this.getCachedLook(6_000);
      if (activeLook && (activeLook.elements.length > 0 || activeLook.texts.length > 0)) {
        const chooseFn = this.cfg.chooseElementImpl ?? chooseBestUiElement;
        const intent = isHighlight ? "ring" : "click";
        const tryVisionPick = async (reason: string) => {
          if (!activeLook.screenshotPath || !this.cfg.encodeImage) return null;
          const somMarks = buildSystem1VisualMarks(activeLook, { maxTotal: 200 });
          const img = await this.cfg
            .encodeImage(
              activeLook.screenshotPath,
              somMarks.length > 0 ? 1024 : 768,
              somMarks.length > 0 ? { marks: somMarks } : undefined,
            )
            .catch(() => null);
          if (!img) return null;
          this.emit("step", "system1", { event_type: "s1_gear_shift", from: "s1_text", to: "s1_vision", reason });
          return await chooseFn({
            apiKey: decisionApiKey,
            targetDescription: text,
            look: activeLook,
            intent,
            imageBase64: img.base64,
            imageMimeType: img.mimeType,
          });
        };
        if (isShortVisualClickCandidate) {
          picked = await tryVisionPick("visual_single_click");
          pickedWithVision = Boolean(picked);
        } else {
          picked = await chooseFn({ apiKey: decisionApiKey, targetDescription: text, look: activeLook, intent });
          if (visionMode !== "off" && (!picked || (picked.confidence >= 0.40 && picked.confidence < 0.80))) {
            const visPicked = await tryVisionPick("single_click_rescue");
            if (visPicked && (!picked || visPicked.confidence > picked.confidence)) {
              picked = visPicked;
              pickedWithVision = true;
            }
          }
        }
      }
    }
    if (!picked) return null;

    this.emit("step", "system1", {
      event_type: "decision_element_pick",
      kind: picked.kind,
      label: picked.label,
      conf: Number(picked.confidence.toFixed(3)),
      intent: isHighlight ? "ring" : "click",
      singlePass: hasInlineElementPick,
      usedVision: pickedWithVision ? true : undefined,
    }, hasInlineElementPick ? 0 : picked.ms);

    const minPickConf = isHighlight && pickedWithVision ? 0.45 : pickedWithVision ? 0.74 : 0.80;
    if (picked.confidence < minPickConf) return null;
    if (isHighlight) {
      return {
        toolName: "quick_act",
        toolArgs: {
          op: "ring",
          ...(picked.x != null && picked.y != null
            ? { x: picked.x, y: picked.y, width: picked.width, height: picked.height }
            : picked.ref != null
              ? { ref: picked.ref }
              : {}),
          label: picked.label,
        },
      };
    }
    const sameAsRecentS1 =
      this.lastSystem1Click &&
      Date.now() - this.lastSystem1Click.at < 20_000 &&
      this.lastSystem1Click.label.toLowerCase() === picked.label.toLowerCase();
    if (sameAsRecentS1) return null;
    this.lastSystem1Click = { label: picked.label, at: Date.now() };
    return {
      toolName: "quick_act",
      toolArgs: {
        op: "click",
        ...(picked.ref != null ? { ref: picked.ref } : { x: picked.x, y: picked.y }),
        target: picked.label,
      },
    };
  }

  /**
   * System-1 Gemini Decision 2 triage + adaptive audio rescue + Pass-1 routing (5a..5g).
   * Returns a completed/handled result, or `null` to fall through verbatim to System 2.
   */
  private async tryRouteSystem1Triage(
    text: string,
    turnSeq: number,
    t0: number,
    warmBefore: ScreenControlLook | null,
    awaitingAnswerNow: boolean,
    followupDepth: number,
    opts?: SpokenCommandOpts,
  ): Promise<LiveSpokenCommandResult | null> {
    const decisionApiKey = this.cfg.getGeminiApiKey().trim();
    const system1Enabled = this.cfg.isSystem1Enabled ? this.cfg.isSystem1Enabled() : Boolean(decisionApiKey);
    if (!system1Enabled || !decisionApiKey || opts?.skipSystem1) return null;

    const recentTurns: DecisionRecentTurn[] = this.recentMemory.slice(-4).map((m) => ({
      user: m.goal,
      assistant: m.summary,
      ok: m.ok,
      askedUser: ASSISTANT_ASKED_USER_RE.test(m.summary || ""),
    }));
    const installedApps = this.cfg.getInstalledApps ? this.cfg.getInstalledApps() : discoverInstalledMacApps(64);
    const triageFn = this.cfg.triageSpokenImpl ?? triageSpokenUtterance;
    const baseTriageInput = {
      apiKey: decisionApiKey,
      transcript: text,
      frontmostApp: warmBefore?.owner || this.lastWorkingApp || "",
      hasActiveRun: this.activeAbort != null,
      hasActiveHighlights: this.hasActiveHighlights,
      awaitingUserReply: awaitingAnswerNow,
      pendingConfirmPrompt: this.pendingConfirm?.prompt ?? null,
      recentTurns,
      windows: warmBefore?.windows,
      installedApps,
      browserTabs: warmBefore?.browserTabs,
      look: warmBefore,
    };
    let triage = await triageFn(baseTriageInput);
    if (!triage) return null;

    // Adaptive Native Audio Rescue (~460ms — fires ONLY on ambiguous/garbled turns without a concrete live match)
    const preWordCount = text.split(/\s+/).filter(Boolean).length;
    const needsAudioRescue =
      Boolean(opts?.audioWav && opts.audioWav.length > 44 && !triage.usedAudio) &&
      !hasStrongConcreteMatch(triage) &&
      ((triage.addressedToAssistant >= 0.10 && triage.addressedToAssistant < 0.68) ||
        (preWordCount <= 5 && triage.actionClassConfidence < 0.65 && triage.actionClass !== "ignore_side_chatter") ||
        (!opts?.forceComplete && !awaitingAnswerNow && triage.thoughtComplete >= 0.15 && triage.thoughtComplete < 0.55));
    if (needsAudioRescue && opts?.audioWav) {
      const audioTriage = await triageFn({ ...baseTriageInput, audioWav: opts.audioWav });
      if (audioTriage) {
        this.emit("step", "system1", {
          event_type: "s1_audio_rescue",
          text: text.slice(0, 100),
          beforeAddressed: Number(triage.addressedToAssistant.toFixed(3)),
          afterAddressed: Number(audioTriage.addressedToAssistant.toFixed(3)),
          beforeClass: `${triage.actionClass}:${triage.actionClassConfidence.toFixed(2)}`,
          afterClass: `${audioTriage.actionClass}:${audioTriage.actionClassConfidence.toFixed(2)}`,
          afterTargetApp: audioTriage.targetApp,
          afterTargetTabIndex: audioTriage.targetTabIndex,
          tokens: audioTriage.inputTokens,
        }, audioTriage.ms);
        triage = audioTriage;
      }
    }

    this.emit("step", "system1", {
      event_type: "decision_triage",
      text: text.slice(0, 100),
      addressed: Number(triage.addressedToAssistant.toFixed(3)),
      complete: Number(triage.thoughtComplete.toFixed(3)),
      actionClass: triage.actionClass,
      conf: Number(triage.actionClassConfidence.toFixed(3)),
      usedAudio: triage.usedAudio ? true : undefined,
      targetWindowId: triage.targetWindowId,
      targetApp: triage.targetApp ? `${triage.targetApp}:${(triage.targetAppConfidence ?? 0).toFixed(2)}` : undefined,
      targetTabIndex: triage.targetTabIndex,
      targetElement: triage.targetElement ? `${triage.targetElement.label}:${triage.targetElement.confidence.toFixed(2)}` : undefined,
      layoutOp: triage.layoutOp,
      awaitingAnswer: awaitingAnswerNow,
      tokens: triage.inputTokens,
    }, triage.ms);

    // 5a. Mid-sentence pause
    if (
      !opts?.forceComplete &&
      !awaitingAnswerNow &&
      ((triage.actionClass === "incomplete_fragment" && triage.actionClassConfidence >= 0.72) ||
        (triage.thoughtComplete < 0.30 &&
          (triage.actionClass !== "ignore_side_chatter" || triage.actionClassConfidence < 0.75)))
    ) {
      this.recordUnhandledSpeech(text);
      return makeTier0Result(text, t0, { ok: false, verified: false, incompleteFragment: true, summary: "", system1Triage: triage });
    }

    // 5b. True side-chatter or garbled short STT
    if (
      !awaitingAnswerNow &&
      !hasStrongConcreteMatch(triage) &&
      (triage.addressedToAssistant < 0.32 ||
        (triage.actionClass === "ignore_side_chatter" && (triage.actionClassConfidence >= 0.75 || triage.addressedToAssistant < 0.48)))
    ) {
      this.recordUnhandledSpeech(text);
      return makeTier0Result(text, t0, { ok: true, verified: true, ignoredSideChatter: true, summary: "", system1Triage: triage });
    }
    if (isUnintelligibleShortUtterance(text, triage, awaitingAnswerNow)) {
      const ms = Date.now() - t0;
      const summary = `Didn't catch that ("${text}") — say it again.`;
      this.emit("step", "system1", { event_type: "garbled_stt_skipped", text, conf: Number(triage.actionClassConfidence.toFixed(3)) });
      this.notifyPill("idle", summary);
      this.cfg.onReplyCard?.({ ok: false, body: summary, tier: "System 1 · STT", ms, goal: text, needsInput: true });
      return makeTier0Result(text, t0, {
        ok: false,
        verified: false,
        ignoredSideChatter: true,
        needsClarification: true,
        summary,
        totalMs: ms,
        system1Triage: triage,
      });
    }

    // 5c/5d/5e. Single-step app/window/tab/layout/shortcut fast tools (data-driven!)
    const fastSpec = resolvePass1FastToolCall(triage, text, warmBefore);
    if (fastSpec) {
      const fastRes = await this.executePass1FastTool(fastSpec, text, turnSeq, t0, followupDepth, opts, triage);
      if (fastRes) return fastRes;
    }

    // 5f. Single-element AX/OCR/Vision SoM click or highlight
    const elemSpec = await this.resolvePass1ElementPick(triage, text, decisionApiKey);
    if (elemSpec) {
      const elemRes = await this.executePass1FastTool(elemSpec, text, turnSeq, t0, followupDepth, opts, triage);
      if (elemRes) return elemRes;
    }

    // 5g. Pi-Inspired 8-Family System-1 Tool Harness -> seamless handoff to System 2 with fresh look & step ledger
    if (!shouldEnterSystem1Harness(triage, text)) return null;
    const chainRes = await this.runBoundedSystem1Chain({
      goal: text,
      apiKey: decisionApiKey,
      recentTurns,
      initialLook: warmBefore,
      triage,
      t0,
      mode: opts?.mode ?? this.cfg.getMode(),
      strategy: opts?.strategy ?? this.cfg.getStrategy(),
    });
    if (chainRes.completed) return await this.drainQueuedSteerOrFollowUp(chainRes.result, followupDepth, opts);
    if (chainRes.aborted) return chainRes.result;
    if (chainRes.handoffReason === "mid_chain_user_steer" && this.activeSteerQueue.length > 0 && followupDepth < 3) {
      return await this.drainQueuedSteerOrFollowUp(
        makeTier0Result(text, t0, { ok: true, verified: true, summary: "" }),
        followupDepth,
        opts,
      );
    }
    const handoffGoal =
      chainRes.stepsTaken.length > 0
        ? `${text} (System 1 already completed: ${chainRes.stepsTaken.join("; ")}. Continue from the current screen to finish — do NOT redo completed steps!)`
        : text;
    this.maybeAutoClearHighlights(text);
    this.lastAssistantAskedUser = false;
    const res = await this.runDirectGoal(handoffGoal, {
      mode: opts?.mode ?? this.cfg.getMode(),
      strategy: opts?.strategy ?? this.cfg.getStrategy(),
      initialLook: chainRes.finalLook,
      clearHold: true,
    });
    return await this.drainQueuedSteerOrFollowUp({ ...res, normalizedText: text, system1Triage: triage }, followupDepth, opts);
  }

  /**
   * True Skydive Silent Voice-IN state machine:
   *   1) Pending confirm shortcut -> 2) Hard safety utterance filter -> 3) Mid-run interruption router ->
   *   4) Pushback straight to System 2 -> 5) System-1 Triage + Harness -> 6) Verbatim System-2 vision motor.
   */
  async handleSpokenCommand(rawText: string, opts?: SpokenCommandOpts): Promise<LiveSpokenCommandResult> {
    const followupDepth = opts?._followupDepth ?? 0;
    const warmBefore = await this.awaitWarmLook(8_000, 260, true);
    const text = normalizeSpokenTranscript(rawText, warmBefore, this.recentMemory);
    if (!text) {
      return { ok: false, verified: false, summary: "Empty transcript.", turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
    }
    this.spokenTurnSeq += 1;
    const turnSeq = this.spokenTurnSeq;
    const t0 = Date.now();

    // 1. Pending confirmation voice shortcut ("yeah, send it" / "no, cancel")
    const confirmHandled = await this.tryHandlePendingConfirm(text, t0);
    if (confirmHandled) return confirmHandled;

    // 2. Hard safety utterance classification (stop / shock / status check / pure ack / standalone filler)
    const preKind = classifyUserUtterance(text, this.activeAbort != null);
    if (preKind === "stop" || preKind === "objection_shock" || preKind === "status_check" || preKind === "acknowledgment") {
      const classified = this.onUserUtterance(text, turnSeq, { toolAlreadyCalled: false });
      if (classified.halted) return makeTier0Result(text, t0, { ok: true, verified: true, aborted: true, summary: "Stopped." });
      return makeTier0Result(text, t0, {
        ok: true,
        verified: true,
        ignoredSideChatter: FILLER_ONLY_RE.test(text),
        summary: this.activeAbort ? "Working on it…" : "",
      });
    }

    // 3. Mid-run semantic interruption router (ignore / stop / preempt / queue_followup / steer)
    if (this.activeAbort != null) {
      const interrupted = await this.routeMidRunInterruption(text, turnSeq, t0, opts);
      if (interrupted) return interrupted;
    }

    const classified = this.onUserUtterance(text, turnSeq, { toolAlreadyCalled: false });
    if (classified.halted) return makeTier0Result(text, t0, { ok: true, verified: true, aborted: true, summary: "Stopped." });
    if (classified.injectedSteer) return makeTier0Result(text, t0, { ok: true, verified: true, summary: `Steered active run: "${text}"` });

    // 4. Pushback / user reports previous action missed -> straight to System 2 with fresh eyes
    const awaitingAnswerNow = opts?._fromQueuedFollowup ? false : this.lastAssistantAskedUser;
    if (PUSHBACK_CORRECTION_RE.test(text)) {
      this.lastSystem1Click = null;
      this.lastAssistantAskedUser = false;
      const prewarmed = await this.awaitWarmLook(4_500, 450);
      this.maybeAutoClearHighlights(text);
      const lastGoal = this.recentMemory[this.recentMemory.length - 1]?.goal || "";
      const retryGoal = `${text}${lastGoal ? ` (User reports previous attempt "${lastGoal.slice(0, 90)}" missed or did not register — inspect the fresh screenshot carefully, do NOT trust prior memory, and actually complete it!)` : ""}`;
      const res = await this.runDirectGoal(retryGoal, {
        mode: opts?.mode ?? this.cfg.getMode(),
        strategy: opts?.strategy ?? this.cfg.getStrategy(),
        initialLook: prewarmed,
        clearHold: true,
      });
      return await this.drainQueuedSteerOrFollowUp({ ...res, normalizedText: text }, followupDepth, opts);
    }

    // 5. System-1 Decision 2 triage + Pass-1 fast routing + 8-family System-1 Harness
    const s1Result = await this.tryRouteSystem1Triage(text, turnSeq, t0, warmBefore, awaitingAnswerNow, followupDepth, opts);
    if (s1Result) return s1Result;

    // 6. Compound/investigative/contextual goals go verbatim straight to persistent System-2 vision motor
    const prewarmed = await this.awaitWarmLook(4_500, 450);
    this.maybeAutoClearHighlights(text);
    this.lastAssistantAskedUser = false;
    const drawOnly =
      /^(?:please\s+)?(?:just\s+)?(?:highlight|ring|circle|point\s+at|put\s+a\s+(?:ring|box|highlight))\b/i.test(text) &&
      !/\b(?:and\s+(?:click|type|press|open|scroll)|then\s+(?:click|type|press|open|scroll))\b/i.test(text);
    const res = await this.runDirectGoal(text, {
      mode: opts?.mode ?? this.cfg.getMode(),
      strategy: opts?.strategy ?? this.cfg.getStrategy(),
      drawOnly,
      initialLook: prewarmed,
      clearHold: true,
    });
    return await this.drainQueuedSteerOrFollowUp({ ...res, normalizedText: text }, followupDepth, opts);
  }

  /**
   * Pi-Inspired Gear-Shifting System-1 CUA Harness wrapper:
   * Serializes through the single desktop `writerChain` + `AbortController` and delegates execution
   * to `runSystem1CuaHarness` (Gear 1 Text+AX <-> Gear 2 Compact JPEG Vision, in-loop error recovery,
   * nav-aware settle, safe completion gate, and seamless handoff to System 2!).
   */
  private async runBoundedSystem1Chain(opts: {
    goal: string;
    apiKey: string;
    recentTurns: ReadonlyArray<DecisionRecentTurn>;
    initialLook: ScreenControlLook | null;
    triage: DecisionSpokenTriage;
    t0: number;
    mode: "drive" | "assist" | "teach";
    strategy: HybridCuaExecutionMode;
  }): Promise<
    | { completed: true; aborted: false; result: LiveSpokenCommandResult; stepsTaken: string[]; finalLook: ScreenControlLook | null }
    | { completed: false; aborted: true; result: LiveSpokenCommandResult; stepsTaken: string[]; finalLook: ScreenControlLook | null }
    | { completed: false; aborted: false; handoffReason: string; stepsTaken: string[]; finalLook: ScreenControlLook | null }
  > {
    const myGen = this.generation;
    const prevChain = this.writerChain;
    let releaseSlot!: () => void;
    this.writerChain = new Promise<void>((r) => {
      releaseSlot = r;
    });
    await prevChain.catch(() => undefined);

    const chainAbort = new AbortController();
    let currentLook = opts.initialLook;
    const abortedReturn = (stepsTaken: string[] = []) => ({
      completed: false as const,
      aborted: true as const,
      stepsTaken,
      finalLook: currentLook,
      result: {
        ok: false,
        verified: false,
        aborted: true,
        summary: "Stopped.",
        turns: stepsTaken.length,
        totalMs: Date.now() - opts.t0,
        finalLook: currentLook,
        executedLayer: "tier0" as const,
        normalizedText: opts.goal,
        system1Triage: opts.triage,
      },
    });

    if (this.generation !== myGen || this.state === "HELD") {
      releaseSlot();
      return abortedReturn();
    }

    this.activeAbort = chainAbort;
    this.state = "EXECUTING";
    this.activeGoalText = opts.goal;
    this.activePhaseDetail = "System-1 harness";
    this.maybeAutoClearHighlights(opts.goal);
    this.lastAssistantAskedUser = false;
    this.notifyPill("acting", `Chaining: ${opts.goal}`);

    const isChainHalted = () =>
      this.generation !== myGen || this.getState() === "HELD" || chainAbort.signal.aborted;

    try {
      try {
        await this.cfg.copilot.ensureStarted(opts.mode, true);
        if (isChainHalted()) return abortedReturn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { completed: false, aborted: false, handoffReason: `init_error:${msg}`, stepsTaken: [], finalLook: currentLook };
      }

      const installedApps = this.cfg.getInstalledApps ? this.cfg.getInstalledApps() : discoverInstalledMacApps(64);
      const outcome = await runSystem1CuaHarness({
        goal: opts.goal,
        apiKey: opts.apiKey,
        copilot: this.cfg.copilot,
        initialLook: currentLook,
        recentTurns: opts.recentTurns,
        installedApps,
        visionMode: this.cfg.getSystem1VisionMode?.() ?? "adaptive",
        maxSteps: 7,
        maxVisionTicks: 2,
        signal: chainAbort.signal,
        isHalted: isChainHalted,
        hasSteering: () => this.activeSteerQueue.length > 0,
        encodeImage: this.cfg.encodeImage,
        imagesDiffer: this.cfg.imagesDiffer,
        computeStateSig: computeDesktopStateSig,
        planStepImpl: this.cfg.planChainStepImpl,
        onLookUpdated: (lk) => {
          currentLook = lk;
          this.lastCachedLook = { look: lk, at: Date.now() };
        },
        onPhase: (phase) => {
          this.activePhaseDetail = phase;
        },
        onEvent: (ev) => {
          this.emit("step", "system1", { event_type: ev.event_type, ...ev.data }, ev.ms ?? 0);
        },
      });

      currentLook = outcome.finalLook;
      if (outcome.outcome === "aborted") {
        return abortedReturn(outcome.stepsTaken);
      }
      if (outcome.outcome === "completed") {
        const ms = Date.now() - opts.t0;
        this.recordMemory(opts.goal, outcome.finalLook, true, outcome.summary);
        this.emit(
          "done",
          `s1chain_${Date.now().toString(36)}`,
          {
            tier: outcome.visionTicks > 0 ? "S1-HARNESS-VIS" : "S1-HARNESS",
            ok: true,
            verified: true,
            steps: outcome.stepsTaken.length,
            stepsTaken: outcome.stepsTaken,
            visionTicks: outcome.visionTicks,
            textTicks: outcome.textTicks,
            errorRecoveries: outcome.errorRecoveries,
            summary: outcome.summary,
          },
          ms,
        );
        const tierLabel = outcome.visionTicks > 0 ? `System 1 · Harness+Vis (${outcome.stepsTaken.length})` : `System 1 · Harness (${outcome.stepsTaken.length})`;
        this.notifyPill("idle", `${outcome.summary} (${tierLabel} · ${(ms / 1000).toFixed(2)}s)`);
        this.cfg.onReplyCard?.({
          ok: true,
          body: outcome.summary,
          tier: tierLabel,
          ms,
          goal: opts.goal,
        });
        this.notifyRunCompleted({ utterance: opts.goal, summary: outcome.summary, ok: true });
        return {
          completed: true,
          aborted: false,
          stepsTaken: outcome.stepsTaken,
          finalLook: outcome.finalLook,
          result: {
            ok: true,
            verified: true,
            summary: outcome.summary,
            turns: outcome.stepsTaken.length,
            totalMs: ms,
            finalLook: outcome.finalLook,
            executedLayer: "tier0",
            normalizedText: opts.goal,
            system1Triage: opts.triage,
          },
        };
      }
      return {
        completed: false,
        aborted: false,
        handoffReason: outcome.reason,
        stepsTaken: outcome.stepsTaken,
        finalLook: outcome.finalLook,
      };
    } finally {
      this.releaseActiveRun(chainAbort);
      releaseSlot();
    }
  }

  /** Authoritative voice tool-call dispatcher shared by WebSocket, WebRTC, and Chaos Engine v4. */
  async handleVoiceToolCall(input: {
    id?: string;
    name: string;
    arguments: Record<string, unknown>;
    userTurnSeq?: number;
    transport: "ws" | "webrtc";
    latestUserText?: string;
  }): Promise<LiveVoiceToolOutcome> {
    const { name, transport } = input;
    const args = input.arguments && typeof input.arguments === "object" ? input.arguments : {};
    const turnSeq = typeof input.userTurnSeq === "number" && Number.isFinite(input.userTurnSeq) ? input.userTurnSeq : 0;
    const callId = input.id || `tc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const isWs = transport === "ws";
    const frameMaxW = isWs ? 1280 : 1152;
    const frameMaxB = isWs ? 180 * 1024 : 28 * 1024;
    const quiet = this.cfg.isQuietMode?.() === true;

    // If caller passed fresh user utterance text not yet classified for this turn, classify it right now!
    if (input.latestUserText && turnSeq > 0 && !this.turnUtteranceKinds.has(turnSeq)) {
      this.onUserUtterance(input.latestUserText, turnSeq, { toolAlreadyCalled: true });
    }

    // Immediate control / read-only tools never queue behind desktop mutations.
    if (name === "clear_overlays") {
      try {
        this.cfg.copilot.clearOverlays?.();
      } catch {
        // ignore if not started
      }
      this.hasActiveHighlights = false;
      this.emit("step", "voice", { tool: "clear_overlays" });
      return { isError: false, result: { cleared: true, ok: true, summary: "Cleared screen highlights." } };
    }
    if (name === "stop_screen") {
      this.stop("voice_stop", "user_stop", turnSeq);
      return { isError: false, result: { stopped: true, held: true } };
    }
    if (name === "look_at_screen") {
      try {
        await this.cfg.copilot.ensureStarted(this.cfg.getMode(), false);
        const look = await this.cfg.copilot.look({ scope: "auto" });
        this.lastCachedLook = { look, at: Date.now() };
        const b64 = await this.cfg.captureVoiceFrame?.(frameMaxW, frameMaxB, look.screenshotPath);
        return {
          isError: false,
          ...(b64 ? { videoFrameBase64: b64, videoMimeType: "image/jpeg" } : {}),
          result: {
            ok: true,
            app: look.owner || "",
            windowTitle: look.windowTitle || "",
            size: `${look.width}x${look.height}`,
            windows: formatWindowsSummary(look),
            ...(formatBrowserTabsSummary(look) ? { browserTabs: formatBrowserTabsSummary(look) } : {}),
            topTexts: look.texts.slice(0, 24).map((t) => t.text),
            ...(quiet ? { instruction: "Quiet mode is ON. Do not speak." } : {}),
          },
        };
      } catch (err) {
        return { isError: true, result: { error: err instanceof Error ? err.message : String(err) } };
      }
    }

    if (name !== "window_action" && name !== "navigate_window" && name !== "quick_act" && name !== "do_on_screen") {
      return { isError: true, result: { error: `Unknown voice tool: ${name}` } };
    }

    // ── CODE-ENFORCED MUTATION ADMISSION GATES (never rely on prompt obedience alone!) ──

    // Gate 1: If the user's utterance for this turn was classified as stop / objection_shock / status_check / ack, REFUSE!
    const utteranceKind = turnSeq > 0 ? this.turnUtteranceKinds.get(turnSeq) : undefined;
    if (
      utteranceKind === "stop" ||
      utteranceKind === "objection_shock" ||
      utteranceKind === "status_check" ||
      utteranceKind === "acknowledgment"
    ) {
      this.emit("step", "session", {
        event_type: "tool_rejected",
        reason: `utterance_kind_${utteranceKind}`,
        name,
        turnSeq,
      });
      return {
        isError: true,
        result: {
          error: `blocked_by_utterance_${utteranceKind}`,
          instruction:
            utteranceKind === "status_check"
              ? "The user only asked for a status check. Answer briefly in words without starting a new desktop action."
              : "Do NOT take any screen action right now. Wait calmly for the user's next clear instruction.",
        },
      };
    }

    // Gate 2: If session is HELD (from stop / shock / human takeover / wrong-target incident),
    // require a genuinely NEW user turn (`turnSeq > heldAtTurnSeq`) that was NOT rejected above!
    if (this.state === "HELD") {
      const canResumeFromHold = turnSeq > 0 && turnSeq > this.heldAtTurnSeq;
      if (!canResumeFromHold) {
        this.emit("step", "session", {
          event_type: "tool_rejected",
          reason: `session_held_${this.holdReason ?? "unknown"}`,
          name,
          turnSeq,
          heldAtTurnSeq: this.heldAtTurnSeq,
        });
        return {
          isError: true,
          result: {
            error: "session_held_awaiting_user",
            holdReason: this.holdReason,
            instruction: "Screen control is held. Tell the user concisely that you stopped and are waiting for their next instruction.",
          },
        };
      }
      this.state = "IDLE";
      this.holdReason = null;
      this.emit("step", "session", { event_type: "hold_cleared_by_new_turn", turnSeq });
    }

    // Gate 3: Prevent autonomous retry spirals after a failure on the SAME user turn!
    if (turnSeq > 0 && this.failedTurnSeqs.has(turnSeq)) {
      this.emit("step", "session", {
        event_type: "tool_rejected",
        reason: "same_turn_post_failure_retry_blocked",
        name,
        turnSeq,
      });
      return {
        isError: true,
        result: {
          error: "same_turn_retry_blocked",
          instruction: "The prior attempt for this user turn failed. Report what failed honestly and ask the user before retrying.",
        },
      };
    }

    const callKey = computeVoiceCallKey(name, args);
    const sameTurn = turnSeq > 0 && turnSeq === this.lastVoiceTurnSeq;

    if (sameTurn) {
      const hasInFlightDoOnScreen =
        name === "do_on_screen" && this.activeAbort != null && this.activeGoalNorm.startsWith("do_on_screen:");
      if (this.executedKeysInTurn.has(callKey) || hasInFlightDoOnScreen) {
        this.emit("step", "voice", { blockedSameTurnDuplicate: callKey, userTurnSeq: turnSeq });
        return {
          isError: true,
          result: {
            error: "duplicate_same_turn_action",
            instruction: "Already handling this action. Wait silently for [SCREEN_TASK_RESULT].",
          },
        };
      }
      if (this.executedKeysInTurn.size >= 4) {
        return {
          isError: true,
          result: {
            error: "too_many_calls_in_turn",
            instruction: "Too many separate tool calls in one turn. Combine multi-step requests into one do_on_screen call.",
          },
        };
      }
      this.executedKeysInTurn.add(callKey);
      this.emit("step", "voice", { queuedSameTurnCall: callKey, userTurnSeq: turnSeq, depth: this.executedKeysInTurn.size });
    } else {
      // Brand new user turn (barge-in / new instruction): abort prior work cleanly and advance monotonic generation!
      if (this.activeAbort && callKey === this.activeGoalNorm && Date.now() - this.activeGoalStartedAt < 4_000) {
        this.emit("step", "voice", { dedupedDuplicateGoal: callKey });
        return {
          isError: true,
          result: {
            error: "already_executing_this_request",
            instruction: "Already running this action. Wait silently for [SCREEN_TASK_RESULT].",
          },
        };
      }
      this.generation += 1;
      this.activeToolCallIds.clear();
      if (this.activeAbort) {
        this.activeAbort.abort("steered");
        this.activeAbort = null;
        this.cfg.copilot.invalidateActive();
      }
      if (turnSeq > 0) this.lastVoiceTurnSeq = turnSeq;
      this.executedKeysInTurn.clear();
      this.executedKeysInTurn.add(callKey);
      // Do NOT drop the previous writerChain reference blindly — wait for prior slot release via generation fence!
    }

    const myGen = this.generation;
    this.activeToolCallIds.set(callId, myGen);
    this.emit("step", "session", { event_type: "tool_admitted", name, turnSeq, generation: myGen, callId });

    // Non-blocking background goal (`do_on_screen`): chains strictly on `writerChain` (single desktop writer!)
    // while immediately returning `started_in_background` (<1ms) so voice stays conversational!
    if (name === "do_on_screen") {
      const goal = String(args?.goal || "").trim();
      const drawOnly =
        args?.drawOnly === true ||
        (/^(?:please\s+)?(?:just\s+)?(?:highlight|ring|circle|point\s+at|draw\s+a\s+(?:ring|box|circle|arrow))\b/i.test(goal) &&
          !/\b(?:and\s+(?:click|type|press|open|scroll|like|pause)|then\s+(?:click|type|press|open|scroll))\b/i.test(goal));
      this.emit("step", "voice", { tool: "do_on_screen", goal, mode: this.cfg.getMode(), drawOnly, userTurnSeq: turnSeq, queuedAfterSameTurn: sameTurn });

      const prevChain = this.writerChain;
      this.writerChain = prevChain
        .catch(() => undefined)
        .then(async () => {
          if (this.generation !== myGen) return;
          await this.executeGoalInternal(goal, {
            mode: this.cfg.getMode(),
            strategy: this.cfg.getStrategy(),
            drawOnly,
            initialLook: null,
            fromVoice: true,
            expectedGen: myGen,
            turnSeq,
            transport,
            callId,
            clearHumanHold: true,
          });
        })
        .finally(() => {
          this.activeToolCallIds.delete(callId);
        });

      return {
        isError: false,
        result: {
          status: "started_in_background",
          instruction: quiet
            ? "Quiet mode is ON. Do not speak."
            : "Started in background, NOT done yet. Say at most 'On it.' or stay silent and wait for [SCREEN_TASK_RESULT].",
          goal,
        },
      };
    }

    // Direct Tier-0 native tools (`window_action`, `navigate_window`, `quick_act`): serialized on `writerChain`!
    const prevChain = this.writerChain;
    let releaseSlot!: () => void;
    const slotDone = new Promise<void>((resolve) => {
      releaseSlot = resolve;
    });
    this.writerChain = prevChain.catch(() => undefined).then(() => slotDone);

    let holdSlotUntilEscalation = false;
    try {
      await prevChain.catch(() => undefined);
      if (this.generation !== myGen) {
        return { isError: true, result: { error: "aborted_by_user" } };
      }

      const abort = new AbortController();
      this.activeAbort = abort;
      this.state = "EXECUTING";
      this.activeGoalNorm = callKey;
      this.activeGoalStartedAt = Date.now();
      this.notifyPill("acting", `${name}(${JSON.stringify(args).slice(0, 64)})`);

      await this.cfg.copilot.ensureStarted(this.cfg.getMode(), true);
      if (this.generation !== myGen || abort.signal.aborted) {
        return { isError: true, result: { error: "aborted_by_user" } };
      }

      const warm = this.getCachedLook(3_500);
      const execDirect = this.cfg.executeDirectImpl ?? executeDirectVoiceTool;
      const direct = await execDirect({
        name,
        args,
        copilot: this.cfg.copilot,
        warmLook: warm,
        imagesDiffer: this.cfg.imagesDiffer,
      });

      const isStillCurrent = this.activeAbort === abort && this.generation === myGen && !abort.signal.aborted;
      this.releaseActiveRun(abort);
      if (!isStillCurrent) {
        return { isError: true, result: { error: "aborted_by_user" } };
      }

      if (direct.finalLook) this.lastCachedLook = { look: direct.finalLook, at: Date.now() };

      if (direct.handled) {
        if (!direct.ok && turnSeq > 0) this.failedTurnSeqs.add(turnSeq);
        // If focus shifted unexpectedly (wrong-target safety stop), enter HELD immediately!
        if (!direct.ok && /screen_control_target_changed|focus_mismatch/i.test(direct.summary || "")) {
          this.state = "HELD";
          this.holdReason = "wrong_target_incident";
          this.heldAtTurnSeq = Math.max(turnSeq, 0);
          this.emit("step", "session", { event_type: "session_held", reason: "wrong_target_stop", summary: direct.summary });
        }
        this.recordMemory(`${name}(${JSON.stringify(args)})`, direct.finalLook, direct.ok, direct.summary);
        this.emit("done", `fast_${Date.now().toString(36)}`, {
          tier: direct.tier,
          fastPath: true,
          ok: direct.ok,
          verified: direct.verified,
          summary: direct.summary,
          tool: name,
          args,
        }, direct.ms);
        this.notifyPill(direct.ok ? "idle" : "error", `${direct.summary} (${direct.tier} · ${(direct.ms / 1000).toFixed(2)}s)`);
        const frameB64 = await this.cfg.captureVoiceFrame?.(frameMaxW, frameMaxB, direct.finalLook?.screenshotPath);
        if (this.generation !== myGen) {
          return { isError: true, result: { error: "aborted_by_user" } };
        }
        return {
          isError: !direct.ok,
          ...(frameB64 ? { videoFrameBase64: frameB64, videoMimeType: "image/jpeg" } : {}),
          result: {
            ok: direct.ok,
            verified: direct.verified,
            tier: direct.tier,
            elapsedMs: direct.ms,
            summary: direct.summary,
            WINDOWS_NOW: direct.windowsSummary,
            ...(direct.postCheckFailures?.length ? { postCheckFailures: direct.postCheckFailures } : {}),
            ...(quiet ? { instruction: "Quiet mode is ON. Do not speak." } : {}),
          },
        };
      }

      // Transparent escalation to hybrid Tier-0/Tier-1 executor while HOLDING this writerChain slot!
      this.emit("step", "voice", {
        escalatedFromFastTool: name,
        reason: direct.reason,
        escalateGoal: direct.escalateGoal,
      }, direct.ms);
      const escalated = this.executeGoalInternal(direct.escalateGoal, {
        mode: this.cfg.getMode(),
        strategy: this.cfg.getStrategy(),
        drawOnly: false,
        initialLook: direct.finalLook,
        fromVoice: true,
        expectedGen: myGen,
        turnSeq,
        transport,
        callId,
        clearHumanHold: false,
      });
      holdSlotUntilEscalation = true;
      void escalated.finally(() => {
        this.activeToolCallIds.delete(callId);
        releaseSlot();
      });
      return {
        isError: false,
        result: {
          status: "started_in_background",
          instruction: quiet
            ? "Quiet mode is ON. Do not speak."
            : "Started in background, NOT done yet. Say at most 'On it.' or stay silent and wait for [SCREEN_TASK_RESULT].",
          goal: direct.escalateGoal,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (turnSeq > 0) this.failedTurnSeqs.add(turnSeq);
      if (this.generation === myGen) {
        if (this.state === "EXECUTING") this.state = "IDLE";
        this.notifyPill("error", msg);
      }
      return { isError: true, result: { error: msg } };
    } finally {
      if (!holdSlotUntilEscalation) {
        this.activeToolCallIds.delete(callId);
        releaseSlot();
      }
    }
  }

  private recordMemory(goal: string, look: ScreenControlLook | null | undefined, ok: boolean, summary: string): { app: string; title: string } {
    const focusedWin =
      (look?.windowId != null ? look.windows?.find((w) => w.windowId === look.windowId) : undefined) ??
      look?.windows?.find((w) => w.focused);
    const app = focusedWin?.app || look?.owner || "";
    const title = focusedWin?.title || look?.windowTitle || "";
    if (app) this.lastWorkingApp = app;
    this.recentMemory.push({
      goal,
      app,
      ...(focusedWin?.windowId != null ? { windowId: focusedWin.windowId } : {}),
      ...(focusedWin?.region ? { region: focusedWin.region } : {}),
      title,
      ok,
      summary,
    });
    if (this.recentMemory.length > 8) this.recentMemory.shift();
    return { app, title };
  }

  private async executeGoalInternal(
    goal: string,
    opts: {
      mode: "drive" | "assist" | "teach";
      strategy: HybridCuaExecutionMode;
      drawOnly: boolean;
      initialLook: ScreenControlLook | null;
      fromVoice: boolean;
      expectedGen: number;
      turnSeq: number;
      transport?: "ws" | "webrtc";
      callId?: string;
      clearHumanHold: boolean;
    },
  ): Promise<HybridCuaRunResult> {
    const clean = goal.trim();
    const myGen = opts.expectedGen;
    const isGeminiRest = this.cfg.isMotorGeminiRest?.() === true;
    const apiKey = this.cfg.getGeminiApiKey().trim();
    const needsGeminiKey = opts.strategy !== "motor-only" || isGeminiRest;

    if (!clean) {
      return { ok: false, verified: false, summary: "Empty goal", turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
    }
    if (needsGeminiKey && !apiKey) {
      return {
        ok: false,
        verified: false,
        summary: "GEMINI_API_KEY missing",
        turns: 0,
        totalMs: 0,
        finalLook: null,
        executedLayer: "tier0",
      };
    }
    if (this.generation !== myGen) {
      return { ok: false, verified: false, aborted: true, summary: "Aborted before start", turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
    }

    const abort = new AbortController();
    this.activeAbort = abort;
    this.state = "EXECUTING";
    this.activeGoalNorm = computeVoiceCallKey("do_on_screen", { goal: clean });
    this.activeGoalText = clean;
    this.activePhaseDetail = "starting";
    this.activeGoalStartedAt = Date.now();
    this.activeSteerQueue.length = 0;
    this.activeFollowUpQueue.length = 0;

    const motorClient = this.cfg.getMotorClient();
    const authorizedMotorMode = this.cfg.getAuthorizedMotorMode?.() ?? (motorClient ? "client" : isGeminiRest ? "gemini-flash" : "none");
    const effectiveGeminiKey = opts.strategy === "motor-only" && motorClient ? "" : apiKey;
    const runHybrid = this.cfg.runGoalImpl ?? runHybridCuaGoal;
    this.notifyPill("acting", clean);

    try {
      await this.cfg.copilot.ensureStarted(opts.mode, opts.clearHumanHold);
      if (this.generation !== myGen || abort.signal.aborted) {
        return { ok: false, verified: false, aborted: true, summary: "Aborted", turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
      }

      let warmLook = opts.initialLook ?? this.getCachedLook(4_500) ?? undefined;
      const fallbackMotorClient = this.cfg.getFallbackMotorClient?.() ?? null;
      const decisionKey = (this.cfg.isSystem1Enabled ? this.cfg.isSystem1Enabled() : Boolean(apiKey)) ? apiKey : "";
      const hasScoutBridge = Boolean(this.cfg.scoutBrief || this.cfg.onAskScout || this.cfg.onHandoffScout);
      const useParamTemplates = this.cfg.enableParamTemplates === true && !this.cfg.runGoalImpl && !opts.drawOnly;
      this.maybeAutoClearHighlights(clean, opts.drawOnly);

      // Fast parameterized muscle-memory lookup BEFORE escalating to System 2 (~0.02 ms local / ~120 ms semantic).
      let res: HybridCuaRunResult | null = null;
      if (useParamTemplates && warmLook?.owner && warmLook.elements.length > 0) {
        const tTpl = Date.now();
        try {
          const tplMatch = await tryMatchLiveTemplate({
            appScope: warmLook.owner,
            goal: clean,
            liveElements: warmLook.elements,
            apiKey: decisionKey || undefined,
            signal: abort.signal,
          });
          if (tplMatch.matched && !abort.signal.aborted && this.generation === myGen) {
            const batchSteps = planToScreenControlBatchSteps(tplMatch.plan);
            const tplBatch = await this.cfg.copilot.batch({
              steps: batchSteps,
              stopOnError: true,
              finalLook: true,
              scope: "auto",
            });
            if (tplBatch.ok) {
              const totalMs = Date.now() - tTpl;
              recordLiveTemplateOutcome({ templateId: tplMatch.templateId, outcome: "hit", savedMs: 2_500 });
              res = {
                ok: true,
                verified: true,
                summary: `Replayed learned shortcut (${tplMatch.pattern}).`,
                turns: 1,
                totalMs,
                finalLook: tplBatch.look ?? warmLook,
                executedLayer: "tier0",
              };
            } else {
              recordLiveTemplateOutcome({ templateId: tplMatch.templateId, outcome: "miss" });
              if (tplBatch.look) warmLook = tplBatch.look;
            }
          }
        } catch {
          // Muscle-memory errors must never block normal System-2 execution.
        }
      }

      // Transparent batch recorder so single-turn verified System-2 runs auto-learn parameterized templates.
      let batchCount = 0;
      let recordedFirstLook: ScreenControlLook | null = warmLook ?? null;
      let recordedSteps: LiveTemplateInputStep[] = [];
      const copilotForRun: FastCuaScreenControlAdapter = useParamTemplates
        ? {
            look: async (lookInput) => {
              const look = await this.cfg.copilot.look(lookInput);
              if (batchCount === 0) recordedFirstLook = look;
              return look;
            },
            batch: async (batchInput) => {
              batchCount += 1;
              const out = await this.cfg.copilot.batch(batchInput);
              if (batchCount === 1 && out.ok) {
                recordedSteps = extractLearnableTemplateSteps(batchInput.steps);
              }
              return out;
            },
          }
        : this.cfg.copilot;

      if (!res) {
        res = await runHybrid({
        goal: clean,
        geminiApiKey: effectiveGeminiKey,
        decisionApiKey: decisionKey || undefined,
        motorClient,
        fallbackMotorClient,
        authorizedMotorMode,
        strategy: opts.strategy,
        sendToChatFallback: this.cfg.sendToChatFallback,
        ...(hasScoutBridge
          ? {
              runTier1: (tier1Opts) =>
                runFastCuaGoal({
                  ...tier1Opts,
                  ...(this.cfg.scoutBrief ? { scoutBrief: this.cfg.scoutBrief } : {}),
                  ...(this.cfg.onAskScout ? { onAskScout: this.cfg.onAskScout } : {}),
                  ...(this.cfg.onHandoffScout ? { onHandoffScout: this.cfg.onHandoffScout } : {}),
                }),
            }
          : {}),
        ...(warmLook ? { initialLook: warmLook } : {}),
        recentContext: this.formatRecentContext(),
        maxTurns: 24,
        drawOnly: opts.drawOnly,
        confirmExternalSends: this.cfg.isConfirmExternalSendsEnabled?.() === true,
        signal: abort.signal,
        drainSteerNotes: () => (this.activeSteerQueue.length ? this.activeSteerQueue.splice(0, this.activeSteerQueue.length) : []),
        onProgress: (detail) => {
          if (this.activeAbort === abort && this.generation === myGen) {
            this.activePhaseDetail = detail;
            this.notifyPill("acting", detail);
          }
        },
        encodeImage: this.cfg.encodeImage,
        imagesDiffer: this.cfg.imagesDiffer,
        copilot: copilotForRun,
        onTrace: (ev) => {
          if (ev.kind === "step" && ev.data?.event_type === "passive_motor_escalated" && this.activeAbort === abort) {
            this.activePhaseDetail = "escalated to deep reasoning after primary model gave up";
          }
          if (ev.kind === "batch" && Array.isArray(ev.data?.steps)) {
            const steps = ev.data.steps as Array<{ op?: string; ok?: boolean }>;
            if (steps.some((s) => s.ok && (s.op === "ring" || s.op === "arrow" || s.op === "ripple"))) {
              this.hasActiveHighlights = true;
            }
            if (steps.some((s) => s.ok && s.op === "clear")) {
              this.hasActiveHighlights = false;
            }
          }
          this.cfg.onTrace?.(ev);
        },
        onBarrier: this.cfg.onBarrier,
      });
        if (
          useParamTemplates
          && res.ok
          && res.verified
          && !res.aborted
          && !res.awaitingConfirm
          && !res.handedOffToScout
          && batchCount === 1
          && recordedFirstLook?.owner
          && recordedSteps.length > 0
        ) {
          try {
            learnFromLiveRun({
              appScope: recordedFirstLook.owner,
              goal: clean,
              steps: recordedSteps,
              look: recordedFirstLook,
            });
          } catch {
            // Auto-learning is strictly best-effort and fail-safe.
          }
        }
      }

      // Strict generation fence BEFORE publishing ANY state or voice result!
      const isStillCurrent = this.activeAbort === abort && this.generation === myGen && !abort.signal.aborted && !res.aborted;
      this.releaseActiveRun(abort);
      if (!isStillCurrent) {
        return { ...res, aborted: true };
      }

      if (res.finalLook) this.lastCachedLook = { look: res.finalLook, at: Date.now() };
      if (!res.ok && opts.turnSeq > 0) this.failedTurnSeqs.add(opts.turnSeq);
      if (res.awaitingConfirm) {
        this.setPendingConfirm(res.awaitingConfirm);
      } else if (this.pendingConfirm) {
        this.setPendingConfirm(null);
      }

      const { app: postApp, title: postTitle } = this.recordMemory(clean, res.finalLook, res.ok, res.summary);
      if (res.ok) this.recentUnhandledSpeech.length = 0;
      // Track ONLY when the assistant explicitly asked the user a follow-up question (NEVER generic `!res.ok` failures
      // like "Incomplete (...)", which caused call-log commentary to bypass side-chatter filtering in Run 13!)
      this.lastAssistantAskedUser = Boolean(
        res.needsClarification || ASSISTANT_ASKED_USER_RE.test(res.summary || ""),
      );
      const windowsSummary = formatWindowsSummary(res.finalLook);
      const browserTabsSummary = formatBrowserTabsSummary(res.finalLook);
      const layerTag =
        res.executedLayer === "tier0"
          ? "T0 Live"
          : res.executedLayer === "tier0->tier1-motor"
            ? `T0→${res.motorLabel || "T1 Motor"}`
            : res.executedLayer === "tier2-chat"
              ? "T2 Chat"
              : res.motorLabel || "T1 Motor";
      this.notifyPill(res.ok ? "idle" : "error", `[${layerTag}] ${res.summary} (${res.turns}t · ${(res.totalMs / 1000).toFixed(2)}s)`);
      this.cfg.onReplyCard?.({
        ok: res.ok,
        body: res.summary,
        tier: layerTag,
        ms: res.totalMs,
        goal: clean,
        needsInput: Boolean(res.needsClarification || res.awaitingConfirm || !res.ok),
      });
      if (!res.awaitingConfirm) {
        this.notifyRunCompleted({
          utterance: clean,
          summary: res.summary,
          ok: res.ok,
          ...(res.handedOffToScout ? { handedOff: true } : {}),
        });
      }

      if (opts.fromVoice) {
        const isWs = opts.transport === "ws";
        const frameB64 = await this.cfg.captureVoiceFrame?.(
          isWs ? 1280 : 1152,
          isWs ? 180 * 1024 : 28 * 1024,
          res.finalLook?.screenshotPath,
        );
        // Re-check monotonic generation AFTER async frame capture! (Fixes stale-callback publication race!)
        if (this.generation !== myGen) {
          this.emit("step", "session", { event_type: "dropped_stale_result_after_capture", myGen, currentGen: this.generation });
          return { ...res, aborted: true };
        }
        const activeSize = res.finalLook ? `${res.finalLook.width}x${res.finalLook.height}` : "";
        this.cfg.onTaskResult?.(
          {
            goal: clean,
            activeApp: postApp,
            activeWindow: postTitle,
            activeSize,
            windowsSummary,
            ...(browserTabsSummary ? { browserTabsSummary } : {}),
            ...(frameB64 ? { videoFrameBase64: frameB64, videoMimeType: "image/jpeg" } : {}),
            ok: res.ok,
            verified: res.verified,
            totalMs: res.totalMs,
            summary: res.summary,
            executedLayer: res.executedLayer,
            motorLabel: res.motorLabel,
            turns: res.turns,
          },
          myGen,
        );
      }
      return res;
    } catch (err) {
      const isStillCurrent = this.activeAbort === abort && this.generation === myGen && !abort.signal.aborted;
      this.releaseActiveRun(abort);
      const msg = err instanceof Error ? err.message : String(err);
      if (!isStillCurrent) {
        return { ok: false, verified: false, aborted: true, summary: msg, turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
      }
      if (opts.turnSeq > 0) this.failedTurnSeqs.add(opts.turnSeq);
      this.notifyPill("error", msg);
      if (opts.fromVoice && this.generation === myGen) {
        this.cfg.onTaskResult?.({ goal: clean, ok: false, verified: false, summary: msg, totalMs: 0 }, myGen);
      }
      return { ok: false, verified: false, summary: msg, turns: 0, totalMs: 0, finalLook: null, executedLayer: "tier0" };
    }
  }
}
