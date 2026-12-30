import { withBrainIssueRecorder } from "../../test/brainIssueRecorder";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { loadNodeSqlite } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { CLOUD_CAPSULE_MAX_BYTES, CLOUD_CAPSULE_MAX_PART_BYTES } from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { AdeRuntime } from "../../bootstrap";
import type { CloudChatUploadPendingResult } from "./cloudChatUploader";
import { createCloudRestSave, splitCapsule } from "./cloudRestSave";

describe("splitCapsule", () => {
  const bytes = (length: number) => Uint8Array.from({ length }, (_, index) => index % 251);

  it.each([
    ["one byte", 1, 1],
    ["exactly one part", CLOUD_CAPSULE_MAX_PART_BYTES, 1],
    ["one byte over a part", CLOUD_CAPSULE_MAX_PART_BYTES + 1, 2],
    ["exactly the capsule cap", CLOUD_CAPSULE_MAX_BYTES, Math.ceil(CLOUD_CAPSULE_MAX_BYTES / CLOUD_CAPSULE_MAX_PART_BYTES)],
  ])("splits %s into parts the server takes, in order, with nothing lost", (_label, length, partCount) => {
    const input = bytes(length);
    const parts = splitCapsule(input)!;
    expect(parts).toHaveLength(partCount);
    for (const part of parts) {
      expect(part.byteLength).toBeGreaterThan(0);
      expect(part.byteLength).toBeLessThanOrEqual(CLOUD_CAPSULE_MAX_PART_BYTES);
    }
    expect(Buffer.concat(parts.map((part) => Buffer.from(part))).equals(Buffer.from(input))).toBe(true);
  });

  it.each([
    ["an empty capsule", 0],
    ["a capsule over the cap", CLOUD_CAPSULE_MAX_BYTES + 1],
  ])("saves no parts for %s (the restore replays the transcript)", (_label, length) => {
    expect(splitCapsule(bytes(length))).toBeNull();
  });
});

