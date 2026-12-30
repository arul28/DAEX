/**
 * MCP elicitation, for every provider: an MCP server asks mid-call for a small
 * form (`mode: "form"`, a JSON Schema of flat fields) or for a link to be
 * opened (`mode: "url"`). Each provider hands DAEX the same request in its own
 * envelope (Claude `onElicitation`, Codex `mcpServer/elicitation/request`,
 * Copilot `onElicitationRequest`, Cursor `onMcpElicitation` (links only), ACP
 * `elicitation/create`). This module turns
 * it into the one DAEX card (`buildMcpElicitationCard`) and turns the card's
 * answer back into the MCP result (`mcpElicitationAnswer`).
 *
 * A form always waits for a person. Nothing here fills one in on anyone's
 * behalf: full-auto approves tools, not answers, and an automation run with
 * nobody behind it declines the card through the shared card path.
 *
 * A server's own choices are its form's fields: an enum such as
 * `approval_choice: ALLOW_ONCE | ALLOW_RESOURCE_ALWAYS | DENY_ONCE` becomes
 * a question offering exactly those options, under the server's labels, and the
 * picked value is what goes back, so "Always allow for this file" is the
 * server's own persistent grant.
 */
import { approvalAgentName, attachAgentCard, buildMcpElicitationAgentCard } from "../../../shared/agentCard";
import { AdeExpectedError } from "../../../shared/expectedError";
import { readRecord } from "../../../shared/guards";
import { ownQuestionValue, QUESTION_SKIPPED_FOR_REPLY_ANSWER } from "../../../shared/pendingInputAnswers";
import type { PendingInputQuestion, PendingInputRequest, PendingInputSource } from "../../../shared/types";

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

function enumChoices(property: Record<string, unknown>): Array<{ label: string; value: string | boolean | number; description?: string }> {
  const directValues = Array.isArray(property.enum) ? property.enum : [];
  const directLabels = Array.isArray(property.enumNames) ? property.enumNames : [];
  if (directValues.length) {
    return directValues.flatMap((value, index) => {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return [];
      return [{
        label: readString(directLabels[index]) ?? String(value),
        value,
      }];
    });
  }

  const itemSchema = readRecord(property.items);
  const alternatives = [property.oneOf, property.anyOf, itemSchema?.anyOf, itemSchema?.oneOf].find(Array.isArray);
  if (alternatives) {
    return alternatives.flatMap((entry) => {
      const option = readRecord(entry);
      const value = option?.const;
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return [];
      const description = readString(option?.description);
      return [{ label: readString(option?.title) ?? String(value), value, ...(description ? { description } : {}) }];
    });
  }

  const itemValues = Array.isArray(itemSchema?.enum) ? itemSchema.enum : [];
  return itemValues.flatMap((value) => (
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? [{ label: String(value), value }]
      : []
  ));
}

// Card values travel as strings. Retain the schema literals for delivery.
function enumOptions(property: Record<string, unknown>) {
  return enumChoices(property).map((option) => ({ ...option, value: String(option.value) }));
}

function mcpElicitationOffersPersist(meta: unknown, scope: "session" | "always"): boolean {
  const persist = readRecord(meta)?.persist;
  return persist === scope
    || (Array.isArray(persist) && persist.some((value) => value === scope));
}

/**
 * What an "allow for this session" answer sends back as `_meta.persist`.
 *
 * Codex offers the scopes it will honor in the request's `_meta.persist`.
 * Its MCP tool approvals offer both, `["session", "always"]`, and `"always"`
 * writes the approval into the user's config.toml for every future chat — far
 * more than a session-scoped answer asked for. So `"session"` wins whenever it
 * is offered. `"always"` is used only when it is the one scope on offer (the
 * Computer Use per-app prompt), because remembering nothing would make the
 * session-scoped button behave exactly like a one-time allow.
 */
export function mcpElicitationSessionPersistScope(...metas: unknown[]): "session" | "always" | null {
  if (metas.some((meta) => mcpElicitationOffersPersist(meta, "session"))) return "session";
  if (metas.some((meta) => mcpElicitationOffersPersist(meta, "always"))) return "always";
  return null;
}

/** The suffix of a field that holds the free-text "Other" answer to the field it names. */
const OTHER_FIELD_SUFFIX = "_other";

/** How a form is read. `foldOtherFields`: see `otherCompanionFields`. */
export type McpElicitationFormOptions = { foldOtherFields?: boolean };

function requiredFields(schema: Record<string, unknown> | null | undefined): Set<string> {
  return new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((value): value is string => typeof value === "string")
      : [],
  );
}

