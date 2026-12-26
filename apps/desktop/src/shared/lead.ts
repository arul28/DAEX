/**
 * DAEX Leads: full-power coordinating Work chats with an interactive
 * `open-bot-avatar` identity, tucked managed lanes, quiet background wakes,
 * and milestone-aware child reporting.
 *
 * Pure module — runs in desktop main, renderer, web client, and ade-cli with
 * zero runtime dependencies.
 */

import { AdeExpectedError } from "./expectedError";
import { LEAD_AVATAR_CATALOG, fallbackLeadAvatarPreset, stableSeedHash } from "./leadAvatarCatalog";

export {
  DEFAULT_LEAD_DRAFT_AVATAR,
  LEAD_AVATAR_CATALOG,
  LEAD_AVATAR_JEV_MAX_CHARS,
  LEAD_AVATAR_PRESETS,
  buildLeadAvatarJevQuestion,
  fallbackLeadAvatarPreset,
  matchLeadPresetLocally,
  resolveLeadAvatarJevChoice,
  type LeadAvatarCatalogCategory,
  type LeadAvatarCatalogItem,
} from "./leadAvatarCatalog";

const SESSION_LEAD_SCHEMA_VERSION = 1 as const;

/** Minimum number of managed cross-lane children before offering the one-click Lead promotion card. */
export const LEAD_PROMOTION_MANAGED_THRESHOLD = 3;

/** Longest avatar description that is stored or drawn from. */
export const LEAD_AVATAR_PROMPT_MAX_CHARS = 200;

const LEAD_AVATAR_MATERIALS = ["flat", "fluffy", "glass"] as const;
export type LeadAvatarMaterial = (typeof LEAD_AVATAR_MATERIALS)[number];

export type LeadChildReportMode = "on_milestone" | "immediate";

/**
 * `open-bot-avatar` v1 geometry contract.
 * Coordinates live in a fixed `0 0 100 100` viewBox; `body.path` is one
 * monochrome SVG path using only `M L H V C S Q T A Z` commands.
 */
export type LeadAvatarSpec = {
  version: 1;
  id: string;
  name: string;
  body: {
    path: string;
  };
  eyes: {
    x: number;
    y: number;
    spacing: number;
    scale: number;
  };
};

export type LeadAvatarConfig = {
  /** Validated `open-bot-avatar` v1 geometry. Null falls back to a deterministic preset. */
  definition: LeadAvatarSpec | null;
  /** CSS hex body color (e.g. `#ff6a1a`). */
  color: string;
  /** Optional eye color override (CSS hex). */
  eyeColor?: string | null;
  /** Surface finish: `flat`, `fluffy`, or `glass`. */
  material: LeadAvatarMaterial;
  /** Optional description prompt used to generate this avatar. */
  prompt?: string | null;
  /** True while the helper model is currently generating/regenerating the avatar. */
  generating?: boolean;
  /** ISO timestamp of the automatic avatar upgrade, which runs once per Lead. */
  autoUpgradedAt?: string | null;
  /** True once the user picked or edited this avatar; automatic upgrades then leave it alone. */
  manuallyCustomized?: boolean;
};

export type SessionLeadConfig = {
  v: 1;
  /** ISO timestamp when this session became a Lead. */
  promotedAt: string;
  /** Interactive `open-bot-avatar` configuration. */
  avatar: LeadAvatarConfig;
  /**
   * When true (default), relayed/background wakes (child completions, PR
   * watches, scheduled wakes) run in quiet intercom mode: internal coordination
   * prose and tool calls fold into a compact activity row, and only explicit
   * user updates (`update_user`) or questions/cards surface as chat bubbles.
   * Direct user messages always receive normal replies.
   */
  quietBackgroundWakes: boolean;
  /**
   * Default reporting policy for managed children of this Lead:
   * - `on_milestone` (default): intermediate turns where the child still has an
   *   active continuation (PR watch, scheduled wake, running background job) stay
   *   quiet automatically unless the child explicitly alerts the Lead.
   * - `immediate`: every child turn end wakes the Lead (still burst-coalesced).
   */
  childReportMode: LeadChildReportMode;
};

