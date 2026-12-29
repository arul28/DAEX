import { withBrainIssueRecorder } from "../../test/brainIssueRecorder";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { CLOUD_CAPSULE_MAX_BYTES, CLOUD_CAPSULE_MAX_PART_BYTES, CLOUD_PR_WAKE_MAX_PER_COMPUTER } from "../../../../account-directory/src/cloud/contract";
import { CloudApiError, createCloudApiClient, type CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import { createComputerUseArtifactBrokerService } from "../../../../desktop/src/main/services/computerUse/computerUseArtifactBrokerService";
import { configureExternalChatStore, rememberExternalChat } from "../../../../desktop/src/main/services/chat/externalChats";
import { createHelperProofSaver, saveHelperProof } from "./helperProofSave";
import { openFreshKvDb } from "../../../../desktop/src/test/freshKvDb";
import type { AdeRuntime } from "../../bootstrap";
import type { CloudChatUploadPendingResult } from "./cloudChatUploader";
import { replayCloudTerminal } from "../../../../desktop/src/main/services/pty/cloudTerminalSnapshot";
import { createCloudRestSave, eventWakeSubscriptions, splitCapsule } from "./cloudRestSave";
import { ROUTINE_EVENT_FILTERS_PER_TOPIC, ROUTINE_EVENT_NUMBERS_MAX, type RoutineEventFilter } from "../../../../desktop/src/shared/routineEventFilter";
import type { PrWatchRestSnapshot } from "../../../../desktop/src/main/services/prs/prWatchService";
import type { LanePullRequest } from "../../../../desktop/src/main/services/prs/prService";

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
  /** One Claude chat or CLI on an open project; the account server keeps what it is sent. */
  const setup = (forkTransport: Record<string, unknown> = { provider: "claude", kind: "claude-jsonl", nativeSessionId: "native-1", mainFile: { name: "native-1.jsonl", contentBase64Gzip: gzipSync("hi").toString("base64"), uncompressedBytes: 2 } }, cli?: { endOffset: number; available: boolean; blank?: boolean }) => {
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
          source: { provider: "claude", sessionId: args.sourceSessionId },
          ...(cli
            ? { cli: { toolType: "claude", continuation: cli.available ? "resume" : "fresh", conversation: cli.available ? forkTransport : undefined } }
            : { forkTransport }),
          transcriptEnvelopes: { contentBase64Gzip: transcript, uncompressedBytes: 2, truncated: false },
        },
      };
    });
    const session = () => ({
      id: "chat-1", toolType: cli ? "claude" : "claude-chat", laneId: "lane-1", tracked: true,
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
        return {};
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

  it("pairs CLI screen and history after the terminal advances and only the screen upload succeeds", async () => {
    const cli = { endOffset: 0, available: false, blank: false };
    const rest = setup(undefined, cli);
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

describe("createCloudRestSave @ menu", () => {
  it("saves each project's @ menu once and again only after it changes; a refused, unkept or partial save keeps the menu saved before and tries again", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-mentions-"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n');
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-mentions-lane-"));
    let title = "upload-fix";
    let complete = true;
    const model = (id: string, isAvailable: boolean) => ({ id, displayName: id, groupKey: "antigravity", description: "text no row shows", isAvailable });
    const modelGroups = [{
      key: "antigravity",
      displayName: "Antigravity",
      providers: [{
        key: "google",
        displayName: "Google",
        badgeColor: "",
        modelCount: 2,
        subsections: [{ key: "all", label: "All", models: [model("antigravity/gemini-4-neon", true), model("antigravity/not-signed-in", false)] }],
      }],
    }];
    const runtime = {
      projectId: "project-1",
      projectRoot: root,
      sessionService: { list: () => [] },
      laneService: {
        list: async () => [
          { id: "lane-main", laneType: "primary", worktreePath: root },
          { id: "lane-1", laneType: "worktree", worktreePath: worktree },
        ],
      },
      agentChatService: {
        listMentionSnapshotRows: async () => ({ rows: [{ kind: "lane", id: "lane-1", title }], complete }),
        listMentionSnapshotModels: async () => ({ groups: modelGroups, mayLackSome: false, asked: ["antigravity"] }),
      },
      fileService: {
        listQuickOpenPaths: vi.fn(async () => [
          { path: "src", score: 99, isDirectory: true },
          { path: "src/app.ts", score: 98 },
        ]),
      },
    } as unknown as AdeRuntime;
    let refuse = false;
    let kept = false;
    const saved: Array<{ projectKey: string; snapshot: Record<string, unknown> }> = [];
    const api = {
      putMentionSnapshot: vi.fn(async (_machine: string, body: { projectKey: string; snapshot: Record<string, unknown> }) => {
        if (refuse) throw new Error("ADE Cloud has no such computer.");
        saved.push(body);
        return { ok: true, kept };
      }),
      putGitSummary: async () => ({ kept: false }),
      putEventWakes: async () => null,
    } as unknown as CloudApiClient;
    const options = {
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-")),
      instanceId: "instance-1",
      logger: { info: () => {}, warn: () => {} },
      api: async () => api,
      machineKey: () => "machine-1",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
      accountUserId: () => null,
    };
    const saver = createCloudRestSave(options);
    // Set to run the save out of time before the PR step.
    let budgetSpent = false;
    let clockSpy: { mockRestore: () => void } | null = null;
    const stillIdle = () => {
      if (budgetSpent && !clockSpy) {
        const late = Date.now() + 10 * 60_000;
        clockSpy = vi.spyOn(Date, "now").mockReturnValue(late);
      }
      return true;
    };
    const save = async () => {
      try {
        await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle });
      } finally {
        clockSpy?.mockRestore();
        clockSpy = null;
      }
    };

    await save();
    // The computer's own lane: its main checkout is left out, as the lane lists leave it out.
    expect(saved).toEqual([{
      instanceId: "instance-1",
      projectKey: "github.com/acme/widgets",
      snapshot: expect.objectContaining({
        rows: [{ kind: "lane", id: "lane-1", title: "upload-fix" }],
        files: { "lane-1": { files: ["src/app.ts"], directories: ["src"], truncated: false } },
        // Only what the computer can run: a device that never saw it awake offers exactly these.
        models: {
          groups: [expect.objectContaining({
            key: "antigravity",
            providers: [expect.objectContaining({
              modelCount: 1,
              subsections: [expect.objectContaining({ models: [{ id: "antigravity/gemini-4-neon", displayName: "antigravity/gemini-4-neon", groupKey: "antigravity", isAvailable: true }] })],
            })],
          })],
          truncated: false,
          asked: ["antigravity"],
        },
      }),
    }]);
    await save();
    expect(api.putMentionSnapshot).toHaveBeenCalledTimes(1);

    // A roster that failed to read never replaces the menu saved before.
    title = "upload-fix-2";
    complete = false;
    await save();
    expect(api.putMentionSnapshot).toHaveBeenCalledTimes(1);
    complete = true;
    refuse = true;
    await save();
    refuse = false;
    // The server already holds a newer copy (the clock went back): not recorded, so it goes again.
    kept = true;
    await save();
    kept = false;
    await save();
    await save();
    expect(api.putMentionSnapshot).toHaveBeenCalledTimes(4);
    expect(saved.map((body) => (body.snapshot.rows as Array<{ title: string }>)[0]!.title)).toEqual(["upload-fix", "upload-fix-2", "upload-fix-2"]);

    // A computer that lost its record still sends a failed roster only marked partial: the server keeps what it holds.
    complete = false;
    await createCloudRestSave({ ...options, adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-")) })
      .save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(saved.map((body) => (body as { partial?: boolean }).partial ?? false)).toEqual([false, false, false, true]);
  });
});

describe("createCloudRestSave Git summaries", () => {
  // The account shows this list while the computer sleeps. A list that never compares equal would send every lane at every rest.
  it("saves each lane's pull requests with its Git summary, again only after one changes, and leaves the list out when it can't be read", async () => {
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-git-"));
    execFileSync("git", ["init", "--quiet", "--initial-branch=fix-1", worktree]);
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const pr = (number: number, extra: Partial<LanePullRequest> = {}) => ({
      id: `pr-${number}`, laneId: "lane-1", githubPrNumber: number, title: `Fix ${number}`, state: "merged", repoOwner: "acme", repoName: "widgets",
      headBranch: "fix-1", baseBranch: "main", headRepoFullName: "acme/widgets", updatedAt: "2026-12-24T10:00:00Z", lastSyncedAt: "2026-12-24T11:00:00Z", ...extra,
    }) as LanePullRequest;
    let prs = [
      ...Array.from({ length: 11 }, (_, at) => pr(at + 10)),
      pr(5, { state: "open", title: `Use ${secret}`, headRepoFullName: "helper/widgets", chatSessionIds: ["chat-1", "chat-2"], crossLaneChatSessionIds: ["chat-2"], dismissedChatSessionIds: ["chat-3"] }),
    ];
    let unreadable = false;
    const runtime = {
      projectId: "project-1",
      projectRoot: worktree,
      sessionService: { list: () => [] },
      laneService: { list: async () => [{ id: "lane-1", laneType: "worktree", worktreePath: worktree }] },
      prService: {
        listForLanes: (laneIds: string[]) => {
          if (unreadable) throw new Error("database is locked");
          return new Map(laneIds.map((laneId) => [laneId, prs]));
        },
      },
    } as unknown as AdeRuntime;
    const saved: Array<{ prs?: Array<{ number: number; title: string | null; state: string }> }> = [];
    const api = {
      putGitSummary: async (_machine: string, _lane: string, body: { summary: (typeof saved)[number] }) => {
        saved.push(body.summary);
        return { ok: true, kept: true };
      },
      putEventWakes: async () => null,
    } as unknown as CloudApiClient;
    const saver = createCloudRestSave({
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-")),
      instanceId: "instance-1",
      logger: { info: () => {}, warn: () => {} },
      api: async () => api,
      machineKey: () => "machine-1",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
      accountUserId: () => null,
    });
    const save = () => saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });

    await save();
    // The open one comes first, so the cap can only cost old history.
    expect(saved.map((summary) => summary.prs?.map((row) => row.number))).toEqual([[5, 20, 19, 18, 17, 16, 15, 14, 13, 12]]);
    expect(saved[0]!.prs![0]).toEqual({
      number: 5, title: expect.not.stringContaining(secret), state: "open", repoOwner: "acme", repoName: "widgets", headBranch: "fix-1", baseBranch: "main",
      headRepoFullName: "helper/widgets", updatedAt: Date.parse("2026-12-24T10:00:00Z"), chatSessionIds: ["chat-1", "chat-2"], crossLaneChatSessionIds: ["chat-2"], dismissedChatSessionIds: ["chat-3"],
    });

    // Read again since, in another order: nothing about the pull requests changed.
    prs = [...prs].reverse().map((row) => ({ ...row, lastSyncedAt: "2026-12-24T12:00:00Z" }));
    await save();
    expect(saved).toHaveLength(1);

    prs = prs.map((row) => (row.githubPrNumber === 5 ? { ...row, state: "merged" as const } : row));
    await save();
    expect(saved).toHaveLength(2);
    // Merged, it is the oldest of twelve.
    expect(saved[1]!.prs!.map((row) => row.number)).toEqual([20, 19, 18, 17, 16, 15, 14, 13, 12, 11]);

    unreadable = true;
    await save();
    expect(saved).toHaveLength(3);
    expect(saved[2]).not.toHaveProperty("prs");
  });
});

describe("createCloudRestSave PR wakes", () => {
  // The server watches a resting computer's PRs and wakes it on news; it
  // compares against what the computer last sent, so each rest sends the
  // whole list. One left on the server after its watch ended wakes a paid
  // computer for nothing; one the server can't watch needs the computer's own wake.
  it("sends every rest's watches (one per PR, CI pending when any watch waits on it), clears once when none are left, keeps the server's list when a read fails, and says whether the server watches them", async () => {
    const oldSha = "a".repeat(40);
    const shaOf8 = "b".repeat(40);
    const snapshot = (patch: Partial<PrWatchRestSnapshot>): PrWatchRestSnapshot => ({
      repoOwner: "acme", repoName: "widgets", githubPrNumber: 7,
      headSha: null, updatedAt: null, checksPending: false, ...patch,
    });
    let watches: PrWatchRestSnapshot[] = [
      snapshot({ headSha: oldSha, updatedAt: "2026-12-01T10:00:00.000Z", checksPending: true }),
      snapshot({ repoOwner: "ACME", headSha: null, updatedAt: "2026-12-01T11:00:00.000Z" }),
      snapshot({ githubPrNumber: 8, headSha: shaOf8, updatedAt: "2026-12-01T09:00:00.000Z" }),
      // A repository the server would refuse is left out; it never costs the others their wakes.
      snapshot({ repoOwner: "acme/evil", githubPrNumber: 9 }),
      snapshot({ repoName: "..", githubPrNumber: 10 }),
    ];
    let readFails = false;
    const runtime = {
      projectId: "project-1",
      projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-prs-")),
      sessionService: { list: () => [] },
      laneService: { list: async () => [] },
      prWatchService: {
        listActiveWatchSnapshots: () => {
          if (readFails) throw new Error("db closed");
          return watches;
        },
      },
    } as unknown as AdeRuntime;
    let answer: { watches: number; serverWatched: boolean } | null | "throws" = { watches: 2, serverWatched: true };
    const sent: unknown[] = [];
    const api = {
      putGitSummary: async () => ({ kept: false }),
      putEventWakes: async () => null,
      setPrWakes: vi.fn(async (_instance: string, list: unknown[]) => {
        if (answer === "throws") throw new Error("502");
        sent.push(list);
        return answer;
      }),
    } as unknown as CloudApiClient;
    const statuses: boolean[] = [];
    const saver = createCloudRestSave({
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-")),
      instanceId: "instance-1",
      logger: { info: () => {}, warn: () => {} },
      api: async () => api,
      machineKey: () => "machine-1",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
      accountUserId: () => null,
      onPrWakesSynced: (serverWatched) => statuses.push(serverWatched),
    });
    // Set to run the save out of time before the PR step.
    let budgetSpent = false;
    let clockSpy: { mockRestore: () => void } | null = null;
    const stillIdle = () => {
      if (budgetSpent && !clockSpy) {
        const late = Date.now() + 10 * 60_000;
        clockSpy = vi.spyOn(Date, "now").mockReturnValue(late);
      }
      return true;
    };
    const save = async () => {
      try {
        await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle });
      } finally {
        clockSpy?.mockRestore();
        clockSpy = null;
      }
    };

    await save();
    await save();
    const list = [
      // Two chats watch #7: one row, CI pending, the newer change's time, the older one's head (the newer has none).
      { repoOwner: "ACME", repoName: "widgets", prNumber: 7, headSha: oldSha, updatedAt: "2026-12-01T11:00:00.000Z", checksPending: true },
      { repoOwner: "acme", repoName: "widgets", prNumber: 8, headSha: shaOf8, updatedAt: "2026-12-01T09:00:00.000Z", checksPending: false },
    ];
    // Unchanged, it still goes at every rest: the server's baseline is the last rest's.
    expect(sent).toEqual([list, list]);
    expect(statuses.at(-1)).toBe(true);
    // The request gets only the time the save has left.
    expect(api.setPrWakes).toHaveBeenLastCalledWith("instance-1", list, { timeoutMs: expect.any(Number) });
    expect((vi.mocked(api.setPrWakes).mock.calls.at(-1)?.[2] as { timeoutMs: number }).timeoutMs).toBeGreaterThan(0);

    // A head that is no commit id goes as none, never failing the list.
    watches = [snapshot({ githubPrNumber: 8, headSha: "not-a-sha", updatedAt: "2026-12-01T09:00:00.000Z" }), ...watches.slice(0, 2)];
    await save();
    expect(sent.at(-1)).toEqual([list[0], { ...list[1], headSha: null }]);

    // A list that can't be read is unknown, not empty: nothing goes, so the server keeps its rows,
    // and the computer wakes itself meanwhile.
    readFails = true;
    await save();
    expect(api.setPrWakes).toHaveBeenCalledTimes(3);
    expect(statuses.at(-1)).toBe(false);
    readFails = false;

    // No GitHub App sign-in (or an older server, or a failed send): the computer wakes itself.
    answer = { watches: 2, serverWatched: false };
    await save();
    answer = null;
    await save();
    answer = "throws";
    await save();
    expect(statuses.slice(-3)).toEqual([false, false, false]);

    // Out of time before the PR step: nothing goes, and the computer wakes itself.
    answer = { watches: 2, serverWatched: true };
    budgetSpent = true;
    await save();
    budgetSpent = false;
    expect(api.setPrWakes).toHaveBeenCalledTimes(6);
    expect(statuses.at(-1)).toBe(false);

    // More PRs than the server takes: it watches the first ones, the computer still wakes itself for the rest.
    const saved = watches;
    watches = Array.from({ length: CLOUD_PR_WAKE_MAX_PER_COMPUTER + 1 }, (_, index) =>
      snapshot({ githubPrNumber: 100 + index, updatedAt: `2026-12-01T10:${String(index).padStart(2, "0")}:00.000Z` }));
    await save();
    expect((sent.at(-1) as unknown[]).length).toBe(CLOUD_PR_WAKE_MAX_PER_COMPUTER);
    expect(statuses.at(-1)).toBe(false);
    watches = saved;

    // The watches ended: the server's rows are cleared once, then left alone.
    answer = { watches: 0, serverWatched: true };
    watches = [];
    await save();
    await save();
    expect(sent.slice(-1)).toEqual([[]]);
    expect(api.setPrWakes).toHaveBeenCalledTimes(8);
    expect(statuses.at(-1)).toBe(false);
  });

  // Event-wake subscriptions: only enabled rules that run on THIS computer
  // subscribe, with trigger filters attached (linked Linear lanes alone and
  // foreign-homed rules never subscribe and never wake this cloud computer).
  it("registers event wakes only for enabled local Linear/webhook routines with filters, never linked lanes or foreign-homed rules", async () => {
    const sent: Array<{ topics: string[]; filters?: Record<string, unknown> }> = [];
    let savedAgentSessions: Array<{ chatSessionId?: string | null }> = [];
    let rules: Array<Record<string, unknown>> = [
      // Foreign-homed rule (runsHere: false): must be ignored.
      { id: "r-foreign", enabled: true, runsHere: false, triggers: [{ type: "linear.issue_assigned", team: "ENG" }] },
      // Disabled local rule: must be ignored.
      { id: "r-disabled", enabled: false, runsHere: true, triggers: [{ type: "linear.issue_assigned", team: "ENG" }] },
    ];
    const runtime = {
      projectId: "project-1",
      projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-events-")),
      sessionService: { list: () => [] },
      laneService: {
        // Linked Linear lane alone must NOT subscribe to linear-org.
        list: async () => [{ id: "lane-1", linearIssueId: "ISS-1", linearOrgId: "org-1" }],
      },
      linearIngressService: { getStatus: () => ({ organizationId: "org-1" }) },
      linearAgentRuntime: {},
      db: {
        all: () => [{ hook_id: "hook-1" }],
        getJson: (key: string) => (key === "linear.agent.sessions.v1" ? savedAgentSessions : null),
      },
      automationService: {
        listRules: () => rules,
      },
    } as unknown as AdeRuntime;
    const api = {
      putGitSummary: async () => ({ kept: false }),
      setPrWakes: async () => ({ watches: 0, serverWatched: true }),
      putEventWakes: vi.fn(async (_instance: string, topics: string[], filters?: Record<string, unknown>) => {
        sent.push({ topics, filters });
        return { topics };
      }),
    } as unknown as CloudApiClient;
    const saver = createCloudRestSave({
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-events-")),
      instanceId: "instance-ev",
      logger: { info: () => {}, warn: () => {} },
      api: async () => api,
      machineKey: () => "machine-ev",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
      accountUserId: () => "user-1",
    });

    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toEqual([{ topics: [], filters: {} }]);

    // Now add enabled local rules: Linear org trigger, Linear agent mention, and relay webhook.
    rules = [
      ...rules,
      { id: "r-lin", enabled: true, runsHere: true, triggers: [{ type: "linear.issue_assigned", team: "ENG" }] },
      { id: "r-agent", enabled: true, runsHere: true, triggers: [{ type: "linear.agent_mentioned" }] },
      { id: "r-hook", enabled: true, runsHere: true, triggers: [{ type: "webhook", webhook: { hookId: "hook-1" } }] },
    ];
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.topics).toEqual(["hooks-account:user-1", "linear-account:user-1", "linear-org:org-1"]);
    // `linear-org:` and `hooks-account:` carry trigger filters; `linear-account:` stays unfiltered.
    expect(sent[1]!.filters?.["linear-org:org-1"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "linear.issue_assigned" })]),
    );
    expect(sent[1]!.filters?.["hooks-account:user-1"]).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "webhook", webhook: expect.objectContaining({ hookId: "hook-1" }) })]),
    );
    expect(sent[1]!.filters?.["linear-account:user-1"]).toBeUndefined();

    // Disabling all linear.agent_* rules still keeps linear-account subscribed while
    // existing Linear agent sessions remain able to receive prompted replies/approvals.
    rules = [{ id: "r-lin", enabled: true, runsHere: true, triggers: [{ type: "linear.issue_assigned", team: "ENG" }] }];
    savedAgentSessions = [{ chatSessionId: "chat-linear-1" }];
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(3);
    expect(sent[2]!.topics).toEqual(["linear-account:user-1", "linear-org:org-1"]);
    expect(sent[2]!.filters?.["linear-account:user-1"]).toBeUndefined();
  });

  it("registers filtered event wakes for chat waits (GitHub, Linear, custom webhook), updates on all-of PR progress, and never falls back to unfiltered", async () => {
    const waitUntil = "2099-01-01T00:00:00Z";
    const sent: Array<{ topics: string[]; filters?: Record<string, RoutineEventFilter[]> }> = [];
    let waitFilters: RoutineEventFilter[] = [
      { type: "github.pr_merged", repo: "Acme/Widgets", targetBranch: "main", numbers: [43, 42] },
      { type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [44, 42] },
      { type: "linear.issue_status_changed", team: "ENG", stateTransition: "In Progress->Done" },
      { type: "webhook", webhook: { hookId: "Hook-1", filters: [{ path: "body.ok", op: "equals", value: "true" }] } },
      // Must be ignored without degrading any topic to unfiltered:
      { type: "webhook", webhook: { hookId: "unregistered-hook" } },
      { type: "linear.agent_mentioned" },
      { type: "github.pr_merged", repo: "acme/*", targetBranch: "main" },
      { type: "github.pr_merged", repo: "acme/widgets", numbers: [] },
      { type: "github.pr_merged", repo: "acme/widgets", numbers: [-1] },
    ];
    let waitReadFails = false;
    const runtime = {
      projectId: "project-1",
      projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-waits-")),
      sessionService: { list: () => [] },
      laneService: { list: async () => [] },
      linearIngressService: { getStatus: () => ({ organizationId: "org-1" }) },
      linearAgentRuntime: {},
      db: {
        all: () => [{ hook_id: "hook-1" }],
        getJson: () => null,
      },
      automationService: { listRules: () => [] },
      agentChatService: {
        eventWaitFilters: () => {
          if (waitReadFails) throw new Error("wait store unreadable");
          return waitFilters.map(filter => ({ ...filter, waitUntil }));
        },
      },
    } as unknown as AdeRuntime;
    const api = {
      putGitSummary: async () => ({ kept: false }),
      setPrWakes: async () => ({ watches: 0, serverWatched: true }),
      putEventWakes: vi.fn(async (_instance: string, topics: string[], filters?: Record<string, RoutineEventFilter[]>) => {
        sent.push({ topics, filters });
        return { topics, waitFilterVersion: 1 };
      }),
    } as unknown as CloudApiClient;
    const saver = createCloudRestSave({
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-waits-")),
      instanceId: "instance-waits",
      logger: { info: () => {}, warn: () => {} },
      api: async () => api,
      machineKey: () => "machine-waits",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
      accountUserId: () => "user-1",
    });

    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.topics).toEqual([
      "github-repo:acme/widgets",
      "hooks-account:user-1",
      "linear-org:org-1",
    ]);
    // Coalesced sorted PR numbers on exact lowercase repo; linear-account never subscribed by waits.
    expect(sent[0]!.filters).toEqual({
      "github-repo:acme/widgets": [{ waitUntil, type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [42, 43, 44] }],
      "hooks-account:user-1": [{ waitUntil, type: "webhook", webhook: { hookId: "hook-1", filters: [{ path: "body.ok", op: "equals", value: "true" }] } }],
      "linear-org:org-1": [{ waitUntil, type: "linear.issue_status_changed", team: "ENG", stateTransition: "In Progress->Done" }],
    });

    // Unchanged subscriptions do not re-call putEventWakes on subsequent rest saves.
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(1);

    // Partial all-of PR progress shrinks pending numbers -> updates server subscription.
    waitFilters = [{ type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [44] }];
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(2);
    expect(sent[1]!).toEqual({
      topics: ["github-repo:acme/widgets"],
      filters: { "github-repo:acme/widgets": [{ waitUntil, type: "github.pr_merged", repo: "acme/widgets", targetBranch: "main", numbers: [44] }] },
    });

    // A transient error reading waits preserves server subscriptions instead of wiping them.
    waitReadFails = true;
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(2);
    waitReadFails = false;

    // Wait finishes -> clears server subscriptions once.
    waitFilters = [];
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    await saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
    expect(sent).toHaveLength(3);
    expect(sent[2]!).toEqual({ topics: [], filters: {} });
  });

  it("keeps waits out of legacy registrations and retries only at rest until the full list is confirmed", async () => {
    const waitUntil = "2099-01-01T00:00:00Z";
    const rules = Array.from({ length: ROUTINE_EVENT_FILTERS_PER_TOPIC }, (_, i) => ({ type: "linear.issue_assigned", team: `team-${i}` }));
    const wait = { type: "linear.issue_status_changed", linearIssue: "DAEX-42", waitUntil };
    const pr = { type: "github.pr_merged", repo: "acme/widgets", numbers: [42], waitUntil };
    const org = "linear-org:org-1";
    const repo = "github-repo:acme/widgets";
    const setCloudCoverageProblem = vi.fn();
    const runtime = {
      projectId: "project-1", projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ade-coverage-")),
      sessionService: { list: () => [] }, laneService: { list: async () => [] },
      linearIngressService: { getStatus: () => ({ organizationId: "org-1" }) },
      automationService: { listRules: () => [{ triggers: rules }], eventWaits: { setCloudCoverageProblem } },
      agentChatService: { eventWaitFilters: () => [wait, pr] },
    } as unknown as AdeRuntime;
    const sent: unknown[] = [];
    const { putEventWakes } = createCloudApiClient({
      baseUrl: "https://directory.test", accessToken: () => "test",
      fetch: async (_, init) => {
        sent.push(JSON.parse(String(init?.body)));
        if (sent.length === 1) return new Response(null, { status: 404 });
        if (sent.length === 2) return Response.json({ topics: [org, repo] });
        if (sent.length === 3) return Response.json({ topics: [org], waitFilterVersion: 1 });
        return Response.json({ topics: [org, repo], waitFilterVersion: 1 });
      },
    });
    const api = {
      putEventWakes, putGitSummary: async () => ({ kept: false }), setPrWakes: async () => ({ watches: 0, serverWatched: true }),
    } as unknown as CloudApiClient;
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-coverage-"));
    const rest = () => createCloudRestSave({
      adeHome, instanceId: "instance-ev", logger: { info: () => {}, warn: () => {} },
      api: async () => api, machineKey: () => "machine-ev", accountUserId: () => "user-1",
      openRuntimes: async () => [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
    }).save({ budgetMs: 60_000, reason: "idle" });
    for (let attempt = 1; attempt <= 3; attempt++) {
      await rest();
      expect(sent).toHaveLength(attempt);
      expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(expect.any(String));
    }
    expect(sent[0]).toEqual({ topics: [org], filters: { [org]: rules }, waitFilters: { [org]: [wait], [repo]: [pr] } });
    await rest();
    expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(null);
    await rest();
    expect(sent).toHaveLength(4);
  });

  it("re-registers event wakes on a forked disk or after an interrupted save, and keeps them when an integration read fails", async () => {
    const waitUntil = "2099-01-01T00:00:00Z";
    const merged: RoutineEventFilter = { type: "github.pr_merged", repo: "acme/widgets", numbers: [42], waitUntil };
    let waits: RoutineEventFilter[] = [merged];
    let rules: Array<{ triggers: Array<Record<string, unknown>> }> = [];
    let failing: "linear" | "hooks" | null = null;
    const setCloudCoverageProblem = vi.fn();
    const runtime = {
      projectId: "project-1", projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ade-wake-state-")),
      sessionService: { list: () => [] }, laneService: { list: async () => [] },
      linearIngressService: { getStatus: () => {
        if (failing === "linear") throw new Error("database is locked");
        return { organizationId: "org-1" };
      } },
      db: { getJson: () => null, all: () => {
        if (failing === "hooks") throw new Error("database is locked");
        return [{ hook_id: "hook-1" }];
      } },
      automationService: { listRules: () => rules, eventWaits: { setCloudCoverageProblem } },
      agentChatService: { eventWaitFilters: () => waits },
    } as unknown as AdeRuntime;
    // What each computer has installed on the server.
    const server = new Map<string, string[]>();
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-wake-state-"));
    const stateFile = path.join(adeHome, "cloud", "rest-save.json");
    let atPut: string | null = null;
    const api = {
      putGitSummary: async () => ({ kept: false }), setPrWakes: async () => ({ watches: 0, serverWatched: true }),
      putEventWakes: async (instance: string, topics: string[]) => {
        server.set(instance, topics);
        atPut = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, "utf8") : null;
        return { topics, waitFilterVersion: 1 };
      },
    } as unknown as CloudApiClient;
    const rest = (instanceId: string, partial = false) => createCloudRestSave({
      adeHome, instanceId, logger: { info: () => {}, warn: () => {} },
      api: async () => api, machineKey: () => "machine-shared", accountUserId: () => "user-1",
      openRuntimes: async () => partial ? [null] : [{ projectId: "project-1", runtime }],
      flushChats: async () => ({}) as CloudChatUploadPendingResult,
    }).save({ budgetMs: 60_000, reason: "idle" });
    const repo = "github-repo:acme/widgets";

    await rest("instance-1");
    expect(server.get("instance-1")).toEqual([repo]);
    // A move or copy forks the disk: same machine key and saved state, new computer. A state from before the lists' owner was noted says it too.
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { wholeListOf?: unknown };
    delete saved.wholeListOf;
    fs.writeFileSync(stateFile, JSON.stringify(saved));
    await rest("instance-1b", true);
    expect(server.get("instance-1b")).toEqual([]);
    fs.writeFileSync(stateFile, JSON.stringify(saved));
    await rest("instance-1", true);
    expect(server.get("instance-1")).toEqual([repo]);
    await rest("instance-2");
    expect(server.get("instance-2")).toEqual([repo]);

    await rest("instance-2", true);
    expect(server.get("instance-2")).toEqual([repo]);

    // The brain stops after the server stored a new list and before the save
    // ends: the old list, wanted again, must not read as already installed.
    waits = [];
    await rest("instance-2");
    waits = [merged];
    await rest("instance-2");
    fs.writeFileSync(stateFile, atPut!);
    waits = [];
    await rest("instance-2");
    expect(server.get("instance-2")).toEqual([]);

    // Saved rules and waits alike keep the server's last good list while a read fails.
    const linear = { type: "linear.issue_status_changed" };
    const webhook = { type: "webhook", webhook: { hookId: "hook-1" } };
    const both = ["hooks-account:user-1", "linear-org:org-1"];
    for (const source of ["rules", "waits"] as const) {
      rules = source === "rules" ? [{ triggers: [linear, webhook] }] : [];
      waits = source === "waits" ? [linear, webhook].map(filter => ({ ...filter, waitUntil }) as RoutineEventFilter) : [];
      failing = null;
      await rest("instance-2");
      expect(server.get("instance-2")).toEqual(both);
      for (failing of ["linear", "hooks"] as const) {
        await rest("instance-2");
        expect(server.get("instance-2")).toEqual(both);
        expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(expect.any(String));
      }
    }

    // The disk can't forget the installed list: the server keeps it, or that list wanted again would read as installed.
    failing = null;
    const unwritable = `${stateFile}.${process.pid}.tmp`;
    fs.mkdirSync(unwritable);
    waits = [merged];
    await rest("instance-2");
    expect(server.get("instance-2")).toEqual(both);
    expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(expect.any(String));
    fs.rmdirSync(unwritable);
    await rest("instance-2");
    expect(server.get("instance-2")).toEqual([repo]);
    expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(null);
  });

  it("a computer that just took a moved one's Scouts registers its wakes with no rest save, and says when the server doesn't have them", async () => {
    const runtime = {
      projectId: "project-1", projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "ade-wake-move-")),
      sessionService: { list: () => [] }, laneService: { list: async () => [] }, db: { getJson: () => null, all: () => [] },
      prWatchService: { listActiveWatchSnapshots: () => [{ repoOwner: "acme", repoName: "widgets", githubPrNumber: 7, headSha: null, updatedAt: null, checksPending: false }] },
      agentChatService: { eventWaitFilters: () => [{ type: "github.pr_merged", repo: "acme/widgets", numbers: [42], waitUntil: "2099-01-01T00:00:00Z" }] },
    } as unknown as AdeRuntime;
    let up = true;
    let whole = true;
    const answers = async <T,>(value: T): Promise<T> => { if (!up) throw new Error("502"); return value; };
    const putEventWakes = vi.fn((_instance: string, topics: string[], _filters?: Record<string, RoutineEventFilter[]>) => answers({ topics, waitFilterVersion: 1 }));
    const setPrWakes = vi.fn((_instance: string, list: unknown[]) => answers({ watches: list.length, serverWatched: true }));
    const flushChats = vi.fn(async () => ({}) as CloudChatUploadPendingResult);
    const onPrWakesSynced = vi.fn();
    const saver = createCloudRestSave({
      onPrWakesSynced,
      adeHome: fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-move-")), instanceId: "instance-new", logger: { info: () => {}, warn: () => {} },
      api: async () => ({ putEventWakes, setPrWakes }) as unknown as CloudApiClient, machineKey: () => "machine-new", accountUserId: () => "user-1",
      // Its texted Scout's home isn't written yet, so nothing here names the hook.
      textsHookId: () => null, openRuntimes: async () => (whole ? [{ projectId: "project-1", runtime }] : [{ projectId: "project-1", runtime }, null]), flushChats,
    });

    up = false;
    expect(await saver.registerWakes({ textsHookId: "hook-texts" })).toEqual({ events: "failed", prs: "failed" });
    up = true;
    // A project that doesn't open: the server has no list of this computer yet, so it gets what is known, each time there is news.
    whole = false;
    for (const hook of ["hook-texts", "hook-new-texts"]) {
      for (const call of [putEventWakes, setPrWakes]) call.mockClear();
      expect(await saver.registerWakes({ textsHookId: hook })).toEqual({ events: "unconfirmed", prs: "unconfirmed" });
      const [instance, topics, filters] = putEventWakes.mock.calls[0]!;
      expect([instance, [...topics].sort()]).toEqual(["instance-new", ["github-repo:acme/widgets", "hooks-account:user-1"]]);
      expect(JSON.stringify(filters!["hooks-account:user-1"])).toContain(hook);
      expect(setPrWakes.mock.calls).toEqual([["instance-new", [expect.objectContaining({ prNumber: 7 })], expect.anything()]]);
      // The server doesn't watch the PRs of the project that didn't open: the computer goes on waking itself.
      expect(onPrWakesSynced).toHaveBeenLastCalledWith(false);
    }
    // It opens, and its events are ones the server has already: the list is whole now.
    whole = true;
    expect(await saver.registerWakes({ textsHookId: "hook-new-texts" })).toEqual({ events: "confirmed", prs: "confirmed" });
    expect([putEventWakes.mock.calls.length, setPrWakes.mock.calls.length]).toEqual([1, 2]);
    expect(onPrWakesSynced).toHaveBeenLastCalledWith(true);

    // From here the server has a whole list, which a part of one never replaces.
    whole = false;
    for (const call of [putEventWakes, setPrWakes]) call.mockClear();
    expect(await saver.registerWakes({ textsHookId: "hook-other" })).toEqual({ events: "unconfirmed", prs: "unconfirmed" });
    expect([putEventWakes.mock.calls, setPrWakes.mock.calls]).toEqual([[], []]);
    expect(flushChats).not.toHaveBeenCalled();
  });

  it("keeps a chat wait beside a saved rule the server can't check in full, and every event of that rule", () => {
    const activeHours = { start: "09:00", end: "17:00", timezone: "UTC" };
    const wait: RoutineEventFilter = { type: "linear.issue_status_changed", linearIssue: "DAEX-42", waitUntil: "2099-01-01T00:00:00Z" };
    const subscriptions = (waits: RoutineEventFilter[]) => eventWakeSubscriptions([{
      projectId: "project-1",
      linearIngressService: { getStatus: () => ({ organizationId: "org-1" }) },
      automationService: { listRules: () => [{ triggers: [{ type: "linear.issue_created", team: "Core", activeHours }] }] },
      agentChatService: { eventWaitFilters: () => waits },
    } as unknown as AdeRuntime], "user-1");
    expect(subscriptions([])).toEqual({ topics: ["linear-org:org-1"], filters: {} });
    expect(subscriptions([wait])).toEqual({
      topics: ["linear-org:org-1"],
      filters: { "linear-org:org-1": [{ type: "linear.issue_created" }, wait] },
    });
  });

  it("caps overflowing wait filters and chunks large number lists without degrading to unfiltered", () => {
    const manyBranches: RoutineEventFilter[] = Array.from({ length: ROUTINE_EVENT_FILTERS_PER_TOPIC + 5 }, (_, index) => ({
      type: "github.pr_merged",
      repo: "acme/overflow",
      targetBranch: `release-${index}`,
      numbers: [index + 1],
    }));
    const manyNumbers: RoutineEventFilter = {
      type: "github.pr_merged",
      repo: "acme/chunked",
      numbers: Array.from({ length: ROUTINE_EVENT_NUMBERS_MAX + 5 }, (_, index) => index + 1),
    };
    const runtime = {
      projectId: "project-1",
      projectRoot: "/nowhere",
      automationService: { listRules: () => [] },
      agentChatService: { eventWaitFilters: () => [...manyBranches, manyNumbers].map(filter => ({ ...filter, waitUntil: "2099-01-01T00:00:00Z" })) },
    } as unknown as AdeRuntime;

    const result = eventWakeSubscriptions([runtime], "user-1");
    expect(result.waitsUncovered).toBe(true);
    expect(result.topics).toEqual(["github-repo:acme/chunked", "github-repo:acme/overflow"]);
    // Overflow stays capped at ROUTINE_EVENT_FILTERS_PER_TOPIC, never omitted (unfiltered).
    expect(result.filters["github-repo:acme/overflow"]).toHaveLength(ROUTINE_EVENT_FILTERS_PER_TOPIC);
    // > ROUTINE_EVENT_NUMBERS_MAX numbers splits into valid chunks without dropping or broadening.
    expect(result.filters["github-repo:acme/chunked"]).toHaveLength(2);
    expect(result.filters["github-repo:acme/chunked"]![0]!.numbers).toHaveLength(ROUTINE_EVENT_NUMBERS_MAX);
    expect(result.filters["github-repo:acme/chunked"]![1]!.numbers).toEqual([
      ROUTINE_EVENT_NUMBERS_MAX + 1,
      ROUTINE_EVENT_NUMBERS_MAX + 2,
      ROUTINE_EVENT_NUMBERS_MAX + 3,
      ROUTINE_EVENT_NUMBERS_MAX + 4,
      ROUTINE_EVENT_NUMBERS_MAX + 5,
    ]);
  });

  it("fits long CLI history to the byte budget while preserving the active TUI, colors and whole characters", async () => {
    const history = "first line\r\n" + "\x1b[36mhistory ✓\x1b[0m\r\n".repeat(1500);
    const alt = "\x1b[?1049h\x1b[H\x1b[?1003h\x1b[?2004h\x1b[32mcurrent ✓\x1b[0m";
    const saved = await replayCloudTerminal(history + alt, 2048, 80, 24);
    expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(2048);
    expect(saved).not.toContain("first line");
    expect(saved).toContain("history ✓");
    expect(saved).toContain("\x1b[32mcurrent ✓");
    expect(saved).not.toContain("\x1b[?");
    expect(saved).not.toContain("\uFFFD");
  });

  it("uploads spawnKind and chatSessionId on saved CLI subagents and attached shells and re-saves when lineage changes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-save-nesting-"));
    try {
      const sessions = [
        {
          id: "cli-sub-1",
          resumeMetadata: { launch: { credentialId: "default" }, inheritedUnattended: true },
          laneId: "lane-1",
          laneName: "feature",
          tracked: true,
          transcriptPath: path.join(dir, "cli-sub-1.log"),
          toolType: "codex",
          title: "impl:sweep",
          status: "completed",
          startedAt: "2026-12-24T10:00:00.000Z",
          lastActivityAt: "2026-12-24T10:01:00.000Z",
          orchestrationParentSessionId: "chat-parent-1",
          spawnKind: "subagent" as "subagent" | "peer",
          chatSessionId: null as string | null,
          workGroup: null as { id: string; name: string } | null,
        },
        {
          id: "shell-1",
          laneId: "lane-1",
          laneName: "feature",
          tracked: true,
          transcriptPath: path.join(dir, "shell-1.log"),
          toolType: "shell",
          title: "Shell",
          status: "completed",
          startedAt: "2026-12-24T10:00:00.000Z",
          lastActivityAt: "2026-12-24T10:01:00.000Z",
          orchestrationParentSessionId: null as string | null,
          spawnKind: null as "subagent" | "peer" | null,
          chatSessionId: "chat-parent-1",
        },
      ];
      let live: string | null = null;
      let ready = false;
      const runtime = {
        projectId: "project-1",
        projectRoot: dir,
        sessionService: {
          list: () => [...sessions, { ...sessions[1], id: "private-login", authOnly: true }],
          get: (id: string) => sessions.find((entry) => entry.id === id) ?? null,
        },
        laneService: {
          list: async () => [{ id: "lane-1", name: "feature", color: "#3b82f6", worktreePath: null }],
        },
        ptyService: {
          getTranscriptWindow: () => ({ endOffset: 12 }),
          terminalSnapshotPath: (id: string) => path.join(dir, `${id}.snap.json`),
          readCloudTerminalSnapshot: async () => live,
          readTranscriptTail: async ({ raw }: { raw: boolean }) => !ready ? "" : raw
            ? "old progress\r\x1b[K\x1b[32mfinished cleanly\x1b[0m\r\n\x1b[31mBearer abcdefghijklmnop\x1b[0m"
            : "finished cleanly\n",
        },
      } as unknown as AdeRuntime;

      const uploads: Array<{ sessionId: string; row: Record<string, unknown>; text: string; format: string }> = [];
      const api = {
        reportCliActivity: vi.fn(async () => ({ ok: true })),
        putSessionCopy: vi.fn(async (_machine: string, sessionId: string, payload: Omit<typeof uploads[number], "sessionId">) => {
          uploads.push({ sessionId, ...payload });
          return { ok: true };
        }),
      } as unknown as CloudApiClient;

      let editedAt: number | undefined;
      const saver = createCloudRestSave({
        adeHome: dir,
        instanceId: "inst-1",
        logger: { info: () => {}, warn: () => {} },
        api: async () => api,
        machineKey: () => "mk-1",
        openRuntimes: async () => [{ projectId: "project-1", runtime }],
        flushChats: async () => ({}) as CloudChatUploadPendingResult,
        accountUserId: () => null,
        sessionEditedAt: (id) => (id === "cli-sub-1" ? editedAt : undefined),
      });

      const run = () => saver.save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });
      const saveLive = (id: string, edge: "start" | "end") => saver.saveCli(runtime, "registry-id", id, edge);
      sessions[0]!.tracked = false;
      await saveLive("cli-sub-1", "start");
      await saveLive("shell-1", "end");
      expect(uploads).toHaveLength(0);
      sessions[0]!.tracked = true;
      await saveLive("private-login", "start");
      expect(api.reportCliActivity).not.toHaveBeenCalled();
      await saver.saveCli(runtime, "registry-id", "cli-sub-1", "start", "human-turn");
      ready = true;
      await Promise.all([saveLive("cli-sub-1", "end"), saveLive("cli-sub-1", "end")]);
      expect(api.reportCliActivity).toHaveBeenCalledTimes(2);
      expect(api.reportCliActivity).toHaveBeenCalledWith("mk-1", "cli-sub-1", "inst-1", "human-turn");
      expect(uploads).toHaveLength(0);
      // Only the ordinary rest pass can upload a screen.
      await run();
      expect(uploads).toHaveLength(2);
      const cold = uploads.find((u) => u.sessionId === "cli-sub-1")!;
      expect(cold.format).toBe("xterm");
      expect(cold.text).toContain("\x1b[32mfinished cleanly");
      expect(cold.text).toContain("\x1b[31m[REDACTED]");
      expect(cold.text).not.toMatch(/old progress|abcdefghijklmnop/);
      expect(uploads.some((u) => u.sessionId === "private-login")).toBe(false);
      expect(uploads.find((u) => u.sessionId === "cli-sub-1")?.row).toMatchObject({
        kind: "cli",
        cliRoute: { credentialId: "default", inheritedUnattended: true },
        parentChatId: "chat-parent-1",
        spawnKind: "subagent",
        chatSessionId: null,
      });
      expect(uploads.find((u) => u.sessionId === "shell-1")?.row).toMatchObject({
        kind: "shell",
        parentChatId: null,
        spawnKind: null,
        chatSessionId: "chat-parent-1",
      });

      // Unchanged state skips re-upload.
      uploads.length = 0;
      await run();
      expect(uploads).toHaveLength(0);

      // A change of route alone updates the screen copy, without exposing device-local ids.
      sessions[0]!.resumeMetadata!.launch.credentialId = "private-device-id";
      await run();
      expect(uploads.map((upload) => upload.row.cliRoute)).toEqual([{ requiresLocalKey: true, inheritedUnattended: true }]);
      uploads.length = 0;
      // Changing spawnKind updates the mark and re-uploads that session.
      sessions[0]!.spawnKind = "peer";
      await run();
      expect(uploads).toHaveLength(1);
      expect(uploads[0]).toMatchObject({
        sessionId: "cli-sub-1",
        row: { spawnKind: "peer", parentChatId: "chat-parent-1" },
      });

      // So does its Workstream Group, and leaving it.
      uploads.length = 0;
      for (const workGroup of [{ id: "wg-1", name: "Group" }, null]) {
        sessions[0]!.workGroup = workGroup;
        await run();
      }
      expect(uploads.map((upload) => upload.row.workGroup)).toEqual([{ id: "wg-1", name: "Group" }, null]);

      // Saved in the group, taken out of it on the account while asleep, put back while awake: the row is as it
      // was last saved, and the copy is not.
      sessions[0]!.workGroup = { id: "wg-1", name: "Group" };
      await run();
      uploads.length = 0;
      editedAt = 5;
      await run();
      await run();
      expect(uploads.map((upload) => upload.row.workGroup)).toEqual([{ id: "wg-1", name: "Group" }]);

      // A checkpoint from an older brain may contain interactive modes and a
      // credential split across SGR boundaries. No transcript offset changes.
      uploads.length = 0;
      fs.writeFileSync(path.join(dir, "cli-sub-1.snap.json"), JSON.stringify({
        serialized: "\x1b[36mcheckpoint\x1b[0m\r\nBearer abcde\x1b[31mfghijklmnop\x1b[0m" +
          "\x1b]52;c;clipboard\x07\x1b[6n\x1b[c\x1b[>c" +
          [1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004].map((n) => "\x1b[?" + n + "h").join(""),
      }));
      await run();
      expect(uploads[0]?.text).toBe("\x1b[36mcheckpoint\x1b[0m\r\n\x1b[0m[REDACTED]");
      live = "\x1b[32mnewest paint\x1b[0m";
      await run();
      await run();
      expect(uploads.slice(1)).toMatchObject([{ format: "xterm", text: live }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves what a chat posted to a pull request under that chat, never what it only filed, and leaves room for cited proof", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-posted-proof-")));
    const quiet = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;
    const db = await openFreshKvDb(path.join(dir, "test.db"), quiet);
    try {
      db.run("insert into projects(id, root_path, display_name, default_base_ref, created_at, last_opened_at) values ('project-1', ?, 'P', 'main', '2026-01-01', '2026-01-01')", [dir]);
      const broker = createComputerUseArtifactBrokerService({ db, projectId: "project-1", projectRoot: dir, logger: quiet });
      const prUrl = "https://github.com/acme/widgets/pull/7";
      const file = (name: string, withPrOwner = false, chatId = "helper") => {
        const source = path.join(dir, `${name}.png`);
        fs.writeFileSync(source, Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(name)]));
        return broker.ingest({
          backend: { name: "ade-cli", style: "manual" },
          inputs: [{ kind: "screenshot", title: name, path: source }],
          owners: [
            { kind: "chat_session", id: chatId },
            ...(withPrOwner ? [{ kind: "github_pr" as const, id: prUrl, relation: "published_to" as const }] : []),
          ],
        }).artifacts[0]!.id;
      };
      const cited = file("cited");
      const posted = Array.from({ length: 25 }, (_, index) => file(`posted-${index}`));
      // Filed under the lane's PR, as App Control does: one stays unposted, one is posted later.
      file("only-filed", true);
      const filedThenPosted = file("filed-then-posted", true);
      const transcripts = path.join(dir, "transcripts");
      fs.mkdirSync(transcripts);
      const says = (messageId: string, text: string) => `${JSON.stringify({ event: { type: "text", messageId, text } })}\n`;
      const transcript = path.join(transcripts, "helper.jsonl");
      fs.writeFileSync(transcript, says("m1", "Done."));
      fs.writeFileSync(path.join(transcripts, "other.jsonl"), says("m1", "Hi."));

      const saved: string[] = [];
      const saver = createCloudRestSave({
        adeHome: dir,
        instanceId: "inst-1",
        logger: { info: () => {}, warn: () => {} },
        api: async () => ({
          putSavedChatProof: async (_machine: string, chatId: string, artifactId: string) => {
            expect(chatId).toBe("helper");
            saved.push(artifactId);
          },
        }) as unknown as CloudApiClient,
        machineKey: () => "mk-1",
        openRuntimes: async () => [{
          projectId: "project-1",
          runtime: {
            paths: { chatTranscriptsDir: transcripts },
            sessionService: { list: () => [{ id: "helper", toolType: "claude-chat" }, { id: "other", toolType: "claude-chat" }] },
            computerUseArtifactBrokerService: broker,
          } as unknown as AdeRuntime,
        }],
        flushChats: async () => ({}) as CloudChatUploadPendingResult,
        accountUserId: () => null,
        savedChats: () => new Map([["helper", 1], ["other", 1]]),
        proofFfmpeg: async () => null,
      });
      const save = async () => {
        saved.length = 0;
        await saver.saveProof({ chatIds: ["helper", "other"], budgetMs: 60_000 });
        return [...saved];
      };

      expect(await save()).toEqual([]);

      // Posted with no new line in the chat: the picture goes, and only that one.
      broker.linkArtifactsToPullRequest({ artifactIds: [filedThenPosted], prUrl });
      expect(await save()).toEqual([filedThenPosted]);
      expect(await save()).toEqual([]);

      // Posts stop at their share of the chat's room; a picture cited after them still goes.
      broker.linkArtifactsToPullRequest({ artifactIds: posted, prUrl });
      expect(await save()).toHaveLength(19);
      fs.appendFileSync(transcript, says("m2", `![It](ade-proof://${cited})`));
      expect(await save()).toEqual([cited]);

      // Same files, but now the helper is a personal machine. Only the
      // citation it owns goes to the Cloud parent, even on a later backfill.
      const other = file("private", false, "other");
      const rejected = file("rejected");
      fs.writeFileSync(transcript, says("m3", "![It](ade-pro") + says("m3", `of://${cited}) ![Other](ade-proof://${other}) ![Skipped](ade-proof://${rejected})`));
      const foreign = "remote:device:parent";
      configureExternalChatStore(null);
      rememberExternalChat(foreign, { machineKey: "cloud", machineName: null, permissionLevel: null });
      const uploaded: string[] = [];
      let account = "owner";
      const request = () => saveHelperProof({
        db, projectId: "project-1", transcripts, broker, logger: quiet,
        parentOf: () => foreign, account: () => account,
        client: () => ({
          savedChatProofList: async () => ({ machineKey: "moved", copy: "generation", artifactIds: uploaded }),
          putHelperProof: async (machine, parent, id, copy, bytes) => {
            expect([machine, parent, copy]).toEqual(["moved", "parent", "generation"]);
            if (id === rejected) throw new CloudApiError("Unsupported", "proof_unsupported", 415);
            uploaded.push(id);
            return { ok: true, bytes: bytes.byteLength };
          },
        }),
      }, "helper", () => true);
      try {
        const stale = request();
        account = "changed";
        expect(await stale).toBe("retry");
        expect(uploaded).toEqual([]);
        account = "owner";
        expect(await request()).toBe("done");
        expect(await request()).toBe("done");
        expect(uploaded).toEqual([cited]);

        // A personal helper can finish minutes before the first Cloud turn.
        // A concurrent startup scan must not cancel the pending upload.
        db.run("insert into lanes(id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at) values ('lane', 'project-1', 'L', 'main', 'main', ?, 'active', '2026-01-01')", [dir]);
        db.run("insert into terminal_sessions(id, lane_id, title, status, started_at, transcript_path) values ('helper', 'lane', 'Helper', 'completed', '2026-01-01', ?)", [transcript]);
        db.run("insert into session_spawn_lineage(session_id, orchestration_parent_session_id, spawn_kind) values ('helper', ?, 'subagent')", [foreign]);
        const lookup = vi.fn(async () => ({ machineKey: "cloud", copy: null, artifactIds: [] }));
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const saver = createHelperProofSaver({
          db, projectId: "project-1", transcripts, broker, logger: quiet,
          parentOf: () => foreign, account: () => account, flush: async () => {},
          client: () => ({ savedChatProofList: lookup, putHelperProof: async () => { throw new Error("No copy"); } }),
        });
        try {
          saver.backfill();
          // After a restart we only know about this turn from the saved transcript.
          await vi.advanceTimersByTimeAsync(70_000);
          expect(lookup).toHaveBeenCalledWith("cloud", "parent");
          expect(lookup).toHaveBeenCalledTimes(3);
          lookup.mockClear();
          saver.noteTurnEnded("helper");
          await vi.advanceTimersByTimeAsync(4_000);
          saver.backfill();
          await vi.advanceTimersByTimeAsync(66_000);
          expect(lookup).toHaveBeenCalledTimes(3);
          saver.noteChatDeleted("helper");
          await vi.advanceTimersByTimeAsync(3_600_000);
          expect(lookup).toHaveBeenCalledTimes(3);
          await vi.advanceTimersByTimeAsync(30 * 60_000);
          saver.backfill();
          await vi.advanceTimersByTimeAsync(150_000);
          expect(lookup).toHaveBeenCalledTimes(4);
        } finally {
          saver.dispose();
          vi.useRealTimers();
        }
      } finally {
        configureExternalChatStore(null);
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("confirms github.workflow_run_completed waits on workflowRunWaits and falls back on HTTP 400 from an older directory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rest-wf-waits-"));
    try {
      const waitUntil = "2099-01-01T00:00:00Z";
      const prWait: RoutineEventFilter = { type: "github.pr_merged", repo: "acme/widgets", numbers: [42], waitUntil };
      const wfWait: RoutineEventFilter = { type: "github.workflow_run_completed", repo: "acme/widgets", workflow: "ci.yml", branch: "main", waitUntil };
      const setCloudCoverageProblem = vi.fn();
      const runtime = {
        projectId: "project-1",
        projectRoot: dir,
        sessionService: { list: () => [] },
        laneService: { list: async () => [] },
        automationService: { listRules: () => [], eventWaits: { setCloudCoverageProblem } },
        agentChatService: { eventWaitFilters: () => [prWait, wfWait] },
      } as unknown as AdeRuntime;

      // 1. Older directory rejects workflow_run_completed with 400: retry drops only the workflow wait,
      // registers the PR wait cleanly, and leaves coverage unconfirmed.
      const calls: Array<{ topics: string[]; filters?: Record<string, RoutineEventFilter[]> }> = [];
      let rejectWorkflow = true;
      let advertiseWorkflow = false;
      const api = {
        putGitSummary: async () => ({ kept: false }),
        setPrWakes: async () => ({ watches: 0, serverWatched: true }),
        putEventWakes: vi.fn(async (_instance: string, topics: string[], filters?: Record<string, RoutineEventFilter[]>) => {
          calls.push({ topics, filters });
          if (rejectWorkflow && Object.values(filters ?? {}).some(list => list.some(f => f.type === "github.workflow_run_completed"))) {
            throw Object.assign(new Error("Invalid event wait filters."), { status: 400 });
          }
          return { topics, waitFilterVersion: 1 as const, ...(advertiseWorkflow ? { workflowRunWaits: true as const } : {}) };
        }),
      } as unknown as CloudApiClient;

      const runSave = () => createCloudRestSave({
        adeHome: path.join(dir, "home"),
        instanceId: "instance-wf",
        logger: { info: () => {}, warn: () => {} },
        api: async () => api,
        machineKey: () => "machine-wf",
        accountUserId: () => "user-1",
        openRuntimes: async () => [{ projectId: "project-1", runtime }],
        flushChats: async () => ({}) as CloudChatUploadPendingResult,
      }).save({ budgetMs: 60_000, reason: "idle", stillIdle: () => true });

      await runSave();
      expect(calls).toHaveLength(2);
      expect(calls[1]!.topics).toEqual(["github-repo:acme/widgets"]);
      expect(calls[1]!.filters?.["github-repo:acme/widgets"]).toEqual([prWait]);
      expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(expect.stringMatching(/could not confirm/i));

      // 2. Directory accepts 200 without workflowRunWaits: still unconfirmed.
      rejectWorkflow = false;
      await runSave();
      expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(expect.stringMatching(/could not confirm/i));

      // 3. Upgraded directory returns workflowRunWaits: true -> confirmed and clears coverage problem.
      advertiseWorkflow = true;
      await runSave();
      expect(setCloudCoverageProblem).toHaveBeenLastCalledWith(null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
