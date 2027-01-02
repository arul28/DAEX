import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleAccountSettingsRoute,
  handleDirectoryScoutReleaseFacts,
  MAX_SETTINGS_PER_READ,
  SETTINGS_REVISION_ABSENT,
} from "../src/accountSettings";
import type { AttentionRelayEnv } from "../src/attentionShared";
import { sqliteD1 } from "./sqliteD1";

/**
 * These run the REAL migrations against real SQLite rather than a hand-matched
 * fake, because most of what is worth testing here is the SQL itself: the
 * upsert's conflict target, the `updated_at > ?` cursor, and the primary key
 * that makes last-writer-wins per key rather than per account. A fake that
 * pattern-matches the query string would agree with any of those being wrong.
 */

const USER = "user_ada";
const OTHER_USER = "user_grace";

describe("account settings store", () => {
  let raw: ReturnType<typeof sqliteD1>["native"];
  let env: AttentionRelayEnv;

  beforeEach(() => {
    const { DB, native } = sqliteD1();
    raw = native;
    env = { DB } as AttentionRelayEnv;
  });

  async function call(
    method: string,
    pathname: string,
    body?: unknown,
    userId = USER,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const url = new URL(`https://relay.test${pathname}`);
    const request = new Request(url, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const route = url.pathname.split("/").filter(Boolean).slice(2);
    const response = await handleAccountSettingsRoute(request, env, url, userId, route);
    if (!response) return { status: 404, body: {} };
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  const put = (settings: unknown[], userId = USER) =>
    call("PUT", "/attention/account/settings", { settings, deviceId: "device-1" }, userId);

  it("round-trips a setting", async () => {
    const written = await put([
      { scope: "all", key: "appearance.theme", value: "dark" },
    ]);
    expect(written.body).toMatchObject({ ok: true, written: 1 });

    const read = await call("GET", "/attention/account/settings");
    expect(read.body.settings).toMatchObject([
      { scope: "all", key: "appearance.theme", value: "dark", writerDeviceId: "device-1" },
    ]);
  });

  // The reason this table has one row per setting instead of one JSON document
  // per account: a machine that was offline must be able to change one key
  // without reverting every key it never saw.
  it("keeps last-writer-wins per key, not per account", async () => {
    await put([
      { scope: "all", key: "appearance.theme", value: "dark" },
      { scope: "all", key: "chat.font-size", value: 14 },
    ]);
    await put([{ scope: "all", key: "appearance.theme", value: "light" }]);

    const read = await call("GET", "/attention/account/settings");
    const settings = read.body.settings as Array<Record<string, unknown>>;
    expect(settings).toHaveLength(2);
    expect(settings.find((s) => s.key === "appearance.theme")?.value).toBe("light");
    // Untouched by a write that never mentioned it.
    expect(settings.find((s) => s.key === "chat.font-size")?.value).toBe(14);
  });

  it("commits the MCP account and its project choice together only against the reviewed rows", async () => {
    const path = "/attention/account/settings";
    const registry = { scope: "all", key: "mcp.servers" };
    const rule = { scope: "repo:github.com/acme/store", key: "mcp.access" };
    const alias = { ...rule, scope: "repo:github.com/acme/shop" };
    const original = { ...registry, value: [{ name: "work" }] };
    const personal = { ...registry, value: [...original.value, { name: "personal" }] };
    const pin = { ...rule, value: { version: 1, mode: "all", selections: { "vendor.sentry": ["personal"] } } };
    await put([{ ...alias, value: pin.value }], OTHER_USER);
    await put([original, { scope: "all", key: "appearance.theme", value: "dark" }]);
    const read = async () => {
      const page = await call("GET", path + "?mcp=1");
      expect(page.body.conditionalMcpWrites).toBe(true);
      return page.body.settings as Array<{ scope: string; key: string; updatedAt: string; value: unknown }>;
    };
    const before = await read();
    expect(before).toMatchObject([original]);
    const expected = [
      { ...registry, revision: before[0]!.updatedAt }, { ...rule, revision: null }, { ...alias, revision: null },
    ];
    const save = (guards = expected) => call("PUT", path + "/mcp", {
      deviceId: "phone", settings: [personal, pin], expected: guards,
    });
    expect((await save(expected.slice(0, 1))).status).toBe(400);
    await put([{ ...alias, value: { mode: "only" } }]);
    expect((await save()).status).toBe(409);
    const refreshed = await read();
    expect(refreshed).toHaveLength(2);
    expect(refreshed.find(row => row.key === registry.key)).toMatchObject(original);
    expected[2]!.revision = refreshed.find(row => row.scope === alias.scope)!.updatedAt;
    expect((await save()).body).toMatchObject({ ok: true, written: 2 });
    const after = await read();
    expect(after).toEqual(expect.arrayContaining([expect.objectContaining(personal), expect.objectContaining(pin)]));
    expect((await save()).status).toBe(409);
    // A second edit must change the revision even if the relay clock repeats a millisecond.
    const future = "2090-01-01T00:00:00.040Z";
    raw.prepare("update account_settings set updated_at = ? where user_id = ? and setting_key = ?")
      .run(future, USER, registry.key);
    const edit = () => call("PUT", path + "/mcp", {
      deviceId: "phone", settings: [original], expected: [{ ...registry, revision: future }],
    });
    const firstEdit = await edit();
    expect(firstEdit.status).toBe(200);
    const advanced = (await read()).find(row => row.key === registry.key)!.updatedAt;
    expect(advanced > future).toBe(true);
    expect(firstEdit.body.updatedAt).toBe(advanced);
    expect((await edit()).status).toBe(409);
    const local = { scope: "all", key: "mcp.access.mac_a.project_123" };
    const localSave = (revision: string) => call("PUT", path + "/mcp", {
      settings: [{ ...local, value: pin.value }],
      expected: [{ ...registry, revision }, { ...local, revision: null }],
    });
    const desktopEdit = await put([personal]);
    expect((await localSave(advanced)).status).toBe(409);
    const latest = desktopEdit.body.updatedAt as string;
    expect((await localSave(latest)).status).toBe(200);
    expect((await localSave(latest)).status).toBe(409);
    expect((await call("DELETE", path + "/all/" + local.key)).body.deleted).toBe(true);
    expect((await localSave(latest)).status).toBe(200);
  });

  it("separates the two scope axes", async () => {
    await put([
      { scope: "all", key: "lanes-git.auto-rebase", value: true },
      { scope: "repo:github.com/arul28/ade", key: "lanes-git.auto-rebase", value: false },
    ]);

    const all = await call("GET", "/attention/account/settings?scope=all");
    expect(all.body.settings).toMatchObject([{ scope: "all", value: true }]);

    const repo = await call(
      "GET",
      "/attention/account/settings?scope=repo%3Agithub.com%2Farul28%2Fade",
    );
    expect(repo.body.settings).toMatchObject([{ value: false }]);
  });

  it("never returns another account's settings", async () => {
    await put([{ scope: "all", key: "appearance.theme", value: "dark" }], USER);
    await put([{ scope: "all", key: "appearance.theme", value: "light" }], OTHER_USER);

    const mine = await call("GET", "/attention/account/settings", undefined, USER);
    expect(mine.body.settings).toMatchObject([{ value: "dark" }]);
    const theirs = await call("GET", "/attention/account/settings", undefined, OTHER_USER);
    expect(theirs.body.settings).toMatchObject([{ value: "light" }]);
  });

  // The pull rides a 30-second heartbeat, so an idle account must cost nothing.
  it("returns only what changed after the cursor", async () => {
    await put([{ scope: "all", key: "appearance.theme", value: "dark" }]);
    const first = await call("GET", "/attention/account/settings");
    const cursor = first.body.cursor as string;

    const unchanged = await call("GET", `/attention/account/settings?since=${cursor}`);
    expect(unchanged.body.settings).toHaveLength(0);

    // `updated_at` is stamped by the Worker, so force a later stamp rather than
    // racing the clock inside one millisecond.
    raw.exec("update account_settings set updated_at = '2099-01-01T00:00:00.000Z'");
    const changed = await call("GET", `/attention/account/settings?since=${cursor}`);
    expect(changed.body.settings).toHaveLength(1);
  });

  // A client's clock must never decide the winner: ADE has already had one sync
  // bug caused by trusting a peer's clock for ordering.
  it("stamps updated_at itself and keeps the caller's claim as diagnostics only", async () => {
    await put([
      {
        scope: "all",
        key: "appearance.theme",
        value: "dark",
        changedAt: "1999-01-01T00:00:00.000Z",
      },
    ]);
    const read = await call("GET", "/attention/account/settings");
    const setting = (read.body.settings as Array<Record<string, unknown>>)[0]!;
    expect(setting.changedAt).toBe("1999-01-01T00:00:00.000Z");
    expect(Date.parse(setting.updatedAt as string)).toBeGreaterThan(Date.parse("2020-01-01"));
  });

  it("deletes a setting and stays idempotent on retry", async () => {
    await put([{ scope: "all", key: "appearance.theme", value: "dark" }]);

    const first = await call("DELETE", "/attention/account/settings/all/appearance.theme");
    expect(first.body).toMatchObject({ ok: true, deleted: true });
    const again = await call("DELETE", "/attention/account/settings/all/appearance.theme");
    expect(again.body).toMatchObject({ ok: true, deleted: false });

    const read = await call("GET", "/attention/account/settings");
    expect(read.body.settings).toEqual([
      expect.objectContaining({ key: "appearance.theme", deleted: true }),
    ]);
  });

  // A partial success is the worst outcome: the caller believes everything
  // landed, and the one setting that did not is the one it never checks again.
  it("rejects a whole batch when one item is invalid, writing nothing", async () => {
    const result = await put([
      { scope: "all", key: "appearance.theme", value: "dark" },
      { scope: "nonsense-scope", key: "appearance.theme", value: "dark" },
    ]);
    expect(result.status).toBe(400);

    const read = await call("GET", "/attention/account/settings");
    expect(read.body.settings).toHaveLength(0);
  });

  it("answers each setting on its own when asked, and refuses a write older than the stored row", async () => {
    await put([{ scope: "all", key: "appearance.theme", value: "light" }]);
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60_000).toISOString();
    const result = await call("PUT", "/attention/account/settings", {
      itemResults: true,
      sentAt: new Date().toISOString(),
      settings: [
        { scope: "all", key: "appearance.theme", value: "dark", writtenAt: longAgo },
        { scope: "nonsense-scope", key: "appearance.theme", value: "dark" },
        { scope: "all", key: "editor.font", value: "mono", writtenAt: longAgo },
      ],
    });
    expect(result.body).toMatchObject({
      ok: true,
      written: 1,
      results: [
        { status: "stale", current: { key: "appearance.theme", value: "light" } },
        { status: "rejected", reason: "invalid scope" },
        { status: "written" },
      ],
    });
    const stale = await call(
      "DELETE",
      `/attention/account/settings/all/appearance.theme?writtenAt=${encodeURIComponent(longAgo)}`,
    );
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "stale", current: { value: "light" } });

    // The device that wrote the stored row is never refused by it: its own
    // earlier write may have been in flight when this one was made.
    const own = await call("PUT", "/attention/account/settings", {
      itemResults: true,
      sentAt: new Date().toISOString(),
      deviceId: "device-1",
      settings: [{ scope: "all", key: "appearance.theme", value: "dark", writtenAt: longAgo }],
    });
    expect(own.body).toMatchObject({ results: [{ status: "written" }] });
    const ownDelete = await call(
      "DELETE",
      `/attention/account/settings/all/appearance.theme?writtenAt=${encodeURIComponent(longAgo)}&deviceId=device-1`,
    );
    expect(ownDelete.body).toMatchObject({ ok: true, deleted: true });
  });

  it("holds an account to its scouts cap in the write itself, counting only live scouts", async () => {
    const scoutId = (n: number) => `bot_${String(n).padStart(26, "0")}`;
    const scout = (n: number, extra: Record<string, unknown> = {}) =>
      ({ scope: "all", key: `bots.bot.${scoutId(n)}`, value: { v: 1, id: scoutId(n), name: `Scout ${n}`, ...extra } });
    // 49 live (two with a `deletedAt` clients read as live), plus one deleted by its record and one by its deleted row: neither counts.
    expect((await put([...Array.from({ length: 47 }, (_, n) => scout(n)), scout(47, { deletedAt: 1 }), scout(48, { deletedAt: "  " })])).status).toBe(200);
    expect((await put([
      scout(90, { deletedAt: "2026-12-01T00:00:00.000Z" }),
      scout(91),
      { scope: "all", key: `bots.deleted.${scoutId(91)}`, value: { v: 1, deletedAt: "2026-12-01T00:00:00.000Z" } },
    ])).status).toBe(200);

    // Two new scouts in one write at 49 (two clients at once): the first takes the last place, the second is refused.
    const raced = await call("PUT", "/attention/account/settings", {
      itemResults: true,
      sentAt: new Date().toISOString(),
      settings: [scout(60), scout(61)],
    });
    expect(raced.body).toMatchObject({ ok: true, written: 1, results: [{ status: "written" }, { status: "rejected", reason: "scouts_limit" }] });

    // At the cap: an older client's new scout gets the sentence, and nothing is stored.
    const refused = await put([scout(62)]);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ ok: false, code: "scouts_limit", error: expect.stringContaining("50 scouts") });
    const keys = raw.prepare("select setting_key from account_settings where setting_key in (?, ?)").all(`bots.bot.${scoutId(61)}` as never, `bots.bot.${scoutId(62)}` as never);
    expect(keys).toEqual([]);

    // Editing a scout, deleting one, and other settings still land at the cap; a delete frees a place.
    expect((await put([scout(3, { name: "Renamed" }), { scope: "all", key: "appearance.theme", value: "dark" }])).status).toBe(200);
    expect((await put([scout(4, { deletedAt: "2026-12-02T00:00:00.000Z" })])).status).toBe(200);
    expect((await put([scout(62)])).status).toBe(200);

    // Back at the cap, neither brings a deleted scout back as a 51st: its record
    // (deleted by `deletedAt` alone) written live again, or removing its deleted row.
    expect((await put([scout(4)])).status).toBe(409);
    expect((await call("DELETE", `/attention/account/settings/all/bots.deleted.${scoutId(91)}`)).status).toBe(409);
  });

  // The account server frees a scout's DAEX Cloud computer on these facts (its `botComputerRelease.ts`):
  // a scout is deleted only by its tombstone, and a home counts unless its scout is deleted by row or record.
  it("answers the directory's scout release check: tombstones, and only live scouts' homes, on DAEX Cloud and by device", async () => {
    const id = (letter: string) => `bot_${letter.repeat(26)}`;
    const home = (instanceId: string) => ({ kind: "cloud", instanceId, deviceId: null, machineKey: `key-${instanceId}`, chosenAt: "2026-12-03T00:00:00.000Z" });
    const tombstone = { v: 1, deletedAt: "2026-12-03T00:00:00.000Z" };
    expect((await put([
      // A rename that raced the delete won the record: the tombstone alone says it is gone.
      { scope: "all", key: `bots.bot.${id("a")}`, value: { v: 1, id: id("a"), name: "Gone" } },
      { scope: "all", key: `bots.deleted.${id("a")}`, value: tombstone },
      { scope: "all", key: `bots.home.${id("a")}`, value: home("i-a") },
      // Deleted by its record only: not a tombstone, and its home doesn't count.
      { scope: "all", key: `bots.bot.${id("b")}`, value: { v: 1, id: id("b"), name: "Half", deletedAt: "2026-12-03T00:00:00.000Z" } },
      { scope: "all", key: `bots.home.${id("b")}`, value: home("i-b") },
      { scope: "all", key: `bots.bot.${id("c")}`, value: { v: 1, id: id("c"), name: "Live" } },
      { scope: "all", key: `bots.home.${id("c")}`, value: home("i-c") },
      { scope: "all", key: `bots.bot.${id("d")}`, value: { v: 1, id: id("d"), name: "Mac" } },
      { scope: "all", key: `bots.home.${id("d")}`, value: { kind: "machine", deviceId: "dev-1", name: "Mac", chosenAt: "2026-12-03T00:00:00.000Z" } },
    ])).status).toBe(200);
    // Another account's tombstone is never this account's answer.
    expect((await put([{ scope: "all", key: `bots.deleted.${id("c")}`, value: tombstone }], OTHER_USER)).status).toBe(200);
    const ask = (body: unknown, auth = "directory-secret", accountKeys: string[] | null = null) => handleDirectoryScoutReleaseFacts(
      new Request("https://relay.test/directory/scouts/release-facts", { method: "POST", headers: { "x-ade-directory-auth": auth }, body: JSON.stringify(body) }),
      env,
      new URL("https://relay.test/directory/scouts/release-facts"),
      (request) => request.headers.get("x-ade-directory-auth") === "directory-secret" ? { ok: true } : { response: new Response(null, { status: 403 }) },
      async (_env, clerkUserId) => accountKeys ?? [clerkUserId],
    );

    const answer = await ask({ accounts: [{ userId: USER, botIds: [id("a"), id("b"), id("c")] }] });
    expect(await answer!.json()).toEqual({ ok: true, accounts: [{
      userId: USER,
      deleted: [id("a")],
      cloudHomes: [{ botId: id("c"), instanceId: "i-c", machineKey: "key-i-c" }],
      machineHomes: [{ botId: id("d"), deviceId: "dev-1" }],
    }] });
    expect((await ask({ accounts: [{ userId: USER, botIds: [id("a")] }] }, "wrong"))!.status).toBe(403);
    expect((await ask({ accounts: [{ userId: USER, botIds: ["bot_not-an-id"] }] }))!.status).toBe(400);
    // An account it can't look up isn't one with no scouts: a computer is deleted on that answer.
    expect((await ask({ accounts: [{ userId: USER, botIds: [id("a")] }] }, "directory-secret", []))!.status).toBe(503);
  });

  it("rejects a key that carries structure and a value that is too large", async () => {
    expect((await put([{ scope: "all", key: "../etc/passwd", value: 1 }])).status).toBe(400);
    expect((await put([{ scope: "all", key: "a b", value: 1 }])).status).toBe(400);
    expect((await put([
      { scope: "all", key: "big.value", value: "x".repeat(20_000) },
    ])).status).toBe(400);
  });

  // `undefined` is not a value. Removing a setting is an explicit DELETE, so a
  // write can never half-mean a delete.
  it("refuses a write with no value rather than treating it as a removal", async () => {
    const result = await put([{ scope: "all", key: "appearance.theme" }]);
    expect(result.status).toBe(400);
  });

  it("reports truncation explicitly rather than leaving the client to guess", async () => {
    const read = await call("GET", "/attention/account/settings");
    expect(read.body).toMatchObject({ ok: true, truncated: false });
  });

  // The page boundary bug: ordering by `updated_at` alone is not a total order,
  // so a page that ended mid-millisecond left every remaining row of that
  // millisecond behind a `updated_at > stamp` cursor forever. One batch write
  // stamps every row identically, so this is the ordinary case, not a rare one.
  it("walks every row exactly once when a whole page shares one updated_at", async () => {
    const stamp = "2031-05-05T05:05:05.000Z";
    const total = MAX_SETTINGS_PER_READ + 5;
    const insert = raw.prepare(`
      insert into account_settings(
        user_id, scope_key, setting_key, value_json, updated_at, changed_at, writer_device_id
      ) values (?, 'all', ?, '1', ?, null, 'device-1')
    `);
    for (let index = 0; index < total; index += 1) {
      insert.run(...([USER, `bulk.${String(index).padStart(5, "0")}`, stamp] as never[]));
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const suffix: string = cursor ? `?since=${cursor}` : "";
      const read = await call("GET", `/attention/account/settings${suffix}`);
      for (const setting of read.body.settings as Array<Record<string, unknown>>) {
        seen.push(setting.key as string);
      }
      cursor = read.body.cursor as string | null;
      if (!read.body.truncated) break;
    }

    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  // A client mid-upgrade still holds a bare ISO stamp. It has to keep working,
  // or the first pull after deploy silently returns the whole account.
  it("still accepts a legacy bare-timestamp cursor", async () => {
    await put([{ scope: "all", key: "appearance.theme", value: "dark" }]);
    const legacy = new Date().toISOString();
    raw.exec("update account_settings set updated_at = '2000-01-01T00:00:00.000Z'");
    const read = await call(
      "GET",
      `/attention/account/settings?since=${encodeURIComponent(legacy)}`,
    );
    expect(read.body.settings).toHaveLength(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces atomic ifRevision CAS on same-millisecond concurrent writes without same-device bypass", async () => {
    vi.useFakeTimers();
    const frozen = "2026-12-03T12:00:00.000Z";
    vi.setSystemTime(new Date(frozen));
    const path = "/attention/account/settings";
    const target = { scope: "all", key: "providerLogins.cloud" };

    // 1. Insert when absent succeeds; a second concurrent insert with `absent` fails with `stale` + current row.
    const created = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      sentAt: frozen,
      settings: [{ ...target, value: { v: 1, enabled: true, inUse: { claude: "k1" }, off: [] }, ifRevision: SETTINGS_REVISION_ABSENT }],
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ ok: true, written: 1, results: [{ status: "written", updatedAt: frozen }] });

    const duplicateCreate = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      sentAt: frozen,
      settings: [{ ...target, value: { v: 1, enabled: false, inUse: {}, off: [] }, ifRevision: SETTINGS_REVISION_ABSENT }],
    });
    expect(duplicateCreate.status).toBe(200);
    expect(duplicateCreate.body).toMatchObject({
      ok: true,
      written: 0,
      results: [{ status: "stale", current: { ...target, updatedAt: frozen, value: { v: 1, enabled: true, inUse: { claude: "k1" }, off: [] } } }],
    });

    // 2. Two concurrent writes at the EXACT same frozen millisecond (both using `ade-web` deviceId):
    // first wins and monotonically advances `updated_at` by +1 ms; second fails with `stale` and receives authoritative current row.
    const first = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      sentAt: frozen,
      settings: [{ ...target, value: { v: 1, enabled: true, inUse: { claude: "k1" }, off: ["claude/work"] }, ifRevision: frozen }],
    });
    const rev1 = "2026-12-03T12:00:00.001Z";
    expect(first.body).toMatchObject({ ok: true, written: 1, updatedAt: rev1, results: [{ status: "written", updatedAt: rev1 }] });

    const second = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      sentAt: frozen,
      settings: [{ ...target, value: { v: 1, enabled: false, inUse: { claude: "k1" }, off: [] }, ifRevision: frozen }],
    });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      ok: true,
      written: 0,
      updatedAt: null,
      results: [{ status: "stale", current: { ...target, updatedAt: rev1, value: { v: 1, enabled: true, inUse: { claude: "k1" }, off: ["claude/work"] } } }],
    });

    // 3. Second writer merges onto `current` and retries with rev1 -> succeeds and preserves both changes.
    const mergedRetry = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      sentAt: frozen,
      settings: [{ ...target, value: { v: 1, enabled: false, inUse: { claude: "k1" }, off: ["claude/work"] }, ifRevision: rev1 }],
    });
    const rev2 = "2026-12-03T12:00:00.002Z";
    expect(mergedRetry.body).toMatchObject({ ok: true, written: 1, updatedAt: rev2, results: [{ status: "written", updatedAt: rev2 }] });

    // 4. Single-item non-itemResults conditional conflict returns 409 stale; malformed revision is 400; multi-item non-itemResults CAS is 400.
    const singleConflict = await call("PUT", path, {
      deviceId: "device-2",
      settings: [{ ...target, value: { v: 1, enabled: true }, ifRevision: rev1 }],
    });
    expect(singleConflict.status).toBe(409);
    expect(singleConflict.body).toMatchObject({ ok: false, code: "stale", current: { updatedAt: rev2, value: { v: 1, enabled: false, off: ["claude/work"] } } });
    expect((await call("PUT", path, { settings: [{ ...target, value: {}, ifRevision: "not-a-timestamp" }] })).status).toBe(400);
    expect((await call("PUT", path, {
      settings: [
        { ...target, value: {}, ifRevision: rev2 },
        { scope: "all", key: "appearance.theme", value: "dark" },
      ],
    })).status).toBe(400);

    // 5. After DELETE (tombstone), old revision fails with `stale`, while `absent` resurrects cleanly.
    expect((await call("DELETE", `${path}/all/${target.key}`)).body).toMatchObject({ ok: true, deleted: true });
    const afterDeleteOldRev = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      settings: [{ ...target, value: { v: 1, enabled: true }, ifRevision: rev2 }],
    });
    expect(afterDeleteOldRev.body).toMatchObject({ ok: true, written: 0, results: [{ status: "stale", current: { deleted: true } }] });
    const resurrected = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      settings: [{ ...target, value: { v: 1, enabled: true, off: [] }, ifRevision: SETTINGS_REVISION_ABSENT }],
    });
    expect(resurrected.body).toMatchObject({ ok: true, written: 1, results: [{ status: "written" }] });

    // 6. Timestamp CAS mismatch on a missing scout key reports `stale`, never `scouts_limit`.
    const missingScoutCas = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      settings: [{ scope: "all", key: "bots.bot.bot_aaaaaaaaaaaaaaaaaaaaaaaaaa", value: { v: 1, name: "Ghost" }, ifRevision: frozen }],
    });
    expect(missingScoutCas.status).toBe(200);
    expect(missingScoutCas.body).toMatchObject({ ok: true, written: 0, results: [{ status: "stale", current: null }] });

    // 7. Account-wide commit-time monotonicity: rewriting key A at frozen T advances the account clock,
    // so a later insert of key B at the same clock T commits AFTER A's cursor and is never hidden from incremental pulls.
    const pullBeforeB = await call("GET", path);
    const cursorBeforeB = pullBeforeB.body.cursor as string;
    const insertB = await call("PUT", path, {
      deviceId: "device-2",
      settings: [{ scope: "all", key: "appearance.theme", value: "dark" }],
    });
    expect(insertB.status).toBe(200);
    const pullAfterB = await call("GET", `${path}?since=${encodeURIComponent(cursorBeforeB)}`);
    expect(pullAfterB.body.settings).toEqual([
      expect.objectContaining({ scope: "all", key: "appearance.theme", value: "dark" }),
    ]);

    // 8. Key-targeted GET (`?scope=all&key=...`) returns only that key and rejects malformed keys with 400.
    const singleKey = await call("GET", `${path}?scope=all&key=${encodeURIComponent(target.key)}`);
    expect(singleKey.status).toBe(200);
    expect(singleKey.body.settings).toEqual([expect.objectContaining({ scope: "all", key: target.key })]);
    expect((await call("GET", `${path}?scope=all&key=../bad`)).status).toBe(400);
  });

  it("stays backwards-compatible with older clients omitting ifRevision while protecting concurrent CAS writers", async () => {
    vi.useFakeTimers();
    const frozen = "2026-12-03T12:00:00.000Z";
    vi.setSystemTime(new Date(frozen));
    const path = "/attention/account/settings";
    const target = { scope: "all", key: "providerLogins.cloud" };

    // Seed initial row at frozen timestamp.
    const seed = await put([{ ...target, value: { v: 1, enabled: true, off: [] } }]);
    expect(seed.status).toBe(200);
    const rev0 = seed.body.updatedAt as string;
    expect(rev0).toBe(frozen);

    // Older desktop client omits `ifRevision` and `itemResults`, writing an exclusion in the exact same millisecond.
    const legacyWrite = await put([{ ...target, value: { v: 1, enabled: true, off: ["legacy/excluded"] } }]);
    expect(legacyWrite.status).toBe(200);
    const rev1 = legacyWrite.body.updatedAt as string;
    expect(rev1).toBe("2026-12-03T12:00:00.001Z");

    // Concurrent new client holding rev0 gets `stale` with the legacy client's row instead of overwriting it.
    const newClientWrite = await call("PUT", path, {
      deviceId: "ade-web",
      itemResults: true,
      sentAt: frozen,
      settings: [{ ...target, value: { v: 1, enabled: false, off: [] }, ifRevision: rev0 }],
    });
    expect(newClientWrite.body).toMatchObject({
      ok: true,
      written: 0,
      results: [{ status: "stale", current: { updatedAt: rev1, value: { v: 1, enabled: true, off: ["legacy/excluded"] } } }],
    });
  });

  it("does not answer routes that are not its own", async () => {
    const url = new URL("https://relay.test/attention/account/snapshot");
    const response = await handleAccountSettingsRoute(
      new Request(url),
      env,
      url,
      USER,
      ["snapshot"],
    );
    expect(response).toBeNull();
  });
});
