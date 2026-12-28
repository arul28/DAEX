import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../desktop/src/main/services/computerUse/localComputerUse", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../../desktop/src/main/services/computerUse/localComputerUse")
  >();
  const present = { state: "present" as const, available: true, command: "fake-screencapture", detail: "stubbed" };
  return {
    ...actual,
    getLocalComputerUseCapabilities: () => ({
      platform: "darwin" as const,
      overallState: "present" as const,
      screenshot: present,
      videoRecording: present,
      appLaunch: present,
      guiInteraction: present,
      environmentInfo: present,
      proofRequirements: {
        screenshot: present,
        browser_verification: present,
        browser_trace: present,
        video_recording: present,
        console_logs: present,
      },
    }),
  };
});

const spawnSyncCalls = vi.hoisted(() => [] as Array<{ command: string; args: string[] }>);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const nodeFs = await import("node:fs");
  const { EventEmitter } = await import("node:events");
  const writeFakeCapture = (command: string, args: string[]) => {
    spawnSyncCalls.push({ command, args });
    const target = args[args.length - 1];
    if (target) {
      nodeFs.default.writeFileSync(target, "fake-capture-bytes");
    }
  };
  const mockSpawn = (command: string, args: string[] = []) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      stderr: Object.assign(new EventEmitter(), { setEncoding: () => {} }),
      kill: () => true,
    });
    setImmediate(() => {
      writeFakeCapture(command, args);
      child.emit("close", 0, null);
    });
    return child;
  };
  const mockSpawnSync = (command: string, args: string[] = []) => {
    writeFakeCapture(command, args);
    return { status: 0, stdout: "", stderr: "" };
  };
  return {
    ...actual,
    default: {
      ...actual,
      spawn: mockSpawn,
      spawnSync: mockSpawnSync,
    },
    // Stand in for `screencapture`: write the bytes the real binary would to the
    // output path (always the last argument) without touching the display.
    spawn: mockSpawn,
    spawnSync: mockSpawnSync,
  };
});

const {
  createAdeRpcRequestHandler,
  describeLaneDisplayProofRefusal,
  isExplicitProofCall,
  resolveIngestProvenance,
} = await import("./adeRpcServer");
const { createAdeCaptureRegistry } = await import("./services/proof/adeCaptureRegistry");
const {
  createProofFingerprintJudge,
  hashFile,
  ProofDuplicateError,
} = await import("../../desktop/src/main/services/computerUse/proofFingerprint");
const { createSimRecordingService } = await import("../../desktop/src/main/services/ios/recording/simRecordingService");
const { appleRecordingsDirectory } = await import("../../desktop/src/main/services/ios/recording/appleRecordingsStore");
const { DEMO_MAX_BYTES } = await import("../../desktop/src/shared/demoVideo/demoContract");
const { createMacDesktopRecording } = await import("../../desktop/src/main/services/macDesktop/macDesktopRecording");

let projectRoot = "";
const createdRoots: string[] = [];
const sha256Of = (filePath: string) => createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");

function createRuntime() {
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-proof-explicit-"));
  createdRoots.push(projectRoot);
  fs.mkdirSync(path.join(projectRoot, ".ade"), { recursive: true });
  const ingest = vi.fn(() => ({ artifacts: [{ id: "artifact-1", uri: "x", title: "t" }], links: [] }));
  return {
    ingest,
    runtime: {
      projectRoot,
      workspaceRoot: projectRoot,
      projectId: "project-1",
      project: { rootPath: projectRoot, displayName: "project", baseRef: "main" },
      paths: { adeDir: path.join(projectRoot, ".ade") },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      db: { getJson: vi.fn(() => null), setJson: vi.fn(), get: vi.fn(() => null), all: vi.fn(() => []), run: vi.fn() },
      operationService: { start: vi.fn(() => ({ operationId: "op-1" })), finish: vi.fn() },
      laneService: { list: vi.fn(async () => []), ensurePrimaryLane: vi.fn(async () => null) },
      sessionService: { get: vi.fn(() => ({ id: "chat-1", laneId: "lane-1" })) },
      computerUseArtifactBrokerService: {
        ingest,
        ingestAsync: ingest,
        getBackendStatus: vi.fn(() => ({ backends: [], localFallback: { available: true } })),
        listArtifacts: vi.fn(() => []),
        resolveArtifactFilePath: vi.fn(() => null),
      },
    } as any,
  };
}

async function callTool(handler: any, name: string, argumentsPayload: Record<string, unknown>) {
  const result = (await handler({
    jsonrpc: "2.0",
    id: 2,
    method: "ade/actions/call",
    params: { name, arguments: argumentsPayload },
  })) as any;
  if (result && typeof result === "object" && result.ok === false) {
    return { isError: true, structuredContent: result, error: result.error };
  }
  return { structuredContent: result };
}

const previousRole = process.env.ADE_DEFAULT_ROLE;

beforeEach(() => {
  process.env.ADE_DEFAULT_ROLE = "agent";
  // An agent shell running these tests carries its own chat identity; the
  // server would read it as the caller's.
  vi.stubEnv("ADE_CHAT_SESSION_ID", "");
  spawnSyncCalls.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (previousRole == null) delete process.env.ADE_DEFAULT_ROLE;
  else process.env.ADE_DEFAULT_ROLE = previousRole;
  while (createdRoots.length) fs.rmSync(createdRoots.pop()!, { recursive: true, force: true });
});

