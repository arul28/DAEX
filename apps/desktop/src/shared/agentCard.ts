/**
 * agentCard v1: the one descriptor for a card a provider raises when the agent
 * needs the person (approve, answer, link, plan; turn_health is reserved).
 *
 * It travels as `providerMetadata.agentCard` on the unchanged
 * `PendingInputRequest` envelope, because `readPendingInputRequest` keeps
 * `providerMetadata` whole while it drops unknown top-level fields, and the
 * iPhone reads `providerMetadata` as a dictionary. Old clients ignore it; new
 * clients fall back to today's behaviour when it is absent (an old host), so
 * both directions keep working.
 *
 * The builders here are the only place a card's words are decided. The label
 * table (`AGENT_CARD_LABELS`) is mirrored in docs/features/chat/agent-cards.md,
 * which the iPhone follows because Swift cannot import these constants.
 *
 * DAEX's own cards (secret, connect, mcp-server, ...) stay in
 * `nativeInputCards.ts`; agentCard covers provider-raised cards only.
 */
import { APPROVAL_ABOUT_KINDS, approvalSubject, type ApprovalAbout, type ApprovalAboutKind } from "./approvalAbout";
import { BRAND } from "./brand";
import { cutTextAtCodePoint } from "./codePointText";
import { claudeApprovalOptionsOfferSession } from "./claudePermissionDialog";
import { mcpCatalogueEntry } from "./mcpCatalogue";
import { readNativeInputCard } from "./nativeInputCards";
import { readAcpSessionGrantScope, readSavedProjectRule, sessionAllowButtonLabel } from "./sessionAllowLabel";
import { cardAskerFamily, providerDisplayName } from "./pendingInputLabels";
import { redactCommandLine } from "./secretRedaction";
import { chooseProviderOption, decisionForOptionKind, isModeSwitchOption, requestProviderOptions } from "./providerOptionChooser";
import type { PendingInputOption, PendingInputQuestion, PendingInputRequest, PendingInputSource, PendingInputSubagent } from "./types/chat";

export const AGENT_CARD_METADATA_KEY = "agentCard";

export type AgentCardAllowScope = "command" | "tool" | "server_session" | "server_always";

/**
 * One of the provider's own options beyond Allow / Allow for this chat / Deny
 * (ACP's "Reject always", Copilot's whole-site allow, Droid's and Muse's own).
 * Sent back as `answers[choiceQuestionId] = [value]` with `decision`.
 */
export type AgentCardApproveChoice = {
  label: string;
  value: string;
  decision: "accept" | "accept_for_session" | "decline";
};

export type AgentCardCommandSummary = {
  /** Whose words these are: "Copilot's summary", "Claude's description". */
  label: string;
  text: string;
  /** The request's other words, such as why it asks. Never the command. */
  note?: string | null;
};

export type AgentCardBody =
  | {
      kind: "approve";
      subject?: { label: string; verbatim?: string | null } | null;
      /** `savesRule`: the answer outlives the chat (Muse saves a project rule). */
      allowForChat?: { label: string; scope: AgentCardAllowScope; savesRule?: true } | null;
      /**
       * The provider's other choices. Always an array from a host that knows
       * them (maybe empty); absent from an older host, whose clients keep
       * drawing an approval with choices as a question.
       */
      choices?: AgentCardApproveChoice[];
      /** Where a choice's value goes back (`answers[choiceQuestionId]`). */
      choiceQuestionId?: string | null;
      /** Deny can carry the person's reason, sent as `responseText`. */
      denyNote?: boolean;
      /**
       * `false` when no option the provider offers fits a plain Allow (Droid's
       * spec choices, an ACP request offering only refusals): the card draws
       * only the provider's own choices and Deny, never an Allow that would
       * be sent as a cancel.
       */
      allow?: false;
      /**
       * What the command does, in the provider's own words. Shown first, as
       * normal text under its label, with the exact command always below it.
       * A card with one draws `summary`, `summary.note` and the subject, and
       * not the request's description, which repeats the command.
       */
      summary?: AgentCardCommandSummary | null;
      /** What the ask is about, for the drawing in the card's window (`approvalAbout.ts`). Absent from an older host. */
      about?: ApprovalAbout;
    }
  /** The fields are `request.questions`, unchanged. */
  | { kind: "answer" }
  | {
      kind: "link";
      url: string;
      /** What the card shows instead of the raw URL. */
      host: string;
      /** False for a non-http(s) link: no Open button, the reason is shown. */
      openable: boolean;
      /** Cursor: an accept retries the tool at once. */
      retriesOnAccept: boolean;
    }
  | { kind: "plan"; handoffSupported: boolean }
  /** Reserved: turn health stays an event (`turn_health`). */
  | { kind: "turn_health" };

export type AgentCardKind = AgentCardBody["kind"];