/**
 * Fields that are another field's free-text "Other": `q1_other` beside a
 * `q1` with options, in an ACP agent's own question form (Antigravity's
 * `ask_question`). Only when the caller asks (`foldOtherFields`): any other
 * server may give a field with that name its own meaning. A required field is
 * never folded. The card shows a companion as the free-text answer of `q1`,
 * not as a question of its own. Maps the companion's id to its field's id.
 */
function otherCompanionFields(
  schema: Record<string, unknown> | null | undefined,
  options: McpElicitationFormOptions,
): Map<string, string> {
  const companions = new Map<string, string>();
  const properties = readRecord(schema?.properties);
  if (!options.foldOtherFields || !properties) return companions;
  const required = requiredFields(schema);
  for (const [id, value] of Object.entries(properties)) {
    if (!id.endsWith(OTHER_FIELD_SUFFIX) || required.has(id) || readRecord(value)?.type !== "string") continue;
    const baseId = id.slice(0, -OTHER_FIELD_SUFFIX.length);
    const base = readRecord(properties[baseId]);
    if (base && enumOptions(base).length > 0) companions.set(id, baseId);
  }
  return companions;
}

export function mcpElicitationQuestions(
  schemaValue: unknown,
  formOptions: McpElicitationFormOptions = {},
): PendingInputQuestion[] {
  const schema = readRecord(schemaValue);
  const properties = readRecord(schema?.properties);
  if (!properties) return [];
  const required = requiredFields(schema);
  const companions = otherCompanionFields(schema, formOptions);
  const withOther = new Set(companions.values());
  return Object.entries(properties).flatMap(([id, propertyValue]) => {
    if (companions.has(id)) return [];
    const property = readRecord(propertyValue);
    if (!property) return [];
    const title = readString(property.title) ?? id;
    const description = readString(property.description);
    const propertyOptions = enumOptions(property);
    const options = propertyOptions.length
      ? propertyOptions
      : property.type === "boolean"
        ? [
            { label: "Yes", value: "true" },
            { label: "No", value: "false" },
          ]
        : null;
    return [{
      id,
      header: title,
      question: description ?? title,
      ...(options ? { options } : {}),
      ...(property.type === "array" ? { multiSelect: true } : {}),
      allowsFreeform: options == null || withOther.has(id),
      isSecret: property.format === "password",
      impact: required.has(id) ? "Required" : null,
    } satisfies PendingInputQuestion];
  });
}

function coerceMcpElicitationValue(value: string, property: Record<string, unknown> | null): unknown {
  const text = value.trim();
  if (property?.type === "boolean") {
    if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
    throw new AdeExpectedError("Choose Yes or No before submitting.", "user");
  }
  if (property?.type === "integer") {
    const parsed = Number(text);
    if (/^[+-]?\d+$/.test(text) && Number.isSafeInteger(parsed)) return parsed;
    throw new AdeExpectedError("Enter a whole number within the supported range.", "user");
  }
  if (property?.type === "number") {
    const parsed = Number(text);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text) && Number.isFinite(parsed)) return parsed;
    throw new AdeExpectedError("Enter a valid decimal number.", "user");
  }
  if (property?.type === "object" || property?.type === "array") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (property.type === "array" ? Array.isArray(parsed) : readRecord(parsed)) return parsed;
    } catch {
      // Parse errors may quote private input.
    }
    throw new AdeExpectedError("Enter a valid JSON value of the requested type.", "user");
  }
  return value;
}

// Keep exact option values and free text (including passwords). A placeholder
// from a lone reply is never a field value, even for an optional Other field.
function fieldValues(raw: string | string[] | null | undefined): string[] {
  if (raw == null) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  const present = values.filter((value) => {
    if (typeof value !== "string") throw new AdeExpectedError("Enter a valid answer for this field.", "user");
    return value.trim() !== "";
  });
  if (!present.some((value) => value.trim() === QUESTION_SKIPPED_FOR_REPLY_ANSWER)) return present;
  if (present.some((value) => value.trim() !== QUESTION_SKIPPED_FOR_REPLY_ANSWER)) {
    throw new AdeExpectedError("Answer the skipped question directly before submitting.", "user");
  }
  return [];
}

// A JSON array can contain native values. Only strings need text conversion.
function freeformArrayItem(item: unknown, schema: Record<string, unknown> | null): unknown {
  if (typeof item === "string") {
    if (!fieldValues(item).length) throw new AdeExpectedError("Provide a value for each item.", "user");
    return coerceMcpElicitationValue(item, schema);
  }
  const type = schema?.type;
  if (!type || (type === "integer" && Number.isSafeInteger(item))
    || (type === "number" && Number.isFinite(item))
    || (type === "boolean" && typeof item === "boolean")
    || (type === "object" && readRecord(item))
    || (type === "array" && Array.isArray(item))) return item;
  throw new AdeExpectedError("Enter a valid value of the requested type for each item.", "user");
}

