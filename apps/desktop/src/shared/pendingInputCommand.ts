import { readAgentCard } from "./agentCard";
import { oneLine } from "./ansiStrip";
import { BRAND } from "./brand";
import type { AgentChatApprovalDecision, PendingInputOption, PendingInputRequest } from "./types/chat";
import { isUserOnlyConsentCard, USER_ONLY_CONSENT_CARD_REFUSAL } from "./types/macDesktop";
import { commandFlag, isCommandId } from "./shell";
import { buildAnswers, isQuestionKind, optionsForQuestion } from "./pendingInputAnswers";
import {
  chooseProviderOption, chosenDecision, isModeSwitchOption, OPENCODE_APPROVAL_OPTIONS,
  pickedOptionCandidates, PI_APPROVAL_OPTIONS, requestProviderOptions,
} from "./providerOptionChooser";
import { readAcpSessionGrantScope } from "./sessionAllowLabel";
import { redactCommandLine } from "./secretRedaction";

/**
 * A pending question or approval written for an agent that answers it through
 * the CLI: what is asked, the numbered options, and the exact
 * `ade chat respond` commands that answer it.
 *
 * One owner for two readers: `ade chat pending --text` prints it, and the
 * brain sends it to a parent agent when its subagent blocks on a question.
 * The commands name the item id, so an answer can never land on a later
 * question the child asked in the meantime.
 */

const MAX_QUESTION_CHARS = 600;
const MAX_OPTION_CHARS = 200;
const MAX_OPTIONS = 12;