export type AgentCardV1 = {
  v: 1;
  body: AgentCardBody;
  /** Who is asking, beyond request.source / request.subagent. */
  asker?: { serverName?: string | null; toolName?: string | null };
  /** One line, plain text: "linktest wants you to sign in". Never the raw URL. */
  headline: string;
  /** The server's or agent's own words, plain text (never rendered as markdown/HTML). */
  detail?: string | null;
};

/**
 * Every word a card says that is not the asker's own. Mirrored in
 * docs/features/chat/agent-cards.md (the iPhone's copy of the contract).
 */
export const AGENT_CARD_LABELS = {
  linkOpen: (host: string) => `Open ${host}`,
  linkOpening: "Opening…",
  linkContinue: "I've signed in — continue",
  linkOpenAgain: "Open again",
  linkCopy: "Copy link",
  linkNotOpenable: "This link can't be opened from here. Copy it and open it yourself.",
  linkRetriesOnAccept: "The agent retries the tool as soon as you continue, so finish on that page first.",
  linkHeadline: (asker: string) => `${asker} wants you to sign in`,
  notNow: "Not now",
  deny: "Deny",
  denyWithNote: "Add a reason to Deny",
  denyNotePlaceholder: "Why not? The agent reads this.",
  allow: "Allow",
  allowCommandForChat: "Allow this command for this chat",
  allowToolForChat: (tool: string) => `Allow ${tool} for this chat`,
  allowServerForChat: "Allow for this chat",
  /** The provider's own reading of the command (Copilot's `commandSummary`). */
  commandSummary: (asker: string) => `${asker}'s summary`,
  /** What the agent wrote about its own command. */
  commandDescription: (asker: string) => `${asker}'s description`,
  allowServerAlways: "Always allow",
  submit: "Send",
  planImplement: "Implement",
  planKeepPlanning: "Keep planning",
  planHeadline: "Plan ready for review",
  answerHeadline: (asker: string) => `${asker} needs your input`,
  /** `wants` is what `approvalAbout.ts` reads from the ask: "wants to run a command". */
  approveHeadline: (agent: string, wants: string | null) => `${agent} ${wants ?? "needs your OK"}`,
  sending: "Sending…",
  restarting: "Restarting…",
  receiptWaiting: "Waiting on you",
  receiptSent: "Sent",
  receiptContinuing: (agent: string) => `${agent} continuing`,
  receiptDone: "Done",
  receiptDeclined: "Declined",
  receiptCancelled: "Cancelled",
  receiptFailed: "Failed",
  // A question its agent stops waiting on (`providerMetadata.timeLimit`).
  timeWaits: (waitsMs: number) => `Waits ~${Math.max(1, Math.round(waitsMs / 60_000))} min`,
  timeEnding: "Expires in ~15 s",
  timedOut: "Timed out",
  stoppedWaiting: (asker: string, waitsMs: number, without: string) =>
    `${asker} stopped waiting after ${Math.round(waitsMs / 1000)} s and continued without ${without}.`,
  withoutCommand: "running this command",
  withoutAnswer: "this permission",
  askToRetry: "Ask to retry",
  dismiss: "Dismiss",
  answeredOn: (device: string) => `Answered on ${device}`,
  answeredElsewhere: "Answered elsewhere",
  waking: (machine: string) => `Waking ${machine}…`,
  endedOnRestart: `This request ended when ${BRAND.NAME} restarted`,
  // Turn health (`turn_health`, `turn_resumable`).
  healthRestart: (agent: string) => `Restart ${agent}`,
  healthKeepWaiting: "Keep waiting",
  healthNudge: "Send nudge",
  healthNudging: "Nudging…",
  healthRetry: "Retry same server",
  healthRetrying: "Retrying…",
  healthResume: "Resume",
  healthResuming: "Resuming…",
  healthSlowHeadline: (agent: string) => `${agent} is slow to answer`,
  healthQuietHeadline: (agent: string) => `${agent} has gone quiet`,
  healthWaitingApprovalHeadline: (agent: string) => `${agent} is waiting for approval`,
  healthWaitingInputHeadline: (agent: string) => `${agent} is waiting for your input`,
  healthTurnEnded: "This turn ended.",
  resumeStoppedHeadline: (agent: string) => `${agent} stopped mid-turn`,
  resumeFailedHeadline: (agent: string) => `${agent}'s turn failed`,
  resumeWorkerExitHeadline: (agent: string) => `${agent} quit mid-turn`,
  resumeDetail: "Resume picks the turn up from its last saved step.",
  // The compact card's words: the model's name comes first, then these.
  healthRestartShort: "Restart",
  healthNoReplyShort: (minutes: number) => `No reply for ${minutes} min`,
  healthQuietShort: (minutes: number) => `Quiet for ${minutes} min`,
  healthNotRespondingShort: (minutes: number) => `Not responding for ${minutes} min`,
  healthRetryingSilentShort: (agent: string) => `Stopped responding. ${agent} is retrying`,
  healthRetryingErrorShort: (agent: string) => `Could not answer. ${agent} is retrying`,
  healthStuckWaitingShort: "Stuck waiting on a card that never came",
  resumeStoppedShort: "Stopped mid-turn",
  resumeFailedShort: "Turn failed",
  resumeWorkerExitShort: "Quit mid-turn",
} as const;

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