type LeadColorPreset = {
  id: string;
  label: string;
  hex: string;
  eyeColor?: string;
};

/** Vibrant Grok-style palette curated for both dark and light themes. */
export const LEAD_AVATAR_COLOR_PALETTE: readonly LeadColorPreset[] = [
  { id: "tangerine", label: "Tangerine", hex: "#ff6a1a" },
  { id: "mint", label: "Mint", hex: "#3ecf8e" },
  { id: "sky", label: "Sky", hex: "#38bdf8" },
  { id: "violet", label: "Violet", hex: "#8b5cf6" },
  { id: "coral", label: "Coral", hex: "#ff5470" },
  { id: "amber", label: "Amber", hex: "#f59e0b" },
  { id: "teal", label: "Teal", hex: "#14b8a6" },
  { id: "indigo", label: "Indigo", hex: "#6366f1" },
  { id: "snow", label: "Snow", hex: "#f1f5f9", eyeColor: "#151515" },
  { id: "cocoa", label: "Cocoa", hex: "#a47148" },
] as const;

const DEFAULT_LEAD_AVATAR_MATERIAL: LeadAvatarMaterial = "fluffy";
export const DEFAULT_LEAD_AVATAR_COLOR = "#ff6a1a";
export const DEFAULT_LEAD_AVATAR_EYE_COLOR = "#151515";

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const AVATAR_ID_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const SAFE_SVG_PATH_RE = /^[MLHVCSQTAZmlhvcsqtaz0-9.,+\-\s]+$/;
const SVG_PATH_COMMAND_RE = /[MLHVCSQTAZmlhvcsqtaz]/g;

type LeadAvatarValidationResult =
  | { ok: true; value: LeadAvatarSpec }
  | { ok: false; errors: string[] };

/**
 * Pure-TS validator matching the `open-bot-avatar` v1 contract.
 * Keeps invalid or unsafe paths out of persisted session metadata across main,
 * renderer, web client, CLI, and iOS.
 */
export function validateLeadAvatarSpec(raw: unknown): LeadAvatarValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["Avatar definition must be an object."] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    errors.push("version must be 1.");
  }
  const idRaw = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
  const normalizedId = idRaw.replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (!normalizedId || !AVATAR_ID_SLUG_RE.test(normalizedId)) {
    errors.push("id must be a 1-40 character lowercase slug.");
  }
  const name = typeof obj.name === "string" ? obj.name.trim().slice(0, 40) : "";
  if (!name) {
    errors.push("name must be a non-empty string.");
  }

  const body = obj.body && typeof obj.body === "object" && !Array.isArray(obj.body)
    ? (obj.body as Record<string, unknown>)
    : null;
  const path = typeof body?.path === "string" ? body.path.trim() : "";
  if (!path) {
    errors.push("body.path is required.");
  } else {
    if (path.length > 6000) errors.push("body.path exceeds 6000 characters.");
    if (!SAFE_SVG_PATH_RE.test(path)) errors.push("body.path contains unsupported characters.");
    if (!/^[Mm]/.test(path)) errors.push("body.path must start with M/m.");
    const commands = path.match(SVG_PATH_COMMAND_RE) ?? [];
    if (commands.length < 2) errors.push("body.path must contain at least 2 commands.");
    if (commands.length > 400) errors.push("body.path exceeds 400 commands.");
  }

  const eyes = obj.eyes && typeof obj.eyes === "object" && !Array.isArray(obj.eyes)
    ? (obj.eyes as Record<string, unknown>)
    : null;
  const x = typeof eyes?.x === "number" && Number.isFinite(eyes.x) ? eyes.x : NaN;
  const y = typeof eyes?.y === "number" && Number.isFinite(eyes.y) ? eyes.y : NaN;
  const spacing = typeof eyes?.spacing === "number" && Number.isFinite(eyes.spacing) ? eyes.spacing : NaN;
  const scale = typeof eyes?.scale === "number" && Number.isFinite(eyes.scale) ? eyes.scale : NaN;

  if (!Number.isFinite(x) || x < 6 || x > 94) errors.push("eyes.x must be in 6..94.");
  if (!Number.isFinite(y) || y < 6 || y > 94) errors.push("eyes.y must be in 6..94.");
  if (!Number.isFinite(scale) || scale < 0.6 || scale > 1.8) errors.push("eyes.scale must be in 0.6..1.8.");
  if (!Number.isFinite(spacing) || spacing < 7 * (Number.isFinite(scale) ? scale : 1) || spacing > 60) {
    errors.push("eyes.spacing must be >= 7 * scale and <= 60.");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      version: 1,
      id: normalizedId,
      name,
      body: { path },
      eyes: {
        x: Math.round(x * 100) / 100,
        y: Math.round(y * 100) / 100,
        spacing: Math.round(spacing * 100) / 100,
        scale: Math.round(scale * 100) / 100,
      },
    },
  };
}

