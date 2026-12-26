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
import { readRecord } from "../../../shared/guards";
import type { PendingInputQuestion, PendingInputRequest, PendingInputSource } from "../../../shared/types";

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length ? value.trim() : null;
}

function enumOptions(property: Record<string, unknown>): Array<{ label: string; value: string; description?: string }> {
  const directValues = Array.isArray(property.enum) ? property.enum : [];
  const directLabels = Array.isArray(property.enumNames) ? property.enumNames : [];
  if (directValues.length) {
    return directValues.flatMap((value, index) => {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return [];
      return [{
        label: readString(directLabels[index]) ?? String(value),
        value: String(value),
      }];
    });
  }

  const itemSchema = readRecord(property.items);
  const alternatives = Array.isArray(property.oneOf)
    ? property.oneOf
    : Array.isArray(itemSchema?.anyOf)
      ? itemSchema.anyOf
      : Array.isArray(itemSchema?.oneOf)
        ? itemSchema.oneOf
        : null;
  if (alternatives) {
    return alternatives.flatMap((entry) => {
      const option = readRecord(entry);
      const value = option?.const;
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return [];
      const description = readString(option?.description);
      return [{ label: readString(option?.title) ?? String(value), value: String(value), ...(description ? { description } : {}) }];
    });
  }

  const itemValues = Array.isArray(itemSchema?.enum) ? itemSchema.enum : [];
  return itemValues.flatMap((value) => (
    typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? [{ label: String(value), value: String(value) }]
      : []
  ));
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
  if (property?.type === "boolean") return value.toLowerCase() === "true";
  if (property?.type === "integer") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : value;
  }
  if (property?.type === "number") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : value;
  }
  if (property?.type === "object" || property?.type === "array") {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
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
  const content: Record<string, unknown> = {};
  // A field with an "Other" companion takes only its own option values; any
  // other answer is the person's own text, which belongs in the companion.
  const routeOther = (id: string, property: Record<string, unknown> | null, values: string[]): string[] => {
    const otherId = otherFieldOf.get(id);
    if (!otherId || !property) return values;
    const allowed = new Set(enumOptions(property).map((option) => option.value));
    const own = values.filter((value) => !allowed.has(value));
    if (own.length) content[otherId] = own.join(", ");
    return values.filter((value) => allowed.has(value));
  };
  for (const [id, propertyValue] of entries) {
    const raw = answers?.[id];
    const property = readRecord(propertyValue);
    if (property?.type === "array") {
      const values = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null;
      if (values) {
        const itemSchema = readRecord(property.items);
        const trimmed = values.map((value) => value.trim()).filter((value) => value.length > 0);
        content[id] = routeOther(id, property, trimmed).map((value) => coerceMcpElicitationValue(value, itemSchema));
      }
      continue;
    }
    if (otherFieldOf.has(id)) {
      // A pick and typed text arrive together (`[option, text]`): the text goes
      // to the companion and the pick stays, so neither is lost.
      const values = (Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [])
        .map((value) => value.trim())
        .filter((value) => value.length > 0);
      const kept = routeOther(id, property, values).at(-1);
      if (kept !== undefined) content[id] = coerceMcpElicitationValue(kept, property);
      continue;
    }
    const value = Array.isArray(raw) ? raw.at(-1) : raw;
    if (typeof value !== "string") continue;
    content[id] = coerceMcpElicitationValue(value, property);
  }
  if (entries.length === 1 && Object.keys(content).length === 0 && responseText?.trim()) {
    const [id, propertyValue] = entries[0]!;
    const property = readRecord(propertyValue);
    const [kept] = routeOther(id, property, [responseText.trim()]);
    if (kept !== undefined) content[id] = coerceMcpElicitationValue(kept, property);
  } else if (entries.length === 1 && responseText?.trim()) {
    // A pick in the answers and a typed note beside it (the iPhone card sends
    // them apart): the note is the field's "Other" text, so neither is lost.
    const [id] = entries[0]!;
    const otherId = otherFieldOf.get(id);
    if (otherId && content[otherId] === undefined) content[otherId] = responseText.trim();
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
  const schema = readRecord(input.requestedSchema);
  const formOptions = { foldOtherFields: input.foldOtherFields === true };
  const questions = !input.approvalOnly && isMcpElicitationFormMode(mode) ? mcpElicitationQuestions(schema, formOptions) : [];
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