export function mcpElicitationContent(
  schemaValue: Record<string, unknown> | null | undefined,
  answers: Record<string, string | string[]> | undefined,
  responseText: string | null | undefined,
  formOptions: McpElicitationFormOptions = {},
): Record<string, unknown> {
  const properties = readRecord(schemaValue?.properties) ?? {};
  const companions = otherCompanionFields(schemaValue, formOptions);
  const otherFieldOf = new Map([...companions].map(([otherId, baseId]) => [baseId, otherId]));
  const entries = Object.entries(properties).filter(([id]) => !companions.has(id));
  const content: Record<string, unknown> = Object.create(null);
  const [note] = entries.length === 1 ? fieldValues(responseText) : [];
  for (const [id, propertyValue] of entries) {
    const property = readRecord(propertyValue);
    if (!property) continue;
    const multiple = property.type === "array";
    const choices = enumChoices(property);
    const allowed = new Map(choices.map(({ value }) => [String(value), value]));
    const otherId = otherFieldOf.get(id);
    const raw = ownQuestionValue(answers, id);
    let values = fieldValues(raw);

    // A separate note can supply a lone freeform field or a folded Other answer.
    // It cannot supply a missing structured choice or replace a keyed answer.
    if (otherId) {
      const other = fieldValues(ownQuestionValue(answers, otherId));
      if (note && !values.includes(note) && !other.includes(note)) {
        if (raw === undefined && !other.length) values.push(note);
        else if (values.length || other.length) other.push(note);
      }
      other.push(...values.filter((value) => !allowed.has(value)));
      if (other.length) content[otherId] = other.join(", ");
      values = values.filter((value) => allowed.has(value));
    } else if (note && !values.includes(note)) {
      if (raw !== undefined || allowed.size || property.type === "boolean") {
        throw new AdeExpectedError("Answer the question directly without an additional note.", "user");
      }
      // Text-only clients can send a complete JSON array or one freeform item.
      if (multiple && note.trimStart().startsWith("[")) {
        const items = coerceMcpElicitationValue(note, property);
        if (!Array.isArray(items) || !items.length) continue;
        const itemSchema = readRecord(property.items);
        content[id] = items.map((item: unknown) => freeformArrayItem(item, itemSchema));
        continue;
      }
      values.push(note);
    }

    if (!values.length) continue;
    if (!multiple && values.length > 1) throw new AdeExpectedError("Provide only one answer for this field.", "user");
    if (allowed.size && values.some((value) => !allowed.has(value))) {
      throw new AdeExpectedError("Choose only the listed options for this field.", "user");
    }
    const valueSchema = multiple ? readRecord(property.items) : property;
    const convert = (value: string) => valueSchema?.type
      ? coerceMcpElicitationValue(value, valueSchema)
      : allowed.get(value) ?? value;
    content[id] = multiple ? values.map(convert) : convert(values[0]!);
  }
  for (const id of requiredFields(schemaValue)) {
    const otherId = otherFieldOf.get(id);
    if (content[id] === undefined && (!otherId || content[otherId] === undefined)) {
      throw new AdeExpectedError("Answer every required question before submitting.", "user");
    }
  }
  return content;
}

/** Modes whose `requestedSchema` is a form to fill (`openai/form` is Codex's alias). */
export function isMcpElicitationFormMode(mode: string | null | undefined): boolean {
  return mode === "form" || mode === "openai/form";
}

export type McpElicitationRequestInput = {
  source: PendingInputSource;
  /** The card's item id: unique per request, and what an answer carries back. */
  itemId: string;
  /** The provider's own request id, when it differs from `itemId`. */
  requestId?: string;
  serverName?: string | null;
  mode?: string | null;
  message?: string | null;
  url?: string | null;
  requestedSchema?: unknown;
  /** A header the server supplied (Claude reads MCP `_meta['anthropic/permissionDisplay']`). */
  title?: string | null;
  /** A short label for the server or tool, used in the default title. */
  displayName?: string | null;
  /**
   * The persistence scope the provider honours on an "Allow for this session"
   * answer (Codex `_meta.persist`). Null: the card offers no session choice,
   * and only the form's own fields can remember anything.
   */
  persistScope?: "session" | "always" | null;
  /** A provider's own approval riding the elicitation method: shown as allow/deny, never as a form. */
  approvalOnly?: boolean;
  /** An ACP agent's own question form: fold `qN_other` into `qN` (`otherCompanionFields`). */
  foldOtherFields?: boolean;
  /** More `providerMetadata` for the card (Codex's `approvalKind` and `toolName`). */
  metadata?: Record<string, unknown>;
  /** Cursor: an accept retries the tool at once, so the link card says to finish first. */
  retriesOnAccept?: boolean;
  /**
   * The server's own words for the card's descriptor, when `message` carries
   * provider text around them (Cursor adds the host and its retry note).
   */
  serverMessage?: string | null;
  turnId: string | null;
};