export function normalizeLeadHexColor(value: unknown, fallback = DEFAULT_LEAD_AVATAR_COLOR): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : fallback;
}

export function normalizeLeadAvatarMaterial(value: unknown): LeadAvatarMaterial {
  return LEAD_AVATAR_MATERIALS.find((material) => material === value) ?? DEFAULT_LEAD_AVATAR_MATERIAL;
}

function normalizeLeadChildReportMode(value: unknown): LeadChildReportMode {
  return value === "immediate" ? "immediate" : "on_milestone";
}

/** Deterministic palette entry for a Lead id or title. */
function defaultLeadColorPreset(seed = "lead"): LeadColorPreset {
  const index = stableSeedHash(`color:${seed || "lead"}`) % LEAD_AVATAR_COLOR_PALETTE.length;
  return LEAD_AVATAR_COLOR_PALETTE[index]!;
}

/** Build a fresh default Lead configuration for promotion or new Lead launch. */
export function createDefaultLeadConfig(options?: {
  seed?: string;
  promotedAt?: string;
  generating?: boolean;
  color?: string;
  material?: LeadAvatarMaterial;
  definition?: LeadAvatarSpec | null;
  prompt?: string | null;
  quietBackgroundWakes?: boolean;
  childReportMode?: LeadChildReportMode;
}): SessionLeadConfig {
  const seed = options?.seed?.trim() || "lead";
  const colorPreset = defaultLeadColorPreset(seed);
  const definition = options?.definition !== undefined
    ? options.definition
    : fallbackLeadAvatarPreset(seed);
  const color = normalizeLeadHexColor(options?.color, colorPreset.hex);
  return {
    v: SESSION_LEAD_SCHEMA_VERSION,
    promotedAt: options?.promotedAt ?? new Date().toISOString(),
    avatar: {
      definition,
      color,
      ...(colorPreset.eyeColor ? { eyeColor: colorPreset.eyeColor } : {}),
      material: normalizeLeadAvatarMaterial(options?.material),
      ...(options?.prompt ? { prompt: options.prompt.trim().slice(0, LEAD_AVATAR_PROMPT_MAX_CHARS) } : {}),
      ...(options?.generating ? { generating: true } : {}),
    },
    quietBackgroundWakes: options?.quietBackgroundWakes ?? true,
    childReportMode: normalizeLeadChildReportMode(options?.childReportMode),
  };
}

