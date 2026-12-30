import { describe, expect, it } from "vitest";
import { routeSavedChats } from "../src/cloud/chats";
import { CLOUD_INSTANCE_HEADER, CLOUD_PENDING_EDITS_MAX, type CloudPendingSessionEdits, type CloudChatRow, type CloudSessionRow } from "../src/cloud/contract";
import { routeSessionCopies } from "../src/cloud/sessionCopies";
import { finishOrphanedSessionEdits, routeSessionEdits } from "../src/cloud/sessionEdits";
import type { CloudEnv } from "../src/cloud/store";
import { normalizeSessionLeadConfig } from "../../desktop/src/shared/lead";
import { sqliteD1 } from "./sqliteD1";

const NOW = 1_700_000_000_000;
const DAY_MS = 24 * 60 * 60_000;

function memoryBucket() {
  const store = new Map<string, Uint8Array>();
  const notes = new Map<string, unknown>();
  const bucket = {
    async put(key: string, value: Uint8Array, options?: { customMetadata?: unknown }) { store.set(key, new Uint8Array(value)); notes.set(key, options?.customMetadata); },
    async get(key: string) {
      const bytes = store.get(key);
      return bytes ? { arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) } : null;
    },
    async head(key: string) { return store.has(key) ? { size: store.get(key)!.byteLength, customMetadata: notes.get(key) } : null; },
    async delete(keys: string | string[]) { for (const key of [keys].flat()) store.delete(key); },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return { objects: [...store.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
  return { store, bucket: bucket as unknown as R2Bucket };
}

/** One sleeping computer with a lane, and its saved chats: a chat, its subagent's subagent, a peer, and one in the main checkout. */
async function sleepingComputer() {
  const { DB, exec } = sqliteD1();
  const r2 = memoryBucket();
  const env = { DB, CLOUD_CHATS: r2.bucket, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") } as unknown as CloudEnv;
  exec(
    `insert into cloud_computers (instance_id, user_id, machine_key, lane_id, lane_name, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    "inst1", "user-1", "mk-1", "lane-cloud", "fix login", "Box", "container", 2, 4, 20, 1000, "sleeping", NOW, NOW,
  );
  const save = async (chatId: string, row: Partial<CloudChatRow>, part = 1, key = "mk-1", instanceId = "inst1", now = NOW) => {
    const url = new URL(`https://dir.test/cloud/chats/${key}/${chatId}/parts/${part}`);
    const response = await routeSavedChats(new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId, text: "{}\n", row: { title: chatId, laneId: "lane-cloud", laneName: "fix login", projectKey: "github.com/acme/repo", ...row } }),
    }), url, url.pathname, env, "user-1", now);
    expect(response.status).toBe(200);
  };
  await save("main", {});
  await save("child", { parentChatId: "main", spawnKind: "subagent" });
  await save("grandchild", { parentChatId: "child", spawnKind: "native_subagent" });
  await save("peer", { parentChatId: "main", spawnKind: "peer" });
  await save("stray", { laneId: "lane-primary", laneName: "Primary", laneColor: "#112233" });

  const nudged: string[] = [];
  const call = async (method: string, tail: string, body?: unknown, userId = "user-1", now = NOW + 1000, key = "mk-1") => {
    const url = new URL(`https://dir.test/cloud/chats/${key}/edits${tail}`);
    // Only the computer itself reads its edits and answers for them.
    const headers = method === "GET" || tail ? { [CLOUD_INSTANCE_HEADER]: "inst1" } : undefined;
    const response = await routeSessionEdits(
      new Request(url, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }),
      url.pathname, env, userId, now, undefined, async (computer) => { nudged.push(computer.instance_id); },
    );
    return await response!.json() as Record<string, unknown>;
  };
  const list = async (query = "", userId = "user-1") => {
    const url = new URL(`https://dir.test/cloud/chats${query}`);
    const response = await routeSavedChats(new Request(url), url, url.pathname, env, userId, NOW);
    return (await response.json() as { chats: CloudChatRow[] }).chats;
  };
  const ids = async () => (await list()).map((chat) => chat.chatId).sort();
  const pendingPage = async (after = "") => {
    const url = new URL(`https://dir.test/cloud/chats/mk-1/edits?after=${after}`);
    const response = await routeSessionEdits(new Request(url, { headers: { [CLOUD_INSTANCE_HEADER]: "inst1" } }), url.pathname, env, "user-1", NOW + 1000, undefined, async () => {});
    return await response!.json() as CloudPendingSessionEdits;
  };
  const pending = async () => (await pendingPage()).edits;
  return { env, exec, r2, save, call, list, ids, pending, pendingPage, nudged };
}

/** Runs `step` once, after the next request read the words that wait and before it writes them. */
function betweenReadAndWrite(box: { env: CloudEnv }, step: () => Promise<unknown>) {
  const { DB } = box.env;
  const prepare = DB.prepare.bind(DB);
  DB.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (!sql.includes("select user_id, session_id, title_sealed")) return statement;
    DB.prepare = prepare;
    return { bind: (...values: unknown[]) => ({ all: async () => {
      const read = await statement.bind(...values).all();
      await step();
      return read;
    } }) } as unknown as D1PreparedStatement;
  };
}

