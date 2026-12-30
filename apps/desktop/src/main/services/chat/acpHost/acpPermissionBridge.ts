/**
 * Bridge `session/request_permission` to an ADE pending-input surface.
 *
 * The agent blocks on this request. Three rules follow from that.
 *
 * 1. Every request must get an answer. A dropped request hangs the turn with no
 *    visible cause.
 * 2. A cancelled turn must answer every request that is still open, with
 *    `outcome: "cancelled"`. Otherwise the agent waits for a card the user can
 *    no longer see.
 * 3. A closing connection must reject the waiters, not leave them pending.
 *
 * ## Option kinds
 *
 * ACP defines four option kinds. Grok has shipped options with no `kind` at
 * all, and with ids such as `enable-always-approve`. The bridge therefore
 * derives a kind from the option id and name when the wire omits it, so the
 * host always knows which option means "allow" and which means "reject".
 *
 * ## Mode switches are not answers
 *
 * A card answers this one call. An option that changes the agent's mode
 * instead (Devin's "Yes, switch to bypass mode", `switch_bypass`) is dropped
 * before any card, chooser or automatic answer sees it, and `select` refuses
 * an id that was not offered, so no client, old or new, can pick it. Modes
 * change in the mode picker. The one exception is a request to leave the
 * agent's own Plan mode (`asksToLeavePlan`): there a mode is the answer
 * (Qwen's "Yes, restore previous mode (yolo)").
 */

import type { PendingInputOption, PendingInputRequest } from "../../../../shared/types";
import type {
  AcpPermissionOption,
  AcpPermissionOptionKind,
  AcpRequestPermissionResponse,
  AcpToolCallUpdate,
} from "./acpProtocolTypes";
import { normalizeAcpPermissionRequest } from "./acpProtocolTypes";
import { asksForDevinComputer, devinComputerAction } from "./devinComputerUse";
import { isModeSwitchOption } from "../../../../shared/providerOptionChooser";

export type AcpNormalizedPermissionOption = {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind;
  /** True when the kind came from the wire rather than from id matching. */
  kindFromWire: boolean;
};

