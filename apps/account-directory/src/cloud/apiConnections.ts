import {
  apiBase, apiConnectionId, apiConnectionPath, apiConnectionPrefix, apiConnectionSummary, apiDefaultMissingRevision, connectionModelName,
  connectionPreferencesPath, connectionPreferencesVaultKey, isLoopback, matchesConsoleSource, parseConnectionDraft, parseStoredApiConnection,
  responsesKeyRequired, serializeStoredApiConnection, validConnectionModel, type ApiConnection, type ConnectionDraft, type StoredApiConnection,
} from "../../../desktop/src/shared/apiConnections";
import { probeApiConnection } from "../../../desktop/src/shared/apiConnectionProbe";
import { connectionSourceId, directConnectionReason } from "../../../desktop/src/shared/connectionCompatibility";
import { sameNativeKey, type NativeKeySource } from "../../../desktop/src/shared/nativeKeyLink";
import {
  applyConnectionChange, emptyConnectionPreferences, isConnectionEnabled, parseConnectionChange, parseConnectionPreferences,
  type ConnectionChange, type ConnectionPreferences,
} from "../../../desktop/src/shared/connectionPreferences";
import { readBoundedJson } from "../sinkUtils";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine } from "../whereScope";
import { encodeOpenCodeRegistryId } from "../../../desktop/src/shared/modelRegistry";
import type { CloudCatalogModel } from "./contract";
import { callerRelayFetch, writeVaultItem, type RelayEnv, type VaultRecord } from "./accountVault";
import { badRequest, fail, json } from "./http";

export { apiConnectionPath };

const unavailable = () => fail("unavailable", "Couldn’t reach your account vault. Try again.", 503);
const stale = () => fail("stale", "This connection changed elsewhere. Refresh it before editing.", 409);
const missing = () => fail("not_found", "That connection is no longer available.", 404);
const vault = "/attention/account/vault";
const admin = vault + "/api-connections";
const preferencesItem = { scope: "all", kind: "integration", key: connectionPreferencesVaultKey };
type Relay = NonNullable<ReturnType<typeof callerRelayFetch>>;

type PreferencesState = { preferences: ConnectionPreferences; preferencesRevision: string };

// A tombstone still has a revision. Only a missing row can be created with "absent".
async function readPreferences(relay: Relay): Promise<PreferencesState | null> {
  const response = await relay(vault + "/item?" + new URLSearchParams(preferencesItem));
  if (!response.ok) return null;
  const { item } = await response.json() as { item?: VaultRecord | null };
  if (item === null) return { preferences: emptyConnectionPreferences(), preferencesRevision: "absent" };
  if (!item || item.key !== preferencesItem.key || item.kind !== preferencesItem.kind || item.scope !== preferencesItem.scope
    || item.withheld || item.where || typeof item.updatedAt !== "string" || !Number.isFinite(Date.parse(item.updatedAt))) return null;
  if (item.deleted) return { preferences: emptyConnectionPreferences(), preferencesRevision: item.updatedAt };
  const preferences = item.value && parseConnectionPreferences(JSON.parse(item.value));
  return preferences ? { preferences, preferencesRevision: item.updatedAt } : null;
}

// The list applies linked-key scope and carries no credentials. The single-row
// editor endpoint can return a secret and must never be used to choose a default.
async function readConnectionList(relay: Relay) {
  const result = await relay(admin);
  if (!result.ok) return null;
  const { connections, nativeKeys } = await result.json() as { connections?: ApiConnection[]; nativeKeys?: NativeKeySource[] };
  return Array.isArray(connections) ? { connections, ...(Array.isArray(nativeKeys) ? { nativeKeys } : {}) } : null;
}