/** Normalize a raw Lead config object (lenient on optional fields; returns null if unusable). */
export function normalizeSessionLeadConfig(raw: unknown): SessionLeadConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== undefined && obj.v !== 1) return null;

  const promotedAt = typeof obj.promotedAt === "string" && obj.promotedAt.trim().length > 0
    ? obj.promotedAt.trim()
    : new Date().toISOString();

  const rawAvatar = obj.avatar && typeof obj.avatar === "object" && !Array.isArray(obj.avatar)
    ? (obj.avatar as Record<string, unknown>)
    : {};

  let definition: LeadAvatarSpec | null = null;
  if (rawAvatar.definition != null) {
    const validated = validateLeadAvatarSpec(rawAvatar.definition);
    if (validated.ok) definition = validated.value;
  }

  const color = normalizeLeadHexColor(rawAvatar.color, DEFAULT_LEAD_AVATAR_COLOR);
  const eyeColor = typeof rawAvatar.eyeColor === "string" && SAFE_HEX_COLOR_RE.test(rawAvatar.eyeColor.trim())
    ? rawAvatar.eyeColor.trim().toLowerCase()
    : null;
  const material = normalizeLeadAvatarMaterial(rawAvatar.material);
  const prompt = typeof rawAvatar.prompt === "string" && rawAvatar.prompt.trim().length > 0
    ? rawAvatar.prompt.trim().slice(0, LEAD_AVATAR_PROMPT_MAX_CHARS)
    : null;
  const generating = rawAvatar.generating === true;
  const autoUpgradedAt = typeof rawAvatar.autoUpgradedAt === "string" && Number.isFinite(Date.parse(rawAvatar.autoUpgradedAt))
    ? rawAvatar.autoUpgradedAt.trim()
    : null;

  return {
    v: SESSION_LEAD_SCHEMA_VERSION,
    promotedAt,
    avatar: {
      definition,
      color,
      ...(eyeColor ? { eyeColor } : {}),
      material,
      ...(prompt ? { prompt } : {}),
      ...(generating ? { generating: true } : {}),
      ...(autoUpgradedAt ? { autoUpgradedAt } : {}),
      ...(rawAvatar.manuallyCustomized === true ? { manuallyCustomized: true } : {}),
    },
    quietBackgroundWakes: obj.quietBackgroundWakes !== false,
    childReportMode: normalizeLeadChildReportMode(obj.childReportMode),
  };
}

export type SetSessionLeadArgs = {
  sessionId: string;
  /** The new Lead configuration, or null to demote. */
  lead: SessionLeadConfig | null;
  generateAvatar?: boolean;
  avatarPrompt?: string | null;
  /** An agent asks (the action server says so): refused when the chat is a Lead by the time of the write. */
  byAgent?: boolean;
};

/** What an agent hears that asks to make a Lead of one. */
export const ALREADY_LEAD_REFUSAL = "This chat is already a Lead. Only the user changes its settings.";

export type GenerateLeadAvatarArgs = {
  sessionId: string;
  /** Left out, the avatar's stored prompt stands; null draws from the conversation. */
  prompt?: string | null;
  color?: string | null;
  material?: LeadAvatarMaterial | null;
};

function invalidLeadArgs(message: string): AdeExpectedError {
  return new AdeExpectedError(message, "user");
}

function readLeadArgsRecord(raw: unknown): Record<string, unknown> & { sessionId: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidLeadArgs("Lead arguments must be an object.");
  const record = raw as Record<string, unknown>;
  const sessionId = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  if (!sessionId) throw invalidLeadArgs("sessionId is required.");
  return { ...record, sessionId };
}

/** Undefined stays undefined (the caller left it out); null and blank text are null. */
function readOptionalLeadText(value: unknown, field: string): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string") throw invalidLeadArgs(`${field} must be text or null.`);
  return value.trim() || null;
}

/**
 * Untrusted `setLead` arguments, checked the same way by the action registry,
 * IPC and sync. Only an explicit `lead: null` demotes. `clearLead: true` says
 * the same for clients whose encoder drops nulls (iOS). A missing or malformed
 * `lead` throws, so a bad payload never demotes a Lead.
 */
