import { BRAND } from "../../../desktop/src/shared/brand";
import { BOT_NAME_MAX_CHARS, isBotId } from "../../../desktop/src/shared/types/bots";
import { BOT_SETTING_SCOPE, BOT_TEXTING_SETTING_KEY } from "../../../desktop/src/shared/botRegistry";
import { readBoundedBody, readBoundedJson } from "../sinkUtils";
import { verifyWebhookSignature } from "../webhookSignature";
import { callerRelayFetch, type RelayEnv } from "./accountVault";
import { captureScoutTexts, type CloudWaitUntil } from "./analytics";
import {
  CLOUD_EDGE_PATHS,
  CLOUD_SCOUT_TEXT_FILE_MAX_BYTES,
  CLOUD_SCOUT_TEXT_MAX_CHARS,
  CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES,
  CLOUD_SCOUT_TEXTS_PER_DAY,
  CLOUD_SCOUT_TEXTS_QUIET_DAYS,
  type CloudScoutTextEvent,
  type CloudScoutTextSent,
  type CloudScoutTexts,
  type CloudScoutTextsConnected,
  type CloudScoutTextsProblem,
} from "./contract";
import { sendCloudEmail } from "./email";
import { fail, json } from "./http";
import {
  assignPhone,
  downloadFile,
  PhotonError,
  photonEventOf,
  photonReady,
  releaseAssignment,
  sendPhoton,
  uploadFile,
  type PhotonContent,
  type PhotonLine,
  type PhotonMessage,
} from "./photon";
import { keyedHash, openJson, sealJson, toBase64, userKeys } from "./seal";
import { claimEvery, logCloud, reportCloudFailure, takeRequest, type CloudEnv } from "./store";

/**
 * Texting a scout from the phone's Messages app (docs/features/bots, "Texting
 * a scout"). Each person texts one scout, on a shared iMessage number from
 * Photon (`photon.ts`), on any plan, with a fixed number of seats. Once they
 * are taken nobody new sees it, and Sentry and PostHog say so.
 *
 * - The person picks a scout and gives their phone. The phone is assigned a
 *   number, and the app opens Messages with a first text typed, which holds a
 *   code: only the phone's owner can send it, so nobody can hook up someone
 *   else's number. The scout answers with its contact card.
 * - A text arrives here signed by Photon and goes to the scout's home computer
 *   through the webhook relay (a hook of the person's account), which keeps it
 *   until that computer takes it and wakes a resting DAEX Cloud one.
 * - The home answers through `POST /cloud/scout-texts/send`. Photon's key and
 *   the person's number never leave this Worker.
 * - Only iMessage is taken: a plain text message's sender can be faked, and a
 *   scout can act on the person's computers.
 *
 * Nothing a person or a scout writes is stored or logged here.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const DEFAULT_SEATS = 25;
/** Sentry hears at this share of the seats, and again when none is left. */
const SEATS_LOW = 0.8;
/** How long the first text's code works; the seat is freed after it, so a setup nobody finishes hides texting from others only briefly. */
const CODE_TTL_MS = 20 * MINUTE_MS;
const WEBHOOK_MAX_BYTES = 256_000;
/**
 * How long a delivery that failed is worth another try. Photon delivers in
 * order: one it keeps trying holds up everyone's texts, and 20 failures turn
 * the destination off.
 */
const RETRY_FOR_MS = 5 * MINUTE_MS;
const SEND_MAX_BYTES = Math.ceil(CLOUD_SCOUT_TEXT_FILE_MAX_BYTES * 4 / 3) + 64_000;
const SETUP_MAX_BYTES = Math.ceil(CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES * 4 / 3) + 8_000;
/** A text the scout's home has not taken for this long: its computer is off. */
const OFFLINE_AFTER_MS = 3 * MINUTE_MS;
/** The person hears "your computer is off" at most this often. */
const OFFLINE_REPEAT_MS = 6 * 60 * MINUTE_MS;
const CARD_MAX_TRIES = 4;
const MARK_KEEP_MS = 7 * DAY_MS;
const ROWS_PER_TICK = 20;
/** Matches the hook ids the relay and the apps make (`wh-` and 18 hex digits). */
const HOOK_PREFIX = "wh-";
/** How the webhook relay reads an account token (`apps/webhook-relay/src/auth.ts`). */
const ACCOUNT_RELAY_TOKEN_HEADER = "x-ade-account-token";
const FILE_ID = /^pho_att_[a-z0-9]{8,40}$/;

type Row = {
  user_id: string;
  state: "pending" | "on" | "off";
  bot_id: string | null;
  sealed: string | null;
  phone_hash: string | null;
  phone_last4: string | null;
  photo: string | null;
  assignment_id: string | null;
  number: string | null;
  space_id: string | null;
  sender_id: string | null;
  person_id: string | null;
  code: string | null;
  code_expires_at: number | null;
  hook_id: string | null;
  sealed_hook: string | null;
  card_due: number;
  card_tries: number;
  turned_on_at: number | null;
  last_text_at: number | null;
  taken_at: number | null;
  told_offline_at: number | null;
  warned_first_at: number | null;
  warned_last_at: number | null;
  problem: CloudScoutTextsProblem["kind"] | null;
  problem_at: number | null;
  created_at: number;
  updated_at: number;
};
type Person = { phone: string; name: string };
type OffReason = "person" | "stop_text" | "quiet" | "unverified";

const personAad = (userId: string): string => `ade.cloud.scout-texts.person.v1\0${userId}`;
const hookAad = (userId: string): string => `ade.cloud.scout-texts.hook.v1\0${userId}`;

export const isScoutTextsWebhookRequest = (path: string, method: string): boolean => path === CLOUD_EDGE_PATHS.scoutTextsWebhook && method === "POST";
export const isScoutTextsRequest = (path: string): boolean => path === CLOUD_EDGE_PATHS.scoutTexts || path.startsWith(`${CLOUD_EDGE_PATHS.scoutTexts}/`);

/* ---- Reading ---- */

const seatsOf = (env: CloudEnv): number => {
  const seats = Number(env.SCOUT_TEXTS_SEATS?.trim() || DEFAULT_SEATS);
  return Number.isInteger(seats) && seats >= 0 ? seats : DEFAULT_SEATS;
};

