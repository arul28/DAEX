import {
  CLOUD_ALWAYS_ALLOW_MAX_RULES,
  cloudLastNoAt,
  cloudNoAfterSave,
  type CloudAgentAlwaysAllowRule,
  type CloudAlwaysAllowState,
  type CloudAlwaysAllowValue,
} from "./contract";
import {
  ALWAYS_ALLOW_KEY,
  alwaysAllowRuleOf,
  alwaysAllowRulesOf,
  readVaultItem,
  readVaultScope,
  relayFetch,
  storedAgentsOf,
  writeVaultItem,
  type RelayEnv,
  type VaultRecord,
} from "./accountVault";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { logCloud } from "./store";

/**
 * The account's always-allow rules for a client with no computer
 * (`GET/PUT /cloud/limits`): what agents may start on DAEX Cloud without
 * asking. The value is the vault item every computer already reads (scope
 * `all`, kind `integration`, key `cloud-budget`, `{v: 3, agents}`; the
 * desktop's `cloudAlwaysAllow.ts`), read and written with the caller's own
 * bearer. The route, the key and the `limits` field keep the names installed
 * apps use.
 *
 * A write is read-modify-write: it starts from the stored value, keeps every
 * field this server does not know, changes only what the caller sent, and
 * names the revision it replaces, so a change another device made in between
 * is refused as `limits_changed` instead of lost.
 *
 * This server decides about the person's "no" (`cloudNoAfterSave`), and no
 * clock does: an app or a window from before it can send its old list, and
 * only the "no" that a write names says which list it was.
 */

const SCOPE = "all";
const KIND = "integration";
/** The writer the relay records for these writes. */
const WRITER = "ade-directory-web";
/** The old full read's page cap, for a relay without the narrow item read. */
const LEGACY_PAGES = 4;
/**
 * The agent limits older apps keep beside the rules, with those apps' own
 * defaults. DAEX no longer has them: nothing here reads them, they only pass
 * through, because an older app can't read this answer without them.
 */
const OLD_APP_FIELDS: Record<string, string | number | boolean | null> = {
  unattendedSpend: true,
  machinesPerDay: 3,
  maxShape: "4x16",
  extraDiskMonthCents: null,
  allowMacStart: false,
};

/** The stored time of the person's "no" to agents on Linux computers, or null (`CloudAlwaysAllowValue.linuxRefusedAt`). */
const refusedAtOf = (raw: unknown): number | null =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;

/** The stored "no", in force and last. */
const noOf = (agents: Record<string, unknown>): Pick<CloudAlwaysAllowValue, "linuxRefusedAt" | "linuxLastNoAt"> =>
  ({ linuxRefusedAt: refusedAtOf(agents.linuxRefusedAt), linuxLastNoAt: refusedAtOf(agents.linuxLastNoAt) });

const unavailable = () => fail("unavailable", "DAEX can't reach your account's always-allowed list right now. Try again soon.", 503);
const changedElsewhere = (state?: CloudAlwaysAllowState | null) => fail(
  "limits_changed",
  "Your always-allowed list changed on another device. Look at it again, then save.",
  409,
  state === undefined ? undefined : { state },
);
const unreadable = () => fail("limits_unreadable", "Your always-allowed list was saved by a newer DAEX. Update DAEX to see or change it.", 409);

/** The stored item, `null` when none is stored, or `undefined` when the vault didn't answer. */
async function readStored(env: RelayEnv, authorization: string): Promise<VaultRecord | null | undefined> {
  const ref = { scope: SCOPE, kind: KIND, key: ALWAYS_ALLOW_KEY };
  const read = await readVaultItem(env, authorization, ref);
  if (read.ok) return read.value;
  if (read.reason === "failed") return undefined;
  const rows = await readVaultScope(env, authorization, SCOPE, LEGACY_PAGES, { partial: true });
  if (!rows) return undefined;
  return rows.find((row) => row.kind === KIND && row.key === ALWAYS_ALLOW_KEY && !row.deleted) ?? null;
}

/** The older apps' fields in `raw` that hold the kind of value those apps can read. */
function oldAppFieldsOf(raw: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(OLD_APP_FIELDS)
    .filter(([field, fallback]) => {
      const value = raw[field];
      if (fallback === null) return value === null || Number.isInteger(value);
      if (typeof fallback === "string") return typeof value === "string" && /^\d{1,3}x\d{1,3}$/.test(value);
      return typeof fallback === "number" ? Number.isInteger(value) : typeof value === "boolean";
    })
    .map(([field]) => [field, raw[field]]));
}

function stateOf(stored: VaultRecord | null): CloudAlwaysAllowState | null {
  if (!stored) return { limits: { ...OLD_APP_FIELDS, alwaysAllow: [], linuxRefusedAt: null, linuxLastNoAt: null }, revision: null, stored: false };
  const agents = storedAgentsOf(stored.value);
  // Stored but unreadable (a newer DAEX's format): never shown as an empty list.
  if (!agents) return null;
  const { linuxRefusedAt = null, linuxLastNoAt } = noOf(agents);
  return {
    limits: {
      ...OLD_APP_FIELDS,
      ...oldAppFieldsOf(agents),
      alwaysAllow: alwaysAllowRulesOf(agents.alwaysAllow).filter((rule) => rule.os !== "linux" || linuxRefusedAt === null),
      linuxRefusedAt,
      linuxLastNoAt: cloudLastNoAt({ linuxRefusedAt, linuxLastNoAt }),
    },
    revision: stored.updatedAt || null,
    stored: true,
  };
}

