import { CLAUDE_SETUP_VAULT_KEY } from "../../desktop/src/shared/cloudClaude";
/**
 * The vault: the half of "sign in once and your setup follows you" that IS a
 * secret.
 *
 * **This is platform encryption, not end-to-end.** Values arrive over TLS and
 * are sealed here with a key this Worker holds, so they are ciphertext at rest
 * in D1 and a database dump alone reveals nothing. An operator who can read the
 * Worker's secret can read the values. That is a real limit and it is stated
 * rather than implied.
 *
 * It is also the only honest option today. End-to-end needs a key the user's
 * machines share and this Worker never sees, and ADE has nothing to derive one
 * from: sign-in is Clerk OAuth, so there is no password, and a device-held key
 * cannot open what a brand-new machine needs to read on first sign-in. Adding a
 * user passphrase is a deliberate later opt-in, and the item shape here already
 * leaves room for it.
 *
 * Kept apart from `accountSettings.ts` even though they share a transport and an
 * account. A settings row is readable JSON any surface may render; a vault row
 * must never appear in a list, a log line, or a diagnostic. One table would put
 * both one query and one permission away from each other.
 *
 * Provider sign-ins (`provider_login`) are opaque here like every other value.
 * Some of them rotate their refresh tokens, and two machines that spend one
 * refresh token sign each other out, so this Worker never refreshes one and the
 * renewal owner is chosen by the clients, not here: the stale-write check below
 * keeps an old copy from replacing a newer one, and `refresh_owner` is stored
 * and returned for the clients to read, never enforced. Each kind has an
 * explicit owner in the item-kind allowlist below.
 *
 * A row's `updated_at` is also its revision. Every change moves it forward, so
 * a revision never comes back, and a write or delete can name the revision it
 * replaces (`ifRevision`). The Worker refuses it as `stale`, with the stored
 * row, when the row changed since then. That is what keeps a machine that
 * decided on an old copy from writing over a newer one, a removal included.
 *
 * A row can name the computers it is for (`where_scope`, the shared
 * `WhereScope`). Its value goes only to those: every answer that holds a value
 * is made by `rowToVaultItem`, which checks the calling computer. An ordinary
 * write keeps the row's where, so an app that does not know it never widens it.
 */
import {
  accountPageResult,
  accountRefusalResult,
  accountWriteResults,
  buildAccountPageQuery,
  countAndGuard,
  decodePathSegment,
  isRecord,
  json,
  parseAccountScopeKey,
  parseSinceParam,
  readJsonBodyWithinLimit,
  requiredString,
  staleWriteThreshold,
  writeClock,
  type AccountItemVerdict,
  type AttentionRelayEnv,
} from "./attentionShared";
import { DAEX_CLOUD_WHERE_KEY, WHERE_AS_BEFORE_KEY, intersectWhereScopes, whereAllowsMachine, type WhereScope } from "../../account-directory/src/whereScope";
import { encryptedKeyRevision, linkedKeyScope, readNativeKeySources, withinKeyScope } from "./nativeKeySources";
import { sameNativeKey, type NativeKeySource } from "../../desktop/src/shared/nativeKeyLink";
import {
  ANTIGRAVITY_LOGIN_CARRY_RETIRED, CLAUDE_PASS_RETIRED, CODEX_LOGIN_CARRY_RETIRED,
  COPILOT_LOGIN_CARRY_RETIRED, OPENCODE_LOGIN_CARRY_RETIRED, PROXY_LOGIN_CARRY_RETIRED,
  copilotCloudKeyScope, isLegacyCopilotMirror, parseCloudSignIn,
  isRetiredAntigravitySignIn, isRetiredClaudeSignIn, isRetiredCodexSignIn,
  isRetiredCopilotSignIn, isRetiredLoginCopy, isRetiredOpenCodeSignIn, isRetiredProxySignIn,
} from "../../desktop/src/shared/cloudSignIns";
import { reportRelayFailure } from "./sentry";
import {
  apiConnectionId, apiConnectionPrefix, apiConnectionSummary, hasTestedApiKey, isLoopback, parseStoredApiConnection,
  connectionPreferencesVaultKey, matchesConsoleSource, serializeStoredApiConnection, type ApiConnection,
} from "../../desktop/src/shared/apiConnections";
import {
  emptyConnectionPreferences, parseConnectionPreferences, preferredConnection,
} from "../../desktop/src/shared/connectionPreferences";

/**
 * The key this Worker seals vault values with. Required: a vault that silently
 * stored plaintext because a secret was missing would be worse than one that
 * refuses to work, because nobody would find out until it mattered.
 */