const ABOUT_KINDS: ReadonlySet<string> = new Set(APPROVAL_ABOUT_KINDS);

const ALLOW_SCOPES: ReadonlySet<string> = new Set(["command", "tool", "server_session", "server_always"]);

function readBody(value: unknown): AgentCardBody | null {
  const record = readRecord(value);
  switch (record?.kind) {
    case "approve": {
      const subject = readRecord(record.subject);
      const subjectLabel = readText(subject?.label);
      const allow = readRecord(record.allowForChat);
      const allowLabel = readText(allow?.label);
      const allowScope = typeof allow?.scope === "string" && ALLOW_SCOPES.has(allow.scope) ? allow.scope as AgentCardAllowScope : null;
      const summary = readRecord(record.summary);
      const summaryLabel = readText(summary?.label);
      const summaryText = readText(summary?.text);
      const about = readRecord(record.about);
      const choices = Array.isArray(record.choices)
        ? record.choices.flatMap((entry): AgentCardApproveChoice[] => {
            const choice = readRecord(entry);
            const label = readText(choice?.label);
            const value = typeof choice?.value === "string" && choice.value.length ? choice.value : null;
            const decision = choice?.decision === "accept" || choice?.decision === "accept_for_session" || choice?.decision === "decline"
              ? choice.decision
              : null;
            return label && value && decision ? [{ label, value, decision }] : [];
          })
        : undefined;
      return {
        kind: "approve",
        subject: subjectLabel ? { label: subjectLabel, verbatim: readText(subject?.verbatim) } : null,
        allowForChat: allowLabel && allowScope
          ? { label: allowLabel, scope: allowScope, ...(allow?.savesRule === true ? { savesRule: true as const } : {}) }
          : null,
        ...(choices ? { choices, choiceQuestionId: readText(record.choiceQuestionId) } : {}),
        ...(record.denyNote === true ? { denyNote: true } : {}),
        ...(record.allow === false ? { allow: false as const } : {}),
        ...(summaryLabel && summaryText ? { summary: { label: summaryLabel, text: summaryText, note: readText(summary?.note) } } : {}),
        // A drawing this client does not know yet: the agent's own mark.
        ...(typeof about?.kind === "string"
          ? { about: { kind: ABOUT_KINDS.has(about.kind) ? about.kind as ApprovalAboutKind : "agent" as const, label: readText(about.label) } }
          : {}),
      };
    }
    case "answer":
      return { kind: "answer" };
    case "link": {
      const url = readText(record.url);
      if (!url) return null;
      return {
        kind: "link",
        url,
        host: readText(record.host) ?? linkHost(url),
        // Re-derived, never trusted: a peer cannot make a non-http(s) link openable.
        openable: record.openable === true && isOpenableLink(url),
        retriesOnAccept: record.retriesOnAccept === true,
      };
    }
    case "plan":
      return { kind: "plan", handoffSupported: record.handoffSupported === true };
    case "turn_health":
      return { kind: "turn_health" };
    default:
      return null;
  }
}

/**
 * The card descriptor on a request, read defensively: anything malformed,
 * from a newer version, or absent (an old host) is null, and the caller falls
 * back to today's behaviour for that request kind.
 */
export function readAgentCard(
  request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined,
): AgentCardV1 | null {
  const record = readRecord(request?.providerMetadata?.[AGENT_CARD_METADATA_KEY]);
  if (!record || record.v !== 1) return null;
  const body = readBody(record.body);
  const headline = readText(record.headline);
  if (!body || !headline) return null;
  const asker = readRecord(record.asker);
  const serverName = readText(asker?.serverName);
  const toolName = readText(asker?.toolName);
  return {
    v: 1,
    body,
    ...(serverName || toolName ? { asker: { serverName, toolName } } : {}),
    headline,
    detail: readText(record.detail),
  };
}

/** Puts the descriptor on the request (in place, so every stored copy carries it). */
export function attachAgentCard<T extends Pick<PendingInputRequest, "providerMetadata">>(request: T, card: AgentCardV1): T {
  request.providerMetadata = { ...(request.providerMetadata ?? {}), [AGENT_CARD_METADATA_KEY]: card };
  return request;
}

/** An http(s) URL: the only kind a card offers to open. */
export function isOpenableLink(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/** The host a link card shows in place of the URL; the full URL stays reachable via Copy. */
export function linkHost(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.host) return parsed.host;
    return parsed.protocol.replace(/:$/, "") || url;
  } catch {
    return url.length > 60 ? `${url.slice(0, 57)}…` : url;
  }
}

