import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORKSPACE_CHUNK_BYTES,
  type WorkspaceDelta,
  type WorkspaceEntry,
  type WorkspacePeer,
} from "../../../shared/types/workspaceSync";
import { createRemoteWorkspacePeer, createWorkspaceRelayHost } from "./workspaceRelay";
import { createLocalWorkspacePeer, createWorkspaceSession } from "./workspaceSession";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanups.splice(0).reverse()) run();
});

const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const sha = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

function writeFile(root: string, relative: string, bytes: Buffer | string): void {
  const file = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
}

function jsonTransport(
  call: (request: Record<string, unknown>) => Promise<unknown>,
  onMessage?: (bytes: number) => void,
): (request: Record<string, unknown>) => Promise<unknown> {
  return async (request) => {
    const rawRequest = JSON.stringify(request);
    if (rawRequest === undefined) throw new Error("Request is not JSON serializable.");
    const requestBytes = Buffer.byteLength(rawRequest, "utf8");
    onMessage?.(requestBytes);
    if (requestBytes > 12 * 1024 * 1024) throw new Error(`Request exceeded 12 MiB: ${requestBytes}`);
    const reply = await call(JSON.parse(rawRequest) as Record<string, unknown>);
    const rawReply = JSON.stringify(reply);
    if (rawReply === undefined) throw new Error("Reply is not JSON serializable.");
    const replyBytes = Buffer.byteLength(rawReply, "utf8");
    onMessage?.(replyBytes);
    if (replyBytes > 12 * 1024 * 1024) throw new Error(`Reply exceeded 12 MiB: ${replyBytes}`);
    return JSON.parse(rawReply) as unknown;
  };
}

function expectSynchronized(left: string, right: string, relativePaths: string[]): void {
  for (const relative of relativePaths) {
    const leftBytes = fs.readFileSync(path.join(left, ...relative.split("/")));
    const rightBytes = fs.readFileSync(path.join(right, ...relative.split("/")));
    expect(rightBytes.equals(leftBytes)).toBe(true);
  }
}