type VaultEnv = AttentionRelayEnv & { VAULT_ENCRYPTION_KEY?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const VAULT_AAD_V1 = encoder.encode("ade.account.vault.v1");
/** Exclusive upper bound of the api-connection prefix in BINARY order, for an indexable range scan. */
const API_CONNECTION_PREFIX_END = `${apiConnectionPrefix.slice(0, -1)}${String.fromCharCode(apiConnectionPrefix.charCodeAt(apiConnectionPrefix.length - 1) + 1)}`;
const MAX_VAULT_BODY_BYTES = 256 * 1024;

function vaultItemAadV2(userId: string, scope: string, kind: string, key: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(`ade.account.vault.v2\n${userId}\n${scope}\n${kind}\n${key}`) as Uint8Array<ArrayBuffer>;
}

let cachedVaultKey: { raw: string; key: CryptoKey } | null = null;

async function vaultKey(env: VaultEnv): Promise<CryptoKey | null> {
  const raw = env.VAULT_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  if (cachedVaultKey && cachedVaultKey.raw === raw) return cachedVaultKey.key;
  // A 32-byte key, base64. Hashing whatever is configured would accept a weak
  // secret silently; requiring the right shape makes a misconfiguration loud.
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = fromBase64(raw);
  } catch {
    return null;
  }
  if (bytes.length !== 32) return null;
  const key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
  cachedVaultKey = { raw, key };
  return key;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** `v2.<iv>.<ciphertext+tag>`, both base64, bound to tenant + item key via AES-GCM AAD. */
async function sealValue(key: CryptoKey, value: string, aad: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    encoder.encode(value) as Uint8Array<ArrayBuffer>,
  );
  return `v2.${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

async function openValue(key: CryptoKey, stored: string, aadV2: Uint8Array<ArrayBuffer>): Promise<string | null> {
  const parts = stored.split(".");
  if (parts.length !== 3 || (parts[0] !== "v1" && parts[0] !== "v2")) {
    reportRelayFailure("vault_unreadable", "open_value", "invalid_envelope");
    return null;
  }
  const additionalData = parts[0] === "v2" ? aadV2 : VAULT_AAD_V1;
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(parts[1]!), additionalData },
      key,
      fromBase64(parts[2]!),
    );
    return decoder.decode(opened);
  } catch {
    // A row this key cannot open is reported as unreadable rather than dropped:
    // a rotated key must look like "ADE cannot read this", never like "you
    // never saved it", or a client would helpfully overwrite it.
    reportRelayFailure("vault_unreadable", "open_value", "open_failed");
    return null;
  }
}

function vaultUnavailable(): Response {
  reportRelayFailure("vault_not_configured", "vault_access");
  return json(
    {
      ok: false,
      error: "vault encryption is not configured",
      code: "vault_unavailable",
      recovery: "The DAEX service owner must set VAULT_ENCRYPTION_KEY on the push relay.",
    },
    { status: 503 },
  );
}

/**
 * Value ceiling. An OAuth credential envelope is a few hundred bytes; this is
 * generous for a long API key and small enough that no item can crowd out an
 * account. Sealing adds a fixed overhead, so the stored column is bounded too.
 */
const MAX_VALUE_CHARS = 6_000;

/**
 * Kinds that need more room than `MAX_VALUE_CHARS`. A provider sign-in is a
 * whole login file (or a few), not one token: the largest measured one is
 * about 4 KB before the client wraps it. Sealed, the largest value is at most
 * about 4 × 16,000 + 44 characters (UTF-8 then base64), so one row stays far
 * under D1's limits and one item fits a single request under the 256 KiB body
 * limit.
 */
const MAX_VALUE_CHARS_BY_KIND: ReadonlyMap<string, number> = new Map([
  ["provider_login", 16_000],
  // Integration payloads (e.g., multi-team App Store Connect keys + project bindings).
  ["integration", 64_000],
  // The CTO's account copy: its notes, open work, routines and last turns,
  // gzipped (`shared/ctoAccountCopy.ts`). One per repository.
  ["cto_copy", 48_000],
]);

const MAX_ITEMS_PER_ACCOUNT = 2_000;
const MAX_ITEMS_PER_WRITE = 100;
export const MAX_ITEMS_PER_READ = 500;

const MAX_ITEM_KEY_LENGTH = 200;

/** The tiebreak columns after `updated_at`: the rest of the primary key. */
const VAULT_KEY_COLUMNS = ["scope_key", "item_kind", "item_key"];

/**
 * The shapes a vault item can take. Closed on purpose: an unknown kind would be
 * a credential ADE does not know how to refresh, revoke, or show, and accepting
 * one now is how a store grows a category nobody owns.
 */
const ITEM_KINDS = new Set([
  "secret",
  "provider_key",
  "integration",
  "provider_api_key",
  "linear_refresh_token",
  "project_secret",
  // ADE MCP's account secret and its connections (token hashes, never tokens).
  "ade_mcp",
  // A provider sign-in: the login a provider's CLI keeps on disk, carried to
  // the account's other computers and ADE Cloud. The brain's sign-in sync owns
  // the payload and the renewal rules.
  "provider_login",
  // The CTO's account copy (one per repository, key `cto`): what a new home
  // machine restores it from. The brain's CTO account copy owns the payload.
  "cto_copy",
]);

export type AccountVaultRow = {
  scope: string;
  kind: string;
  key: string;
  /**
   * The plaintext credential, opened with this Worker's key.
   *
   * Null means the stored bytes could not be opened — a rotated or wrong key.
   * That is reported rather than hidden, because a caller that saw the item
   * simply missing would helpfully overwrite a credential that is still good.
   */
  value: string | null;
  updatedAt: string;
  writerDeviceId: string | null;
  refreshOwner: string | null;
  deleted?: boolean;
  /** The row is not for the calling computer: it exists, and its value stays here. */
  withheld?: true;
  /** Whose sign-in a withheld row is, so the person can turn it on there. Never any part of the login. */
  account?: { email: string | null; id: string | null };
  /** The computers the row is for, and when that last changed. Absent: every computer. */
  where?: WhereScope;
  keyRevision?: string;
  whereAt?: string;
};

type ParsedVaultWrite = {
  scope: string;
  kind: string;
  key: string;
  value: string;
  refreshOwner: string | null;
  /** Client clock; see `staleWriteThreshold`. */
  writtenAt: unknown;
  /** The revision this write replaces, `VAULT_REVISION_ABSENT`, or null for a write that names none. */
  ifRevision: string | null;
  /** The computers a new sign-in is for; null for every computer, undefined to keep the row's. */
  where: WhereScope | null | undefined;
};

/** More computers than a person has; keeps one row small. */
const MAX_WHERE_MACHINES = 100;
const MAX_MACHINE_KEY_LENGTH = 128;

function parseWhere(value: unknown): WhereScope | null {
  if (!isRecord(value) || !Array.isArray(value.machines) || value.machines.length > MAX_WHERE_MACHINES) return null;
  if (value.mode !== "everywhere" && value.mode !== "only" && value.mode !== "except") return null;
  const machines = value.machines.map((entry) => requiredString(entry, MAX_MACHINE_KEY_LENGTH));
  if (machines.some((entry) => !entry)) return null;
  return { mode: value.mode, machines: [...new Set(machines as string[])] };
}

/** The stored where, or null for none. One this Worker cannot read is for no computer, never for all. */
function storedWhere(raw: string | null | undefined): WhereScope | null {
  if (!raw) return null;
  try {
    return parseWhere(JSON.parse(raw)) ?? { mode: "only", machines: [] };
  } catch {
    return { mode: "only", machines: [] };
  }
}

/** The computer that asks: its machine key, as every account route reads it, and whether it is a DAEX Cloud one. */
type VaultCaller = { machineKey: string | null; cloud: boolean; keptSeparate: boolean; knowsWhere: boolean };

function vaultCaller(request: Request): VaultCaller {
  const key = request.headers.get("x-ade-machine-key")?.trim() ?? "";
  return {
    machineKey: key && key.length <= MAX_MACHINE_KEY_LENGTH ? key : null,
    cloud: request.headers.get("x-ade-machine-kind") === "cloud",
    keptSeparate: request.headers.get("x-ade-machine-kept-separate") === "1",
    knowsWhere: request.headers.get("x-ade-vault-where") === "1",
  };
}

/**
 * `ifRevision` for "the client read no row at all". A tombstone is a row: it
 * has a revision, and a client that read one names that.
 */
export const VAULT_REVISION_ABSENT = "absent";

/**
 * A client's `ifRevision`: null when it named none (the write before revisions
 * existed), undefined when what it named is not a revision. A revision is an
 * `updated_at` this Worker returned, so anything that does not parse as a time
 * can never match one and is refused instead of quietly failing every time.
 */
function parseIfRevision(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (value === VAULT_REVISION_ABSENT) return VAULT_REVISION_ABSENT;
  if (typeof value !== "string" || value.length > 40 || Number.isNaN(Date.parse(value))) return undefined;
  return value;
}

/**
 * The next `updated_at` of a row that changes: the Worker clock, or one
 * millisecond past the stored stamp when that is not earlier. Two writes in one
 * millisecond (or on two Worker clocks a little apart) would otherwise leave
 * the same stamp, and a client holding that revision would replace the second
 * write without having seen it. Binds the new stamp twice.
 */
const NEXT_UPDATED_AT =
  "max(?, coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', account_vault_items.updated_at, '+0.001 seconds'), ?))";

/**
 * Item keys: one or more `/`-separated segments. The first is the original
 * vocabulary (`anthropic`, `ADE_API_KEY`, `repo-scoped:name`); later ones carry
 * the MCP server registry's `mcp/<server>/<env|header|oauth>/<name>`. No
 * segment is empty or starts with a dot, so a key never holds `..`, `//`, or a
 * leading or trailing `/`, and nothing reading one as a path can be walked out
 * of it. A `#` names one credential of a provider (`openai#work`, and
 * `openai#ade-cloud` for ADE Cloud's key), as the API key store writes it.
 */
const ITEM_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:#-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._:#-]*)*$/;

function parseItemKey(value: unknown): string | null {
  const key = requiredString(value, MAX_ITEM_KEY_LENGTH);
  if (!key) return null;
  return ITEM_KEY_PATTERN.test(key) ? key : null;
}

type ItemVerdict = AccountItemVerdict<ParsedVaultWrite>;

function checkWriteItem(value: unknown): ItemVerdict {
  if (!isRecord(value)) return { ok: false, reason: "invalid item" };
  // One field carries the credential. A caller offering pre-sealed bytes is
  // assuming an encryption model this Worker does not implement, and accepting
  // it would store something no reader here can ever open.
  if ("ciphertext" in value) return { ok: false, reason: "invalid item" };
  const scope = parseAccountScopeKey(value.scope);
  if (!scope) return { ok: false, reason: "invalid scope" };
  const kind = requiredString(value.kind, 32);
  if (!kind || !ITEM_KINDS.has(kind)) return { ok: false, reason: "unknown kind" };
  const key = parseItemKey(value.key);
  if (!key) return { ok: false, reason: "invalid key" };
  if (isRetiredClaudeSignIn(kind, key)) return { ok: false, reason: CLAUDE_PASS_RETIRED };
  if (isRetiredAntigravitySignIn(kind, key)) return { ok: false, reason: ANTIGRAVITY_LOGIN_CARRY_RETIRED };
  if (isRetiredCodexSignIn(kind, key)) return { ok: false, reason: CODEX_LOGIN_CARRY_RETIRED };
  if (isRetiredCopilotSignIn(kind, key)) return { ok: false, reason: COPILOT_LOGIN_CARRY_RETIRED };
  if (isRetiredOpenCodeSignIn(kind, key)) return { ok: false, reason: OPENCODE_LOGIN_CARRY_RETIRED };
  if (isRetiredProxySignIn(kind, key)) return { ok: false, reason: PROXY_LOGIN_CARRY_RETIRED };
  let plaintext = typeof value.value === "string" ? value.value : "";
  if (!plaintext) return { ok: false, reason: "empty value" };
  const maxLength = MAX_VALUE_CHARS_BY_KIND.get(kind) ?? MAX_VALUE_CHARS;
  if (plaintext.length > maxLength) {
    return { ok: false, reason: "value too large" };
  }
  const refreshOwner = requiredString(value.refreshOwner, 128);
  const ifRevision = parseIfRevision(value.ifRevision);
  if (ifRevision === undefined) return { ok: false, reason: "invalid revision" };
  let where: WhereScope | null | undefined;
  if (value.where !== undefined) {
    where = value.where === null ? null : parseWhere(value.where);
    if (value.where !== null && !where) return { ok: false, reason: "invalid where" };
  }
  if (kind === "integration" && key === connectionPreferencesVaultKey) {
    // Hiding the preferences on one machine would also hide its disabled rows.
    if (scope !== "all" || where !== undefined || refreshOwner || !ifRevision) return { ok: false, reason: "invalid item" };
    try {
      const preferences = parseConnectionPreferences(JSON.parse(plaintext));
      if (!preferences) return { ok: false, reason: "invalid item" };
      // Store only the validated fields, including for writes outside the directory.
      plaintext = JSON.stringify(preferences);
      if (plaintext.length > maxLength) return { ok: false, reason: "value too large" };
      where = null;
    } catch {
      return { ok: false, reason: "invalid item" };
    }
  }
  if (kind === "integration" && key.startsWith(apiConnectionPrefix)) {
    const stored = parseStoredApiConnection(plaintext);
    // Even an ordinary row must use CAS. A blind upsert could otherwise
    // overwrite a concurrently created Console key or link under the same ID.
    if (scope !== "all" || !ifRevision || !stored || key !== apiConnectionPrefix + stored.id || !where
      || JSON.stringify(where) !== JSON.stringify(stored.where)) return { ok: false, reason: "invalid item" };
    if ((stored.nativeKeyRef || stored.openCodeConsole) && refreshOwner) return { ok: false, reason: "invalid item" };
    if (stored.harnesses !== undefined) {
      // Also wrap flat writes from earlier directories or direct sync clients.
      // Leave the original bytes of unscoped OpenCode records alone.
      const wrapped = serializeStoredApiConnection(stored);
      if (!wrapped || wrapped.length > maxLength) return { ok: false, reason: "value too large" };
      plaintext = wrapped;
    }
  }
  return {
    ok: true,
    write: { scope, kind, key, value: plaintext, refreshOwner, writtenAt: value.writtenAt, ifRevision, where },
  };
}

type VaultRowRecord = {
  scope_key: string;
  item_kind: string;
  item_key: string;
  ciphertext: string;
  updated_at: string;
  writer_device_id: string | null;
  refresh_owner: string | null;
  deleted: number;
  where_scope: string | null;
  where_at: string | null;
  copilot_cloud: string | null;
};

// Read the legacy Cloud copy and the unscoped default in one snapshot. A
// concurrent rotation must not make an older default appear unrestricted.
const VAULT_ROW_COLUMNS = `
  scope_key, item_kind, item_key, ciphertext, updated_at, writer_device_id, refresh_owner, deleted, where_scope, where_at,
  case when scope_key = 'all' and item_kind = 'provider_api_key' and item_key = 'copilot'
    and deleted = 0 and where_scope is null then (
      select json_array(legacy.ciphertext, legacy.where_scope, legacy.updated_at) from account_vault_items as legacy
      where legacy.user_id = account_vault_items.user_id and legacy.scope_key = 'all'
        and legacy.item_kind = 'integration' and legacy.item_key = 'cloud-key-copilot' and legacy.deleted = 0
    ) end as copilot_cloud`;

/** The account a stored sign-in names, and nothing else of it. */
function accountNamed(value: string | null): AccountVaultRow["account"] {
  try {
    const account = (JSON.parse(value ?? "null") as { account?: unknown } | null)?.account;
    if (!isRecord(account)) return undefined;
    return { email: requiredString(account.email, 320), id: requiredString(account.id, 320) };
  } catch {
    return undefined;
  }
}

/** Old Cloud editors also mirrored the PAT into an empty, unscoped default.
 * Only an exact mirror inherits that restriction. A separately saved default
 * or an explicit computer choice keeps its own scope. */
async function copilotMirror(key: CryptoKey | null, userId: string, row: VaultRowRecord) {
  if (!row.copilot_cloud) return null;
  if (!key) return undefined;
  const [ciphertext, where, revision] = JSON.parse(row.copilot_cloud) as [string, string | null, string];
  const [original, primary] = await Promise.all([
    openValue(key, ciphertext, vaultItemAadV2(userId, "all", "integration", "cloud-key-copilot")),
    openValue(key, row.ciphertext, vaultItemAadV2(userId, row.scope_key, row.item_kind, row.item_key)),
  ]);
  // An unreadable value must be withheld, but is never proof of a match for deletion.
  if (original === null || primary === null) return undefined;
  if (!isLegacyCopilotMirror(parseCloudSignIn(original)?.token ?? null, primary, row.where_scope)) return null;
  return { revision, token: primary, where: copilotCloudKeyScope("integration", "cloud-key-copilot", storedWhere(where)) };
}

// An incremental reader can already be past either row, even when the
// previous write landed on a Worker whose clock was slightly ahead.
function nextMirrorRevision(now: number, primary: string, legacy: string): string {
  return new Date(Math.max(now, Date.parse(primary) + 1, Date.parse(legacy) + 1)).toISOString();
}

async function vaultRowWhere(key: CryptoKey | null, userId: string, row: VaultRowRecord): Promise<WhereScope | null> {
  const stored = storedWhere(row.where_scope);
  if (row.item_kind === "integration" && row.item_key === CLAUDE_SETUP_VAULT_KEY) {
    return intersectWhereScopes({ mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] }, stored);
  }
  if (!row.copilot_cloud) return copilotCloudKeyScope(row.item_kind, row.item_key, stored) ?? stored;
  const mirror = await copilotMirror(key, userId, row);
  return mirror === undefined ? { mode: "only", machines: [] } : mirror?.where ?? null;
}

const VAULT_TOMBSTONE = `
  update account_vault_items
  set deleted = 1, ciphertext = '', updated_at = ${NEXT_UPDATED_AT}, writer_device_id = ?, refresh_owner = null,
    where_scope = null, where_at = null`;

/**
 * One row as `caller` may see it: the only place a value is opened for an
 * answer. A row that is not for the caller has no value. An app that does not
 * know the where hears a removal, so it never reads the empty value as damaged.
 */
async function rowToVaultItem(key: CryptoKey, userId: string, row: VaultRowRecord, caller: VaultCaller): Promise<AccountVaultRow> {
  const where = await vaultRowWhere(key, userId, row);
  const restriction = where ?? (row.item_kind === "provider_api_key" ? { mode: "everywhere" as const, machines: [] } : null);
  const withheld = !row.deleted && restriction !== null
    && !whereAllowsMachine(restriction, caller.machineKey, caller.cloud, caller.keptSeparate);
  const item = {
    scope: row.scope_key,
    kind: row.item_kind,
    key: row.item_key,
    // Scope edits advance updated_at without replacing the encrypted key.
    // Fingerprint ciphertext only, never the plaintext or its last digits.
    ...(!row.deleted && row.item_kind === "provider_api_key" ? {
      keyRevision: await encryptedKeyRevision(row.ciphertext),
    } : {}),
    updatedAt: row.updated_at,
    writerDeviceId: row.writer_device_id,
    refreshOwner: row.refresh_owner,
    ...(caller.knowsWhere && where ? { where, whereAt: row.where_at ?? row.updated_at } : {}),
  };
  if (row.deleted || (withheld && !caller.knowsWhere)) return { ...item, value: null, deleted: true };
  // Released clients treat "withheld" as a request to remove the local login.
  // Retirement hides the value without touching ciphertext while preserving the caller's actual scope.
  if (isRetiredLoginCopy(item.kind, item.key) || isRetiredClaudeSignIn(item.kind, item.key)) {
    return { ...item, value: null, ...(withheld ? { withheld: true as const } : {}) };
  }
  const aad = vaultItemAadV2(userId, row.scope_key, row.item_kind, row.item_key);
  if (withheld) {
    const account = row.item_kind === "provider_login" ? accountNamed(await openValue(key, row.ciphertext, aad)) : undefined;
    return { ...item, value: null, withheld: true, ...(account ? { account } : {}) };
  }
  const value = await openValue(key, row.ciphertext, aad);
  if (value && item.kind === "integration" && item.key.startsWith(apiConnectionPrefix)) {
    const stored = parseStoredApiConnection(value);
    if (!stored || item.key !== apiConnectionPrefix + stored.id) return { ...item, value: null };
    // A pre-envelope scoped row can still be present. Shield a fresh sync
    // without rewriting the encrypted row, its scope or its revision.
    if (stored.harnesses !== undefined) return { ...item, value: serializeStoredApiConnection(stored) };
  }
  return { ...item, value };
}

async function readVaultRow(
  env: VaultEnv,
  userId: string,
  item: { scope: string; kind: string; key: string },
): Promise<VaultRowRecord | null> {
  return await env.DB.prepare(`
    select ${VAULT_ROW_COLUMNS}
    from account_vault_items
    where user_id = ? and scope_key = ? and item_kind = ? and item_key = ?
  `).bind(userId, item.scope, item.kind, item.key).first<VaultRowRecord>();
}

async function handleRead(
  env: VaultEnv,
  userId: string,
  url: URL,
  caller: VaultCaller,
): Promise<Response> {
  const key = await vaultKey(env);
  if (!key) return vaultUnavailable();
  const cursor = parseSinceParam(url);
  const scopeParam = url.searchParams.get("scope");
  const scope = scopeParam?.trim() ? parseAccountScopeKey(scopeParam) : null;
  if (scopeParam != null && !scope) {
    return json({ ok: false, error: "invalid scope" }, { status: 400 });
  }

  const query = buildAccountPageQuery({
    userId,
    cursor,
    scope,
    keyColumns: VAULT_KEY_COLUMNS,
    limit: MAX_ITEMS_PER_READ,
  });
  const rows = await env.DB.prepare(`
    select ${VAULT_ROW_COLUMNS}
    from account_vault_items
    where ${query.where}
    order by ${query.orderBy}
    limit ?
  `).bind(...query.bindings).all<VaultRowRecord>();

  const paged = accountPageResult(rows.results, {
    limit: MAX_ITEMS_PER_READ,
    keyColumns: VAULT_KEY_COLUMNS,
    cursor,
  });
  const items = await Promise.all(paged.page.map((row) => rowToVaultItem(key, userId, row, caller)));
  return json({
    ok: true,
    items,
    truncated: paged.truncated,
    cursor: paged.cursor,
  });
}

/**
 * `GET vault/item?scope&kind&key`: one item, opened. The account directory
 * reads a few named items per request; the full `GET vault` opens every item
 * of the scope to find them. `item: null` when there is no row, so a 404 here
 * always means a relay without this route.
 */
async function handleItemRead(env: VaultEnv, userId: string, url: URL, caller: VaultCaller): Promise<Response> {
  const scope = parseAccountScopeKey(url.searchParams.get("scope"));
  const kind = requiredString(url.searchParams.get("kind"), 32);
  const itemKey = parseItemKey(url.searchParams.get("key"));
  if (!scope || !kind || !ITEM_KINDS.has(kind) || !itemKey) {
    return json({ ok: false, error: "invalid item" }, { status: 400 });
  }
  const key = await vaultKey(env);
  if (!key) return vaultUnavailable();
  const row = await readVaultRow(env, userId, { scope, kind, key: itemKey });
  return json({ ok: true, item: row ? await rowToVaultItem(key, userId, row, caller) : null });
}

/**
 * `GET vault/keys?scope[&kind]`: the live item keys of one scope, with no
 * value and nothing opened. For status views (which keys are saved), so they
 * never decrypt a credential they do not show. At most the account's item cap.
 */
async function handleKeysRead(env: VaultEnv, userId: string, url: URL): Promise<Response> {
  const scope = parseAccountScopeKey(url.searchParams.get("scope"));
  const kindParam = url.searchParams.get("kind");
  const kind = kindParam == null ? null : requiredString(kindParam, 32);
  if (!scope || (kindParam != null && (!kind || !ITEM_KINDS.has(kind)))) {
    return json({ ok: false, error: "invalid scope" }, { status: 400 });
  }
  const rows = await env.DB.prepare(`
    select item_kind, item_key, updated_at
    from account_vault_items
    where user_id = ? and scope_key = ? and deleted = 0${kind ? " and item_kind = ?" : ""}
    order by item_kind asc, item_key asc
    limit ?
  `).bind(...(kind ? [userId, scope, kind] : [userId, scope]), MAX_ITEMS_PER_ACCOUNT)
    .all<{ item_kind: string; item_key: string; updated_at: string }>();
  return json({
    ok: true,
    items: rows.results.filter((row) => !isRetiredOpenCodeSignIn(row.item_kind, row.item_key))
      .map((row) => ({ scope, kind: row.item_kind, key: row.item_key, updatedAt: row.updated_at })),
  });
}

/**
 * The statement for one write.
 *
 * - `ifRevision` names a revision: change the row only while it still has
 *   that revision. A row this same device wrote last also passes, because the
 *   newer revision is this device's own earlier write (still in flight when
 *   this one was made); another machine's write in between leaves another
 *   device as the last writer. Connection edits always require the exact
 *   revision, even from the same device. A missing row is also refused.
 * - `ifRevision` is `absent`: insert only when there is no row, a tombstone
 *   included. There is no same-device pass here: a client that read no row
 *   may have an empty cache (just signed in), and the row it would replace can
 *   be this device's own older one, a removal included.
 * - No `ifRevision`: the write before revisions existed. The upsert's `where`
 *   refuses only a write made before the stored row (`writtenAt`, with
 *   `itemResults`). A row this same device wrote last is never "newer" than
 *   its own write: its earlier write may still have been in flight when this
 *   one was made. (No `deviceId`: SQL's `= null` is never true, so the full
 *   check holds.)
 */
function vaultWriteStatement(
  env: VaultEnv,
  userId: string,
  write: ParsedVaultWrite,
  sealedValue: string,
  updatedAt: string,
  writerDeviceId: string | null,
  itemResults: boolean,
  clock: ReturnType<typeof writeClock>,
): D1PreparedStatement {
  // A write that names a where sets it. Every other write keeps the row's, but
  // a sign-in that comes back after a removal starts without one.
  // For `all/integration/appstore_teams`, atomically inherit the current
  // server-side `where_scope` of `all/integration/appstore` whenever `write.where`
  // is omitted, so a stale client adding a team can never insert an unrestricted
  // companion row while the primary key is restricted to specific computers.
  const isAscCompanion = write.scope === "all" && write.kind === "integration" && write.key === "appstore_teams";
  const inheritPrimaryWhere = isAscCompanion && write.where === undefined;
  const where = write.where ? JSON.stringify(write.where) : null;
  const whereAt = where ? updatedAt : null;
  const primaryWhereScopeSql =
    "(select where_scope from account_vault_items where user_id = ? and scope_key = 'all' and item_kind = 'integration' and item_key = 'appstore' and deleted = 0)";
  const primaryWhereAtSql =
    "(select where_at from account_vault_items where user_id = ? and scope_key = 'all' and item_kind = 'integration' and item_key = 'appstore' and deleted = 0)";
  const insertWhereValuesSql = inheritPrimaryWhere
    ? `${primaryWhereScopeSql}, ${primaryWhereAtSql}`
    : "?, ?";
  const insertWhereBindings = inheritPrimaryWhere ? [userId, userId] : [where, whereAt];
  const setWhere = write.where === undefined
    ? (inheritPrimaryWhere
      ? `,
        where_scope = coalesce(${primaryWhereScopeSql}, case when account_vault_items.deleted = 1 then null else account_vault_items.where_scope end),
        where_at = coalesce(${primaryWhereAtSql}, case when account_vault_items.deleted = 1 then null else account_vault_items.where_at end)`
      : `,
        where_scope = case when account_vault_items.deleted = 1 then null else account_vault_items.where_scope end,
        where_at = case when account_vault_items.deleted = 1 then null else account_vault_items.where_at end`)
    : ", where_scope = ?, where_at = ?";
  const setWhereBindings = write.where === undefined
    ? (inheritPrimaryWhere ? [userId, userId] : [])
    : [where, whereAt];
  if (write.ifRevision === VAULT_REVISION_ABSENT) {
    return env.DB.prepare(`
      insert into account_vault_items(
        user_id, scope_key, item_kind, item_key, ciphertext, updated_at, writer_device_id, refresh_owner, deleted,
        where_scope, where_at
      )
      values (?, ?, ?, ?, ?, ?, ?, ?, 0, ${insertWhereValuesSql})
      on conflict(user_id, scope_key, item_kind, item_key) do nothing
    `).bind(userId, write.scope, write.kind, write.key, sealedValue, updatedAt, writerDeviceId, write.refreshOwner, ...insertWhereBindings);
  }
  if (write.ifRevision !== null) {
    const exactRevision = write.kind === "integration"
      && (write.key === connectionPreferencesVaultKey || write.key.startsWith(apiConnectionPrefix));
    return env.DB.prepare(`
      update account_vault_items
      set ciphertext = ?, updated_at = ${NEXT_UPDATED_AT}, writer_device_id = ?, refresh_owner = ?, deleted = 0${setWhere}
      where user_id = ? and scope_key = ? and item_kind = ? and item_key = ?
        and (updated_at = ? or writer_device_id = ?)
    `).bind(
      sealedValue,
      updatedAt,
      updatedAt,
      writerDeviceId,
      write.refreshOwner,
      ...setWhereBindings,
      userId,
      write.scope,
      write.kind,
      write.key,
      write.ifRevision,
      exactRevision ? null : writerDeviceId,
    );
  }
  return env.DB.prepare(`
    insert into account_vault_items(
      user_id, scope_key, item_kind, item_key, ciphertext, updated_at, writer_device_id, refresh_owner, deleted,
      where_scope, where_at
    )
    values (?, ?, ?, ?, ?, ?, ?, ?, 0, ${insertWhereValuesSql})
    on conflict(user_id, scope_key, item_kind, item_key) do update set
      ciphertext = excluded.ciphertext,
      updated_at = ${NEXT_UPDATED_AT},
      writer_device_id = excluded.writer_device_id,
      refresh_owner = excluded.refresh_owner,
      deleted = 0${setWhere}
    where account_vault_items.updated_at <= ? or account_vault_items.writer_device_id = ?
  `).bind(
    userId,
    write.scope,
    write.kind,
    write.key,
    sealedValue,
    updatedAt,
    writerDeviceId,
    write.refreshOwner,
    ...insertWhereBindings,
    updatedAt,
    updatedAt,
    ...setWhereBindings,
    itemResults ? staleWriteThreshold(clock, write.writtenAt) : staleWriteThreshold(clock, null),
    writerDeviceId,
  );
}

function nativeKeySources(env: VaultEnv, userId: string, key: CryptoKey) {
  return readNativeKeySources(env.DB, userId, MAX_ITEMS_PER_ACCOUNT, storedWhere, (name, sealed) =>
    openValue(key, sealed, vaultItemAadV2(userId, "all", "integration", name)));
}

/** A direct sync must enforce the same binding between a Console key and
 * its selected plans as an editor write. Recheck only changed choices. A
 * stale tab can be removed or left alone, but cannot become a new default. */
async function validPreferenceWrite(env: VaultEnv, userId: string, key: CryptoKey, write: ParsedVaultWrite): Promise<boolean> {
  const prefs = parseConnectionPreferences(JSON.parse(write.value));
  if (!prefs) return false;
  const choices = prefs.targets.flatMap(target => [target.defaultSelection, ...target.preferred]
    .flatMap((selection, index) => selection?.id.startsWith("api:") ? [{ target, selection, isDefault: index === 0 }] : []));
  if (!choices.length) return true;

  let prior = emptyConnectionPreferences();
  if (write.ifRevision !== VAULT_REVISION_ABSENT) {
    const row = await readVaultRow(env, userId, write);
    if (row && !row.deleted) {
      const value = await openValue(key, row.ciphertext, vaultItemAadV2(userId, write.scope, write.kind, write.key));
      if (!value) return false;
      try {
        const parsed = parseConnectionPreferences(JSON.parse(value));
        if (!parsed) return false;
        prior = parsed;
      } catch { return false; }
    }
  }
  const checked = new Map<string, ApiConnection>();
  let sources: NativeKeySource[] | undefined;
  for (const { target, selection, isDefault } of choices) {
    const old = preferredConnection(prior, target, isDefault ? undefined : selection.source);
    const { id, source, keyVersion } = selection;
    if (old?.id === id && old.source === source && old.keyVersion === keyVersion) continue;
    if (!keyVersion) return false;
    let connection = checked.get(id);
    if (!connection) {
      const row = await readVaultRow(env, userId, { scope: "all", kind: "integration", key: apiConnectionPrefix + id.slice(4) });
      if (!row || row.deleted || row.updated_at !== keyVersion) return false;
      const opened = await openAccountConnection(userId, key, row);
      if (!opened) return false;
      connection = apiConnectionSummary(opened.record, opened.revision);
      checked.set(id, connection);
    }
    if (connection.revision !== keyVersion || !matchesConsoleSource(connection, target.harness, source)) return false;
    if (!isDefault) continue;
    const cloud = target.machineKey === DAEX_CLOUD_WHERE_KEY;
    if (target.disabled.includes(id) || !(connection.harnesses ?? ["opencode"]).includes(target.harness)
      || !whereAllowsMachine(connection.where, target.machineKey, cloud) || (cloud && isLoopback(new URL(connection.baseUrl)))) return false;
    if (connection.nativeKeyRef) {
      sources ??= await nativeKeySources(env, userId, key);
      if (!whereAllowsMachine(linkedKeyScope(connection.nativeKeyRef, connection.where, sources), target.machineKey, cloud)) return false;
    }
  }
  return true;
}

/** A connection ID can never start following a replacement, even via the
 * general vault write route. A later rotation invalidates the link at read. */
async function validConnectionWrite(env: VaultEnv, userId: string, key: CryptoKey, write: ParsedVaultWrite): Promise<boolean> {
  const next = parseStoredApiConnection(write.value);
  if (!next) return false;
  if (write.ifRevision !== VAULT_REVISION_ABSENT) {
    const row = await readVaultRow(env, userId, write);
    if (row && !row.deleted) {
      const raw = await openValue(key, row.ciphertext, vaultItemAadV2(userId, write.scope, write.kind, write.key));
      const prior = raw && parseStoredApiConnection(raw);
      if (!prior || prior.openCodeConsole !== next.openCodeConsole || !sameNativeKey(prior.nativeKeyRef, next.nativeKeyRef)
        || (prior.harnesses !== undefined && next.harnesses === undefined)) return false;
      if (next.openCodeConsole && row.updated_at !== write.ifRevision) return false;
      if (next.nativeKeyRef && (row.updated_at !== write.ifRevision || !withinKeyScope(next.where, prior.where)
        || !withinKeyScope(next.where, storedWhere(row.where_scope) ?? prior.where))) return false;
    } else if (next.nativeKeyRef || next.openCodeConsole || row?.deleted) return false;
  }
  if (!next.nativeKeyRef) return true;
  const sources = await nativeKeySources(env, userId, key);
  return sources.some(source => sameNativeKey(source.nativeKeyRef, next.nativeKeyRef) && withinKeyScope(next.where, source.where));
}

async function handleWrite(
  request: Request,
  env: VaultEnv,
  userId: string,
  caller: VaultCaller,
): Promise<Response> {
  const key = await vaultKey(env);
  if (!key) return vaultUnavailable();
  const parsedBody = await readJsonBodyWithinLimit(request, MAX_VAULT_BODY_BYTES);
  if (!parsedBody.ok) {
    return json(
      { ok: false, error: parsedBody.status === 413 ? "payload too large" : "invalid json" },
      { status: parsedBody.status },
    );
  }
  const body = parsedBody.value;
  if (!isRecord(body) || !Array.isArray(body.items)) {
    return json({ ok: false, error: "items array required" }, { status: 400 });
  }
  if (body.items.length > MAX_ITEMS_PER_WRITE) {
    return json({ ok: false, error: "too many items in one write" }, { status: 413 });
  }
  const writerDeviceId = requiredString(body.deviceId, 128);
  const clock = writeClock(body.sentAt);

  const verdicts = body.items.map(checkWriteItem);
  // Per-item answers are opt-in. A client that does not ask treats a 200 as
  // "every item landed", so it keeps the all-or-nothing answer: a partial
  // success it could not see would drop the refused items from its queue.
  // A write that names a revision can be refused on its own, so naming one
  // asks for them too.
  const itemResults = body.itemResults === true
    || verdicts.some((verdict) => verdict.ok && verdict.write.ifRevision !== null);
  const firstRefusal = verdicts.find((verdict) => !verdict.ok);
  if (firstRefusal && !itemResults) {
    // All or nothing, same reasoning as settings: a caller that believes its
    // credential landed, when one silently did not, has a machine that will
    // fail later for no visible reason. `index` and `reason` say which item, so
    // a client can set it aside instead of resending the batch forever.
    const index = verdicts.indexOf(firstRefusal);
    return json(
      { ok: false, error: "invalid item", index, reason: (firstRefusal as { reason: string }).reason },
      { status: 400 },
    );
  }
  const parsed = verdicts.flatMap((verdict) => (verdict.ok ? [verdict.write] : []));
  for (const write of parsed) {
    if (write.kind === "integration" && write.key === connectionPreferencesVaultKey
      && !await validPreferenceWrite(env, userId, key, write)) {
      // The directory uses a single-item CAS and reads its per-item status.
      if (itemResults && verdicts.length === 1) {
        return json({ ok: true, written: 0, updatedAt: null, results: [{ status: "stale" }] });
      }
      return json({ ok: false, code: "stale" }, { status: 409 });
    }
    if (write.kind === "integration" && write.key.startsWith(apiConnectionPrefix)
      && !await validConnectionWrite(env, userId, key, write)) {
      return json({ ok: false, code: "stale" }, { status: 409 });
    }
  }
  if (!parsed.length) {
    return json({
      ok: true,
      written: 0,
      updatedAt: null,
      ...(itemResults ? { results: verdicts.map(accountRefusalResult) } : {}),
    });
  }

  if (await countAndGuard({
    env,
    table: "account_vault_items",
    userId,
    adding: parsed.length,
    ceiling: MAX_ITEMS_PER_ACCOUNT + MAX_ITEMS_PER_WRITE,
    extraWhere: " and deleted = 0",
  })) {
    return json({ ok: false, error: "account vault limit reached" }, { status: 507 });
  }

  const updatedAt = new Date(clock.nowMs).toISOString();
  const sealedWrites = await Promise.all(
    parsed.map(async (write) => ({
      write,
      sealed: await sealValue(key, write.value, vaultItemAadV2(userId, write.scope, write.kind, write.key)),
    })),
  );
  // Each check is its statement's own `where`: atomic per row, so a write
  // racing another machine's cannot slip between a read and a write.
  const statements = sealedWrites.map(({ write, sealed }) =>
    vaultWriteStatement(env, userId, write, sealed, updatedAt, writerDeviceId, itemResults, clock));
  const rotations = sealedWrites.filter(({ write }) =>
    write.scope === "all" && write.kind === "integration" && write.key === "cloud-key-copilot");
  if (rotations.length) {
    const primary = await readVaultRow(env, userId, { scope: "all", kind: "provider_api_key", key: "copilot" });
    if (primary?.copilot_cloud) {
      const mirror = await copilotMirror(key, userId, primary);
      if (mirror === undefined) return vaultUnavailable();
      if (mirror) {
        const mirrorAt = nextMirrorRevision(clock.nowMs, primary.updated_at, mirror.revision);
        for (const { write, sealed } of rotations) {
          const rotated = parseCloudSignIn(write.value)?.token !== mirror.token;
          if (!rotated && write.where === undefined) continue;
          // A rotation retires the mirror. A scope edit with the same PAT
          // republishes it for incremental readers without pinning its scope.
          // Both depend on this exact sealed write winning the transaction.
          const update = rotated ? VAULT_TOMBSTONE
            : `update account_vault_items set updated_at = ${NEXT_UPDATED_AT}, where_at = ?`;
          statements.push(env.DB.prepare(`${update}
            where user_id = ? and scope_key = 'all' and item_kind = 'provider_api_key' and item_key = 'copilot'
              and deleted = 0 and where_scope is null and updated_at = ?
              and exists (select 1 from account_vault_items where user_id = ? and scope_key = 'all'
                and item_kind = 'integration' and item_key = 'cloud-key-copilot' and deleted = 0 and ciphertext = ?)
          `).bind(mirrorAt, mirrorAt, rotated ? writerDeviceId : mirrorAt, userId, primary.updated_at, userId, sealed));
        }
      }
    }
  }
  const outcomes = await env.DB.batch(statements);

  if (!itemResults) return json({ ok: true, written: parsed.length, updatedAt });

  const { results, written } = await accountWriteResults(verdicts, outcomes, async (write): Promise<AccountVaultRow | null> => {
    const row = await readVaultRow(env, userId, write);
    return row ? await rowToVaultItem(key, userId, row, caller) : null;
  });
  return json({ ok: true, written, updatedAt: written > 0 ? updatedAt : null, results });
}

/**
 * Revoking a credential has to be possible from anywhere, including a machine
 * the user no longer has. A vault you can only add to is not a vault.
 *
 * With `?writtenAt=` (and `sentAt`), a delete made before the stored row was
 * last written is refused with `409 stale` and the stored row, the same rule as
 * a write: a machine back after days offline must not delete a value another
 * machine set since. A row the deleting device (`?deviceId=`) wrote last is
 * not refused: its own earlier write may have landed after this delete was made.
 *
 * With `?ifRevision=`, the rule is the write's (see `vaultWriteStatement`): the
 * delete goes only while the row still has that revision, or this device wrote
 * it last. `absent` deletes nothing; it answers `stale` when a live row exists.
 * A row that is already a tombstone is not refused: what the delete wanted is
 * already true.
 */
async function handleDelete(
  env: VaultEnv,
  userId: string,
  url: URL,
  scopeRaw: string | null,
  kindRaw: string | null,
  keyRaw: string | null,
  caller: VaultCaller,
): Promise<Response> {
  const scope = parseAccountScopeKey(scopeRaw);
  const key = parseItemKey(keyRaw);
  const kind = requiredString(kindRaw, 32);
  if (!scope || !key || !kind || !ITEM_KINDS.has(kind)) {
    return json({ ok: false, error: "invalid item" }, { status: 400 });
  }
  const ifRevision = parseIfRevision(url.searchParams.get("ifRevision"));
  if (ifRevision === undefined) return json({ ok: false, error: "invalid revision" }, { status: 400 });
  const clock = writeClock(url.searchParams.get("sentAt"));
  const threshold = staleWriteThreshold(clock, url.searchParams.get("writtenAt"));
  const deviceId = requiredString(url.searchParams.get("deviceId"), 128);
  const updatedAt = new Date(clock.nowMs).toISOString();
  let deleted = false;
  if (ifRevision !== VAULT_REVISION_ABSENT) {
    const eligible = `user_id = ? and scope_key = ? and item_kind = ? and item_key = ? and deleted = 0
      and (updated_at ${ifRevision === null ? "<=" : "="} ? or writer_device_id = ?)`;
    const match = [userId, scope, kind, key, ifRevision ?? threshold, deviceId];
    const remove = env.DB.prepare(`${VAULT_TOMBSTONE} where ${eligible}`).bind(updatedAt, updatedAt, deviceId, ...match);
    let removeMirror: D1PreparedStatement | undefined;
    if (scope === "all" && kind === "integration" && key === "cloud-key-copilot") {
      const primary = await readVaultRow(env, userId, { scope, kind: "provider_api_key", key: "copilot" });
      if (primary?.copilot_cloud) {
        const mirror = await copilotMirror(await vaultKey(env), userId, primary);
        if (mirror === undefined) return vaultUnavailable();
        if (mirror) {
          // Check both revisions and the caller's delete condition in the same
          // transaction. A stale request must not delete a replacement PAT.
          removeMirror = env.DB.prepare(`${VAULT_TOMBSTONE}
            where user_id = ? and scope_key = 'all' and item_kind = 'provider_api_key' and item_key = 'copilot'
              and deleted = 0 and where_scope is null and updated_at = ?
              and exists (select 1 from account_vault_items where ${eligible} and updated_at = ?)
          `).bind(updatedAt, updatedAt, deviceId, userId, primary.updated_at, ...match, mirror.revision);
        }
      }
    }
    const result = removeMirror ? (await env.DB.batch([removeMirror, remove]))[1]! : await remove.run();
    deleted = (result.meta?.changes ?? 0) > 0;
  }
  const checked = ifRevision !== null || url.searchParams.has("writtenAt");
  if (!deleted && checked) {
    const row = await readVaultRow(env, userId, { scope, kind, key });
    const newer = ifRevision !== null || (row !== null && row.updated_at > threshold);
    if (row && !row.deleted && newer) {
      const sealKey = await vaultKey(env);
      if (!sealKey) return vaultUnavailable();
      return json(
        { ok: false, error: "a newer value exists", code: "stale", current: await rowToVaultItem(sealKey, userId, row, caller) },
        { status: 409 },
      );
    }
  }
  return json({ ok: true, deleted });
}

/** At most this many rows in one `PUT vault/where`: one account's copies on the person's computers. */
const MAX_WHERE_ITEMS = 50;
/** Another writer can win the row between the read and the write this many times; then the caller tries again. */
const WHERE_WRITE_TRIES = 5;

/** The stored row a JSON `{ scope, kind, key, was }` entry was made from, unchanged since. */
const SAME_ROW = (row: string, item: string): string =>
  `${row}.deleted = 0 and ${row}.scope_key = json_extract(${item}.value, '$.scope') and ${row}.item_kind = json_extract(${item}.value, '$.kind')
    and ${row}.item_key = json_extract(${item}.value, '$.key') and ${row}.updated_at = json_extract(${item}.value, '$.was')`;

type WhereChange =
  /** One computer (a machine key, or DAEX Cloud's) on or off. */
  | { kind: "machine"; machine: string; on: boolean }
  /** Signed out everywhere: no computer keeps a copy, and the value is gone. */
  | { kind: "end" }
  /** Replace the full machine scope on these rows (null or everywhere clears restrictions). */
  | { kind: "where"; where: WhereScope };

/** Parse the single change mode (`end`, `machine`+`on`, or `where`) from a `PUT vault/where` body. */
function parseWhereChange(body: Record<string, unknown>): WhereChange | null {
  const hasEnd = body.end === true;
  const hasMachine = body.machine !== undefined || body.on !== undefined;
  const hasWhere = "where" in body;
  if ([hasEnd, hasMachine, hasWhere].filter(Boolean).length !== 1) return null;
  if (hasEnd) return { kind: "end" };
  if (hasMachine) {
    const machine = requiredString(body.machine, MAX_MACHINE_KEY_LENGTH);
    return machine && typeof body.on === "boolean" ? { kind: "machine", machine, on: body.on } : null;
  }
  if (body.where === null) return { kind: "where", where: { mode: "everywhere", machines: [] } };
  const parsed = parseWhere(body.where);
  if (!parsed) return null;
  return { kind: "where", where: parsed.mode === "everywhere" ? { mode: "everywhere", machines: [] } : parsed };
}

/** `current` with one computer on or off; null (no choice yet, and none needed) stays null. */
function nextWhere(current: WhereScope | null, change: { machine: string; on: boolean }): WhereScope | null {
  if (!current && change.on) return null;
  const scope: WhereScope = current ?? { mode: "except", machines: [WHERE_AS_BEFORE_KEY] };
  const others = scope.machines.filter((machine) => machine !== change.machine);
  if (scope.mode === "only") return { mode: "only", machines: change.on ? [...others, change.machine] : others };
  if (change.on) return others.length && scope.mode === "except" ? { mode: "except", machines: others } : { mode: "everywhere", machines: [] };
  return { mode: "except", machines: [...(scope.mode === "except" ? others : []), change.machine] };
}

function nextWhereFor(current: WhereScope | null, change: WhereChange): WhereScope | null {
  switch (change.kind) {
    case "end":
      return { mode: "only", machines: [] };
    case "where":
      return change.where;
    case "machine":
      return nextWhere(current, change);
  }
}

/**
 * `PUT vault/where` `{ items: [{scope, kind, key}], machine, on }`,
 * `{ items, where: WhereScope | null }`, or `{ items, end: true }`: which
 * computers these rows are for. One statement changes every row, only while
 * each is still the one read: all of them change or none does, and two
 * computers that change them at once both land. The last writer stays the
 * row's writer: a change of where is never "a newer value" that beats its
 * owner's renewal.
 */
async function handleWhereWrite(request: Request, env: VaultEnv, userId: string): Promise<Response> {
  const parsedBody = await readJsonBodyWithinLimit(request, MAX_VAULT_BODY_BYTES);
  if (!parsedBody.ok) {
    return json(
      { ok: false, error: parsedBody.status === 413 ? "payload too large" : "invalid json" },
      { status: parsedBody.status },
    );
  }
  const body = parsedBody.value;
  if (!isRecord(body) || !Array.isArray(body.items) || !body.items.length || body.items.length > MAX_WHERE_ITEMS) {
    return json({ ok: false, error: "items array required" }, { status: 400 });
  }
  const change = parseWhereChange(body);
  if (!change) return json({ ok: false, error: "invalid where" }, { status: 400 });
  const refs: Array<{ scope: string; kind: string; key: string }> = [];
  for (const value of body.items) {
    const scope = isRecord(value) ? parseAccountScopeKey(value.scope) : null;
    const kind = isRecord(value) ? requiredString(value.kind, 32) : null;
    const key = isRecord(value) ? parseItemKey(value.key) : null;
    // Manage and Use here can change a native default without resending its value.
    const nativeKey = scope === "all" && kind === "provider_api_key"
      && (key === "anthropic" || key === "openai" || key === "antigravity-gemini" || key === "copilot" || key === "xai");
    const isProviderLogin = kind === "provider_login";
    const isIntegration = kind === "integration" && key !== connectionPreferencesVaultKey;
    const isMcpSecret = kind === "secret" && key !== null && key.startsWith("mcp/");
    if (!scope || !key || (!nativeKey && !isProviderLogin && !isIntegration && !isMcpSecret)) {
      return json({ ok: false, error: "invalid item" }, { status: 400 });
    }
    if (change.kind === "end" && !isProviderLogin) {
      return json({ ok: false, error: "invalid item" }, { status: 400 });
    }
    if (isRetiredOpenCodeSignIn(kind, key)) {
      return json({ ok: false, error: OPENCODE_LOGIN_CARRY_RETIRED }, { status: 400 });
    }
    refs.push({ scope, kind, key });
  }
  for (let attempt = 0; attempt < WHERE_WRITE_TRIES; attempt += 1) {
    const writes = new Map<string, { scope: string; kind: string; key: string; was: string; where: string | null }>();
    for (const ref of refs) {
      const row = await readVaultRow(env, userId, ref);
      if (!row || row.deleted) continue;
      const current = await vaultRowWhere(row.copilot_cloud ? await vaultKey(env) : null, userId, row);
      const next = nextWhereFor(current, change);
      if (!next) continue;
      if (next.machines.length > MAX_WHERE_MACHINES) return json({ ok: false, error: "invalid where" }, { status: 400 });
      if (change.kind === "where" && current === null && next.mode === "everywhere") continue;
      const where = JSON.stringify(next);
      if (change.kind !== "end" && where === JSON.stringify(current)) continue;
      if (ref.kind === "integration" && ref.key.startsWith(apiConnectionPrefix)) {
        const key = await vaultKey(env);
        if (!key) return vaultUnavailable();
        const aad = vaultItemAadV2(userId, row.scope_key, row.item_kind, row.item_key);
        const plain = await openValue(key, row.ciphertext, aad);
        const stored = plain && parseStoredApiConnection(plain);
        if (stored && stored.nativeKeyRef && !withinKeyScope(next, stored.where)) {
          return json({ ok: false, error: "This change exceeds the linked key’s computer access." }, { status: 400 });
        }
        if (whereAllowsMachine(next, null, true) && (!stored || isLoopback(new URL(stored.baseUrl)))) {
          return json({ ok: false, error: "This connection cannot run on DAEX Cloud." }, { status: 400 });
        }
      }
      writes.set(`${ref.scope} ${ref.kind} ${ref.key}`, { ...ref, was: row.updated_at, where });
    }
    if (!writes.size) return json({ ok: true, changed: 0 });
    let at = new Date().toISOString();
    const legacy = writes.get("all integration cloud-key-copilot");
    if (legacy && !writes.has("all provider_api_key copilot")) {
      const ref = { scope: "all", kind: "provider_api_key", key: "copilot" };
      const primary = await readVaultRow(env, userId, ref);
      if (primary?.copilot_cloud) {
        const mirror = await copilotMirror(await vaultKey(env), userId, primary);
        if (mirror === undefined) return vaultUnavailable();
        if (mirror && mirror.revision !== legacy.was) continue;
        // Advance both revisions under the same compare-and-set. Null keeps
        // the primary inheriting future changes from the legacy Cloud slot.
        if (mirror) {
          at = nextMirrorRevision(Date.now(), primary.updated_at, mirror.revision);
          writes.set("all provider_api_key copilot", { ...ref, was: primary.updated_at, where: null });
        }
      }
    }
    const items = JSON.stringify([...writes.values()]);
    const releaseMcpOwner =
      (change.kind === "where" && change.where.mode !== "everywhere")
      || (change.kind === "machine" && !change.on)
        ? ", refresh_owner = case when item_kind = 'secret' and refresh_owner is not null then 'released' else refresh_owner end"
        : "";
    const result = await env.DB.prepare(`
      update account_vault_items
      set where_scope = json_extract(item.value, '$.where'), where_at = ?, updated_at = ${NEXT_UPDATED_AT}${change.kind === "end" ? ", deleted = 1, ciphertext = '', refresh_owner = null" : releaseMcpOwner}
      from json_each(?) as item
      where user_id = ? and ${SAME_ROW("account_vault_items", "item")}
        and (
          select count(*) from json_each(?) as other join account_vault_items as row
          where row.user_id = ? and ${SAME_ROW("row", "other")}
        ) = ?
    `).bind(at, at, at, items, userId, items, userId, writes.size).run();
    const changed = result.meta?.changes ?? 0;
    if (changed > 0) return json({ ok: true, changed });
  }
  return json({ ok: false, error: "the sign-in changed at the same time", code: "stale" }, { status: 409 });
}

/**
 * Routes under `/attention/account/vault`. Returns `null` when the path is not
 * ours.
 *
 *   GET    vault?scope&since            items, opened, paged by revision
 *   PUT    vault                        { items: [...] } writes
 *   PUT    vault/where                  which computers rows are for (never a browser)
 *   DELETE vault/<scope>/<kind>/<key>   one removal
 *   GET    vault/item?scope&kind&key    one item, opened (never a browser)
 *   GET    vault/keys?scope[&kind]      live keys only, no value (never a browser)
 *
 * The caller has already authenticated; `userId` is the verified account and
 * every statement is scoped to it. No route names another account, so one
 * cannot be reached by guessing a path.
 */
export async function handleAccountVaultRoute(
  request: Request,
  env: VaultEnv,
  url: URL,
  userId: string,
  route: string[],
  connectionAdmin = false,
): Promise<Response | null> {
  if (route[0] !== "vault") return null;
  if (route.length === 2 && route[1] === "api-connections" && request.method === "GET") {
    if (!connectionAdmin || request.headers.has("origin")) return json({ ok: false }, { status: 403 });
    return readAccountConnections(env, userId, url.searchParams.get("id"), url.searchParams.get("cloud") === "1");
  }
  const caller = vaultCaller(request);

  if (route.length === 1 && request.method === "GET") {
    return await handleRead(env, userId, url, caller);
  }
  if (route.length === 1 && request.method === "PUT") {
    return await handleWrite(request, env, userId, caller);
  }
  if (route.length === 2 && route[1] === "where" && request.method === "PUT") {
    if (request.headers.has("origin")) return json({ ok: false, error: "origin not allowed" }, { status: 403 });
    return await handleWhereWrite(request, env, userId);
  }
  if (route.length === 2 && (route[1] === "item" || route[1] === "keys") && request.method === "GET") {
    // For the account directory's binding: a browser never reaches these
    // (`BROWSER_ACCOUNT_ROUTES` in relay.ts refuses them first). Checked here
    // again so a change to that list cannot open them by accident.
    if (request.headers.has("origin")) return json({ ok: false, error: "origin not allowed" }, { status: 403 });
    return route[1] === "item"
      ? await handleItemRead(env, userId, url, caller)
      : await handleKeysRead(env, userId, url);
  }
  // `/vault/<scope>/<kind>/<key>`. A key with `/` in it arrives encoded
  // (`%2F`) and stays one segment; one a proxy decoded on the way arrives as
  // several, and joining them gives back the same key.
  if (route.length >= 4 && request.method === "DELETE") {
    const keySegments = route.slice(3).map(decodePathSegment);
    return await handleDelete(
      env,
      userId,
      url,
      decodePathSegment(route[1]),
      decodePathSegment(route[2]),
      keySegments.some((segment) => segment === null) ? null : keySegments.join("/"),
      caller,
    );
  }
  return null;
}

// Reuse only catalog fields. Always re-read scope, deletion and revision before
// including a model, even on a warm worker. Never cache a key or header here.
type ConnectionListing = Pick<ApiConnection, "id" | "name" | "models" | "modelNicknames" | "harnesses" | "nativeKeyRef" | "openCodeConsole"> & { apiKeyTested: boolean };
const cloudListings = new Map<string, ConnectionListing>();

async function readCloudConnections(env: VaultEnv, userId: string, key: CryptoKey): Promise<Response> {
  const refs = await env.DB.prepare(`
    select item_key, updated_at, where_scope from account_vault_items
    where user_id = ? and scope_key = 'all' and item_kind = 'integration'
      and deleted = 0 and item_key >= ? and item_key < ? and substr(item_key, 1, ?) = ?
    order by updated_at desc, item_key limit ?
  `).bind(userId, apiConnectionPrefix, API_CONNECTION_PREFIX_END, apiConnectionPrefix.length, apiConnectionPrefix, MAX_ITEMS_PER_ACCOUNT).all<Pick<VaultRowRecord, "item_key" | "updated_at" | "where_scope">>();
  const allowed = refs.results.flatMap(row => {
    const where = storedWhere(row.where_scope);
    if (!where || !whereAllowsMachine(where, null, true)) return [];
    const cacheId = JSON.stringify([userId, row.item_key, row.updated_at]);
    return [{ row, where, cacheId, listing: cloudListings.get(cacheId) }];
  });
  const connections = [];
  let sources: NativeKeySource[] | undefined;
  let remaining = 5000;
  for (let offset = 0; offset < allowed.length && remaining; offset += 32) {
    const page = allowed.slice(offset, offset + 32);
    const misses = page.filter(entry => !entry.listing);
    if (misses.length) {
      // A scope change or rotation between these reads invalidates the match.
      const rows = await env.DB.prepare(`
        select item_key, ciphertext from account_vault_items
        where user_id = ? and scope_key = 'all' and item_kind = 'integration' and deleted = 0
        and (item_key, updated_at) in (select json_extract(value, '$[0]'), json_extract(value, '$[1]') from json_each(?))
      `).bind(userId, JSON.stringify(misses.map(({ row }) => [row.item_key, row.updated_at]))).all<Pick<VaultRowRecord, "item_key" | "ciphertext">>();
      const ciphertext = new Map(rows.results.map(row => [row.item_key, row.ciphertext]));
      for (let i = 0; i < misses.length; i += 8) {
        await Promise.all(misses.slice(i, i + 8).map(async entry => {
          const itemKey = entry.row.item_key;
          const sealed = ciphertext.get(itemKey);
          if (!sealed) return;
          const plain = await openValue(key, sealed, vaultItemAadV2(userId, "all", "integration", itemKey));
          const stored = plain && parseStoredApiConnection(plain);
          if (!stored || apiConnectionPrefix + stored.id !== itemKey || isLoopback(new URL(stored.baseUrl))) return;
          const { id, name, models, modelNicknames, harnesses, nativeKeyRef, openCodeConsole } = stored;
          if (nativeKeyRef && !whereAllowsMachine(stored.where, null, true)) return;
          entry.listing = { id, name, models, modelNicknames, harnesses, nativeKeyRef, openCodeConsole, apiKeyTested: hasTestedApiKey(stored) };
          if (cloudListings.size >= 64) cloudListings.delete(cloudListings.keys().next().value!);
          cloudListings.set(entry.cacheId, entry.listing);
        }));
      }
    }
    for (const { listing, where } of page) {
      // The custom catalog is also read by older directories which would
      // otherwise turn a native Console selection into a daex-<uuid> provider.
      if (!listing || listing.openCodeConsole || (listing.harnesses !== undefined && !listing.harnesses.includes("opencode"))) continue;
      if (listing.nativeKeyRef) {
        sources ??= await nativeKeySources(env, userId, key);
        if (!whereAllowsMachine(linkedKeyScope(listing.nativeKeyRef, where, sources), null, true)) continue;
      }
      const models = listing.models.slice(0, remaining);
      connections.push({ ...listing, models, where });
      remaining -= models.length;
      if (!remaining) break;
    }
  }
  return json({ connections });
}

async function openAccountConnection(userId: string, key: CryptoKey, row: VaultRowRecord, sources?: NativeKeySource[]) {
  const where = storedWhere(row.where_scope) ?? { mode: "everywhere" as const, machines: [] };
  const aad = vaultItemAadV2(userId, row.scope_key, row.item_kind, row.item_key);
  const plain = await openValue(key, row.ciphertext, aad);
  const stored = plain && parseStoredApiConnection(plain);
  if (!stored || apiConnectionPrefix + stored.id !== row.item_key) return null;
  // Sharing can also change independently in Computer settings.
  if (stored.nativeKeyRef) {
    const scope = intersectWhereScopes(stored.where, where);
    stored.where = sources ? linkedKeyScope(stored.nativeKeyRef, scope, sources) : scope;
  } else stored.where = where;
  return { record: stored, revision: row.updated_at };
}

/**
 * Account management, never a machine sync. Only the authenticated directory
 * binding can edit a specific connection on behalf of its signed-in owner.
 * The list is always redacted, including when the phone owns no computers.
 * Machine reads use rowToVaultItem and remain subject to the row's where.
 */
async function readAccountConnections(env: VaultEnv, userId: string, id: string | null, cloud: boolean): Promise<Response> {
  if (id !== null && !apiConnectionId.test(id)) return json({ ok: false }, { status: 400 });
  const key = await vaultKey(env);
  if (!key) return vaultUnavailable();
  if (cloud) return readCloudConnections(env, userId, key);
  const nativeKeys = id ? [] : await nativeKeySources(env, userId, key);
  const rows = id !== null
    ? await env.DB.prepare(`
        select ${VAULT_ROW_COLUMNS} from account_vault_items
        where user_id = ? and scope_key = 'all' and item_kind = 'integration'
          and deleted = 0 and item_key = ? order by item_key
      `).bind(userId, apiConnectionPrefix + id).all<VaultRowRecord>()
    : await env.DB.prepare(`
        select ${VAULT_ROW_COLUMNS} from account_vault_items
        where user_id = ? and scope_key = 'all' and item_kind = 'integration'
          and deleted = 0 and item_key >= ? and item_key < ? and substr(item_key, 1, ?) = ? order by item_key
      `).bind(userId, apiConnectionPrefix, API_CONNECTION_PREFIX_END, apiConnectionPrefix.length, apiConnectionPrefix).all<VaultRowRecord>();
  const entries = [];
  // Decrypt a bounded batch at a time. A damaged entry must not hide unrelated
  // connections or cause the directory to fall back to a general vault read.
  for (let offset = 0; offset < rows.results.length; offset += 8) {
    const batch = await Promise.all(rows.results.slice(offset, offset + 8)
      .map(row => openAccountConnection(userId, key, row, id ? undefined : nativeKeys)));
    for (const value of batch) {
      if (!value) continue;
      if (id) return json(value);
      entries.push(apiConnectionSummary(value.record, value.revision));
    }
  }
  if (id) return rows.results.length ? json({ ok: false }, { status: 503 }) : json({ record: null });
  entries.sort((a, b) => (b.revision ?? "").localeCompare(a.revision ?? ""));
  return json({ connections: entries, ...(nativeKeys.length ? { nativeKeys } : {}) });
}

/* ---- The account directory's Linear lease (directory secret, no account token) ---- */

/** The one item this route can change. */
const LINEAR_LEASE_ITEM = { kind: "integration", key: "linear" } as const;

function linearOAuthRefreshTokenOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || parsed.v !== 1 || parsed.authMode !== "oauth") return null;
    return typeof parsed.refreshToken === "string" && parsed.refreshToken.trim() ? parsed.refreshToken.trim() : null;
  } catch {
    return null;
  }
}