export function buildLinkCardBody(url: string, options: { retriesOnAccept?: boolean } = {}): Extract<AgentCardBody, { kind: "link" }> {
  return {
    kind: "link",
    url,
    host: linkHost(url),
    openable: isOpenableLink(url),
    retriesOnAccept: options.retriesOnAccept === true,
  };
}

export type McpElicitationAgentCardInput = {
  serverName: string;
  /** The agent that runs the tool, for an approval's title. */
  agentName?: string | null;
  /** A tool the server is running, when known. */
  toolName?: string | null;
  mode: "link" | "answer" | "approve";
  url?: string | null;
  /** The server's own words. */
  message?: string | null;
  persistScope?: "session" | "always" | null;
  retriesOnAccept?: boolean;
};

/** The descriptor for an MCP elicitation: link, answer (a form), or approve (approvalOnly). */
export function buildMcpElicitationAgentCard(input: McpElicitationAgentCardInput): AgentCardV1 {
  const asker = { serverName: input.serverName, ...(input.toolName ? { toolName: input.toolName } : {}) };
  const detail = readText(input.message);
  if (input.mode === "link" && input.url) {
    return {
      v: 1,
      body: buildLinkCardBody(input.url, { retriesOnAccept: input.retriesOnAccept }),
      asker,
      headline: AGENT_CARD_LABELS.linkHeadline(input.serverName),
      detail,
    };
  }
  if (input.mode === "approve") {
    const { about, wants } = approvalSubject({ serverName: input.serverName, toolName: input.toolName }, { command: null, paths: [], tool: input.toolName ?? null });
    const subject = input.toolName ? { label: input.toolName, verbatim: null } : { label: input.serverName, verbatim: null };
    return {
      v: 1,
      body: {
        kind: "approve",
        subject,
        allowForChat: input.persistScope === "session"
          ? { label: AGENT_CARD_LABELS.allowServerForChat, scope: "server_session" }
          : input.persistScope === "always"
            ? { label: AGENT_CARD_LABELS.allowServerAlways, scope: "server_always" }
            : null,
        about,
      },
      asker,
      // With no tool named, the server itself asks.
      headline: input.toolName && input.agentName
        ? AGENT_CARD_LABELS.approveHeadline(input.agentName, wants)
        : AGENT_CARD_LABELS.approveHeadline(mcpCatalogueEntry(input.serverName)?.name ?? input.serverName, null),
      detail,
    };
  }
  return {
    v: 1,
    body: { kind: "answer" },
    asker,
    headline: AGENT_CARD_LABELS.answerHeadline(input.serverName),
    detail,
  };
}

export type PlanApprovalRequestInput = {
  itemId: string;
  source: PendingInputSource;
  planText: string;
  turnId: string | null;
  /** Whether the plan can be implemented in a chat of its own. */
  handoffSupported?: boolean;
  /** The provider's own metadata (`tool`, `planContent`, ...). */
  providerMetadata?: Record<string, unknown>;
  subagent?: PendingInputSubagent | null;
};

/** The decision question every plan card carries; its values are what each provider reads back. */
export const PLAN_DECISION_QUESTION_ID = "plan_decision";
export const PLAN_APPROVE_VALUE = "approve";
export const PLAN_REJECT_VALUE = "reject";

/**
 * The one plan card, for Claude (ExitPlanMode), Codex (its plan item or plan
 * text), Copilot (exit plan mode) and Qwen (`exit_plan_mode`). Each provider reads the same answer:
 * accept with `plan_decision: approve`, or a decline / `reject`.
 */
export function buildPlanApprovalRequest(input: PlanApprovalRequestInput): PendingInputRequest {
  const options: PendingInputOption[] = [
    { label: AGENT_CARD_LABELS.planImplement, value: PLAN_APPROVE_VALUE, recommended: true },
    { label: AGENT_CARD_LABELS.planKeepPlanning, value: PLAN_REJECT_VALUE },
  ];
  const question: PendingInputQuestion = {
    id: PLAN_DECISION_QUESTION_ID,
    header: "Implementation Plan",
    question: input.planText,
    options,
    allowsFreeform: true,
  };
  const handoffSupported = input.handoffSupported === true;
  const request: PendingInputRequest = {
    requestId: input.itemId,
    itemId: input.itemId,
    source: input.source,
    kind: "plan_approval",
    title: "Plan Ready for Review",
    description: input.planText,
    questions: [question],
    allowsFreeform: true,
    blocking: true,
    canProceedWithoutAnswer: false,
    providerMetadata: {
      ...(input.providerMetadata ?? {}),
      ...(handoffSupported ? { planHandoffSupported: true } : {}),
    },
    turnId: input.turnId,
    ...(input.subagent ? { subagent: input.subagent } : {}),
  };
  return attachAgentCard(request, {
    v: 1,
    body: { kind: "plan", handoffSupported },
    headline: AGENT_CARD_LABELS.planHeadline,
    detail: null,
  });
}

