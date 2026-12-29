import {
  nativeKeyProvider, providerKeyEligible, providerKeyMetadataKey, readProviderKeySettings,
} from "../../../desktop/src/shared/types/apiCredentials";
import {
  CLAUDE_PASS_VAULT_KIND,
  CLOUD_KEY_API_STORE_KIND,
  CLOUD_SIGN_INS,
  CLOUD_SIGN_IN_KEY_KIND,
  CLOUD_SIGN_IN_VAULT_SCOPE,
  LEGACY_CLAUDE_SIGN_IN_KEY,
  CLAUDE_PASS_RETIRED,
  isRetiredClaudeSignIn,
  cleanCloudCloudKey,
  cloudKeyApiStoreRows,
  cloudSignInVaultKey,
  encodeCloudSignIn,
  mirrorCloudKeyToApiStore,
  parseCloudSignIn,
  unmirrorCloudKeyFromApiStore,
  type CloudKeyApiStore,
  type CloudSignInId,
} from "../../../desktop/src/shared/cloudSignIns";
import { isProviderLoginProvider } from "../../../desktop/src/shared/types/providerLogins";
import { PROVIDER_LOGINS_CLOUD_SETTING, readCloudSetting, type ProviderLoginsCloudSetting } from "../../../desktop/src/shared/providerLoginsCloudSetting";
import { reportOperationalFailure } from "../operationalFailures";
import type { CloudAccountSignIn, CloudAccountSignInId, CloudAccountSignInsWithCarried, CloudCarriedSignIns, CloudCarriedSignInsOn } from "./contract";
import {
  FOR_CLOUD_HEADERS,
  callerRelayFetch,
  readVaultItem,
  readVaultKeyList,
  type RelayEnv,
  type VaultKeyRecord,
} from "./accountVault";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson } from "./http";
import { logCloud } from "./store";

/**
 * The account's ADE Cloud sign-ins, for the web (`/cloud/sign-ins`). The push
 * relay refuses every vault route to a browser (a request with an Origin;
 * `BROWSER_ACCOUNT_ROUTES` in its relay.ts), so this route carries the web's
 * reads and writes, with the caller's own bearer: the relay takes the account
 * from the token, so a caller only ever reaches its own vault.
 *
 * The items are the ones the desktop's Settings card and every cloud
 * computer's brain already use, in the stored form all three share
 * (desktop `shared/cloudSignIns.ts`): scope `all`, kind `integration`, key
 * `cloud-key-<id>` for a pasted key, mirrored into the one API key store
 * (kind `provider_api_key`) as the desktop does. A value passes through memory
 * only: never stored here, never logged, never sent back. Answers carry
 * status only.
 */

// The two lists are one: a sign-in the desktop adds must be added here too.
type SameIds = [CloudSignInId] extends [CloudAccountSignInId] ? ([CloudAccountSignInId] extends [CloudSignInId] ? true : never) : never;
const SAME_IDS: SameIds = true;
void SAME_IDS;

const SCOPE = CLOUD_SIGN_IN_VAULT_SCOPE;
const KEY_KIND = CLOUD_SIGN_IN_KEY_KIND;
const PASS_KIND = CLAUDE_PASS_VAULT_KIND;
/** The writer the relay records for these writes. */
const WRITER = "ade-directory-web";
/** The relay's pages include deleted rows, so a long-lived vault takes several; past this many the read counts as failed. */
const VAULT_PAGES = 25;

const unavailable = () => fail("unavailable", "DAEX can't reach your account's sign-ins right now. Try again soon.", 503);

type VaultItem = { kind?: unknown; key?: unknown; value?: unknown; deleted?: unknown; withheld?: unknown };

