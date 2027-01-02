import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerPool, type CodexAppServerClient, type CodexAppServerLine } from "./codexAppServerPool";

type FakeAppServer = ChildProcessWithoutNullStreams & {
  /** What ADE wrote to the app-server, one parsed JSON-RPC message per line. */
  written: CodexAppServerLine[];
  /** A line from the app-server. */
  say: (line: CodexAppServerLine) => void;
};

function fakeAppServer(): FakeAppServer {
  const proc = new EventEmitter() as FakeAppServer;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  proc.written = [];
  Object.assign(proc, {
    stdout,
    stderr,
    // The process-exit hook uses real tree cleanup. Keep it on this fake child.
    pid: undefined,
    kill: () => true,
    exitCode: null,
    stdin: {
      writable: true,
      on: () => {},
      write: (chunk: string) => {
        for (const line of chunk.split("\n").filter(Boolean)) proc.written.push(JSON.parse(line));
        return true;
      },
    },
  });
  proc.say = (line) => stdout.write(`${JSON.stringify(line)}\n`);
  return proc;
}

/** Lets readline hand the written lines over (and any setImmediate flush run). */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function chat(label: string, threads: string[] = []) {
  const owned = new Set(threads);
  const delivered: CodexAppServerLine[] = [];
  const exits: Array<number | null> = [];
  const client: CodexAppServerClient = {
    label,
    ownsThread: (threadId) => owned.has(threadId),
    awaitingThread: () => owned.size === 0,
    deliver: (line) => { delivered.push(line); },
    onProcessError: () => {},
    onProcessExit: (code) => { exits.push(code); },
  };
  return { client, owned, delivered, exits };
}

function setup() {
  const proc = fakeAppServer();
  const terminate = vi.fn(() => null);
  const pool = createCodexAppServerPool({
    terminate,
    threadIdOf: (params) => {
      const record = params as { threadId?: string; thread?: { id?: string } } | undefined;
      return record?.threadId ?? record?.thread?.id;
    },
    parseLine: (raw) => {
      try { return JSON.parse(raw) as CodexAppServerLine; } catch { return null; }
    },
    onStderr: () => {},
  });
  const host = pool.acquire({ key: "same-launch", spawn: () => proc });
  return { proc, terminate, pool, host };
}