/** Texting is switched on for this account and everything it needs is set up. */
function offeredTo(env: CloudEnv, userId: string): boolean {
  if (!photonReady(env) || !env.PHOTON_WEBHOOK_SECRET?.trim() || !env.WEBHOOK_RELAY || !env.CLOUD_CHAT_MASTER_KEY?.trim()) return false;
  const who = env.SCOUT_TEXTS?.trim() || "off";
  return who === "all" || (who !== "off" && who.split(",").some((id) => id.trim() === userId));
}

const readRow = (env: CloudEnv, userId: string): Promise<Row | null> =>
  env.DB.prepare("select * from scout_texts where user_id = ?").bind(userId).first<Row>();

async function personOf(env: CloudEnv, row: Row, now: number): Promise<Person | null> {
  const keys = row.sealed ? await userKeys(env, row.user_id, now) : null;
  const opened = keys ? await openJson(keys, personAad(row.user_id), row.sealed) as Partial<Person> | undefined : undefined;
  return typeof opened?.phone === "string" && typeof opened.name === "string" ? { phone: opened.phone, name: opened.name } : null;
}

async function seatsTaken(env: CloudEnv): Promise<number> {
  const row = await env.DB.prepare("select count(*) as taken from scout_texts where state <> 'off'").first<{ taken: number }>();
  return Number(row?.taken ?? 0);
}

/**
 * Holds a seat for this account before anything else is asked for. The count
 * and the claim are one statement, so the last seat goes to one person however
 * many ask at once. A setup that dies here is freed by the cron, like an unused code.
 */
async function takeSeat(env: CloudEnv, userId: string, now: number): Promise<boolean> {
  const taken = await env.DB.prepare(`
    insert into scout_texts (user_id, state, code_expires_at, created_at, updated_at)
    select ?1, 'pending', ?2, ?3, ?3
    where (select count(*) from scout_texts where state <> 'off' and user_id <> ?1) < ?4
    on conflict (user_id) do update set state = 'pending', code = null, code_expires_at = excluded.code_expires_at, updated_at = excluded.updated_at
  `).bind(userId, now + CODE_TTL_MS, now, seatsOf(env)).run();
  return Boolean(taken.meta?.changes);
}

/** Gives back a seat `takeSeat` held for a setup that got no code. */
const returnSeat = (env: CloudEnv, userId: string, now: number): Promise<unknown> =>
  env.DB.prepare("update scout_texts set state = 'off', code_expires_at = null where user_id = ? and state = 'pending' and code is null and updated_at = ?").bind(userId, now).run();

const lineOf = (row: Row): PhotonLine | null => (row.space_id && row.sender_id ? { spaceId: row.space_id, senderId: row.sender_id } : null);
/** `sms:` with a body, the way Messages on iPhone and Mac reads it. */
const messagesLink = (number: string, body?: string): string => `sms:${number}${body ? `&body=${encodeURIComponent(body)}` : ""}`;
const firstTextOf = (code: string): string => `Hey, it's me. My code is ${code}.`;

const noteProblem = (env: CloudEnv, userId: string, kind: CloudScoutTextsProblem["kind"], now: number): Promise<unknown> =>
  env.DB.prepare("update scout_texts set problem = ?, problem_at = ? where user_id = ?").bind(kind, now, userId).run();

/** Tells DAEX's owner, in Sentry and PostHog, that seats run low or out. Once a week each; more seats (`SCOUT_TEXTS_SEATS`) start over. */
async function noteSeats(env: CloudEnv, userId: string, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const seats = seatsOf(env);
  const taken = await seatsTaken(env);
  const level = taken >= seats ? "full" : taken >= Math.ceil(seats * SEATS_LOW) ? "low" : null;
  if (!level || !await claimEvery(env, `scout_texts_seats_${level}_${seats}`, 7 * DAY_MS, now)) return;
  reportCloudFailure(`scout_texts.seats_${level}`, {}, "scout-texts", { taken, seats });
  captureScoutTexts(env, waitUntil, userId, { step: "seats", reason: level }, String(seats), now);
}

async function stateOf(env: CloudEnv, userId: string, now: number, row: Row | null, waitUntil?: CloudWaitUntil): Promise<CloudScoutTexts> {
  if (!offeredTo(env, userId)) return { state: "hidden" };
  const problem = row?.problem ? { problem: { kind: row.problem, at: row.problem_at ?? row.updated_at } } : {};
  if (row && row.bot_id && row.number && row.phone_last4) {
    if (row.state === "on") {
      return { state: "on", botId: row.bot_id, number: row.number, phoneLast4: row.phone_last4, link: messagesLink(row.number), since: row.turned_on_at ?? row.updated_at, lastTextAt: row.last_text_at, ...problem };
    }
    if (row.state === "pending" && row.code && (row.code_expires_at ?? 0) > now) {
      const firstText = firstTextOf(row.code);
      return { state: "pending", botId: row.bot_id, number: row.number, phoneLast4: row.phone_last4, firstText, link: messagesLink(row.number, firstText), expiresAt: row.code_expires_at!, ...problem };
    }
  }
  if (await seatsTaken(env) >= seatsOf(env)) {
    // Who would have seen it, had there been a seat: how many more to buy. Once a day each, however often their app asks.
    const today = String(Math.floor(now / DAY_MS));
    if (await mark(env, `missed:${userId}:${today}`, userId, "limit", now)) captureScoutTexts(env, waitUntil, userId, { step: "missed" }, today, now);
    return { state: "hidden" };
  }
  return { state: "off", ...(problem.problem && now - problem.problem.at < DAY_MS ? problem : {}) };
}

/* ---- Setting up ---- */

/** A mobile number as E.164, or null. Ten digits read as a US or Canadian number. */
export function phoneOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 40 || /[^\d+().\-\s]/.test(trimmed)) return null;
  const digits = trimmed.replace(/\D/g, "");
  const full = trimmed.startsWith("+") ? digits : trimmed.startsWith("00") ? digits.slice(2) : digits.length === 10 ? `1${digits}` : digits;
  return /^[1-9]\d{7,14}$/.test(full) ? `+${full}` : null;
}

/** A base64 JPEG small enough for a contact card, or null. */
function photoOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const base64 = raw.replace(/^data:image\/jpeg;base64,/, "");
  return base64.startsWith("/9j/") && base64.length <= Math.ceil(CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES * 4 / 3) + 4 && /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? base64 : null;
}