/** Every live item of the account-wide vault, or null when the vault didn't answer (or had more pages than `VAULT_PAGES`). */
async function readItems(env: RelayEnv, authorization: string, options?: { forCloud?: boolean }): Promise<VaultItem[] | null> {
  const relay = callerRelayFetch(env, authorization, options?.forCloud ? FOR_CLOUD_HEADERS : undefined);
  if (!relay) return null;
  const items: VaultItem[] = [];
  let since: string | null = null;
  try {
    for (let page = 0; ; page += 1) {
      // Still more after the cap: a partial list would read as complete (a delete would miss passes).
      if (page >= VAULT_PAGES) {
        logCloud("cloud.sign_ins_read_too_long", { pages: page });
        return null;
      }
      const response = await relay(`/attention/account/vault?scope=${SCOPE}${since ? `&since=${encodeURIComponent(since)}` : ""}`);
      if (!response.ok) {
        logCloud("cloud.sign_ins_read_refused", { status: response.status });
        return null;
      }
      const body = await response.json() as { items?: VaultItem[]; truncated?: unknown; cursor?: unknown };
      for (const item of body.items ?? []) if (item.deleted !== true) items.push(item);
      if (body.truncated !== true || typeof body.cursor !== "string") break;
      since = body.cursor;
    }
  } catch (error) {
    logCloud("cloud.sign_ins_read_failed", { error: error instanceof Error ? error.name : "unknown" });
    return null;
  }
  return items;
}

/** The carried sign-ins' vault keys by provider, from the `provider_login` key names only (`<provider>/<origin12>.<slot>`). */
function carriedKeysOf(keys: Array<{ kind?: unknown; key?: unknown }>): Map<string, string[]> {
  const byProvider = new Map<string, string[]>();
  for (const item of keys) {
    if (item.kind !== PROVIDER_LOGIN_KIND || typeof item.key !== "string") continue;
    const provider = item.key.split("/")[0] ?? "";
    if (provider === "claude" || provider === "codex" || provider === "antigravity" || provider === "proxy") continue; // Retired copies cannot sign in here.
    if (isProviderLoginProvider(provider)) byProvider.set(provider, [...(byProvider.get(provider) ?? []), item.key]);
  }
  return byProvider;
}

/** Provider sign-ins carried to ADE Cloud. */
function carriedOf(byProvider: Map<string, string[]>): CloudCarriedSignIns {
  const carried: CloudCarriedSignIns = { antigravity: false };
  for (const provider of byProvider.keys()) carried[provider] = true;
  return carried;
}

/**
 * The account setting `providerLogins.cloud` from the relay's account
 * settings (one page of scope `all`), or undefined when it couldn't be read.
 * Absent from the page: never set (every carried sign-in on).
 */
