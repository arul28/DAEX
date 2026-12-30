import {
  APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY,
  APPLE_PLAN_PREF_SLOTS,
  isApplePlanPrefSlot,
  isAppleSpendConsentResource,
  type ApplePlanPrefSlot,
  type ApplePlanPrefSource,
  type ApplePlanPreference,
  type ApplePlanPreferencesResult,
  type ApplePlanWriterKind,
  type AppleSpendConsent,
  type AppleSpendConsentResource,
} from "../../../shared/applePlan";

/**
 * Synced human-only preferences and separate spend-consent records for
 * `daex apple plan`.
 *
 * Precedence for route selection:
 *   chat override (`devices use`) > lane default > project default > resolver default
 *
 * Security & CRR integrity guarantees:
 * - Only human-initiated writers (`plan-ask-card`, `question-card`,
 *   `device-picker`, `settings`) may mutate preferences or spend consents. Missing/invalid
 *   writers or `agentCaller: true` are strictly refused here in addition to the
 *   RPC / actionPolicy `ADE_ACTION_USER_ONLY` gate.
 * - Both CRR tables pack their mutable fields into a single atomic JSON column
 *   (`entry_json` / `grant_json`) so cr-sqlite column-level LWW merges can
 *   NEVER combine one replica's higher spend cap with another replica's later
 *   expiry or tear a preference value from its display label.
 * - Unknown daily usage (`usedMinutesToday == null`) NEVER satisfies a daily
 *   minute cap: `withinCap` requires concrete measured daily usage below cap.
 */

export type ApplePlanPrefsDb = {
  run(sql: string, params?: unknown[]): unknown;
  get(sql: string, params?: unknown[]): Record<string, unknown> | null | undefined;
  all(sql: string, params?: unknown[]): Record<string, unknown>[];
};

type PrefRow = {
  project_id: string;
  lane_scope: string;
  slot: string;
  entry_json: string;
};

type SpendConsentRow = {
  project_id: string;
  lane_scope: string;
  resource: string;
  grant_json: string;
};

type AtomicPrefPayload = {
  value: string;
  label: string | null;
  /** A remembered paid choice's price (`applePlanPriceKey`), in the same atomic JSON as its value. */
  price?: string | null;
  updatedAt: string;
  updatedBy: ApplePlanWriterKind;
};

type AtomicSpendGrantPayload = {
  capMinutesPerDay: number;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  grantedBy: ApplePlanWriterKind;
};

const VALID_WRITERS: ReadonlySet<string> = new Set<ApplePlanWriterKind>([
  "plan-ask-card",
  "question-card",
  "device-picker",
  "settings",
]);

export function parseHumanWriterKind(raw: unknown): ApplePlanWriterKind | null {
  return typeof raw === "string" && VALID_WRITERS.has(raw) ? (raw as ApplePlanWriterKind) : null;
}

export class ApplePlanPreferenceWriteDeniedError extends Error {
  readonly code = "agent_pref_write_denied";

  constructor(message = "Only a person (via a question card, the Apple device picker or Settings) can save Apple routing preferences or spend consent.") {
    super(message);
    this.name = "ApplePlanPreferenceWriteDeniedError";
  }
}

export type ApplePlanPrefWriteAuth = {
  writer: ApplePlanWriterKind | null | undefined;
  agentCaller?: boolean;
};

function assertHumanWriter(auth: ApplePlanPrefWriteAuth | null | undefined): ApplePlanWriterKind {
  const writer = parseHumanWriterKind(auth?.writer);
  if (!auth || auth.agentCaller === true || !writer) {
    throw new ApplePlanPreferenceWriteDeniedError();
  }
  return writer;
}

function laneScopeOf(laneId: string | null | undefined): string {
  return typeof laneId === "string" ? laneId.trim() : "";
}

/** Slots kept per project only: a lane id is ignored for them. */
const PROJECT_ONLY_SLOTS: ReadonlySet<ApplePlanPrefSlot> = new Set<ApplePlanPrefSlot>(["sim_model"]);

/** Where a preference for `slot` is kept: the lane's scope, or the project's ("") for a project-only slot. */
function laneScopeFor(slot: ApplePlanPrefSlot, laneId: string | null | undefined): string {
  return PROJECT_ONLY_SLOTS.has(slot) ? "" : laneScopeOf(laneId);
}

function normalizeProjectId(projectId: string | null | undefined): string {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  return trimmed || "default";
}

