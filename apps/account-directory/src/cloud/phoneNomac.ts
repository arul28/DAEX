/**
 * The ADE Cloud iPhone on NoMac (`phones.ts` picks the provider per account).
 *
 * NoMac's account key (`NOMAC_API_KEY`) lives only here. A brain gets a token
 * for one phone (it can drive that phone, never start, list or stop one) and a
 * person's window gets a view link signed for their account alone. Each phone
 * starts with NoMac's own spend cap and time limit set to what the account may
 * still use, so it stops by itself there. NoMac's signed webhook settles the
 * rows (`handleNomacWebhook` in `phones.ts`; its signature is checked here).
 */

import { CLOUD_PHONE_IDLE_SECONDS } from "../../../desktop/src/shared/cloudPhone";
import type { CloudEnv } from "./store";
import { CLOUD_PHONE_DEFAULT_SLOT, CLOUD_PHONE_SLOT_PATTERN, type CloudPhoneNomacTunnelAccess } from "./contract";
import { constantTimeEqual, sha256Hex, toHex } from "../../../worker-common/src/crypto";
import { fail } from "./http";
import { withoutLinks } from "./phoneArtifacts";
import { cachedHmacSha256Key } from "./seal";
import { reportCloudFailure } from "./store";
import {
  LIVE_STATES,
  TOKEN_MINUTES,
  VIEW_MINUTES,
  isoMs,
  saysLinkFailed,
  sentryCode,
  stopRefused,
  type PhoneProviderServer,
  type PhoneRead,
  type PhoneSession,
  type ProviderInstall,
} from "./phoneProvider";

const NOMAC_ORIGIN = "https://nomac.app";
const NOMAC_SIMULATOR_BASE = `${NOMAC_ORIGIN}/api/v1/simulator`;
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * The spend cap a phone starts with, a minute of its time limit: $0.90 an
 * hour. NoMac bills ADE $0.60 an hour per whole minute (since 2026-11-23), so
 * the time limit stops a phone first; the cap is the backstop.
 */
const NOMAC_MICROS_PER_MINUTE = 15_000;
/** The visitor signature inside a view link lives up to NoMac's 15-minute ceiling (fewer viewer reloads). */
const VISITOR_SECONDS = 900;
/** NoMac's signature on a webhook older than this is refused. */
const WEBHOOK_TOLERANCE_SECONDS = 300;

export type NomacAnswer = { status: number; body: Record<string, unknown> | null };

/** NoMac's label for an ADE account (and optional tester slot): its id, never an email. */
export function phoneLabelFor(userId: string, slot = CLOUD_PHONE_DEFAULT_SLOT): string | null {
  const label = slot === CLOUD_PHONE_DEFAULT_SLOT ? `ade:${userId}` : `ade:${userId}:${slot}`;
  return /^[A-Za-z0-9._:@-]{1,64}$/.test(label) ? label : null;
}

/**
 * Bounded NoMac label for an ADE account + slot: uses `ade:<userId>` / `ade:<userId>:<slot>` when it fits
 * NoMac's 64-char cap, and falls back to a deterministic bounded hash `ade:s:<32-hex>[:<slot>]` (<= 55 chars)
 * so long account IDs with valid slot names stay usable.
 */
export async function resolvedPhoneLabelFor(userId: string, slot = CLOUD_PHONE_DEFAULT_SLOT): Promise<string | null> {
  const direct = phoneLabelFor(userId, slot);
  if (direct) return direct;
  if (!userId || !CLOUD_PHONE_SLOT_PATTERN.test(slot)) return null;
  const hash = (await sha256Hex(userId)).slice(0, 32);
  const bounded = slot === CLOUD_PHONE_DEFAULT_SLOT ? `ade:s:${hash}` : `ade:s:${hash}:${slot}`;
  return /^[A-Za-z0-9._:@-]{1,64}$/.test(bounded) ? bounded : null;
}

/** Whether a NoMac label uses the bounded hashed account form (`ade:s:<32-hex>...`). */
export function isHashedPhoneLabel(label: unknown): boolean {
  return typeof label === "string" && /^ade:s:[0-9a-f]{32}(?::[a-z0-9_-]{1,16})?$/.test(label);
}