describe("explicit proof capture", () => {
  async function handlerFor(fixture: ReturnType<typeof createRuntime>) {
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "chat-1", role: "agent", chatSessionId: "chat-1" } },
    });
    return handler;
  }

  it("inherits only spawned chat proof across lanes, without inheriting deletion rights", async () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`create table session_spawn_lineage(session_id primary key, orchestration_parent_session_id, spawn_kind);
        insert into session_spawn_lineage values ('child','chat-1','subagent'), ('stale','child','subagent'),
          ('peer','chat-1','peer'), ('other','unrelated','subagent');`);
      const fixture = createRuntime();
      fixture.runtime.db.all = (sql: string, args: string[]) => db.prepare(sql).all(...args);
      // The leaf predates the index. Another chat has since been detached.
      fixture.runtime.sessionService.listMissingSpawnLineageSessionIds = () => ["leaf"];
      fixture.runtime.sessionService.upsertSpawnLineage = (entries: Array<{ sessionId: string; orchestrationParentSessionId: string; spawnKind: string }>) => {
        for (const entry of entries) db.prepare("insert or replace into session_spawn_lineage values (?, ?, ?)")
          .run(entry.sessionId, entry.orchestrationParentSessionId, entry.spawnKind);
      };
      fixture.runtime.agentChatService = { readSpawnLineage: (ids: string[]) => ids.map((sessionId) => ({
        sessionId, spawnKind: "subagent", isHidden: false,
        orchestrationParentSessionId: sessionId === "stale" ? null : sessionId === "leaf" ? "child" : "chat-1",
      })) };
      const broker = fixture.runtime.computerUseArtifactBrokerService;
      const item = { id: "shot", laneId: "lane-2", links: [{ ownerKind: "chat_session", ownerId: "leaf" }] };
      broker.listArtifacts = () => [item];
      broker.linkArtifactsToPullRequest = () => [item];
      const handler = await handlerFor(fixture);
      const list = (ownerId: string, ownerKind = "chat_session") =>
        callTool(handler, "list_computer_use_artifacts", { ownerKind, ownerId });
      expect((await list("leaf")).structuredContent.artifacts).toEqual([item]);
      expect((await list("stale")).isError).toBe(true);
      expect((await list("peer")).isError).toBe(true);
      expect((await list("other")).isError).toBe(true);
      expect((await list("lane-2", "lane")).isError).toBe(true);
      const publish = await callTool(handler, "link_computer_use_artifacts_to_pr", {
        artifactIds: ["shot"], prUrl: "https://github.com/example/repo/pull/1",
      });
      expect(publish.structuredContent.artifacts).toEqual([item]);
      const remove = await callTool(handler, "delete_computer_use_artifacts", { artifactIds: ["shot"] });
      expect(remove.error.message).toMatch(/not owned/i);
    } finally {
      db.close();
    }
  });

  it("files no proof-drawer record for a bare screenshot_environment call", async () => {
    const fixture = createRuntime();
    const handler = await handlerFor(fixture);

    const result = await callTool(handler, "screenshot_environment", { name: "Look at the screen" });

    expect(result.isError).toBeFalsy();
    expect(fixture.ingest).not.toHaveBeenCalled();
    expect(result.structuredContent.proof).toBe(false);
    expect(result.structuredContent.artifacts).toEqual([]);
    // The bytes land in scratch, not the artifact store the drawer reads, and
    // they survive so `ade proof attach` can still promote them.
    const capturePath: string = result.structuredContent.artifact.path;
    expect(capturePath.startsWith(path.join(projectRoot, ".ade", "cache", "tmp", "computer-use"))).toBe(true);
    expect(fs.existsSync(capturePath)).toBe(true);
    expect(result.structuredContent.note).toContain("daex proof");
  });

  it("files a record for the explicit proof call `ade proof capture --caption` makes", async () => {
    const fixture = createRuntime();
    const handler = await handlerFor(fixture);

    // Exactly the arguments buildCliPlan emits for
    // `ade proof capture --real-screen --caption "logged in as admin"`.
    const result = await callTool(handler, "screenshot_environment", {
      proof: true,
      realScreen: true,
      name: "logged in as admin",
    });

    expect(result.isError).toBeFalsy();
    expect(fixture.ingest).toHaveBeenCalledTimes(1);
    expect(fixture.ingest.mock.calls[0]).toEqual([expect.objectContaining({ provenance: { source: "ade-capture" } })]);
    expect(result.structuredContent.proof).toBe(true);
    const capturePath: string = result.structuredContent.artifact.path;
    expect(capturePath.startsWith(path.join(projectRoot, ".ade", "artifacts", "computer-use"))).toBe(true);
  });

  it("an unbound caller's proof capture is owned by the lane it stands in", async () => {
    // `ade proof capture` and `ade proof record` file through a door that had
    // no lane inference of its own, so a caller with no chat session produced
    // an artifact with an EMPTY owner list — stored, and reachable by no
    // drawer. Seven such records existed on the owner's machine, alongside 36
    // from `proof attach`.
    const fixture = createRuntime();
    const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane-7");
    fs.mkdirSync(laneRoot, { recursive: true });
    fixture.runtime.laneService.list = vi.fn(async () => [
      { id: "lane-7", worktreePath: laneRoot, attachedRootPath: null },
    ]);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      // No chatSessionId: the shape of every OpenCode agent's shell.
      params: { identity: { callerId: "ade-cli:4242", role: "agent" } },
    });

    const result = await callTool(handler, "screenshot_environment", {
      proof: true,
      realScreen: true,
      name: "capture from a lane worktree",
      callerRoot: laneRoot,
    });

    expect(result.isError).toBeFalsy();
    expect(fixture.ingest).toHaveBeenCalledTimes(1);
    const [firstCall] = fixture.ingest.mock.calls as unknown as Array<[{ owners?: Array<{ kind: string; id: string }> }]>;
    const owners = firstCall?.[0]?.owners ?? [];
    expect(owners).toEqual([expect.objectContaining({ kind: "lane", id: "lane-7" })]);
    // And never a process id masquerading as a chat.
    expect(owners.some((owner) => owner.id.includes(":"))).toBe(false);
  });

  it("keeps record_environment scratch unless the call asks for proof", async () => {
    const bare = createRuntime();
    const bareHandler = await handlerFor(bare);
    const bareResult = await callTool(bareHandler, "record_environment", { durationSec: 1 });
    expect(bareResult.isError).toBeFalsy();
    expect(bare.ingest).not.toHaveBeenCalled();
    expect(bareResult.structuredContent.proof).toBe(false);

    const proof = createRuntime();
    const proofHandler = await handlerFor(proof);
    const proofResult = await callTool(proofHandler, "record_environment", { durationSec: 1, proof: true, realScreen: true });
    expect(proofResult.isError).toBeFalsy();
    expect(proof.ingest).toHaveBeenCalledTimes(1);
    expect(proofResult.structuredContent.proof).toBe(true);
    // ADE ran the recorder, so the drawer can say when.
    const [[request]] = proof.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(request?.provenance).toMatchObject({
      source: "ade-recorder",
      recordedFrom: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      recordedTo: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it("files `ade proof attach` as an attach, never trusting provenance from the arguments", async () => {
    const fixture = createRuntime();
    const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane-7");
    fs.mkdirSync(laneRoot, { recursive: true });
    fixture.runtime.laneService.list = vi.fn(async () => [
      { id: "lane-7", worktreePath: laneRoot, attachedRootPath: null },
    ]);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "ade-cli:4242", role: "agent" } },
    });
    const file = path.join(laneRoot, "clip.mp4");
    fs.writeFileSync(file, "bytes");

    const result = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      toolName: "proof attach",
      callerRoot: laneRoot,
      provenance: { source: "ade-recorder" },
      inputs: [{ kind: "video_recording", title: "Clip", path: file }],
    });

    expect(JSON.stringify(result.error ?? null)).toBe("null");
    const [[request]] = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(request?.provenance).toEqual({ source: "attached" });
  });

  async function laneAgentHandler(fixture: ReturnType<typeof createRuntime>) {
    const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane-7");
    fs.mkdirSync(laneRoot, { recursive: true });
    fixture.runtime.laneService.list = vi.fn(async () => [
      { id: "lane-7", worktreePath: laneRoot, attachedRootPath: null },
    ]);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "ade-cli:4242", role: "agent" } },
    });
    return { handler, laneRoot };
  }

  it("an ADE capture label on an old file does not make it ADE's", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneAgentHandler(fixture);
    const clip = path.join(laneRoot, "old.mp4");
    const still = path.join(laneRoot, "old.png");
    fs.writeFileSync(clip, "old video");
    fs.writeFileSync(still, "old still");

    for (const [backendName, toolName, input] of [
      ["ade-browser", "browser record", { kind: "video_recording", title: "Clip", path: clip }],
      ["ade-ios-simulator", "ios-sim proof", { kind: "screenshot", title: "Still", path: still }],
    ] as const) {
      const result = await callTool(handler, "ingest_computer_use_artifacts", {
        backendStyle: "manual",
        backendName,
        toolName,
        callerRoot: laneRoot,
        inputs: [input],
      });
      expect(JSON.stringify(result.error ?? null)).toBe("null");
    }
    const requests = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(requests.map(([request]) => request?.provenance)).toEqual([
      { source: "attached" },
      { source: "attached" },
    ]);
  });

  it("files a capture this server wrote, unchanged, as ADE's own", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneAgentHandler(fixture);
    const capture = await callTool(handler, "screenshot_environment", { name: "scratch look" });
    const capturePath: string = capture.structuredContent.artifact.path;

    const result = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      toolName: "proof attach",
      callerRoot: laneRoot,
      inputs: [{ kind: "screenshot", title: "Look", path: capturePath }],
    });

    expect(JSON.stringify(result.error ?? null)).toBe("null");
    const [[request]] = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(request?.provenance).toEqual({
      source: "ade-capture",
      refuseDuplicates: false,
      flagOlderMedia: true,
      capturedSha256: [sha256Of(capturePath)],
    });
  });

  it("files `ade apple proof` as ADE's capture: the screenshot action's file, unchanged", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneAgentHandler(fixture);
    const shotPath = path.join(laneRoot, "screen.png");
    fixture.runtime.iosSimulatorService = {
      screenshot: vi.fn(async () => {
        fs.writeFileSync(shotPath, "device pixels");
        return { filePath: shotPath, deviceUdid: "SIM-1" };
      }),
    };
    const ingestShot = () => callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-ios-simulator",
      toolName: "ios-sim proof",
      callerRoot: laneRoot,
      inputs: [{ kind: "screenshot", title: "Screen", path: shotPath }],
    });

    await callTool(handler, "run_ade_action", { domain: "ios_simulator", action: "screenshot", args: {}, callerRoot: laneRoot });
    await ingestShot();
    const capturedSha = sha256Of(shotPath);
    // Same path, other bytes: no longer the capture.
    await callTool(handler, "run_ade_action", { domain: "ios_simulator", action: "screenshot", args: {}, callerRoot: laneRoot });
    fs.writeFileSync(shotPath, "an older screenshot");
    await ingestShot();

    const requests = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(requests.map(([request]) => request?.provenance)).toEqual([
      { source: "ade-capture", refuseDuplicates: false, flagOlderMedia: true, capturedSha256: [capturedSha] },
      { source: "attached" },
    ]);
  });

  // Every Apple verb a `--machine` caller files as proof, with the result it
  // really returns: run with `proof: false` there, its file is read back here.
  it.each([
    { action: "screenshot", result: (file: string) => ({ filePath: file, deviceUdid: "SIM-1" }) },
    { action: "captureProofBundle", result: (file: string) => ({ dir: path.dirname(file), screenshotPath: file, deviceUdid: "SIM-1" }) },
    { action: "duoAppStoreScreenshots", result: (file: string) => ({ shots: [{ display: "cover", width: 1, height: 1, filePath: file, proofArtifactId: null }] }) },
    { action: "recordStop", result: (file: string) => ({ id: "rec-1", path: file, udid: "SIM-1", proof: false }) },
  ])("lets a caller on another machine read back only its own fresh capture ($action)", async ({ action, result }) => {
    const fixture = createRuntime();
    const shotPath = path.join(projectRoot, "remote-screen.png");
    fixture.runtime.iosSimulatorService = {
      [action]: vi.fn(async () => {
        fs.writeFileSync(shotPath, "device pixels");
        return result(shotPath);
      }),
    };
    const remoteCaller = async (foreignId: string) => {
      const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
      await handler({
        jsonrpc: "2.0",
        id: 1,
        method: "ade/initialize",
        params: { clientName: "ade-agent-remote", identity: { callerId: foreignId, role: "agent", chatSessionId: foreignId } },
      });
      return handler;
    };
    const owner = await remoteCaller("remote:device-a:chat-a");
    const ran = await callTool(owner, "run_ade_action", { domain: "ios_simulator", action, args: { proof: false } });
    expect(ran.isError).toBeUndefined();

    const read = await callTool(owner, "read_remote_caller_capture", { path: shotPath, offset: 0 });
    expect(read.isError).toBeUndefined();
    expect(Buffer.from(read.structuredContent.dataBase64, "base64").toString("utf8")).toBe("device pixels");
    expect(read.structuredContent).toMatchObject({ done: true, size: "device pixels".length });

    // Another machine's caller, or a file nobody captured, reads nothing.
    fs.writeFileSync(path.join(projectRoot, "secret.txt"), "not a capture");
    const other = await remoteCaller("remote:device-b:chat-b");
    for (const [handler, file] of [[other, shotPath], [owner, path.join(projectRoot, "secret.txt")]] as const) {
      const refused = await callTool(handler, "read_remote_caller_capture", { path: file });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.error)).toMatch(/not a capture this machine made for you/);
    }
  });

  it("files `ade mac-desktop proof` as ADE's capture: the screenshot action's file, unchanged", async () => {
    const fixture = createRuntime();
    // The chat's lane: a display is lane-scoped, and so is the proof it files.
    const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane-1");
    fs.mkdirSync(laneRoot, { recursive: true });
    fixture.runtime.laneService.getLaneWorktreePath = vi.fn((laneId: string) => (laneId === "lane-1" ? laneRoot : null));
    const handler = await handlerFor(fixture);
    const shotPath = path.join(laneRoot, "desktop.png");
    fixture.runtime.macDesktopService = {
      screenshot: vi.fn(async () => {
        fs.writeFileSync(shotPath, "display pixels");
        return { laneId: "lane-1", filePath: shotPath, width: 1440, height: 900 };
      }),
      getStatus: vi.fn(async () => ({ supported: true })),
    };
    const ingestShot = () => callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-mac-desktop",
      toolName: "mac-desktop proof",
      callerRoot: laneRoot,
      inputs: [{ kind: "screenshot", title: "Display", path: shotPath }],
    });

    await callTool(handler, "run_ade_action", { domain: "mac_desktop", action: "screenshot", args: {} });
    await ingestShot();
    const capturedSha = sha256Of(shotPath);
    // The labels alone, on bytes no screenshot action wrote, are an attach.
    fs.writeFileSync(shotPath, "an older frame");
    await ingestShot();

    const requests = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(requests.map(([request]) => request?.provenance)).toEqual([
      { source: "ade-capture", refuseDuplicates: false, flagOlderMedia: true, capturedSha256: [capturedSha] },
      { source: "attached" },
    ]);
  });

  it("a capture files as ADE's once; attaching it again is an attach", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneAgentHandler(fixture);
    const shotPath = path.join(laneRoot, "screen.png");
    fixture.runtime.iosSimulatorService = {
      screenshot: vi.fn(async () => {
        fs.writeFileSync(shotPath, "device pixels");
        return { filePath: shotPath, deviceUdid: "SIM-1" };
      }),
    };
    await callTool(handler, "run_ade_action", { domain: "ios_simulator", action: "screenshot", args: {}, callerRoot: laneRoot });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await callTool(handler, "ingest_computer_use_artifacts", {
        backendStyle: "manual",
        backendName: "ade-cli",
        toolName: "proof attach",
        callerRoot: laneRoot,
        inputs: [{ kind: "screenshot", title: "Screen", path: shotPath }],
      });
    }

    const requests = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(requests.map(([request]) => request?.provenance?.source)).toEqual(["ade-capture", "attached"]);
  });

  it("a failed ingest leaves the capture ADE's for the retry, once", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneAgentHandler(fixture);
    const shotPath = path.join(laneRoot, "screen.png");
    fixture.runtime.iosSimulatorService = {
      screenshot: vi.fn(async () => {
        fs.writeFileSync(shotPath, "device pixels");
        return { filePath: shotPath, deviceUdid: "SIM-1" };
      }),
    };
    fixture.ingest.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await callTool(handler, "run_ade_action", { domain: "ios_simulator", action: "screenshot", args: {}, callerRoot: laneRoot });
    const outcomes: boolean[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await callTool(handler, "ingest_computer_use_artifacts", {
        backendStyle: "manual",
        backendName: "ade-cli",
        toolName: "proof attach",
        callerRoot: laneRoot,
        inputs: [{ kind: "screenshot", title: "Screen", path: shotPath }],
      });
      outcomes.push(result.isError === true);
    }

    expect(outcomes).toEqual([true, false, false]);
    const requests = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(requests.map(([request]) => request?.provenance?.source)).toEqual(["ade-capture", "ade-capture", "attached"]);
  });

  it("refuses an ownerless ingest before storing it, so a retry with an owner is not a duplicate", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    // A CTO user client standing outside every lane.
    process.env.ADE_DEFAULT_ROLE = "cto";
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "ade-cli:4243", role: "cto" } },
    });
    const file = path.join(projectRoot, "clip.png");
    fs.writeFileSync(file, "bytes");

    const result = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      toolName: "proof attach",
      callerRoot: projectRoot,
      inputs: [{ kind: "screenshot", title: "Clip", path: file }],
    });

    expect(JSON.stringify(result.error ?? "")).toMatch(/no lane, chat session, automation run, PR or issue/);
    expect(fixture.ingest).not.toHaveBeenCalled();
  });

  it("stores an ingest whose only owner is a PR, an issue or an automation run", async () => {
    const fixture = createRuntime();
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    // A CTO user client standing outside every lane, so no lane or chat owner is implied.
    process.env.ADE_DEFAULT_ROLE = "cto";
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "ade-cli:4243", role: "cto" } },
    });

    for (const [ownerKind, ownerId] of [["pr", "pr-7"], ["linear_issue", "ADE-42"], ["automation_run", "run-3"]] as const) {
      const file = path.join(projectRoot, `clip-${ownerKind}.png`);
      fs.writeFileSync(file, `bytes-${ownerKind}`);
      fixture.ingest.mockClear();
      const result = await callTool(handler, "ingest_computer_use_artifacts", {
        backendStyle: "manual",
        backendName: "ade-cli",
        toolName: "proof attach",
        callerRoot: projectRoot,
        ownerKind,
        ownerId,
        inputs: [{ kind: "screenshot", title: "Clip", path: file }],
      });
      expect(result.isError, `${ownerKind}: ${JSON.stringify(result.error ?? "")}`).not.toBe(true);
      const [[request]] = fixture.ingest.mock.calls as unknown as Array<[{ owners?: Array<{ kind: string; id: string }> }]>;
      const expectedKind = ownerKind === "pr" ? "github_pr" : ownerKind;
      expect(request?.owners).toEqual(expect.arrayContaining([expect.objectContaining({ kind: expectedKind, id: ownerId })]));
    }
  });

  function stubLaneDisplay(fixture: ReturnType<typeof createRuntime>, options: { hasDisplay: boolean }) {
    const shotPath = path.join(projectRoot, "display.png");
    const clipPath = path.join(projectRoot, "display.mp4");
    const service = {
      hasDisplaySync: vi.fn((laneId: string) => options.hasDisplay && laneId === "lane-1"),
      getDisplay: vi.fn(async () => ({ laneId: "lane-1", displayId: 7, name: "ADE · lane-1", width: 1440, height: 900 })),
      getStatus: vi.fn(async () => ({ supported: true, recording: null })),
      screenshot: vi.fn(async () => {
        fs.writeFileSync(shotPath, "display pixels");
        return { laneId: "lane-1", filePath: shotPath, width: 1440, height: 900, proofArtifactId: "artifact-display" };
      }),
      startRecording: vi.fn(async () => ({ laneId: "lane-1", running: true })),
      stopRecording: vi.fn(async () => {
        fs.writeFileSync(clipPath, "display video");
        return { laneId: "lane-1", running: false, filePath: clipPath, durationMs: 800, proofArtifactId: "artifact-clip" };
      }),
    };
    fixture.runtime.macDesktopService = service;
    fixture.runtime.computerUseArtifactBrokerService.listArtifacts = vi.fn(({ artifactId }: { artifactId: string }) => [{
      id: artifactId,
      kind: "screenshot",
      title: "t",
      uri: "u",
      laneId: "lane-1",
      links: [{ ownerKind: "lane", ownerId: "lane-1" }, { ownerKind: "chat_session", ownerId: "chat-1" }],
    }]);
    return service;
  }

  it("files `ade proof capture` from the lane's Mac Desktop display, never the real screen", async () => {
    const fixture = createRuntime();
    const service = stubLaneDisplay(fixture, { hasDisplay: true });
    const handler = await handlerFor(fixture);

    const result = await callTool(handler, "screenshot_environment", { proof: true, name: "checkout done" });

    expect(result.isError).toBeFalsy();
    expect(spawnSyncCalls).toEqual([]);
    // The service's own proof path files it (caption = proof), under the chat's lane and chat.
    expect(service.screenshot).toHaveBeenCalledWith({ laneId: "lane-1", caption: "checkout done", chatSessionId: "chat-1" });
    expect(fixture.ingest).not.toHaveBeenCalled();
    expect(result.structuredContent.artifacts.map((artifact: any) => artifact.id)).toEqual(["artifact-display"]);
    expect(result.structuredContent.capturedFrom).toMatchObject({ kind: "mac_desktop", laneId: "lane-1", displayName: "ADE · lane-1" });
  });

  it("records `ade proof record` on the lane's display: start, wait, stop, filed by the recorder", async () => {
    const fixture = createRuntime();
    const service = stubLaneDisplay(fixture, { hasDisplay: true });
    const handler = await handlerFor(fixture);

    const result = await callTool(handler, "record_environment", { proof: true, durationSec: 1, name: "flow" });

    expect(result.isError).toBeFalsy();
    expect(spawnSyncCalls).toEqual([]);
    expect(service.startRecording).toHaveBeenCalledWith(expect.objectContaining({
      laneId: "lane-1",
      caption: "flow",
      chatSessionId: "chat-1",
    }));
    expect(service.stopRecording).toHaveBeenCalledWith({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(result.structuredContent.artifacts.map((artifact: any) => artifact.id)).toEqual(["artifact-clip"]);
    // A default recording cuts still stretches; `--plain` asks for real time.
    expect((service.startRecording.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0]).not.toHaveProperty("plain");

    const plain = await callTool(handler, "record_environment", { proof: true, durationSec: 1, name: "flow", plain: true });
    expect(plain.isError).toBeFalsy();
    expect(service.startRecording).toHaveBeenLastCalledWith(expect.objectContaining({ laneId: "lane-1", plain: true }));
  });

  it("refuses a proof capture or recording when the lane has no display, and captures nothing", async () => {
    for (const service of ["none", "no-display"] as const) {
      const fixture = createRuntime();
      if (service === "no-display") stubLaneDisplay(fixture, { hasDisplay: false });
      const handler = await handlerFor(fixture);

      const shot = await callTool(handler, "screenshot_environment", { proof: true, name: "x" });
      const clip = await callTool(handler, "record_environment", { proof: true, durationSec: 1 });

      expect(JSON.stringify(shot.error)).toContain("refused");
      expect(JSON.stringify(clip.error)).toContain("refused");
      if (process.platform === "darwin") {
        expect(JSON.stringify(shot.error)).toContain("--real-screen");
      } else {
        expect(JSON.stringify(shot.error)).not.toContain("--real-screen");
      }
      expect(spawnSyncCalls).toEqual([]);
      expect(fixture.ingest).not.toHaveBeenCalled();
    }
  });

  it("`--real-screen` keeps the old whole-screen path even when the lane has a display", async () => {
    const fixture = createRuntime();
    const service = stubLaneDisplay(fixture, { hasDisplay: true });
    const handler = await handlerFor(fixture);

    const result = await callTool(handler, "screenshot_environment", { proof: true, realScreen: true, name: "whole screen" });

    expect(result.isError).toBeFalsy();
    expect(service.screenshot).not.toHaveBeenCalled();
    expect(spawnSyncCalls.map((call) => call.command)).toEqual(["screencapture"]);
    expect(fixture.ingest.mock.calls[0]).toEqual([expect.objectContaining({ provenance: { source: "ade-capture" } })]);
  });

  it("words the refusal for the host it runs on", () => {
    expect(describeLaneDisplayProofRefusal("screenshot", "darwin")).toMatch(
      /^refused: this lane has no Mac Desktop display, and DAEX does not capture your real screen by default\. Use `daex screen proof`.*pass --real-screen/,
    );
    // Off macOS no lane can have a display and --real-screen cannot help.
    const windows = describeLaneDisplayProofRefusal("video_recording", "win32");
    expect(windows).toContain("refused");
    expect(windows).not.toContain("--real-screen");
    expect(windows).toContain("daex browser proof");
  });

  it("advertises the proof flag on both capture tools so the model can tell them apart", async () => {
    const fixture = createRuntime();
    const handler = await handlerFor(fixture);

    const listed = (await handler({ jsonrpc: "2.0", id: 3, method: "ade/actions/list" })) as any;
    const byName = new Map<string, any>((listed.actions ?? []).map((tool: any) => [tool.name, tool]));

    for (const name of ["screenshot_environment", "record_environment"]) {
      const spec = byName.get(name);
      expect(spec, name).toBeTruthy();
      expect(spec.inputSchema.properties.proof).toMatchObject({ type: "boolean", default: false });
      expect(spec.inputSchema.properties.realScreen).toMatchObject({ type: "boolean", default: false });
      expect(spec.description).toContain("proof drawer");
    }
  });
});