/**
 * `PUT /directory/accounts/<userId>/vault/linear-lease` from the account
 * directory's minute cron: publish a Linear grant the directory renewed but
 * could not publish while the person's request was open (the directory's
 * `linearRenewal.ts`). Directory provenance is the only credential, so the
 * route is as narrow as the job:
 *
 * - It changes only `integration/linear` of one repository scope.
 * - It changes a row only while that row still holds the refresh token the
 *   directory spent (`spentRefreshToken`). That token is dead at Linear, so
 *   such a row can only be replaced by its next turn. A row that was deleted,
 *   or that holds another grant (a new sign-in), is left alone.
 * - The new value must be a Linear OAuth grant, and the row's owner becomes
 *   `refreshOwner` (the directory), as on any renewal.
 *
 * A browser never reaches it: a request with an Origin is refused.
 */
export async function handleDirectoryLinearLeasePublish(
  request: Request,
  env: VaultEnv,
  url: URL,
  checkProvenance: (request: Request, env: VaultEnv) => { ok: true } | { response: Response },
  accountKeysFor: (env: VaultEnv, clerkUserId: string) => Promise<string[]>,
): Promise<Response | null> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 5 || parts[0] !== "directory" || parts[1] !== "accounts" || parts[3] !== "vault" || parts[4] !== "linear-lease") return null;
  if (request.headers.get("origin")) return json({ ok: false, error: "origin not allowed" }, { status: 403 });
  if (request.method !== "PUT") return json({ ok: false, error: "not found" }, { status: 404 });
  const provenance = checkProvenance(request, env);
  if ("response" in provenance) return provenance.response;
  const clerkUserId = requiredString(decodePathSegment(parts[2]), 256);
  if (!clerkUserId) return json({ ok: false, error: "invalid account" }, { status: 400 });
  const parsedBody = await readJsonBodyWithinLimit(request, MAX_VAULT_BODY_BYTES);
  if (!parsedBody.ok) {
    return json(
      { ok: false, error: parsedBody.status === 413 ? "payload too large" : "invalid json" },
      { status: parsedBody.status },
    );
  }
  const body = parsedBody.value;
  if (!isRecord(body)) return json({ ok: false, error: "invalid body" }, { status: 400 });
  const scope = parseAccountScopeKey(typeof body.scope === "string" ? body.scope : null);
  const refreshOwner = requiredString(body.refreshOwner, 128);
  const spent = typeof body.spentRefreshToken === "string" ? body.spentRefreshToken.trim() : "";
  const value = typeof body.value === "string" ? body.value : "";
  const next = linearOAuthRefreshTokenOf(value);
  if (!scope || scope === "all" || !refreshOwner || !spent || !next || next === spent || value.length > 16_384) {
    return json({ ok: false, error: "invalid lease publish" }, { status: 400 });
  }
  const key = await vaultKey(env);
  if (!key) return vaultUnavailable();
  const accountKeys = await accountKeysFor(env, clerkUserId);
  if (accountKeys.length === 0) return json({ ok: false, error: "account sign-in is not configured" }, { status: 503 });

  const now = new Date().toISOString();
  let written = 0;
  for (const accountKey of accountKeys) {
    const row = await readVaultRow(env, accountKey, { scope, ...LINEAR_LEASE_ITEM });
    if (!row || row.deleted) continue;
    const aad = vaultItemAadV2(accountKey, scope, LINEAR_LEASE_ITEM.kind, LINEAR_LEASE_ITEM.key);
    if (linearOAuthRefreshTokenOf(await openValue(key, row.ciphertext, aad)) !== spent) continue;
    const sealed = await sealValue(key, value, aad);
    // The row's own revision guards the gap between this read and the write.
    const result = await env.DB.prepare(`
      update account_vault_items
      set ciphertext = ?, updated_at = ${NEXT_UPDATED_AT}, writer_device_id = ?, refresh_owner = ?, deleted = 0
      where user_id = ? and scope_key = ? and item_kind = ? and item_key = ? and deleted = 0 and updated_at = ?
    `).bind(sealed, now, now, refreshOwner, refreshOwner, accountKey, scope, LINEAR_LEASE_ITEM.kind, LINEAR_LEASE_ITEM.key, row.updated_at).run();
    written += result.meta?.changes ?? 0;
  }
  return json({ ok: true, written });
}
