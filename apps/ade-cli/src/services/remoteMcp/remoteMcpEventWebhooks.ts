import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { getErrorMessage } from "../../../../desktop/src/main/services/shared/utils";
import {
  isRemoteMcpWebhookAuthMode,
  type RemoteMcpConnectionSummary,
  type RemoteMcpConnectionWebhook,
  type RemoteMcpWebhookAuthMode,
} from "../../../../desktop/src/shared/types/remoteMcp";
import { mcpHubCovers, mcpHubHead, mcpHubPositionAt, onMcpEvent, type McpEventName, type McpHubPosition } from "./remoteMcpEventHub";
import {
  EVENTS_ERROR,
  McpEventsError,
  boundedInteger,
  canonicalJson,
  decodeCursor,
  decodePosition,
  encodeCursor,
  encodePosition,
  eventName,
  invalid,
  isRecord,
  parseFilter,
  type EventFilter,
  type MachineRead,
  type McpOccurrence,
  type ReadHereArgs,
} from "./remoteMcpEventCatalog";
import { type RemoteMcpVault } from "./remoteMcpStore";
import {
  controlMessageId,
  createSubscriptionStore,
  deliveryHeaders,
  isValidBearerSecret,
  postWebhook,
  secretBytes,
  webhookUrlProblem,
  type McpWebhookFailure,
  type StoredCallback,
  type StoredSubscription,
  type WebhookAnswer,
} from "./remoteMcpEventWebhookStore";

export type { StoredCallback, StoredSubscription } from "./remoteMcpEventWebhookStore";

/**
 * ADE MCP Events webhooks (`events/subscribe`). A subscription is kept in the
 * account vault, so every machine knows it within one sync, and each machine
 * POSTs its own events, signed per Standard Webhooks. Nothing goes through
 * ADE's servers.
 *
 * Also accepted for clients built on the draft before the SEP (ChatGPT, the
 * AI SDK): `webhook-id` equal to the body's `eventId`, which is made per
 * subscription (a digest of the subscription and the event), as other MCP
 * bridges do.
 */

const DEFAULT_TTL_MS = 60 * 60_000;
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
const MAX_SUBSCRIPTIONS_PER_CONNECTION = 100;
const SECRET_GRACE_MS = 5 * 60_000;
const VERIFICATIONS_PER_HOST_PER_MINUTE = 10;
/** A failed endpoint check answers again from memory this long, so retrying a bad URL sends nothing. */
const VERIFICATION_FAILURE_MEMORY_MS = 60_000;
/** Delay before each try of one event: five tries over about 7.5 minutes. */
const RETRY_DELAYS_MS = [0, 30_000, 60_000, 2 * 60_000, 4 * 60_000];
const DELIVERIES_PER_PASS = 20;
/** Subscriptions sent to at once: one slow endpoint holds only its own. */
const PARALLEL_DELIVERIES = 4;
/** A turn's reply reaches its transcript file within about 100 ms of the turn's end; a webhook waits this long for it. */
const REPLY_SETTLE_MS = 600;
/** An expired subscription its own machine never came back to remove: any machine removes it after this. */
const ORPHAN_AFTER_MS = 24 * 60 * 60_000;
/** A follow whose deliveries failed this long, with no success between, ends (and its address is dropped). */
export const FOLLOW_FAILING_END_MS = 14 * 24 * 60 * 60_000;
/** A failing address's `lastFailureAt` moves at most once a day: one vault write a day, never one per delivery. */
const FAILURE_STAMP_EVERY_MS = 24 * 60 * 60_000;
/** Hub events each connection's follows sent from this machine, so two overlapping follows send one once. */
const FOLLOW_SENT_MEMORY = 500;

// ── Subscribe and deliver ────────────────────────────────────────────────────

export type McpWebhooksDeps = {
  vault: RemoteMcpVault;
  /** The connection behind a principal, or null when it was removed. */
  connection: (id: string) => RemoteMcpConnectionSummary | null;
  /** This machine answers ADE MCP now; one that doesn't sends no webhooks. */
  servingHere: () => boolean;
  /** Pushes the vault soon, so the other machines see a new subscription. */
  syncSoon: () => void;
  warn: (event: string, data?: Record<string, unknown>) => void;
  now: () => number;
  /** This machine's key in a cursor. */
  selfKey: () => string;
  /** This machine's matching events after a position. */
  readHere: (args: ReadHereArgs) => Promise<MachineRead>;
  /** The key of the machine `machine` names, checked against the connection. */
  machineKeyNamed: (connection: RemoteMcpConnectionSummary, machine: string) => Promise<string>;
};