describe("workspace relay transfer adapter", () => {
  it("streams and batches both directions across JSON, including large files and deletions", async () => {
    const root = tempDir("ade-relay-e2e-");
    const left = path.join(root, "source");
    const right = path.join(root, "runner");
    fs.mkdirSync(left);
    fs.mkdirSync(right);
    const smallNames: string[] = [];
    for (let index = 0; index < 36; index += 1) {
      const name = `src/small-${String(index).padStart(2, "0")}.txt`;
      smallNames.push(name);
      writeFile(left, name, Buffer.alloc(60 * 1024, 65 + index));
    }
    const binary = randomBytes(700 * 1024);
    writeFile(left, "assets/binary.bin", binary);
    writeFile(left, "empty.txt", "");
    const executable = "#!/bin/sh\necho relay\n";
    writeFile(left, "bin/run.sh", executable);
    if (process.platform !== "win32") fs.chmodSync(path.join(left, "bin", "run.sh"), 0o755);
    writeFile(left, "remove-me.txt", "delete from runner");

    const state = {
      left: path.join(root, "left-index"),
      right: path.join(root, "right-index"),
      target: path.join(root, "target-state"),
      sync: path.join(root, "sync-state"),
    };
    let host = createWorkspaceRelayHost(
      createLocalWorkspacePeer({ root: right, stateDir: state.right }),
      state.target,
    );
    cleanups.push(() => host.close());
    let applyRequests = 0;
    const readBatches: number[] = [];
    const stageOffsets: number[] = [];
    let maxWireBytes = 0;
    const open = (fresh: boolean) => {
      const local = createLocalWorkspacePeer({ root: left, stateDir: state.left });
      const remote = createRemoteWorkspacePeer(jsonTransport(async (request) => {
        if (request.type === "apply") applyRequests += 1;
        if (request.type === "readBatch") readBatches.push((request.entries as unknown[]).length);
        if (request.type === "stage") stageOffsets.push(request.offset as number);
        return host.handle(request);
      }, (bytes) => { maxWireBytes = Math.max(maxWireBytes, bytes); }));
      const session = createWorkspaceSession({ local, remote, stateDir: state.sync, fresh });
      cleanups.push(session.close);
      return session;
    };

    const first = open(true);
    const report = await first.sync();
    expect(report.conflicts).toEqual([]);
    expect(report.sent).toBeGreaterThan(0);
    expect(applyRequests).toBeGreaterThanOrEqual(2);
    expect(stageOffsets).toEqual([0, WORKSPACE_CHUNK_BYTES, WORKSPACE_CHUNK_BYTES * 2]);
    expect(maxWireBytes).toBeLessThanOrEqual(12 * 1024 * 1024);
    expectSynchronized(left, right, [...smallNames, "assets/binary.bin", "empty.txt", "bin/run.sh", "remove-me.txt"]);
    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(right, "bin", "run.sh")).mode & 0o111).not.toBe(0);
    }
    expect(fs.readdirSync(path.join(state.target, "workspace-relay", "stage"))).toEqual([]);
    first.close();

    writeFile(left, "src/small-00.txt", "source edit");
    fs.unlinkSync(path.join(left, "remove-me.txt"));
    writeFile(left, "added/left.txt", "added on source");
    const leftLarge = randomBytes(400 * 1024);
    writeFile(left, "added/left-large.bin", leftLarge);
    writeFile(right, "src/small-01.txt", "runner edit");
    fs.unlinkSync(path.join(right, "src", "small-02.txt"));
    writeFile(right, "runner-new.txt", "added on runner");
    const generated = Array.from({ length: 130 }, (_, i) => `generated/${i}.ts`);
    for (const [index, name] of generated.entries()) writeFile(right, name, `export default ${index};`);
    const runnerLarge = randomBytes(300 * 1024);
    writeFile(right, "runner-large.bin", runnerLarge);
    host.close();
    host = createWorkspaceRelayHost(
      createLocalWorkspacePeer({ root: right, stateDir: state.right }),
      state.target,
    );
    cleanups.push(() => host.close());

    applyRequests = 0;
    stageOffsets.length = 0;
    const resumed = open(false);
    const second = await resumed.sync();
    expect(second.conflicts).toEqual([]);
    expect(second.sent).toBeGreaterThan(0);
    expect(second.received).toBeGreaterThan(0);
    expect(readBatches).toEqual([128, 4]);
    expectSynchronized(left, right, generated);
    expect(applyRequests).toBeGreaterThanOrEqual(1);
    expect(maxWireBytes).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(fs.readFileSync(path.join(left, "src", "small-01.txt"), "utf8")).toBe("runner edit");
    expect(fs.existsSync(path.join(left, "src", "small-02.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(left, "runner-new.txt"), "utf8")).toBe("added on runner");
    expect(fs.readFileSync(path.join(left, "runner-large.bin")).equals(runnerLarge)).toBe(true);
    expect(fs.existsSync(path.join(left, "remove-me.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(right, "src", "small-00.txt"), "utf8")).toBe("source edit");
    expect(fs.readFileSync(path.join(right, "added", "left.txt"), "utf8")).toBe("added on source");
    expect(fs.readFileSync(path.join(right, "added", "left-large.bin")).equals(leftLarge)).toBe(true);
    expect(fs.existsSync(path.join(right, "remove-me.txt"))).toBe(false);
    expect(fs.readdirSync(path.join(state.target, "workspace-relay", "stage"))).toEqual([]);
    resumed.close();
  });

  it("resumes a staged binary from verified chunks and tolerates a lost apply acknowledgement", async () => {
    const root = tempDir("ade-relay-resume-");
    const left = path.join(root, "source");
    const right = path.join(root, "runner");
    fs.mkdirSync(left);
    fs.mkdirSync(right);
    const binary = randomBytes(700 * 1024);
    writeFile(left, "big.bin", binary);
    writeFile(left, "note.txt", "small inline file");
    const state = {
      left: path.join(root, "left-index"),
      right: path.join(root, "right-index"),
      target: path.join(root, "target-state"),
      sync: path.join(root, "sync-state"),
    };
    const host = createWorkspaceRelayHost(
      createLocalWorkspacePeer({ root: right, stateDir: state.right }),
      state.target,
    );
    cleanups.push(() => host.close());
    const seed = async (dropStageReplies: boolean) => {
      const local = createLocalWorkspacePeer({ root: left, stateDir: state.left });
      const remote = createRemoteWorkspacePeer(jsonTransport(async (request) => {
        const reply = await host.handle(request);
        if (dropStageReplies && request.type === "stage") throw new Error("connection lost after staging write");
        return reply;
      }));
      return createWorkspaceSession({ local, remote, stateDir: state.sync, fresh: false });
    };

    const first = await seed(true);
    await expect(first.sync()).rejects.toThrow("connection lost");
    first.close();
    const staged = path.join(state.target, "workspace-relay", "stage", `${sha(binary)}.part`);
    expect(fs.statSync(staged).size).toBe(WORKSPACE_CHUNK_BYTES);
    expect(fs.existsSync(path.join(right, "big.bin"))).toBe(false);

    const offsets: number[] = [];
    let droppedApply = false;
    let applyCalls = 0;
    const local = createLocalWorkspacePeer({ root: left, stateDir: state.left });
    const remote = createRemoteWorkspacePeer(jsonTransport(async (request) => {
      if (request.type === "stage") offsets.push(request.offset as number);
      if (request.type === "apply") applyCalls += 1;
      const reply = await host.handle(request);
      if (request.type === "apply" && !droppedApply) {
        droppedApply = true;
        throw new Error("apply reply lost");
      }
      return reply;
    }));
    const second = createWorkspaceSession({ local, remote, stateDir: state.sync, fresh: false });
    cleanups.push(second.close);
    const report = await second.sync();
    expect(report.conflicts).toEqual([]);
    expect(droppedApply).toBe(true);
    expect(applyCalls).toBeGreaterThanOrEqual(2);
    expect(offsets).toEqual([WORKSPACE_CHUNK_BYTES, WORKSPACE_CHUNK_BYTES * 2]);
    expect(fs.readFileSync(path.join(right, "big.bin")).equals(binary)).toBe(true);
    expect(fs.readFileSync(path.join(right, "note.txt"), "utf8")).toBe("small inline file");
    expect(fs.existsSync(staged)).toBe(false);
    second.close();
  });

  it("rejects corrupted inline bytes through the target peer's SHA validation", async () => {
    const root = tempDir("ade-relay-sha-");
    const left = path.join(root, "source");
    const right = path.join(root, "runner");
    fs.mkdirSync(left);
    fs.mkdirSync(right);
    writeFile(left, "file.txt", "expected content");
    const host = createWorkspaceRelayHost(
      createLocalWorkspacePeer({ root: right, stateDir: path.join(root, "right-index") }),
      path.join(root, "target-state"),
    );
    cleanups.push(() => host.close());
    const local = createLocalWorkspacePeer({ root: left, stateDir: path.join(root, "left-index") });
    const remote = createRemoteWorkspacePeer(jsonTransport(async (request) => {
      if (request.type === "apply" && Array.isArray(request.bytes)) {
        const resources = request.bytes as { data?: string }[];
        const first = resources[0];
        if (first?.data) {
          const bytes = Buffer.from(first.data, "base64");
          bytes[0] ^= 0xff;
          first.data = bytes.toString("base64");
        }
      }
      return host.handle(request);
    }));
    const session = createWorkspaceSession({
      local,
      remote,
      stateDir: path.join(root, "sync-state"),
      fresh: true,
    });
    cleanups.push(session.close);
    await expect(session.sync()).rejects.toThrow(/sha256/);
    expect(fs.existsSync(path.join(right, "file.txt"))).toBe(false);
  });

  it("pages large scans consistently through dropped page replies and retries", async () => {
    const entries: WorkspaceEntry[] = [];
    for (let index = 0; index < 7000; index += 1) {
      entries.push({
        path: `src/${String(index).padStart(5, "0")}-${"x".repeat(120)}.ts`,
        kind: "file",
        size: 1,
        sha256: "a".repeat(64),
      });
    }
    const deleted = Array.from({ length: 100 }, (_, index) => `gone/${String(index).padStart(3, "0")}-${"y".repeat(100)}.txt`);
    const delta: WorkspaceDelta = { cursor: "7:9", reset: true, entries, deleted };
    let peerClosed = false;
    let scanCalls = 0;
    const peer: WorkspacePeer = {
      scan: async (since) => {
        scanCalls += 1;
        if (since === undefined) return delta;
        return { cursor: "7:9", reset: false, entries: [], deleted: [] };
      },
      read: async () => Buffer.alloc(0),
      apply: async () => ({ applied: [], stale: [] }),
      close() { peerClosed = true; },
    };
    const host = createWorkspaceRelayHost(peer, tempDir("ade-relay-pages-"));
    cleanups.push(() => host.close());
    let droppedPage = false;
    let pageReplies = 0;
    let maxWireBytes = 0;
    const remote = createRemoteWorkspacePeer(jsonTransport(async (request) => {
      const reply = await host.handle(request);
      if (request.type === "scanPage") {
        pageReplies += 1;
        if (!droppedPage) {
          droppedPage = true;
          // Other commands checking the same cursor must not evict this
          // checkout's page before the caller can retry its lost reply.
          for (let i = 0; i < 5; i += 1) {
            expect(await host.handle({ type: "scan", since: delta.cursor })).toMatchObject({
              done: true, reset: false, entries: [], deleted: [],
            });
          }
          throw new Error("scan page reply lost");
        }
      }
      return reply;
    }, (bytes) => { maxWireBytes = Math.max(maxWireBytes, bytes); }));
    const result = await remote.scan();
    expect(droppedPage).toBe(true);
    expect(pageReplies).toBeGreaterThanOrEqual(2);
    expect(scanCalls).toBe(6);
    expect(result.cursor).toBe("7:9");
    expect(result.reset).toBe(true);
    expect(result.entries).toEqual(entries);
    expect(result.deleted).toEqual(deleted);
    expect(maxWireBytes).toBeGreaterThan(0);
    expect(maxWireBytes).toBeLessThanOrEqual(12 * 1024 * 1024);
    remote.close();
    host.close();
    expect(peerClosed).toBe(true);
  });
});