function rowToPreference(row: PrefRow): ApplePlanPreference | null {
  if (!isApplePlanPrefSlot(row.slot) || typeof row.entry_json !== "string" || !row.entry_json.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.entry_json) as Partial<AtomicPrefPayload>;
    const value = typeof parsed.value === "string" ? parsed.value.trim() : "";
    const writer = parseHumanWriterKind(parsed.updatedBy);
    if (!value || !writer) return null;
    return {
      projectId: row.project_id,
      laneId: row.lane_scope || null,
      slot: row.slot,
      value,
      label: typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : null,
      price: typeof parsed.price === "string" && parsed.price.trim() ? parsed.price.trim() : null,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      updatedBy: writer,
    };
  } catch {
    return null;
  }
}

function rowToSpendConsent(row: SpendConsentRow): AppleSpendConsent | null {
  if (!isAppleSpendConsentResource(row.resource) || typeof row.grant_json !== "string" || !row.grant_json.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.grant_json) as Partial<AtomicSpendGrantPayload>;
    const writer = parseHumanWriterKind(parsed.grantedBy);
    const cap = Number(parsed.capMinutesPerDay);
    if (!writer || !Number.isFinite(cap) || cap < 1) return null;
    return {
      projectId: row.project_id,
      laneId: row.lane_scope || null,
      resource: row.resource,
      capMinutesPerDay: Math.min(24 * 60, Math.round(cap)),
      expiresAt: typeof parsed.expiresAt === "string" && parsed.expiresAt.trim() ? parsed.expiresAt : null,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      grantedBy: writer,
    };
  } catch {
    return null;
  }
}

export type EvaluatedSpendConsent = {
  active: boolean;
  consent: AppleSpendConsent | null;
  scope: "lane" | "project" | null;
  expired: boolean;
  withinCap: boolean;
  usedMinutesToday: number | null;
};