export function createMcpWebhooks(deps: McpWebhooksDeps) {
  const { now, warn, selfKey, readHere } = deps;
  const store = createSubscriptionStore(deps.vault, warn);

  /** Per (connection, url): when it last passed the check. */
  const verifiedRecently = new Map<string, number>();
  const verificationsByHost = new Map<string, number[]>();
  /** Sets `key` as the newest entry and drops the oldest past 1,000, so an app cycling URLs can't grow these. */
  const rememberCapped = <V>(map: Map<string, V>, key: string, value: V): void => {
    map.delete(key);
    map.set(key, value);
    if (map.size > 1_000) map.delete(map.keys().next().value!);
  };
  /** Per (connection, url): a check running now, or one that failed lately. */
  const verificationsRunning = new Map<string, Promise<void>>();
  const verificationFailures = new Map<string, { at: number; error: McpEventsError }>();

  /** One check per (connection, url) at a time; a failure is remembered for a minute. */
  const verifyOnce = async (pairKey: string, subscriptionId: string, url: string, secret: string): Promise<void> => {
    const failed = verificationFailures.get(pairKey);
    if (failed && now() - failed.at < VERIFICATION_FAILURE_MEMORY_MS) throw failed.error;
    let running = verificationsRunning.get(pairKey);
    if (!running) {
      running = verify(subscriptionId, url, secret).then(() => {
        verificationFailures.delete(pairKey);
        rememberCapped(verifiedRecently, pairKey, now());
      }, (error: unknown) => {
        // The rate limit is about this minute, not about the endpoint: not remembered.
        if (error instanceof McpEventsError && error.code !== EVENTS_ERROR.resourceExhausted) {
          rememberCapped(verificationFailures, pairKey, { at: now(), error });
        }
        throw error;
      }).finally(() => verificationsRunning.delete(pairKey));
      verificationsRunning.set(pairKey, running);
    }
    await running;
  };

  const verify = async (subscriptionId: string, url: string, secret: string): Promise<void> => {
    const host = new URL(url).hostname;
    const recent = (verificationsByHost.get(host) ?? []).filter((at) => now() - at < 60_000);
    if (recent.length >= VERIFICATIONS_PER_HOST_PER_MINUTE) {
      throw new McpEventsError(EVENTS_ERROR.resourceExhausted, `Too many endpoint checks for ${host} this minute. Try again shortly.`, { limit: "verifications" });
    }
    rememberCapped(verificationsByHost, host, [...recent, now()]);
    const challenge = randomBytes(24).toString("base64url");
    const body = JSON.stringify({ type: "verification", challenge });
    const answer = await postWebhook(url, deliveryHeaders({ secrets: [secret], webhookId: controlMessageId("verification"), subscriptionId, body }), body, true);
    if (answer.privateAddress) throw invalid("The URL resolves to a private address. Use a public https URL.");
    if (answer.failure || answer.status < 200 || answer.status >= 300) {
      throw new McpEventsError(EVENTS_ERROR.callbackEndpoint, "The webhook endpoint didn't accept DAEX's check.", { reason: answer.failure ?? "http_4xx" });
    }
    let echoed: unknown = null;
    try {
      const parsed: unknown = JSON.parse(answer.body ?? "");
      echoed = isRecord(parsed) ? parsed.challenge : null;
    } catch {
      echoed = null;
    }
    const expected = Buffer.from(challenge);
    const given = Buffer.from(typeof echoed === "string" ? echoed : "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      throw new McpEventsError(EVENTS_ERROR.callbackEndpoint, "The webhook endpoint didn't echo DAEX's challenge.", { reason: "challenge_failed" });
    }
  };

  const subscriptionId = (connectionId: string, url: string, name: string, args: unknown): string =>
    `sub_${createHash("sha256").update(canonicalJson([connectionId, url, name, args ?? {}])).digest("base64url").slice(0, 22)}`;

  const subscribe = async (connection: RemoteMcpConnectionSummary, params: Record<string, unknown>) => {
    const name = eventName(params.name);
    const filter = parseFilter([name], params.arguments);
    const delivery = isRecord(params.delivery) ? params.delivery : null;
    if (!delivery) throw invalid("`delivery` is required: {mode: \"webhook\", url, secret}.");
    if (delivery.mode !== undefined && delivery.mode !== "webhook") {
      throw new McpEventsError(EVENTS_ERROR.unsupported, "DAEX delivers events by poll or webhook.", { feature: "deliveryMode", value: delivery.mode });
    }
    const urlProblem = webhookUrlProblem(delivery.url);
    if (urlProblem) throw invalid(urlProblem);
    const url = String(delivery.url).trim();
    const secret = typeof delivery.secret === "string" ? delivery.secret.trim() : "";
    if (!secretBytes(secret)) throw invalid("`delivery.secret` must be `whsec_` and the base64 of 24 to 64 random bytes.");
    const cursor = params.cursor === undefined || params.cursor === null ? null : String(params.cursor);
    decodeCursor(cursor);
    const ttlMs = params.ttlMs === undefined
      ? DEFAULT_TTL_MS
      // No expiry is not granted: a day, refreshed like any other.
      : params.ttlMs === null ? MAX_TTL_MS : boundedInteger(params.ttlMs, "ttlMs", DEFAULT_TTL_MS, MIN_TTL_MS, MAX_TTL_MS);
    const args = isRecord(params.arguments) ? params.arguments : {};
    const id = subscriptionId(connection.id, url, name, args);
    const all = store.list();
    const existing = all.find((entry) => entry.id === id) ?? null;
    const live = existing && existing.refreshBefore > now() ? existing : null;
    if (!live && all.filter((entry) => entry.connectionId === connection.id && entry.refreshBefore > now()).length >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      throw new McpEventsError(EVENTS_ERROR.resourceExhausted, `One app can keep at most ${MAX_SUBSCRIPTIONS_PER_CONNECTION} subscriptions.`, { limit: "subscriptions", max: MAX_SUBSCRIPTIONS_PER_CONNECTION });
    }
    // Only that machine delivers; a machine left out of ADE MCP is refused, never widened to all.
    const machineKey = filter.machine ? await deps.machineKeyNamed(connection, filter.machine) : connection.onlyMachine?.machineKey ?? null;
    const pairKey = `${connection.id}\n${url}`;
    const known = all.some((entry) => entry.connectionId === connection.id && entry.url === url && entry.refreshBefore > now())
      || (verifiedRecently.get(pairKey) ?? 0) > now() - MAX_TTL_MS;
    if (!known) await verifyOnce(pairKey, id, url, secret);
    const at = now();
    const rotated = live && live.secret !== secret;
    const record: StoredSubscription = {
      v: 1,
      id,
      connectionId: connection.id,
      name,
      names: [name],
      arguments: args,
      url,
      secret,
      ...(rotated ? { previousSecret: live.secret, previousSecretUntil: at + SECRET_GRACE_MS } : {}),
      ...(!rotated && live?.previousSecret && (live.previousSecretUntil ?? 0) > at
        ? { previousSecret: live.previousSecret, previousSecretUntil: live.previousSecretUntil }
        : {}),
      createdAt: live?.createdAt ?? at,
      startAt: live?.startAt ?? at,
      refreshBefore: at + ttlMs,
      cursor: cursor ?? live?.cursor ?? null,
      machineKey,
      servedBy: selfKey(),
    };
    store.save(record);
    deps.syncSoon();
    kick();
    const state = states.get(id);
    // The app's cursor keeps its other machines' positions: each delivers its own from there.
    const given = (() => {
      try {
        return decodeCursor(record.cursor);
      } catch {
        return null;
      }
    })();
    const parts = { ...given?.m, ...(state ? { [selfKey()]: encodePosition(state.after) } : {}) };
    return {
      id,
      refreshBefore: new Date(record.refreshBefore).toISOString(),
      cursor: encodeCursor({ t: given ? Math.min(given.t, record.startAt) : record.startAt, m: parts }),
      truncated: false,
      ...(live && state
        ? {
          deliveryStatus: {
            active: true,
            lastDeliveryAt: state.lastDeliveryAt ? new Date(state.lastDeliveryAt).toISOString() : null,
            lastError: state.lastError,
            ...(state.failedSince ? { failedSince: new Date(state.failedSince).toISOString() } : {}),
          },
        }
        : {}),
    };
  };

  const unsubscribe = (connection: RemoteMcpConnectionSummary, params: Record<string, unknown>): void => {
    const name = eventName(params.name);
    const delivery = isRecord(params.delivery) ? params.delivery : null;
    const url = typeof delivery?.url === "string" ? delivery.url.trim() : "";
    if (!url) throw invalid("`delivery.url` is required.");
    const id = subscriptionId(connection.id, url, name, isRecord(params.arguments) ? params.arguments : {});
    if (!store.list().some((entry) => entry.id === id)) {
      throw new McpEventsError(EVENTS_ERROR.notFound, "No subscription matches that event, arguments and URL.", { kind: "subscription" });
    }
    store.removeOrThrow(id);
    states.delete(id);
    // A delivery still waiting for a free slot must not start for it.
    waiting.delete(id);
    deps.syncSoon();
  };

  // ── Delivery (each machine sends its own events) ───────────────────────────

  /** `endsFollow`: the followed chat's deletion; the follow ends once it is told. */
  type Pending = { eventId: string; hubEventId: string; seq: number; body: string; attempts: number; nextAt: number; endsFollow?: true };
  /** Per connection, the hub events its follows got through (a 2xx) from this machine, newest last. */
  const followSent = new Map<string, Set<string>>();
  const followAlreadySent = (subscription: StoredSubscription, hubEventId: string): boolean =>
    Boolean(subscription.follow && followSent.get(subscription.connectionId)?.has(hubEventId));
  /** Marks a follow's event as taken by the app, so the app's other follows skip it. */
  const noteFollowSent = (subscription: StoredSubscription, hubEventId: string): void => {
    if (!subscription.follow) return;
    let sent = followSent.get(subscription.connectionId);
    if (!sent) followSent.set(subscription.connectionId, sent = new Set());
    sent.add(hubEventId);
    if (sent.size > FOLLOW_SENT_MEMORY) sent.delete(sent.values().next().value!);
  };
  /**
   * When another live follow of the same app is sending this event now, or
   * waits to retry it: when this one should look again. Null when none is, so
   * this follow sends it itself (a repeat is possible, a loss is not).
   */
  const sendingElsewhere = (subscription: StoredSubscription, hubEventId: string): number | null => {
    if (!subscription.follow) return null;
    for (const [id, other] of states) {
      if (id === subscription.id || other.connectionId !== subscription.connectionId || other.pending?.hubEventId !== hubEventId) continue;
      return Math.max(now() + 1_000, other.pending.nextAt);
    }
    return null;
  };
  type DeliveryState = {
    connectionId: string;
    after: McpHubPosition;
    /** This run started after the subscription did: tell the app it may have missed events. */
    gapOwed: boolean;
    /** The gap notice failed: when to try it again, and how many tries it took. */
    gapRetryAt: number | null;
    gapAttempts: number;
    /** Waiting for a turn's reply to reach its file, until then. */
    settleAt: number | null;
    pending: Pending | null;
    lastDeliveryAt: number | null;
    lastError: McpWebhookFailure | null;
    failedSince: number | null;
  };
  const states = new Map<string, DeliveryState>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const secretsOf = (subscription: StoredSubscription): string[] =>
    subscription.previousSecret && (subscription.previousSecretUntil ?? 0) > now()
      ? [subscription.secret, subscription.previousSecret]
      : [subscription.secret];

  /** True when the app took it (a 2xx answer). */
  const sendControl = async (subscription: StoredSubscription, body: Record<string, unknown>): Promise<boolean> => {
    const text = JSON.stringify(body);
    const answer = await postWebhook(subscription.url, deliveryHeaders({
      secrets: secretsOf(subscription),
      authMode: subscription.authMode,
      webhookId: controlMessageId(String(body.type)),
      subscriptionId: subscription.id,
      body: text,
    }), text, false).catch((error: unknown) => {
      warn("remote_mcp.events_control_failed", { subscriptionId: subscription.id, type: String(body.type), error: getErrorMessage(error) });
      return null;
    });
    return answer !== null && answer.status >= 200 && answer.status < 300;
  };

  const stateFor = (subscription: StoredSubscription): DeliveryState => {
    let state = states.get(subscription.id);
    if (!state) {
      // The client's cursor (a poll's, or a delivery's after a restart) is where to resume:
      // this machine's position when it is from this run, else the time the cursor began.
      const given = (() => {
        try {
          return decodeCursor(subscription.cursor);
        } catch {
          return null;
        }
      })();
      const fromCursor = decodePosition(given?.m[selfKey()]);
      const resumed = fromCursor && fromCursor.boot === mcpHubHead().boot ? fromCursor : null;
      const startMs = given ? Math.min(given.t, subscription.startAt) : subscription.startAt;
      const after = resumed ?? mcpHubPositionAt(startMs);
      const gapOwed = !resumed && !mcpHubCovers(startMs);
      state = { connectionId: subscription.connectionId, after, gapOwed, gapRetryAt: null, gapAttempts: 0, settleAt: null, pending: null, lastDeliveryAt: null, lastError: null, failedSince: null };
      states.set(subscription.id, state);
    }
    return state;
  };

  /**
   * A follow's address answered, or failed: the first failure starts the
   * account-wide clock (`failingSince`), later failures move `lastFailureAt`
   * at most once a day, and the next success clears both. So the address
   * counts as dead only when failures span the whole period, not after one
   * failure and quiet days. At most one vault write a day, never one per delivery.
   */
  const noteCallbackAnswer = (subscription: StoredSubscription, ok: boolean): void => {
    if (!subscription.follow) return;
    const callback = store.callback(subscription.connectionId);
    if (!callback || callback.url !== subscription.url) return;
    const at = now();
    const failing = callback.failingSince !== undefined;
    if (ok ? !failing : failing && callback.lastFailureAt !== undefined && at - callback.lastFailureAt < FAILURE_STAMP_EVERY_MS) return;
    const { failingSince: _since, lastFailureAt: _last, ...rest } = callback;
    try {
      store.saveCallback(ok ? rest : { ...rest, failingSince: callback.failingSince ?? at, lastFailureAt: at });
      deps.syncSoon();
    } catch (error) {
      warn("remote_mcp.follow_callback_save_failed", { connectionId: subscription.connectionId, error: getErrorMessage(error) });
    }
  };

  /**
   * Ends a follow the app did not stop: one signed `ended` message with the
   * reason (tried once), then the record goes. A follow with no address is
   * only removed; its next poll no longer reads it.
   */
  const endFollow = async (subscription: StoredSubscription, reason: "chat_deleted" | "connection_removed" | "delivery_failed"): Promise<void> => {
    // A follow is read again for the address the app has now: a POST that was in flight when
    // the app changed its address holds the old one, and a follow the app stopped gets no message.
    const current = subscription.follow ? store.list().find((entry) => entry.id === subscription.id) : subscription;
    if (current?.url) {
      await sendControl(current, { type: "ended", reason, follow: { id: subscription.id, ...subscription.arguments } });
    }
    store.remove(subscription.id);
    states.delete(subscription.id);
    waiting.delete(subscription.id);
    deps.syncSoon();
    // The next run removes a dead address once its last follow is gone.
    kick();
  };

  /**
   * A follow's address changed (a new URL or secret) or was removed since
   * this pass began: no more POSTs to the old one. The next run sends from
   * the same position to the address there is then.
   */
  const addressMoved = (subscription: StoredSubscription): boolean => {
    if (!subscription.follow) return false;
    const current = store.callback(subscription.connectionId);
    return !current
      || current.url !== subscription.url
      || current.secret !== subscription.secret
      || (current.authMode ?? "standard_webhooks") !== (subscription.authMode ?? "standard_webhooks");
  };

  /** True when the event is finished with: delivered, refused for good, or out of tries. */
  const attempt = async (subscription: StoredSubscription, state: DeliveryState, pending: Pending): Promise<boolean> => {
    let answer: WebhookAnswer;
    try {
      answer = await postWebhook(subscription.url, deliveryHeaders({
        secrets: secretsOf(subscription),
        authMode: subscription.authMode,
        // The draft bridge: the body's per-subscription `eventId`, reused on every retry.
        webhookId: pending.eventId,
        subscriptionId: subscription.id,
        body: pending.body,
      }), pending.body, false);
    } catch (error) {
      warn("remote_mcp.events_post_error", { subscriptionId: subscription.id, error: getErrorMessage(error) });
      answer = { status: 0, failure: "connection_refused" };
    }
    if (answer.status >= 200 && answer.status < 300) {
      noteFollowSent(subscription, pending.hubEventId);
      state.lastDeliveryAt = now();
      state.lastError = null;
      state.failedSince = null;
      noteCallbackAnswer(subscription, true);
      return true;
    }
    state.lastError = answer.failure ?? "http_4xx";
    state.failedSince ??= now();
    noteCallbackAnswer(subscription, false);
    pending.attempts += 1;
    const delay = RETRY_DELAYS_MS[pending.attempts];
    if (answer.privateAddress || answer.status === 410 || answer.status === 413 || delay === undefined) {
      warn("remote_mcp.events_delivery_dropped", { subscriptionId: subscription.id, status: answer.status, attempts: pending.attempts });
      return true;
    }
    pending.nextAt = now() + delay;
    return false;
  };

  /**
   * What a subscription's deliveries read. A chat follow covers its chat even
   * when another chat started it, and its lane's PR events when the lane is known.
   */
  const readFilterOf = (subscription: StoredSubscription): EventFilter => {
    const filter = parseFilter(subscription.names, subscription.arguments);
    return subscription.follow && filter.session ? { ...filter, includeSubagents: true, lane: subscription.lane ?? null } : filter;
  };

  /** Sends a subscription its waiting events, in order. True when more wait than one pass sends. */
  const deliver = async (subscription: StoredSubscription): Promise<boolean> => {
    const state = stateFor(subscription);
    const filter = readFilterOf(subscription);
    for (let sent = 0; sent < DELIVERIES_PER_PASS; sent += 1) {
      if (!state.pending) {
        const read = await readHere({ filter, part: encodePosition(state.after), sinceMs: null, max: 1, maxAgeMs: null });
        const first = read.events[0];
        // A turn that may be quiet waits a moment for its reply to reach its file.
        if (!first && read.waitMs) {
          state.settleAt = now() + read.waitMs;
          return false;
        }
        if (read.truncated || state.gapOwed) {
          if (state.gapRetryAt !== null && state.gapRetryAt > now()) return false;
          // Past the gap, so the next read doesn't find it again; it stays owed until the app takes the notice.
          if (read.truncated) state.after = first ? { boot: mcpHubHead().boot, seq: first.seq - 1 } : decodePosition(read.part) ?? state.after;
          if (addressMoved(subscription)) return false;
          const told = await sendControl(subscription, { type: "gap", cursor: encodeCursor({ t: subscription.startAt, m: { [selfKey()]: encodePosition(state.after) } }) });
          const delay = told ? undefined : RETRY_DELAYS_MS[state.gapAttempts + 1];
          if (delay !== undefined) {
            state.gapOwed = true;
            state.gapAttempts += 1;
            state.gapRetryAt = now() + delay;
            return false;
          }
          if (!told) warn("remote_mcp.events_gap_dropped", { subscriptionId: subscription.id, attempts: state.gapAttempts + 1 });
          state.gapOwed = false;
          state.gapRetryAt = null;
          state.gapAttempts = 0;
        }
        if (!first) {
          state.after = decodePosition(read.part) ?? state.after;
          return false;
        }
        const age = now() - Date.parse(first.occurrence.timestamp);
        if (first.occurrence.name === "chat.turn_ended" && filter.includeReply && !first.occurrence.data.reply && age < REPLY_SETTLE_MS) {
          state.settleAt = now() + (REPLY_SETTLE_MS - age);
          return false;
        }
        state.settleAt = null;
        const entryPosition = { boot: mcpHubHead().boot, seq: first.seq };
        const deletesFollowed = subscription.follow && first.occurrence.name === "chat.deleted"
          && typeof subscription.arguments.session === "string" && subscription.arguments.session === first.occurrence.data.sessionId;
        const sentByAnother = followAlreadySent(subscription, first.occurrence.eventId);
        // Another follow of the same app is sending it: this one looks again once that one is done.
        const waitFor = sentByAnother ? null : sendingElsewhere(subscription, first.occurrence.eventId);
        if (waitFor !== null) {
          state.settleAt = waitFor;
          return false;
        }
        // Another follow of the same app got it through already: this one skips it, and still ends with its chat.
        if (sentByAnother) {
          state.after = entryPosition;
          if (deletesFollowed) {
            await endFollow(subscription, "chat_deleted");
            return false;
          }
          continue;
        }
        // Clients built on the draft before the SEP require `webhook-id` = body `eventId`. One
        // per subscription, so two subscriptions on one URL never share an id a receiver drops.
        const deliveryId = `evt_${createHash("sha256").update(`${subscription.id}:${first.occurrence.eventId}`).digest("base64url").slice(0, 22)}`;
        const occurrence: McpOccurrence = {
          ...first.occurrence,
          eventId: deliveryId,
          // Safe to keep: everything up to this event is delivered or given up on.
          cursor: encodeCursor({ t: subscription.startAt, m: { [selfKey()]: encodePosition(entryPosition) } }),
        };
        state.pending = { eventId: deliveryId, hubEventId: first.occurrence.eventId, seq: first.seq, body: JSON.stringify(occurrence), attempts: 0, nextAt: now(), ...(deletesFollowed ? { endsFollow: true as const } : {}) };
      }
      const pending = state.pending;
      if (pending.nextAt > now()) return false;
      // Each POST waits on the last: stop the moment the app is revoked, the subscription
      // is removed or expires, or this machine stops serving, so no more chat data goes out.
      if (
        states.get(subscription.id) !== state
        || subscription.refreshBefore <= now()
        || !deps.connection(subscription.connectionId)
        || !deps.servingHere()
        || addressMoved(subscription)
      ) return false;
      const finished = await attempt(subscription, state, pending);
      if (!finished) return false;
      state.after = { boot: mcpHubHead().boot, seq: pending.seq };
      state.pending = null;
      // The followed chat is gone, and the app was told: the follow ends.
      if (pending.endsFollow) {
        await endFollow(subscription, "chat_deleted");
        return false;
      }
    }
    // More waiting: the next pass sends them.
    return true;
  };

  /**
   * Up to `PARALLEL_DELIVERIES` subscriptions deliver at once, each on its own:
   * a slow endpoint holds only its own slot, and the others go on.
   */
  const delivering = new Set<string>();
  /** Asked for while delivering: runs once more after. */
  const again = new Set<string>();
  const waiting = new Map<string, () => Promise<boolean | void>>();
  const pump = (): void => {
    for (const [id, task] of waiting) {
      if (delivering.size >= PARALLEL_DELIVERIES) return;
      waiting.delete(id);
      delivering.add(id);
      void task().then((more) => {
        if (more) again.add(id);
      }).finally(() => {
        delivering.delete(id);
        if (again.delete(id)) kick();
        pump();
        scheduleRetry();
      });
    }
  };
  /** The subscriptions the current run queued: a waiting task no run still wants is dropped. */
  let queuedThisRun = new Set<string>();
  const enqueue = (id: string, task: () => Promise<boolean | void>): void => {
    queuedThisRun.add(id);
    if (delivering.has(id)) again.add(id);
    else waiting.set(id, task);
  };

  const run = (): void => {
    const subscriptions = store.list();
    const self = selfKey();
    const ids = new Set(subscriptions.map((entry) => entry.id));
    for (const id of states.keys()) if (!ids.has(id)) states.delete(id);
    queuedThisRun = new Set();
    const serving = deps.servingHere();
    // A follow address of a removed connection, or one whose deliveries failed for 14 days with
    // no success between: its machine ends its follows at once, any machine a day later.
    const deadCallbacks = new Set<string>();
    for (const callback of store.callbacks()) {
      const failingFor = callback.failingSince === undefined ? 0 : now() - callback.failingSince;
      const failuresSpan = callback.failingSince !== undefined && callback.lastFailureAt !== undefined
        && callback.lastFailureAt - callback.failingSince >= FOLLOW_FAILING_END_MS - ORPHAN_AFTER_MS;
      const failed = failingFor >= FOLLOW_FAILING_END_MS && failuresSpan;
      // A removed connection never delivers, so its address's age stands in for the failing clock.
      const gone = !deps.connection(callback.connectionId);
      const decides = callback.savedBy === self
        || (gone ? now() - callback.savedAt >= ORPHAN_AFTER_MS : failingFor >= FOLLOW_FAILING_END_MS + ORPHAN_AFTER_MS);
      if ((gone || failed) && decides) deadCallbacks.add(callback.connectionId);
    }
    for (const subscription of subscriptions) {
      const owner = subscription.servedBy === self;
      if (subscription.refreshBefore <= now()) {
        // Its own machine removes it; any machine does once that one stayed away a day.
        if (owner || subscription.refreshBefore <= now() - ORPHAN_AFTER_MS) store.remove(subscription.id);
        states.delete(subscription.id);
        continue;
      }
      const connection = deps.connection(subscription.connectionId);
      if (!connection || (subscription.follow && deadCallbacks.has(subscription.connectionId))) {
        // A removed connection's follow with no address: its machine ends it at once, any machine once it is a day old.
        const orphanFollow = !subscription.url && now() - subscription.createdAt >= ORPHAN_AFTER_MS;
        if (subscription.follow && (owner || deadCallbacks.has(subscription.connectionId) || orphanFollow)) {
          enqueue(subscription.id, () => endFollow(subscription, connection ? "delivery_failed" : "connection_removed"));
        } else if (owner) {
          enqueue(subscription.id, async () => {
            await sendControl(subscription, { type: "terminated", error: { code: EVENTS_ERROR.forbidden, message: "Access revoked: the app's DAEX MCP connection was removed." } });
            store.remove(subscription.id);
          });
        }
        states.delete(subscription.id);
        continue;
      }
      // A follow with no address (yet, or any more) is read by poll; nothing to send, and
      // nothing to retry: an event waiting for an address that went is not tried again.
      if (!subscription.url) {
        const state = states.get(subscription.id);
        if (state) Object.assign(state, { pending: null, settleAt: null, gapRetryAt: null });
        continue;
      }
      const onlyKey = subscription.machineKey ?? connection.onlyMachine?.machineKey ?? null;
      if (!serving || (onlyKey && onlyKey !== self)) continue;
      enqueue(subscription.id, () => deliver(subscription).catch((error: unknown) => {
        warn("remote_mcp.events_delivery_failed", { subscriptionId: subscription.id, error: getErrorMessage(error) });
        return false;
      }));
    }
    // A dead address goes only once every follow of its connection has ended: an `ended`
    // message still to send (a follow that was delivering when this run queued its end) reads it.
    let removedCallback = false;
    for (const connectionId of deadCallbacks) {
      if (store.storedFollows(connectionId).length) continue;
      store.removeCallback(connectionId);
      removedCallback = true;
    }
    if (removedCallback) deps.syncSoon();
    // Expired, removed, revoked or no longer served here since it was queued: it waits no more.
    for (const id of waiting.keys()) if (!queuedThisRun.has(id)) waiting.delete(id);
    pump();
    scheduleRetry();
  };

  let timerAt = 0;
  /** Runs the subscriptions once, `ms` from now, in place of any run already set. */
  const arm = (ms: number): void => {
    if (timer) clearTimeout(timer);
    timerAt = now() + ms;
    timer = setTimeout(() => {
      timer = null;
      run();
    }, ms);
    timer.unref?.();
  };

  /**
   * The next try or settled reply any subscription waits for, unless a run is
   * already set. One delivering now is left out: its own end runs it again.
   */
  const scheduleRetry = (): void => {
    if (timer) return;
    const next = Math.min(...[...states].flatMap(([id, state]) => delivering.has(id) ? [] : [
      ...(state.pending ? [state.pending.nextAt] : []),
      ...(state.settleAt !== null ? [state.settleAt] : []),
      ...(state.gapRetryAt !== null ? [state.gapRetryAt] : []),
    ]));
    if (Number.isFinite(next)) arm(Math.max(250, next - now()));
  };

  /** Checks the subscriptions soon: a new event, a new subscription, or the service's refresh. */
  const kick = (): void => {
    // A run already due this soon stays: events less than 250 ms apart must not keep pushing it back.
    if (timer && timerAt <= now() + 250) return;
    arm(250);
  };

  // Only when something is sent to an address: a machine with none does nothing per event.
  let hasSubscriptions = false;
  /** Any record to look after: a follow read by poll expires, a callback of a removed app goes. */
  let hasRecords = false;
  const noticeSubscriptions = (): void => {
    const all = store.list();
    hasSubscriptions = all.some((entry) => entry.url);
    hasRecords = all.length > 0 || store.callbacks().length > 0;
  };
  noticeSubscriptions();
  onMcpEvent(() => {
    if (hasSubscriptions) kick();
  });

  /** Checks a follow address with the challenge, then saves it as the connection's one callback. */
  const setCallback = async (connection: RemoteMcpConnectionSummary, rawUrl: unknown, secret: string): Promise<void> => {
    const problem = webhookUrlProblem(rawUrl, "`url`");
    if (problem) throw invalid(problem);
    if (!secretBytes(secret)) throw invalid("`secret` must be `whsec_` and the base64 of 24 to 64 random bytes. Leave it out and DAEX makes one.");
    const url = String(rawUrl).trim();
    const existing = store.callback(connection.id);
    if (existing?.url === url && existing.secret === secret && (existing.authMode ?? "standard_webhooks") === "standard_webhooks") return;
    await verifyOnce(`${connection.id}\n${url}\n${secret}`, `follow_${connection.id}`, url, secret);
    const at = now();
    const rotated = existing?.url === url && (existing.authMode ?? "standard_webhooks") === "standard_webhooks";
    store.saveCallback({
      v: 1,
      connectionId: connection.id,
      url,
      secret,
      authMode: "standard_webhooks",
      // The same address with a new secret: both sign for a few minutes, so a delivery under way still checks.
      ...(rotated && existing ? { previousSecret: existing.secret, previousSecretUntil: at + SECRET_GRACE_MS } : {}),
      savedAt: at,
      savedBy: selfKey(),
    });
    deps.syncSoon();
    noticeSubscriptions();
    kick();
  };

  /** Public summary of a connection's saved push webhook (no secret). */
  const callbackSummary = (connectionId: string): RemoteMcpConnectionWebhook | null => {
    const callback = store.callback(connectionId);
    if (!callback) return null;
    let host = callback.url;
    try {
      host = new URL(callback.url).host;
    } catch {
      // keep raw string
    }
    const authMode: RemoteMcpWebhookAuthMode = callback.authMode ?? "standard_webhooks";
    return {
      url: callback.url,
      host,
      authMode,
      hasSecret: Boolean(callback.secret),
      failingSince: callback.failingSince !== undefined ? new Date(callback.failingSince).toISOString() : null,
    };
  };

  /**
   * Owner-configured push webhook from Settings or `daex mcp webhook`.
   * Accepts Standard Webhooks (`whsec_…`), a Bearer secret, or a plain
   * capability URL (no custom verification challenge required since the owner
   * explicitly entered the URL). Pass null/empty `url` to remove it.
   */
  const setOwnerCallback = (
    connectionId: string,
    input: { url?: string | null; secret?: string | null; authMode?: RemoteMcpWebhookAuthMode | null },
  ): RemoteMcpConnectionWebhook | null => {
    const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
    if (!rawUrl) {
      store.removeCallbackOrThrow(connectionId);
      deps.syncSoon();
      noticeSubscriptions();
      kick();
      return null;
    }
    const problem = webhookUrlProblem(rawUrl, "Webhook URL");
    if (problem) throw new Error(problem);
    const existing = store.callback(connectionId);
    const existingAuthMode: RemoteMcpWebhookAuthMode | null = existing
      ? (existing.authMode ?? "standard_webhooks")
      : null;
    const providedSecret = typeof input.secret === "string" ? input.secret.trim() : null;
    const explicitAuthMode = isRemoteMcpWebhookAuthMode(input.authMode) ? input.authMode : null;
    // Empty/omitted secret when updating the same URL only keeps the saved secret when the authMode matches.
    const canKeepExistingSecret = Boolean(
      existing
      && existing.url === rawUrl
      && (explicitAuthMode === null || explicitAuthMode === existingAuthMode),
    );
    const existingSecret = canKeepExistingSecret ? (existing?.secret ?? "") : "";
    const secret = explicitAuthMode === "none" ? "" : (providedSecret ?? existingSecret);
    if (secret.length > 2_048) throw new Error("Webhook secret is too long.");
    let authMode: RemoteMcpWebhookAuthMode;
    if (explicitAuthMode) {
      authMode = explicitAuthMode;
    } else if (!secret) {
      authMode = "none";
    } else if (providedSecret === null && canKeepExistingSecret && existingAuthMode) {
      authMode = existingAuthMode;
    } else if (secretBytes(secret)) {
      authMode = "standard_webhooks";
    } else {
      authMode = "bearer";
    }
    if (authMode === "standard_webhooks" && !secretBytes(secret)) {
      throw new Error("Standard Webhooks signing requires a `whsec_…` secret (24–64 base64 bytes). Use Bearer auth for any other key.");
    }
    if (authMode === "bearer") {
      if (!secret) throw new Error("Enter the Bearer token/secret, or choose No header.");
      if (!isValidBearerSecret(secret)) {
        throw new Error("Webhook Bearer token must contain printable ASCII characters with no spaces or line breaks.");
      }
    }
    const at = now();
    const sameStandard = existing !== null
      && authMode === "standard_webhooks"
      && existing.url === rawUrl
      && (existing.authMode ?? "standard_webhooks") === "standard_webhooks";
    const rotated = sameStandard && existing.secret !== secret;
    const keepGrace = sameStandard
      && !rotated
      && Boolean(existing.previousSecret)
      && (existing.previousSecretUntil ?? 0) > at;
    store.saveCallback({
      v: 1,
      connectionId,
      url: rawUrl,
      secret,
      authMode,
      ...(rotated
        ? { previousSecret: existing.secret, previousSecretUntil: at + SECRET_GRACE_MS }
        : keepGrace
          ? { previousSecret: existing.previousSecret, previousSecretUntil: existing.previousSecretUntil }
          : {}),
      savedAt: at,
      savedBy: selfKey(),
    });
    deps.syncSoon();
    noticeSubscriptions();
    kick();
    return callbackSummary(connectionId);
  };

  return {
    subscribe: async (connection: RemoteMcpConnectionSummary, params: Record<string, unknown>) => {
      const answer = await subscribe(connection, params);
      hasSubscriptions = true;
      hasRecords = true;
      return answer;
    },
    unsubscribe: (connection: RemoteMcpConnectionSummary, params: Record<string, unknown>): void => {
      unsubscribe(connection, params);
      noticeSubscriptions();
    },
    /** The service's periodic refresh: subscriptions from other machines, expiry and revocation. */
    refresh(): void {
      noticeSubscriptions();
      if (hasRecords || states.size) kick();
    },
    /** What remoteMcpFollow.ts keeps here: follows ride this store and delivery loop. */
    follows: {
      /** A connection's follows as stored (their own time limit, no address filled in). */
      stored: (connectionId: string): StoredSubscription[] => store.storedFollows(connectionId),
      /** Subscriptions and follows the connection holds now, against the 100 it may keep. */
      liveCount: (connectionId: string): number =>
        store.list().filter((entry) => entry.connectionId === connectionId && entry.refreshBefore > now()).length,
      maxPerConnection: MAX_SUBSCRIPTIONS_PER_CONNECTION,
      save(record: StoredSubscription): void {
        store.save(record);
        deps.syncSoon();
        noticeSubscriptions();
        kick();
      },
      remove(id: string): void {
        store.removeOrThrow(id);
        states.delete(id);
        waiting.delete(id);
        deps.syncSoon();
        noticeSubscriptions();
      },
      callback: (connectionId: string): StoredCallback | null => store.callback(connectionId),
      callbackSummary,
      setCallback,
      setOwnerCallback,
      /** Puts a connection's address back as it was (`null`: none), after a follow that changed it failed to save. */
      restoreCallback(connectionId: string, previous: StoredCallback | null): void {
        try {
          if (previous) store.saveCallback(previous);
          else store.removeCallback(connectionId);
        } catch (error) {
          warn("remote_mcp.follow_callback_restore_failed", { connectionId, error: getErrorMessage(error) });
        }
        deps.syncSoon();
        noticeSubscriptions();
      },
    },
  };
}

export type McpWebhooks = ReturnType<typeof createMcpWebhooks>;