export function parseSetSessionLeadArgs(raw: unknown): SetSessionLeadArgs {
  const record = readLeadArgsRecord(raw);
  const demote = record.lead === null || (record.lead === undefined && record.clearLead === true);
  const lead = demote ? null : normalizeSessionLeadConfig(record.lead);
  if (!demote && !lead) throw invalidLeadArgs("lead must be a valid Lead configuration or null.");
  const generateAvatar = record.generateAvatar ?? undefined;
  if (generateAvatar !== undefined && typeof generateAvatar !== "boolean") {
    throw invalidLeadArgs("generateAvatar must be true or false.");
  }
  const avatarPrompt = readOptionalLeadText(record.avatarPrompt, "avatarPrompt");
  return {
    sessionId: record.sessionId,
    lead,
    ...(generateAvatar !== undefined ? { generateAvatar } : {}),
    ...(record.byAgent === true ? { byAgent: true } : {}),
    ...(avatarPrompt !== undefined ? { avatarPrompt: avatarPrompt?.slice(0, LEAD_AVATAR_PROMPT_MAX_CHARS) ?? null } : {}),
  };
}

/** Untrusted `generateLeadAvatar` arguments, checked the same way by the action registry, IPC and sync. */
export function parseGenerateLeadAvatarArgs(raw: unknown): GenerateLeadAvatarArgs {
  const record = readLeadArgsRecord(raw);
  const prompt = readOptionalLeadText(record.prompt, "prompt");
  const color = readOptionalLeadText(record.color, "color");
  if (color && !SAFE_HEX_COLOR_RE.test(color)) throw invalidLeadArgs("color must be a hex color such as #ff6a1a.");
  const material = record.material === undefined || record.material === null
    ? record.material
    : LEAD_AVATAR_MATERIALS.find((known) => known === record.material);
  if (material === undefined && record.material !== undefined) {
    throw invalidLeadArgs(`material must be one of: ${LEAD_AVATAR_MATERIALS.join(", ")}.`);
  }
  return {
    sessionId: record.sessionId,
    ...(prompt !== undefined ? { prompt: prompt?.slice(0, LEAD_AVATAR_PROMPT_MAX_CHARS) ?? null } : {}),
    ...(color !== undefined ? { color: color?.toLowerCase() ?? null } : {}),
    ...(material !== undefined ? { material } : {}),
  };
}

/**
 * The Lead role as it leaves this machine for the account: its texts without
 * secrets, and never as "drawing": only this machine knows when that ends.
 */
export function redactedSessionLead(lead: SessionLeadConfig | null | undefined, redact: (text: string) => string): SessionLeadConfig | null {
  if (!lead) return null;
  const { generating: _generating, definition, prompt, ...look } = lead.avatar;
  return normalizeSessionLeadConfig({
    ...lead,
    avatar: {
      ...look,
      definition: definition ? { ...definition, name: redact(definition.name) } : null,
      ...(prompt ? { prompt: redact(prompt) } : {}),
    },
  });
}

