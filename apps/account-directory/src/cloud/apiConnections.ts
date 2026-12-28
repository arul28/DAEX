import {
  apiBase, apiConnectionId, apiConnectionPath, apiConnectionPrefix, apiConnectionSummary, connectionModelName, isLoopback,
  parseConnectionDraft, parseStoredApiConnection, responsesKeyRequired, validConnectionModel, type ConnectionDraft, type StoredApiConnection,
} from "../../../desktop/src/shared/apiConnections";
import { probeApiConnection } from "../../../desktop/src/shared/apiConnectionProbe";
import { readBoundedJson } from "../sinkUtils";
import { whereAllowsMachine } from "../whereScope";
import { encodeOpenCodeRegistryId } from "../../../desktop/src/shared/modelRegistry";
import type { ApiConnection } from "../../../desktop/src/shared/apiConnections";
import type { CloudCatalogModel } from "./contract";
import { callerRelayFetch, type RelayEnv } from "./accountVault";
import { badRequest, fail, json } from "./http";

export { apiConnectionPath };

const unavailable = () => fail("unavailable", "Couldn’t reach your account vault. Try again.", 503);
const stale = () => fail("stale", "This connection changed elsewhere. Refresh it before editing.", 409);
const missing = () => fail("not_found", "That connection is no longer available.", 404);
const vault = "/attention/account/vault";
const admin = vault + "/api-connections";
type Relay = NonNullable<ReturnType<typeof callerRelayFetch>>;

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

async function check(draft: ConnectionDraft, model: string | null): Promise<Response> {
  const base = apiBase(draft.baseUrl);
  if (!base || isLoopback(base) || base.protocol !== "https:" ||
      /(^|\.)(ade-app\.dev|daex\.dev)$/i.test(base.hostname)) {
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
    return json({ models: result.models ?? [] });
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
    type Listing = Pick<ApiConnection, "id" | "name" | "models" | "where" | "modelNicknames"> & { apiKeyTested?: boolean };
    const { connections } = await response.json() as { connections: Listing[] };
    const models: CloudCatalogModel[] = [];
    for (const row of connections) {
      if (!whereAllowsMachine(row.where, null, true)) continue;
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

export async function routeApiConnections(request: Request, url: URL, path: string, env: RelayEnv): Promise<Response> {
  const token = request.headers.get("authorization");
  if (!token) return fail("unauthorized", "Sign in to manage API connections.", 401);
  const relay = callerRelayFetch(env, token);
  if (!relay) return unavailable();
  const suffix = path.slice(apiConnectionPath.length);
  try {
    if (request.method === "GET" && !suffix) {
      const result = await relay(admin);
      if (!result.ok) return unavailable();
      const body = await result.json() as { connections?: unknown };
      return Array.isArray(body.connections) ? json({ connections: body.connections }) : unavailable();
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
    const ready = fillCredentials(draft, existing?.stored);
    if (draft.format === "responses" && !draft.key) return badRequest(responsesKeyRequired);
    if (!ready) return badRequest("Enter credentials for this address and API format.");
    if (probe) {
      if (suffix === "/models") return check(draft, null);
      return validConnectionModel(body.model) ? check(draft, body.model) : badRequest("Select a model to test.");
    }
    const id = draft.id ?? crypto.randomUUID();
    // An older editor omits nicknames. An explicit empty map clears them.
    const modelNicknames = body.modelNicknames === undefined && existing?.stored.baseUrl === draft.baseUrl
      && existing.stored.format === draft.format ? existing.stored.modelNicknames : body.modelNicknames;
    const stored = parseStoredApiConnection(JSON.stringify({ ...draft, id, models: body.models, testedModel: body.testedModel, modelNicknames }));
    if (!stored) return badRequest("Select valid model IDs. For a long list, choose fewer models.");
    const at = new Date().toISOString();
    const item = {
      scope: "all", kind: "integration", key: apiConnectionPrefix + id, where: stored.where,
      value: JSON.stringify(stored), ifRevision: existing?.revision ?? "absent", writtenAt: at,
    };
    const result = await relay(vault, {
      method: "PUT", body: JSON.stringify({ deviceId: writer, itemResults: true, sentAt: at, items: [item] }),
    });
    if (!result.ok) return unavailable();
    const reply = await result.json() as { updatedAt?: string; results?: Array<{ status: string }> };
    if (reply.results?.[0]?.status === "stale") {
      if (creating) {
        // The first response may have been lost after the atomic insert.
        const current = await readOne(relay, id);
        if (!(current instanceof Response) && JSON.stringify(current.stored) === item.value) {
          return json({ connection: apiConnectionSummary(current.stored, current.revision) });
        }
      }
      return stale();
    }
    if (reply.results?.[0]?.status !== "written" || !reply.updatedAt) return unavailable();
    return json({ connection: apiConnectionSummary(stored, reply.updatedAt) });
  } catch {
    return unavailable();
  }
}
