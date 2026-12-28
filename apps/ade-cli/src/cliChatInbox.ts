import type { PendingInputRequest } from "../../desktop/src/shared/types/chat";
import { isUserOnlyConsentCard } from "../../desktop/src/shared/types/macDesktop";
import { readPasswordLoginRequestCard } from "../../desktop/src/shared/passwordLoginRequest";
import { optionsForQuestion } from "../../desktop/src/shared/pendingInputAnswers";
import { oneLine, printableText } from "../../desktop/src/shared/ansiStrip";
import { approvalPlainWords, pendingInputIsAnswerable, pendingInputItemId } from "../../desktop/src/shared/pendingInputCommand";
import { isChatToolType } from "../../desktop/src/shared/sessionSpawnNesting";
import { isTrackedAgentCliToolType, type TerminalToolType } from "../../desktop/src/shared/types/sessions";
import { buildDeeplink, parseDeeplinkOwnership } from "../../desktop/src/shared/deeplinks";
import { isCommandId } from "../../desktop/src/shared/shell";
import {
  actionStep,
  asString,
  firstArray,
  isRecord,
  unwrapActionEnvelope,
  type CliPlan,
  type InvocationStep,
  type JsonObject,
} from "./cli";
import { BRAND } from "../../desktop/src/shared/brand";

/**
 * `ade chat inbox`: every chat in the project that waits on the person, each
 * with what it asks inline — the question and its options, or what it wants
 * approved — and the exact `ade chat respond` that answers it.
 *
 * Composed from reads the brain already has: `session.list` (the Work rows,
 * which carry the needs-you signals) and `chat.listPendingInputs` for each
 * chat that waits on a card. A chat that raised its hand with `ade chat ask`
 * has no card; it is answered with `ade chat send`.
 */

/** Chats whose cards are read inline; the rest list without details. */
const MAX_DETAILED_CHATS = 12;
const MAX_TEXT_CHARS = 600;
const MAX_OPTIONS = 12;

/** `terminal`: an agent CLI session waits on a key or a line in its terminal. */
type ChatInboxKind = "question" | "approval" | "plan" | "ask" | "terminal";

export type ChatInboxQuestion = {
  id: string;
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string; recommended?: true }>;
  multiSelect?: true;
  /** Only an option is accepted, no free text. */
  optionsOnly?: true;
  /** A secret: the person answers it in ADE. */
  secret?: true;
};

/**
 * One thing a chat waits on. `requestId` is what `ade chat respond --item`
 * takes; it is null for an `ask` (answered with `ade chat send`) and for a card
 * ADE could not read.
 */
export type ChatInboxItem = {
  sessionId: string;
  title: string | null;
  laneId: string;
  lane: string | null;
  model: string | null;
  kind: ChatInboxKind;
  requestId: string | null;
  /** What is asked, or what wants approval. */
  text: string;
  /** More about an approval (the command, the plan). */
  detail?: string;
  questions?: ChatInboxQuestion[];
  /** When it started waiting (ISO), when known. */
  since: string | null;
  /**
   * The exact commands that answer it; `<…>` marks a value to fill in. Empty
   * when the chat's id is not one a command can hold (`isCommandId`).
   */
  respond: string[];
  /**
   * The secure sign-in card: only the person answers it, in ADE (the login
   * goes straight into Passwords). The site and the page it fills; never a value.
   */
  signIn?: { site: string; origin: string };
  link: string;
};

