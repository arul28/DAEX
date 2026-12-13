import { createHmac, randomBytes } from "node:crypto";
import { getErrorMessage } from "../../../../desktop/src/main/services/shared/utils";
import { postToPublicHttps, publicHttpsUrlProblem } from "../../../../desktop/src/main/services/net/publicHttpsPost";
import {
  isRemoteMcpWebhookAuthMode,
  type RemoteMcpWebhookAuthMode,
} from "../../../../desktop/src/shared/types/remoteMcp";
import { MCP_EVENT_NAMES, type McpEventName } from "./remoteMcpEventHub";
import { isRecord, type FollowLane } from "./remoteMcpEventCatalog";
import { REMOTE_MCP_VAULT_KIND, REMOTE_MCP_VAULT_SCOPE, type RemoteMcpVault } from "./remoteMcpStore";

/**
 * Webhook HTTP delivery helpers and account-vault subscription/callback store
 * shared by `remoteMcpEventWebhooks.ts`.
 */

/** The whole POST, not only a silent socket: a slow endpoint can't hold the others. */
const POST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_READ_BYTES = 8 * 1024;
const SUBSCRIPTION_KEY_PREFIX = "event-sub:";
/** A connection's callback address for its follows: one per connection. */
const CALLBACK_KEY_PREFIX = "event-callback:";
/** A follow with an address has no time limit: it lives until it ends for a reason. */
export const NO_EXPIRY = Number.MAX_SAFE_INTEGER;

// ── Webhook transport ────────────────────────────────────────────────────────

export type McpWebhookFailure = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

export type WebhookAnswer = { status: number; body?: string; failure?: McpWebhookFailure; privateAddress?: boolean };

/** A public https URL, or why it can't be one. */
export function webhookUrlProblem(value: unknown, field = "`delivery.url`"): string | null {
  if (typeof value !== "string" || !value.trim()) return `${field} is required.`;
  switch (publicHttpsUrlProblem(value)) {
    case "invalid": return `${field} isn't a valid URL.`;
    case "not_https": return `${field} must use https.`;
    case "credentials": return `${field} can't carry a user name or password.`;
    case "private": return `${field} must be a public address, not this computer or a private network.`;
    default: return null;
  }
}

/** One POST, with the answer read (at most 8 KiB) only when asked. */
export async function postWebhook(url: string, headers: Record<string, string>, body: string, readBody: boolean): Promise<WebhookAnswer> {
  const answer = await postToPublicHttps(url, headers, body, {
    timeoutMs: POST_TIMEOUT_MS,
    ...(readBody ? { maxBodyBytes: MAX_RESPONSE_READ_BYTES } : {}),
  });
  const failure: McpWebhookFailure | undefined = answer.error === "timeout" || answer.error === "tls_error"
    ? answer.error
    : answer.error ? "connection_refused"
    : answer.status >= 500 ? "http_5xx"
    : answer.status >= 300 ? "http_4xx"
    : undefined;
  return {
    status: answer.status,
    ...(answer.body !== undefined ? { body: answer.body } : {}),
    ...(failure ? { failure } : {}),
    ...(answer.error === "private_address" ? { privateAddress: true } : {}),
  };
}

export function secretBytes(secret: string): Buffer | null {
  if (!/^whsec_[A-Za-z0-9+/]+=*$/.test(secret)) return null;
  const bytes = Buffer.from(secret.slice("whsec_".length), "base64");
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

/** Valid HTTP Bearer token characters (printable ASCII without spaces or control chars). */
export function isValidBearerSecret(secret: string): boolean {
  return secret.length > 0 && /^[\x21-\x7e]+$/.test(secret);
}

/** Delivery headers: Standard Webhooks HMAC signing, Bearer token, or unauthenticated capability URL. */
export function deliveryHeaders(args: {
  secrets: string[];
  authMode?: RemoteMcpWebhookAuthMode;
  webhookId: string;
  subscriptionId: string;
  body: string;
}): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const mode: RemoteMcpWebhookAuthMode = args.authMode ?? "standard_webhooks";
  const base: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "DAEX MCP events",
    "webhook-id": args.webhookId,
    "webhook-timestamp": String(timestamp),
    "x-mcp-subscription-id": args.subscriptionId,
  };
  if (mode === "none") return base;
  if (mode === "bearer") {
    const token = args.secrets[0]?.trim();
    return token ? { ...base, authorization: `Bearer ${token}` } : base;
  }
  const signatures = args.secrets.flatMap((secret) => {
    const key = secretBytes(secret);
    return key ? [`v1,${createHmac("sha256", key).update(`${args.webhookId}.${timestamp}.${args.body}`).digest("base64")}`] : [];
  });
  return signatures.length ? { ...base, "webhook-signature": signatures.join(" ") } : base;
}

export const controlMessageId = (type: string): string => `msg_${type}_${randomBytes(12).toString("base64url")}`;