async function canDefaultHere(
  env: RelayEnv, userId: string | undefined, change: Extract<ConnectionChange, { kind: "default" }>,
  row: ApiConnection, nativeKeys: NativeKeySource[] | undefined,
): Promise<boolean> {
  const { harness, machineKey, selection } = change;
  const cloud = machineKey === DAEX_CLOUD_WHERE_KEY;
  if (!(row.harnesses ?? ["opencode"]).includes(harness) || (cloud && isLoopback(new URL(row.baseUrl)))) return false;
  if (!row.openCodeConsole && (selection.source !== connectionSourceId(row) || directConnectionReason(row, harness, "chat"))) return false;
  if ((harness === "claude" || harness === "codex") && row.modelsByHarness?.[harness]?.length === 0) return false;

  let separate = false;
  if (!cloud) {
    if (!userId) return false;
    const target = await env.DB.prepare(`
      select m.kept_separate from machines m where m.user_id = ? and m.machine_key = ?
        and not exists (select 1 from cloud_computers c where c.user_id = m.user_id and c.machine_key = m.machine_key)
    `).bind(userId, machineKey).first<{ kept_separate: number | null }>();
    if (!target) return false;
    separate = target.kept_separate === 1;
  }
  if (!whereAllowsMachine(row.where, machineKey, cloud, separate)) return false;
  return !row.nativeKeyRef || !!nativeKeys?.some(source => sameNativeKey(source.nativeKeyRef, row.nativeKeyRef)
    && whereAllowsMachine(source.where, machineKey, cloud, separate));
}

async function routePreferences(request: Request, env: RelayEnv, token: string, userId?: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "PUT") return missing();
  const relay = callerRelayFetch(env, token, { "x-ade-vault-where": "1" });
  if (!relay) return unavailable();
  const current = await readPreferences(relay);
  if (!current) return unavailable();
  if (request.method === "GET") return json(current);

  const body = await readBoundedJson(request, 16 * 1024);
  if (apiDefaultMissingRevision(body?.change)) return stale();
  const change = parseConnectionChange(body?.change);
  if (!change || typeof body?.revision !== "string" || !body.revision) return badRequest("Check the connection and refresh your preferences.");
  if (body.revision !== current.preferencesRevision) return stale();
  if (change.kind === "default") {
    const { id, keyVersion } = change.selection;
    // A native preference never changes the key's useForCloudChats consent.
    if (!keyVersion && change.forNewChats && id.startsWith("key:")) {
      return badRequest("Refresh the API key before saving this choice.");
    }
    if (id.startsWith("api:")) {
      if (!keyVersion) return stale();
      const list = await readConnectionList(relay);
      if (!list) return unavailable();
      const row = list.connections.find(item => item.id === id.slice(4));
      if (!row || row.revision !== keyVersion || !matchesConsoleSource(row, change.harness, change.selection.source)) return stale();
      if (change.forNewChats && (!isConnectionEnabled(current.preferences, change, id)
        || !await canDefaultHere(env, userId, change, row, list.nativeKeys))) return stale();
    }
  }
  const next = parseConnectionPreferences(applyConnectionChange(current.preferences, change));
  const value = next && JSON.stringify(next);
  if (!value || value.length > 64_000) return badRequest("Too many saved connection preferences.");
  // Unique writer per request, so two edits from the same computer still compete on revision.
  const result = await writeVaultItem(env, token, {
    ...preferencesItem, value, ifRevision: current.preferencesRevision,
  }, "api-" + crypto.randomUUID());
  if (result === "stale") return stale();
  if (result !== "ok") return unavailable();
  // The row's monotonic revision can be later than the batch's timestamp.
  const saved = await readPreferences(relay);
  return saved ? json(saved) : unavailable();
}

async function readOne(relay: Relay, id: string): Promise<{ stored: StoredApiConnection; revision: string } | Response> {
  const result = await relay(admin + "?id=" + id);
  if (!result.ok) return unavailable();
  const body = await result.json() as { record?: unknown; revision?: unknown };
  if (body.record === null) return missing();
  const stored = parseStoredApiConnection(JSON.stringify(body.record));
  if (stored?.id !== id || typeof body.revision !== "string") return unavailable();
  return { stored, revision: body.revision };
}