describe("isExplicitProofCall", () => {
  it("treats only an explicit `proof: true` as a proof call", () => {
    expect(isExplicitProofCall({})).toBe(false);
    expect(isExplicitProofCall({ proof: false })).toBe(false);
    expect(isExplicitProofCall({ proof: "true" })).toBe(false);
    expect(isExplicitProofCall({ name: "screenshot" })).toBe(false);
    expect(isExplicitProofCall({ proof: true })).toBe(true);
  });
});

describe("resolveIngestProvenance", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-capture-registry-"));
    createdRoots.push(dir);
  });

  it("files a file no capture action wrote as an attach, whatever it is called", async () => {
    const registry = createAdeCaptureRegistry();
    fs.writeFileSync(path.join(dir, "old.png"), "old");
    expect((await resolveIngestProvenance(registry, [{ kind: "screenshot", path: "old.png" }], dir)).provenance)
      .toEqual({ source: "attached" });
  });

  it("files ADE's own unchanged capture as ADE's, and lifts the duplicate check only for stills", async () => {
    const registry = createAdeCaptureRegistry();
    const still = path.join(dir, "shot.png");
    const trace = path.join(dir, "net.har");
    const video = path.join(dir, "clip.webm");
    fs.writeFileSync(still, "png");
    fs.writeFileSync(trace, "har");
    fs.writeFileSync(video, "webm");
    await registry.remember(still, "ade-capture");
    await registry.remember(trace, "ade-capture");
    await registry.remember(video, "ade-recorder");

    expect((await resolveIngestProvenance(registry, [
      { kind: "screenshot", path: still },
      { kind: "browser_trace", path: "net.har" },
    ], dir)).provenance).toEqual({
      source: "ade-capture",
      refuseDuplicates: false,
      flagOlderMedia: true,
      capturedSha256: [sha256Of(still), sha256Of(trace)],
    });
    expect((await resolveIngestProvenance(registry, [{ kind: "video_recording", path: video }], dir)).provenance)
      .toEqual({ source: "ade-recorder", refuseDuplicates: true, flagOlderMedia: true, capturedSha256: [sha256Of(video)] });
    // One input ADE did not write makes the whole call an attach.
    const other = path.join(dir, "other.png");
    fs.writeFileSync(other, "other");
    await registry.remember(still, "ade-capture");
    expect((await resolveIngestProvenance(registry, [
      { kind: "screenshot", path: still },
      { kind: "screenshot", path: other },
    ], dir)).provenance).toEqual({ source: "attached" });
  });

  it("bytes swapped in after the capture are an attach", async () => {
    const registry = createAdeCaptureRegistry();
    const still = path.join(dir, "shot.png");
    fs.writeFileSync(still, "fresh");
    await registry.remember(still, "ade-capture");
    fs.writeFileSync(still, "stale proof from last week");
    expect((await resolveIngestProvenance(registry, [{ kind: "screenshot", path: still }], dir)).provenance)
      .toEqual({ source: "attached" });
  });

  it("forgets a capture after its time to live", async () => {
    let now = 1_000;
    const registry = createAdeCaptureRegistry({ ttlMs: 100, now: () => now });
    const still = path.join(dir, "shot.png");
    fs.writeFileSync(still, "png");
    await registry.remember(still, "ade-capture");
    now += 101;
    expect(await registry.match(still)).toBeNull();
  });

  it("matches a capture once, then forgets it", async () => {
    const registry = createAdeCaptureRegistry();
    const still = path.join(dir, "shot.png");
    fs.writeFileSync(still, "png");
    await registry.remember(still, "ade-capture");
    const match = await registry.match(still);
    expect(match).toMatchObject({ source: "ade-capture", sha256: sha256Of(still) });
    expect(await registry.match(still)).toBeNull();

    // A copy of the match still hands the claim back, and only once.
    const copy = { ...match! };
    copy.release();
    copy.release();
    expect(await registry.match(still)).toMatchObject({ source: "ade-capture" });
    expect(await registry.match(still)).toBeNull();
  });

  it("a failed or mixed filing leaves the capture matchable once", async () => {
    const registry = createAdeCaptureRegistry();
    const still = path.join(dir, "shot.png");
    const other = path.join(dir, "other.png");
    fs.writeFileSync(still, "png");
    fs.writeFileSync(other, "other");
    await registry.remember(still, "ade-capture");

    // The ingest threw: its claim goes back.
    const failed = await resolveIngestProvenance(registry, [{ kind: "screenshot", path: still }], dir);
    expect(failed.provenance.source).toBe("ade-capture");
    failed.release();

    // Filed next to a file ADE did not write: an attach, and the claim goes back.
    const mixed = await resolveIngestProvenance(registry, [
      { kind: "screenshot", path: still },
      { kind: "screenshot", path: other },
    ], dir);
    expect(mixed.provenance).toEqual({ source: "attached" });

    // Still ADE's own capture, once.
    const kept = await resolveIngestProvenance(registry, [{ kind: "screenshot", path: still }], dir);
    expect(kept.provenance).toMatchObject({ source: "ade-capture", capturedSha256: [sha256Of(still)] });
    expect((await resolveIngestProvenance(registry, [{ kind: "screenshot", path: still }], dir)).provenance)
      .toEqual({ source: "attached" });
  });
});