export function parseSessionLeadConfigJson(raw: string | null | undefined): SessionLeadConfig | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return normalizeSessionLeadConfig(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function serializeSessionLeadConfig(lead: SessionLeadConfig | null | undefined): string | null {
  if (!lead) return null;
  const normalized = normalizeSessionLeadConfig(lead);
  return normalized ? JSON.stringify(normalized) : null;
}

export function isLeadSession(session: { lead?: SessionLeadConfig | null } | null | undefined): boolean {
  return Boolean(session?.lead);
}

/** Why a Lead can't be settled or snoozed, in one sentence. */
export const LEAD_STAYS_OPEN_MESSAGE = "A Lead can't be settled or snoozed. Archive or delete it when it is done.";

/** The settle and snooze a row shows. A Lead has neither, also when an older computer still says so. */
export function withoutLeadSettleAndSnooze<T extends {
  lead?: unknown;
  settledAt?: string | null;
  settleOverride?: string | null;
  snoozedUntil?: string | null;
  snoozedAt?: string | null;
  wokeAt?: string | null;
  wokeReason?: string | null;
}>(session: T): T {
  if (!session.lead) return session;
  if (!session.settledAt && session.settleOverride !== "settled" && !session.snoozedUntil && !session.wokeAt) return session;
  return {
    ...session,
    settledAt: null,
    settleOverride: session.settleOverride === "settled" ? null : session.settleOverride,
    snoozedUntil: null,
    snoozedAt: null,
    wokeAt: null,
    wokeReason: null,
  };
}

/**
 * The Lead an agent makes, of its own chat or of one it starts: a look from the
 * catalog, and no drawing owed later, so it spends no helper turn. The role is
 * all it says: how reports and background wakes reach a Lead stays the default.
 * What the chat may do is held to its maker like any chat's.
 */
export function leadMadeByAgent(raw: unknown): SessionLeadConfig | null {
  const lead = normalizeSessionLeadConfig(raw);
  if (!lead) return null;
  const { definition, color, eyeColor, material, autoUpgradedAt } = lead.avatar;
  return {
    ...createDefaultLeadConfig({ promotedAt: lead.promotedAt }),
    avatar: {
      definition: LEAD_AVATAR_CATALOG.find((item) => item.spec.id === definition?.id)?.spec
        ?? fallbackLeadAvatarPreset(lead.promotedAt),
      color,
      ...(eyeColor ? { eyeColor } : {}),
      material,
      autoUpgradedAt: autoUpgradedAt ?? new Date().toISOString(),
    },
  };
}

/** An automation's own chat, whoever saved its rule: only a person makes a Lead of it. An ordinary chat that it starts is none. */
export function isAutomationChat(chat: { surface?: unknown; automationRunId?: unknown } | null | undefined): boolean {
  return chat?.surface === "automation" || Boolean(chat?.automationRunId);
}

/** Create args whose `lead` is an agent's to ask for (`leadMadeByAgent`); an unusable one, or one for an automation's chat, is dropped. */
export function withAgentMadeLead<T extends { lead?: unknown; surface?: unknown; automationRunId?: unknown }>(create: T): Omit<T, "lead"> & { lead?: SessionLeadConfig } {
  const { lead: raw, ...rest } = create;
  const lead = raw == null || isAutomationChat(create) ? null : leadMadeByAgent(raw);
  return lead ? { ...rest, lead } : rest;
}

/** Returns a shallow copy of `create` with any `lead` property stripped. */
export function withoutLeadConfig<T extends { lead?: unknown }>(create: T): Omit<T, "lead"> {
  const { lead: _lead, ...rest } = create;
  return rest;
}

/**
 * Resolve the effective `LeadAvatarSpec` to draw for a Lead (falls back
 * deterministically to a built-in preset when `definition` is absent).
 */
export function resolveLeadAvatarSpec(
  lead: SessionLeadConfig | null | undefined,
  seed?: string,
): LeadAvatarSpec {
  return lead?.avatar?.definition ?? fallbackLeadAvatarPreset(seed || lead?.promotedAt || "lead");
}

/** Every JSON value an LLM response may hold: the whole text, then its outermost `{…}` (fences and prose dropped). */
function parseModelJsonCandidates(text: string): unknown[] {
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  const candidates = new Set([stripped]);
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.add(stripped.slice(firstBrace, lastBrace + 1));
  const parsed: unknown[] = [];
  for (const candidate of candidates) {
    try {
      parsed.push(JSON.parse(candidate));
    } catch {
      // try next candidate
    }
  }
  return parsed;
}

/**
 * The `open-bot-avatar` v1 spec in an LLM response (raw JSON, fenced or in
 * prose). Extra keys such as a top-level `color` are dropped from the spec.
 */
export function extractLeadAvatarSpecFromModelText(text: string): LeadAvatarValidationResult {
  if (!text.trim()) return { ok: false, errors: ["Empty avatar model response."] };
  for (const parsed of parseModelJsonCandidates(text)) {
    const checked = validateLeadAvatarSpec(parsed);
    if (checked.ok) return checked;
  }
  return { ok: false, errors: ["Could not parse a valid open-bot-avatar v1 JSON definition."] };
}

/** The optional top-level `"color":"#hex"` beside the spec, or null when absent or not a hex color. */
export function extractLeadAvatarColorFromModelText(text: string): string | null {
  for (const parsed of parseModelJsonCandidates(text)) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const color = normalizeLeadHexColor((parsed as Record<string, unknown>).color, "");
    if (color) return color;
  }
  return null;
}