// Neither a pasted key nor a retained header may travel to another destination.
function fillCredentials(draft: ConnectionDraft, old?: StoredApiConnection): boolean {
  if (old && old.baseUrl === draft.baseUrl && old.format === draft.format) {
    draft.key ||= old.key;
    for (const entry of draft.headers) {
      entry.value ||= old.headers.find(h => h.name.toLowerCase() === entry.name.toLowerCase())?.value ?? "";
    }
  }
  return draft.headers.every(h => h.value.trim()) &&
    (!!draft.key || draft.headers.length > 0 || isLoopback(new URL(draft.baseUrl)));
}

// Defence in depth only: an attacker's own DNS name can still resolve to
// loopback or private space inside the Worker. Refuse wildcard-DNS names that
// embed a private or loopback address (nip.io, sslip.io, xip.io, traefik.me)
// and the services that always resolve to loopback, while keeping public
// address embeddings (e.g. 8.8.8.8.sslip.io) and ordinary public names.
// Only those wildcard suffixes are parsed for an embedded address: ordinary
// deployment names such as `feature-login--site.netlify.app` or
// `7f3a9c21.my-proxy.pages.dev` must not look like a private IP.
const EMBEDDED_IPV4 = /\d{1,3}[.-]\d{1,3}[.-]\d{1,3}[.-]\d{1,3}/;
// A dotted or dash-separated IPv4 can span DNS labels (`127.0.0.1.nip.io`
// splits at the dots), so match the whole wildcard hostname, including a
// prefixed form (`app-127-0-0-1.nip.io`).
const PRIVATE_IPV4_DASHED_HOST = /(?:^|[.-])(?:127(?:-\d{1,3}){3}|10(?:-\d{1,3}){3}|192-168(?:-\d{1,3}){2}|172-(?:1[6-9]|2\d|3[01])(?:-\d{1,3}){2}|169-254(?:-\d{1,3}){2}|0(?:-\d{1,3}){3})(?=[.-]|$)/;
const PRIVATE_IPV4_DOTTED_HOST = /(?:^|[.-])(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|0\.\d{1,3}\.\d{1,3}\.\d{1,3})(?=[.-]|$)/;
// A nip.io / sslip.io label may carry a name prefix before an address
// (`app-127-0-0-1`, `app-7f000001`, `7f000001-app`). The address is tested at
// every dash boundary of the label, in both directions.
const HEX_IPV4_PRIVATE = /(?:^|-)(?:00[0-9a-f]{6}|0a[0-9a-f]{6}|7f[0-9a-f]{6}|a9fe[0-9a-f]{4}|ac1[0-9a-f]{5}|c0a8[0-9a-f]{4})(?=-|$)/;
// Wildcard-DNS services: the name embeds the address it resolves to.
const WILDCARD_DNS = /(?:^|\.)(?:nip\.io|sslip\.io|xip\.io|traefik\.me)$/i;
// Services that resolve to loopback unless the name embeds an explicit IP.
const ALWAYS_LOOPBACK_DNS = /(^|\.)(localtest\.me|lvh\.me|lacolhost\.com|localhost\.direct)$/i;
const TRAEFIK_ME_DNS = /(^|\.)traefik\.me$/i;
const LOCAL_GD_DNS = /\.local\.gd$/i;

/**
 * nip.io / sslip.io / xip.io / traefik.me: does this hostname embed a private
 * or loopback address? Only called for wildcard-DNS names so ordinary
 * deployment names (`feature-login--site.netlify.app`, `7f3a9c21.my-proxy.pages.dev`)
 * never look like one.
 */