/** True when a plan card's answer approves the plan. */
export function planAnswerApproves(response: {
  decision?: string | null;
  answers?: Record<string, string | string[] | undefined>;
}): boolean {
  if (response.decision !== "accept" && response.decision !== "accept_for_session") return false;
  const picked = response.answers?.[PLAN_DECISION_QUESTION_ID];
  const choice = Array.isArray(picked) ? picked[0] : picked;
  return choice !== PLAN_REJECT_VALUE;
}

function shortCommand(command: string): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 77)}…` : oneLine;
}

function commandOf(meta: Record<string, unknown> | undefined): string | null {
  const direct = readText(meta?.command);
  if (direct) return direct;
  const commandArray = Array.isArray(meta?.command) ? (meta!.command as unknown[]).filter((part): part is string => typeof part === "string") : [];
  if (commandArray.length) return commandArray.join(" ");
  const input = readRecord(meta?.input);
  // `CommandLine` is Antigravity's `run_command`. A call that sets two of these
  // to different text shows both: the person must see all that may run.
  const texts = [input?.command, input?.cmd, input?.CommandLine].map(readText).filter((text) => text !== null);
  return texts.length ? [...new Set(texts)].join("\n") : null;
}

function pathsOf(meta: Record<string, unknown> | undefined): string[] {
  const grant = readAcpSessionGrantScope(meta);
  if (grant?.kind === "files") return grant.files;
  const paths = Array.isArray(meta?.paths) ? (meta!.paths as unknown[]).filter((entry): entry is string => typeof entry === "string") : [];
  const input = readRecord(meta?.input);
  const single = readText(input?.file_path) ?? readText(input?.path) ?? readText(meta?.blockedPath);
  return paths.length ? paths : single ? [single] : [];
}

function toolOf(meta: Record<string, unknown> | undefined): string | null {
  return readText(meta?.tool) ?? readText(meta?.toolName);
}

/** A summary is a few lines; a longer one is cut, never the command. */
const COMMAND_SUMMARY_MAX_CHARS = 1_000;

/** The words DAEX or an agent puts straight before a command it repeats ("Run command: npm test", "Allow Copilot to run:"). */
const COMMAND_LEAD_IN = /^(?:(?:run command|run|command|execute|bash|shell|allow copilot to run):?\s*)?[`"']?$/i;

/**
 * True when the request's words are only the command, whole or cut with an
 * ellipsis, after a plain lead-in. The command has its own box. Any other word
 * is a reason or a warning the card must show.
 */
function onlyRepeatsCommand(words: string, command: string, summary: string): boolean {
  // The words may be masked, and the command is not.
  return [command, redactCommandLine(command)].some((form) => {
    const at = words.indexOf(form.slice(0, 100));
    if (at < 0 || !COMMAND_LEAD_IN.test(words.slice(0, at))) return false;
    const rest = words.slice(at);
    if (rest.startsWith(form)) return !/[\p{L}\p{N}]/u.test(rest.slice(form.length).replace(summary, ""));
    const cut = rest.match(/^(.*?)(?:…|\.\.\.)$/s)?.[1];
    return cut != null && form.startsWith(cut);
  });
}

/**
 * What a command does in the provider's own words: Copilot's `commandSummary`,
 * or the `description` an agent sent with its command (Claude, Qwen and
 * others). Null for a request with neither, or with no command.
 */
function commandSummaryOf(request: ToolApprovalAgentCardInput["request"], command: string | null, asker: string): AgentCardCommandSummary | null {
  const meta = request.providerMetadata;
  const own = readText(meta?.commandSummary);
  const text = own ?? readText(readRecord(meta?.input)?.description);
  if (!command || !text || text === command) return null;
  const words = readText(request.description);
  const reason = readText(meta?.decisionReason);
  const blockedPath = readText(meta?.blockedPath);
  const note = reason
    ? [reason, blockedPath ? `Path: ${blockedPath}` : null].filter(Boolean).join("\n")
    : words && words !== text && !onlyRepeatsCommand(words, command, text) ? words : null;
  return {
    label: own ? AGENT_CARD_LABELS.commandSummary(asker) : AGENT_CARD_LABELS.commandDescription(asker),
    text: text.length > COMMAND_SUMMARY_MAX_CHARS ? `${cutTextAtCodePoint(text, COMMAND_SUMMARY_MAX_CHARS)}…` : text,
    note: note === text ? null : note,
  };
}

/** Whether one of the provider's own options is an allow it remembers. */
function offersRememberedAllow(request: Parameters<typeof requestProviderOptions>[0]): boolean {
  return requestProviderOptions(request).options.some((option) => option.kind === "allow_always");
}