const oneLine = (value: string, max: number): string => value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const randomHex = (bytes: number): string => [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const randomCode = (): string => String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");

/** Registers the account's hook at the webhook relay with the caller's own token. The same hook each time. */
async function registerHook(env: CloudEnv, authorization: string, row: Row | null, userId: string, now: number): Promise<{ hookId: string; sealedHook: string } | null> {
  const relay = env.WEBHOOK_RELAY;
  const keys = await userKeys(env, userId, now);
  if (!relay || !keys) return null;
  const kept = row?.hook_id && row.sealed_hook ? await openJson(keys, hookAad(userId), row.sealed_hook) : undefined;
  const hookId = typeof kept === "string" ? row!.hook_id! : `${HOOK_PREFIX}${randomHex(9)}`;
  const token = typeof kept === "string" ? kept : randomHex(32);
  const response = await relay.fetch("https://webhook-relay.internal/hooks/register", {
    method: "POST",
    headers: { "content-type": "application/json", [ACCOUNT_RELAY_TOKEN_HEADER]: authorization.replace(/^Bearer\s+/i, "") },
    body: JSON.stringify({ hookId, token, label: `Texts to your ${BRAND.BOT_NOUN}` }),
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel().catch(() => {});
  if (!response.ok) {
    reportCloudFailure("scout_texts.hook_refused", { status: response.status });
    return null;
  }
  return { hookId, sealedHook: typeof kept === "string" ? row!.sealed_hook! : await sealJson(keys, hookAad(userId), token) };
}

/**
 * Names the texted scout on the account (`bots.texting`), so its home computer
 * starts taking texts. Written with the caller's own token, like any setting.
 */
async function writeSetting(env: RelayEnv, authorization: string, botId: string | null, now: number): Promise<boolean> {
  const relay = callerRelayFetch(env, authorization);
  if (!relay) return false;
  try {
    const response = await relay("/attention/account/settings", {
      method: "PUT",
      body: JSON.stringify({ settings: [{ scope: BOT_SETTING_SCOPE, key: BOT_TEXTING_SETTING_KEY, value: { v: 1, botId, at: new Date(now).toISOString() } }] }),
    });
    if (!response.ok) logCloud("scout_texts.setting_refused", { status: response.status });
    return response.ok;
  } catch (error) {
    logCloud("scout_texts.setting_failed", { error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/**
 * Frees the seat and forgets the phone. The relay hook stays for next time.
 * `asRead` (the cron's) only acts on the row as it was read, so a setup made
 * meanwhile wins. A seat Photon didn't free is tried again by the cron.
 */
async function turnOff(env: CloudEnv, row: Row, reason: OffReason, now: number, waitUntil?: CloudWaitUntil, asRead = false): Promise<void> {
  const claimed = await env.DB.prepare(`
    update scout_texts set state = 'off', bot_id = null, sealed = null, photo = null, space_id = null, sender_id = null, person_id = null,
      code = null, code_expires_at = null, card_due = 0, card_tries = 0, turned_on_at = null, last_text_at = null, taken_at = null,
      told_offline_at = null, warned_first_at = null, warned_last_at = null, updated_at = ?1,
      problem = case when ?4 then coalesce(problem, 'expired') end, problem_at = case when ?4 then coalesce(problem_at, ?1) end
    where user_id = ?2 ${asRead ? "and updated_at = ?3" : "and ?3 is not null"}
  `).bind(now, row.user_id, row.updated_at, reason === "unverified" ? 1 : 0).run();
  if (!claimed.meta?.changes) return;
  await env.DB.prepare("delete from scout_text_marks where user_id = ? and kind in ('poll', 'file')").bind(row.user_id).run();
  if (row.state !== "off") {
    logCloud("scout_texts.off", { reason });
    captureScoutTexts(env, waitUntil, row.user_id, { step: "off", reason }, String(row.turned_on_at ?? row.updated_at), now);
  }
  await freeSeat(env, row);
}

async function freeSeat(env: CloudEnv, row: Row): Promise<void> {
  if (row.assignment_id) await releaseAssignment(env, row.assignment_id);
  await env.DB.prepare("update scout_texts set phone_hash = null, phone_last4 = null, assignment_id = null, number = null where user_id = ? and state = 'off' and assignment_id is ?")
    .bind(row.user_id, row.assignment_id).run();
}

const setupFailed = () => fail("unavailable", "Texting couldn't be set up right now. Try again soon.", 503);

async function setUp(request: Request, env: RelayEnv, userId: string, authorization: string, now: number, waitUntil: CloudWaitUntil): Promise<Response> {
  const body = await readBoundedJson(request, SETUP_MAX_BYTES) as Record<string, unknown> | null;
  const botId = body?.botId;
  const name = typeof body?.name === "string" ? oneLine(body.name, BOT_NAME_MAX_CHARS) : "";
  if (!isBotId(botId) || !name) return fail("bad_request", `Pick a ${BRAND.BOT_NOUN} to text.`, 400);
  if (!offeredTo(env, userId)) return fail("not_found", "Texting isn't available right now.", 404);
  const row = await readRow(env, userId);
  const known = row ? await personOf(env, row, now) : null;
  const typed = typeof body?.phone === "string" && body.phone.trim() ? phoneOf(body.phone) : null;
  if (body?.phone && !typed) return fail("bad_request", "Enter your mobile number with its country code, like +1 415 555 1234.", 400);
  const phone = typed ?? known?.phone ?? null;
  if (!phone) return fail("bad_request", "Enter your mobile number.", 400);
  const keys = await userKeys(env, userId, now);
  const phoneHash = await keyedHash(env, "scout-texts.phone", phone);
  if (!keys || !phoneHash) return setupFailed();
  const sealed = await sealJson(keys, personAad(userId), { phone, name } satisfies Person);
  const photo = photoOf(body?.photo);

  // The same phone, already texting: the number stays, and the new scout sends its own contact card.
  if (row?.state === "on" && row.phone_hash === phoneHash) {
    if (row.bot_id !== botId && !await writeSetting(env, authorization, botId, now)) return setupFailed();
    await env.DB.prepare("update scout_texts set bot_id = ?, sealed = ?, photo = ?, card_due = 1, card_tries = 0, updated_at = ? where user_id = ? and state = 'on'")
      .bind(botId, sealed, photo ?? (row.bot_id === botId ? row.photo : null), now, userId).run();
    const next = await readRow(env, userId);
    if (next) hold(waitUntil, sendCard(env, next, now));
    return json(await stateOf(env, userId, now, next));
  }

  if (!await takeRequest(env, userId, "scout_texts_setup", now)) return fail("rate_limited", "That's a lot of tries. Wait an hour, then try again.", 429);
  const other = await env.DB.prepare("select user_id from scout_texts where phone_hash = ? and user_id <> ?").bind(phoneHash, userId).first<{ user_id: string }>();
  if (other) return fail("phone_taken", `That number already texts a ${BRAND.BOT_NOUN} on another account.`, 409);
  const holding = row?.state === "pending" || row?.state === "on";
  if (!holding && !await takeSeat(env, userId, now)) return fail("not_found", "Texting isn't available right now.", 404);
  try {
    return await giveNumber(env, { userId, authorization, now, waitUntil, row, botId, sealed, photo, phone, phoneHash });
  } finally {
    if (!holding) await returnSeat(env, userId, now).catch(() => reportCloudFailure("scout_texts.seat_not_freed", { status: 0 }));
  }
}

/** The rest of a setup that holds a seat: the relay hook, the number, and the code. */
async function giveNumber(env: RelayEnv, setup: {
  userId: string; authorization: string; now: number; waitUntil: CloudWaitUntil; row: Row | null;
  botId: string; sealed: string; photo: string | null; phone: string; phoneHash: string;
}): Promise<Response> {
  const { userId, authorization, now, waitUntil, row, botId, sealed, photo, phone, phoneHash } = setup;
  const hook = await registerHook(env, authorization, row, userId, now);
  if (!hook) return setupFailed();
  // A different phone gives its seat back first, so one person never holds two.
  if (row?.assignment_id && row.phone_hash !== phoneHash) {
    try {
      await releaseAssignment(env, row.assignment_id);
    } catch (error) {
      reportCloudFailure("scout_texts.seat_not_freed", { status: error instanceof PhotonError ? error.status : 0 });
      return setupFailed();
    }
  }
  let assignment;
  try {
    assignment = await assignPhone(env, phone);
  } catch (error) {
    const refusal = error instanceof PhotonError ? { status: error.status, code: error.code } : { status: 0, code: "unreachable" };
    logCloud("scout_texts.assign_failed", refusal);
    if (refusal.status === 400 || refusal.status === 422) return fail("bad_request", "That number can't get texts here. Check it, then try again.", 400);
    reportCloudFailure("scout_texts.assign_failed", refusal);
    return setupFailed();
  }
  const code = randomCode();
  try {
    await env.DB.prepare(`
      insert into scout_texts (user_id, state, bot_id, sealed, phone_hash, phone_last4, photo, assignment_id, number, code, code_expires_at, hook_id, sealed_hook, created_at, updated_at)
      values (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (user_id) do update set state = 'pending', bot_id = excluded.bot_id, sealed = excluded.sealed, phone_hash = excluded.phone_hash,
        phone_last4 = excluded.phone_last4, photo = excluded.photo, assignment_id = excluded.assignment_id, number = excluded.number, code = excluded.code,
        code_expires_at = excluded.code_expires_at, hook_id = excluded.hook_id, sealed_hook = excluded.sealed_hook, space_id = null, sender_id = null,
        person_id = null, card_due = 0, card_tries = 0, turned_on_at = null, last_text_at = null, taken_at = null, told_offline_at = null,
        warned_first_at = null, warned_last_at = null, problem = null, problem_at = null, updated_at = excluded.updated_at
    `).bind(userId, botId, sealed, phoneHash, phone.slice(-4), photo, assignment.id, assignment.assignedPhoneNumber, code, now + CODE_TTL_MS, hook.hookId, hook.sealedHook, now, now).run();
  } catch (error) {
    // Two accounts gave the same phone at once: the seat is the other one's.
    const winner = await env.DB.prepare("select user_id from scout_texts where phone_hash = ? and user_id <> ?").bind(phoneHash, userId).first<{ user_id: string }>();
    if (winner) return fail("phone_taken", `That number already texts a ${BRAND.BOT_NOUN} on another account.`, 409);
    throw error;
  }
  if (!await writeSetting(env, authorization, botId, now)) return setupFailed();
  logCloud("scout_texts.set_up", { photo: photo != null });
  captureScoutTexts(env, waitUntil, userId, { step: "set_up" }, String(now), now);
  hold(waitUntil, noteSeats(env, userId, now, waitUntil));
  return json(await stateOf(env, userId, now, await readRow(env, userId)));
}

/* ---- What the scout's number says by itself ---- */

function hold(waitUntil: CloudWaitUntil, work: Promise<unknown>): void {
  const settled = work.catch((error: unknown) => reportCloudFailure("scout_texts.background_failed", { message: error instanceof Error ? error.message : "unknown" }));
  waitUntil?.(settled);
}

const say = (env: CloudEnv, line: PhotonLine, text: string, key: string): Promise<string | null> => sendPhoton(env, line, { type: "text", format: "plain", text }, key);

/** vCard 3.0, with the photo folded at 75 characters: what Contacts on iPhone and Mac read. */
export function contactCard(name: string, number: string, photo: string | null): string {
  const escaped = name.replace(/\\/g, "\\\\").replace(/([,;])/g, "\\$1");
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${escaped}`,
    `N:;${escaped};;;`,
    `ORG:${BRAND.NAME}`,
    `TEL;TYPE=CELL:${number}`,
    ...(photo ? [`PHOTO;ENCODING=b;TYPE=JPEG:${photo}`.match(/.{1,74}/g)!.join("\r\n ")] : []),
    "END:VCARD",
    "",
  ].join("\r\n");
}

/** The hello and the contact card, when texting starts and when it moves to another scout. The minute cron tries a failed one again. */
async function sendCard(env: CloudEnv, row: Row, now: number): Promise<void> {
  const line = lineOf(row);
  const person = await personOf(env, row, now);
  if (!line || !person || !row.number) return;
  // One try at a time: the claim moves the count, and the minute cron waits a minute before it takes a try.
  const claimed = await env.DB.prepare("update scout_texts set card_tries = card_tries + 1, updated_at = ? where user_id = ? and card_due = 1 and card_tries = ? and updated_at = ?")
    .bind(Math.max(now, row.updated_at + 1), row.user_id, row.card_tries, row.updated_at).run();
  if (!claimed.meta?.changes) return;
  // The same key on every try: a step that already landed is not sent twice.
  const key = await keyedHash(env, "scout-texts.card", `${row.assignment_id}:${row.bot_id}:${row.turned_on_at}:${person.name}:${row.photo?.length ?? 0}`) ?? crypto.randomUUID();
  await say(env, line, `Hey, it's ${person.name}, your ${BRAND.NAME} ${BRAND.BOT_NOUN}. I'm an AI agent. Text me anything, any time.`, `${key}:hello`);
  const attachmentId = await uploadFile(env, {
    bytes: new TextEncoder().encode(contactCard(person.name, row.number, row.photo)),
    contentType: "text/vcard",
    name: `${person.name.replace(/[^\p{L}\p{N} ._-]/gu, "").trim() || BRAND.BOT_NOUN}.vcf`,
  }, `${key}:upload`);
  await sendPhoton(env, line, { type: "attachment", attachmentId }, `${key}:card`);
  await say(env, line, "Save my contact card to see my name and face here. Text STOP in capitals to turn this off.", `${key}:save`);
  await env.DB.prepare("update scout_texts set card_due = 0 where user_id = ? and bot_id is ?").bind(row.user_id, row.bot_id).run();
  logCloud("scout_texts.card_sent", { tries: row.card_tries + 1 });
}

/* ---- Photon's events ---- */

/** Keeps `id` once. False when it was already handled. */
async function mark(env: CloudEnv, id: string, userId: string, kind: "text" | "vote" | "poll" | "file" | "limit", now: number): Promise<boolean> {
  const result = await env.DB.prepare("insert or ignore into scout_text_marks (id, user_id, kind, at) values (?, ?, ?, ?)").bind(id, userId, kind, now).run();
  return (result.meta?.changes ?? 0) > 0;
}
const unmark = (env: CloudEnv, id: string): Promise<unknown> => env.DB.prepare("delete from scout_text_marks where id = ?").bind(id).run();

/** A failure of one account's own line: another try fails the same way. */
class LineRefused extends Error {}

const retryHelps = (error: unknown, eventAt: string, now: number): boolean =>
  !(error instanceof LineRefused)
  && !(error instanceof PhotonError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429)
  && now - Date.parse(eventAt) < RETRY_FOR_MS;

/** Hands one event to the scout's home through the relay hook. Throws when the relay did not keep it. */
async function deliver(env: CloudEnv, row: Row, event: CloudScoutTextEvent, now: number): Promise<void> {
  const keys = await userKeys(env, row.user_id, now);
  const token = keys && row.sealed_hook ? await openJson(keys, hookAad(row.user_id), row.sealed_hook) : undefined;
  if (!env.WEBHOOK_RELAY || !row.hook_id || typeof token !== "string") throw new LineRefused("no relay hook");
  const response = await env.WEBHOOK_RELAY.fetch(`https://webhook-relay.internal/hooks/${row.hook_id}/${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel().catch(() => {});
  if (response.ok) return;
  const refused = response.status >= 400 && response.status < 500 && response.status !== 429;
  throw new (refused ? LineRefused : Error)(`relay answered ${response.status}`);
}

/** The person's first text: with the code it turns texting on. */
async function verify(env: CloudEnv, row: Row, message: PhotonMessage, text: string, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const line: PhotonLine | null = message.lineId ? { spaceId: message.spaceId, senderId: message.lineId } : null;
  if (!line) return;
  const codes: string[] = text.match(/\d{6}/g) ?? [];
  if (!row.code || !codes.includes(row.code) || (row.code_expires_at ?? 0) <= now) {
    await noteProblem(env, row.user_id, "wrong_code", now);
    // Said once per setup.
    if (await mark(env, `code:${row.user_id}:${row.updated_at}`, row.user_id, "limit", now)) {
      await say(env, line, `I need the code first. Open ${BRAND.NAME}, tap the text button again and send that message as it is.`, `code:${row.assignment_id}:${row.updated_at}`);
    }
    return;
  }
  const turnedOn = await env.DB.prepare(`
    update scout_texts set state = 'on', space_id = ?, sender_id = ?, person_id = ?, code = null, code_expires_at = null, card_due = 1, card_tries = 0,
      turned_on_at = ?, last_text_at = ?, taken_at = ?, problem = null, problem_at = null, updated_at = ?
    where user_id = ? and state = 'pending' and code = ?
  `).bind(line.spaceId, line.senderId, message.from.id, now, now, now, now, row.user_id, row.code).run();
  if (!turnedOn.meta?.changes) return;
  logCloud("scout_texts.on", { minutesToText: Math.round((now - row.updated_at) / MINUTE_MS) });
  captureScoutTexts(env, waitUntil, row.user_id, { step: "on" }, String(now), now);
  const next = await readRow(env, row.user_id);
  if (next) hold(waitUntil, sendCard(env, next, now));
}

async function onText(env: CloudEnv, row: Row, message: PhotonMessage, content: Extract<PhotonMessage["content"], { type: "said" }>, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  const text = content.text.trim();
  if (row.state === "pending") return await verify(env, row, message, text, now, waitUntil);
  const line: PhotonLine = { spaceId: message.spaceId, senderId: message.lineId ?? row.sender_id! };
  // Capitals only: "stop" to a scout means "stop what you're doing".
  if (text === "STOP" || /^unsubscribe$/i.test(text)) {
    await say(env, line, `Done, texting is off. You can turn it on again in ${BRAND.NAME}.`, `stop:${message.id}`);
    await turnOff(env, row, "stop_text", now, waitUntil);
    return;
  }
  if (!await takeRequest(env, row.user_id, "scout_texts_in", now)) return await sayLimit(env, row, line, now);
  // A conversation can move to a new thread (another device, a new contact): answers follow the newest one.
  await env.DB.prepare(`
    update scout_texts set space_id = ?, sender_id = ?, last_text_at = ?, warned_first_at = null, warned_last_at = null, problem = null, problem_at = null
      where user_id = ? and state = 'on'
  `).bind(line.spaceId, line.senderId, now, row.user_id).run();
  for (const file of content.files) await mark(env, file, row.user_id, "file", now);
  await deliver(env, row, { v: 1, type: "text", id: message.id, botId: row.bot_id!, text, files: content.files.map((id) => ({ id })), at: message.at }, now);
  hold(waitUntil, sendPhoton(env, line, { type: "typing", active: true }));
  captureScoutTexts(env, waitUntil, row.user_id, { step: "active_day" }, String(Math.floor(now / DAY_MS)), now);
}

/** Said once a day, when a day's texts are used up. */
async function sayLimit(env: CloudEnv, row: Row, line: PhotonLine, now: number): Promise<void> {
  if (!await mark(env, `limit:${row.user_id}:${Math.floor(now / DAY_MS)}`, row.user_id, "limit", now)) return;
  await noteProblem(env, row.user_id, "limit", now);
  await say(env, line, `That's ${CLOUD_SCOUT_TEXTS_PER_DAY} texts today, the most there are. I'm still here in ${BRAND.NAME}.`, `limit:${row.user_id}:${Math.floor(now / DAY_MS)}`);
}

/** A tap on a question's choices. The newest choice counts; one the person typed in themselves comes along as its words. */
async function onVote(env: CloudEnv, message: PhotonMessage, content: Extract<PhotonMessage["content"], { type: "poll" }>, now: number): Promise<void> {
  const asked = await env.DB.prepare("select user_id from scout_text_marks where id = ? and kind = 'poll'").bind(message.id).first<{ user_id: string }>();
  const row = asked ? await readRow(env, asked.user_id) : null;
  if (!row || row.state !== "on" || !row.bot_id) return;
  // Only the person's own tap: their id, in the thread this account texts in.
  const choice = content.votes.find((vote) => vote.userId === row.person_id)?.choices.at(-1);
  if (!choice || message.spaceId !== row.space_id) return;
  const id = `vote:${message.id}`;
  if (!await mark(env, id, row.user_id, "vote", now)) return;
  try {
    await deliver(env, row, { v: 1, type: "choice", id, botId: row.bot_id, messageId: message.id, choice: choice.slice(0, 400), at: new Date(now).toISOString() }, now);
  } catch (error) {
    await unmark(env, id);
    throw error;
  }
  await env.DB.prepare("update scout_texts set last_text_at = ?, warned_first_at = null, warned_last_at = null where user_id = ? and state = 'on'").bind(now, row.user_id).run();
}

/** `POST /cloud/scout-texts/webhook`: Photon's signature is the proof. A 503 makes Photon send it again (`RETRY_FOR_MS`). */
export async function handleScoutTextsWebhook(request: Request, env: CloudEnv, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const secret = env.PHOTON_WEBHOOK_SECRET?.trim();
  if (!secret || !photonReady(env)) return fail("unavailable", "Texting isn't set up.", 503);
  const read = await readBoundedBody(request, WEBHOOK_MAX_BYTES);
  if (!read.ok) return fail("bad_request", "That delivery is too large.", 413);
  const check = await verifyWebhookSignature({
    secret,
    id: request.headers.get("webhook-id") ?? "",
    timestamp: request.headers.get("webhook-timestamp") ?? "",
    body: read.text,
    signatureHeader: request.headers.get("webhook-signature") ?? "",
    nowSeconds: now / 1000,
  });
  if (check !== "valid") {
    if (check === "secret_unreadable") reportCloudFailure("scout_texts.webhook_refused", { reason: "secret_unreadable" });
    return fail("unauthorized", "That signature isn't valid.", 401);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return fail("bad_request", "That delivery could not be read.", 400);
  }
  const event = photonEventOf(raw);
  if (!event || event.projectId !== env.PHOTON_PROJECT_ID?.trim()) return json({ ok: true, ignored: true });
  const { message } = event;
  let marked: string | null = null;
  try {
    if (event.type === "message.updated" && message.content.type === "poll") {
      await onVote(env, message, message.content, now);
      return json({ ok: true });
    }
    if (event.type !== "message.received" || message.from.kind !== "human") return json({ ok: true, ignored: true });
    // The person's typing dots come as messages too.
    if (message.content.type === "other" && message.content.name === "typing") return json({ ok: true, ignored: true });
    const phoneHash = await keyedHash(env, "scout-texts.phone", message.from.handle);
    const row = phoneHash ? await env.DB.prepare("select * from scout_texts where phone_hash = ? and state <> 'off'").bind(phoneHash).first<Row>() : null;
    if (!row) {
      logCloud("scout_texts.unknown_sender");
      // A setup's own code from somewhere else: the iPhone sent it from its email address, say.
      const code = message.content.type === "said" ? /\b\d{6}\b/.exec(message.content.text)?.[0] : null;
      if (code) {
        await env.DB.prepare("update scout_texts set problem = 'wrong_sender', problem_at = ?1 where state = 'pending' and code = ?2 and code_expires_at > ?1").bind(now, code).run();
      }
      return json({ ok: true, ignored: true });
    }
    if (!await mark(env, message.id, row.user_id, "text", now)) return json({ ok: true, repeated: true });
    marked = message.id;
    if (message.transport !== "imessage") {
      logCloud("scout_texts.not_imessage", { transport: message.transport?.slice(0, 20) ?? "none" });
      await noteProblem(env, row.user_id, "not_imessage", now);
      if (message.lineId && await mark(env, `green:${row.user_id}:${Math.floor(now / DAY_MS)}`, row.user_id, "limit", now)) {
        await say(env, { spaceId: message.spaceId, senderId: message.lineId }, "I can only take iMessages, the blue ones. Turn on iMessage in Settings, then text me again.", `green:${message.id}`);
      }
      return json({ ok: true });
    }
    if (message.content.type === "said") await onText(env, row, message, message.content, now, waitUntil);
    else logCloud("scout_texts.content_skipped", { type: message.content.type === "other" ? message.content.name : message.content.type });
    return json({ ok: true });
  } catch (error) {
    const again = retryHelps(error, event.at, now);
    reportCloudFailure("scout_texts.webhook_failed", { message: error instanceof Error ? error.message : "unknown", again });
    if (!again) {
      if (marked && message.lineId) {
        hold(waitUntil, say(env, { spaceId: message.spaceId, senderId: message.lineId }, "I missed your last text. Can you send it again?", `missed:${message.id}`));
      }
      return json({ ok: true, dropped: true });
    }
    if (marked) await unmark(env, marked).catch(() => {});
    return fail("unavailable", "That delivery could not be handled. Send it again.", 503);
  }
}

/* ---- The scout's home computer ---- */

const notTexting = () => fail("not_texting", `This ${BRAND.BOT_NOUN} isn't being texted.`, 409);
const keyOf = (value: unknown): string | null => (typeof value === "string" && /^[\x21-\x7e]{8,200}$/.test(value) ? value : null);

async function send(request: Request, env: CloudEnv, userId: string, now: number, waitUntil: CloudWaitUntil): Promise<Response> {
  const body = await readBoundedJson(request, SEND_MAX_BYTES) as Record<string, unknown> | null;
  const row = await readRow(env, userId);
  const line = row ? lineOf(row) : null;
  if (!body || !row || !line || row.state !== "on" || row.bot_id !== body.botId) return notTexting();
  const sent = (messageId: string | null) => json({ ok: true, messageId } satisfies CloudScoutTextSent);
  if (body.kind === "typing") {
    // The home's first sign that it took the newest text.
    await env.DB.prepare("update scout_texts set taken_at = ? where user_id = ?").bind(now, userId).run();
    hold(waitUntil, sendPhoton(env, line, { type: "typing", active: body.active === true }));
    return sent(null);
  }
  const key = keyOf(body.key);
  if (!key) return fail("bad_request", "That text has no key.", 400);
  const photonKey = await keyedHash(env, "scout-texts.send", `${userId}:${key}`) ?? key;
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const contents: PhotonContent[] = [];
  let bytes: Uint8Array | null = null;
  if (body.kind === "text" || body.kind === "choices") {
    if (!text || text.length > CLOUD_SCOUT_TEXT_MAX_CHARS) return fail("bad_request", "That text is empty or too long.", 400);
    contents.push({ type: "text", format: "plain", text });
    if (body.kind === "choices") {
      const options = (Array.isArray(body.options) ? body.options : []).flatMap((option) => (typeof option === "string" && oneLine(option, 100) ? [{ text: oneLine(option, 100) }] : []));
      if (options.length < 2 || options.length > 12 || new Set(options.map((option) => option.text)).size !== options.length) return fail("bad_request", "A question needs 2 to 12 different choices.", 400);
      contents.push({ type: "poll", options });
    }
  } else if (body.kind === "file") {
    try {
      bytes = Uint8Array.from(atob(String(body.dataBase64 ?? "")), (char) => char.charCodeAt(0));
    } catch {
      bytes = null;
    }
    if (!bytes?.length || bytes.length > CLOUD_SCOUT_TEXT_FILE_MAX_BYTES) return fail("bad_request", "That file is empty or too large to text.", 400);
  } else {
    return fail("bad_request", "That isn't something a text can carry.", 400);
  }
  if (!await takeRequest(env, userId, "scout_texts_out", now, bytes ? 1 : contents.length)) {
    await sayLimit(env, row, line, now);
    return fail("rate_limited", "That's all the texts for today.", 429);
  }
  try {
    if (bytes) {
      const contentType = typeof body.contentType === "string" && /^[a-z]+\/[a-z0-9.+-]{1,80}$/i.test(body.contentType) ? body.contentType : "application/octet-stream";
      const name = typeof body.name === "string" ? oneLine(body.name.replace(/[/\\]/g, " "), 120) || "file" : "file";
      contents.push({ type: "attachment", attachmentId: await uploadFile(env, { bytes, contentType, name }, `${photonKey}:upload`) });
    }
    let messageId: string | null = null;
    for (const [index, content] of contents.entries()) messageId = await sendPhoton(env, line, content, `${photonKey}:${index}`);
    if (body.kind === "choices" && messageId) await mark(env, messageId, userId, "poll", now);
    return sent(messageId);
  } catch (error) {
    const refusal = error instanceof PhotonError ? { status: error.status, code: error.code } : { status: 0, code: "unreachable" };
    reportCloudFailure("scout_texts.send_failed", refusal);
    return fail("unavailable", "That text couldn't be sent. Try again soon.", 503);
  }
}

/** `POST …/connect`: the scout's home asks for its line on every start, which also registers the hook again if the relay lost it. */
async function connect(request: Request, env: CloudEnv, userId: string, authorization: string, now: number): Promise<Response> {
  const body = await readBoundedJson(request, 4_096) as { botId?: unknown } | null;
  const row = await readRow(env, userId);
  if (!row || row.state === "off" || !row.bot_id || row.bot_id !== body?.botId) return json({ hookId: null } satisfies CloudScoutTextsConnected);
  const hook = await registerHook(env, authorization, row, userId, now);
  if (!hook) return fail("unavailable", "Texts can't be picked up right now. Try again soon.", 503);
  if (hook.hookId !== row.hook_id) {
    await env.DB.prepare("update scout_texts set hook_id = ?, sealed_hook = ? where user_id = ?").bind(hook.hookId, hook.sealedHook, userId).run();
  }
  return json({ hookId: hook.hookId } satisfies CloudScoutTextsConnected);
}

async function readFile(env: CloudEnv, userId: string, fileId: string): Promise<Response> {
  const missing = () => fail("not_found", "That file isn't here.", 404);
  if (!FILE_ID.test(fileId)) return missing();
  const owned = await env.DB.prepare("select 1 as one from scout_text_marks where id = ? and user_id = ? and kind = 'file'").bind(fileId, userId).first();
  if (!owned) return missing();
  try {
    const file = await downloadFile(env, fileId);
    if (!file) return fail("too_large", "That file is too large.", 413);
    return new Response(file.body, {
      headers: { "content-type": file.headers.get("content-type") ?? "application/octet-stream", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-disposition": "attachment" },
    });
  } catch (error) {
    if (error instanceof PhotonError && error.status === 404) return missing();
    reportCloudFailure("scout_texts.file_failed", { status: error instanceof PhotonError ? error.status : 0 });
    return fail("unavailable", "That file couldn't be read. Try again soon.", 503);
  }
}

/** Everything under `/cloud/scout-texts` with an account token. */
export async function routeScoutTexts(request: Request, path: string, env: RelayEnv, userId: string, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const notFound = () => fail("not_found", "DAEX Cloud has no such route.", 404);
  const authorization = request.headers.get("authorization");
  if (!authorization) return fail("unauthorized", `Sign in to ${BRAND.NAME} first.`, 401);
  if (path === CLOUD_EDGE_PATHS.scoutTexts) {
    if (request.method === "GET") return json(await stateOf(env, userId, now, await readRow(env, userId), waitUntil));
    if (request.method === "POST") return setUp(request, env, userId, authorization, now, waitUntil);
    if (request.method !== "DELETE") return notFound();
    const row = await readRow(env, userId);
    if (row && row.state !== "off") {
      try {
        await turnOff(env, row, "person", now, waitUntil);
      } catch (error) {
        // Off for the person already; the cron frees the seat.
        reportCloudFailure("scout_texts.seat_not_freed", { status: error instanceof PhotonError ? error.status : 0 });
      }
    }
    await writeSetting(env, authorization, null, now);
    return json(await stateOf(env, userId, now, await readRow(env, userId)));
  }
  // The home computer's own calls keep working for a set-up account even while the switch is off for new ones.
  if (!photonReady(env)) return notFound();
  if (path === CLOUD_EDGE_PATHS.scoutTextsConnect && request.method === "POST") return connect(request, env, userId, authorization, now);
  if (path === CLOUD_EDGE_PATHS.scoutTextsSend && request.method === "POST") return send(request, env, userId, now, waitUntil);
  const files = `${CLOUD_EDGE_PATHS.scoutTexts}/files/`;
  if (path.startsWith(files) && request.method === "GET") return readFile(env, userId, path.slice(files.length));
  return notFound();
}

/* ---- The minute cron ---- */

const dayWords = (at: number): string => new Date(at).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/**
 * Setups nobody finished, contact cards that failed, texts nobody picked up,
 * and quiet numbers: an email on day 10 and day 14, and the seat freed on day
 * 15. One indexed read of at most a few dozen rows; nothing when nobody texts.
 */
export async function runScoutTextsCron(env: CloudEnv, now: number, waitUntil?: CloudWaitUntil): Promise<void> {
  if (!photonReady(env)) return;
  const quiet = CLOUD_SCOUT_TEXTS_QUIET_DAYS;
  const rows = (await env.DB.prepare(`
    select * from scout_texts where
      (state = 'pending' and code_expires_at < ?1)
      or (state = 'off' and assignment_id is not null)
      or (state = 'on' and (
        (card_due = 1 and card_tries < ?2 and updated_at < ?3)
        or (last_text_at < ?4 and last_text_at > coalesce(taken_at, 0) and coalesce(told_offline_at, 0) < ?5)
        or (last_text_at < ?6 and warned_first_at is null)
        or (last_text_at < ?7 and warned_last_at is null)
        or last_text_at < ?8))
    order by updated_at limit ?9
  `).bind(
    now, CARD_MAX_TRIES, now - MINUTE_MS, now - OFFLINE_AFTER_MS, now - OFFLINE_REPEAT_MS,
    now - quiet.firstWarning * DAY_MS, now - quiet.lastWarning * DAY_MS, now - quiet.release * DAY_MS, ROWS_PER_TICK,
  ).all<Row>()).results ?? [];
  for (const row of rows) {
    try {
      await tend(env, row, now, waitUntil);
    } catch (error) {
      reportCloudFailure("scout_texts.cron_failed", { message: error instanceof Error ? error.message : "unknown" });
    }
  }
  // Once an hour: ids old enough that Photon no longer repeats them.
  if (new Date(now).getUTCMinutes() === 17) await env.DB.prepare("delete from scout_text_marks where at < ?").bind(now - MARK_KEEP_MS).run();
}

async function tend(env: CloudEnv, row: Row, now: number, waitUntil: CloudWaitUntil): Promise<void> {
  if (row.state === "off") return await freeSeat(env, row);
  if (row.state === "pending") return await turnOff(env, row, "unverified", now, waitUntil, true);
  const quietDays = (now - (row.last_text_at ?? row.turned_on_at ?? row.updated_at)) / DAY_MS;
  const { firstWarning, lastWarning, release } = CLOUD_SCOUT_TEXTS_QUIET_DAYS;
  // Freed only after the last warning had its day, so a cron that was down never skips it.
  if (quietDays >= release && row.warned_last_at && row.warned_last_at <= now - (release - lastWarning) * DAY_MS + 5 * MINUTE_MS) {
    return await turnOff(env, row, "quiet", now, waitUntil, true);
  }
  const last = quietDays >= lastWarning;
  if (quietDays >= firstWarning && !(last ? row.warned_last_at : row.warned_first_at)) {
    const person = await personOf(env, row, now);
    const name = person?.name ?? `your ${BRAND.BOT_NOUN}`;
    const freedAt = Math.max((row.last_text_at ?? now) + release * DAY_MS, last ? now + (release - lastWarning) * DAY_MS : 0);
    await env.DB.prepare(`update scout_texts set ${last ? "warned_last_at = ?1, warned_first_at = coalesce(warned_first_at, ?1)" : "warned_first_at = ?1"} where user_id = ?2`).bind(now, row.user_id).run();
    await sendCloudEmail(env, {
      userId: row.user_id,
      kind: last ? "scout_texts_last" : "scout_texts_quiet",
      subject: last ? `Texting ${name} turns off tomorrow` : `You haven't texted ${name} in a while`,
      text: [
        `You haven't texted ${name} in ${last ? lastWarning : firstWarning} days. Its number goes away on ${dayWords(freedAt)}.`,
        "To keep it, send any text.",
        `You can set texting up again later in ${BRAND.NAME}.`,
      ].join("\n"),
      idempotencyKey: `scout-texts-${last ? "last" : "quiet"}-${row.user_id}-${row.last_text_at}`,
    });
    captureScoutTexts(env, waitUntil, row.user_id, { step: "warned", reason: last ? "day_14" : "day_10" }, String(row.last_text_at), now);
    return;
  }
  if (row.card_due && row.card_tries < CARD_MAX_TRIES && row.updated_at < now - MINUTE_MS) await sendCard(env, row, now);
  const line = lineOf(row);
  const waiting = (row.last_text_at ?? 0) > (row.taken_at ?? 0) && (row.last_text_at ?? 0) < now - OFFLINE_AFTER_MS;
  if (line && waiting && (row.told_offline_at ?? 0) < now - OFFLINE_REPEAT_MS) {
    await env.DB.prepare("update scout_texts set told_offline_at = ? where user_id = ?").bind(now, row.user_id).run();
    await say(env, line, "My computer looks off right now. I'll answer when it's back on.", `offline:${row.assignment_id}:${row.last_text_at}`);
    captureScoutTexts(env, waitUntil, row.user_id, { step: "offline" }, String(Math.floor(now / DAY_MS)), now);
  }
}

/** A deleted account's texting: its seat, then its rows. */
export async function deleteScoutTexts(env: CloudEnv, userId: string): Promise<void> {
  const row = await readRow(env, userId);
  if (row?.assignment_id && photonReady(env)) {
    // Its seat first: once the row is gone nothing would free it. A failure is retried with the rest of the deletion.
    await releaseAssignment(env, row.assignment_id);
    logCloud("scout_texts.off", { reason: "account_deleted" });
  }
  await env.DB.batch([
    env.DB.prepare("delete from scout_text_marks where user_id = ?").bind(userId),
    env.DB.prepare("delete from scout_texts where user_id = ?").bind(userId),
  ]);
}