export type McpElicitationCard = {
  request: PendingInputRequest;
  /** The `approval_request` event's kind, description and detail. */
  ui: { kind: "tool_call"; description: string; detail: Record<string, unknown> };
  serverName: string;
  mode: string;
  url: string | null;
  schema: Record<string, unknown> | null;
  persistScope: "session" | "always" | null;
  foldOtherFields?: boolean;
};

/** The one DAEX card for an MCP server's elicitation, whichever provider carried it. */
export function buildMcpElicitationCard(input: McpElicitationRequestInput): McpElicitationCard {
  const serverName = readString(input.serverName) ?? "MCP server";
  const mode = readString(input.mode) ?? "form";
  const url = readString(input.url);
  // Link and tool approval requests have no form to validate, even when
  // the provider includes a schema in the envelope.
  const schema = !input.approvalOnly && isMcpElicitationFormMode(mode) ? readRecord(input.requestedSchema) : null;
  const formOptions = { foldOtherFields: input.foldOtherFields === true };
  const questions = mcpElicitationQuestions(schema, formOptions);
  const message = readString(input.message)
    ?? (mode === "url" ? `Open the ${serverName} authorization link?` : `${serverName} is requesting input.`);
  // A link the card cannot offer as a button (an app without one) is still readable in the text.
  const description = mode === "url" && url && !message.includes(url) ? `${message}\n\n${url}` : message;
  const label = readString(input.displayName) ?? serverName;
  const persistScope = input.persistScope ?? null;
  const detail: Record<string, unknown> = {
    serverName,
    mode,
    persistenceSupported: persistScope !== null,
    ...(url ? { url } : {}),
    ...input.metadata,
  };
  const toolName = readString(input.metadata?.toolName);
  const agentCard = buildMcpElicitationAgentCard({
    serverName,
    agentName: approvalAgentName(input.source),
    toolName,
    mode: !input.approvalOnly && mode === "url" && url ? "link" : questions.length ? "answer" : "approve",
    url,
    message: input.serverMessage !== undefined ? input.serverMessage : readString(input.message),
    persistScope,
    retriesOnAccept: input.retriesOnAccept === true,
  });
  return {
    request: {
      requestId: input.requestId ?? input.itemId,
      itemId: input.itemId,
      source: input.source,
      kind: questions.length ? "structured_question" : "approval",
      title: readString(input.title) ?? (questions.length ? `${label} needs your input` : `${label} permission`),
      description,
      questions,
      allowsFreeform: questions.some((question) => question.allowsFreeform === true),
      blocking: true,
      canProceedWithoutAnswer: false,
      providerMetadata: attachAgentCard({ providerMetadata: { mcpElicitation: true, ...detail } }, agentCard).providerMetadata,
      turnId: input.turnId,
    },
    ui: { kind: "tool_call", description, detail },
    serverName,
    mode,
    url,
    schema,
    persistScope,
    ...(formOptions.foldOtherFields ? { foldOtherFields: true } : {}),
  };
}

export type McpElicitationAnswer =
  | {
      action: "accept";
      /** The form's values; absent for a link or a plain approval. */
      content?: Record<string, unknown>;
      /** Set when the person allowed it for the session and the provider honours a scope. */
      persist?: "session" | "always";
    }
  | { action: "decline" }
  | { action: "cancel" };

/**
 * The MCP result for a card's answer. Decline is the person's no; anything
 * that is not an answer (a cancel, a timeout, the turn ending) is a cancel,
 * so the server can tell "refused" from "nobody answered".
 */
export function mcpElicitationAnswer(
  card: Pick<McpElicitationCard, "mode" | "schema" | "persistScope" | "foldOtherFields">,
  response: {
    decision?: string | null;
    answers?: Record<string, string | string[]>;
    responseText?: string | null;
    timedOut?: boolean;
  },
): McpElicitationAnswer {
  if (response.timedOut) return { action: "cancel" };
  if (response.decision === "cancel") return { action: "cancel" };
  // Only a yes is a yes: a decline, or anything unrecognized, fails closed.
  if (response.decision !== "accept" && response.decision !== "accept_for_session") return { action: "decline" };
  const persist = response.decision === "accept_for_session" && card.persistScope ? card.persistScope : undefined;
  if (!isMcpElicitationFormMode(card.mode)) return { action: "accept", ...(persist ? { persist } : {}) };
  return {
    action: "accept",
    content: mcpElicitationContent(card.schema, response.answers, response.responseText, { foldOtherFields: card.foldOtherFields === true }),
    ...(persist ? { persist } : {}),
  };
}