export type ToolApprovalAgentCardInput = {
  request: Pick<PendingInputRequest, "source" | "title" | "description" | "providerMetadata" | "questions" | "options" | "allowsFreeform">;
  /**
   * Whether this card offers "Allow for this chat". Only modes that ask show
   * an approve card at all (full access answers it), so this says whether the
   * provider can honour a chat-wide answer for this ask.
   */
  offersAllowForChat: boolean;
  /**
   * The asker's own words, when they are not already the request's
   * description (the card reads that itself). Null by default, so a long
   * description is not carried twice on every synced event.
   */
  detail?: string | null;
  /** The provider's own words for its chat-wide option, when it names one. */
  allowForChatLabel?: string | null;
  /** Who asks, as the summary's label names them ("Copilot", as its other card words say). The request's source by default. */
  askerName?: string | null;
};

/** The agent as a card's words name it: the short "Copilot". */
export function approvalAgentName(family: string | null | undefined): string {
  const name = providerDisplayName(family);
  return name === "GitHub Copilot" ? "Copilot" : name;
}

/** DAEX's own titles that say only that an approval is asked for. */
const EMPTY_TITLE = /^(?:copilot [\w-]+ permission|(?:cursor|cursor sdk|droid) permission required|additional permissions requested)$/i;
const EMPTY_ACP_TITLE = /^.+ needs permission$/i;
/** DAEX's own titles that say no more than the plain one: "Allow Bash?", "Run bash?", "Muse wants to run a command", "Cursor asks before changing this file". */
const PLAIN_TITLE = /^(?:(?:allow|run) \S+(?: once)?\?|muse wants .+|cursor asks before .+|.+ wants to control apps on this computer)$/i;

/** The verbatim subject is for Copy and a scrolling body; cap what rides every event. */
const VERBATIM_SUBJECT_MAX_CHARS = 4_000;

function capVerbatim(text: string): string {
  return text.length > VERBATIM_SUBJECT_MAX_CHARS ? `${text.slice(0, VERBATIM_SUBJECT_MAX_CHARS - 1)}…` : text;
}

/**
 * The approve descriptor for a provider's tool approval: the subject (the
 * exact command, the file, or the tool) and, when offered, "Allow for this
 * chat" labelled for what it really covers. This lane only draws the label;
 * the grant semantics belong to the session-grant code.
 */
export function buildToolApprovalAgentCard(input: ToolApprovalAgentCardInput): AgentCardV1 {
  const meta = input.request.providerMetadata;
  const command = commandOf(meta);
  const title = readText(input.request.title);
  const tool = toolOf(meta);
  const paths = pathsOf(meta);
  // The whole subject when it is more than a path or a tool's name: a file
  // with its diff, a tool with its arguments.
  const subjectText = readText(meta?.subjectText);
  const subject = command
    // What the card shows is masked, as every approval headline is; the
    // exact command is what "Allow this command" covers.
    ? { label: shortCommand(redactCommandLine(command)), verbatim: capVerbatim(command) }
    : paths.length
      ? { label: paths.length === 1 ? paths[0]! : `${paths.length} files`, verbatim: capVerbatim(subjectText ?? paths.join("\n")) }
      : tool
        ? { label: tool, verbatim: subjectText ? capVerbatim(subjectText) : null }
        : null;
  // The grant code's own words for what it remembers (`sessionAllowButtonLabel`),
  // so the card never claims less than "Allow for this chat" allows.
  const grantLabel = input.allowForChatLabel ?? sessionAllowButtonLabel(input.request);
  const savesRule = readSavedProjectRule(meta) ? { savesRule: true as const } : {};
  const allowForChat = !input.offersAllowForChat
    ? null
    : command
      ? { label: grantLabel ?? AGENT_CARD_LABELS.allowCommandForChat, scope: "command" as const, ...savesRule }
      : { label: grantLabel ?? (tool ? AGENT_CARD_LABELS.allowToolForChat(tool) : AGENT_CARD_LABELS.allowServerForChat), scope: "tool" as const, ...savesRule };
  const agent = input.askerName ?? approvalAgentName(input.request.source);
  const { about, wants, serverName } = approvalSubject(meta, { command, paths, tool, words: input.request.description });
  // The asker's own title can quote what it runs (a Pi extension's confirm sets
  // any title): masked like every approval line on screen. It is the title when
  // the ask says nothing else, and else a line of its own.
  const empty = title && (EMPTY_TITLE.test(title) || (input.request.source === "acp" && EMPTY_ACP_TITLE.test(title)));
  const ownTitle = title && !empty && !(wants && PLAIN_TITLE.test(title)) ? redactCommandLine(title) : null;
  const headline = wants || !ownTitle ? AGENT_CARD_LABELS.approveHeadline(agent, wants) : ownTitle;
  const explained = commandSummaryOf(input.request, command, agent);
  // A summary takes the place of the other words, so it carries that line too.
  const summary = explained && wants && ownTitle && ownTitle !== explained.text && !explained.note?.includes(ownTitle)
    ? { ...explained, note: [ownTitle, explained.note].filter(Boolean).join("\n") }
    : explained;
  return {
    v: 1,
    body: withApproveChoices({ kind: "approve", subject, allowForChat, ...(summary ? { summary } : {}), about }, input.request),
    ...(tool || serverName ? { asker: { ...(serverName ? { serverName } : {}), ...(tool ? { toolName: tool } : {}) } } : {}),
    headline,
    detail: readText(input.detail) ?? (wants ? ownTitle : null),
  };
}