describe("proof dedupe, scratch separation, and unfiled Apple recordings", () => {
  async function laneHandler(fixture: ReturnType<typeof createRuntime>) {
    const laneRoot = path.join(projectRoot, ".ade", "worktrees", "lane-7");
    fs.mkdirSync(laneRoot, { recursive: true });
    fixture.runtime.laneService.list = vi.fn(async () => [
      { id: "lane-7", worktreePath: laneRoot, attachedRootPath: null },
    ]);
    const handler = createAdeRpcRequestHandler({ runtime: fixture.runtime, serverVersion: "test" });
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "ade-cli:4242", role: "agent" } },
    });
    return { handler, laneRoot };
  }

  it("keeps apple/android screenshot --out scratch unless --caption or explicit proof: true is passed", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneHandler(fixture);
    const shotPath = path.join(laneRoot, "shot.png");
    const iosScreenshot = vi.fn(async (args: Record<string, unknown>) => {
      fs.writeFileSync(shotPath, "ios-pixels");
      return { filePath: shotPath, deviceUdid: "SIM-1", receivedProof: args.proof };
    });
    const androidScreenshot = vi.fn(async (args: Record<string, unknown>) => {
      fs.writeFileSync(shotPath, "android-pixels");
      return { path: shotPath, receivedProof: args.proof };
    });
    fixture.runtime.iosSimulatorService = { screenshot: iosScreenshot };
    fixture.runtime.androidEmulatorService = { screenshot: androidScreenshot };

    // --out without caption -> scratch (proof: false)
    await callTool(handler, "run_ade_action", {
      domain: "ios_simulator",
      action: "screenshot",
      args: { copyToCallerPath: shotPath },
      callerRoot: laneRoot,
    });
    expect(iosScreenshot.mock.calls[0]?.[0]).toMatchObject({ proof: false });

    // --out WITH caption -> files proof (does not force proof: false)
    await callTool(handler, "run_ade_action", {
      domain: "ios_simulator",
      action: "screenshot",
      args: { copyToCallerPath: shotPath, caption: "Checkout state" },
      callerRoot: laneRoot,
    });
    expect(iosScreenshot.mock.calls[1]?.[0]?.proof).toBeUndefined();

    // Android --out without caption -> scratch (proof: false)
    await callTool(handler, "run_ade_action", {
      domain: "android_emulator",
      action: "screenshot",
      args: { outPath: shotPath },
      callerRoot: laneRoot,
    });
    expect(androidScreenshot.mock.calls[0]?.[0]).toMatchObject({ proof: false });

    // Android --out WITH caption -> files proof
    await callTool(handler, "run_ade_action", {
      domain: "android_emulator",
      action: "screenshot",
      args: { outPath: shotPath, caption: "Login screen" },
      callerRoot: laneRoot,
    });
    expect(androidScreenshot.mock.calls[1]?.[0]?.proof).toBeUndefined();
  });

  it("does not register already-auto-filed captures in captureRegistry and returns structured duplicate details", async () => {
    const fixture = createRuntime();
    const { handler, laneRoot } = await laneHandler(fixture);
    const shotPath = path.join(laneRoot, "already-filed.png");
    fixture.runtime.iosSimulatorService = {
      screenshot: vi.fn(async () => {
        fs.writeFileSync(shotPath, "filed-pixels");
        return { filePath: shotPath, deviceUdid: "SIM-1", proofArtifactId: "artifact-existing" };
      }),
    };

    await callTool(handler, "run_ade_action", {
      domain: "ios_simulator",
      action: "screenshot",
      args: { caption: "Home" },
      callerRoot: laneRoot,
    });

    fixture.runtime.computerUseArtifactBrokerService.listArtifacts = () => [{ id: "artifact-existing" }];
    // Simulate broker duplicate refusal when proof attach runs on the already-filed file.
    fixture.ingest.mockImplementationOnce(() => {
      throw new ProofDuplicateError({
        artifactId: "artifact-existing",
        title: "Home",
        createdAt: "2026-01-01T12:00:00.000Z",
      });
    });

    const attach = await callTool(handler, "ingest_computer_use_artifacts", {
      backendStyle: "manual",
      backendName: "ade-cli",
      toolName: "proof attach",
      callerRoot: laneRoot,
      inputs: [{ kind: "screenshot", title: "Home again", path: shotPath }],
    });

    // Must be classified as `attached` (not `ade-capture` with refuseDuplicates: false).
    const [[request]] = fixture.ingest.mock.calls as unknown as Array<[{ provenance?: Record<string, unknown> }]>;
    expect(request?.provenance).toEqual({ source: "attached" });
    expect(attach.isError).toBe(true);
    expect(attach.error).toMatchObject({
      code: "PROOF_DUPLICATE",
      existingArtifactId: "artifact-existing",
      cite: "![Home](ade-proof://artifact-existing)",
    });
  });

  it("allows attaching an unfiled Apple recording while still refusing a filed one", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-apple-rec-fp-"));
    createdRoots.push(root);
    const laneDir = path.join(root, ".ade", "artifacts", "apple-recordings", "lane-1");
    fs.mkdirSync(laneDir, { recursive: true });

    const unfiledPath = path.join(laneDir, "rec-unfiled.mp4");
    const unfiledCopy = path.join(root, "unfiled-copy.mp4");
    fs.writeFileSync(unfiledPath, "unfiled-recording-bytes");
    fs.writeFileSync(unfiledCopy, "unfiled-recording-bytes");
    fs.writeFileSync(
      path.join(laneDir, "rec-unfiled.json"),
      JSON.stringify({ id: "rec-unfiled", label: "Draft clip", proof: false, proofArtifactId: null }),
    );

    const filedPath = path.join(laneDir, "rec-filed.mp4");
    const filedCopy = path.join(root, "filed-copy.mp4");
    fs.writeFileSync(filedPath, "filed-recording-bytes");
    fs.writeFileSync(filedCopy, "filed-recording-bytes");
    fs.writeFileSync(
      path.join(laneDir, "rec-filed.json"),
      JSON.stringify({ id: "rec-filed", label: "Filed clip", proof: true, proofArtifactId: "art-rec-1", startedAt: "2026-01-01T12:00:00.000Z" }),
    );

    const judge = createProofFingerprintJudge({
      db: { all: () => [], run: () => {} } as any,
      projectId: "project-1",
      resolveStoredFilePath: () => null,
      projectRoot: root,
    });
    const policy = judge.policyFor([], { refuseDuplicates: true, flagOlderMedia: false, toolName: "proof attach" });

    // Unfiled Apple recording (`proofArtifactId: null`) must NOT be falsely blocked.
    const unfiledFp = await hashFile(unfiledCopy);
    expect(() => judge.judgeInput({
      storedFilePath: unfiledCopy,
      fromCallerFile: true,
      fingerprint: unfiledFp,
      earlier: [],
      policy,
    })).not.toThrow();

    // The fingerprint judge refuses reuse even without an authorized citation.
    const filedFp = await hashFile(filedCopy);
    let caught: unknown = null;
    try {
      judge.judgeInput({
        storedFilePath: filedCopy,
        fromCallerFile: true,
        fingerprint: filedFp,
        earlier: [],
        policy,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProofDuplicateError);
    expect(caught).toMatchObject({
      code: "PROOF_DUPLICATE",
      existingArtifactId: "art-rec-1",
      cite: null,
    });
  });

  it.each(["active", "orphan"])("keeps an oversized %s simulator original and explains the fallback in proof", async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rec-fallback-"));
    createdRoots.push(root);
    const device = { laneId: "lane-1", udid: "SIM-1", chatSessionId: "chat-1" };
    const dir = appleRecordingsDirectory(root, device.laneId);
    fs.mkdirSync(dir, { recursive: true });
    let rawPath = path.join(dir, "orphan.raw.mp4");
    const filed: Array<Record<string, unknown>> = [];
    const service = createSimRecordingService({
      projectRoot: root,
      transport: {
        binaryPath: "fixture",
        onEvent: () => () => {},
        async send(msg) {
          if (msg.type === "record-start") rawPath = String(msg.path);
          return msg.type === "record-stop" ? { path: rawPath, durationMs: 3000, bytes: 1 } : {};
        },
      },
      artifactFiler: { ingest({ inputs }) { filed.push(...inputs); return { artifacts: [{ id: "proof" }] }; } },
      demoEngines: {
        engines: () => [{
          id: "swift",
          canRead: () => true,
          async analyze() {
            if (mode === "orphan") throw new Error("private-file.mov");
            return { version: 1, width: 640, height: 480, durationSeconds: 2.5, frames: [{ t: 0, changed: 1 }] };
          },
          async render() { throw new Error("private-file.mov"); },
        }],
      },
    });
    try {
      if (mode === "active") await service.start(device);
      // Fragmented MP4 headers leave duration to the engine or helper.
      fs.writeFileSync(rawPath, "\x00\x00\x00\x08moov\x00\x00\x00\x08moof\x00\x00\x00\x00mdat");
      fs.truncateSync(rawPath, DEMO_MAX_BYTES + 1);
      const original = sha256Of(rawPath);
      const record = await service.stop(device);
      const seconds = mode === "active" ? 2.5 : 3;
      expect(record).toMatchObject({
        path: rawPath, bytes: DEMO_MAX_BYTES + 1, proof: true,
        durationMs: seconds * 1000, wallDurationMs: seconds * 1000, idleCutMs: 0,
        demo: {
          plain: true, engine: null, sourceSeconds: seconds, outputSeconds: seconds,
          cutSeconds: 0, spedUpSourceSeconds: 0, steps: [],
          fallbackReason: expect.stringMatching(mode === "active" ? /could not be rendered/ : /could not be read/),
        },
      });
      expect(sha256Of(rawPath)).toBe(original);
      expect(filed).toMatchObject([{
        path: rawPath, metadata: { demo: record?.demo },
        description: expect.stringContaining(`Filed as recorded: ${record?.demo?.fallbackReason}.`),
      }]);
      expect(JSON.stringify(filed)).not.toContain("private-file.mov");
    } finally {
      service.dispose();
    }
  });

  it("recovers uncollected auto-stopped recordings with true stopReason preserved across Apple and Mac Desktop", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-rec-uncollected-"));
    createdRoots.push(root);

    // 1. Apple: helperExited stats .raw.mp4, preserves stopReason: "helper-exited",
    //    and lets a subsequent stop() collect it cleanly without losing the file.
    let writtenRawPath = "";
    const simService = createSimRecordingService({
      projectRoot: root,
      transport: {
        send: vi.fn(async (msg: Record<string, unknown>) => {
          if (msg.type === "record-start") {
            writtenRawPath = String(msg.path);
            fs.writeFileSync(writtenRawPath, "partial-raw-mp4-bytes");
            return { ok: true };
          }
          return { ok: true };
        }),
      } as any,
      artifactFiler: null,
      demoEngines: { engines: () => [] },
    });
    const started = await simService.start({ laneId: "lane-1", udid: "SIM-1", chatSessionId: "chat-1" });
    expect(writtenRawPath.endsWith(".raw.mp4")).toBe(true);
    const exited = simService.helperExited();
    expect(exited).toHaveLength(1);
    expect(exited[0]).toMatchObject({
      id: started.id,
      path: writtenRawPath,
      bytes: "partial-raw-mp4-bytes".length,
      stopReason: "helper-exited",
      proof: false,
    });
    // Collecting the auto-stopped recording via stop() returns it once with its true stopReason.
    const collectedSim = await simService.stop({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(collectedSim).toMatchObject({
      id: started.id,
      path: writtenRawPath,
      stopReason: "helper-exited",
    });
    expect(await simService.stop({ laneId: "lane-1", chatSessionId: "chat-1" })).toBeNull();
    simService.dispose();

    // 2. Mac Desktop: interruptRecording preserves stopReason: "interrupted" (not "requested")
    //    and lets a subsequent stopRecording() collect the finished recording instead of throwing.
    let desktopRawPath = "";
    const desktopRec = createMacDesktopRecording({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any,
      now: () => 1_700_000_000_000,
      isDarwin: true,
      emit: vi.fn(),
      observations: {
        artifactPath: (prefix: string, ext: string) => path.join(root, `${prefix}.${ext}`),
        ingestProof: vi.fn(async () => ({ artifacts: [{ id: "art-desk-1" }], links: [] })),
      } as any,
      ensureProvider: async () => ({
        startRecording: async (args: { filePath: string }) => {
          desktopRawPath = args.filePath;
          fs.writeFileSync(desktopRawPath, "desktop-raw-bytes");
          return {};
        },
        stopRecording: async () => ({ filePath: desktopRawPath, durationMs: 2500, wallDurationMs: 2500, idleCutMs: 0 }),
      }) as any,
      activeProvider: () => null,
      requireDisplay: () => {},
      assertPermission: () => {},
      recordingNotRunning: (laneId: string) => new Error(`not recording: ${laneId}`),
      demoEngines: {
        engines: () => [{
          id: "ffmpeg",
          canRead: () => true,
          analyze: async () => ({
            version: 1,
            width: 1280,
            height: 720,
            durationSeconds: 2.5,
            frames: [{ t: 0, changed: 1 }, { t: 2.5, changed: 0.2, box: [0.1, 0.1, 0.5, 0.5] }],
          }),
          render: async (req: { output: string }) => {
            fs.writeFileSync(req.output, "rendered-demo-mp4");
            return { bytes: "rendered-demo-mp4".length, durationSeconds: 2.5, frames: 75 };
          },
          contactSheet: async () => ({ path: "", width: 0, height: 0 }),
        }],
      } as any,
      seatPlatform: "darwin",
    });
    await desktopRec.startRecording({ laneId: "lane-1", chatSessionId: "chat-1", caption: "Flow" });
    desktopRec.interruptRecording("lane-1", "encoder exited");
    // Collecting the interrupted recording returns it with stopReason: "interrupted" (never "requested").
    const collectedDesktop = await desktopRec.stopRecording({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(collectedDesktop).toMatchObject({
      laneId: "lane-1",
      running: false,
      filePath: path.join(root, "mac-desktop-recording-lane-1.mp4"),
      proofArtifactId: "art-desk-1",
      stopReason: "interrupted",
    });
    // A second stop after collection properly reports not running.
    await expect(desktopRec.stopRecording({ laneId: "lane-1", chatSessionId: "chat-1" })).rejects.toThrow("not recording");
    desktopRec.clear();
  });

  it("enforces preview_scene --out containment (UNC, symlink, secrets, other lane) and --no-cache", async () => {
    const fixture = createRuntime();
    const { runtime } = fixture;
    const laneA = path.join(projectRoot, ".ade", "worktrees", "lane-1");
    const laneB = path.join(projectRoot, ".ade", "worktrees", "lane-2");
    const outsideDir = path.dirname(fs.realpathSync(os.tmpdir()));
    fs.mkdirSync(laneA, { recursive: true });
    fs.mkdirSync(laneB, { recursive: true });
    fs.mkdirSync(path.join(projectRoot, ".ade", "secrets"), { recursive: true });
    fs.writeFileSync(path.join(laneA, "real.png"), "old");
    let hasSymlinks = false;
    try {
      fs.symlinkSync(outsideDir, path.join(laneA, "escape-link"), "dir");
      fs.symlinkSync(path.join(laneA, "real.png"), path.join(laneA, "leaf-link.png"));
      hasSymlinks = true;
    } catch {
      // Symlinks may require elevated privileges on some Windows setups.
    }
    const render = vi.fn(async () => ({
      screenshotBase64: Buffer.from("fake-png-bytes").toString("base64"),
      problems: [],
      width: 720,
      height: 400,
    }));
    runtime.paths.worktreesDir = path.join(projectRoot, ".ade", "worktrees");
    runtime.getScenePreviewer = () => ({ render });
    runtime.laneService.list = vi.fn(async () => [
      { id: "lane-1", laneType: "worktree", worktreePath: laneA, attachedRootPath: null },
      { id: "lane-2", laneType: "worktree", worktreePath: laneB, attachedRootPath: null },
    ]);
    runtime.laneService.getLaneWorktreePath = (id: string) => (
      id === "lane-1" ? laneA : id === "lane-2" ? laneB : null
    );
    const handler = createAdeRpcRequestHandler({ runtime, serverVersion: "test" });
    await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "ade/initialize",
      params: { identity: { callerId: "chat-1", role: "agent", chatSessionId: "chat-1" } },
    });

    const refusedPaths = [
      "\\\\attacker.invalid\\share\\scene.png",
      "//attacker.invalid/share/scene.png",
      path.join(laneB, "stolen.png"),
      path.join(projectRoot, ".ade", "secrets", "scene.png"),
      path.join(laneA, ".git", "scene.png"),
      path.join(outsideDir, "ade-scene-escape.png"),
      ...(hasSymlinks
        ? [path.join(laneA, "escape-link", "out.png"), path.join(laneA, "leaf-link.png")]
        : []),
    ];
    for (const outPath of refusedPaths) {
      const res = await callTool(handler, "preview_scene", { source: "<div>hi</div>", outPath });
      expect(res.isError, `expected refusal for ${outPath}`).toBe(true);
    }
    expect(render).not.toHaveBeenCalled();

    const validOut = path.join(laneA, "previews", "chart.png");
    const okOut = await callTool(handler, "preview_scene", { source: "<div>hi</div>", outPath: validOut });
    expect(okOut.isError).toBeUndefined();
    expect(okOut.structuredContent?.ok).toBe(true);
    expect(fs.readFileSync(validOut, "utf8")).toBe("fake-png-bytes");

    const okNoCache = await callTool(handler, "preview_scene", { source: "<div>hi</div>", noCache: true });
    expect(okNoCache.isError).toBeUndefined();
    expect(okNoCache.structuredContent).toMatchObject({ ok: true, screenshotPath: null });
  });
});