function clip(text: string, max = MAX_TEXT_CHARS): string {
  const flat = oneLine(text);
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A name another computer sent (a chat's title, a lane, a model), or null. */
function name(value: unknown): string | null {
  const text = asString(value);
  return text === null ? null : oneLine(text) || null;
}

function inboxKind(request: Pick<PendingInputRequest, "kind">): ChatInboxKind {
  if (request.kind === "plan_approval") return "plan";
  return pendingInputIsAnswerable(request) ? "question" : "approval";
}

function isAgentCliRow(row: JsonObject): boolean {
  return !isChatToolType(asString(row.toolType))
    && isTrackedAgentCliToolType((asString(row.toolType) ?? null) as TerminalToolType | null);
}

/**
 * The Work rows that wait on the person: a chat's card or `ade chat ask`, or a
 * live agent CLI session whose hand is raised (its own permission prompt, an
 * agent's ask, a question on its screen).
 */
function waitingChats(values: JsonObject): JsonObject[] {
  return firstArray(unwrapActionEnvelope(values.sessions), ["sessions", "items"])
    .filter((row) => !asString(row.archivedAt))
    .filter((row) => isChatToolType(asString(row.toolType))
      ? Boolean(asString(row.pendingInputItemId) || asString(row.attentionRequestedAt)
        || row.attentionSource === "provider_structured")
      : isAgentCliRow(row) && asString(row.status) === "running" && Boolean(asString(row.attentionRequestedAt)))
    .sort((a, b) => sinceOf(b).localeCompare(sinceOf(a)));
}

function sinceOf(row: JsonObject): string {
  return asString(row.attentionRequestedAt) ?? asString(row.lastActivityAt) ?? "";
}

/** Chats waiting on a card, in the order their `pending<i>` steps read them. */
function chatsWithCards(values: JsonObject): JsonObject[] {
  return waitingChats(values)
    // Its card read names the chat; a row with no id has nothing to ask for.
    .filter((row) => asString(row.id))
    .filter((row) => asString(row.pendingInputItemId) || row.attentionSource === "provider_structured")
    .slice(0, MAX_DETAILED_CHATS);
}

function questionsOf(request: PendingInputRequest): ChatInboxQuestion[] {
  const toOptions = (options: readonly { label: string; description?: string; recommended?: boolean }[]) =>
    options.slice(0, MAX_OPTIONS).map((option) => ({
      label: clip(option.label, 200),
      ...(option.description?.trim() ? { description: clip(option.description, 200) } : {}),
      ...(option.recommended ? { recommended: true as const } : {}),
    }));
  const questions = request.questions ?? [];
  if (questions.length === 0) {
    const options = request.options ?? [];
    return options.length
      ? [{ id: "selection", question: clip(request.title ?? request.description ?? "Pick one"), options: toOptions(options) }]
      : [];
  }
  return questions.map((question, index) => {
    const options = optionsForQuestion(request, question, index);
    return {
      id: question.id,
      question: clip(question.question),
      ...(question.header?.trim() ? { header: clip(question.header, 80) } : {}),
      ...(options.length ? { options: toOptions(options) } : {}),
      ...(question.multiSelect ? { multiSelect: true as const } : {}),
      ...(question.allowsFreeform === false && options.length ? { optionsOnly: true as const } : {}),
      ...(question.isSecret ? { secret: true as const } : {}),
    };
  });
}

function respondCommands(sessionId: string, itemId: string, kind: ChatInboxKind, questions: ChatInboxQuestion[]): string[] {
  // The card's id goes no further into a shell; the chat still shows what it asks.
  if (!isCommandId(itemId)) return [`daex chat pending ${sessionId} --text`];
  const base = `daex chat respond ${sessionId} --item ${itemId}`;
  if (kind !== "question") {
    return [`${base} --approve`, `${base} --approve-session`, `${base} --deny --text "<why>"`];
  }
  if (questions.length > 1) {
    return [`${base} ${questions.map((_, index) => `--answer ${index + 1}=<option number or text>`).join(" ")}`];
  }
  const first = questions[0];
  if (first?.options?.length) {
    return [`${base} --option <number or label>`, ...(first.optionsOnly ? [] : [`${base} --text "<answer>"`])];
  }
  return [`${base} --text "<answer>"`];
}

/** A pending-input row as the brain sends it, with the fields this reads. */
function isPendingInputRequest(row: JsonObject): row is JsonObject & PendingInputRequest {
  return typeof row.requestId === "string" && typeof row.kind === "string";
}

/** An inbox item, from this computer or merged from another. */
function isInboxItem(row: JsonObject): row is JsonObject & ChatInboxItem {
  return typeof row.sessionId === "string" && typeof row.kind === "string" && typeof row.text === "string"
    && Array.isArray(row.respond);
}

/**
 * A link to the chat that carries this computer and project when the brain
 * named them (`get_link_ownership`; an older brain does not), so it opens on
 * the right computer and project from anywhere.
 */
function chatLink(sessionId: string, laneId: string, values: JsonObject): string {
  const ownership = parseDeeplinkOwnership(unwrapActionEnvelope(values.ownership));
  return buildDeeplink({
    kind: "session",
    sessionId,
    ...(laneId ? { laneId } : {}),
    ...(ownership ? { ownership } : {}),
  });
}

/** The result of `ade chat inbox`, from its steps' values. */
function chatInboxFromValues(values: JsonObject): { items: ChatInboxItem[] } {
  const detailed = chatsWithCards(values);
  const items: ChatInboxItem[] = [];
  for (const row of waitingChats(values)) {
    const sessionId = asString(row.id) ?? "";
    const laneId = asString(row.laneId) ?? "";
    const chat = {
      sessionId,
      title: name(row.title),
      laneId,
      lane: name(row.laneName),
      model: name(row.model),
    };
    // Another computer sends its own ids, and a person or an agent runs these commands here.
    const commands = (...suggested: string[]): string[] => (isCommandId(sessionId) ? suggested : []);
    const link = chatLink(sessionId, laneId, values);
    const since = asString(row.attentionRequestedAt) ?? asString(row.lastActivityAt);
    if (isAgentCliRow(row) && row.attentionSource !== "provider_structured" && !row.pendingInputItemId) {
      // A CLI is answered in its terminal: a key for a menu, a line for a question.
      const message = asString(row.attentionMessage);
      items.push({
        ...chat,
        model: chat.model ?? name(row.toolType),
        kind: "terminal",
        requestId: null,
        text: message ? clip(message) : "The CLI session is waiting for you.",
        since,
        respond: row.signInNeeded || row.attentionSource === "sign_in" ? [] : commands(
          `daex terminal read ${sessionId} --text`,
          `daex terminal write --terminal ${sessionId} --data "<keys, e.g. 1 or y>"`,
          `daex chat send ${sessionId} --text "<answer>"`,
        ),
        link,
      });
      continue;
    }
    const index = detailed.indexOf(row);
    const listed = index >= 0 ? unwrapActionEnvelope(values[`pending${index}`]) : null;
    const requests = isRecord(listed) && listed.ok !== false
      ? firstArray(listed, ["requests"]).filter(isPendingInputRequest)
      : [];
    for (const request of requests) {
      const requestId = pendingInputItemId(request);
      const kind = inboxKind(request);
      const questions = questionsOf(request);
      const signIn = readPasswordLoginRequestCard(request);
      if (signIn) {
        items.push({
          ...chat,
          kind,
          requestId,
          text: `Sign in to ${oneLine(signIn.site)}`,
          detail: `${oneLine(signIn.reason)} The person answers this in ${BRAND.NAME}; the login is saved to Passwords and never passes through chat.`,
          since,
          respond: [],
          signIn: { site: signIn.site, origin: signIn.origin },
          link,
        });
        continue;
      }
      const heading = request.title?.trim() || request.description?.trim()
        || questions[0]?.question || "Input requested";
      const description = approvalPlainWords(request);
      if (request.providerMetadata?.cliCard || isUserOnlyConsentCard(request.providerMetadata)) {
        const descNote = description && clip(description) !== clip(heading) ? `${clip(description)} ` : "";
        items.push({
          ...chat,
          kind,
          requestId,
          text: clip(heading),
          detail: request.providerMetadata?.cliCard ? descNote.trim() : `${descNote}Answer in ${BRAND.NAME}.`,
          since,
          respond: [],
          link,
        });
        continue;
      }
      items.push({
        ...chat,
        kind,
        requestId,
        text: clip(heading),
        ...(kind !== "question" && description && clip(description) !== clip(heading) ? { detail: clip(description) } : {}),
        ...(kind === "question" && questions.length ? { questions } : {}),
        since,
        respond: commands(...respondCommands(sessionId, requestId, kind, questions)),
        link,
      });
    }
    if (requests.length) continue;
    const itemId = asString(row.pendingInputItemId);
    const message = asString(row.attentionMessage);
    if (itemId || row.attentionSource === "provider_structured") {
      // The card is there but ADE could not read it (more chats than it reads
      // inline, or a runtime that restarted under it). Avoid guessing a
      // `chat respond` command — the unread card may be user-only or approval-only.
      items.push({
        ...chat,
        kind: "question",
        requestId: itemId,
        text: message ? clip(message) : "Waiting on an answer.",
        since,
        respond: commands(`daex chat pending ${sessionId} --text`),
        link,
      });
      continue;
    }
    items.push({
      ...chat,
      kind: "ask",
      requestId: null,
      text: message ? clip(message) : "The chat asked for you.",
      since,
      respond: commands(`daex chat send ${sessionId} --text "<answer>"`),
      link,
    });
  }
  return { items };
}

export function buildChatInboxPlan(): CliPlan {
  const pendingSteps: InvocationStep[] = Array.from({ length: MAX_DETAILED_CHATS }, (_, index) => ({
    key: `pending${index}`,
    method: "ade/actions/call",
    unwrapToolResult: true,
    optional: true,
    skipWhen: (values) => !chatsWithCards(values)[index],
    params: (values) => ({
      name: "run_ade_action",
      arguments: { domain: "chat", action: "listPendingInputs", args: { sessionId: asString(chatsWithCards(values)[index]?.id) ?? "" } },
    }),
  }));
  return {
    kind: "execute",
    label: "chat inbox",
    machineList: "inbox",
    steps: [
      actionStep("sessions", "session", "list", { includeArchived: false, limit: 500, settledLimit: 50 }),
      ...pendingSteps,
      {
        key: "ownership",
        method: "ade/actions/call",
        unwrapToolResult: true,
        optional: true,
        params: { name: "get_link_ownership", arguments: {} },
      },
    ],
    shapeResult: chatInboxFromValues,
    formatText: formatChatInbox,
  };
}

function ago(iso: string | null): string | null {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}

/**
 * `--text`: one block per item, grouped under its chat. Rows merged from other
 * machines lead with the machine. Every line goes out without control
 * characters, whichever field of whichever computer they came in.
 */
function formatChatInbox(value: unknown): string {
  const rows = firstArray(value, ["items"]);
  const unavailable = rows.filter((row) => asString(row.unavailable));
  const items = rows.filter((row) => !asString(row.unavailable)).filter(isInboxItem);
  const lines: string[] = [];
  if (items.length === 0) lines.push("Nothing needs you.");
  else lines.push(`${items.length === 1 ? "1 thing needs" : `${items.length} things need`} you:`);
  for (const item of items) {
    const machine = asString(item.machine);
    const heading = [
      machine,
      item.title ?? "Untitled chat",
      item.lane ? `lane ${item.lane}` : null,
      item.model,
      ago(item.since),
    ].filter(Boolean).join(" · ");
    const noun = item.kind === "terminal" ? "CLI session" : "chat";
    lines.push("", heading, `  ${item.kind} · ${noun} ${item.sessionId}${item.requestId ? ` · request ${item.requestId}` : ""}`);
    lines.push(`  ${item.text}`);
    if (item.detail) lines.push(`  ${item.detail}`);
    (item.questions ?? []).forEach((question, index) => {
      if ((item.questions?.length ?? 0) > 1 || question.question !== item.text) {
        lines.push(`  ${index + 1}. ${question.header ? `[${question.header}] ` : ""}${question.question}`);
      }
      if (question.secret) lines.push(`     (secret: the person answers it, in ${BRAND.NAME} or through an app with full ${BRAND.NAME} MCP access)`);
      question.options?.forEach((option, optionIndex) => {
        lines.push(`     ${optionIndex + 1}) ${option.label}${option.recommended ? " (recommended)" : ""}${option.description ? ` — ${option.description}` : ""}`);
      });
      if (question.multiSelect) lines.push("     (one or more: repeat --option)");
    });
    for (const command of item.respond) lines.push(`  $ ${command}`);
  }
  for (const row of unavailable) lines.push("", `${asString(row.machine) ?? "machine"}: ${asString(row.unavailable)}`);
  return lines.map(printableText).join("\n");
}