function embeddedPrivateAddress(hostname: string): boolean {
  for (const label of hostname.toLowerCase().split(".")) {
    // A whole label that is valid IPv6 is parsed as it is; its dash-stripped
    // prefixes (the tail `fd12--1` of a public `2a01-4f8-fd12--1.sslip.io`)
    // are not addresses of their own.
    if (label.includes("-") && /^[0-9a-f-]+$/i.test(label)) {
      const groups = ipv6Groups(label);
      if (groups) {
        if (isPrivateIpv6(groups)) return true;
        continue;
      }
    }
    for (let candidate = label; candidate;) {
      // Hex is tested on the whole label (prefixed too), at any position.
      if (HEX_IPV4_PRIVATE.test(candidate)) return true;
      // IPv6 is written with dashes: `--1` is ::1, `0--1` is ::1 too, and
      // `fd00--1` is ULA. Only hex digits and dashes count as an IPv6 label.
      if (candidate.includes("-") && /^[0-9a-f-]+$/i.test(candidate)) {
        const groups = ipv6Groups(candidate);
        if (groups) {
          if (isPrivateIpv6(groups)) return true;
          // A valid public IPv6 label is the address itself; its suffixes
          // (`fd12--1` of `app-2a01-4f8-fd12--1`) are not addresses of their own.
          break;
        }
      }
      const dash = candidate.indexOf("-");
      if (dash < 0) break;
      candidate = candidate.slice(dash + 1);
    }
  }
  return false;
}

/** A dash-written IPv6 label (`--1`, `2001-4860--1`) as 8 groups, or null when it is not one. */
function ipv6Groups(label: string): number[] | null {
  const parts = label.split("--");
  if (parts.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split("-");
    if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
    return groups.map((group) => parseInt(group, 16));
  };
  const head = parse(parts[0]!);
  const tail = parts.length === 2 ? parse(parts[1]!) : [];
  if (!head || !tail || (parts.length === 1 && head.length !== 8)) return null;
  if (parts.length === 2 && head.length + tail.length >= 8) return null;
  return parts.length === 2 ? [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head;
}

function isPrivateIpv6(groups: number[]): boolean {
  const first = groups[0]!;
  // ::, ::1, fc00::/7 (ULA), fe80::/10 (link-local), and the IPv4-mapped
  // ::ffff:127.0.0.1 / 10.x / 192.168.x / 172.16-31.x forms.
  if (groups.every((group) => group === 0)) return true;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const high = groups[6]!;
    const low = groups[7]!;
    const a = (high >> 8) & 0xff;
    const b = high & 0xff;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return a === 172 && b >= 16 && b <= 31;
  }
  return false;
}

function privateDnsAlias(hostname: string): boolean {
  if (ALWAYS_LOOPBACK_DNS.test(hostname)) return true;
  if (LOCAL_GD_DNS.test(hostname)) return true;
  if (!WILDCARD_DNS.test(hostname)) return false;
  if (PRIVATE_IPV4_DASHED_HOST.test(hostname) || PRIVATE_IPV4_DOTTED_HOST.test(hostname)) return true;
  if (embeddedPrivateAddress(hostname)) return true;
  // traefik.me points at loopback unless the name embeds an IPv4 (dotted or
  // dash-separated, e.g. 8.8.8.8 or 10-0-0-1; private ones are caught above).
  if (TRAEFIK_ME_DNS.test(hostname)) return !EMBEDDED_IPV4.test(hostname);
  return false;
}

async function check(draft: ConnectionDraft, model: string | null): Promise<Response> {
  const base = apiBase(draft.baseUrl);
  if (!base || isLoopback(base) || base.protocol !== "https:" ||
      /(^|\.)(ade-app\.dev|daex\.dev)$/i.test(base.hostname) ||
      privateDnsAlias(base.hostname)) {
    return badRequest("Check this endpoint from the computer running the server.");
  }
  // No incoming cookies, account bearer or service binding is forwarded. Only
  // the protocol adapter can construct a request. Never follow a redirect.
  const send: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== base.origin) throw new Error("Unexpected provider origin");
    return fetch(url.href, { ...init, redirect: "manual", cache: "no-store" });
  };
  try {
    const result = await probeApiConnection(draft, model, send, AbortSignal.timeout(15_000));
    if (!result.ok) return badRequest(result.message);
    if (model) return json({ ok: true });
    return json({ models: result.models ?? [], modelsByHarness: result.modelsByHarness });
  } catch {
    return badRequest("The provider didn’t answer. Check the address or enter a model ID manually.");
  }
}