/** Splits a NoMac label (`ade:<userId>` or `ade:<userId>:<slot>`) into its ADE account and slot. */
export function parsePhoneLabel(label: unknown): { userId: string; slot: string } | null {
  if (typeof label !== "string" || !label.startsWith("ade:") || label.length <= 4) return null;
  if (isHashedPhoneLabel(label)) return null;
  const rest = label.slice(4);
  const colon = rest.lastIndexOf(":");
  if (colon > 0) {
    const maybeSlot = rest.slice(colon + 1);
    if (CLOUD_PHONE_SLOT_PATTERN.test(maybeSlot)) {
      return { userId: rest.slice(0, colon), slot: maybeSlot };
    }
  }
  return { userId: rest, slot: CLOUD_PHONE_DEFAULT_SLOT };
}

/** The ADE account a NoMac label names (`ade:<userId>` or `ade:<userId>:<slot>`), or null for a label ADE did not make. */
export function userIdOfLabel(label: unknown): string | null {
  return parsePhoneLabel(label)?.userId ?? null;
}

/** `timeoutMs`: a call that asks NoMac to hold (`?wait=`) needs longer than the default 20 s; the Mac's boot and exec do. */
export async function nomac(env: Pick<CloudEnv, "NOMAC_API_KEY">, method: string, path: string, body?: unknown, idempotencyKey?: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<NomacAnswer> {
  const key = env.NOMAC_API_KEY?.trim();
  if (!key) return { status: 503, body: null };
  const response = await fetch(`${NOMAC_ORIGIN}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
    // Workers have no `redirect: "error"`: a redirect is answered as a failure here.
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) return { status: 502, body: null };
  const parsed = await response.json().catch(() => null) as unknown;
  return { status: response.status, body: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null };
}

export function errorOf(answer: NomacAnswer): { code: string; message: string } {
  const error = answer.body?.error as { code?: unknown; message?: unknown } | undefined;
  return {
    code: typeof error?.code === "string" ? error.code : `http_${answer.status}`,
    message: typeof error?.message === "string" ? error.message : "The phone service did not answer.",
  };
}

export async function nomacTunnel(env: CloudEnv, phoneId: string): Promise<CloudPhoneNomacTunnelAccess | Response> {
  const path = `/api/v1/simulator/sessions/${encodeURIComponent(phoneId)}/tunnel`;
  const answer = await nomac(env, "POST", path, {}).catch((): NomacAnswer => ({ status: 504, body: null }));
  if (answer.status === 404 || answer.status === 410) {
    return fail("phone_not_running", "The cloud iPhone this command was using has stopped.", 409);
  }
  const { url, protocol = "nomac.tunnel", token } = answer.body ?? {};
  const endpoint = typeof url === "string" ? URL.parse(url) : null;
  const key = env.NOMAC_API_KEY?.trim();
  const validProtocolWord = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value);
  if (answer.status < 200 || answer.status >= 300 || !endpoint || endpoint.protocol !== "wss:" || endpoint.username || endpoint.password
    || !validProtocolWord(protocol) || !validProtocolWord(token) || !key
    || [endpoint.href, protocol, token].some((value) => value.includes(key))) {
    reportCloudFailure("cloud.phone_tunnel_unavailable", { status: answer.status }, "cloud-phone");
    return fail("phone_tunnel_unavailable", "The cloud iPhone tunnel isn't answering right now. Try again.", 502);
  }
  return { provider: "nomac", url: endpoint.href, protocol, token };
}

/**
 * NoMac failed us: logged with its code (never a credential), sent to Sentry
 * per event and code (its phone limit, a 5xx and a refusal each their own
 * issue), and answered as one plain sentence.
 */
function providerFailure(event: string, answer: NomacAnswer, userId: string): Response {
  const { code, message } = errorOf(answer);
  reportCloudFailure(`${event}.${sentryCode(code)}`, { userId, status: answer.status, code }, "cloud-phone");
  if (code === "start_rate_limited" || answer.status === 429) {
    return fail("phone_busy", "Too many phones started in a row. Wait a minute, then try again.", 429);
  }
  if (code === "insufficient_credit" || code === "credit") {
    reportCloudFailure("cloud.phone_nomac_credit", { status: answer.status });
    // A 5xx may still hide a phone it made (502); a 4xx refusal made none.
    return fail("phone_unavailable", "The DAEX Cloud iPhone can't start right now. DAEX has been told.", answer.status >= 500 ? 502 : 503);
  }
  return fail("phone_unavailable", answer.status >= 500 || answer.status === 503
    ? "The DAEX Cloud iPhone isn't answering right now. Try again in a moment."
    : `The DAEX Cloud iPhone refused that: ${withoutLinks(message)}`, answer.status >= 500 ? 502 : 400);
}

/**
 * Why a NoMac webhook says a session ended: its `data.reason` (`idle`, `stopped`, `time_limit`, …), sent beside the
 * session, which carries none. A short word, or null.
 */
export function webhookEndReason(data: unknown): string | null {
  const reason = data && typeof data === "object" ? (data as Record<string, unknown>).reason : null;
  return typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason) ? reason : null;
}

/** Queue expiry from a `phone.queued` webhook (`data.queue_expires_at`), or null. */
export function webhookQueueExpiresAt(data: unknown): string | null {
  const value = data && typeof data === "object" ? (data as Record<string, unknown>).queue_expires_at : null;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

export function sessionOf(value: unknown): PhoneSession | null {
  const session = value as PhoneSession | null;
  return session && typeof session.id === "string" && typeof session.state === "string" ? session : null;
}

/** One phone as NoMac answers it now, or null when it can't be read. */
async function readSession(env: Pick<CloudEnv, "NOMAC_API_KEY">, phoneId: string): Promise<PhoneRead | null> {
  // A timeout or a dropped connection is unreadable, like a 5xx: callers fall back to the phone id they know.
  const answer = await nomac(env, "GET", `/api/v1/simulator/sessions/${encodeURIComponent(phoneId)}`).catch((): NomacAnswer => ({ status: 504, body: null }));
  const session = sessionOf(answer.body?.session);
  return answer.status === 200 && session ? { session, stopNotice: answer.body?.stop_notice } : null;
}

async function phoneToken(env: CloudEnv, sessionId: string, userId: string): Promise<{ token: string; expiresAt: number } | Response> {
  const answer = await nomac(env, "POST", `/api/v1/simulator/sessions/${encodeURIComponent(sessionId)}/token`, { minutes: TOKEN_MINUTES });
  const token = answer.body?.token;
  const expiresAt = isoMs(answer.body?.expires_at);
  if (answer.status !== 200 || typeof token !== "string" || !token.startsWith("nmp_") || expiresAt == null) {
    return providerFailure("cloud.phone_token_failed", answer, userId);
  }
  return { token, expiresAt };
}

const base64url = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const nomacEncoder = new TextEncoder();

/**
 * NoMac's visitor signature (HS256 over `{ sub, sid, iat, exp }` with the
 * `nme_` embed secret), for a view link's `#visitor=` (`nomacViewLink`). It
 * lives `VISITOR_SECONDS`.
 */
async function signNomacVisitor(secret: string, sessionId: string, visitor: string, now: number): Promise<string> {
  const issued = Math.floor(now / 1000);
  const header = base64url(nomacEncoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64url(nomacEncoder.encode(JSON.stringify({ sub: visitor, sid: sessionId, iat: issued, exp: issued + VISITOR_SECONDS })));
  const key = await cachedHmacSha256Key(secret);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, nomacEncoder.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${base64url(mac)}`;
}

/**
 * NoMac builds on the phone's own Mac (`app_run`), with the Xcode that host
 * has: 27.2 when last seen (2026-11-27). NoMac has no build-only tool, so a
 * build there always has the phone up.
 */
const NOMAC_TOOLCHAIN = { xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: false } as const;

/* ---- An app from its link (`app` on a session) ---- */

/** Said when the phone stopped before or while an app went on it. */
const phoneStopped = (): Response => fail("phone_not_running", "The cloud iPhone this command was using has stopped.", 409);

/** The install a session's `app` is, or null for a session with none. Its id is when it was asked for, so a later install is never read as this one. */
function installOf(session: unknown): ProviderInstall | null {
  const app = (session as { app?: unknown } | null | undefined)?.app as { state?: unknown; bundle_id?: unknown; error?: { code?: unknown; message?: unknown } | null; asked_at?: unknown } | null | undefined;
  if (!app || typeof app !== "object" || typeof app.state !== "string") return null;
  const base = { id: `n${isoMs(app.asked_at) ?? 0}`, bundleId: typeof app.bundle_id === "string" ? app.bundle_id : null };
  if (app.state === "installed") return { ...base, status: "installed" };
  if (app.state !== "failed") return { ...base, status: "pending" };
  const code = typeof app.error?.code === "string" ? app.error.code : "";
  const message = typeof app.error?.message === "string" ? app.error.message : "";
  return { ...base, status: "failed", error: message, linkFailed: saysLinkFailed(`${code} ${message}`) };
}

/** NoMac's refusal of the app itself (`app_url_refused`), not of the phone or the account. */
const refusesApp = (answer: NomacAnswer): boolean => (answer.status === 400 || answer.status === 422) && errorOf(answer).code.startsWith("app_");

export const NOMAC_PHONE: PhoneProviderServer = {
  canStart: (env) => Boolean(env.NOMAC_API_KEY?.trim()),
  hasKey: (env) => Boolean(env.NOMAC_API_KEY?.trim()),
  ownsTimeLimit: true,
  stopFailedEvent: "cloud.phone_stop_failed.",
  toolchain: () => ({ ...NOMAC_TOOLCHAIN }),

  async start(env, { userId, label, slot, device, minutes, lastPhoneId, now, idempotencyKey, recovering, app }) {
    if (!label) {
      return fail("phone_unavailable", "The DAEX Cloud iPhone can't be used with this account.", 400);
    }
    const phone = {
      label,
      ...(device ? { device } : {}),
      limits: {
        max_duration_seconds: minutes * 60,
        idle_timeout_seconds: CLOUD_PHONE_IDLE_SECONDS,
        spend_cap_microunits: String(minutes * NOMAC_MICROS_PER_MINUTE),
      },
    };
    // A retry of this start reaches the same phone via the reservation's stable idempotency key.
    const key = idempotencyKey ?? `ade-phone-${userId}-${slot}-${lastPhoneId ?? "first"}-${Math.floor(now / 10_000)}`;
    // NoMac takes no `app` with `reuse`. So the app goes along only on a start that never ran before: a retry finds the
    // phone by its label (`reuse`) and the app goes on it after (`installApp`). The key is another one, since the body is.
    const withApp = app && !recovering
      ? await nomac(env, "POST", "/api/v1/simulator/sessions", { ...phone, app: { url: app.url, launch: false } }, `${key}-app`)
      : null;
    // A link NoMac refuses starts nothing: the phone then starts without the app, which goes on it after.
    const answer = withApp && !refusesApp(withApp)
      ? withApp
      : await nomac(env, "POST", "/api/v1/simulator/sessions", { ...phone, reuse: true }, key);
    const install = answer === withApp ? installOf(answer.body?.session) : null;
    const session = sessionOf(answer.body?.session);
    // A success it couldn't read may have made a phone: answered as unknown (502), never as a refusal.
    if (answer.status < 400 && !session) return providerFailure("cloud.phone_start_failed", { status: 502, body: null }, userId);
    if (answer.status >= 400 || !session) return providerFailure("cloud.phone_start_failed", answer, userId);
    return { session, reused: answer.body?.reused === true, ...(install ? { install } : {}) };
  },

  async installApp(env, { userId, phone, app }) {
    const path = `/api/v1/simulator/sessions/${encodeURIComponent(phone.id)}/app`;
    // The key names this one request: the same key later would answer with this install again.
    const key = `ade-app-${crypto.randomUUID()}`;
    const ask = (): Promise<NomacAnswer> => nomac(env, "POST", path, { url: app.url, launch: false }, key).catch((): NomacAnswer => ({ status: 504, body: null }));
    let answer = await ask();
    // The same key and body: a request that did arrive is answered, not made twice.
    if (answer.status >= 500) answer = await ask();
    if (answer.status === 404 || answer.status === 410) return phoneStopped();
    if (refusesApp(answer)) return { id: "refused", status: "failed", bundleId: null, error: errorOf(answer).message, linkFailed: true };
    const { code } = errorOf(answer);
    if (answer.status === 409 && code === "app_install_running") {
      return fail("app_install_running", "Another app is going on this cloud iPhone right now. Try again in a moment.", 409);
    }
    if (answer.status === 409) return fail("phone_starting", "Your DAEX Cloud iPhone is still starting. Try again in a moment.", 409);
    const install = installOf(answer.body?.session) ?? installOf(answer.body);
    if (answer.status >= 400 || !install) return providerFailure("cloud.phone_app_install_failed", answer.status < 400 ? { status: 502, body: null } : answer, userId);
    return install;
  },

  async installStatus(env, { phone, installId }) {
    const answer = await nomac(env, "GET", `/api/v1/simulator/sessions/${encodeURIComponent(phone.id)}`).catch((): NomacAnswer => ({ status: 504, body: null }));
    if (answer.status === 404 || answer.status === 410) return phoneStopped();
    const session = sessionOf(answer.body?.session);
    if (answer.status !== 200 || !session) return fail("phone_unavailable", "The DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
    if (!LIVE_STATES.has(session.state)) return phoneStopped();
    const install = installOf(session);
    if (!install || (install.id !== installId && installId !== "n0")) {
      return { id: installId, status: "failed", bundleId: null, error: "Another app install took this one's place." };
    }
    return { ...install, id: installId };
  },

  async extend(env, _userId, phoneId, minutes, idempotencyKey) {
    const answer = await nomac(env, "POST", `/api/v1/simulator/sessions/${encodeURIComponent(phoneId)}/extend`, {
      minutes: Math.max(1, Math.min(360, Math.round(minutes))),
    }, idempotencyKey).catch((): NomacAnswer => ({ status: 504, body: null }));
    if (answer.status >= 200 && answer.status < 300) {
      // Require an explicit positive acknowledgment or validated matching live session; reject empty/false/mismatched 2xx bodies (#7).
      if (!answer.body || answer.body.error != null || answer.body.ok === false || answer.body.success === false || answer.body.extended === false) {
        return { ok: false, status: 502, code: "invalid_response" };
      }
      const parsedSession = sessionOf(answer.body.session);
      if (parsedSession && parsedSession.id !== phoneId) {
        return { ok: false, status: 502, code: "invalid_response" };
      }
      const hasPositiveAck = answer.body.ok === true
        || answer.body.success === true
        || answer.body.extended === true
        || Boolean(parsedSession && LIVE_STATES.has(parsedSession.state));
      if (!hasPositiveAck) {
        return { ok: false, status: 502, code: "invalid_response" };
      }
      return { ok: true, session: parsedSession };
    }
    const { code } = errorOf(answer);
    if (code === "session_at_longest") {
      return { ok: false, atLongest: true, status: answer.status, code };
    }
    return { ok: false, status: answer.status, code };
  },

  read: (env, _userId, phoneId) => readSession(env, phoneId),

  async gone(env, _userId, phoneId) {
    const answer = await nomac(env, "GET", `/api/v1/simulator/sessions/${encodeURIComponent(phoneId)}`).catch((): NomacAnswer => ({ status: 504, body: null }));
    return answer.status === 404 || answer.status === 410;
  },

  async stop(env, _userId, phoneId) {
    const answer = await nomac(env, "DELETE", `/api/v1/simulator/sessions/${encodeURIComponent(phoneId)}`).catch((): NomacAnswer => ({ status: 504, body: null }));
    if (stopRefused(answer.status)) return { ok: false, status: answer.status, code: errorOf(answer).code };
    return { ok: true, status: answer.status, after: await readSession(env, phoneId) };
  },

  async startAnswer(env, session, userId) {
    const token = await phoneToken(env, session.id, userId);
    return token instanceof Response ? token : { token, apiBase: NOMAC_SIMULATOR_BASE };
  },

  async view(env, { userId, phone, label, control, now }) {
    const link = await nomacViewLink(env, `/api/v1/simulator/sessions/${encodeURIComponent(phone.id)}/view`, phone.id, label, control, now);
    if (!link.ok) return providerFailure("cloud.phone_view_failed", link.answer, userId);
    return { url: link.url, expiresAt: link.expiresAt, control, provider: "nomac" };
  },
};

/**
 * A NoMac view link for one session (a phone's or a Mac's, `path` is its
 * `/view` call), lasting `VIEW_MINUTES`. Signed for this account alone with
 * `#visitor=` when the embed secret is set and there is a `visitor`, so a
 * copied link opens nothing; without one the link itself is the permission.
 * Not ok: NoMac's answer (a timeout reads as a 504), for the caller's own refusal.
 */
export async function nomacViewLink(
  env: Pick<CloudEnv, "NOMAC_API_KEY" | "NOMAC_EMBED_SECRET">,
  path: string,
  sessionId: string,
  visitor: string | null,
  control: boolean,
  now: number,
): Promise<{ ok: true; url: string; expiresAt: number } | { ok: false; answer: NomacAnswer }> {
  const secret = env.NOMAC_EMBED_SECRET?.trim() || null;
  const signs = secret && visitor ? { secret, visitor } : null;
  const answer = await nomac(env, "POST", path, {
    control,
    minutes: VIEW_MINUTES,
    ...(signs ? { visitor: signs.visitor } : {}),
  }).catch((): NomacAnswer => ({ status: 504, body: null }));
  const url = answer.body?.url;
  const expiresAt = isoMs(answer.body?.expires_at);
  if (answer.status !== 200 || typeof url !== "string" || !url.startsWith(`${NOMAC_ORIGIN}/`) || expiresAt == null) return { ok: false, answer };
  return { ok: true, url: signs ? `${url}#visitor=${await signNomacVisitor(signs.secret, sessionId, signs.visitor, now)}` : url, expiresAt };
}

/** `nomac-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, fresh and matching, compared in constant time. */
export async function nomacSignatureValid(secret: string, header: string | null, raw: string, now: number): Promise<boolean> {
  if (!header) return false;
  const parts = new Map(header.split(",").map((part) => {
    const at = part.indexOf("=");
    return [part.slice(0, at).trim(), part.slice(at + 1).trim()] as const;
  }));
  const t = Number(parts.get("t"));
  const given = parts.get("v1") ?? "";
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > WEBHOOK_TOLERANCE_SECONDS || !/^[0-9a-f]{64}$/i.test(given)) return false;
  const key = await cachedHmacSha256Key(secret);
  const expected = toHex(await crypto.subtle.sign("HMAC", key, nomacEncoder.encode(`${parts.get("t")}.${raw}`)));
  return constantTimeEqual(expected, given.toLowerCase());
}

/**
 * An account's deletion at NoMac: its live phones stop, and NoMac forgets what
 * it kept for the label (saved states, replays, workspace). Returns `"deleted"`
 * when NoMac confirmed label deletion (2xx) or `"not_found"` (404) so callers
 * with an in-flight start can keep a durable retry obligation until the start
 * window expires. Throws on transient/list/stop/delete errors so deletion retries.
 */
export async function forgetNomacLabelDetailed(env: Pick<CloudEnv, "NOMAC_API_KEY">, label: string): Promise<"deleted" | "not_found"> {
  const listed = await nomac(env, "GET", `/api/v1/simulator/sessions?${new URLSearchParams({ label, limit: "100" }).toString()}`);
  // Unread is not "none": the deletion is tried again rather than leaving a phone or its data behind.
  if (listed.status !== 200) throw new Error(`phone_list_${errorOf(listed).code}`);
  const sessions = Array.isArray(listed.body?.sessions) ? (listed.body.sessions as unknown[]).map(sessionOf) : [];
  for (const session of sessions) {
    if (!session || !LIVE_STATES.has(session.state)) continue;
    const stopped = await nomac(env, "DELETE", `/api/v1/simulator/sessions/${encodeURIComponent(session.id)}`);
    if (stopped.status >= 400 && stopped.status !== 404) throw new Error(`phone_stop_${errorOf(stopped).code}`);
  }
  // The label goes whether or not a phone is listed: its saved states, replays and workspace outlive the phones.
  const answer = await nomac(env, "DELETE", `/api/v1/simulator/labels/${encodeURIComponent(label)}`);
  if (answer.status === 404) return "not_found";
  if (answer.status >= 400) throw new Error(`phone_label_delete_${errorOf(answer).code}`);
  return "deleted";
}

export async function forgetNomacLabel(env: Pick<CloudEnv, "NOMAC_API_KEY">, label: string): Promise<void> {
  await forgetNomacLabelDetailed(env, label);
}
