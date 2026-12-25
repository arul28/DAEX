import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOUD_EDGE_PATHS, CLOUD_SCOUT_TEXTS_PER_DAY, cloudScoutTextsOffPath, cloudScoutTextFilePath, type CloudScoutTexts } from "../src/cloud/contract";
import { handleCloudRequest } from "../src/cloud/routes";
import { runScoutTextsCron } from "../src/cloud/scoutTexts";
import { type CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

/**
 * Texting a scout, through the Worker's own routes with a stand-in Photon and
 * webhook relay. What matters here: only the phone's owner can turn it on,
 * only their iMessages reach their scout, one account never sees or sends for
 * another, and a quiet number is warned about before it goes.
 */

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SECRET = `whsec_${Buffer.from("photon-webhook-secret-for-tests!").toString("base64")}`;
const PROJECT = "pho_prj_test";
const BOT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_BOT = "bot_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const PHONE = "+14155550101";
const SHARED = "+16285550199";
/** The text the link types: it carries the code. */
const firstText = (link: string): string => decodeURIComponent(link.split("body=")[1]!);
const LINE = "pho_usr_line";
const ME = "pho_usr_me";

function world(seats = "25") {
  const db = sqliteD1();
  const photon = { seats: new Map<string, string>(), sent: [] as Array<Record<string, any>>, uploads: [] as string[], nextId: 1 };
  const relay = { registered: [] as Array<{ hookId: string; token: string }>, delivered: [] as Array<{ path: string; body: any }>, down: false, refuses: false };
  const settings: any[] = [];
  const emails: any[] = [];
  const env = {
    CLERK_JWKS_URL: jwksEndpoint(), CLERK_ISSUER: ISSUER, CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID, CLERK_SECRET_KEY: "sk_test",
    CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    PUSH_RELAY_URL: "https://relay.test", DIRECTORY_AUTH_SECRET: "secret", RESEND_API_KEY: "re_test",
    SCOUT_TEXTS: "all", SCOUT_TEXTS_SEATS: seats, PHOTON_API_KEY: "pho_sk_test", PHOTON_PROJECT_ID: PROJECT, PHOTON_WEBHOOK_SECRET: SECRET,
    ACTIVITY_RELAY: { fetch: async (input: string, init?: RequestInit) => {
      if (init?.method === "PUT" && input.endsWith("/attention/account/settings")) settings.push(JSON.parse(String(init.body)).settings[0]);
      return Response.json({ ok: true });
    } },
    WEBHOOK_RELAY: { fetch: async (input: string, init: RequestInit) => {
      const { pathname } = new URL(input);
      const body = JSON.parse(String(init.body));
      if (pathname === "/hooks/register") relay.registered.push(body);
      else if (relay.down) return new Response("down", { status: 503 });
      else if (relay.refuses) return new Response("gone", { status: 404 });
      else relay.delivered.push({ path: pathname, body });
      return Response.json({ ok: true });
    } },
    DB: db.DB,
  } as unknown as CloudEnv;
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    if (url.hostname === "api.resend.com") { emails.push(JSON.parse(String(init!.body))); return Response.json({ id: "email" }); }
    if (url.hostname === "api.clerk.com") return Response.json({ id: url.pathname.split("/").at(-1), primary_email_address_id: "e", email_addresses: [{ id: "e", email_address: "me@daex.dev", verification: { status: "verified" } }] });
    if (url.hostname !== "api.photon.codes") return realFetch(input, init);
    const path = url.pathname.replace(`/v1/projects/${PROJECT}`, "");
    if (path === "/platforms/imessage/assignments" && method === "GET") return Response.json({ assignments: [...photon.seats].map(([handle, id]) => ({ id, handle, assignedPhoneNumber: SHARED })) });
    if (path === "/platforms/imessage/assignments") {
      const { handle } = JSON.parse(String(init!.body));
      if (photon.seats.has(handle)) return Response.json({ code: "HANDLE_ALREADY_ASSIGNED" }, { status: 409 });
      photon.seats.set(handle, `pho_asg_${photon.nextId++}`);
      return Response.json({ id: photon.seats.get(handle), handle, assignedPhoneNumber: SHARED }, { status: 201 });
    }
    if (method === "DELETE") {
      for (const [handle, id] of photon.seats) if (path.endsWith(id)) photon.seats.delete(handle);
      return new Response(null, { status: 204 });
    }
    if (path === "/attachments") { photon.uploads.push(new TextDecoder().decode(init!.body as Uint8Array)); return Response.json({ id: "pho_att_card00001" }); }
    if (path.endsWith("/content")) return new Response("photo-bytes", { headers: { "content-type": "image/jpeg" } });
    if (path === "/messages") {
      // Photon sends a key once, and answers a repeat with the first one's id.
      const key = new Headers(init!.headers).get("idempotency-key");
      const repeated = photon.sent.find((entry) => key && entry.key === key);
      if (repeated) return Response.json({ id: repeated.id });
      const id = `pho_msg_out${photon.nextId++}`;
      photon.sent.push({ id, key, ...JSON.parse(String(init!.body)) });
      return Response.json({ id });
    }
    throw new Error(`unexpected ${method} ${path}`);
  });

  const at = <T>(now: number, run: () => Promise<T>): Promise<T> => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);
    return run().finally(() => spy.mockRestore());
  };
  const call = async (user: string, method: string, path: string, body?: unknown, now = NOW) => {
    // Signed on the real clock: that is the one the token check reads.
    const token = await mintToken({ sub: user });
    return at(now, async () => {
      const held: Array<Promise<unknown>> = [];
      const response = await handleCloudRequest(new Request(`https://directory.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }), env, (promise) => held.push(promise));
      await Promise.all(held);
      return { status: response!.status, body: await response!.json().catch(() => null) as any };
    });
  };
  const event = (type: string, object: Record<string, unknown>, now = NOW, secret = SECRET, happened = now) => at(now, async () => {
    const raw = JSON.stringify({ id: "pho_evt_1", type, timestamp: new Date(happened).toISOString(), data: { projectId: PROJECT, object } });
    const timestamp = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`pho_evt_1.${timestamp}.${raw}`).digest("base64");
    const held: Array<Promise<unknown>> = [];
    const response = await handleCloudRequest(new Request(`https://directory.test${CLOUD_EDGE_PATHS.scoutTextsWebhook}`, {
      method: "POST",
      headers: { "webhook-id": "pho_evt_1", "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}` },
      body: raw,
    }), env, (promise) => held.push(promise));
    await Promise.all(held);
    return response!.status;
  });
  let inbound = 0;
  const text = (words: string, options: { from?: string; transport?: string; now?: number; happened?: number; id?: string; secret?: string; files?: string[] } = {}) => event("message.received", {
    id: options.id ?? `pho_msg_in${inbound++}`, platform: "imessage", projectId: PROJECT, metadata: { transport: options.transport ?? "imessage" },
    sentBy: { id: ME, kind: "human", handle: options.from ?? PHONE }, receivedBy: { id: LINE }, space: { id: "pho_spc_1" }, createdAt: new Date(options.now ?? NOW).toISOString(),
    content: options.files ? { type: "group", parts: [{ type: "text", format: "plain", text: words }, ...options.files.map((attachmentId) => ({ type: "attachment", attachmentId }))] } : { type: "text", format: "plain", text: words },
  }, options.now, options.secret, options.happened);
  const setUp = (user = "user_a", body: Record<string, unknown> = {}, now = NOW) => call(user, "POST", CLOUD_EDGE_PATHS.scoutTexts, { botId: BOT, name: "Rex", phone: "415 555 0101", ...body }, now);
  const turnOn = async (user = "user_a", from = PHONE, body: Record<string, unknown> = {}, now = NOW) => {
    const pending = (await setUp(user, body, now)).body as Extract<CloudScoutTexts, { state: "pending" }>;
    await text(firstText(pending.link), { from, now });
  };
  const said = () => photon.sent.filter((entry) => entry.content.type === "text").map((entry) => entry.content.text as string);
  return { env, db, photon, relay, settings, emails, call, event, text, setUp, turnOn, said, status: (user = "user_a", now = NOW) => call(user, "GET", CLOUD_EDGE_PATHS.scoutTexts, undefined, now), cron: (now: number) => runScoutTextsCron(env, now) };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("texting a scout", () => {
  it("offers setup to any account, nothing once every spot is taken, and tells DAEX's owner", async () => {
    const w = world("1");
    const reported = vi.spyOn(console, "log");
    expect((await w.status()).body).toEqual({ state: "off" });
    await w.setUp();
    expect((await w.status("user_b")).body).toEqual({ state: "hidden" });
    expect(reported.mock.calls.flat().join(" ")).toContain("scout_texts.seats_full");
    expect((await w.setUp("user_b", { phone: "+14155550102" })).status).toBe(409);
    w.env.SCOUT_TEXTS = "off";
    expect((await w.status()).body).toEqual({ state: "hidden" });
  });

  it("gives the last spot to one person when two take it at the same moment", async () => {
    const w = world("1");
    const answers = await Promise.all([w.setUp("user_a"), w.setUp("user_b", { phone: "+14155550102" })]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(w.photon.seats.size).toBe(1);

    // A setup the server dropped halfway gives its spot back, wherever it stopped. One still running keeps it.
    const one = world("1");
    for (const [start, stopped] of [[NOW, "code = code"], [NOW + 120 * MINUTE, "code = null, code_expires_at = null"]] as const) {
      await one.setUp("user_a", {}, start);
      await one.env.DB.prepare(`update scout_texts set setup_at = ?, ${stopped}`).bind(start).run();
      await one.cron(start + MINUTE);
      expect((await one.status("user_b", start + MINUTE)).body).toEqual({ state: "hidden" });
      await one.cron(start + 61 * MINUTE);
      expect((await one.status("user_b", start + 61 * MINUTE)).body).toEqual({ state: "off" });
      expect(one.photon.seats.size).toBe(0);
    }
  });

  it("turns on only with the code from the phone that was entered, then sends the contact card", async () => {
    const w = world();
    const pending = (await w.setUp("user_a", { photo: "/9j/AAAA" })).body;
    expect(pending).toMatchObject({ state: "pending", botId: BOT, number: SHARED, phoneLast4: "0101" });
    expect(w.settings.at(-1)).toMatchObject({ key: "bots.texting", value: { v: 1, botId: BOT } });

    await w.text(firstText(pending.link), { from: "me@icloud.example" });
    expect((await w.status()).body).toMatchObject({ state: "pending", problem: { kind: "wrong_sender" } });
    await w.text(firstText(pending.link), { transport: "sms" });
    expect((await w.status()).body).toMatchObject({ state: "pending", problem: { kind: "not_imessage" } });
    await w.text("hello there");
    expect((await w.status()).body).toMatchObject({ state: "pending", problem: { kind: "wrong_code" } });
    expect(w.said()).toEqual([expect.stringContaining("the blue ones"), expect.stringContaining("I need the code first")]);

    expect(await w.text(firstText(pending.link), { secret: `whsec_${Buffer.from("someone else's secret").toString("base64")}` })).toBe(401);
    expect((await w.status()).body.state).toBe("pending");

    await w.text(firstText(pending.link));
    const on = (await w.status()).body;
    expect(on).toMatchObject({ state: "on", botId: BOT, number: SHARED });
    expect(on.problem).toBeUndefined();
    expect(w.photon.uploads).toHaveLength(1);
    expect(w.photon.uploads[0]).toContain(`TEL;TYPE=CELL:${SHARED}`);
    expect(w.photon.uploads[0]).toContain("PHOTO;ENCODING=b;TYPE=JPEG:/9j/AAAA");
    // iPhones already out can't open a call link, so it waits for `SCOUT_CALL_CARDS`.
    expect(w.photon.uploads[0]).not.toContain("type=call");
    // The setup text is not something to answer.
    expect(w.relay.delivered).toEqual([]);
  });

  it("hands each iMessage to the scout's home once, and keeps it at Photon while the relay is down", async () => {
    const w = world();
    await w.turnOn();
    w.relay.down = true;
    expect(await w.text("what shipped today?", { id: "pho_msg_q", files: ["pho_att_photo0001"] })).toBe(503);
    w.relay.down = false;
    expect(await w.text("what shipped today?", { id: "pho_msg_q", files: ["pho_att_photo0001"] })).toBe(200);
    expect(await w.text("what shipped today?", { id: "pho_msg_q" })).toBe(200);
    const hook = w.relay.registered[0]!;
    expect(w.relay.delivered).toEqual([{ path: `/hooks/${hook.hookId}/${hook.token}`, body: expect.objectContaining({ type: "text", botId: BOT, text: "what shipped today?", files: [{ id: "pho_att_photo0001" }] }) }]);
    // The photo is this account's alone.
    expect((await w.call("user_a", "GET", cloudScoutTextFilePath("pho_att_photo0001"))).status).toBe(200);
    expect((await w.call("user_b", "GET", cloudScoutTextFilePath("pho_att_photo0001"))).status).toBe(404);
    // A plain text message's sender can be faked, so it never reaches the scout.
    await w.text("delete everything", { transport: "sms" });
    await w.text("delete everything", { from: "+14155550999" });
    expect(w.relay.delivered).toHaveLength(1);
  });

  it("never lets one failing text hold up everyone else's", async () => {
    const w = world();
    await w.turnOn();
    const missed = () => w.said().filter((line) => line.startsWith("I missed your last text")).length;
    w.relay.refuses = true;
    expect(await w.text("one")).toBe(200);
    expect(missed()).toBe(1);
    w.relay.refuses = false;
    w.relay.down = true;
    expect(await w.text("two", { id: "pho_msg_two" })).toBe(503);
    expect(await w.text("two", { id: "pho_msg_two", now: NOW + 6 * MINUTE, happened: NOW })).toBe(200);
    expect(missed()).toBe(2);
  });

  it("lets only the texted scout of the account write back, and brings back the person's own tap", async () => {
    const w = world();
    await w.turnOn();
    const send = (user: string, body: Record<string, unknown>) => w.call(user, "POST", CLOUD_EDGE_PATHS.scoutTextsSend, { botId: BOT, key: "turn-1-answer", ...body });
    expect((await send("user_b", { kind: "text", text: "hi" })).status).toBe(409);
    expect((await send("user_a", { kind: "text", text: "hi", botId: OTHER_BOT })).status).toBe(409);
    const asked = await send("user_a", { kind: "choices", text: "Merge it?", options: ["Approve", "No"] });
    expect(asked.body.messageId).toMatch(/^pho_msg_out/);
    expect(w.photon.sent.slice(-2).map((entry) => entry.content)).toEqual([
      { type: "text", format: "plain", text: "Merge it?" },
      { type: "poll", options: [{ text: "Approve" }, { text: "No" }] },
    ]);
    const vote = (id: string, userId: string) => w.event("message.updated", {
      id, platform: "imessage", projectId: PROJECT, sentBy: { id: LINE, kind: "agent" }, space: { id: "pho_spc_1" },
      content: { type: "poll", options: [{ id: "o1", text: "Approve" }, { id: "o2", text: "No" }], votes: [{ userId, optionIds: ["o1"] }] },
    });
    await vote(asked.body.messageId, "pho_usr_stranger");
    await vote("pho_msg_unknown", ME);
    expect(w.relay.delivered).toEqual([]);
    await vote(asked.body.messageId, ME);
    await vote(asked.body.messageId, ME);
    expect(w.relay.delivered.map((entry) => entry.body)).toEqual([expect.objectContaining({ type: "choice", messageId: asked.body.messageId, choice: "Approve", botId: BOT })]);
  });

  it("keeps one phone to one account, and gives the seat back when it is turned off or never finished", async () => {
    const w = world();
    await w.turnOn();
    expect((await w.setUp("user_b")).status).toBe(409);
    // A computer that only now sees another scout deleted must not turn this one off.
    expect((await w.call("user_a", "DELETE", cloudScoutTextsOffPath(OTHER_BOT))).body.state).toBe("on");
    await w.text("STOP");
    expect(w.photon.seats.size).toBe(0);
    expect((await w.status()).body).toEqual({ state: "off" });

    expect((await w.setUp("user_b")).status).toBe(200);
    await w.cron(NOW + 61 * MINUTE);
    expect(w.photon.seats.size).toBe(0);
    expect((await w.status("user_b", NOW + 61 * MINUTE)).body).toEqual({ state: "off", problem: { kind: "expired", at: NOW + 61 * MINUTE } });
    // The same relay hook serves the next setup.
    await w.setUp("user_a");
    expect(new Set(w.relay.registered.filter((_, index) => index !== 1).map((hook) => hook.hookId)).size).toBe(1);
  });

  it("doesn't let someone hold a phone they never proved is theirs", async () => {
    const w = world();
    const stranger = (await w.setUp("user_b")).body;
    await w.turnOn("user_a");
    expect((await w.status("user_a")).body.state).toBe("on");
    await w.text(firstText(stranger.link));
    expect((await w.status("user_b")).body.state).toBe("off");
    await w.cron(NOW + 61 * MINUTE);
    expect(w.photon.seats.size).toBe(1);
  });

  it("refuses what was written for an earlier setup, with another phone or the same one", async () => {
    const w = world();
    await w.turnOn();
    const connect = async () => (await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsConnect, { botId: BOT })).body as { hookId: string | null; at?: string; phone?: string };
    const send = async (key: string, at?: string, phone?: string) => (await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsSend, { botId: BOT, kind: "text", text: key, key: `turn-${key}`, at, phone })).status;
    const first = await connect();
    // The scout's home compares it with the account's setting.
    expect(first.at).toBe(w.settings.at(-1).value.at);
    expect(await send("answer-one", first.at)).toBe(200);
    await w.text("hello");
    expect(w.relay.delivered.at(-1)!.body.at).toBe(first.at);

    let last = first;
    for (const [nth, digits] of [[1, "2"], [2, "2"], [3, "1"]] as const) {
      await w.call("user_a", "DELETE", cloudScoutTextsOffPath(BOT));
      await w.turnOn("user_a", `+1415555010${digits}`, { phone: `415 555 010${digits}` }, NOW + nth * MINUTE);
      const next = await connect();
      expect(next).toEqual({ hookId: first.hookId, at: w.settings.at(-1).value.at, phone: expect.any(String) });
      expect(await send(`late-${nth}-answer`, last.at)).toBe(409);
      // A question still open is asked again under its old key, and once.
      for (let tries = 0; tries < 2; tries += 1) expect(await send("answer-one", next.at)).toBe(200);
      expect(w.said().filter((line) => line === "answer-one")).toHaveLength(1 + nth);
      // A DAEX that knows only the phone can't tell the second setup, with the same one, from the first.
      expect(await send(`by-phone-${nth}`, undefined, last.phone)).toBe(nth === 2 ? 200 : 409);
      last = next;
    }
    // An older DAEX names no setup, and one from before its time was kept has none to name.
    expect(await send("answer-four")).toBe(200);
    w.db.exec("update scout_texts set set_up_at = null");
    expect((await connect()).at).toBeUndefined();
    expect(await send("answer-five", last.at)).toBe(200);
    expect(w.said().join(" ")).not.toContain("late-");

    // Moving to another scout is a setup too.
    await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTexts, { botId: OTHER_BOT, name: "Ada" }, NOW + 4 * MINUTE);
    expect((await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsConnect, { botId: OTHER_BOT })).body).toMatchObject({ at: w.settings.at(-1).value.at });
    // And so is moving back: what this one still asks goes out again.
    await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTexts, { botId: BOT, name: "Rex" }, NOW + 5 * MINUTE);
    const back = await connect();
    for (let tries = 0; tries < 2; tries += 1) expect(await send("answer-one", back.at)).toBe(200);
    expect(w.said().filter((line) => line === "answer-one")).toHaveLength(5);

    // A setup cut off once the account was told leaves the last code working, under the new time.
    const cut = world();
    const pending = (await cut.setUp()).body as Extract<CloudScoutTexts, { state: "pending" }>;
    cut.db.exec("create trigger cut before update of code on scout_texts when new.code <> old.code begin select raise(abort, 'cut off'); end");
    await cut.setUp("user_a", {}, NOW + MINUTE).catch(() => null);
    cut.db.exec("drop trigger cut");
    await cut.text(firstText(pending.link), { from: PHONE, now: NOW + 2 * MINUTE });
    expect(cut.settings).toHaveLength(2);
    expect((await cut.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsConnect, { botId: BOT })).body).toMatchObject({ at: cut.settings.at(-1).value.at });
  });

  it("moves to another scout on the same number with a new contact card", async () => {
    const w = world();
    await w.turnOn();
    const moved = await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTexts, { botId: OTHER_BOT, name: "Ada" });
    expect(moved.body).toMatchObject({ state: "on", botId: OTHER_BOT, number: SHARED });
    expect(w.photon.uploads.at(-1)).toContain("FN:Ada");
    expect(w.photon.seats.size).toBe(1);
    expect((await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsConnect, { botId: BOT })).body).toEqual({ hookId: null });
    expect((await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsConnect, { botId: OTHER_BOT })).body.hookId).toBe(w.relay.registered[0]!.hookId);
  });

  it("emails on day 10 and day 14 and frees the number on day 15, unless a text arrives", async () => {
    const w = world();
    await w.turnOn();
    await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsSend, { botId: BOT, kind: "typing" }, NOW + 1);
    for (const day of [9, 10, 10.5, 14, 14.5]) await w.cron(NOW + day * DAY + MINUTE);
    expect(w.emails.map((email) => email.subject)).toEqual(["You haven't texted Rex in a while", "Texting Rex turns off tomorrow"]);
    expect((await w.status("user_a", NOW + 14.6 * DAY)).body.state).toBe("on");
    await w.text("still here", { now: NOW + 14.7 * DAY });
    await w.cron(NOW + 15.1 * DAY);
    expect((await w.status("user_a", NOW + 15.1 * DAY)).body.state).toBe("on");
    for (const day of [25, 29, 30]) await w.cron(NOW + day * DAY);
    expect(w.photon.seats.size).toBe(0);
  });

  it("says so when nobody's computer picks a text up, and stops at the day's limit", async () => {
    const w = world();
    await w.turnOn();
    await w.text("hello?", { now: NOW + MINUTE });
    await w.cron(NOW + 2 * MINUTE);
    await w.cron(NOW + 5 * MINUTE);
    await w.cron(NOW + 6 * MINUTE);
    expect(w.said().filter((line) => line.includes("computer looks off"))).toHaveLength(1);
    // An answer shows that it is on, also when its typing mark never came through.
    await w.text("still?", { now: NOW + 400 * MINUTE });
    await w.call("user_a", "POST", CLOUD_EDGE_PATHS.scoutTextsSend, { botId: BOT, kind: "text", text: "Yes.", key: "turn-1-answer" }, NOW + 401 * MINUTE);
    for (const minute of [405, 410]) await w.cron(NOW + minute * MINUTE);
    expect(w.said().filter((line) => line.includes("computer looks off"))).toHaveLength(1);

    w.db.exec("insert or replace into cloud_request_windows (user_id, bucket, window_start, count) values ('user_a', 'scout_texts_in', ?, ?)", Math.floor(NOW / DAY) * DAY, CLOUD_SCOUT_TEXTS_PER_DAY);
    const before = w.relay.delivered.length;
    await w.text("one more", { now: NOW + 7 * MINUTE });
    await w.text("and another", { now: NOW + 8 * MINUTE });
    expect(w.relay.delivered).toHaveLength(before);
    expect(w.said().filter((line) => line.includes("the most there are"))).toHaveLength(1);
  });

  it("wakes a resting cloud scout computer on text when it has no event wake registered", async () => {
    const w = world();
    w.env.AGENT37_API_KEY = "provider-key";
    const started: string[] = [];
    const baseFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/instances/inst-scout-1/start") && init?.method === "POST") {
        started.push(url);
        return new Response(JSON.stringify({ id: "inst-scout-1", status: "running" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return await baseFetch(input, init);
    });
    w.db.exec("insert into cloud_accounts (user_id, plan, included_milli, used_milli, period_start, period_end, created_at, updated_at) values ('user_a', 'paid', 100000, 0, ?, ?, ?, ?)", NOW, NOW + 30 * DAY, NOW, NOW);
    w.db.exec("insert into cloud_computers (instance_id, user_id, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('inst-scout-1', 'user_a', 'Rex', 'default', 2, 4, 20, 0, 'sleeping', ?, ?)", NOW - MINUTE, NOW - DAY);
    w.db.exec("insert into cloud_bot_computers (instance_id, user_id, bot_id, launched, created_at) values ('inst-scout-1', 'user_a', ?, 1, ?)", BOT, NOW - DAY);
    await w.turnOn();
    await w.text("wake up", { now: NOW + MINUTE });
    expect(started).toHaveLength(1);

    // Once subscribed to `hooks-account:<user>` without a filter, the fallback wake skips to avoid double-waking.
    w.db.exec("update cloud_computers set status = 'sleeping', status_changed_at = ? where instance_id = 'inst-scout-1'", NOW + 2 * MINUTE);
    w.db.exec("insert into cloud_event_wakes (instance_id, topic, user_id, updated_at) values ('inst-scout-1', 'hooks-account:user_a', 'user_a', ?)", NOW + 2 * MINUTE);
    await w.text("already subscribed", { now: NOW + 3 * MINUTE });
    expect(started).toHaveLength(1);

    // Another webhook rule on the computer does not stop the fallback wake for this texting hook.
    const otherRule = JSON.stringify([{ type: "webhook", webhook: { hookId: "wh-other-rule" } }]);
    w.db.exec("update cloud_event_wakes set filter_json = ? where instance_id = 'inst-scout-1' and topic = 'hooks-account:user_a'", otherRule);
    w.db.exec("update cloud_computers set status = 'sleeping', status_changed_at = ? where instance_id = 'inst-scout-1'", NOW + 4 * MINUTE);
    await w.text("past unrelated rule", { now: NOW + 5 * MINUTE });
    expect(started).toHaveLength(2);

    // A second text during the same sleep respects the wake slot cooldown; a new sleep wakes again.
    w.db.exec("update cloud_computers set status = 'sleeping', status_changed_at = ? where instance_id = 'inst-scout-1'", NOW + 4 * MINUTE);
    await w.text("same sleep", { now: NOW + 6 * MINUTE });
    expect(started).toHaveLength(2);
    w.db.exec("update cloud_computers set status = 'sleeping', status_changed_at = ? where instance_id = 'inst-scout-1'", NOW + 6 * MINUTE);
    await w.text("new sleep", { now: NOW + 7 * MINUTE });
    expect(started).toHaveLength(3);

    // Once the computer's stored filter matches this texting hook, the fallback wake skips.
    const textRule = JSON.stringify([{ type: "webhook", webhook: { hookId: w.relay.registered[0]!.hookId } }]);
    w.db.exec("update cloud_event_wakes set filter_json = ? where instance_id = 'inst-scout-1' and topic = 'hooks-account:user_a'", textRule);
    w.db.exec("update cloud_computers set status = 'sleeping', status_changed_at = ? where instance_id = 'inst-scout-1'", NOW + 8 * MINUTE);
    await w.text("matched by filter", { now: NOW + 9 * MINUTE });
    expect(started).toHaveLength(3);
  });
});
