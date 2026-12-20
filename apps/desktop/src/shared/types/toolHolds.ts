import { screenControlActionWaitsForHold } from "./cuaScreenControl";

/**
 * Take over and hand back: a person holding one of a chat's tools.
 *
 * One contract for every tool an agent drives with its hands — the built-in
 * browser, the lane's screen (Mac, Windows or Linux Desktop), the Apple
 * simulator (or the DAEX Cloud iPhone) and the Android emulator — and for
 * every chat that drives one: a Work chat, a personal chat, a scout.
 *
 * A hold lives in the brain that runs the chat, because that is the one place
 * every agent command passes through (`run_ade_action`, whichever provider
 * runs the agent). While a hold is open the brain REFUSES the agent's actions
 * on that tool with {@link HUMAN_HOLD_ACTIVE_CODE}. A refusal and not a wait:
 * a click or a tap the agent aimed before the person took over was aimed at a
 * picture that is no longer true, and replaying it the moment they hand back
 * would land it on whatever the person left on screen. The agent instead runs
 * `daex ui wait`, which blocks (no turn, no tokens) until the hand back and
 * returns the person's note, then looks again.
 *
 * Shared, not main: the renderer, the brain and the CLI all read it.
 */

export const TOOL_HOLD_KINDS = ["browser", "screen", "ios", "android"] as const;
export type ToolHoldKind = (typeof TOOL_HOLD_KINDS)[number];

export function isToolHoldKind(value: unknown): value is ToolHoldKind {
  return typeof value === "string" && (TOOL_HOLD_KINDS as readonly string[]).includes(value);
}

/** The typed refusal every agent action on a held tool gets. */
export const HUMAN_HOLD_ACTIVE_CODE = "human_hold_active";

/** Published on the runtime event stream on every start, take and end. */
export const TOOL_HOLD_CHANGED_EVENT = "tool_hold_changed" as const;

/** The `ade_card` variant a hold writes into its chat. */
export const TOOL_HANDOFF_CARD_VARIANT = "tool_handoff" as const;

/** A person's own take-over lasts this long without a hand back before the agent gets the tool again. */
export const DEFAULT_PERSON_TOOL_HOLD_MS = 30 * 60_000;
/** An agent's hand-off waits this long for the person by default (the browser's sign-in handoff's window). */
export const DEFAULT_AGENT_TOOL_HANDOFF_MS = 15 * 60_000;
export const MIN_TOOL_HOLD_MS = 60_000;
export const MAX_TOOL_HOLD_MS = 2 * 60 * 60_000;
/** A hand-back note is one line, not a message. */
export const TOOL_HOLD_NOTE_MAX_CHARS = 500;

export function normalizeToolHoldMs(value: unknown, fallback: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(MIN_TOOL_HOLD_MS, Math.min(MAX_TOOL_HOLD_MS, raw));
}

/**
 * `person`: the person pressed Take over. `agent`: the agent asked for them
 * (a sign-in, a 2FA code, a CAPTCHA, a permission prompt) with `daex ui handoff`.
 */
export type ToolHoldOrigin = "person" | "agent";

/**
 * `waiting`: the agent handed the tool over and nobody has taken it yet.
 * `held`: the person has it. Agent actions are refused in both.
 */
export type ToolHoldPhase = "waiting" | "held";

export type ToolHold = {
  /** The attempt that first took this tool, for scoped recovery after a lost reply. */
  acquisitionId?: string;
  holdId: string;
  kind: ToolHoldKind;
  chatSessionId: string;
  /** The chat's lane. A device or screen is the lane's, so another chat of the lane waits too. */
  laneId: string | null;
  origin: ToolHoldOrigin;
  phase: ToolHoldPhase;
  /** Why the agent handed it over ("Sign in to App Store Connect"); null for a person's own take-over. */
  reason: string | null;
  startedAt: string;
  /** When the person took it; null while it waits for them. */
  takenAt: string | null;
  expiresAt: string;
  /**
   * A touch on the tool's picture while the agent used it: the agent's acting
   * calls are refused as for any hold, but the chat gets no card and no note,
   * at the start or at the end. A look is not a hand-off.
   */
  quiet?: boolean;
};

/**
 * `hand-back`: the person pressed Done. `timeout`: nobody did in time.
 * `released`: the tool or the chat went away (its tab closed, the chat ended),
 * or the agent withdrew its own hand-off.
 */
export type ToolHoldEndedBy = "hand-back" | "timeout" | "released";

export type ToolHoldEnded = {
  hold: ToolHold;
  endedBy: ToolHoldEndedBy;
  /** The person's one line ("Logged in, go ahead"). */
  note: string | null;
  durationMs: number;
  endedAt: string;
};

export type ToolHoldChangedEvent = {
  type: typeof TOOL_HOLD_CHANGED_EVENT;
  chatSessionId: string;
  laneId: string | null;
  kind: ToolHoldKind;
  /** The hold now, or null once it ended. */
  hold: ToolHold | null;
  ended: ToolHoldEnded | null;
};

export type ToolHoldListResult = {
  holds: ToolHold[];
  /** Stamped by the brain that answered. A stand-in answer (no brain reached) has none, so it proves nothing ended. */
  checkedAt?: string;
};

export type ToolHoldTakeOverArgs = {
  acquisitionId?: string;
  chatSessionId: string;
  kind: ToolHoldKind;
  laneId?: string | null;
  timeoutMs?: number | null;
  /** A touch on the tool's picture (`ToolHold.quiet`). */
  quiet?: boolean;
};

export type ToolHoldHandBackArgs = {
  chatSessionId: string;
  kind: ToolHoldKind;
  note?: string | null;
  /** The window that took it closed the tool or left the chat: ends as `released`, not a hand-back. */
  released?: boolean;
  /** Only this hold: a newer one on the same tool stays open. */
  holdId?: string | null;
};