describe("codexAppServerPool", () => {
  it("gives each chat on a shared app-server only its own thread's events, approvals and responses", async () => {
    const { proc, pool, host } = setup();
    const a = chat("chat-a", ["thread-a"]);
    const b = chat("chat-b", ["thread-b"]);
    host.attach(a.client);
    expect(pool.acquire({ key: "same-launch", spawn: () => fakeAppServer() })).toBe(host);
    host.attach(b.client);

    const id = host.nextRequestId();
    const answered: CodexAppServerLine[] = [];
    host.expectResponse(id, a.client, (line) => answered.push(line));
    proc.say({ method: "item/agentMessage/delta", params: { threadId: "thread-a", delta: "secret of a" } });
    proc.say({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId: "thread-b", command: "rm -rf build" } });
    proc.say({ method: "account/rateLimits/updated", params: { rateLimits: {} } });
    proc.say({ id, result: { ok: true } });
    await settle();

    expect(a.delivered.map((line) => line.method)).toEqual(["item/agentMessage/delta", "account/rateLimits/updated"]);
    expect(b.delivered.map((line) => line.method)).toEqual(["item/commandExecution/requestApproval", "account/rateLimits/updated"]);
    expect(answered).toEqual([{ id, result: { ok: true } }]);
  });

  it("holds a new thread's first lines for the chat that starts it, and keeps a departed chat's lines from the others", async () => {
    const { proc, host, terminate } = setup();
    const starting = chat("chat-starting");
    const other = chat("chat-other", ["thread-other"]);
    host.attach(starting.client);
    host.attach(other.client);

    // Codex announces a new thread before thread/start answers with its id.
    proc.say({ method: "thread/started", params: { thread: { id: "thread-new" } } });
    proc.say({ method: "mcpServer/startupStatus/updated", params: { threadId: "thread-new", status: "starting" } });
    await settle();
    expect(starting.delivered).toEqual([]);
    expect(other.delivered).toEqual([]);

    const id = host.nextRequestId();
    host.expectResponse(id, starting.client, () => { starting.owned.add("thread-new"); });
    proc.say({ id, result: { thread: { id: "thread-new" } } });
    await settle();
    await settle();
    expect(starting.delivered.map((line) => line.method)).toEqual(["thread/started", "mcpServer/startupStatus/updated"]);

    // The chat leaves; its interrupted turn still reports, and still asks.
    expect(host.detach(starting.client, ["thread-new"])).toBe(1);
    proc.say({ method: "turn/completed", params: { threadId: "thread-new", turn: { id: "t1", status: "interrupted" } } });
    proc.say({ id: 9, method: "item/fileChange/requestApproval", params: { threadId: "thread-new" } });
    await settle();
    expect(other.delivered).toEqual([]);
    expect(proc.written).toContainEqual(expect.objectContaining({ id: 9, error: expect.objectContaining({ code: -32001 }) }));
    expect(terminate).not.toHaveBeenCalled();
  });

  it.each(["missing reply", "missing close"])("keeps peers running after an unsubscribe timeout (%s) until the last detach", async (failure) => {
    const { proc, pool, host, terminate } = setup();
    const leaving = chat("chat-leaving", ["thread-leaving"]);
    const staying = chat("chat-staying", ["thread-staying"]);
    host.attach(leaving.client);
    host.attach(staying.client);

    expect(host.detach(leaving.client, ["thread-leaving"])).toBe(1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const release = host.unloadReleasedThread("thread-leaving", 10_000);
      if (failure === "missing close") {
        proc.say({ id: proc.written[0]!.id, result: { status: "unsubscribed" } });
      }
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(release).resolves.toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
    // No new chat joins the retired process...
    const replacement = fakeAppServer();
    expect(pool.acquire({ key: "same-launch", spawn: () => replacement })).not.toBe(host);
    // ...but the chat still on it keeps its process (and its turn) alive.
    expect(terminate).not.toHaveBeenCalled();
    expect(staying.exits).toEqual([]);
    const turn = { method: "turn/completed", params: { threadId: "thread-staying" } };
    proc.say(turn);
    await settle();
    expect(staying.delivered).toContainEqual(turn);
    // The leaving chat's thread is still loaded there, so its writer lock
    // blocks a resume anywhere else: the pool unloads it on request, and
    // never a thread a chat still on the process owns.
    await expect(pool.unloadReleasedThread({ threadId: "thread-staying", timeoutMs: 1_000 }))
      .resolves.toEqual({ found: 0, unloaded: false });
    const unloading = pool.unloadReleasedThread({ threadId: "thread-leaving", timeoutMs: 1_000 });
    await settle();
    const unsubscribe = proc.written.filter((line) => line.method === "thread/unsubscribe").at(-1);
    expect(unsubscribe).toMatchObject({ params: { threadId: "thread-leaving" } });
    proc.say({ id: unsubscribe!.id, result: { status: "unsubscribed" } });
    proc.say({ method: "thread/closed", params: { threadId: "thread-leaving" } });
    await expect(unloading).resolves.toEqual({ found: 1, unloaded: true });
    // The last chat leaving stops it, as it does for any shared process.
    expect(host.detach(staying.client, ["thread-staying"])).toBe(0);
    expect(terminate).toHaveBeenCalledWith(proc, null);
  });

  it.each(["closed", "missing reply", "missing close"])("handles a late thread after its chat leaves (%s) without interrupting peers", async (outcome) => {
    const { proc, pool, host, terminate } = setup();
    const leaving = chat("chat-leaving");
    const staying = chat("chat-staying", ["thread-staying"]);
    host.attach(leaving.client);
    host.attach(staying.client);

    const startId = host.nextRequestId();
    const leavingHeard = vi.fn();
    host.expectResponse(startId, leaving.client, leavingHeard);
    host.detach(leaving.client);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      proc.say({ id: startId, result: { thread: { id: "thread-orphan" } } });
      await settle();
      expect(leavingHeard).not.toHaveBeenCalled();
      const unsubscribe = proc.written[0]!;
      expect(unsubscribe).toMatchObject({ method: "thread/unsubscribe", params: { threadId: "thread-orphan" } });
      if (outcome !== "missing reply") proc.say({ id: unsubscribe.id, result: { status: "unsubscribed" } });
      if (outcome === "closed") proc.say({ method: "thread/closed", params: { threadId: "thread-orphan" } });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(pool.size()).toBe(outcome === "closed" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
    const turn = { method: "turn/completed", params: { threadId: "thread-staying" } };
    proc.say(turn);
    await settle();
    expect(staying.delivered).toEqual([turn]);

    proc.emit("exit", null, "SIGKILL");
    expect(staying.exits).toEqual([null]);
    expect(leaving.exits).toEqual([]);
    expect(terminate).not.toHaveBeenCalled();

    const nextProc = fakeAppServer();
    const next = pool.acquire({ key: "same-launch", spawn: () => nextProc });
    const only = chat("chat-only", ["thread-only"]);
    next.attach(only.client);
    expect(next.detach(only.client, ["thread-only"])).toBe(0);
    expect(terminate).toHaveBeenCalledWith(nextProc, null);
    nextProc.emit("exit", 0, null);
  });

  it("keeps the stderr tail whole when a character is split across chunks or at the tail's edge", async () => {
    const { proc, host } = setup();
    const stderr = proc.stderr as PassThrough;
    const emoji = Buffer.from("😀", "utf8");
    // A four-byte character arrives in two chunks.
    stderr.write(Buffer.concat([Buffer.from("crash "), emoji.subarray(0, 2)]));
    stderr.write(emoji.subarray(2));
    await settle();
    expect(host.stderrTail()).toBe("crash 😀");

    // The tail keeps 4,000 code units; a cut there would leave half the emoji.
    stderr.write(Buffer.from(`😀${"a".repeat(3_999)}`, "utf8"));
    await settle();
    expect(host.stderrTail()).toBe("a".repeat(3_999));
  });

  it("buffers early subagent child events and approval requests until the parent registers the child thread", async () => {
    const { proc, host } = setup();
    const chatA = chat("chat-a", ["thread-a"]);
    const chatB = chat("chat-b", ["thread-b"]);
    chatA.client.acceptsSubagents = () => true;
    host.attach(chatA.client);
    host.attach(chatB.client);

    // Child thread's opening approval request arrives before chat-a registers child-1.
    proc.say({
      id: 901,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "child-1", command: "ls" },
    });
    await settle();
    // Must NOT be immediately refused with -32001.
    expect(proc.written.some((msg) => msg.id === 901 && msg.error?.code === -32001)).toBe(false);

    // Parent thread's notification arrives and registers child-1.
    chatA.owned.add("child-1");
    proc.say({ method: "item/started", params: { threadId: "thread-a" } });
    await settle();
    expect(chatA.delivered).toContainEqual(expect.objectContaining({ id: 901, method: "item/commandExecution/requestApproval" }));
    expect(chatB.delivered).toHaveLength(0);
  });

  it("keeps a child thread's lines as long as its chat waits for the drive, and ten seconds after that", async () => {
    const { proc, host } = setup();
    const chatA = chat("chat-a", ["thread-a"]);
    const chatB = chat("chat-b", ["thread-b"]);
    let holding = true;
    chatA.client.acceptsSubagents = () => true;
    chatA.client.holdsLines = () => holding;
    // Its own limit covers these lines too. The pool drops none meanwhile.
    const counted: number[] = [];
    chatA.client.noteHeldBytes = (bytes) => counted.push(bytes);
    host.attach(chatA.client);
    host.attach(chatB.client);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const ask = (id: number, threadId: string) => proc.say({ id, method: "item/commandExecution/requestApproval", params: { threadId } });
      ask(1, "child-1");
      ask(2, "never-registered");
      await settle();
      await vi.advanceTimersByTimeAsync(110_000);
      expect(proc.written).toEqual([]);
      expect(counted).toHaveLength(2);
      expect(Math.min(...counted)).toBeGreaterThan(50);

      // The drive answers: the held notice registers the child.
      holding = false;
      chatA.owned.add("child-1");
      await vi.advanceTimersByTimeAsync(100);
      expect(chatA.delivered.map((line) => line.id)).toEqual([1]);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(proc.written.map((line) => [line.id, line.error?.code])).toEqual([[2, -32001]]);
      expect(chatB.delivered).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