async function readCloudSignInSetting(env: RelayEnv, authorization: string): Promise<ProviderLoginsCloudSetting | undefined> {
  const relay = callerRelayFetch(env, authorization);
  if (!relay) return undefined;
  try {
    const response = await relay("/attention/account/settings?scope=all");
    if (!response.ok) {
      logCloud("cloud.sign_ins_setting_read_refused", { status: response.status });
      return undefined;
    }
    const body = await response.json() as { settings?: Array<{ key?: unknown; value?: unknown; deleted?: unknown }>; truncated?: unknown };
    const row = (body.settings ?? []).find((setting) => setting.key === PROVIDER_LOGINS_CLOUD_SETTING);
    if (row) return readCloudSetting(row.deleted === true ? null : row.value);
    // More pages than one: the setting may be on a later one.
    return body.truncated === true ? undefined : readCloudSetting(null);
  } catch (error) {
    logCloud("cloud.sign_ins_setting_read_failed", { error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

/** Of the carried sign-ins, the ones the setting leaves on for DAEX Cloud. */
function carriedOnOf(byProvider: Map<string, string[]>, setting: ProviderLoginsCloudSetting): CloudCarriedSignInsOn {
  const providers: Partial<Record<string, boolean>> = {};
  for (const [provider, keys] of byProvider) {
    if (keys.some((key) => !setting.off.includes(key))) providers[provider] = true;
  }
  return { enabled: setting.enabled, providers };
}

const PROVIDER_LOGIN_KIND = "provider_login";

/**
 * The live sign-in items, read through the relay's narrow routes: the key
 * list (no values), then only the sign-in items it names, so no other
 * credential of the account is opened. On a relay without those routes, the
 * old full read. `carried` comes from key names alone.
 */
async function readSignInItems(env: RelayEnv, authorization: string): Promise<{ items: VaultItem[] | null; carried: Map<string, string[]> | null }> {
  const listed = await readVaultKeyList(env, authorization, SCOPE);
  if (!listed.ok && listed.reason === "failed") return { items: null, carried: null };
  if (listed.ok) {
    const signInKeys = new Set(CLOUD_SIGN_INS.map((spec) => cloudSignInVaultKey(spec.id)));
    const apiStoreKeys = new Set<string>(["anthropic"]);
    for (const provider of ["anthropic", "openai", "antigravity-gemini"]) signInKeys.add(providerKeyMetadataKey(provider));
    for (const spec of CLOUD_SIGN_INS) {
      const rows = cloudKeyApiStoreRows(spec.id);
      if (rows) {
        apiStoreKeys.add(rows.cloud);
        apiStoreKeys.add(rows.own);
      }
    }
    const wanted = listed.value.filter((row: VaultKeyRecord) =>
      (row.kind === KEY_KIND && signInKeys.has(row.key))
      || (row.kind === CLOUD_KEY_API_STORE_KIND && apiStoreKeys.has(row.key)),
    );
    const carried = carriedKeysOf(listed.value);
    const reads = await Promise.all(wanted.map((row) => readVaultItem(env, authorization, row, { forCloud: true })));
    if (reads.every((read) => read.ok)) {
      return { items: reads.flatMap((read) => (read.ok && read.value ? [read.value] : [])), carried };
    }
    if (reads.some((read) => !read.ok && read.reason === "failed")) return { items: null, carried };
    const items = await readItems(env, authorization, { forCloud: true });
    return { items, carried };
  }
  const items = await readItems(env, authorization, { forCloud: true });
  return { items, carried: items ? carriedKeysOf(items) : null };
}

async function statusOf(env: RelayEnv, authorization: string): Promise<CloudAccountSignInsWithCarried> {
  const [{ items, carried: carriedKeys }, setting] = await Promise.all([
    readSignInItems(env, authorization),
    readCloudSignInSetting(env, authorization),
  ]);
  const carried = carriedKeys ? carriedOf(carriedKeys) : null;
  const carriedOn = carriedKeys && setting ? carriedOnOf(carriedKeys, setting) : null;
  const found = new Map<string, number | null>();
  const apiStoreFound = new Set<string>();
  const withheld = new Set<string>();
  for (const item of items ?? []) {
    if (typeof item.key !== "string") continue;
    if (item.kind === CLOUD_KEY_API_STORE_KIND && item.withheld === true) {
      withheld.add(item.key);
    } else if (item.kind === KEY_KIND && item.key !== LEGACY_CLAUDE_SIGN_IN_KEY) {
      const stored = parseCloudSignIn(item.value, (token) => token.trim().length > 0);
      if (stored) found.set(item.key, stored.savedAt);
    } else if (item.kind === CLOUD_KEY_API_STORE_KIND && typeof item.value === "string" && item.value.trim().length > 0) {
      apiStoreFound.add(item.key);
    }
  }
  let unreadable = false;
  function eligibility(provider: string, saved: boolean) {
    const native = nativeKeyProvider(provider);
    if (!native) return {};
    const meta = items?.find(item => item.kind === KEY_KIND && item.key === providerKeyMetadataKey(native));
    try {
      const settings = readProviderKeySettings(typeof meta?.value === "string" ? meta.value : null);
      return {
        ...settings,
        eligibleForAutomaticUse: saved && providerKeyEligible(settings),
        eligibleForExplicitUse: saved && providerKeyEligible(settings, true),
      };
    } catch {
      unreadable = true;
      return { eligibleForAutomaticUse: false, eligibleForExplicitUse: false };
    }
  }
  const signIns: CloudAccountSignIn[] = CLOUD_SIGN_INS.map((spec) => {
    const id: CloudAccountSignInId = spec.id;
    const keyOf = cloudSignInVaultKey(id);
    const rows = cloudKeyApiStoreRows(id);
    const excluded = (id === "codex" || id === "antigravity") && rows && withheld.has(rows.own);
    const hasApiStoreRow = rows ? (apiStoreFound.has(rows.cloud) || apiStoreFound.has(rows.own)) : false;
    return {
      id,
      label: spec.label,
      providers: [...spec.providers],
      method: spec.method,
      keyName: spec.keyName,
      keyUrl: spec.keyUrl,
      saved: !excluded && (found.has(keyOf) || hasApiStoreRow),
      ...eligibility(id, !excluded && (found.has(keyOf) || hasApiStoreRow)),
      savedAt: excluded ? null : found.get(keyOf) ?? null,
    };
  });
  if (apiStoreFound.has("anthropic")) signIns.push({
    id: "claude", label: "Claude Code", providers: ["claude"], method: "key", keyName: "Anthropic API key",
    keyUrl: null, saved: true, savedAt: null, ...eligibility("claude", true),
  });
  return { signIns, unknown: items === null || unreadable, ...(carried ? { carried } : {}), ...(carriedOn ? { carriedOn } : {}) };
}

/** One write of one item through the relay. True when it landed. */
async function writeItem(env: RelayEnv, authorization: string, item: { kind: string; key: string; value: string }): Promise<boolean> {
  const relay = callerRelayFetch(env, authorization);
  if (!relay) return false;
  const at = new Date().toISOString();
  try {
    const response = await relay("/attention/account/vault", {
      method: "PUT",
      body: JSON.stringify({ deviceId: WRITER, sentAt: at, items: [{ scope: SCOPE, ...item, writtenAt: at }] }),
    });
    if (response.ok) await response.body?.cancel().catch(() => {});
    else logCloud("cloud.sign_ins_write_refused", { status: response.status });
    if (item.kind === CLOUD_KEY_API_STORE_KIND && response.status >= 500) reportOperationalFailure("cloud.sign_in_mirror_write_failed");
    return response.ok;
  } catch (error) {
    logCloud("cloud.sign_ins_write_failed", { error: error instanceof Error ? error.name : "unknown" });
    if (item.kind === CLOUD_KEY_API_STORE_KIND) reportOperationalFailure("cloud.sign_in_mirror_write_failed");
    return false;
  }
}

async function deleteItem(env: RelayEnv, authorization: string, kind: string, key: string): Promise<boolean> {
  const relay = callerRelayFetch(env, authorization);
  if (!relay) return false;
  try {
    const response = await relay(`/attention/account/vault/${SCOPE}/${encodeURIComponent(kind)}/${encodeURIComponent(key)}?deviceId=${WRITER}`, { method: "DELETE" });
    await response.body?.cancel().catch(() => {});
    if (kind === CLOUD_KEY_API_STORE_KIND && response.status >= 500) reportOperationalFailure("cloud.sign_in_mirror_delete_failed");
    return response.ok;
  } catch (error) {
    logCloud("cloud.sign_ins_delete_failed", { error: error instanceof Error ? error.name : "unknown" });
    if (kind === CLOUD_KEY_API_STORE_KIND) reportOperationalFailure("cloud.sign_in_mirror_delete_failed");
    return false;
  }
}

/** One live item's value; null when absent; undefined when the vault didn't answer. A relay without the item route takes the full read. */
async function readOneValue(
  env: RelayEnv,
  authorization: string,
  kind: string,
  key: string,
  options?: { forCloud?: boolean },
): Promise<string | null | undefined> {
  const read = await readVaultItem(env, authorization, { scope: SCOPE, kind, key }, options);
  if (read.ok) return read.value?.value ?? null;
  if (read.reason === "failed") return undefined;
  const items = await readItems(env, authorization, options);
  if (!items) return undefined;
  const item = items.find((row) => row.kind === kind && row.key === key);
  return typeof item?.value === "string" ? item.value : null;
}

/**
 * The one API key store (`provider_api_key`), which cloud computers read
 * before `cloud-key-<id>`: a key saved or removed here must change it the way
 * the desktop does (`mirrorCloudKeyToApiStore`), or a cloud computer keeps the
 * older key.
 */
function apiStoreOf(env: RelayEnv, authorization: string, options?: { forCloud?: boolean }): CloudKeyApiStore {
  return {
    read: async (key) => {
      const value = await readOneValue(env, authorization, CLOUD_KEY_API_STORE_KIND, key, options);
      return value === undefined ? undefined : value?.trim() || null;
    },
    write: (key, token) => writeItem(env, authorization, { kind: CLOUD_KEY_API_STORE_KIND, key, value: token }),
    remove: (key) => deleteItem(env, authorization, CLOUD_KEY_API_STORE_KIND, key),
  };
}

/** The key a sign-in's item holds now (null when none); undefined when the vault didn't answer. */
async function heldKeyOf(
  env: RelayEnv,
  authorization: string,
  id: CloudSignInId,
  options?: { forCloud?: boolean },
): Promise<string | null | undefined> {
  const raw = await readOneValue(env, authorization, KEY_KIND, cloudSignInVaultKey(id), options);
  return raw === undefined ? undefined : parseCloudSignIn(raw)?.token ?? null;
}

/** Whether the account currently has a saved Cloud sign-in API key readable by DAEX Cloud computers for `id`. */
export async function hasSavedCloudSignInKey(env: RelayEnv, authorization: string | null, id: CloudSignInId | "claude", explicit = false): Promise<boolean> {
  if (!authorization) return false;
  const forCloud = { forCloud: true };
  const native = nativeKeyProvider(id);
  if (native) {
    const meta = await readOneValue(env, authorization, KEY_KIND, providerKeyMetadataKey(native), forCloud);
    try {
      if (meta === undefined || !providerKeyEligible(readProviderKeySettings(meta), explicit)) return false;
    } catch {
      return false;
    }
  }
  // Claude subscriptions never travel. Only the native pay-as-you-go key
  // delivered by the relay to a Cloud reader can authorize a chat.
  if (id === "claude") return Boolean(await apiStoreOf(env, authorization, forCloud).read("anthropic"));
  const rows = cloudKeyApiStoreRows(id);
  if (rows && (id === "codex" || id === "antigravity")) {
    // A scoped native key is authoritative on current brains. A withheld
    // default must not be advertised through a legacy Cloud mirror.
    const primary = await readVaultItem(env, authorization,
      { scope: SCOPE, kind: CLOUD_KEY_API_STORE_KIND, key: rows.own }, forCloud);
    if ((!primary.ok && primary.reason === "failed") || (primary.ok && primary.value?.withheld)) return false;
    if (primary.ok && primary.value?.value?.trim()) return true;
  }
  const key = await heldKeyOf(env, authorization, id, forCloud);
  if (typeof key === "string" && key.trim().length > 0) return true;
  if (!rows) return false;
  const store = apiStoreOf(env, authorization, forCloud);
  const cloudCopy = await store.read(rows.cloud);
  if (typeof cloudCopy === "string" && cloudCopy.trim().length > 0) return true;
  const ownCopy = await store.read(rows.own);
  return typeof ownCopy === "string" && ownCopy.trim().length > 0;
}

function signInIdOf(raw: string | undefined): CloudAccountSignInId | null {
  if (raw === "claude") return raw; // DELETE still purges old items. PUT must return 410.
  return CLOUD_SIGN_INS.find((spec) => spec.id === raw)?.id ?? null;
}

/** `/cloud/sign-ins[/:id]`. */
export async function routeAccountSignIns(request: Request, path: string, env: RelayEnv, now: number): Promise<Response> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return fail("unauthorized", "Sign in to DAEX to use DAEX Cloud.", 401);
  const rest = path.split("/").slice(3);
  const id = rest.length === 1 ? signInIdOf(rest[0]) : null;
  if (request.method === "PUT" && id === "claude") return fail("bad_request", CLAUDE_PASS_RETIRED, 410);
  if (!callerRelayFetch(env, authorization)) return unavailable();
  if (rest.length === 0) {
    return request.method === "GET" ? json(await statusOf(env, authorization)) : fail("not_found", "DAEX Cloud has no such sign-in.", 404);
  }
  if (!id) return fail("not_found", "DAEX Cloud has no such sign-in.", 404);

  // Only old provider_login rows are removed here. Saved API keys have a separate lifecycle.
  let removedLegacyLogins = false;
  if (request.method === "DELETE" && (id === "codex" || id === "antigravity")) {
    const listed = await readVaultKeyList(env, authorization, SCOPE, PROVIDER_LOGIN_KIND);
    const items = listed.ok ? listed.value : listed.reason === "no_route" ? await readItems(env, authorization) : null;
    if (!items) return unavailable();
    for (const item of items) {
      if (item.kind !== PROVIDER_LOGIN_KIND || typeof item.key !== "string" || !item.key.startsWith(`${id}/`)) continue;
      if (!await deleteItem(env, authorization, PROVIDER_LOGIN_KIND, item.key)) return unavailable();
      removedLegacyLogins = true;
    }
  }

  if (request.method === "PUT") {
    const body = await readJson(request);
    if (!body) return fail("bad_request", UNREADABLE_REQUEST_MESSAGE, 400);
    const cleaned = cleanCloudCloudKey(body.key);
    if (!cleaned.ok) return fail("bad_request", cleaned.message, 400);
    const landed = await writeItem(env, authorization, { kind: KEY_KIND, key: cloudSignInVaultKey(id), value: encodeCloudSignIn(cleaned.key, now) });
    // Saved but not in the one store: cloud computers would keep the older key.
    if (landed && !(await mirrorCloudKeyToApiStore(apiStoreOf(env, authorization), id, cleaned.key))) {
      logCloud("cloud.cloud_key_mirror_failed", { id });
      return unavailable();
    }
    if (!landed) return unavailable();
    logCloud("cloud.sign_in_saved", { id });
    return json(await statusOf(env, authorization));
  }

  if (request.method === "DELETE") {
    if (id === "claude") {
      // Every pass, and the single item of older versions: the Settings card's Remove. Key names only.
      const listed = await readVaultKeyList(env, authorization, SCOPE, PASS_KIND);
      const items = listed.ok ? listed.value : listed.reason === "no_route" ? await readItems(env, authorization) : null;
      if (!items) return unavailable();
      const keys = items.flatMap((item) => (item.kind === PASS_KIND && typeof item.key === "string" && isRetiredClaudeSignIn(item.kind, item.key) ? [item.key] : []));
      for (const key of keys) if (!await deleteItem(env, authorization, PASS_KIND, key)) return unavailable();
      if (!await deleteItem(env, authorization, KEY_KIND, LEGACY_CLAUDE_SIGN_IN_KEY)) return unavailable();
    } else {
      const held = await heldKeyOf(env, authorization, id);
      if (held === undefined) return unavailable();
      const store = apiStoreOf(env, authorization);
      const rows = cloudKeyApiStoreRows(id);
      const cloudCopy = rows ? await store.read(rows.cloud) : null;
      if (cloudCopy === undefined) return unavailable();
      const ownCopy = rows ? await store.read(rows.own) : null;
      if (ownCopy === undefined) return unavailable();
      const hadCloudOwned = held !== null || (typeof cloudCopy === "string" && cloudCopy.trim().length > 0) || removedLegacyLogins;
      const hasOwnCopy = typeof ownCopy === "string" && ownCopy.trim().length > 0;
      if (!hadCloudOwned && hasOwnCopy) {
        return fail(
          "conflict",
          "This key is shared from your computer's API keys. Remove it from Providers on your computer, or save a separate key here.",
          409,
        );
      }
      // A copy left in the one store would still sign cloud computers in. It goes
      // first: the item names the key, so a failed removal can be tried again.
      if (!(await unmirrorCloudKeyFromApiStore(store, id, held))) {
        logCloud("cloud.cloud_key_unmirror_failed", { id });
        return unavailable();
      }
      if (!await deleteItem(env, authorization, KEY_KIND, cloudSignInVaultKey(id))) return unavailable();
    }
    logCloud("cloud.sign_in_removed", { id });
    return json(await statusOf(env, authorization));
  }
  return fail("not_found", "DAEX Cloud has no such sign-in.", 404);
}