export type ToolHoldWaitResult = {
  /** No hold is open now: the tool is the agent's again. */
  ended: boolean;
  endedBy: ToolHoldEndedBy | null;
  note: string | null;
  durationMs: number | null;
  /** Still open when the wait gave up. */
  hold: ToolHold | null;
  /** What the agent should do next, in a sentence. */
  next: string;
};

export type ToolHoldHandoffResult = ToolHoldWaitResult & { started: ToolHold };

/** The tool as a sentence names it. */
export function toolHoldNoun(kind: ToolHoldKind): string {
  switch (kind) {
    case "browser":
      return "browser";
    case "screen":
      return "screen";
    case "ios":
      return "iOS Simulator";
    case "android":
      return "Android emulator";
  }
}

/** The ADE action domain an agent drives each tool through. */
const DOMAIN_KINDS: Readonly<Record<string, ToolHoldKind>> = {
  built_in_browser: "browser",
  mac_desktop: "screen",
  ios_simulator: "ios",
  cloud_phone: "ios",
  android_emulator: "android",
};

/** The noun at the start of a line: "iOS Simulator" keeps its lowercase i. */
export function toolHoldTitleNoun(kind: ToolHoldKind): string {
  const noun = toolHoldNoun(kind);
  return noun.startsWith("iOS") ? noun : noun.charAt(0).toUpperCase() + noun.slice(1);
}

export function toolHoldKindForDomain(domain: string): ToolHoldKind | null {
  return Object.hasOwn(DOMAIN_KINDS, domain) ? DOMAIN_KINDS[domain] ?? null : null;
}

/** App Control's input: it lands on the app's window, which runs on the lane's screen. */
const APP_CONTROL_SCREEN_INPUT = new Set([
  "click", "typeText", "scroll", "dispatchKey", "focusWindow", "minimizeWindow", "switchWindow",
  "agentClick", "agentHover", "agentFill", "agentClear", "agentType", "agentPress", "agentScroll",
]);

/**
 * The tool an agent action works through, when a person can hold it: a tool
 * domain, a saved login typed into the chat's browser tab, or App Control's
 * input on the lane's screen.
 */
export function toolHoldKindForAction(domain: string, action: string): ToolHoldKind | null {
  if (domain === "passwords") return action === "signin" || action === "signup" ? "browser" : null;
  if (domain === "app_control") return APP_CONTROL_SCREEN_INPUT.has(action) ? "screen" : null;
  // The person's own screen. Stopping and clearing the drawings always work.
  if (domain === "screen_control") return screenControlActionWaitsForHold(action) ? "screen" : null;
  return toolHoldKindForDomain(domain);
}

/**
 * The agent actions a hold lets through: reading status, and letting go of a
 * tool the agent had. Everything else is refused, an action added later
 * included — a read of the page or the screen too, since a person who took
 * over may be typing a password into it.
 */
const ALWAYS_ALLOWED_WHILE_HELD = new Set([
  "getStatus",
  "status",
  "deviceList",
  "listDevices",
  "deviceLeaseStatus",
  "deviceLeaseRelease",
  "release",
  "releaseInputLease",
  // The agent waiting on its own sign-in hand-off, and the start of one.
  "startHandoff",
  "waitForHandoff",
]);

function toolHoldAllowsAgentAction(action: string): boolean {
  return ALWAYS_ALLOWED_WHILE_HELD.has(action);
}

/**
 * The hold an agent action runs into, if any. A browser is the chat's own; a
 * screen or a device is the lane's, so a hold also stops the lane's other chats.
 */
export function blockingToolHold(
  holds: Iterable<ToolHold>,
  input: { domain: string; action: string; chatSessionId: string | null; laneId: string | null },
): ToolHold | null {
  const kind = toolHoldKindForAction(input.domain, input.action);
  if (!kind || toolHoldAllowsAgentAction(input.action)) return null;
  for (const hold of holds) {
    if (hold.kind === kind && holdAppliesToChat(hold, input.chatSessionId, input.laneId)) return hold;
  }
  return null;
}

/**
 * Whether a hold stops this chat: its own hold, or a lane-mate's on the lane's
 * screen or a device of the lane. A browser is each chat's own.
 */
export function holdAppliesToChat(
  hold: Pick<ToolHold, "kind" | "chatSessionId" | "laneId">,
  chatSessionId: string | null,
  laneId: string | null,
): boolean {
  if (chatSessionId && hold.chatSessionId === chatSessionId) return true;
  return hold.kind !== "browser" && Boolean(laneId) && hold.laneId === laneId;
}

/** The refusal's data, beside {@link humanHoldActiveMessage}: what a caller branches on. */
export function humanHoldActiveData(hold: ToolHold): Record<string, unknown> {
  return { code: HUMAN_HOLD_ACTIVE_CODE, kind: hold.kind, origin: hold.origin, holdId: hold.holdId, expiresAt: hold.expiresAt };
}

/** The refusal's words: the code first (callers branch on it), then what to do. */
export function humanHoldActiveMessage(hold: Pick<ToolHold, "kind" | "origin" | "reason">): string {
  const noun = toolHoldNoun(hold.kind);
  const why = hold.origin === "agent" && hold.reason
    ? `you handed it to the person to ${hold.reason}`
    : "the person took it over";
  return `${HUMAN_HOLD_ACTIVE_CODE}: the ${noun} is in the person's hands (${why}). `
    + "Do not retry. Run `daex ui wait` to wait until they hand it back (it returns their note), "
    + `then look at the ${noun} again before you act: it may have changed.`;
}