// ── Subscriptions (account vault) ────────────────────────────────────────────

/**
 * `v: 1` is an `events/subscribe` subscription. `v: 2` is a follow
 * (remoteMcpFollow.ts): several event names, and no address of its own, since
 * it goes to its connection's callback; an older DAEX skips it.
 */
export type StoredSubscription = {
  v: 1 | 2;
  id: string;
  /** The ADE MCP connection that subscribed: the principal. */
  connectionId: string;
  name: McpEventName;
  /** The event names it covers: `[name]` for a subscription, a follow's several (`name` is the first). */
  names: McpEventName[];
  /** Set when read from a `v: 2` record; the vault keeps only `v`. */
  follow?: true;
  /** A chat follow's lane, when the follow call could see the chat: its PR events come too. */
  lane?: FollowLane;
  arguments: Record<string, unknown>;
  /** A follow's is its connection's callback, filled in when read; empty without one. */
  url: string;
  secret: string;
  /** How outbound POSTs authenticate (absent on older records: standard_webhooks). */
  authMode?: RemoteMcpWebhookAuthMode;
  previousSecret?: string;
  previousSecretUntil?: number;
  createdAt: number;
  /** Events since then: what a machine delivers first. */
  startAt: number;
  refreshBefore: number;
  /** The client's last cursor, for a machine starting this subscription after a restart. */
  cursor: string | null;
  /** `arguments.machine` resolved: only that machine delivers. */
  machineKey: string | null;
  /** The machine that took the subscribe: it removes it once expired or revoked. */
  servedBy: string;
};

const isEventName = (value: unknown): value is McpEventName => (MCP_EVENT_NAMES as readonly string[]).includes(String(value));

function parseSubscription(raw: string | null): StoredSubscription | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || (value.v !== 1 && value.v !== 2) || typeof value.id !== "string" || typeof value.connectionId !== "string") return null;
    if (typeof value.refreshBefore !== "number" || !isEventName(value.name)) return null;
    if (value.v === 1) {
      return typeof value.url === "string" && typeof value.secret === "string"
        ? { ...(value as unknown as StoredSubscription), names: [value.name], follow: undefined }
        : null;
    }
    // A follow from a newer DAEX may name events this one doesn't have: it keeps the ones it knows.
    const names = Array.isArray(value.names) ? value.names.filter(isEventName) : [];
    const lane = isRecord(value.lane) && typeof value.lane.laneId === "string" && typeof value.lane.project === "string"
      ? { laneId: value.lane.laneId, project: value.lane.project }
      : undefined;
    return names.length ? { ...(value as unknown as StoredSubscription), names, follow: true, lane, url: "", secret: "" } : null;
  } catch {
    return null;
  }
}

/** The address a connection's follows go to, and its signing/bearer secret. */
export type StoredCallback = {
  v: 1;
  connectionId: string;
  url: string;
  secret: string;
  /** Absent on older records: standard_webhooks. */
  authMode?: RemoteMcpWebhookAuthMode;
  previousSecret?: string;
  previousSecretUntil?: number;
  savedAt: number;
  /** The machine that saved it: it ends the follows when every delivery failed for 14 days. */
  savedBy: string;
  /** Since when every delivery to it failed; absent while one gets through. */
  failingSince?: number;
  /** The latest failure since `failingSince`, moved at most once a day. */
  lastFailureAt?: number;
};

function parseCallback(raw: string | null): StoredCallback | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || value.v !== 1 || typeof value.connectionId !== "string") return null;
    if (typeof value.url !== "string" || typeof value.secret !== "string") return null;
    const authMode = isRemoteMcpWebhookAuthMode(value.authMode) ? value.authMode : "standard_webhooks";
    return { ...(value as unknown as StoredCallback), authMode };
  } catch {
    return null;
  }
}

/** Reads one kind of record in the vault, parsing a row again only when it changed. */
function createRecordReader<T>(vault: RemoteMcpVault, prefix: string, parse: (raw: string | null) => T | null, keyOf: (value: T) => string) {
  let cache = new Map<string, { updatedAt: string; value: T | null }>();
  return (): T[] => {
    const next = new Map<string, { updatedAt: string; value: T | null }>();
    const out: T[] = [];
    for (const row of vault.list(REMOTE_MCP_VAULT_SCOPE)) {
      if (row.kind !== REMOTE_MCP_VAULT_KIND || !row.key.startsWith(prefix) || row.deleted || !row.readable) continue;
      const cached = cache.get(row.key);
      const value = cached && cached.updatedAt === row.updatedAt
        ? cached.value
        : parse(vault.get(REMOTE_MCP_VAULT_SCOPE, REMOTE_MCP_VAULT_KIND, row.key));
      // The key names the record; a value claiming another id is not trusted.
      const trusted = value && keyOf(value) === row.key ? value : null;
      next.set(row.key, { updatedAt: row.updatedAt, value: trusted });
      if (trusted) out.push(trusted);
    }
    cache = next;
    return out;
  };
}