/** Include only explicitly available Cloud routes in the caller's catalog. */
export async function cloudConnectionModels(request: Request, env: RelayEnv): Promise<CloudCatalogModel[]> {
  const token = request.headers.get("authorization");
  const relay = token && callerRelayFetch(env, token);
  if (!relay) return [];
  try {
    const response = await relay(admin + "?cloud=1");
    if (!response.ok) return [];
    type Listing = Pick<ApiConnection, "id" | "name" | "models" | "where" | "modelNicknames" | "harnesses" | "openCodeConsole"> & { apiKeyTested?: boolean };
    const { connections } = await response.json() as { connections: Listing[] };
    const models: CloudCatalogModel[] = [];
    for (const row of connections) {
      // The native catalog already owns Zen and Go model IDs.
      if (row.openCodeConsole || !whereAllowsMachine(row.where, null, true)
        || (row.harnesses !== undefined && !row.harnesses.includes("opencode"))) continue;
      for (const model of row.models) {
        models.push({
          id: encodeOpenCodeRegistryId("daex-" + row.id, model), displayName: connectionModelName(row, model),
          apiConnectionName: row.name, apiKeyTested: row.apiKeyTested === true,
          reasoningTiers: [], defaultReasoningEffort: null, fast: false,
        });
        if (models.length === 5000) return models;
      }
    }
    return models;
  } catch { return []; }
}

