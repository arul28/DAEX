import { DAEX_CLOUD_WHERE_KEY } from "../whereScope";
import {
  CLAUDE_SETUP_VAULT_KEY, cloudClaudeAccountName, cloudClaudeAccountOfKey, cloudClaudeVaultKey, isClaudeSetupToken, isClaudeSetupVaultKey,
} from "../../../desktop/src/shared/cloudClaude";
import {
  CLAUDE_SETUP_ID, CODEX_PLAN_ID, MAX_PLAN_ACCOUNTS, planAccountProvider, type PlanAccount,
} from "../../../desktop/src/shared/providerPlans";
import {
  nativeKeyProvider, cloudProviderKeyEligible, providerKeyMetadataKey, readProviderKeySettings,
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
  isRetiredLoginCopy,
  isLegacyCopilotMirror,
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
import { isCodexPlanId } from "../../../desktop/src/shared/providerPlans";
import { planProvidersOn } from "./planSwitch";
import { codexPlansOn, listCodexPlans, readCodexSignIn, removeCodexPlan, serveCodexToken, startCodexSignIn } from "../codexPlan/plan";
import { requestMachineKey } from "../machineGrants";
import { reportOperationalFailure } from "../operationalFailures";
import { CLOUD_INSTANCE_HEADER, CLOUD_INSTANCE_ID } from "./contract";
import type { CloudAccountSignIn, CloudAccountSignInId, CloudAccountSignInsWithCarried, CloudCarriedSignIns, CloudCarriedSignInsOn } from "./contract";
import {
  FOR_CLOUD_HEADERS,
  callerRelayFetch,
  readVaultItem,
  readVaultKeyList,
  writeVaultItem,
  type RelayEnv,
  type VaultKeyRecord,
} from "./accountVault";
import { UNREADABLE_REQUEST_MESSAGE, fail, json, readJson, tooManyRequests } from "./http";
import { logCloud, reportCloudFailure, takeRequest } from "./store";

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

type VaultItem = { where?: unknown; updatedAt?: string; keyRevision?: string; kind?: unknown; key?: unknown; value?: unknown; deleted?: unknown; withheld?: unknown };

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
    if (!item.key.includes("/") || provider === "claude" || isRetiredLoginCopy(item.kind, item.key)) continue;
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
    for (const provider of ["anthropic", "openai", "antigravity-gemini", "copilot", "xai"]) signInKeys.add(providerKeyMetadataKey(provider));
    for (const spec of CLOUD_SIGN_INS) {
      const rows = cloudKeyApiStoreRows(spec.id);
      if (rows) {
        signInKeys.add(providerKeyMetadataKey(rows.cloud));
        apiStoreKeys.add(rows.cloud);
        apiStoreKeys.add(rows.own);
      }
    }
    const wanted = listed.value.filter((row: VaultKeyRecord) =>
      (row.kind === KEY_KIND && (signInKeys.has(row.key) || isClaudeSetupVaultKey(row.key)))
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

async function statusOf(env: RelayEnv, authorization: string, userId: string, now: number): Promise<CloudAccountSignInsWithCarried> {
  const [{ items, carried: carriedKeys }, setting, plansOn, codex] = await Promise.all([
    readSignInItems(env, authorization),
    readCloudSignInSetting(env, authorization),
    planProvidersOn(env, userId, now),
    listCodexPlans(env, userId, now).catch((error: unknown) => {
      reportCloudFailure("codex_plan.list_failed", { userId, error: error instanceof Error ? error.name : "unknown" });
      return null;
    }),
  ]);
  const carried = carriedKeys ? carriedOf(carriedKeys) : null;
  const carriedOn = carriedKeys && setting ? carriedOnOf(carriedKeys, setting) : null;
  const found = new Map<string, number | null>();
  const claudeAccounts: PlanAccount[] = [];
  const apiStoreFound = new Set<string>();
  const withheld = new Set<string>();
  for (const item of items ?? []) {
    if (typeof item.key !== "string") continue;
    if (item.kind === CLOUD_KEY_API_STORE_KIND && item.withheld === true) {
      withheld.add(item.key);
    } else if (item.kind === KEY_KIND && item.key !== LEGACY_CLAUDE_SIGN_IN_KEY) {
      const stored = parseCloudSignIn(item.value, (token) => token.trim().length > 0);
      const claudeAccount = cloudClaudeAccountOfKey(item.key);
      if (stored && claudeAccount) claudeAccounts.push({ id: claudeAccount, name: stored.name ?? "Claude", savedAt: stored.savedAt });
      else if (stored) found.set(item.key, stored.savedAt);
    } else if (item.kind === CLOUD_KEY_API_STORE_KIND && typeof item.value === "string" && item.value.trim().length > 0) {
      apiStoreFound.add(item.key);
    }
  }
  let unreadable = false;
  function eligibility(provider: string, saved: boolean) {
    const native = nativeKeyProvider(provider);
    if (!native) return {};
    const primary = items?.find(item => item.kind === CLOUD_KEY_API_STORE_KIND && item.key === native);
    const dedicated = items?.find(item => item.kind === CLOUD_KEY_API_STORE_KIND && item.key === native + "#ade-cloud");
    const row = dedicated ?? primary;
    const metadata = (name: string) => items?.find(item => item.kind === KEY_KIND && item.key === providerKeyMetadataKey(name));
    // Older Cloud-only Gemini saves used the unsuffixed companion.
    const meta = dedicated ? metadata(native + "#ade-cloud") ?? (!primary ? metadata(native) : undefined) : metadata(native);
    try {
      const settings = readProviderKeySettings(typeof meta?.value === "string" ? meta.value : null,
        row, meta);
      return {
        ...settings,
        eligibleForAutomaticUse: saved && cloudProviderKeyEligible(settings),
        eligibleForExplicitUse: saved && cloudProviderKeyEligible(settings, true),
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
    // Match savedKeyToken on the computer. A unified scope exclusion
    // revokes Cloud use even if a legacy mirror is still readable.
    const native = !!nativeKeyProvider(id);
    const excluded = native && rows && (withheld.has(rows.own) || withheld.has(rows.cloud));
    const hasApiStoreRow = rows ? (apiStoreFound.has(rows.cloud) || apiStoreFound.has(rows.own)) : false;
    // An integration-only legacy key is not a credential the native chat
    // host can bind. Do not offer a route that would fail after boot.
    const saved = !excluded && ((!native && found.has(keyOf)) || hasApiStoreRow);
    return {
      id,
      label: spec.label,
      providers: [...spec.providers],
      method: spec.method,
      keyName: spec.keyName,
      keyUrl: spec.keyUrl,
      saved,
      ...eligibility(id, saved),
      savedAt: excluded ? null : found.get(keyOf) ?? null,
    };
  });
  // A setup token is never an API key or a carried computer login. The row
  // stays while the switch is off, so a saved token can still be disconnected.
  signIns.push({
    enabled: plansOn.claude,
    id: CLAUDE_SETUP_ID, label: "Claude subscription", providers: [], method: "key", keyName: "Setup token",
    keyUrl: null, saved: found.has(CLAUDE_SETUP_VAULT_KEY), savedAt: found.get(CLAUDE_SETUP_VAULT_KEY) ?? null,
    accounts: claudeAccounts.sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0) || a.id.localeCompare(b.id)),
  });
  signIns.push({
    enabled: plansOn.codex,
    id: CODEX_PLAN_ID, label: "ChatGPT subscription", providers: [], method: "device", keyName: "ChatGPT sign-in",
    keyUrl: null, saved: Boolean(codex?.main), savedAt: codex?.main?.savedAt ?? null, accounts: codex?.accounts ?? [],
    ...(codex?.main ? { name: codex.main.name, ...(codex.main.needsSignIn ? { needsSignIn: true } : {}) } : {}),
  });
  if (apiStoreFound.has("anthropic")) signIns.push({
    id: "claude", label: "Claude Code", providers: ["claude"], method: "key", keyName: "Anthropic API key",
    keyUrl: null, saved: true, savedAt: null, ...eligibility("claude", true),
  });
  return { signIns, unknown: items === null || codex === null || unreadable, ...(carried ? { carried } : {}), ...(carriedOn ? { carriedOn } : {}) };
}

/** One write of one item through the relay. True when it landed. */
async function writeItem(env: RelayEnv, authorization: string, item: { kind: string; key: string; value: string; where?: { mode: "only"; machines: string[] } }): Promise<boolean> {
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

async function deleteItem(env: RelayEnv, authorization: string, kind: string, key: string, ifRevision?: string): Promise<boolean> {
  const relay = callerRelayFetch(env, authorization);
  if (!relay) return false;
  try {
    const query = ifRevision ? "ifRevision=" + encodeURIComponent(ifRevision) : "deviceId=" + WRITER;
    const response = await relay(`/attention/account/vault/${SCOPE}/${encodeURIComponent(kind)}/${encodeURIComponent(key)}?${query}`, { method: "DELETE" });
    await response.body?.cancel().catch(() => {});
    if (kind === CLOUD_KEY_API_STORE_KIND && response.status >= 500) reportOperationalFailure("cloud.sign_in_mirror_delete_failed");
    return response.ok;
  } catch (error) {
    logCloud("cloud.sign_ins_delete_failed", { error: error instanceof Error ? error.name : "unknown" });
    if (kind === CLOUD_KEY_API_STORE_KIND) reportOperationalFailure("cloud.sign_in_mirror_delete_failed");
    return false;
  }
}

/** Keep the revision and withholding decision when falling back to older relays. */
async function readOneItem(
  env: RelayEnv,
  authorization: string,
  kind: string,
  key: string,
  options?: { forCloud?: boolean },
): Promise<VaultItem | null | undefined> {
  const read = await readVaultItem(env, authorization, { scope: SCOPE, kind, key }, options);
  if (read.ok) return read.value;
  if (read.reason === "failed") return undefined;
  const items = await readItems(env, authorization, options);
  if (!items) return undefined;
  return items.find(row => row.kind === kind && row.key === key && !row.deleted) ?? null;
}

async function readOneValue(...args: Parameters<typeof readOneItem>): Promise<string | null | undefined> {
  const item = await readOneItem(...args);
  if (item === undefined) return undefined;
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

export async function eligibleCloudKey(env: RelayEnv, authorization: string | null, id: CloudSignInId | "claude", explicit: boolean) {
  const native = nativeKeyProvider(id);
  if (!native || !authorization) return null;
  const forCloud = { forCloud: true };
  const [primary, dedicated] = await Promise.all([
    readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, native, forCloud),
    id === "claude" ? null : readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, native + "#ade-cloud", forCloud),
  ]);
  if (primary === undefined || primary?.withheld || dedicated === undefined || dedicated?.withheld) return null;
  const row = dedicated ?? primary;
  const metadata = (name: string) => readOneItem(env, authorization, KEY_KIND, providerKeyMetadataKey(name), forCloud);
  let meta = await metadata(dedicated ? native + "#ade-cloud" : native);
  if (dedicated && !primary && meta === null) meta = await metadata(native);
  if (meta === undefined || meta?.withheld) return null;
  try {
    const settings = readProviderKeySettings(typeof meta?.value === "string" ? meta.value : null,
      row, meta);
    return typeof row?.value === "string" && row.value.trim().length > 0 && cloudProviderKeyEligible(settings, explicit)
      ? settings : null;
  } catch {
    return null;
  }
}

/** Whether the account currently has a saved Cloud sign-in API key readable by DAEX Cloud computers for `id`. */
export async function hasSavedCloudSignInKey(env: RelayEnv, authorization: string | null, id: CloudSignInId | "claude", explicit = false): Promise<boolean> {
  if (!authorization) return false;
  const forCloud = { forCloud: true };
  if (nativeKeyProvider(id)) return !!await eligibleCloudKey(env, authorization, id, explicit);
  if (id === "claude") return false;
  const rows = cloudKeyApiStoreRows(id);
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

type WaitUntil = (promise: Promise<unknown>) => void;

/** Keeps an upstream exchange, refresh-token rotation, or revocation running to completion even if the caller disconnects. */
function runToCompletion<T>(promise: Promise<T>, waitUntil?: WaitUntil): Promise<T> {
  waitUntil?.(promise.then(() => undefined, () => undefined));
  return promise;
}

/**
 * `/cloud/sign-ins/<codex id>/...`: the ChatGPT sign-in and, for a registered
 * Cloud computer only, its current access token. Disconnecting is in
 * `routeAccountSignIns`, and works with the switch off.
 */
async function routeCodexPlan(request: Request, rest: string[], env: RelayEnv, userId: string, now: number, waitUntil?: WaitUntil): Promise<Response> {
  const [id, action, signInId] = rest;
  const notFound = () => fail("not_found", "DAEX Cloud has no such sign-in.", 404);
  if (request.method !== "POST" || !id || (rest.length !== 2 && rest.length !== 3)) return notFound();
  // A computer that asks for a token knows the plans, so only the switch counts.
  if (!(action === "token" ? codexPlansOn(env) : (await planProvidersOn(env, userId, now)).codex)) return fail("switched_off", "ChatGPT sign-ins for all Cloud computers are off right now. Sign in to Codex on each Cloud computer.", 410);
  if (action === "sign-in" && rest.length === 3 && signInId) {
    const status = /^[0-9a-f]{32}$/.test(signInId) ? await runToCompletion(readCodexSignIn(env, userId, id, signInId, now), waitUntil) : null;
    return status ? json(status) : notFound();
  }
  if (action === "sign-in" && rest.length === 2) {
    if (!await takeRequest(env, userId, "codex_plan_sign_ins", now)) return tooManyRequests();
    const started = await startCodexSignIn(env, userId, id, now);
    return started.ok ? json(started.signIn) : fail(started.code, started.message, started.status);
  }
  if (action !== "token" || rest.length !== 2) return notFound();
  const instanceId = request.headers.has("origin") ? null : request.headers.get(CLOUD_INSTANCE_HEADER)?.trim() ?? null;
  const callerMachineKey = requestMachineKey(request);
  const computer = instanceId && CLOUD_INSTANCE_ID.test(instanceId) && callerMachineKey ? await env.DB.prepare(
    "select machine_key, status from cloud_computers where user_id = ? and instance_id = ? and deleted_at is null",
  ).bind(userId, instanceId).first<{ machine_key: string | null; status: string }>() : null;
  // A new computer's key is registered a moment after it starts; reject sleeping/stopped computers and known personal machines in that window.
  let allowed = Boolean(computer && callerMachineKey);
  if (allowed && computer) {
    if (computer.machine_key) {
      allowed = computer.machine_key === callerMachineKey;
    } else if (!["running", "provisioning", "waking", "starting", "restarting", "updating"].includes(computer.status)) {
      allowed = false;
    } else {
      const knownMachine = await env.DB.prepare(
        "select 1 as found from machines where user_id = ? and machine_key = ?",
      ).bind(userId, callerMachineKey).first<{ found: number }>();
      if (knownMachine) allowed = false;
    }
  }
  if (!allowed) {
    return fail("forbidden", "Only a DAEX Cloud computer can use this sign-in.", 403);
  }
  const body = await readJson(request);
  const rejected = typeof body?.rejectedSha256 === "string" && /^[0-9a-f]{64}$/.test(body.rejectedSha256) ? body.rejectedSha256 : null;
  const outcome = await runToCompletion(serveCodexToken(env, userId, id, rejected, now), waitUntil);
  if (outcome.kind === "token") return json(outcome.token);
  if (outcome.kind === "not_connected") return fail("not_connected", "No ChatGPT account is saved here.", 404);
  if (outcome.kind === "needs_sign_in") return fail("needs_sign_in", "ChatGPT ended this sign-in. Sign in again.", 409);
  const response = fail("unavailable", "DAEX couldn't renew this ChatGPT sign-in right now.", 503);
  response.headers.set("retry-after", String(outcome.retryAfterSec));
  return response;
}

/** `/cloud/sign-ins[/:id]`. */
export async function routeAccountSignIns(request: Request, path: string, env: RelayEnv, userId: string, now: number, waitUntil?: WaitUntil): Promise<Response> {
  const authorization = request.headers.get("authorization");
  if (!authorization) return fail("unauthorized", "Sign in to DAEX to use DAEX Cloud.", 401);
  const rest = path.split("/").slice(3);
  if (isCodexPlanId(rest[0])) {
    if (request.method !== "DELETE" || rest.length !== 1) return routeCodexPlan(request, rest, env, userId, now, waitUntil);
    await runToCompletion(removeCodexPlan(env, userId, rest[0], now), waitUntil);
    return json(await statusOf(env, authorization, userId, now));
  }
  const id = rest.length === 1 ? signInIdOf(rest[0]) : null;
  if (request.method === "PUT" && id === "claude") return fail("bad_request", CLAUDE_PASS_RETIRED, 410);
  if (!callerRelayFetch(env, authorization)) return unavailable();
  if (rest.length === 0) {
    return request.method === "GET" ? json(await statusOf(env, authorization, userId, now)) : fail("not_found", "DAEX Cloud has no such sign-in.", 404);
  }
  const claudeKey = rest.length === 1 && (rest[0] === CLAUDE_SETUP_ID || planAccountProvider(rest[0]) === "claude") ? cloudClaudeVaultKey(rest[0]) : null;
  if (claudeKey) {
    if (request.method === "DELETE") {
      if (!await deleteItem(env, authorization, KEY_KIND, claudeKey)) return unavailable();
      return json(await statusOf(env, authorization, userId, now));
    }
    if (request.method === "PUT") {
      if (!(await planProvidersOn(env, userId, now)).claude) {
        return fail("bad_request", "Claude setup tokens are off right now. Sign in to Claude on each Cloud computer.", 410);
      }
      const body = await readJson(request);
      const token = typeof body?.key === "string" ? body.key.trim() : "";
      if (!isClaudeSetupToken(token)) return fail("bad_request", "Use the token printed by claude setup-token.", 400);
      let name: string | undefined;
      if (claudeKey !== CLAUDE_SETUP_VAULT_KEY) {
        const held = await readOneValue(env, authorization, KEY_KIND, claudeKey, { forCloud: true });
        if (held === undefined) return unavailable();
        // A new token for an account that is already there keeps its name.
        name = cloudClaudeAccountName(body?.name) ?? parseCloudSignIn(held)?.name;
        if (!name) return fail("bad_request", "Give this Claude account a name of up to 40 characters.", 400);
        if (held === null) {
          const listed = await readVaultKeyList(env, authorization, SCOPE, KEY_KIND);
          const keys = listed.ok ? listed.value : listed.reason === "no_route" ? await readItems(env, authorization, { forCloud: true }) : null;
          if (!keys) return unavailable();
          const added = keys.filter((row) => row.kind === KEY_KIND && typeof row.key === "string" && cloudClaudeAccountOfKey(row.key)).length;
          if (added >= MAX_PLAN_ACCOUNTS - 1) {
            return fail("bad_request", `You can save up to ${MAX_PLAN_ACCOUNTS} Claude accounts. Disconnect one first.`, 400);
          }
        }
      }
      if (!await writeItem(env, authorization, {
        kind: KEY_KIND, key: claudeKey, value: encodeCloudSignIn(token, now, name),
        where: { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] },
      })) return unavailable();
      return json(await statusOf(env, authorization, userId, now));
    }
  }
  if (!id) return fail("not_found", "DAEX Cloud has no such sign-in.", 404);

  // Only old provider_login rows are removed here. Saved API keys have a separate lifecycle.
  let removedLegacyLogins = false;
  if (request.method === "DELETE" && (id === "codex" || id === "antigravity" || id === "copilot" || id === "grok")) {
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
    const cleaned = cleanCloudCloudKey(body.key, id);
    if (!cleaned.ok) return fail("bad_request", cleaned.message, 400);
    // Codex formerly mirrored the Cloud key into an empty default slot.
    // Rotate that exact mirror in place. A different computer key stays
    // untouched, as does a row whose scope is now managed by the user.
    if (id === "codex") {
      const held = await heldKeyOf(env, authorization, id);
      if (held === undefined) return unavailable();
      if (held && held !== cleaned.key) {
        const own = await readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, "openai", { forCloud: true });
        if (own === undefined) return unavailable();
        if (own?.value === held && !own.where && own.updatedAt) {
          const result = await writeVaultItem(env, authorization, {
            scope: SCOPE, kind: CLOUD_KEY_API_STORE_KIND, key: "openai", value: cleaned.key, ifRevision: own.updatedAt,
          }, WRITER);
          if (result !== "ok") return unavailable();
        }
      }
    }
    const landed = await writeItem(env, authorization, { kind: KEY_KIND, key: cloudSignInVaultKey(id), value: encodeCloudSignIn(cleaned.key, now) });
    // Saved but not in the one store: cloud computers would keep the older key.
    if (landed && !(await mirrorCloudKeyToApiStore(apiStoreOf(env, authorization), id, cleaned.key))) {
      logCloud("cloud.cloud_key_mirror_failed", { id });
      return unavailable();
    }
    if (!landed) return unavailable();
    const native = nativeKeyProvider(id);
    if (native) {
      const primary = await readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, native);
      if (primary === undefined) return unavailable();
      // Reset only the companion of the key actually written. An independent
      // computer key retains both its rejection and its billing preference.
      const dedicated = await readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, native + "#ade-cloud", { forCloud: id === "copilot" });
      if (dedicated === undefined) return unavailable();
      const row = dedicated ?? primary;
      if (!row || row.value !== cleaned.key) return unavailable();
      const key = providerKeyMetadataKey(dedicated ? native + "#ade-cloud" : native);
      let prior = await readOneValue(env, authorization, KEY_KIND, key);
      if (dedicated && !primary && prior === null) prior = await readOneValue(env, authorization, KEY_KIND, providerKeyMetadataKey(native));
      if (prior === undefined) return unavailable();
      let useWhenSignedOut = true;
      try {
        useWhenSignedOut = readProviderKeySettings(prior).useWhenSignedOut;
      } catch {
        logCloud("cloud.key_metadata_unreadable", { id });
        useWhenSignedOut = false;
      }
      const value = JSON.stringify({
        keyUpdatedAt: row.updatedAt, keyRevision: row.keyRevision, keyVersion: crypto.randomUUID(),
        useWhenSignedOut, useForCloudChats: false, rejectedAt: null, rejectedReason: null,
        label: id === "grok" ? "Grok Build" : id === "codex" ? "Codex" : id === "antigravity" ? "Antigravity" : "GitHub Copilot", maskedTail: "••••" + cleaned.key.slice(-4),
      });
      if (!await writeItem(env, authorization, { kind: KEY_KIND, key, value })) return unavailable();
    }
    logCloud("cloud.sign_in_saved", { id });
    return json(await statusOf(env, authorization, userId, now));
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
      const reader = { forCloud: id === "copilot" };
      const held = await heldKeyOf(env, authorization, id, reader);
      if (held === undefined) return unavailable();
      const store = apiStoreOf(env, authorization, reader);
      const rows = cloudKeyApiStoreRows(id);
      const cloudCopy = rows ? await store.read(rows.cloud) : null;
      if (cloudCopy === undefined) return unavailable();
      const own = rows ? await readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, rows.own, reader) : null;
      if (own === undefined) return unavailable();
      const ownCopy = own?.value;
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
      if (id === "copilot") {
        // Older relays return the raw unscoped default. New relays synthesize
        // its scope and remove an exact mirror with the integration atomically.
        if (cloudCopy === null && isLegacyCopilotMirror(held, ownCopy, own?.where)) {
          if (!own?.updatedAt || !await deleteItem(env, authorization, CLOUD_KEY_API_STORE_KIND, "copilot", own.updatedAt)) return unavailable();
        }
        if (!await deleteItem(env, authorization, KEY_KIND, cloudSignInVaultKey(id))) return unavailable();
      }
      const native = nativeKeyProvider(id);
      const companions = native ? [native + "#ade-cloud"] : [];
      if (native && await readOneItem(env, authorization, CLOUD_KEY_API_STORE_KIND, native, reader) === null) companions.push(native);
      for (const provider of companions) {
        const name = providerKeyMetadataKey(provider);
        const saved = await readOneValue(env, authorization, KEY_KIND, name);
        if (saved === undefined || (saved !== null && !await deleteItem(env, authorization, KEY_KIND, name))) return unavailable();
      }
      if (id !== "copilot" && !await deleteItem(env, authorization, KEY_KIND, cloudSignInVaultKey(id))) return unavailable();
    }
    logCloud("cloud.sign_in_removed", { id });
    return json(await statusOf(env, authorization, userId, now));
  }
  return fail("not_found", "DAEX Cloud has no such sign-in.", 404);
}