export function createSubscriptionStore(vault: RemoteMcpVault, warn: (event: string, data: Record<string, unknown>) => void) {
  const keyOf = (id: string) => `${SUBSCRIPTION_KEY_PREFIX}${id}`;
  const callbackKey = (connectionId: string) => `${CALLBACK_KEY_PREFIX}${connectionId}`;
  const readSubscriptions = createRecordReader(vault, SUBSCRIPTION_KEY_PREFIX, parseSubscription, (value) => keyOf(value.id));
  const readCallbacks = createRecordReader(vault, CALLBACK_KEY_PREFIX, parseCallback, (value) => callbackKey(value.connectionId));
  const set = (key: string, value: unknown, what: string): void => {
    if (!vault.set(REMOTE_MCP_VAULT_SCOPE, REMOTE_MCP_VAULT_KIND, key, JSON.stringify(value))) {
      throw new Error(`DAEX couldn't save the ${what} to your account vault. Try again shortly.`);
    }
  };
  const removeKey = (key: string, id: string): void => {
    try {
      if (!vault.remove(REMOTE_MCP_VAULT_SCOPE, REMOTE_MCP_VAULT_KIND, key)) {
        warn("remote_mcp.events_unsubscribe_failed", { id, error: "refused" });
      }
    } catch (error) {
      warn("remote_mcp.events_unsubscribe_failed", { id, error: getErrorMessage(error) });
    }
  };
  return {
    /**
     * Every subscription and follow. A follow carries its connection's
     * callback as its address and has no time limit while it has one; a
     * follow without one is read by poll and lives while its app polls.
     */
    list(): StoredSubscription[] {
      const callbacks = new Map(readCallbacks().map((callback) => [callback.connectionId, callback]));
      return readSubscriptions().map((subscription) => {
        if (!subscription.follow) return subscription;
        const callback = callbacks.get(subscription.connectionId);
        return callback
          ? {
            ...subscription,
            url: callback.url,
            secret: callback.secret,
            authMode: callback.authMode ?? "standard_webhooks",
            ...(callback.previousSecret ? { previousSecret: callback.previousSecret, previousSecretUntil: callback.previousSecretUntil ?? 0 } : {}),
            refreshBefore: NO_EXPIRY,
          }
          : subscription;
      });
    },
    /** Follows as stored: no address filled in, their own time limit. */
    storedFollows(connectionId?: string): StoredSubscription[] {
      return readSubscriptions().filter((entry) => entry.follow && (!connectionId || entry.connectionId === connectionId));
    },
    save(subscription: StoredSubscription): void {
      // A follow is stored without the callback it is read with, and `v: 2` alone marks it.
      set(keyOf(subscription.id), subscription.follow
        ? { ...subscription, follow: undefined, url: "", secret: "", previousSecret: undefined, previousSecretUntil: undefined }
        : subscription, "subscription");
    },
    callbacks: readCallbacks,
    callback(connectionId: string): StoredCallback | null {
      return readCallbacks().find((callback) => callback.connectionId === connectionId) ?? null;
    },
    saveCallback(callback: StoredCallback): void {
      set(callbackKey(callback.connectionId), callback, "callback address");
    },
    removeCallback(connectionId: string): void {
      removeKey(callbackKey(connectionId), `callback:${connectionId}`);
    },
    /** Owner-requested callback removal: throws on vault failure instead of silently leaving deliveries active. */
    removeCallbackOrThrow(connectionId: string): void {
      const key = callbackKey(connectionId);
      let removed = false;
      try {
        removed = vault.remove(REMOTE_MCP_VAULT_SCOPE, REMOTE_MCP_VAULT_KIND, key);
      } catch (error) {
        warn("remote_mcp.events_unsubscribe_failed", { id: `callback:${connectionId}`, error: getErrorMessage(error) });
      }
      if (!removed) throw new Error("DAEX couldn't remove the webhook from your account vault. Try again shortly.");
    },
    /** Best effort (expiry, revocation): a failure is logged, and the next run tries again. */
    remove(id: string): void {
      removeKey(keyOf(id), id);
    },
    /** An app's unsubscribe: it hears of a failure, so it can try again, never a removal that didn't happen. */
    removeOrThrow(id: string): void {
      let removed = false;
      try {
        removed = vault.remove(REMOTE_MCP_VAULT_SCOPE, REMOTE_MCP_VAULT_KIND, keyOf(id));
      } catch (error) {
        warn("remote_mcp.events_unsubscribe_failed", { id, error: getErrorMessage(error) });
      }
      if (!removed) throw new Error("DAEX couldn't remove the subscription from your account vault. Try again shortly.");
    },
  };
}