const WIRE_KINDS: ReadonlySet<string> = new Set<AcpPermissionOptionKind>([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);

const ALLOW_WORDS: ReadonlySet<string> = new Set([
  "allow", "approve", "accept", "yes", "proceed", "continue", "ok", "okay", "enable", "grant",
]);
const REJECT_WORDS: ReadonlySet<string> = new Set([
  "reject", "deny", "disallow", "decline", "cancel", "no", "never", "refuse", "block",
]);
const PERSIST_WORDS: ReadonlySet<string> = new Set([
  "always", "persist", "persistent", "remember", "session", "forever", "permanently",
]);
/** Words that only put a decision off: still a refusal of this call. */
const DEFER_PHRASES: ReadonlyArray<readonly string[]> = [["not", "now"], ["another", "time"], ["later"]];
/** "Never ask again", "don't ask", "do not prompt": a remembered answer, not a refusal. */
const STOP_ASKING_WORDS: ReadonlySet<string> = new Set(["ask", "asking", "prompt", "show"]);

/** The option's id and name as whole lowercase words, with "don't" read as "not". */
function permissionOptionWords(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/\b(?:don['’]?t|do not)\b/g, "not")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function hasPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  for (let index = 0; index + phrase.length <= words.length; index += 1) {
    if (phrase.every((word, offset) => words[index + offset] === word)) return true;
  }
  return false;
}

/**
 * Derive an option's kind from its words when the wire sends none.
 *
 * Whole words only, so "no" never matches inside "now", "another" or "know".
 * The first decision word wins, so "Allow and never ask again" is an allow:
 * the "never" there is about the asking, not the call. "Not" (or "don't")
 * right before an allow word turns it into a refusal. Any "always",
 * "session", "remember", a bare "never", or "never/don't ask" makes the kind
 * an "always" one, so `enable-always-approve` stays an always-allow.
 */
function classifyPermissionOption(text: string): AcpPermissionOptionKind | null {
  const words = permissionOptionWords(text);
  let family: "allow" | "reject" | null = null;
  let stopAsking = false;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const next = words[index + 1];
    if ((word === "never" || word === "not") && next && STOP_ASKING_WORDS.has(next)) {
      stopAsking = true;
      index += 1;
      continue;
    }
    if (family) continue;
    if (ALLOW_WORDS.has(word)) family = words[index - 1] === "not" ? "reject" : "allow";
    else if (REJECT_WORDS.has(word)) family = "reject";
  }
  if (!family && DEFER_PHRASES.some((phrase) => hasPhrase(words, phrase))) return "reject_once";
  const persistent = stopAsking
    || words.some((word) => PERSIST_WORDS.has(word))
    || (family === "reject" && words.includes("never"));
  if (!family) return null;
  if (family === "allow") return persistent ? "allow_always" : "allow_once";
  return persistent ? "reject_always" : "reject_once";
}

/**
 * An option that switches the agent's mode rather than answering this call
 * (Devin 3000.15's `switch_bypass`, "Yes, switch to bypass mode").
 */
export function isModeSwitchPermissionOption(option: Pick<AcpPermissionOption, "optionId" | "name">): boolean {
  return isModeSwitchOption(option.optionId, option.name);
}

/** Derive a permission option kind when the agent did not send one. */
export function normalizePermissionOption(option: AcpPermissionOption): AcpNormalizedPermissionOption {
  if (option.kind && WIRE_KINDS.has(option.kind)) {
    return { optionId: option.optionId, name: option.name, kind: option.kind, kindFromWire: true };
  }
  const kind = classifyPermissionOption(`${option.optionId} ${option.name}`);
  if (kind) return { optionId: option.optionId, name: option.name, kind, kindFromWire: false };
  // An option ADE cannot classify is treated as a one-time allow, because the
  // agent only offers options it is willing to act on and the user still reads
  // the label. Never silently treat it as an "always".
  return { optionId: option.optionId, name: option.name, kind: "allow_once", kindFromWire: false };
}

export type AcpPendingPermission = {
  /** Stable id ADE uses for the card and for the resolution receipt. */
  requestId: string;
  sessionId: string;
  toolCall: AcpToolCallUpdate;
  options: AcpNormalizedPermissionOption[];
  turnId: string | null;
  /** When the agent asked, by this computer's clock. */
  askedAtMs: number;
  /** Optional vendor `_meta` on the `session/request_permission` params (e.g. Antigravity 1.5.25 `autoReview`). */
  meta?: Readonly<Record<string, unknown>>;
  /** Answer with one of the offered option ids. Safe to call twice. */
  select(optionId: string): void;
  /** Answer `cancelled`. Safe to call twice. */
  cancel(): void;
};

export type AcpPermissionBridgeCallbacks = {
  /** Raise a card. The bridge is waiting for `select` or `cancel`. */
  onPermissionRequested: (pending: AcpPendingPermission) => void;
  /** The request settled. Drop the card. Request ids start again with each bridge. */
  onPermissionSettled: (requestId: string, outcome: AcpPermissionOutcome) => void;
};

/**
 * How a request ended. `timed_out` and `dropped`: the agent stopped waiting by
 * itself (`stoppedWaiting`), so nobody's answer closed it.
 */
export type AcpPermissionOutcome = "selected" | "cancelled" | "closed" | "timed_out" | "dropped";

export type AcpPermissionBridge = {
  /** Wire this into `connection.onRequest("session/request_permission", ...)`. */
  handleRequest(params: unknown): Promise<AcpRequestPermissionResponse>;
  /** Answer every open request with `cancelled`. Call this when a turn stops. */
  cancelAll(reason: string): void;
  /** Reject every open request. Call this when the connection goes away. */
  rejectAll(reason: string): void;
  /**
   * The agent said something about this tool call. When it is about an open
   * request, `readOutcome` says whether the agent no longer waits on it. Nothing is sent: the agent has moved on, and Antigravity reads a
   * `cancelled` answer as a refusal, which stops the whole subagent.
   */
  stoppedWaiting(toolCallId: string, readOutcome: () => "timed_out" | "dropped" | null): void;
  /** Open request ids, oldest first. Diagnostics and tests. */
  openRequestIds(): string[];
  /** Current turn id stamped onto new requests. */
  setTurnId(turnId: string | null): void;
};

type OpenRequest = {
  toolCallId: string;
  settle: (response: AcpRequestPermissionResponse) => void;
  fail: (error: Error) => void;
  settled: boolean;
};

export type CreateAcpPermissionBridgeArgs = {
  callbacks: AcpPermissionBridgeCallbacks;
  /** Whether this call asks to leave the agent's own Plan mode (`AcpDialect.ownPlanMode`). */
  asksToLeavePlan?: (toolCall: AcpToolCallUpdate) => boolean;
  /** Mints the ADE-facing request id. Overridable so tests stay deterministic. */
  generateRequestId?: () => string;
};

function asMetaRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const APPROVAL_INPUT_KEYS = [
  "command",
  "cmd",
  "CommandLine",
  "file_path",
  "filePath",
  "path",
  "Path",
  "AbsolutePath",
  "TargetFile",
  "cwd",
  "Cwd",
] as const;

/**
 * Pick only the command/path fields that approval cards read so large file
 * bodies from `write_file`/`edit_file` never bloat transcripts or WebSocket
 * sync payloads. Values are kept verbatim — never silently truncated — so a
 * long shell command cannot hide trailing operations from the approver.
 */
function pickApprovalInput(rawInput: unknown): Record<string, string> | null {
  const input = asMetaRecord(rawInput);
  if (!input) return null;
  let picked: Record<string, string> | null = null;
  for (const key of APPROVAL_INPUT_KEYS) {
    const value = input[key];
    if (typeof value !== "string" || !value.length) continue;
    picked ??= {};
    picked[key] = value;
  }
  // What the agent says its command does, which the card shows above it.
  if (picked && (picked.command || picked.cmd || picked.CommandLine) && typeof input.description === "string" && input.description.trim()) {
    picked.description = input.description;
  }
  return picked;
}

export function createAcpPermissionBridge(args: CreateAcpPermissionBridgeArgs): AcpPermissionBridge {
  const open = new Map<string, OpenRequest>();
  let counter = 0;
  let turnId: string | null = null;
  const nextId = args.generateRequestId ?? (() => `acp-perm-${++counter}`);

  const settleWith = (requestId: string, response: AcpRequestPermissionResponse, outcome: "selected" | "cancelled") => {
    const entry = open.get(requestId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    open.delete(requestId);
    entry.settle(response);
    args.callbacks.onPermissionSettled(requestId, outcome);
  };

  return {
    handleRequest: (params: unknown) =>
      new Promise<AcpRequestPermissionResponse>((resolve, reject) => {
        const request = normalizeAcpPermissionRequest(params);
        if (!request) {
          // A malformed request still gets an answer, so the agent moves on.
          resolve({ outcome: { outcome: "cancelled" } });
          return;
        }
        const requestId = nextId();
        open.set(requestId, { toolCallId: request.toolCall.toolCallId, settle: resolve, fail: reject, settled: false });
        const modeAnswers = args.asksToLeavePlan?.(request.toolCall) === true;
        const options = request.options.filter((option) => modeAnswers || !isModeSwitchPermissionOption(option)).map(normalizePermissionOption);
        const offered = new Set(options.map((option) => option.optionId));
        const requestMeta = asMetaRecord(request._meta);
        const pending: AcpPendingPermission = {
          requestId,
          sessionId: request.sessionId,
          toolCall: request.toolCall,
          options,
          turnId,
          askedAtMs: Date.now(),
          ...(requestMeta ? { meta: requestMeta } : {}),
          select: (optionId: string) => {
            // Only an offered option answers the agent: a mode switch, or any
            // id the card never showed, fails closed as a cancel.
            if (!offered.has(optionId)) {
              settleWith(requestId, { outcome: { outcome: "cancelled" } }, "cancelled");
              return;
            }
            settleWith(requestId, { outcome: { outcome: "selected", optionId } }, "selected");
          },
          cancel: () => {
            settleWith(requestId, { outcome: { outcome: "cancelled" } }, "cancelled");
          },
        };
        try {
          args.callbacks.onPermissionRequested(pending);
        } catch (error) {
          // The host could not raise a card. Fail closed: answer `cancelled`
          // so the agent stops instead of waiting on a card that never came.
          settleWith(requestId, { outcome: { outcome: "cancelled" } }, "cancelled");
          void error;
        }
      }),
    cancelAll: (reason: string) => {
      for (const requestId of [...open.keys()]) {
        settleWith(requestId, { outcome: { outcome: "cancelled" }, _meta: { reason } }, "cancelled");
      }
    },
    rejectAll: (reason: string) => {
      for (const [requestId, entry] of [...open.entries()]) {
        if (entry.settled) continue;
        entry.settled = true;
        open.delete(requestId);
        entry.fail(new Error(`ACP permission request abandoned: ${reason}`));
        args.callbacks.onPermissionSettled(requestId, "closed");
      }
    },
    stoppedWaiting: (toolCallId, readOutcome) => {
      for (const [requestId, entry] of [...open.entries()]) {
        if (entry.toolCallId !== toolCallId || entry.settled) continue;
        const outcome = readOutcome();
        if (!outcome) return;
        entry.settled = true;
        open.delete(requestId);
        args.callbacks.onPermissionSettled(requestId, outcome);
      }
    },
    openRequestIds: () => [...open.keys()],
    setTurnId: (value: string | null) => {
      turnId = value;
    },
  };
}

/**
 * What a permission request with no title asks about: its command or file.
 * Devin 3000.15.14 sends a command's request with only an id and
 * `_meta["cognition.ai/editableCommand"]` (`git init probe-repo .`).
 */
function permissionSubject(toolCall: AcpPendingPermission["toolCall"]): string | null {
  // Kept exactly as the agent sent it: a trim would drop a `\r` or a direction
  // mark at either edge, and the card exists to show what will run. Only plain
  // spaces, tabs and line feeds count as missing: `.trim()` would also call a
  // command of only `\r` or a BOM empty, and hide it from the card.
  const text = (value: unknown): string | null => (typeof value === "string" && !/^[ \t\n]*$/.test(value) ? value : null);
  const meta = asMetaRecord(toolCall._meta);
  const input = asMetaRecord(toolCall.rawInput);
  const command = text(meta?.["cognition.ai/editableCommand"]) ?? text(input?.command);
  if (command) return `Run \`${command}\``;
  const file = text(input?.file_path) ?? text(input?.path);
  if (!file) return null;
  const kind = toolCall.kind ?? null;
  if (kind === "read") return `Read \`${file}\``;
  return kind === "edit" || kind === "write" || kind === "delete" || kind === "move" ? `Change \`${file}\`` : `\`${file}\``;
}

/**
 * Shape a pending permission as an ADE `PendingInputRequest`.
 *
 * `source` stays a parameter because W1 adds the `"acp"` member to
 * `PendingInputSource`. Until that lands the caller passes an existing member,
 * and no cast is needed anywhere in this module.
 */
export function pendingPermissionToInputRequest(args: {
  pending: AcpPendingPermission;
  source: PendingInputRequest["source"];
  providerLabel: string;
  decisionReason?: { reason: string; metadata?: Record<string, unknown> } | null;
}): PendingInputRequest {
  const { pending, providerLabel, decisionReason = null } = args;
  const controlsComputer = asksForDevinComputer(pending.toolCall);
  const baseTitle = controlsComputer
    ? devinComputerAction(pending.toolCall) ?? "It can see the screen and use the mouse and keyboard."
    : pending.toolCall.title ?? pending.toolCall.name ?? permissionSubject(pending.toolCall) ?? "Tool call";
  const title = decisionReason && !baseTitle.includes(decisionReason.reason)
    ? `${decisionReason.reason} — ${baseTitle}`
    : baseTitle;
  const safeInput = pickApprovalInput(pending.toolCall.rawInput);
  const options: PendingInputOption[] = pending.options.map((option) => ({
    label: option.name,
    value: option.optionId,
    ...(option.kind === "allow_once" ? { recommended: true } : {}),
    description:
      option.kind === "allow_always"
        ? "Allow this and every later request of this kind."
        : option.kind === "reject_always"
          ? "Reject this and every later request of this kind."
          : option.kind === "reject_once"
            ? "Reject this request only."
            : "Allow this request only.",
  }));
  return {
    requestId: pending.requestId,
    itemId: pending.toolCall.toolCallId,
    source: args.source,
    kind: "approval",
    title: controlsComputer ? `${providerLabel} wants to control apps on this computer` : `${providerLabel} needs permission`,
    description: title,
    questions: [
      {
        id: "decision",
        question: title,
        options,
      },
    ],
    allowsFreeform: false,
    blocking: true,
    canProceedWithoutAnswer: false,
    options,
    turnId: pending.turnId,
    providerMetadata: {
      toolCallId: pending.toolCall.toolCallId,
      toolKind: pending.toolCall.kind ?? null,
      ...(controlsComputer ? { tool: "computer control" } : {}),
      ...(safeInput ? { input: safeInput } : {}),
      ...(decisionReason ? { decisionReason: decisionReason.reason, ...decisionReason.metadata } : {}),
      optionKinds: pending.options.map((option) => ({
        optionId: option.optionId,
        kind: option.kind,
        kindFromWire: option.kindFromWire,
      })),
    },
  };
}
