import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudSavedChatRowInput } from "../../../../desktop/src/shared/cloudSavedChats";
import { normalizeSessionLeadConfig } from "../../../../desktop/src/shared/lead";
import { createCloudChatUploader, savedSessionEditedAt } from "./cloudChatUploader";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the saved copy of a cloud chat", () => {
  it("gets a title or a setting changed after the last turn, with no new transcript text, before the computer sleeps", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const sessionId = "chat-1";
    fs.writeFileSync(path.join(transcripts, `${sessionId}.jsonl`), `${JSON.stringify({ sessionId, timestamp: "2026-11-18T00:00:00.000Z", event: { type: "user_message", text: "hi" } })}\n`);

    let title = "";
    let settings: CloudSavedChatRowInput["settings"] = { reasoningEffort: "high" };
    let workGroup: CloudSavedChatRowInput["workGroup"] = null;
    let lead: CloudSavedChatRowInput["lead"] = null;
    const puts: Array<{ url: string; text: string; title: string | null; settings?: unknown; workGroup?: unknown; lead?: unknown }> = [];
    let duringPut: (() => void) | null = null;
    let machineKey = "machine1";
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => machineKey,
      readChatRow: async () => ({ title, laneId: "lane1", laneName: "lane", status: "idle", settings, workGroup, lead } as CloudSavedChatRowInput),
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; row: { title: string | null; settings?: unknown; workGroup?: unknown; lead?: unknown } };
        puts.push({ url, text: body.text, title: body.row.title, settings: body.row.settings, workGroup: body.row.workGroup, lead: body.row.lead });
        duringPut?.();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });

    uploader.noteTurnEnded(sessionId, "completed");
    await uploader.uploadPending(5_000);
    expect(puts.map((put) => put.title)).toEqual([""]);

    // The name arrives after the turn ended; the transcript does not grow.
    title = "Ready Reply Check";
    uploader.noteRowChanged(sessionId);
    await uploader.uploadPending(5_000);

    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({ text: "", title: "Ready Reply Check" });
    expect(puts[1]!.url).toMatch(/\/parts\/2$/);

    // A thinking level picked with nothing sent: no signal, found at the next rest save.
    settings = { reasoningEffort: "xhigh" };
    await uploader.uploadPending(5_000);
    expect(puts).toHaveLength(3);
    expect(puts[2]).toMatchObject({ text: "", settings: { reasoningEffort: "xhigh" } });
    expect(puts[2]!.url).toMatch(/\/parts\/3$/);
    // The same settings again send nothing; settings that went away are an unread summary, not a change.
    await uploader.uploadPending(5_000);
    settings = null;
    await uploader.uploadPending(5_000);
    expect(puts).toHaveLength(3);

    // A second rename while the save of the first is on its way: it is sent next, not lost with that save.
    duringPut = () => {
      duringPut = null;
      title = "Newest name";
      uploader.noteRowChanged(sessionId);
    };
    title = "Newer name";
    uploader.noteRowChanged(sessionId);
    await uploader.uploadPending(5_000);
    await uploader.uploadPending(5_000);
    expect(puts.slice(3).map((put) => put.title)).toEqual(["Newer name", "Newest name"]);

    // Put in a Workstream Group, then taken out of it, with nothing sent: each reaches the copy once.
    for (const next of [{ id: "wg-1", name: "Group" }, null]) {
      workGroup = next;
      await uploader.uploadPending(5_000);
      await uploader.uploadPending(5_000);
    }
    expect(puts.slice(5).map((put) => put.workGroup)).toEqual([{ id: "wg-1", name: "Group" }, null]);

    // Awake, a group change is sent when it is made; any other write to the row sends nothing.
    uploader.noteFiling(sessionId, { workGroup: null });
    workGroup = { id: "wg-2", name: "Other" };
    uploader.noteFiling(sessionId, { workGroup });
    await vi.waitFor(() => expect(puts.slice(7).map((put) => put.workGroup)).toEqual([workGroup]));

    // Made a DAEX Lead while awake, then demoted at the rest: the copy that shows while the computer sleeps has both.
    lead = normalizeSessionLeadConfig({ promotedAt: "2026-12-25T17:00:00.000Z", avatar: { color: "#336699" } })!;
    uploader.noteFiling(sessionId, { workGroup, lead });
    await vi.waitFor(() => expect(puts.slice(8).map((put) => put.lead)).toEqual([lead]));
    uploader.noteFiling(sessionId, { workGroup, lead });
    await uploader.uploadPending(5_000);
    expect(puts).toHaveLength(9);
    const made = lead;
    lead = null;
    await uploader.uploadPending(5_000);
    await uploader.uploadPending(5_000);
    expect(puts.slice(8).map((put) => put.lead)).toEqual([made, null]);

    // A size change made a new computer of this one, and another chat was the first to work there. This chat keeps the
    // copy it has under the old key until it changes: a new Lead is then saved whole under the new one.
    machineKey = "machine2";
    expect(uploader.savedChats()).toEqual([]);
    fs.copyFileSync(path.join(transcripts, `${sessionId}.jsonl`), path.join(transcripts, "chat-2.jsonl"));
    uploader.noteTurnEnded("chat-2", "completed");
    await uploader.uploadPending(5_000);
    expect(puts.slice(10).map((put) => put.url)).toEqual([expect.stringMatching(/machine2\/chat-2\/parts\/1$/)]);
    lead = made;
    uploader.noteFiling(sessionId, { workGroup, lead });
    await uploader.uploadPending(5_000);
    const moved = puts.slice(11).filter((put) => put.url.includes(`/${sessionId}/`));
    expect(moved).toEqual([expect.objectContaining({ lead: made, text: expect.stringContaining("hi") })]);
    expect(moved[0]!.url).toMatch(/machine2\/chat-1\/parts\/1$/);

    // Restored on another computer from a copy that is a Lead's: a demotion before its first turn is sent.
    await uploader.adoptRestored(sessionId, 4, "lane1", { workGroup, lead });
    const before = puts.length;
    uploader.noteFiling(sessionId, { workGroup, lead });
    lead = null;
    uploader.noteFiling(sessionId, { workGroup, lead });
    await vi.waitFor(() => expect(puts.slice(before).map((put) => put.lead)).toEqual([null]));
    uploader.dispose();
  });

  it("exists before the computer rests when the chat's first turn never ended (it waits on an approval)", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const sessionId = "chat-1";
    const sent: string[] = [];
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => ({ title: "t", laneId: "lane1", laneName: "lane", status: "waiting" } as CloudSavedChatRowInput),
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (_url: string, init?: RequestInit) => {
        sent.push((JSON.parse(String(init?.body ?? "{}")) as { text: string }).text);
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    uploader.noteTurnStarted(sessionId);
    fs.writeFileSync(path.join(transcripts, `${sessionId}.jsonl`), `${JSON.stringify({ sessionId, timestamp: "2026-12-03T00:00:00.000Z", event: { type: "approval_request", itemId: "a1" } })}\n`);
    expect(await uploader.uploadPending(5_000)).toMatchObject({ uploaded: 1, remaining: 0 });
    expect(sent.join("")).toContain("approval_request");
    uploader.dispose();
  });

  it("starts over after the transcript was rewritten in place, also when the new file is longer than what was sent", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const sessionId = "chat-1";
    const file = path.join(transcripts, `${sessionId}.jsonl`);
    const line = (text: string) => `${JSON.stringify({ sessionId, timestamp: "2026-12-26T00:00:00.000Z", event: { type: "text", text } })}\n`;
    fs.writeFileSync(file, line("progress".repeat(40)));
    let copy = "";
    let generation = 1;
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      historyGeneration: () => generation,
      readChatRow: async () => ({ title: "Chat", laneId: "lane1", laneName: "lane", status: "idle" } as CloudSavedChatRowInput),
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (_url: string, init?: RequestInit) => {
        copy = init?.method === "DELETE" ? "" : copy + (JSON.parse(String(init?.body)) as { text: string }).text;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    });
    uploader.noteTurnEnded(sessionId, "completed");
    await uploader.uploadPending(5_000);

    const rewritten = line("one") + line("two".repeat(60)) + line("three".repeat(60));
    fs.writeFileSync(file, rewritten);
    generation = 2;
    await uploader.uploadPending(5_000);
    expect(copy).toBe(rewritten);
  });

  it("sends a line written after the turn ended (a diff summary, a notice) before the computer rests, and counts it until it is sent", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const sessionId = "chat-1";
    const file = path.join(transcripts, `${sessionId}.jsonl`);
    const line = (event: unknown) => `${JSON.stringify({ sessionId, timestamp: "2026-11-26T00:00:00.000Z", event })}\n`;
    fs.writeFileSync(file, line({ type: "user_message", text: "hi" }) + line({ type: "done", turnId: "t1", status: "completed" }));

    let failPuts = false;
    const sent: string[] = [];
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => ({ title: "t", laneId: "lane1", laneName: "lane", status: "idle" } as CloudSavedChatRowInput),
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (_url: string, init?: RequestInit) => {
        if (failPuts) return new Response("{}", { status: 503 });
        sent.push((JSON.parse(String(init?.body ?? "{}")) as { text: string }).text);
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    uploader.noteTurnEnded(sessionId, "completed");
    await uploader.uploadPending(5_000);
    expect(sent.join("")).toContain("user_message");

    // The diff summary lands after `done`; nothing marks the chat.
    fs.appendFileSync(file, line({ type: "turn_diff_summary", turnId: "t1", files: [{ path: "a.ts" }] }));
    failPuts = true;
    expect(await uploader.uploadPending(5_000)).toMatchObject({ remaining: 1, timedOut: false });

    failPuts = false;
    expect(await uploader.uploadPending(5_000)).toMatchObject({ uploaded: 1, remaining: 0 });
    expect(sent.join("")).toContain("turn_diff_summary");

    // Nothing new: nothing sent.
    const before = sent.length;
    expect(await uploader.uploadPending(5_000)).toMatchObject({ remaining: 0 });
    expect(sent).toHaveLength(before);
    uploader.dispose();
  });

  it("takes a settle or unsettle a client made while it rested into its chat, and sends its own settle instead of clearing the account's", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const sessionId = "chat-1";
    fs.writeFileSync(
      path.join(transcripts, `${sessionId}.jsonl`),
      `${JSON.stringify({ sessionId, timestamp: "2026-12-03T09:00:00.000Z", event: { type: "user_message", text: "hi" } })}\n`,
    );

    // The account copy's settle, and this computer's local session (which never saw it).
    let accountSettle: string | null = null;
    let localSettle: string | null = null;
    const applied: Array<{ sessionId: string; settledAt: string | null }> = [];
    const puts: Array<{ text: string; settledAt: string | null | undefined }> = [];
    const listUrls: string[] = [];
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => ({
        title: "t", laneId: "lane1", laneName: "lane", status: "idle", settledAt: localSettle,
      } as CloudSavedChatRowInput),
      applySavedSettle: async (chatId, settledAt) => {
        applied.push({ sessionId: chatId, settledAt });
        if (settledAt === localSettle) return false;
        localSettle = settledAt;
        return true;
      },
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (url: string, init?: RequestInit) => {
        if (new URL(String(url)).pathname === "/cloud/chats") {
          listUrls.push(String(url));
          return new Response(JSON.stringify({
            chats: [{ chatId: sessionId, settledAt: accountSettle }],
            nextCursor: null,
          }), { status: 200 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { text: string; row: { settledAt?: string | null } };
        puts.push({ text: body.text, settledAt: body.row.settledAt });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    // The copy exists from before the rest, with no settle on this computer.
    uploader.noteTurnEnded(sessionId, "completed");
    await uploader.uploadPending(5_000);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.settledAt).toBeNull();

    // While it rested, a client settled the chat on the account.
    accountSettle = "2026-12-03T10:00:00.000Z";
    expect(await uploader.applySavedChanges()).toBe(1);
    expect(listUrls[0]).toContain("machine=machine1");
    expect(applied).toEqual([{ sessionId, settledAt: "2026-12-03T10:00:00.000Z" }]);

    // The next save sends the settle with the row; it must not clear what the client chose.
    fs.appendFileSync(
      path.join(transcripts, `${sessionId}.jsonl`),
      `${JSON.stringify({ sessionId, timestamp: "2026-12-03T11:00:00.000Z", event: { type: "user_message", text: "more" } })}\n`,
    );
    await uploader.uploadPending(5_000);
    expect(puts).toHaveLength(2);
    expect(puts[1]?.settledAt).toBe("2026-12-03T10:00:00.000Z");

    // The pass runs again while the computer is on: a later unsettle made here stands.
    localSettle = null;
    expect(await uploader.applySavedChanges()).toBe(0);
    await uploader.uploadPending(5_000);
    expect(puts.at(-1)?.settledAt).toBeNull();
    localSettle = accountSettle;
    await uploader.uploadPending(5_000);
    expect(puts.at(-1)?.settledAt).toBe(accountSettle);

    // An unsettle made while it rested comes back the same way.
    accountSettle = null;
    expect(await uploader.applySavedChanges()).toBe(1);
    expect(localSettle).toBeNull();
    uploader.dispose();
  });

  it("does not clear a settled chat on the first boot of a copy saved before rows carried a settle", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const sessionId = "chat-1";
    fs.writeFileSync(
      path.join(transcripts, `${sessionId}.jsonl`),
      `${JSON.stringify({ sessionId, timestamp: "2026-12-03T09:00:00.000Z", event: { type: "user_message", text: "hi" } })}\n`,
    );
    // The copy predates settles: its entry has no `settledAt`, and migration
    // 0104 leaves the account row's `settled_at` null. The local session is
    // settled, and the account's null must not read as a client's unsettle.
    const adeDir = path.join(root, ".ade");
    fs.mkdirSync(path.join(adeDir, "cloud"), { recursive: true });
    fs.writeFileSync(path.join(adeDir, "cloud", "saved-chats.json"), JSON.stringify({
      v: 1,
      machineKey: "machine1",
      chats: { [sessionId]: { offset: 0, seq: 1, dirty: false, laneId: "lane1" } },
      deletes: [],
    }));
    const applied: Array<{ sessionId: string; settledAt: string | null }> = [];
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir,
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => ({
        title: "t", laneId: "lane1", laneName: "lane", status: "idle", settledAt: "2026-12-01T09:00:00.000Z",
      } as CloudSavedChatRowInput),
      applySavedSettle: async (chatId, settledAt) => {
        applied.push({ sessionId: chatId, settledAt });
        return true;
      },
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async () => new Response(JSON.stringify({
        chats: [{ chatId: sessionId, settledAt: null }],
        nextCursor: null,
      }), { status: 200 })) as typeof fetch,
    });

    expect(await uploader.applySavedChanges()).toBe(0);
    expect(applied).toEqual([]);

    // An explicit settle on the account is unambiguous: it is applied.
    const settledUploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, "other"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => ({ title: "t", laneId: "lane1", laneName: "lane", status: "idle" } as CloudSavedChatRowInput),
      applySavedSettle: async (chatId, settledAt) => {
        applied.push({ sessionId: chatId, settledAt });
        return true;
      },
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async () => new Response(JSON.stringify({
        chats: [{ chatId: sessionId, settledAt: "2026-12-03T10:00:00.000Z" }],
        nextCursor: null,
      }), { status: 200 })) as typeof fetch,
    });
    expect(await settledUploader.applySavedChanges()).toBe(1);
    expect(applied).toEqual([{ sessionId, settledAt: "2026-12-03T10:00:00.000Z" }]);
    uploader.dispose();
    settledUploader.dispose();
  });

  it("does the Workstream Group of an edit an older version did without it, says so, and marks a CLI's saved copy as changed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const answers: unknown[] = [];
    const done: string[] = [];
    // The older version renamed the chat; the server never heard.
    fs.mkdirSync(path.join(root, ".ade", "cloud"), { recursive: true });
    fs.writeFileSync(path.join(root, ".ade", "cloud", "saved-chats.json"), JSON.stringify({ v: 1, machineKey: "machine1", chats: {}, deletes: [], doneEdits: [{ sessionId: "chat-1", updatedAt: 5 }] }));
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => null,
      applySavedEdit: async (edit) => {
        done.push(edit.sessionId);
        return true;
      },
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (url: string, init?: RequestInit) => {
        const { pathname } = new URL(String(url));
        if (pathname.endsWith("/edits")) {
          return new Response(JSON.stringify({ edits: [{ sessionId: "chat-1", title: "Name", workGroup: null, updatedAt: 5 }, { sessionId: "chat-2", title: "Name", updatedAt: 6 }], nextCursor: null }));
        }
        if (pathname.endsWith("/edits/applied")) answers.push(...(JSON.parse(String(init?.body)) as { applied: unknown[] }).applied);
        return new Response("{}");
      }) as typeof fetch,
    });
    expect(await uploader.applySavedChanges()).toBe(2);
    expect(done).toEqual(["chat-1", "chat-2"]);
    expect(answers).toEqual([{ sessionId: "chat-1", updatedAt: 5, workGroup: true }, { sessionId: "chat-2", updatedAt: 6 }]);
    expect(savedSessionEditedAt("chat-1")).toBe(5);
    uploader.dispose();
  });

  it("does a delete made while it rested once, and answers again when the server missed it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-uploader-"));
    dirs.push(root);
    const transcripts = path.join(root, "transcripts");
    fs.mkdirSync(transcripts);
    const here = new Set(["chat-1"]);
    const done: string[] = [];
    const answers: unknown[] = [];
    let serverHears = false;
    let deleteFails = true;
    const make = () => createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "inst1" },
      adeDir: path.join(root, ".ade"),
      chatTranscriptsDir: transcripts,
      directoryBaseUrl: () => "https://account.test",
      getAccessToken: async () => "token",
      getMachineKey: () => "machine1",
      readChatRow: async () => null,
      applySavedEdit: async (edit) => {
        if (!here.has(edit.sessionId)) return false;
        if (deleteFails) throw new Error("busy");
        done.push(edit.sessionId);
        return true;
      },
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: (async (url: string, init?: RequestInit) => {
        const { pathname, searchParams } = new URL(String(url));
        if (pathname.endsWith("/edits")) {
          // A first page with nothing for this project never hides the next one.
          return new Response(JSON.stringify(searchParams.get("after") === "another-projects-chat"
            ? { edits: [{ sessionId: "chat-1", deleted: true, updatedAt: 5 }], nextCursor: null }
            : { edits: [{ sessionId: "another-projects-chat", deleted: true, updatedAt: 6 }], nextCursor: "another-projects-chat" }));
        }
        if (pathname.endsWith("/edits/applied")) {
          answers.push(JSON.parse(String(init?.body)));
          return new Response("{}", { status: serverHears ? 200 : 500 });
        }
        return new Response(JSON.stringify({ chats: [], nextCursor: null }));
      }) as typeof fetch,
    });

    const first = make();
    // A delete that fails holds that chat's timers and sends, and no other chat's, until a later pass does it.
    expect(await first.applySavedChanges()).toBe(0);
    expect(first.savedChangesHold("chat-1")).not.toBeNull();
    expect(first.savedChangesHold("chat-2")).toBeNull();
    deleteFails = false;
    expect(await first.applySavedChanges()).toBe(1);
    expect(first.savedChangesHold("chat-1")).toBeNull();
    first.dispose();
    // The brain starts again. The person has reopened the chat from Recently deleted since: it stays.
    serverHears = true;
    const second = make();
    expect(await second.applySavedChanges()).toBe(0);
    second.dispose();
    expect(done).toEqual(["chat-1"]);
    expect(answers).toEqual([
      { applied: [{ sessionId: "chat-1", updatedAt: 5 }] },
      { applied: [{ sessionId: "chat-1", updatedAt: 5 }] },
    ]);
  });
});