/** Providers that hand a Deny's typed reason to the agent. */
function takesDenyNote(request: Pick<PendingInputRequest, "source" | "questions" | "allowsFreeform" | "providerMetadata">): boolean {
  switch (request.source) {
    case "claude":
      return request.questions[0]?.allowsFreeform === true;
    case "copilot":
    case "cursor":
      return true;
    case "muse":
      return request.providerMetadata?.denyTakesFeedback === true;
    default:
      return false;
  }
}

/**
 * The approve body's own choices: every option the provider offers that the
 * card's Allow, Allow for this chat and Deny do not already send (the shared
 * chooser decides what those send), and whether Deny takes a note.
 */
export function approveChoicesFor(
  request: Pick<PendingInputRequest, "source" | "options" | "questions" | "providerMetadata" | "allowsFreeform">,
  offersAllowForChat: boolean,
): { choices: AgentCardApproveChoice[]; choiceQuestionId: string | null; denyNote?: true; allow?: false } {
  const { questionId, options } = requestProviderOptions(request);
  const accept = chooseProviderOption(options, "accept");
  const covered = new Set(
    [
      accept,
      // Without a one-use button the card drops both generic allows. Keep
      // the remembered choice under its own label and explicit option id.
      offersAllowForChat && accept ? chooseProviderOption(options, "accept_for_session") : null,
      chooseProviderOption(options, "decline"),
    ].flatMap((option) => (option ? [option.id] : [])),
  );
  // A mode switch from an older host that still offered it is no answer.
  const choices = options
    .filter((option) => !covered.has(option.id) && !isModeSwitchOption(option.id, option.label))
    .map((option) => ({ label: option.label, value: option.id, decision: decisionForOptionKind(option.kind) as AgentCardApproveChoice["decision"] }));
  return {
    choices,
    choiceQuestionId: choices.length ? questionId : null,
    ...(takesDenyNote(request) ? { denyNote: true as const } : {}),
    ...(options.length && !accept ? { allow: false as const } : {}),
  };
}

type ApproveBody = Extract<AgentCardBody, { kind: "approve" }>;

/**
 * An approve body with the request's own choices. With no option that fits a
 * plain Allow, Allow and Allow for this chat are dropped (`allow: false`).
 */
function withApproveChoices(
  body: ApproveBody,
  request: Parameters<typeof approveChoicesFor>[0],
): ApproveBody {
  const extra = approveChoicesFor(request, body.allowForChat != null);
  return { ...body, ...extra, ...(extra.allow === false ? { allowForChat: null } : {}) };
}

/**
 * The descriptor for a provider-raised card that no builder described: a
 * provider's tool approval, its question, or a plan. Applied once where every
 * card is emitted, so each provider's card carries one. Null for DAEX's own
 * native cards (`nativeInputCards.ts`), which keep their own frames, and for a
 * request that already has one.
 */
export function deriveAgentCard(request: PendingInputRequest, chatProvider?: string | null): AgentCardV1 | null {
  if (readAgentCard(request)) return null;
  if (readNativeInputCard(request)) return null;
  const meta = request.providerMetadata;
  const asker = providerDisplayName(cardAskerFamily(request.source, chatProvider));
  switch (request.kind) {
    case "plan_approval":
      return {
        v: 1,
        body: { kind: "plan", handoffSupported: meta?.planHandoffSupported === true },
        headline: AGENT_CARD_LABELS.planHeadline,
        detail: null,
      };
    case "approval":
    case "permissions": {
      // An MCP sign-in link from a host that sent no descriptor.
      const mcpUrl = meta?.mcpElicitation === true ? readText(meta.url) : null;
      if (mcpUrl) {
        const serverName = readText(meta?.serverName) ?? asker;
        return buildMcpElicitationAgentCard({ serverName, mode: "link", url: mcpUrl, message: request.description ?? null });
      }
      // Parity with the controls every client drew before the descriptor:
      // Claude offers the chat-wide answer only when its ask does; Copilot
      // only when it can remember the answer (its `approve-for-session`
      // option); OpenCode and MCP only when the provider honours a scope; an
      // ACP agent only when it or DAEX remembers the answer; Muse only when one
      // of its choices is remembered. Droid and Cursor need a remembered
      // option the generic button can select. Named rules stay separate.
      const copilotSessionOption = request.source === "copilot"
        ? request.questions[0]?.options?.find((option) => option.value === "approve-for-session") ?? null
        : null;
      const offersAllowForChat = meta?.mcpElicitation === true || request.source === "opencode"
        ? meta?.persistenceSupported === true
        : request.source === "copilot"
          ? copilotSessionOption !== null
          : request.source === "acp"
            ? readAcpSessionGrantScope(meta) !== null
              || offersRememberedAllow(request)
            : request.source === "droid" || request.source === "cursor"
              ? chooseProviderOption(requestProviderOptions(request).options, "accept_for_session")?.kind === "allow_always"
              : request.source === "muse"
                ? offersRememberedAllow(request)
                : request.source !== "claude" || claudeApprovalOptionsOfferSession(request.questions[0]?.options);
      return buildToolApprovalAgentCard({ request, offersAllowForChat, allowForChatLabel: copilotSessionOption?.label ?? null, askerName: approvalAgentName(cardAskerFamily(request.source, chatProvider)) });
    }
    default:
      return {
        v: 1,
        body: { kind: "answer" },
        headline: readText(request.title) ?? AGENT_CARD_LABELS.answerHeadline(asker),
        detail: null,
      };
  }
}