export function createApplePlanPrefsStore(deps: {
  db: ApplePlanPrefsDb | null;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());

  const readScope = (
    projectId: string,
    laneScope: string,
  ): Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>> => {
    if (!deps.db) return {};
    const rows = deps.db.all(
      "select project_id, lane_scope, slot, entry_json from apple_plan_preferences where project_id = ? and lane_scope = ?",
      [projectId, laneScope],
    ) as unknown as PrefRow[];
    const out: Partial<Record<ApplePlanPrefSlot, ApplePlanPreference>> = {};
    for (const row of rows) {
      const pref = rowToPreference(row);
      if (pref && pref.value.trim()) out[pref.slot] = pref;
    }
    return out;
  };

  const getPreferences = (input: {
    projectId?: string | null;
    laneId?: string | null;
    chatIosOverride?: string | null;
  }): Omit<ApplePlanPreferencesResult, "slots"> => {
    const projectId = normalizeProjectId(input.projectId);
    const laneScope = laneScopeOf(input.laneId);
    const projectDefaults = readScope(projectId, "");
    const laneDefaults = laneScope ? readScope(projectId, laneScope) : {};
    const resolved: Partial<Record<ApplePlanPrefSlot, { value: string; source: ApplePlanPrefSource; label: string | null; price?: string | null; at?: string | null }>> = {};

    const chatIos = typeof input.chatIosOverride === "string" && input.chatIosOverride.trim()
      ? input.chatIosOverride.trim()
      : null;

    for (const slot of APPLE_PLAN_PREF_SLOTS) {
      if (slot === "sim_target" && chatIos) {
        resolved[slot] = { value: chatIos, source: "chat-override", label: null };
        continue;
      }
      const lanePref = laneDefaults[slot];
      if (lanePref) {
        resolved[slot] = { value: lanePref.value, source: "lane-default", label: lanePref.label, ...(lanePref.price ? { price: lanePref.price } : {}) };
        continue;
      }
      const projPref = projectDefaults[slot];
      if (projPref) {
        resolved[slot] = { value: projPref.value, source: "project-default", label: projPref.label, ...(projPref.price ? { price: projPref.price } : {}) };
      }
    }

    return { laneDefaults, projectDefaults, resolved };
  };

  const setPreference = (
    input: {
      projectId?: string | null;
      laneId?: string | null;
      slot: ApplePlanPrefSlot;
      value: string;
      label?: string | null;
      /** The price the person agreed to, for a remembered paid choice. */
      price?: string | null;
    },
    auth: ApplePlanPrefWriteAuth,
  ): ApplePlanPreference => {
    const writer = assertHumanWriter(auth);
    if (!isApplePlanPrefSlot(input.slot)) {
      throw new Error(`Invalid Apple plan preference slot: ${String(input.slot)}`);
    }
    const value = typeof input.value === "string" ? input.value.trim() : "";
    if (!value) {
      throw new Error("Preference value must be a non-empty string.");
    }
    if (!deps.db) {
      throw new Error("Project database is unavailable; cannot save Apple routing preference.");
    }
    const projectId = normalizeProjectId(input.projectId);
    const laneScope = laneScopeFor(input.slot, input.laneId);
    const label = typeof input.label === "string" && input.label.trim() ? input.label.trim() : null;
    const updatedAt = now().toISOString();
    const price = typeof input.price === "string" && input.price.trim() ? input.price.trim() : null;
    const payload: AtomicPrefPayload = { value, label, ...(price ? { price } : {}), updatedAt, updatedBy: writer };

    deps.db.run(
      `insert into apple_plan_preferences (project_id, lane_scope, slot, entry_json)
       values (?, ?, ?, ?)
       on conflict(project_id, lane_scope, slot) do update set
         entry_json = excluded.entry_json`,
      [projectId, laneScope, input.slot, JSON.stringify(payload)],
    );

    return {
      projectId,
      laneId: laneScope || null,
      slot: input.slot,
      value,
      label,
      price,
      updatedAt,
      updatedBy: writer,
    };
  };

  const clearPreference = (
    input: {
      projectId?: string | null;
      laneId?: string | null;
      slot: ApplePlanPrefSlot;
    },
    auth: ApplePlanPrefWriteAuth,
  ): { cleared: boolean } => {
    assertHumanWriter(auth);
    if (!isApplePlanPrefSlot(input.slot)) {
      throw new Error(`Invalid Apple plan preference slot: ${String(input.slot)}`);
    }
    if (!deps.db) return { cleared: false };
    const projectId = normalizeProjectId(input.projectId);
    const laneScope = laneScopeFor(input.slot, input.laneId);
    deps.db.run(
      "delete from apple_plan_preferences where project_id = ? and lane_scope = ? and slot = ?",
      [projectId, laneScope, input.slot],
    );
    return { cleared: true };
  };

  const getSpendConsent = (input: {
    projectId?: string | null;
    laneId?: string | null;
    resource: AppleSpendConsentResource;
    /** Concrete minutes used today UTC for THIS exact resource; null/undefined means unknown (conservative fail-closed). */
    usedMinutesToday?: number | null;
  }): EvaluatedSpendConsent => {
    if (!deps.db) {
      return {
        active: false,
        consent: null,
        scope: null,
        expired: false,
        withinCap: false,
        usedMinutesToday: input.usedMinutesToday ?? null,
      };
    }
    const projectId = normalizeProjectId(input.projectId);
    const laneScope = laneScopeOf(input.laneId);
    const scopesToCheck: Array<{ scope: "lane" | "project"; key: string }> = laneScope
      ? [{ scope: "lane", key: laneScope }, { scope: "project", key: "" }]
      : [{ scope: "project", key: "" }];

    const nowMs = now().getTime();
    let expiredFallback: { consent: AppleSpendConsent; scope: "lane" | "project" } | null = null;

    for (const candidate of scopesToCheck) {
      const row = deps.db.get(
        `select project_id, lane_scope, resource, grant_json
         from apple_spend_consents
         where project_id = ? and lane_scope = ? and resource = ?`,
        [projectId, candidate.key, input.resource],
      ) as unknown as SpendConsentRow | null | undefined;
      if (!row) continue;
      const consent = rowToSpendConsent(row);
      if (!consent) continue;
      const expired = consent.expiresAt !== null && Number.isFinite(Date.parse(consent.expiresAt))
        ? Date.parse(consent.expiresAt) <= nowMs
        : false;
      if (expired) {
        expiredFallback ??= { consent, scope: candidate.scope };
        continue;
      }
      // Fail closed when today's usage cannot be measured so daily caps are never bypassed.
      const hasKnownUsage = typeof input.usedMinutesToday === "number" && Number.isFinite(input.usedMinutesToday) && input.usedMinutesToday >= 0;
      const withinCap = hasKnownUsage && input.usedMinutesToday! < consent.capMinutesPerDay;
      return {
        active: withinCap,
        consent,
        scope: candidate.scope,
        expired: false,
        withinCap,
        usedMinutesToday: hasKnownUsage ? input.usedMinutesToday! : null,
      };
    }

    if (expiredFallback) {
      return {
        active: false,
        consent: expiredFallback.consent,
        scope: expiredFallback.scope,
        expired: true,
        withinCap: false,
        usedMinutesToday: input.usedMinutesToday ?? null,
      };
    }

    return {
      active: false,
      consent: null,
      scope: null,
      expired: false,
      withinCap: false,
      usedMinutesToday: input.usedMinutesToday ?? null,
    };
  };

  const setSpendConsent = (
    input: {
      projectId?: string | null;
      laneId?: string | null;
      resource: AppleSpendConsentResource;
      capMinutesPerDay?: number | null;
      expiresAt?: string | null;
    },
    auth: ApplePlanPrefWriteAuth,
  ): AppleSpendConsent => {
    const writer = assertHumanWriter(auth);
    if (!isAppleSpendConsentResource(input.resource)) {
      throw new Error(`Invalid spend consent resource: ${String(input.resource)}`);
    }
    if (!deps.db) {
      throw new Error("Project database is unavailable; cannot save spend consent.");
    }
    const projectId = normalizeProjectId(input.projectId);
    const laneScope = laneScopeOf(input.laneId);
    const rawCap = input.capMinutesPerDay;
    const capMinutesPerDay = typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap >= 1
      ? Math.min(24 * 60, Math.round(rawCap))
      : APPLE_PLAN_DEFAULT_SPEND_CAP_MIN_PER_DAY;
    const expiresAt = typeof input.expiresAt === "string" && input.expiresAt.trim() && Number.isFinite(Date.parse(input.expiresAt))
      ? new Date(Date.parse(input.expiresAt)).toISOString()
      : null;
    const timestamp = now().toISOString();
    const grantPayload: AtomicSpendGrantPayload = {
      capMinutesPerDay,
      expiresAt,
      createdAt: timestamp,
      updatedAt: timestamp,
      grantedBy: writer,
    };

    deps.db.run(
      `insert into apple_spend_consents (project_id, lane_scope, resource, grant_json)
       values (?, ?, ?, ?)
       on conflict(project_id, lane_scope, resource) do update set
         grant_json = excluded.grant_json`,
      [projectId, laneScope, input.resource, JSON.stringify(grantPayload)],
    );

    return {
      projectId,
      laneId: laneScope || null,
      resource: input.resource,
      capMinutesPerDay,
      expiresAt,
      createdAt: timestamp,
      updatedAt: timestamp,
      grantedBy: writer,
    };
  };

  const clearSpendConsent = (
    input: {
      projectId?: string | null;
      laneId?: string | null;
      resource: AppleSpendConsentResource;
    },
    auth: ApplePlanPrefWriteAuth,
  ): { cleared: boolean } => {
    assertHumanWriter(auth);
    if (!isAppleSpendConsentResource(input.resource)) {
      throw new Error(`Invalid spend consent resource: ${String(input.resource)}`);
    }
    if (!deps.db) return { cleared: false };
    const projectId = normalizeProjectId(input.projectId);
    const laneScope = laneScopeOf(input.laneId);
    deps.db.run(
      "delete from apple_spend_consents where project_id = ? and lane_scope = ? and resource = ?",
      [projectId, laneScope, input.resource],
    );
    return { cleared: true };
  };

  /** Clean up lane-scoped preferences & spend consents when a lane is archived or deleted. */
  const clearLane = (projectId: string | null | undefined, laneId: string): void => {
    if (!deps.db || !laneId.trim()) return;
    const proj = normalizeProjectId(projectId);
    const lane = laneScopeOf(laneId);
    deps.db.run("delete from apple_plan_preferences where project_id = ? and lane_scope = ?", [proj, lane]);
    deps.db.run("delete from apple_spend_consents where project_id = ? and lane_scope = ?", [proj, lane]);
  };

  return {
    getPreferences,
    setPreference,
    clearPreference,
    getSpendConsent,
    setSpendConsent,
    clearSpendConsent,
    clearLane,
  };
}

export type ApplePlanPrefsStore = ReturnType<typeof createApplePlanPrefsStore>;

/**
 * The simulator model the person chose for this project (`sim_model`), or
 * null. What a new lane device starts as, ahead of the last-used model.
 */
export function readProjectSimModel(db: ApplePlanPrefsDb | null | undefined, projectId: string | null | undefined): string | null {
  if (!db) return null;
  // A failed read throws: the lane device registry, which asks, falls back and logs it.
  return createApplePlanPrefsStore({ db }).getPreferences({ projectId }).projectDefaults.sim_model?.value ?? null;
}