/** Strict validator for a PUT `/cloud/limits` alwaysAllow array. */
function parseAlwaysAllowUpdate(raw: unknown): CloudAgentAlwaysAllowRule[] | string {
  if (!Array.isArray(raw)) return "alwaysAllow must be a list of rules.";
  if (raw.length > CLOUD_ALWAYS_ALLOW_MAX_RULES) return `alwaysAllow may hold at most ${CLOUD_ALWAYS_ALLOW_MAX_RULES} rules.`;
  const byId = new Map<string, CloudAgentAlwaysAllowRule>();
  for (const item of raw) {
    const parsed = alwaysAllowRuleOf(item);
    if (!parsed) return "Each alwaysAllow rule must name a valid scope, os, and target.";
    byId.set(parsed.id, parsed);
  }
  return Array.from(byId.values());
}

/** The fields a write changes, or a sentence saying which one is wrong. */
function changesOf(raw: unknown): Record<string, unknown> | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Send the always-allow rules to change.";
  const input = raw as Record<string, unknown>;
  const out = oldAppFieldsOf(input);
  if ("alwaysAllow" in input) {
    const parsed = parseAlwaysAllowUpdate(input.alwaysAllow);
    if (typeof parsed === "string") return parsed;
    out.alwaysAllow = parsed;
  }
  if (input.linuxRefusedAt !== undefined) {
    if (input.linuxRefusedAt !== null && refusedAtOf(input.linuxRefusedAt) === null) return "linuxRefusedAt must be a time or null.";
    out.linuxRefusedAt = input.linuxRefusedAt;
  }
  return Object.keys(out).length ? out : "Send the always-allow rules to change.";
}

/** The stored JSON with `changes` applied to its `agents`, every other field kept. `linuxLastNoAt`: the "no" the write names. */
function mergedValue(stored: VaultRecord | null, changes: Record<string, unknown>, linuxLastNoAt: number | null): string {
  let base: Record<string, unknown> = {};
  if (stored?.value) {
    try {
      const parsed = JSON.parse(stored.value) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
    } catch {
      base = {};
    }
  }
  const agents = base.agents && typeof base.agents === "object" && !Array.isArray(base.agents) ? base.agents as Record<string, unknown> : {};
  const merged: Record<string, unknown> = { ...agents, ...changes };
  const { no, keeps } = cloudNoAfterSave(
    { ...noOf(agents), alwaysAllow: alwaysAllowRulesOf(agents.alwaysAllow) },
    { linuxRefusedAt: changes.linuxRefusedAt as number | null | undefined, linuxLastNoAt },
  );
  // The item is read by every computer as it is stored, older ones too: a rule the "no" ended leaves it. A rule this server can't read stays.
  if (Array.isArray(merged.alwaysAllow)) {
    merged.alwaysAllow = merged.alwaysAllow.filter((raw) => {
      const rule = alwaysAllowRuleOf(raw);
      return !rule || keeps(rule);
    });
  }
  return JSON.stringify({ ...base, v: 3, agents: { ...merged, ...no } });
}

/** `/cloud/limits`. */
export async function routeCloudAlwaysAllow(request: Request, env: RelayEnv): Promise<Response> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return fail("unauthorized", "Sign in to DAEX to use DAEX Cloud.", 401);
  if (!relayFetch(env)) return unavailable();
  if (request.method === "GET") {
    const stored = await readStored(env, authorization);
    if (stored === undefined) return unavailable();
    const state = stateOf(stored);
    return state ? json(state) : unreadable();
  }
  if (request.method !== "PUT") return fail("not_found", "DAEX Cloud has no such route.", 404);

  const body = await readJson(request);
  if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
  const changes = changesOf(body.limits);
  if (typeof changes === "string") return fail("bad_request", changes, 400);
  const named = body.ifRevision;
  if (named !== undefined && named !== null && typeof named !== "string") return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);

  const stored = await readStored(env, authorization);
  if (stored === undefined) return unavailable();
  const current = stored?.updatedAt || null;
  // `ifRevision` left out: the caller accepts whatever is stored now (an old client).
  if (named !== undefined && (named ?? null) !== current) return changedElsewhere(stateOf(stored));
  if (stored && !storedAgentsOf(stored.value)) return unreadable();
  const written = await writeVaultItem(env, authorization, {
    scope: SCOPE,
    kind: KIND,
    key: ALWAYS_ALLOW_KEY,
    value: mergedValue(stored, changes, refusedAtOf((body.limits as Record<string, unknown>).linuxLastNoAt)),
    ifRevision: current ?? "absent",
  }, WRITER);
  if (written === "stale") return changedElsewhere();
  if (written === "failed") return unavailable();
  logCloud("cloud.always_allow_saved", { fields: Object.keys(changes).sort().join(",") });
  const after = await readStored(env, authorization);
  const state = after === undefined ? null : stateOf(after);
  return state ? json(state) : unavailable();
}