describe("createCloudRestSave capsules", () => {
  /** One chat or CLI on an open project. The account server keeps what it is sent. */
  const setup = (forkTransport: Record<string, unknown> = { provider: "claude", kind: "claude-jsonl", nativeSessionId: "native-1", mainFile: { name: "native-1.jsonl", contentBase64Gzip: gzipSync("hi").toString("base64"), uncompressedBytes: 2 } }, cli?: { endOffset: number; available: boolean; blank?: boolean }) => {
    const provider = forkTransport.provider === "codex" ? "codex" : "claude";
    const chat = { lastActivityAt: "2026-11-20T10:00:00.000Z" };
    let idle = true;
    let onPrepare = () => {};
    let hang = false;
    // ADE's transcript as the capsule copies it: its newest turn ended at 10:00, event 3.
    const transcript = gzipSync(Buffer.from([
      { sessionId: "chat-1", timestamp: "2026-11-20T09:59:00.000Z", sequence: 2, event: { type: "user_message", text: "Fix it." } },
      { sessionId: "chat-1", timestamp: "2026-11-20T10:00:00.000Z", sequence: 3, event: { type: "done", status: "completed" } },
      { sessionId: "chat-1", timestamp: "2026-11-20T10:00:01.000Z", sequence: 4, event: { type: "status", text: "idle" } },
    ].map((line) => JSON.stringify(line)).join("\n"))).toString("base64");
    const prepareCloudRestCapsule = vi.fn(async (args: { sourceSessionId: string }) => {
      onPrepare();
      // A preparation that never ends: the save's own end comes first.
      if (hang) {
        setImmediate(() => vi.advanceTimersByTime(60_000));
        return await new Promise<never>(() => {});
      }
      return {
        capsule: {
          version: 1,
          source: { provider, sessionId: args.sourceSessionId },
          ...(cli
            ? { cli: { toolType: provider, continuation: cli.available ? "resume" : "fresh", conversation: cli.available ? forkTransport : undefined } }
            : { forkTransport }),
          transcriptEnvelopes: { contentBase64Gzip: transcript, uncompressedBytes: 2, truncated: false },
        },
      };
    });
    const session = () => ({
      id: "chat-1", toolType: cli ? provider : "claude-chat", laneId: "lane-1", tracked: true,
      transcriptPath: cli ? "cli.log" : null, status: "completed", startedAt: chat.lastActivityAt, lastActivityAt: chat.lastActivityAt,
    });
    const runtime = {
      projectId: "project-1",
      projectRoot: "/nowhere",
      sessionService: { list: () => [session()], get: session },
      ptyService: { getTranscriptWindow: () => cli, readCloudTerminalSnapshot: async () => cli?.endOffset === 0 || cli?.blank ? "" : "screen" },
      laneService: { list: async () => [] },
      agentChatService: {
        getSessionSummary: async () => ({ provider: "claude", model: "claude-sonnet-5", modelId: "anthropic/claude-sonnet-5", surface: "work", lastActivityAt: chat.lastActivityAt }),
        prepareCloudRestCapsule,
      },
    } as unknown as AdeRuntime;
    const uploaded: Array<{ part: number; bytes: Uint8Array }> = [];
    const commits: Array<Record<string, unknown>> = [];
    const saved: boolean[] = [];
    const api = {
      laneBackups: async () => [],
      reportLaneBackups: async (report: { allSaved?: boolean }) => {
        saved.push(report.allSaved === true);
        return { state: "current" };
      },
      putSessionCopy: vi.fn(async () => ({ ok: true })),
      putCapsulePart: vi.fn(async (_machine: string, _chat: string, part: number, _instance: string, bytes: Uint8Array) => {
        uploaded.push({ part, bytes });
        return { ok: true, bytes: bytes.byteLength, uploadId: "0".repeat(32) };
      }),
      commitCapsule: vi.fn(async (_machine: string, _chat: string, body: Record<string, unknown>) => {
        commits.push(body);
        return { codexCliVerified: body.codexCliVerified === true };
      }),
      putEventWakes: async () => null,
    } as unknown as CloudApiClient;
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-"));
    const saver = createCloudRestSave({
      adeHome,
      instanceId: "instance-1",
      logger: { info: () => {}, warn: () => {} },
      api: async () => api,
      machineKey: () => "machine-1",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({ remaining: 0, timedOut: false }) as CloudChatUploadPendingResult,
      backupLanes: cli ? async () => ({ complete: true, lanes: [], archivedAt: 5, lanesInUse: [] }) : undefined,
      accountUserId: () => null,
    });
    const idleSave = () => saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => idle });
    return {
      api,
      runtime,
      adeHome,
      chat,
      hangPrepare: (next: boolean) => {
        hang = next;
      },
      uploaded,
      commits,
      saved,
      prepareCloudRestCapsule,
      idleSave,
      useComputerWhilePacking: () => {
        onPrepare = () => {
          idle = false;
        };
      },
      leaveIdle: () => {
        onPrepare = () => {};
        idle = true;
      },
    };
  };

  it("confirms only explicit Codex CLI deletions and rechecks Undo on the next save", async () => {
    const { DatabaseSync } = loadNodeSqlite();
    const db = new DatabaseSync(":memory:");
    const rest = setup(undefined, { endOffset: 1, available: true });
    try {
      db.exec(`
        create table deleted_chats (id text, kind text, provider text, origin text, reopened_chat_id text);
        create table terminal_sessions (id text, archived_at text);
        insert into deleted_chats values ('gone', 'cli', 'codex', 'delete', null),
          ('chat', 'chat', 'codex', 'delete', null), ('archived', 'cli', 'codex', 'delete', null),
          ('restored', 'cli', 'codex', 'delete', 'restored');
        insert into terminal_sessions values ('archived', '2026-12-29');
      `);
      rest.runtime.db = { all: (sql: string, args: string[]) => db.prepare(sql).all(...args) } as unknown as AdeRuntime["db"];
      const replies: string[][] = [];
      rest.api.reportLaneBackups = async (report) => {
        if (report.allSaved) replies.push(report.deletedCodexCliIds ?? []);
        return { state: "current", unverifiedCodexCliIds: ["gone", "archived", "chat", "restored", "unknown"] };
      };
      await rest.idleSave();
      db.exec("insert into terminal_sessions values ('gone', '2026-12-30')");
      await rest.idleSave();
      expect(replies).toEqual([["gone"], []]);
    } finally {
      db.close();
      fs.rmSync(rest.adeHome, { recursive: true, force: true });
    }
  });

  it.each(["claude", "codex"])("pairs the %s CLI screen and history even when only the screen upload succeeds", async (provider) => {
    const cli = { endOffset: 0, available: false, blank: false };
    const rest = setup(provider === "codex" ? {
      provider, kind: "codex-rollout", nativeSessionId: "native-1",
      mainFile: { name: "rollout-native-1.jsonl", contentBase64Gzip: gzipSync("hi").toString("base64"), uncompressedBytes: 2 },
    } : undefined, cli);
    const screen = () => vi.mocked(rest.api.putSessionCopy).mock.calls.at(-1)?.[2].row.cliHistoryRevision;
    const history = () => JSON.parse(gunzipSync(rest.uploaded.at(-1)!.bytes).toString("utf8")).cliHistoryRevision;
    // A blank, never-used terminal publishes no screen. Its first real
    // screen must not release the computer before a history exists.
    await rest.idleSave();
    expect(rest.api.putSessionCopy).not.toHaveBeenCalled();
    expect(rest.saved.splice(0)).toEqual([false, true]);
    cli.endOffset = 100;
    await rest.idleSave();
    const first = screen();
    expect(first).toBeDefined();
    expect(rest.saved.splice(0)).toEqual([false]);
    cli.available = true;
    expect((await rest.idleSave()).capsules).toBe(1);
    expect(rest.saved.splice(0)).toEqual([false, true]);
    expect(history()).toBe(first);

    // On upgrade an unchanged Codex save might still name its parent on
    // disk. The computer must stay until an independent copy is saved.
    const stateFile = path.join(rest.adeHome, "cloud", "rest-save.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state.capsules["chat-1"] = `redacted-1|cli|${first}`;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    cli.available = false;
    expect((await rest.idleSave()).capsules).toBe(0);
    expect(rest.saved.splice(0)).toEqual(provider === "codex" ? [false] : [false, true]);
    cli.available = true;
    if (provider === "codex") {
      vi.mocked(rest.api.commitCapsule).mockResolvedValueOnce({} as never);
      expect((await rest.idleSave()).capsules).toBe(0);
      expect(rest.saved.splice(0)).toEqual([false]);
    }
    expect((await rest.idleSave()).capsules).toBe(provider === "codex" ? 1 : 0);
    expect((await rest.idleSave()).capsules).toBe(0);
    expect(rest.saved.splice(0)).toEqual([false, true, false, true]);
    cli.endOffset++;
    cli.available = false;
    expect((await rest.idleSave()).capsules).toBe(0);
    expect(screen()).not.toBe(first);
    expect(history()).toBe(first);
    expect(rest.saved.splice(0)).toEqual([false]);
    cli.available = true;
    expect((await rest.idleSave()).capsules).toBe(1);
    expect(rest.saved.splice(0)).toEqual([false, true]);
    expect(history()).toBe(screen());

    // A cleared display after a turn keeps the previous screen. Neither
    // this save nor its unchanged retry may authorize deletion.
    const prior = screen();
    cli.endOffset++;
    cli.blank = true;
    expect((await rest.idleSave()).capsules).toBe(1);
    await rest.idleSave();
    expect(screen()).toBe(prior);
    expect(history()).not.toBe(prior);
    expect(rest.saved.splice(0)).toEqual([false, false]);
    cli.blank = false;
    await rest.idleSave();
    expect(history()).toBe(screen());
    expect(rest.saved).toEqual([false, true]);
  });

  it("retries a refused pre-rest capsule and reports only a malformed request", async () => {
    await withBrainIssueRecorder(async (issues) => {
      const rest = setup();
      vi.mocked(rest.api.commitCapsule)
        .mockRejectedValueOnce(new CloudApiError("busy", "unavailable", 503))
        .mockRejectedValueOnce(new CloudApiError("private-fixture", "bad_request", 400));
      expect((await rest.idleSave()).capsules).toBe(0);
      expect(issues).toEqual([]);
      expect((await rest.idleSave()).capsules).toBe(0);
      expect(issues).toEqual([["brain", "cloud_save", "capsule_bad_request"]]);
      expect((await rest.idleSave()).capsules).toBe(1);
    });
  });

  // A delete and an archive take the computer on that word: a save that couldn't read an archived lane's sessions never says it.
  it.each([["saves everything", true, 0], ["can read the lanes", false, 0], ["saves a shell behind 500 newer chats", true, 500]])("says that all is saved only when it %s", async (_label, readable, chats) => {
    const told: unknown[] = [];
    const rows = chats === 0 ? [] : [...Array.from({ length: chats }, (_, index) => ({ id: `chat-${index}`, toolType: "claude-chat" })), { id: "shell", toolType: "shell", tracked: true, transcriptPath: "/unread", startedAt: "2026-01-01" }];
    const runtime = {
      projectId: "project-1", projectRoot: "/nowhere", sessionService: { list: ({ limit }: { limit: number | null }) => rows.slice(0, limit ?? rows.length) }, agentChatService: null,
      laneService: { list: async () => { if (!readable) throw new Error("database is locked"); return []; } },
    } as unknown as AdeRuntime;
    const saver = createCloudRestSave({
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-")), instanceId: "instance-1", logger: { info: () => {}, warn: () => {} }, machineKey: () => "machine-1",
      api: async () => ({
        laneBackups: async () => [], putEventWakes: async () => null, setPrWakes: async () => null,
        reportLaneBackups: async (report: { allSaved?: boolean }) => { told.push(report.allSaved === true); return { state: "current" }; },
      }) as unknown as CloudApiClient,
      openRuntimes: async () => [{ projectId: "project-1", runtime }], accountUserId: () => null,
      flushChats: async () => ({ remaining: 0, timedOut: false }) as CloudChatUploadPendingResult,
      backupLanes: async () => ({ complete: true, lanes: [], archivedAt: 5, lanesInUse: [] }),
    });
    expect((await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true })).backups).toMatchObject({ state: "current" });
    expect(told).toEqual(readable && chats === 0 ? [false, true] : [false]);
  });

  it("the idle step saves a changed chat's history once, and again only after the chat changes", async () => {
    const rest = setup();
    expect((await rest.idleSave()).capsules).toBe(1);
    expect(rest.commits).toEqual([expect.objectContaining({ provider: "claude", transportKind: "claude-jsonl", sessionKind: "chat", laneId: "lane-1", parts: 1 })]);
    // What the restore reads: the provider's history, without the capsule's own transcript copy.
    const saved = JSON.parse(gunzipSync(Buffer.from(rest.uploaded[0]!.bytes)).toString("utf8")) as { v: number; capsule: Record<string, unknown>; transcriptEnd: unknown };
    expect(saved.v).toBe(1);
    expect(saved.capsule.forkTransport).toMatchObject({ kind: "claude-jsonl", nativeSessionId: "native-1" });
    expect(saved.capsule.transcriptEnvelopes).toBeUndefined();
    // Where the chat stood: its newest turn, so a restore can tell the capsule is older than the chat.
    expect(saved.transcriptEnd).toEqual({ at: "2026-11-20T10:00:00.000Z", sequence: 3 });

    expect((await rest.idleSave()).capsules).toBe(0);
    expect(rest.prepareCloudRestCapsule).toHaveBeenCalledTimes(1);

    rest.chat.lastActivityAt = "2026-11-20T11:00:00.000Z";
    expect((await rest.idleSave()).capsules).toBe(1);
    expect(rest.commits).toHaveLength(2);
  });

  it("sends no part once the computer is in use, so the capsule saved before stays whole, and sends it at the next save", async () => {
    const rest = setup();
    rest.useComputerWhilePacking();
    expect((await rest.idleSave()).capsules).toBe(0);
    expect(rest.uploaded).toHaveLength(0);

    rest.leaveIdle();
    expect((await rest.idleSave()).capsules).toBe(1);
    expect(rest.uploaded.map((entry) => entry.part)).toEqual([1]);
  });

  it("waits for a capsule no longer than the save's own time, and tries it again at the next save", async () => {
    const rest = setup();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      rest.hangPrepare(true);
      expect(await rest.idleSave()).toMatchObject({ capsules: 0, skipped: 1 });
      expect(rest.uploaded).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }

    rest.hangPrepare(false);
    expect((await rest.idleSave()).capsules).toBe(1);
    expect(rest.prepareCloudRestCapsule).toHaveBeenCalledTimes(2);
  });

  it("sends the provider's history redacted: a key in a tool result is gone, and every line still parses for the resume", async () => {
    const key = "sk-ant-api03-" + "a".repeat(40);
    const signature = "Ab+/".repeat(100);
    const pack = (text: string) => ({ contentBase64Gzip: gzipSync(Buffer.from(text, "utf8")).toString("base64"), uncompressedBytes: Buffer.byteLength(text, "utf8") });
    const main = [
      { type: "assistant", uuid: "u1", message: { content: [{ type: "thinking", thinking: "Use the key.", signature }] } },
      { type: "user", uuid: "u2", parentUuid: "u1", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: `ANTHROPIC_API_KEY=${key}` }] }, toolUseResult: { stdout: `export TOKEN=${key}`, token: "plain-value" } },
    ].map((line) => JSON.stringify(line)).join("\n")
      // A number JavaScript can't hold, on a line that is redacted: written back as it was.
      + `\n{"type":"user","uuid":"u3","runId":9007199254740993,"ratio":1.0,"message":{"content":"key ${key}"}}\n`;
    const privateKey = `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----`;
    const rest = setup({
      provider: "claude",
      kind: "claude-jsonl",
      nativeSessionId: "native-1",
      mainFile: { name: "native-1.jsonl", ...pack(main) },
      sideFiles: [
        { relPath: "native-1/subagents/agent-1.jsonl", ...pack(`${JSON.stringify({ type: "user", message: { content: `key ${key}` } })}\n`) },
        { relPath: "native-1/tool-results/t1.txt", ...pack(`line one\nkey=${key}\n`) },
        // A JSON record, then a private key over several lines of text.
        { relPath: "native-1/tool-results/t2.txt", ...pack(`{"ok":true}\n${privateKey}\nafter\n`) },
      ],
    });
    // A capsule saved before this redaction, for the chat as it is now: it is sent again, redacted.
    fs.mkdirSync(path.join(rest.adeHome, "cloud"), { recursive: true });
    fs.writeFileSync(path.join(rest.adeHome, "cloud", "rest-save.json"), JSON.stringify({
      v: 1,
      machineKey: "machine-1",
      capsules: { "chat-1": `${rest.chat.lastActivityAt}|anthropic/claude-sonnet-5` },
    }));
    expect((await rest.idleSave()).capsules).toBe(1);
    const saved = JSON.parse(gunzipSync(Buffer.from(rest.uploaded[0]!.bytes)).toString("utf8")) as {
      capsule: { forkTransport: { mainFile: { contentBase64Gzip: string; uncompressedBytes: number }; sideFiles: Array<{ relPath: string; contentBase64Gzip: string; uncompressedBytes: number }> } };
    };
    const unpack = (file: { contentBase64Gzip: string; uncompressedBytes: number }) => {
      const text = gunzipSync(Buffer.from(file.contentBase64Gzip, "base64")).toString("utf8");
      // The restore refuses a file whose size does not match.
      expect(Buffer.byteLength(text, "utf8")).toBe(file.uncompressedBytes);
      return text;
    };
    const { forkTransport } = saved.capsule;
    const all = [forkTransport.mainFile, ...forkTransport.sideFiles].map(unpack).join("\n");
    expect(all).not.toContain(key);
    expect(all).not.toContain("plain-value");
    expect(all).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");

    const lines = unpack(forkTransport.mainFile).trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>);
    expect(lines).toHaveLength(3);
    expect(unpack(forkTransport.mainFile)).toContain('"runId":9007199254740993,"ratio":1.0,');
    // What the resume reads back as it is: ids and the thinking signature.
    expect(lines[0]!.message.content[0].signature).toBe(signature);
    expect(lines[1]).toMatchObject({ uuid: "u2", parentUuid: "u1", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } });
    expect(forkTransport.sideFiles.map((file) => file.relPath)).toEqual(["native-1/subagents/agent-1.jsonl", "native-1/tool-results/t1.txt", "native-1/tool-results/t2.txt"]);
    expect(unpack(forkTransport.sideFiles[1]!)).toContain("line one");
    expect(unpack(forkTransport.sideFiles[2]!)).toMatch(/^\{"ok":true\}\n[\s\S]*\nafter\n$/);
  });
});