function clip(text: string, max: number): string {
  const flat = oneLine(text);
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Questions answer with options or text; anything else (approvals, plans, permissions) is approved or denied. */
export function pendingInputIsAnswerable(request: Pick<PendingInputRequest, "kind">): boolean {
  return isQuestionKind(request.kind) || request.kind === "model_selection";
}

/**
 * The choices a tool approval lists on its card (Copilot's "Allow *.example.com
 * for this session", an ACP agent's allow/reject options, Claude's chips). The
 * desktop, the phone and `--option` answer one with `accept` and the pick, and
 * each host reads the pick before the decision. Plan approvals are left out:
 * Claude's reads only the decision.
 */
function approvalCard(request: PendingInputRequest | null) {
  if (request?.kind !== "approval" && request?.kind !== "permissions") {
    return { options: [], allow: true, allowSession: true };
  }
  // Number in card order, not the provider's generic-button preference order.
  const offered = optionsForQuestion(request, request.questions?.[0], 0);
  const options = offered.filter(({ value, label }) => !isModeSwitchOption(value, label));
  const body = readAgentCard(request)?.body;
  const provider = requestProviderOptions(request).options;
  const once = chooseProviderOption(provider, "accept");
  const session = chooseProviderOption(provider, "accept_for_session");
  // Like the card, name remembered-only choices explicitly. A generic session
  // answer can fall back to once, or even save a rule beyond this chat.
  const allow = !(body?.kind === "approve" && body.allow === false)
    && (!offered.length || options.some((option) => option.value === once?.id));
  const allowSession = allow && (body?.kind !== "approve" || (body.allowForChat != null && !body.allowForChat.savesRule))
    && (!offered.length || (session?.kind === "allow_always" && options.some((option) => option.value === session.id)));
  return { options, allow, allowSession };
}

export function pendingInputItemId(request: Pick<PendingInputRequest, "itemId" | "requestId">): string {
  return request.itemId?.trim() || request.requestId;
}

/**
 * An approval's words where no card is drawn: a text message, the CLI, a parent
 * agent. Cursor's own question keeps only Cursor's reason in `description`, so
 * the command, file or arguments it asks about come after it.
 */
export function approvalPlainWords(request: Pick<PendingInputRequest, "description" | "providerMetadata">): string {
  const description = request.description?.trim() ?? "";
  if (!request.providerMetadata?.cursorToolApproval) return description;
  const body = readAgentCard(request)?.body;
  const subject = body?.kind === "approve" ? body.subject?.verbatim : null;
  // Labelled, because some readers put it all on one line. The reason comes
  // first: a long subject may be cut.
  return [
    description ? `Cursor's reason: ${description}` : "",
    subject ? `What it asks about: ${redactCommandLine(subject)}` : "",
  ].filter(Boolean).join("\n\n");
}

export function describePendingInputForAgent(sessionId: string, request: PendingInputRequest): string {
  const itemId = pendingInputItemId(request);
  // Another computer can send these ids, and an agent runs the command as written.
  const item = isCommandId(sessionId) ? commandFlag("--item", itemId) : null;
  const base = `ade chat respond ${sessionId} ${item}`;
  const heading = clip(request.title?.trim() || request.description?.trim() || "Input requested", MAX_QUESTION_CHARS);
  const lines: string[] = [`Item ${oneLine(itemId)} (${oneLine(request.kind)}): ${heading}`];
  const answerable = pendingInputIsAnswerable(request);
  const questions = request.questions ?? [];

  if (isUserOnlyConsentCard(request.providerMetadata)) {
    const description = request.description?.trim();
    if (description && clip(description, MAX_QUESTION_CHARS) !== heading) {
      lines.push(`  ${clip(description, MAX_QUESTION_CHARS)}`);
    }
    lines.push(`  Answer in ${BRAND.NAME} (only the person may answer this card).`);
    return lines.join("\n");
  }

  if (!item) {
    lines.push(`  Answer in ${BRAND.NAME} (this card's id can't go into a command).`);
    return lines.join("\n");
  }

  if (!answerable) {
    const description = approvalPlainWords(request);
    if (description && clip(description, MAX_QUESTION_CHARS) !== heading) {
      lines.push(`  ${clip(description, MAX_QUESTION_CHARS)}`);
    }
    lines.push("  (An approval is the person's to answer unless you were told you may approve.)");
    const { options: cardOptions, allow, allowSession } = approvalCard(request);
    cardOptions.slice(0, MAX_OPTIONS).forEach((option, optionIndex) => {
      lines.push(`     ${optionIndex + 1}) ${clip(option.label, MAX_OPTION_CHARS)}`);
    });
    if (allow) lines.push(`  Approve: ${base} --approve${allowSession ? " (or --approve-session)" : ""}`);
    if (cardOptions.length > 0) lines.push(`  Pick:    ${base} --option <number or label>`);
    lines.push(`  Deny:    ${base} --deny --text "<why>"`);
    return lines.join("\n");
  }

  // A question inherits the request's options (`optionsForQuestion`); only a
  // request with no questions at all (a model pick) lists them on their own.
  const topLevelOptions = questions.length === 0 ? request.options ?? [] : [];
  questions.forEach((question, index) => {
    const header = question.header?.trim() ? `[${clip(question.header, 80)}] ` : "";
    lines.push(`  ${index + 1}. ${header}${clip(question.question, MAX_QUESTION_CHARS)}`);
    if (question.isSecret) lines.push("     (secret: the person answers this one in the chat)");
    const options = optionsForQuestion(request, question, index);
    options.slice(0, MAX_OPTIONS).forEach((option, optionIndex) => {
      const description = option.description?.trim() ? ` — ${clip(option.description, MAX_OPTION_CHARS)}` : "";
      const recommended = option.recommended ? " (recommended)" : "";
      lines.push(`     ${optionIndex + 1}) ${clip(option.label, MAX_OPTION_CHARS)}${recommended}${description}`);
    });
    if (options.length > MAX_OPTIONS) lines.push(`     … ${options.length - MAX_OPTIONS} more`);
    if (question.multiSelect) lines.push("     (pick one or more: repeat --option)");
    if (question.allowsFreeform === false && options.length > 0) lines.push("     (pick an option; free text is not accepted)");
  });
  topLevelOptions.slice(0, MAX_OPTIONS).forEach((option, optionIndex) => {
    lines.push(`     ${optionIndex + 1}) ${clip(option.label, MAX_OPTION_CHARS)}`);
  });

  const firstHasOptions = (questions[0] ? optionsForQuestion(request, questions[0], 0).length > 0 : false)
    || topLevelOptions.length > 0;
  if (questions.length > 1) {
    const example = questions.map((_, index) => `--answer ${index + 1}=<option number or text>`).join(" ");
    lines.push(`  Answer:  ${base} ${example}`);
  } else if (firstHasOptions) {
    lines.push(`  Answer:  ${base} --option <number or label>   (add --text "<note>" to qualify it)`);
    if (questions[0]?.allowsFreeform !== false) lines.push(`           ${base} --text "<your own answer>"`);
  } else {
    lines.push(`  Answer:  ${base} --text "<your answer>"`);
  }
  lines.push(`  Decline: ${base} --deny`);
  return lines.join("\n");
}

/** What a caller said about a pending input: the `ade chat respond` flags. */
export type PendingInputResponseFlags = {
  /** The chat, named in error messages. */
  sessionId: string;
  /** `--item`: the input to answer. Without it the chat must have exactly one open. */
  itemId?: string | null;
  /** `--option`: picks for question 1 (number, value or label). */
  options?: readonly string[];
  /** `--answer <question>=<value>`: question by number from 1 or by id. */
  answers?: readonly string[];
  /** `--answers-json`: the raw answer map, merged last. */
  answersJson?: Record<string, string | string[]>;
  /** `--text`: a free answer, a note on the pick, or the reason for a decline. */
  text?: string | null;
  /** `--approve` / `--approve-session` / `--deny` / `--cancel`. */
  decision?: AgentChatApprovalDecision | null;
};

/** The `chat.respondToInput` arguments, less the session id. */
export type PendingInputResponse = {
  itemId: string;
  decision: AgentChatApprovalDecision;
  answers?: Record<string, string | string[]>;
  responseText?: string;
  kind?: string;
  title?: string;
};

/** Report the provider choice without changing the decision sent alongside the pick. */
export function effectivePendingInputDecision(
  request: PendingInputRequest | null | undefined,
  response: Pick<PendingInputResponse, "decision" | "answers" | "responseText">,
): AgentChatApprovalDecision {
  const { decision } = response;
  if (!request || (request.kind !== "approval" && request.kind !== "permissions") || decision === "cancel") return decision;
  const options = request.source === "opencode" ? OPENCODE_APPROVAL_OPTIONS
    : request.source === "pi" ? PI_APPROVAL_OPTIONS
    : requestProviderOptions(request).options;
  if (!options.length) return decision;
  const picks = pickedOptionCandidates(response, options);
  const effective = chosenDecision(options, decision, picks);
  // ACP can offer only a one-use option while DAEX remembers the session
  // grant. Choosing that option explicitly still means once.
  if (request.source === "acp" && decision === "accept_for_session" && effective === "accept"
    && readAcpSessionGrantScope(request.providerMetadata) && !options.some((option) => picks.includes(option.id))) {
    return decision;
  }
  return effective;
}

/** `2`, `manual`, `Manual`: the option's value, or null. */
function matchPendingInputOption(raw: string, options: readonly PendingInputOption[]): string | null {
  const wanted = raw.trim().toLowerCase();
  if (!wanted) return null;
  const byIndex = /^\d+$/.test(wanted) ? options[Number(wanted) - 1] : undefined;
  const match = byIndex
    ?? options.find((option) => option.value.toLowerCase() === wanted)
    ?? options.find((option) => option.label.trim().toLowerCase() === wanted);
  return match?.value ?? null;
}

/**
 * Turn `ade chat respond` flags into the `chat.respondToInput` arguments, the
 * inverse of the commands {@link describePendingInputForAgent} prints.
 *
 * `requests` is what `chat.listPendingInputs` returned; `listed` is false when
 * that read failed (an older brain), in which case an explicit item is answered
 * as given. Throws an Error with a user-facing message on any bad input.
 */
export function resolvePendingInputResponse(
  requests: readonly PendingInputRequest[],
  listed: boolean,
  flags: PendingInputResponseFlags,
): PendingInputResponse {
  const { sessionId } = flags;
  const optionArgs = flags.options ?? [];
  const answerArgs = flags.answers ?? [];
  const requestedItemId = flags.itemId?.trim() || null;
  let request: PendingInputRequest | null = null;
  if (requestedItemId) {
    request = requests.find((entry) => pendingInputItemId(entry) === requestedItemId) ?? null;
  } else if (requests.length === 0) {
    throw new Error(`Chat ${sessionId} has no pending question or approval to answer.`);
  } else if (requests.length > 1) {
    throw new Error(
      `Chat ${sessionId} has ${requests.length} pending inputs; pick one with --item <id>:\n`
      + requests.map((entry) => `  ${[pendingInputItemId(entry), entry.kind, entry.title ?? entry.description ?? ""].map(oneLine).join("  ")}`.trimEnd()).join("\n"),
    );
  } else {
    request = requests[0] ?? null;
  }
  if (requestedItemId && !request && listed && requests.length > 0) {
    throw new Error(
      `Chat ${sessionId} has no pending input ${oneLine(requestedItemId)}. Pending: ${requests.map((entry) => oneLine(pendingInputItemId(entry))).join(", ")}`,
    );
  }
  const itemId = request ? pendingInputItemId(request) : requestedItemId!;
  // Another computer can send the card: its ids and text are printed on one line.
  const shownId = oneLine(itemId);
  const answerable = request ? pendingInputIsAnswerable(request) : true;
  const questions = request?.questions ?? [];
  const picksOrAnswers = optionArgs.length > 0 || answerArgs.length > 0;
  if (picksOrAnswers && !request) {
    throw new Error(`Could not read input ${shownId} on chat ${sessionId} to match --option/--answer; use --answers-json or --text.`);
  }
  if (!answerable && (picksOrAnswers || !flags.decision) && isUserOnlyConsentCard(request?.providerMetadata)) {
    throw new Error(USER_ONLY_CONSENT_CARD_REFUSAL);
  }
  const { options: cardOptions, allow } = approvalCard(request);
  const approvalFlags = cardOptions.length ? "--option or --deny" : allow ? "--approve or --deny" : "--deny";
  if (picksOrAnswers && !answerable && (answerArgs.length > 0 || cardOptions.length === 0)) {
    throw new Error(`Input ${shownId} is an approval, not a question: use ${approvalFlags}.`);
  }
  // A pick is itself a decision: beside --deny or --cancel it could only
  // contradict it, and some hosts read the pick first.
  if (!answerable && (optionArgs.length > 0 || flags.answersJson !== undefined)
    && (flags.decision === "decline" || flags.decision === "cancel")) {
    throw new Error(`Input ${shownId}: --option and --answers-json pick an answer; use --deny or --cancel on its own.`);
  }
  // Only a matched --option implies acceptance on newly supported cards.
  // Keep the legacy raw-map shorthand confined to nested approvals.
  const rawApproval = request?.kind === "approval" && questions.length > 0 && flags.answersJson !== undefined;
  let decision: AgentChatApprovalDecision;
  if (flags.decision) {
    decision = flags.decision;
  } else if (answerable || (cardOptions.length > 0 && (optionArgs.length > 0 || rawApproval))) {
    decision = "accept";
  } else {
    throw new Error(
      `Input ${shownId} is an approval (${oneLine(request?.title ?? request?.description ?? request?.kind ?? "")}): add ${approvalFlags}.`,
    );
  }

  const picksById: Record<string, string[]> = Object.create(null);
  const notesById: Record<string, string> = Object.create(null);
  let selection: string[] = [];
  const describeOptions = (options: readonly { label: string }[]): string =>
    options.map((option, index) => `${index + 1}) ${oneLine(option.label)}`).join(", ");
  const applyValue = (questionIndex: number, raw: string, mustMatch: boolean): void => {
    const question = questions[questionIndex];
    const options = !answerable ? cardOptions
      : question ? optionsForQuestion(request, question, questionIndex) : request?.options ?? [];
    const matched = matchPendingInputOption(raw, options);
    if (!question) {
      if (!matched) throw new Error(`"${raw}" matches no option. Options: ${describeOptions(options) || "(none)"}`);
      selection = [...selection, matched];
      return;
    }
    if (matched) {
      const picks = picksById[question.id] ?? [];
      // Keep every approval pick for the host's refusal-first chooser.
      picksById[question.id] = !answerable || question.multiSelect ? [...picks, matched] : [matched];
      return;
    }
    if (mustMatch || question.allowsFreeform === false) {
      throw new Error(`"${raw}" matches no option of question ${questionIndex + 1}. Options: ${describeOptions(options) || "(none)"}`);
    }
    notesById[question.id] = notesById[question.id] ? `${notesById[question.id]}, ${raw.trim()}` : raw.trim();
  };
  for (const option of optionArgs) applyValue(0, option, true);
  for (const spec of answerArgs) {
    const separator = spec.indexOf("=");
    if (separator <= 0) throw new Error(`--answer takes <question>=<value>, for example --answer 1=2. Got "${spec}".`);
    const key = spec.slice(0, separator).trim();
    const value = spec.slice(separator + 1);
    const questionIndex = /^\d+$/.test(key) ? Number(key) - 1 : questions.findIndex((question) => question.id === key);
    if (questionIndex < 0 || questionIndex >= Math.max(questions.length, 1)) {
      throw new Error(`--answer ${key}: input ${shownId} has ${questions.length} question(s); number them from 1 or use a question id.`);
    }
    applyValue(questionIndex, value, false);
  }
  if (!answerable && optionArgs.length && flags.answersJson && Object.hasOwn(flags.answersJson, questions[0]?.id ?? "selection")) {
    throw new Error(`Input ${shownId}: --answers-json cannot overwrite an approval picked with --option.`);
  }
  const answers: Record<string, string | string[]> = {
    ...buildAnswers(questions, picksById, notesById),
    ...(selection.length ? { selection: selection.length === 1 ? selection[0]! : selection } : {}),
    ...(flags.answersJson ?? {}),
  };
  const responseText = flags.text?.trim() ?? "";
  // A bare --text becomes the first question's answer, so it must be a
  // question that takes free text.
  const firstQuestion = questions[0];
  if (decision === "accept" && responseText && !Object.keys(answers).length && firstQuestion?.allowsFreeform === false) {
    const options = answerable ? optionsForQuestion(request, firstQuestion, 0) : cardOptions;
    throw new Error(`Question 1 takes an option, not free text. Pick one with --option. Options: ${describeOptions(options) || "(none)"}`);
  }
  return {
    itemId,
    decision,
    ...(Object.keys(answers).length ? { answers } : {}),
    ...(responseText ? { responseText } : {}),
    ...(request?.kind ? { kind: request.kind } : {}),
    ...(request?.title ? { title: request.title } : {}),
  };
}