/**
 * The card a client draws for a provider-raised request: the host's
 * descriptor, or, from a host too old to send one, the same descriptor
 * derived here, so an old host's card still gets the shared frame. Null for
 * DAEX's own native cards.
 */
export function agentCardForRequest(
  request: PendingInputRequest | null | undefined,
  chatProvider?: string | null,
): AgentCardV1 | null {
  if (!request) return null;
  const card = readAgentCard(request) ?? deriveAgentCard(request, chatProvider);
  if (card?.body.kind !== "approve") return card;
  const body = { ...card.body };
  let { headline, asker, detail } = card;
  const mcpAsk = request.providerMetadata?.mcpElicitation === true;
  // An older host's approve descriptor names no choices: they are read from
  // the request here, so every choice it offers is still on the card.
  if (body.choices === undefined && !mcpAsk) Object.assign(body, withApproveChoices(body, request));
  // A mode switch an older host already put on the card is never drawn.
  if (body.choices) body.choices = body.choices.filter((choice) => !isModeSwitchOption(choice.value, choice.label));
  // Nor does it say what the ask is about: the plain title and the drawing are read here.
  if (!body.about) {
    const { providerMetadata: { [AGENT_CARD_METADATA_KEY]: _old, ...providerMetadata } = {}, ...rest } = request;
    const now = deriveAgentCard({ ...rest, providerMetadata }, chatProvider);
    if (now?.body.kind === "approve") {
      body.about = now.body.about;
      body.summary = now.body.summary ?? body.summary;
      headline = now.headline;
      detail = detail ?? now.detail;
      asker = { ...now.asker, ...asker };
    }
  }
  return { ...card, body, headline, detail, ...(asker ? { asker } : {}) };
}

/**
 * Where the keyboard starts on an approval. On Allow, Enter allows. On a
 * delete it starts on the card itself, where Enter does nothing: the person
 * clicks Allow, or moves to it on purpose. Null: it stays where it was, for a
 * Claude ask whose own choices do not recommend yes, also from an older host.
 */
export function approvalKeyboardStart(request: Pick<PendingInputRequest, "source" | "questions">, card: AgentCardV1): "allow" | "card" | null {
  if (card.body.kind !== "approve") return null;
  if (card.body.about?.kind === "delete") return "card";
  if (request.source === "claude" && !request.questions[0]?.options?.some((option) => option.value === "allow" && option.recommended === true)) return null;
  return "allow";
}

/** Who asked on a timed-out card, short enough for a sentence. */
function timedOutAsker(request: Pick<PendingInputRequest, "subagent">): string {
  const name = request.subagent?.name.replace(/\s+/g, " ").trim();
  if (!name || name === "Subagent") return "The subagent";
  return name.length > 40 ? `${cutTextAtCodePoint(name, 39).trimEnd()}…` : name;
}

/** What happened while nobody answered: the line on a timed-out card. */
export function stoppedWaitingText(request: PendingInputRequest, waitsMs: number): string {
  return AGENT_CARD_LABELS.stoppedWaiting(
    timedOutAsker(request),
    waitsMs,
    commandOf(request.providerMetadata) ? AGENT_CARD_LABELS.withoutCommand : AGENT_CARD_LABELS.withoutAnswer,
  );
}

/** The message "Ask to retry" sends in the chat, as the person's own. The iPhone sends the same words. */
export function askToRetryMessage(request: PendingInputRequest, card: AgentCardV1 | null): string {
  const asker = timedOutAsker(request);
  const subject = card?.body.kind === "approve" ? readText(card.body.subject?.label) : null;
  return `${asker} asked for permission${subject ? ` (${redactCommandLine(shortCommand(subject))})` : ""}, but the question timed out before I answered. Please request that permission again.`;
}