export async function routeApiConnections(request: Request, url: URL, path: string, env: RelayEnv, userId?: string): Promise<Response> {
  const token = request.headers.get("authorization");
  if (!token) return fail("unauthorized", "Sign in to manage API connections.", 401);
  try {
    if (path === connectionPreferencesPath) return await routePreferences(request, env, token, userId);
    const relay = callerRelayFetch(env, token);
    if (!relay) return unavailable();
    const suffix = path.slice(apiConnectionPath.length);
    if (request.method === "GET" && !suffix) {
      const list = await readConnectionList(relay);
      return list ? json(list) : unavailable();
    }
    // Each writer is unique. The vault permits a writer to replace its own
    // concurrent writes, which browser tabs and phones must not do.
    const writer = "api-" + crypto.randomUUID();
    if (request.method === "DELETE" && apiConnectionId.test(suffix.slice(1))) {
      const revision = request.headers.get("if-match") ?? url.searchParams.get("revision");
      if (!revision || !Number.isFinite(Date.parse(revision))) return badRequest("Refresh the connection and try again.");
      const query = new URLSearchParams({ deviceId: writer, ifRevision: revision });
      const key = encodeURIComponent(apiConnectionPrefix + suffix.slice(1));
      const result = await relay(vault + "/all/integration/" + key + "?" + query, { method: "DELETE" });
      if (result.status === 409) return stale();
      return result.ok ? json({ ok: true }) : unavailable();
    }
    const probe = request.method === "POST" && (suffix === "/models" || suffix === "/test");
    if (!probe && (request.method !== "PUT" || suffix)) return missing();
    const body = await readBoundedJson(request, 96 * 1024);
    const draft = parseConnectionDraft(body?.draft);
    if (!body || !draft) return badRequest("Check the name, API format, base URL, headers and computer selection.");
    // The editor owns a single create ID until it closes. New writes must
    // never inherit credentials, even if the ID collides with an existing row.
    const creating = !probe && body.revision === "absent" && !!draft.id;
    const existing = draft.id && !creating ? await readOne(relay, draft.id) : null;
    if (existing instanceof Response) return existing;
    if (!probe && existing && existing.revision !== body.revision) return stale();
    // Older editors omit the reference. Never detach, rebind or copy a key
    // into a link, even when the endpoint and connection ID are unchanged.
    if (existing && (existing.stored.openCodeConsole !== draft.openCodeConsole
      || !sameNativeKey(existing.stored.nativeKeyRef, draft.nativeKeyRef))) return stale();
    if (draft.openCodeConsole && probe) {
      return badRequest("Choose paid Zen or Go models from the OpenCode catalog. A generic API check can’t verify plan access.");
    }
    // Preserve explicit exclusions for both discovery and saves from an
    // older editor. Only a legacy row can implicitly use OpenCode's catalog.
    if (draft.harnesses === undefined && existing) draft.harnesses = existing.stored.harnesses;
    if (draft.nativeKeyRef) {
      if (probe) return badRequest("Check this saved key on its provider page. Enter model IDs manually here.");
    } else {
      const ready = fillCredentials(draft, existing?.stored);
      if (draft.format === "responses" && !draft.key) return badRequest(responsesKeyRequired);
      if (!ready) return badRequest("Enter credentials for this address and API format.");
    }
    if (probe) {
      if (suffix === "/models") return check(draft, null);
      return validConnectionModel(body.model) ? check(draft, body.model) : badRequest("Select a model to test.");
    }
    const id = draft.id ?? crypto.randomUUID();
    // Nicknames belong to the endpoint. A filtered catalog also depends
    // on the key and any workspace or authorization headers sent with it.
    const prior = existing?.stored.baseUrl === draft.baseUrl && existing.stored.format === draft.format ? existing.stored : undefined;
    const sameCredentials = prior && prior.key === draft.key && prior.headers.length === draft.headers.length
      && draft.headers.every(({ name, value }) =>
        prior.headers.some(h => h.name.toLowerCase() === name.toLowerCase() && h.value === value));
    const stored = parseStoredApiConnection(JSON.stringify({
      ...draft, id, models: body.models, testedModel: body.testedModel,
      modelNicknames: body.modelNicknames === undefined ? prior?.modelNicknames : body.modelNicknames,
      modelsByHarness: body.modelsByHarness === undefined && sameCredentials ? prior?.modelsByHarness : body.modelsByHarness,
    }));
    const value = stored && serializeStoredApiConnection(stored);
    if (!stored || !value) return badRequest("Select valid model IDs. For a long list, choose fewer models.");
    if (stored.nativeKeyRef) {
      const row = apiConnectionSummary(stored, "");
      for (const harness of stored.harnesses ?? []) {
        const reason = directConnectionReason(row, harness, "chat");
        if (reason) return badRequest(reason);
      }
    }
    const at = new Date().toISOString();
    const item = {
      scope: "all", kind: "integration", key: apiConnectionPrefix + id, where: stored.where,
      value, ifRevision: existing?.revision ?? "absent", writtenAt: at,
    };
    const result = await relay(vault, {
      method: "PUT", body: JSON.stringify({ deviceId: writer, itemResults: true, sentAt: at, items: [item] }),
    });
    if (result.status === 409) return stale();
    if (!result.ok) return unavailable();
    const reply = await result.json() as { updatedAt?: string; results?: Array<{ status: string }> };
    const status = reply.results?.[0]?.status;
    if (status === "written" && reply.updatedAt) {
      if (!existing || reply.updatedAt > existing.revision) return json({ connection: apiConnectionSummary(stored, reply.updatedAt) });
    } else if (status === "stale") {
      if (!creating) return stale();
    } else {
      return unavailable();
    }
    // Recover the exact row revision after a lost create response or when the
    // vault advanced a same-millisecond edit beyond the batch timestamp.
    const current = await readOne(relay, id);
    if (current instanceof Response || serializeStoredApiConnection(current.stored) !== item.value) return stale();
    return json({ connection: apiConnectionSummary(current.stored, current.revision) });
  } catch {
    return unavailable();
  }
}