describe("changes to a chat whose cloud computer is not awake", () => {
  it("hides a deleted chat with its subagents at once, and undo brings them all back", async () => {
    const box = await sleepingComputer();
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } })).toMatchObject({ sessionIds: ["main"] });
    expect(await box.ids()).toEqual(["peer", "stray"]);
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: ["main"] });
    expect(await box.ids()).toEqual(["child", "grandchild", "main", "peer", "stray"]);
    expect(await box.pending()).toEqual([]);
    // Already back: there is nothing left to undo.
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: [] });
    // Deleted twice, and a size change handed the first to the new computer: one undo takes back both.
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    box.exec("update cloud_session_edits set machine_key = 'mk-2'");
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: ["main"] });
    expect(await box.ids()).toEqual(["child", "grandchild", "main", "peer", "stray"]);
  });

  it("retires a CLI's saved history and abandoned upload only on confirmation, even after the screen was removed", async () => {
    const box = await sleepingComputer();
    box.exec(`insert into cloud_fork_capsules
      (user_id, machine_key, chat_id, instance_id, session_kind, provider, r2_key, pending_r2_key, committed_at, created_at, updated_at)
      values ('user-1', 'mk-1', 'cli-old', 'inst1', 'cli', 'codex', 'committed/', 'pending/', 1, 1, 2),
             ('user-1', 'mk-2', 'cli-old', 'inst2', null, null, 'first/', 'first/', null, 1, 2),
             ('user-1', 'mk-3', 'cli-old', 'inst3', 'chat', 'codex', 'other/', 'new/', 1, 1, 2)`);
    box.exec(`insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, updated_at)
      values ('user-1', 'mk-1', 'cli-old', ?, ?)`, NOW, NOW);
    const parts = ["committed/part/1", "pending/part/1", "first/part/1", "other/part/1", "new/part/1"];
    for (const key of parts) box.r2.store.set(key, new Uint8Array(1));
    const confirm = (updatedAt: number) => box.call("POST", "/applied", { applied: [{ sessionId: "cli-old", updatedAt }] });
    await confirm(NOW - 1);
    expect(parts.map(key => box.r2.store.has(key))).toEqual([true, true, true, true, true]);
    await confirm(NOW);
    expect(parts.map(key => box.r2.store.has(key))).toEqual([false, false, false, true, true]);
    expect((await box.env.DB.prepare("select machine_key from cloud_fork_capsules where chat_id = 'cli-old'").all()).results)
      .toEqual([{ machine_key: "mk-3" }]);
  });

  it("keeps a deleted chat hidden until its computer answers for that exact change, then removes its copies", async () => {
    const box = await sleepingComputer();
    await box.call("POST", "", { sessionIds: ["main"], edit: { title: "Renamed" } });
    const [renamed] = await box.pending();
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } }, "user-1", NOW + 2000);

    // The computer answers for the rename it read before the delete: the delete still waits.
    await box.call("POST", "/applied", { applied: [{ sessionId: "main", updatedAt: renamed!.updatedAt }] });
    // It is told only of the chat; it deletes that chat's subagents itself.
    const waiting = await box.pending();
    expect(waiting).toMatchObject([{ sessionId: "main", deleted: true }]);
    const [deleted] = waiting;

    // The computer has read the delete: an undo is too late, and says so.
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: [] });
    // A size change that left its old computer: the same delete waits there, unread.
    box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, updated_at) values ('user-1', 'mk-left', 'main', ?, ?)", NOW, NOW);
    await box.call("POST", "/applied", { applied: [{ sessionId: "main", updatedAt: deleted!.updatedAt }] });
    expect(await box.pending()).toEqual([]);
    expect(await box.ids()).toEqual(["peer", "stray"]);
    expect([...box.r2.store.keys()].some((key) => /\/(main|child|grandchild)~/.test(key))).toBe(false);
    // This computer deleted it, so an undo stays too late: also for a subagent that took its delete to another computer, and with another change of the chat waiting.
    box.exec("delete from cloud_session_edits");
    box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, undo_with, updated_at) values ('user-1', 'mk-2', 'peer', ?, 'main', ?)", NOW, NOW);
    box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, pinned, updated_at) values ('user-1', 'mk-1', 'main', 1, ?)", NOW);
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: [] });
    expect(await box.ids()).toEqual(["stray"]);
  });

  it("leaves a subagent of another project its own delete, which that project does when it next opens", async () => {
    const box = await sleepingComputer();
    // Another folder of the same repository is a project too, with lanes of its own. The second one is open, so the computer deletes it with the chat.
    await box.save("elsewhere", { parentChatId: "main", spawnKind: "subagent", laneId: "lane-other-folder" });
    await box.save("open", { parentChatId: "main", spawnKind: "subagent", projectKey: "github.com/acme/other", laneId: "lane-other" });
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    const [main, ...others] = await box.pending();
    expect(others).toEqual([]);
    // The computer removes the copies of what it deleted. The chat's own subagent can still have one when it answers.
    for (const id of ["open", "main"]) {
      const url = new URL(`https://dir.test/cloud/chats/mk-1/${id}`);
      expect((await routeSavedChats(new Request(url, { method: "DELETE" }), url, url.pathname, box.env, "user-1", NOW + 1500)).status).toBe(200);
    }
    // The last write fails once, so the computer answers the same again.
    const { prepare } = box.env.DB;
    let failures = 1;
    box.env.DB.prepare = ((sql: string) => {
      if (/^delete from cloud_session_edits .* updated_at = \?$/.test(sql) && failures-- > 0) throw new Error("D1_ERROR");
      return prepare.call(box.env.DB, sql);
    }) as typeof prepare;
    await expect(box.call("POST", "/applied", { applied: [{ sessionId: "main", updatedAt: main!.updatedAt }] })).rejects.toThrow("D1_ERROR");
    expect(await box.ids()).toEqual(["peer", "stray"]);
    // Too late to undo, for the helper too.
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: [] });
    expect(await box.ids()).toEqual(["peer", "stray"]);
    await box.call("POST", "/applied", { applied: [{ sessionId: "main", updatedAt: main!.updatedAt }] });
    const [waiting, ...rest] = await box.pending();
    expect(waiting).toMatchObject({ sessionId: "elsewhere", deleted: true });
    expect(rest).toEqual([]);
    expect([...box.r2.store.keys()].some((key) => key.includes("elsewhere"))).toBe(false);
    // Saved once more before its project did the delete: still in no list.
    await box.save("elsewhere", { parentChatId: "main", spawnKind: "subagent", laneId: "lane-other-folder" });
    expect(await box.ids()).toEqual(["peer", "stray"]);
    await box.call("POST", "/applied", { applied: [{ sessionId: "elsewhere", updatedAt: waiting!.updatedAt }] });
    expect(await box.pending()).toEqual([]);
    expect(await box.ids()).toEqual(["peer", "stray"]);

    // An old computer that stayed after a size change has the same deletes to do. The first answer takes all the copies, by which it would tell.
    const left = "select session_id, deleted_with, taken_at is not null as taken from cloud_session_edits where machine_key = 'mk-2' order by session_id";
    for (const [machineKey, sessionId, parent] of [["mk-1", "main", null], ["mk-2", "main", null], ["mk-2", "elsewhere", "main"], ["mk-2", "open", "main"]] as const) {
      box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, deleted_at, deleted_with, other_project, updated_at) values ('user-1', ?, ?, ?, ?, ?, ?)", machineKey, sessionId, NOW, parent, sessionId === "elsewhere" ? 1 : null, NOW);
    }
    await box.call("POST", "/applied", { applied: [{ sessionId: "main", updatedAt: NOW }] });
    expect((await box.env.DB.prepare(left).all()).results).toEqual([
      { session_id: "elsewhere", deleted_with: null, taken: 0 }, { session_id: "main", deleted_with: null, taken: 1 }, { session_id: "open", deleted_with: "main", taken: 0 },
    ]);
  });

  it("hides and removes the old computer's copies too when the chat's lane moved to a new one", async () => {
    const box = await sleepingComputer();
    box.exec("update cloud_chat_copies set machine_key = 'mk-old'");
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    expect(await box.ids()).toEqual(["peer", "stray"]);
    const [deleted] = await box.pending();
    await box.call("POST", "/applied", { applied: [{ sessionId: "main", updatedAt: deleted!.updatedAt }] });
    expect(await box.ids()).toEqual(["peer", "stray"]);

    // A size change's new computer has saved nothing yet, and an app still names the old one: the new one hears of it.
    const resized = await sleepingComputer();
    resized.exec("update cloud_computers set deleted_at = ?", NOW);
    resized.exec(
      `insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
       values ('inst2', 'user-1', 'mk-2', 'Box', 'container', 4, 8, 20, 1000, 'sleeping', ?, ?)`, NOW, NOW,
    );
    resized.exec("insert into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values ('inst1', 'inst2', 'user-1', ?)", NOW);
    await resized.call("POST", "", { sessionIds: ["peer"], edit: { title: "New name", settled: true } });
    expect((await resized.list()).find((chat) => chat.chatId === "peer")).toMatchObject({ title: "New name", settledAt: new Date(NOW + 1000).toISOString() });
    expect(await resized.call("POST", "", { sessionIds: ["peer"], edit: { deleted: true } })).toMatchObject({ ok: true, sessionIds: ["peer"] });
    expect(await resized.ids()).toEqual(["child", "grandchild", "main", "stray"]);
    const edits = new URL("https://dir.test/cloud/chats/mk-2/edits");
    const waiting = await routeSessionEdits(new Request(edits, { headers: { [CLOUD_INSTANCE_HEADER]: "inst2" } }), edits.pathname, resized.env, "user-1", NOW + 1000, undefined, async () => {});
    expect(await waiting!.json()).toMatchObject({ edits: [{ sessionId: "peer", deleted: true }] });

    // It changed its size again and went. A chat that worked there after that did not go on, whatever its older copy says.
    resized.exec("insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) select 'inst3', user_id, 'mk-3', name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at from cloud_computers where instance_id = 'inst2'");
    resized.exec("insert into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values ('inst2', 'inst3', 'user-1', ?)", NOW + 1);
    resized.exec("update cloud_computers set deleted_at = ? where instance_id = 'inst2'", NOW + 3);
    resized.exec("insert into cloud_chat_copies (user_id, machine_key, chat_id, instance_id, r2_key, last_activity_at, updated_at) select user_id, 'mk-2', chat_id, 'inst2', r2_key, ?, ? from cloud_chat_copies where chat_id = 'main'", NOW + 2, NOW + 2);
    expect(await resized.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } })).toMatchObject({ error: { code: "computer_gone" } });
    expect(await resized.call("POST", "", { sessionIds: ["stray"], edit: { deleted: true } })).toMatchObject({ ok: true });
    // It says nothing of a change from the first computer itself, which the chat did go along with.
    resized.exec("insert into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values ('inst1', 'inst3', 'user-1', ?)", NOW + 1);
    expect(await resized.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } })).toMatchObject({ ok: true, sessionIds: ["main"] });
  });

  it.each([["main", "main"], ["child", "main"]])("hands a waiting delete to the new computer when %s moves there, deleted with %s, so it is not left running", async (moves, deleted) => {
    const box = await sleepingComputer();
    box.exec(
      `insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "inst2", "user-1", "mk-2", "New box", "container", 2, 4, 20, 1000, "running", NOW, NOW,
    );
    // The new computer has a change of its own yet to do.
    box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, pinned, updated_at) values ('user-1', 'mk-2', ?, 1, ?)", moves, NOW + 2000);
    await box.call("POST", "", { sessionIds: [deleted], edit: { deleted: true } });
    // Also one that another computer has to do too.
    box.exec("update cloud_session_edits set handed_to = 'inst9' where machine_key = 'mk-1'");
    const url = new URL(`https://dir.test/cloud/chats/mk-1/${moves}/move`);
    const moved = await routeSavedChats(new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toMachineKey: "mk-2", instanceId: "inst2" }),
    }), url, url.pathname, box.env, "user-1", NOW);
    expect(moved.status).toBe(200);
    // What stays is the old one's to delete still.
    expect((await box.pending()).map((edit) => edit.sessionId)).toEqual(moves === deleted ? [] : [deleted]);
    const edits = new URL("https://dir.test/cloud/chats/mk-2/edits");
    const response = await routeSessionEdits(new Request(edits, { headers: { [CLOUD_INSTANCE_HEADER]: "inst2" } }), edits.pathname, box.env, "user-1", NOW + 1000, undefined, async () => {});
    expect(await response!.json()).toMatchObject({ edits: [{ sessionId: moves, deleted: true }] });
    expect(await box.ids()).toEqual(["peer", "stray"]);
    // Until a computer has read its part, an undo of the chat takes back all that went with it, on both computers.
    box.exec("update cloud_session_edits set taken_at = null");
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: ["main"] });
    expect(await box.ids()).toEqual(["child", "grandchild", "main", "peer", "stray"]);
  });

  it("shows a new title, pin, snooze and settle while asleep and hands them to the computer", async () => {
    const box = await sleepingComputer();
    const until = new Date(NOW + DAY_MS).toISOString();
    await box.call("POST", "", { sessionIds: ["peer"], edit: { title: "New name", pinned: true } });
    await box.call("POST", "", { sessionIds: ["peer"], edit: { snoozedUntil: until, settled: true } });
    expect((await box.list()).find((chat) => chat.chatId === "peer")).toMatchObject({ title: "New name", pinned: true, snoozedUntil: until, settledAt: new Date(NOW + 1000).toISOString() });
    expect(await box.pending()).toMatchObject([{ sessionId: "peer", title: "New name", pinned: true, snoozedUntil: until }]);

    // Older changes to sessions the computer no longer has are never answered for, and never in the way.
    box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, pinned, updated_at) with recursive n(i) as (select 1 union all select i + 1 from n where i < ?) select 'user-1', 'mk-1', 'gone-' || i, 1, i from n", CLOUD_PENDING_EDITS_MAX);
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    const first = await box.pendingPage();
    expect(first.edits).toHaveLength(CLOUD_PENDING_EDITS_MAX);
    // A delete on a page the computer has not read yet can still be undone.
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: false } })).toMatchObject({ sessionIds: ["main"] });
    expect(await box.pendingPage(first.nextCursor!)).toMatchObject({ edits: [{ sessionId: "peer" }], nextCursor: null });
  });

  it("keeps a client's changes through a save by a computer that has yet to do them", async () => {
    const box = await sleepingComputer();
    await box.call("POST", "", { sessionIds: ["peer"], edit: { title: "New name", pinned: true, settled: false } });
    await box.save("peer", { title: "Old name", pinned: false, settledAt: new Date(NOW).toISOString() }, 2);
    const peer = async () => (await box.list()).find((chat) => chat.chatId === "peer");
    expect(await peer()).toMatchObject({ title: "New name", pinned: true, settledAt: null });

    // Settled again since, by the other route: that is the newer word, for the computer and for its next save.
    const url = new URL("https://dir.test/cloud/chats/mk-1/settle");
    await routeSavedChats(new Request(url, { method: "POST", body: JSON.stringify({ chatIds: ["peer"], settled: true }) }), url, url.pathname, box.env, "user-1", NOW + 5000);
    await box.save("peer", { title: "Old name", settledAt: null }, 3);
    const settledAt = new Date(NOW + 5000).toISOString();
    expect(await peer()).toMatchObject({ title: "New name", settledAt });
    expect(await box.pending()).toMatchObject([{ sessionId: "peer", settledAt }]);

    // Two devices at once: the newer unsettle ends before the older settle writes the saved row.
    const { DB } = box.env;
    const prepare = DB.prepare.bind(DB);
    DB.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("update cloud_chat_copies set settled_at")) return statement;
      DB.prepare = prepare;
      return { bind: (...values: unknown[]) => ({ run: async () => {
        await box.call("POST", "", { sessionIds: ["peer"], edit: { settled: false } });
        return await statement.bind(...values).run();
      } }) } as unknown as D1PreparedStatement;
    };
    await box.call("POST", "", { sessionIds: ["peer"], edit: { settled: true } });
    expect(await peer()).toMatchObject({ settledAt: null });
    expect(await box.pending()).toMatchObject([{ sessionId: "peer", settledAt: null }]);
  });

  it("keeps a chat's Workstream Group, and a removal from it, through saves and answers by any computer version", async () => {
    const box = await sleepingComputer();
    const sleepy = { id: "wg-sleepy", name: "Sleepy group", icon: "moon", color: "#336699" };
    const other = { id: "wg-other", name: "Other group" };
    const peer = async () => (await box.list()).find((chat) => chat.chatId === "peer")!;
    const answer = async (extra: object = {}) => {
      const [edit] = await box.pending();
      await box.call("POST", "/applied", { applied: [{ sessionId: "peer", updatedAt: edit!.updatedAt, ...extra }] });
    };

    // A computer that says nothing leaves no key: a client can tell it from "in no group".
    expect(await peer()).not.toHaveProperty("workGroup");
    await box.save("peer", { workGroup: sleepy }, 2);
    expect(await peer()).toMatchObject({ workGroup: sleepy });
    // An older version's save, and a malformed group, are taken and change no group.
    await box.save("peer", {}, 3);
    await box.save("peer", { workGroup: { id: "no spaces allowed", name: "x" } }, 4);
    expect(await peer()).toMatchObject({ workGroup: sleepy });

    // A DAEX Lead stays one at rest too, through an older version's save, until its computer says it is none. The words are sealed.
    const lead = normalizeSessionLeadConfig({ promotedAt: "2023-11-14T17:00:00.000Z", avatar: { color: "#336699", prompt: "a private fox" } })!;
    expect(await peer()).not.toHaveProperty("lead");
    await box.save("peer", { workGroup: sleepy, lead }, 5);
    await box.save("peer", {}, 6);
    expect(await peer()).toMatchObject({ workGroup: sleepy, lead });

    // Nor does an older app settle or snooze it, by either route; the other chats of the request go on, and it can come back.
    const until = new Date(NOW + DAY_MS).toISOString();
    const settle = async (chatIds: string[], key = "mk-1") => {
      const url = new URL(`https://dir.test/cloud/chats/${key}/settle`);
      const response = await routeSavedChats(new Request(url, { method: "POST", body: JSON.stringify({ chatIds, settled: true }) }), url, url.pathname, box.env, "user-1", NOW + 1000);
      return { status: response.status, body: await response.json() };
    };
    expect(await settle(["peer"])).toMatchObject({ status: 403, body: { error: { code: "lead_stays_open" } } });
    expect(await settle(["peer", "stray"])).toMatchObject({ status: 200, body: { chatIds: ["stray"] } });
    expect(await box.call("POST", "", { sessionIds: ["peer"], edit: { settled: true } })).toMatchObject({ error: { code: "lead_stays_open" } });
    expect(await box.call("POST", "", { sessionIds: ["peer", "main"], edit: { snoozedUntil: until } })).toMatchObject({ sessionIds: ["main"] });
    expect((await box.pending()).map((edit) => edit.sessionId)).toEqual(["main"]);
    expect(await box.env.DB.prepare("select settled_at from cloud_chat_copies where chat_id = 'peer'").first()).toEqual({ settled_at: null });
    // A mark from before this rule is not told to any app.
    box.exec("update cloud_chat_copies set settled_at = ? where chat_id = 'peer'", NOW);
    expect(await peer()).toMatchObject({ lead, settledAt: null });
    expect(await box.call("POST", "", { sessionIds: ["peer"], edit: { settled: false } })).toMatchObject({ sessionIds: ["peer"] });
    box.exec("delete from cloud_session_edits");
    // On two computers after a move: the one the edit goes to says whether it is a Lead, not the copy that changed last.
    box.exec("insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('inst2', 'user-1', 'mk-2', 'Box', 'container', 2, 4, 20, 1000, 'sleeping', ?, ?)", NOW, NOW);
    for (const [here, there] of [[lead, null], [null, lead]]) {
      await box.save("moved", { lead: here }, here ? 1 : 2);
      box.exec("delete from cloud_chat_copies where machine_key = 'mk-2'");
      await box.save("moved", { lead: there }, 1, "mk-2", "inst2");
      box.exec("update cloud_chat_copies set updated_at = ? where chat_id = 'moved' and machine_key = 'mk-1'", NOW + 5000);
      const refused = { error: { code: "lead_stays_open" } };
      for (const [key, isLead] of [["mk-1", here], ["mk-2", there]] as const) {
        expect((await settle(["moved"], key)).body).toMatchObject(isLead ? refused : { chatIds: ["moved"] });
        expect(await box.call("POST", "", { sessionIds: ["moved"], edit: { snoozedUntil: until } }, "user-1", NOW + 1000, key))
          .toMatchObject(isLead ? refused : { sessionIds: ["moved"] });
      }
    }
    // Then resized: the newest computer has saved nothing yet, so the one before it speaks, not the first one's copy edited since.
    box.exec("insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at) values ('inst3', 'user-1', 'mk-3', 'Box', 'container', 2, 4, 20, 1000, 'sleeping', ?, ?)", NOW, NOW);
    box.exec("insert into cloud_computer_moves (source_instance_id, target_instance_id, user_id, created_at) values ('inst1', 'inst2', 'user-1', ?), ('inst2', 'inst3', 'user-1', ?)", NOW, NOW + 1);
    box.exec("update cloud_computers set deleted_at = ? where instance_id = 'inst2'", NOW + 1);
    for (const key of ["mk-2", "mk-3"]) {
      expect(await box.call("POST", "", { sessionIds: ["moved"], edit: { settled: true } }, "user-1", NOW + 1000, key)).toMatchObject({ error: { code: "lead_stays_open" } });
    }
    // An app's edit of the old copy decides nothing: the Lead that went along is still one before the new computer saves it.
    const unsettle = new URL("https://dir.test/cloud/chats/mk-2/settle");
    await routeSavedChats(new Request(unsettle, { method: "POST", body: JSON.stringify({ chatIds: ["moved"], settled: false }) }), unsettle, unsettle.pathname, box.env, "user-1", NOW + 500);
    expect(await box.env.DB.prepare("select updated_at from cloud_chat_copies where chat_id = 'moved' and machine_key = 'mk-2'").first()).toEqual({ updated_at: NOW + 500 });
    expect(await box.call("POST", "", { sessionIds: ["moved"], edit: { snoozedUntil: until } }, "user-1", NOW + 1000, "mk-3")).toMatchObject({ error: { code: "lead_stays_open" } });
    box.exec("update cloud_computers set deleted_at = null where instance_id = 'inst2'");
    // Nor between two copies that no move links: the one its computer saved last says it.
    box.exec("update cloud_chat_copies set updated_at = ? where chat_id = 'moved' and machine_key = 'mk-1'", NOW + 9000);
    await box.save("moved", { lead }, 1, "mk-2", "inst2", NOW + 10);
    expect((await settle(["moved"], "mk-9")).body).toMatchObject({ error: { code: "lead_stays_open" } });
    // The old computer stayed, and the chat was made a Lead on it after the move, with no new work: that says nothing of the new one's chat.
    await box.save("moved", { lead: { ...lead, promotedAt: new Date(NOW + 500).toISOString() } }, 1, "mk-2", "inst2");
    box.exec("delete from cloud_chat_copies where chat_id = 'moved' and machine_key = 'mk-1'");
    expect((await settle(["moved"], "mk-2")).body).toMatchObject({ error: { code: "lead_stays_open" } });
    expect(await box.call("POST", "", { sessionIds: ["moved"], edit: { settled: true } }, "user-1", NOW + 1000, "mk-3")).toMatchObject({ sessionIds: ["moved"] });
    box.exec("delete from cloud_computer_moves");
    box.exec("delete from cloud_session_edits");
    box.exec("delete from cloud_chat_copies where chat_id = 'moved'");
    box.exec("delete from cloud_computers where machine_key in ('mk-2', 'mk-3')");

    expect(JSON.stringify((await box.env.DB.prepare("select * from cloud_chat_copies").all()).results)).not.toContain("private fox");
    // The newest part again with the same text (its answer was lost) still brings a newer row; an older part brings nothing.
    // Null: the chat reports to nobody now; from an older computer, which doesn't say that it knows, it says nothing.
    await box.save("peer", { lead, parentChatId: null, spawnKind: null }, 7);
    expect(await peer()).toMatchObject({ lead, parentChatId: "main", spawnKind: "peer" });
    await box.save("peer", { lead: null, parentChatId: null, spawnKind: null, parentKnown: true }, 7);
    await box.save("peer", { lead, parentChatId: "main" }, 6);
    expect(await peer()).toMatchObject({ workGroup: sleepy, lead: null });
    expect((await peer()).parentChatId ?? null).toBeNull();

    // Ungrouped at rest: a save from before the computer did it never brings the group back.
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: null } });
    await box.save("peer", { workGroup: sleepy }, 8);
    expect(await peer()).toMatchObject({ workGroup: null });
    expect(await box.pending()).toMatchObject([{ sessionId: "peer", workGroup: null }]);
    const words = async () => (await box.env.DB.prepare("select title_sealed from cloud_session_edits").first<{ title_sealed: string }>())!.title_sealed;
    const ungrouped = await words();
    await answer({ workGroup: true });
    expect(await box.pending()).toEqual([]);
    await box.save("peer", {}, 9);
    expect(await peer()).toMatchObject({ workGroup: null });

    // A name and a group from two devices both stay. An older computer did only the name: the group waits for its update.
    // The name lands after the group's request read the words that wait, and before it wrote them.
    await box.call("POST", "", { sessionIds: ["peer"], edit: { title: "Older name" } });
    // The same from two computers, put together after a size change.
    box.exec("update cloud_session_edits set title_sealed = ?", `${ungrouped}\n${await words()}`);
    expect(await box.pending()).toMatchObject([{ title: "Older name", workGroup: null }]);
    betweenReadAndWrite(box, () => box.call("POST", "", { sessionIds: ["peer"], edit: { title: "New name" } }));
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: other } });
    expect(await box.pending()).toMatchObject([{ title: "New name", workGroup: other }]);
    await answer();
    const [left] = await box.pending();
    expect(left).toMatchObject({ sessionId: "peer", workGroup: other });
    expect(left).not.toHaveProperty("title");
    await box.save("peer", { title: "New name" }, 10);
    expect(await peer()).toMatchObject({ title: "New name", workGroup: other });
    await answer({ workGroup: true });
    expect(await box.pending()).toEqual([]);

    for (const workGroup of ["wg-x", {}, { id: "wg-x" }, { id: "../x", name: "x" }, { id: "a".repeat(200), name: "x" }]) {
      expect(await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup } })).toMatchObject({ error: { code: "bad_request" } });
    }
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: { id: "wg-x", name: "n".repeat(5000), icon: "i".repeat(5000), color: "url(x)" } } });
    expect((await peer()).workGroup).toEqual({ id: "wg-x", name: "n".repeat(80) });

    // A group's name is the person's own words: sealed in both tables.
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: sleepy } });
    for (const table of ["cloud_chat_copies", "cloud_session_edits"]) {
      const { results } = await box.env.DB.prepare(`select * from ${table}`).all();
      expect(results.length).toBeGreaterThan(0);
      expect(JSON.stringify(results)).not.toMatch(/Sleepy|wg-sleepy/);
    }
  });

  it("never makes a Workstream Group change again: not one its computer finished, nor one that waits on an older computer past the chat's next use", async () => {
    const box = await sleepingComputer();
    const old = { id: "wg-old", name: "Old group" };
    const peer = async () => (await box.list()).find((chat) => chat.chatId === "peer")!;
    const at = (ms: number) => new Date(NOW + ms).toISOString();

    // The computer finishes the group while a rename that read it is on its way: the rename brings nothing back.
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: old } });
    const [first] = await box.pending();
    betweenReadAndWrite(box, () => box.call("POST", "/applied", { applied: [{ sessionId: "peer", updatedAt: first!.updatedAt, workGroup: true }] }));
    await box.call("POST", "", { sessionIds: ["peer"], edit: { title: "New name" } });
    const [rename] = await box.pending();
    expect(rename).toMatchObject({ title: "New name" });
    expect(rename).not.toHaveProperty("workGroup");

    // A computer that does groups has yet to do this one: the chat's use ends nothing.
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: old } }, "user-1", NOW + 2000);
    await box.save("peer", { workGroup: null, lastActivityAt: at(60_000) }, 2);
    expect(await peer()).toMatchObject({ workGroup: old });
    // An older one can't. Its save from before the edit leaves the edit waiting; one after the chat's next use ends the group alone.
    await box.save("peer", { lastActivityAt: at(1000) }, 3);
    expect(await box.pending()).toMatchObject([{ title: "New name", workGroup: old }]);
    await box.save("peer", { lastActivityAt: at(60_000) }, 4);
    const [left] = await box.pending();
    expect(left).toMatchObject({ title: "New name" });
    expect(left).not.toHaveProperty("workGroup");
    expect(await peer()).not.toHaveProperty("workGroup");
    // Nor does its answer, on its way at that save, bring the group back.
    await box.call("POST", "", { sessionIds: ["peer"], edit: { workGroup: old } }, "user-1", NOW + 70_000);
    const [both] = await box.pending();
    betweenReadAndWrite(box, () => box.save("peer", { lastActivityAt: at(80_000) }, 5));
    await box.call("POST", "/applied", { applied: [{ sessionId: "peer", updatedAt: both!.updatedAt }] });
    expect(await box.pending()).toEqual([]);
    // Updated, it says what the person chose there since.
    await box.save("peer", { workGroup: { id: "wg-new", name: "New group" }, lastActivityAt: at(80_000) }, 6);
    expect(await peer()).toMatchObject({ workGroup: { id: "wg-new" } });
  });

  it("ends a delete an older computer never does once the chat is used there again, never one a current computer will do", async () => {
    const later = { lastActivityAt: new Date(NOW + DAY_MS).toISOString() };
    for (const [features, shown] of [["", ["child", "grandchild", "main", "peer", "stray"]], ["session_edits", ["peer", "stray"]]] as const) {
      const box = await sleepingComputer();
      box.exec("update cloud_computers set ade_version_at = ?, ade_features = ?", NOW, features);
      await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
      await box.save("main", { lastActivityAt: new Date(NOW).toISOString() }, 2);
      expect(await box.ids()).toEqual(["peer", "stray"]);
      await box.save("main", later, 3);
      expect(await box.ids()).toEqual(shown);
    }
  });

  it("is only the owner's to change", async () => {
    const box = await sleepingComputer();
    expect(await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true, permanent: true } }, "user-2")).toMatchObject({ sessionIds: [] });
    expect(await box.call("GET", "", undefined, "user-2")).toMatchObject({ error: { code: "not_found" } });
    expect(await box.ids()).toContain("main");
    expect(box.nudged).toEqual([]);
  });

  it("deletes the saved copy itself when the computer is gone, and finishes a delete it never got to", async () => {
    const box = await sleepingComputer();
    // A subagent on a second computer, which stays: its saved copy says where it lives, also for what it borrowed.
    await box.save("helper", { parentChatId: "peer", spawnKind: "subagent" });
    await box.save("aide", { parentChatId: "main", spawnKind: "subagent", laneId: "lane-aide" });
    box.exec(
      `insert into cloud_computers (instance_id, user_id, machine_key, name, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
       values ('inst2', 'user-1', 'mk-2', 'Other box', 'container', 2, 4, 20, 1000, 'sleeping', ?, ?)`, NOW, NOW,
    );
    box.exec("update cloud_chat_copies set machine_key = 'mk-2', instance_id = 'inst2' where chat_id in ('helper', 'aide')");
    // And one on the person's own machine, where its lane went, with a native subagent of its own.
    for (const parentChatId of ["main", "peer"]) await box.save(`mac-${parentChatId}`, { parentChatId, spawnKind: "subagent", laneId: "lane-mac" });
    await box.save("mac-native", { parentChatId: "mac-main", spawnKind: "native_subagent", laneId: "lane-mac" });
    box.exec("update cloud_chat_copies set machine_key = 'mk-mac', instance_id = null where chat_id like 'mac-%'");
    const onMac = ["mac-main", "mac-native", "mac-peer"];
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    expect(await box.ids()).toEqual(["aide", "helper", ...onMac, "peer", "stray"]);
    box.exec("update cloud_computers set deleted_at = ?, status = 'deleted' where instance_id = 'inst1'", NOW + 2 * DAY_MS);
    // A computer being replaced has its key back within a day of its deletion: nothing is final before that, however old the edit.
    expect(await finishOrphanedSessionEdits(box.env, NOW + 2 * DAY_MS + 1000)).toBe(0);
    expect(await finishOrphanedSessionEdits(box.env, NOW + 4 * DAY_MS)).toBe(1);
    expect(await box.ids()).toEqual(["aide", "helper", ...onMac, "peer", "stray"]);

    // Nothing could bring this one back, so a client that didn't say so is refused.
    expect(await box.call("POST", "", { sessionIds: ["peer"], edit: { deleted: true } })).toMatchObject({ error: { code: "computer_gone" } });
    expect(await box.ids()).toEqual(["aide", "helper", ...onMac, "peer", "stray"]);
    expect(await box.call("POST", "", { sessionIds: ["peer"], edit: { deleted: true, permanent: true } })).toMatchObject({ sessionIds: ["peer"] });
    expect(await box.ids()).toEqual(["aide", "helper", ...onMac, "stray"]);
    expect(box.r2.store.size).toBe(6);
    // Deleted itself, the one there takes what is saved with it.
    await box.call("POST", "", { sessionIds: ["mac-main"], edit: { deleted: true, permanent: true } });
    expect(await box.ids()).toEqual(["aide", "helper", "mac-peer", "stray"]);
  });

  it("lists a chat from the main checkout under the computer's one lane, for that lane's filter too", async () => {
    const box = await sleepingComputer();
    expect((await box.list("?lane=lane-cloud")).map((chat) => chat.chatId)).toContain("stray");
    expect((await box.list()).find((chat) => chat.chatId === "stray")).toMatchObject({ laneId: "lane-cloud", laneName: "fix login", laneColor: null });
  });

  it("round-trips spawnKind, chatSessionId and the Workstream Group on saved CLI and shell copies without refusing invalid values", async () => {
    const box = await sleepingComputer();
    const putSession = async (sessionId: string, row: Record<string, unknown>) => {
      const url = new URL(`https://dir.test/cloud/sessions/mk-1/${sessionId}`);
      const response = await routeSessionCopies(new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instanceId: "inst1",
          format: "text",
          text: "output line\n",
          lineCount: 1,
          row: {
            laneId: "lane-cloud",
            laneName: "fix login",
            projectKey: "github.com/acme/repo",
            projectId: "proj-1",
            status: "exited",
            lastActivityAt: new Date(NOW).toISOString(),
            ...row,
          },
        }),
      }), url, url.pathname, box.env, "user-1", NOW);
      expect(response.status).toBe(200);
    };

    await putSession("cli-current", { kind: "cli", toolType: "claude", cliHistoryRevision: "a".repeat(32) });
    await putSession("cli-sub-1", {
      kind: "cli",
      cliHistoryRevision: "1".repeat(32),
      cliRoute: { credentialId: "default", inheritedUnattended: true, extra: "ignored" },
      title: "impl:fix",
      toolType: "codex",
      parentChatId: "main",
      spawnKind: "subagent",
      workGroup: { id: "wg-1", name: "Group" },
      startedAt: "2026-07-01T00:00:00.000Z",
      statusNote: "Reading",
    });
    // An older version saves it again without the route, group, start or note.
    await putSession("cli-sub-1", { kind: "cli", title: "impl:fix", toolType: "codex", parentChatId: "main", spawnKind: "subagent" });
    // A newer one says there is no note any more.
    const noted = { kind: "shell", title: "Noted", toolType: null, parentChatId: null };
    await putSession("shell-note-cleared", { ...noted, statusNote: "Reading" });
    await putSession("shell-note-cleared", { ...noted, statusNote: null });
    await putSession("shell-attached-1", {
      kind: "shell",
      title: "Shell",
      toolType: null,
      parentChatId: null,
      chatSessionId: "remote:dev-1:main",
      spawnKind: "invalid-kind",
    });
    await putSession("shell-bad-chat-id", {
      kind: "shell",
      title: "Shell 2",
      toolType: null,
      parentChatId: null,
      chatSessionId: "bad/id with spaces",
    });
    await putSession("shell-too-long-chat-id", {
      kind: "shell",
      title: "Shell 3",
      toolType: null,
      parentChatId: null,
      chatSessionId: "a".repeat(161),
    });

    const listUrl = new URL("https://dir.test/cloud/sessions?machine=mk-1");
    const listResponse = await routeSessionCopies(new Request(listUrl), listUrl, listUrl.pathname, box.env, "user-1", NOW);
    expect(listResponse.status).toBe(200);
    const { sessions } = await listResponse.json() as { sessions: CloudSessionRow[] };
    const byId = new Map(sessions.map((entry) => [entry.sessionId, entry]));

    expect(byId.get("cli-current")?.cliHistoryRevision).toBe("a".repeat(32));
    expect(byId.get("cli-sub-1")?.cliHistoryRevision).toBeUndefined();
    expect(byId.get("cli-sub-1")?.cliRoute).toEqual({ credentialId: "default", inheritedUnattended: true });
    expect(byId.get("cli-sub-1")).toMatchObject({
      kind: "cli",
      parentChatId: "main",
      spawnKind: "subagent",
      workGroup: { id: "wg-1", name: "Group" },
      startedAt: "2026-07-01T00:00:00.000Z",
      statusNote: "Reading",
    });
    expect(byId.get("shell-note-cleared")).not.toHaveProperty("statusNote");
    expect(byId.get("shell-attached-1")).not.toHaveProperty("workGroup");
    expect(byId.get("cli-sub-1")?.chatSessionId).toBeUndefined();
    expect(byId.get("shell-attached-1")).toMatchObject({
      kind: "shell",
      chatSessionId: "remote:dev-1:main",
    });
    expect(byId.get("shell-attached-1")?.spawnKind).toBeUndefined();
    expect(byId.get("shell-bad-chat-id")?.chatSessionId).toBeUndefined();
    expect(byId.get("shell-too-long-chat-id")?.chatSessionId).toBeUndefined();

    // Deleting the parent chat cascades to its CLI subagent copy so it stays hidden.
    await box.call("POST", "", { sessionIds: ["main"], edit: { deleted: true } });
    const afterDeleteRes = await routeSessionCopies(new Request(listUrl), listUrl, listUrl.pathname, box.env, "user-1", NOW + 2000);
    const afterDelete = await afterDeleteRes.json() as { sessions: CloudSessionRow[] };
    expect(afterDelete.sessions.map((entry) => entry.sessionId)).not.toContain("cli-sub-1");

    // Its lane goes to the person's own machine, which reads no edits: none is handed to it.
    box.exec("insert into machines (user_id, machine_key, name, last_seen_at, created_at) values ('user-1', 'mk-mac', 'Mac', ?, ?)", NOW, NOW);
    box.exec("update cloud_computers set deleted_at = ? where instance_id = 'inst1'", NOW);
    box.exec("delete from cloud_session_edits");
    box.exec("insert into cloud_session_edits (user_id, machine_key, session_id, pinned, updated_at) values ('user-1', 'mk-1', 'cli-sub-1', 1, ?)", NOW);
    const move = new URL("https://dir.test/cloud/sessions/mk-1/cli-sub-1/move");
    const moved = await routeSessionCopies(new Request(move, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ toMachineKey: "mk-mac" }) }), move, move.pathname, box.env, "user-1", NOW + 3000);
    expect([moved.status, await moved.json()]).toEqual([200, { moved: true }]);
    expect((await box.env.DB.prepare("select machine_key from cloud_session_edits").all()).results).toEqual([{ machine_key: "mk-1" }]);
  });
});
