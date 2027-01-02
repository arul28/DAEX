import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCliArgs, type GlobalOptions } from "./cli";
import {
  cloudRunnerCommandNeedsCode,
  createMachineRemoteConnection,
  ensureCloudRunnerTarget,
  extractMachineTargeting,
} from "./cliMachineTargeting";

let dir: string;
let server: net.Server | null = null;
const savedHome = process.env.ADE_HOME;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-workspace-sync-targeting-"));
  process.env.ADE_HOME = path.join(dir, "home");
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  if (savedHome === undefined) delete process.env.ADE_HOME;
  else process.env.ADE_HOME = savedHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

function gitRepo(name: string, options: { origin?: boolean; originUrl?: string; remoteRef?: boolean } = {}): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", root, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  execFileSync("git", ["-C", root, "add", "a.txt"]);
  execFileSync("git", ["-C", root, "commit", "-q", "-m", "init"]);
  if (options.origin !== false) execFileSync("git", ["-C", root, "remote", "add", "origin", options.originUrl ?? "https://github.com/example/repo.git"]);
  if (options.remoteRef) execFileSync("git", ["-C", root, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  return root;
}

async function serveBrain(options: {
  workspaceSync?: "v1" | "legacy" | "v0";
  onCloudCall?: (action: string, args: Record<string, unknown>) => unknown;
} = {}) {
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\${path.basename(dir)}-workspace-sync`
    : path.join(dir, "brain.sock");
  const calls: Array<Record<string, any>> = [];
  const cloudCalls: Array<{ action: string; args: Record<string, unknown> }> = [];
  server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number; method: string; params?: Record<string, any> };
        if (message.id === undefined) continue;
        const respond = (response: Record<string, unknown>) => {
          if (!socket.destroyed) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, ...response })}\n`);
        };
        if (message.method === "ade/initialize") {
          respond({
            result: {
              serverInfo: { name: "test" },
              capabilities: options.workspaceSync === "legacy" ? {} : { workspaceSync: 1 },
              runtimeInfo: { defaultRole: "agent" },
            },
          });
        } else if (message.method === "machines.workspaceSync") {
          if (options.workspaceSync === "legacy") respond({ error: { code: -32601, message: "Method not found" } });
          else respond({ result: { version: options.workspaceSync === "v0" ? 0 : 1 } });
        } else if (message.method === "machines.list") {
          respond({
            result: {
              state: "ok",
              machines: [{ machineKey: "k-box", name: "Box", online: true, isThisMachine: false }],
            },
          });
        } else if (message.method === "cloud.call") {
          const action = String(message.params?.action ?? "");
          const args = (message.params?.args ?? {}) as Record<string, unknown>;
          cloudCalls.push({ action, args });
          const result = options.onCloudCall?.(action, args) ?? (action === "list" ? { result: { machines: [] } } : { result: { enabled: false } });
          respond({ result });
        } else if (message.method === "machines.call") {
          calls.push(message.params ?? {});
          const request = message.params?.request?.params;
          respond({
            result: {
              machine: { machineKey: "k-box", name: "Box" },
              result: {
                structuredContent: {
                  domain: request?.arguments?.domain,
                  action: request?.arguments?.action,
                  result: {},
                },
              },
            },
          });
        } else {
          respond({ result: {} });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve));
  return { socketPath, calls, cloudCalls };
}

function withMachineFlag(command: string[], machine: string): string[] {
  const terminator = command.indexOf("--");
  return terminator >= 0
    ? [...command.slice(0, terminator), "--machine", machine, ...command.slice(terminator)]
    : [...command, "--machine", machine];
}

function currentOrigin(): string {
  try {
    return execFileSync("git", ["-C", process.cwd(), "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  } catch {
    return "https://github.com/example/repo.git";
  }
}

function targetedOptions(socketPath: string, projectRoot: string, ...command: string[]): GlobalOptions {
  return extractMachineTargeting(parseCliArgs([
    "--socket", socketPath, "--project-root", projectRoot, ...withMachineFlag(command, "Box"),
  ])).options;
}

const shellCreate = {
  name: "run_ade_action",
  arguments: { domain: "pty", action: "create", args: { startupCommand: "npm test", laneId: "default-lane" } },
};

describe("workspace-synced remote code calls", () => {
  it("emits workspaceSync with head metadata and argv instead of packing patches for a shell", async () => {
    const repo = gitRepo("shell", { origin: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const brain = await serveBrain({ workspaceSync: "v1" });
    const options = targetedOptions(brain.socketPath, repo, "shell", "start", "--", "npm", "test");
    const connection = await createMachineRemoteConnection(options, "Box");
    try {
      await connection.request("ade/actions/call", shellCreate);
    } finally {
      connection.close();
    }
    expect(brain.calls).toHaveLength(1);
    const forwarded = brain.calls[0]!;
    expect(forwarded.scope).toEqual({ kind: "repo", originUrl: "https://github.com/example/repo.git" });
    const remoteWork = forwarded.request.params.arguments.args.remoteWork;
    expect(remoteWork).toMatchObject({
      workspaceSync: true,
      argv: ["npm", "test"],
      exitWhenDone: true,
    });
    expect(remoteWork.head).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof remoteWork.branch).toBe("string");
    expect(remoteWork.fetchRef).toBe(remoteWork.branch);
    expect(remoteWork.sourceRootDigest).toBe(createHash("sha256").update(fs.realpathSync.native(repo)).digest("hex"));
    expect(remoteWork.sourceRootDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(remoteWork).not.toHaveProperty("workspaceRoot");
    expect(remoteWork).not.toHaveProperty("cwd");
    expect(remoteWork).not.toHaveProperty("patchBase64");
    expect(remoteWork).not.toHaveProperty("bundleBase64");
    expect(remoteWork).not.toHaveProperty("sync");
    expect(forwarded.request.params.arguments.args.laneId).toBeUndefined();
    expect(JSON.stringify(remoteWork)).not.toContain(repo);
  });

  it("keeps --code as-is as explicit reuse and --code fresh as the gated reset request", async () => {
    const repo = gitRepo("modes", { origin: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const brain = await serveBrain({ workspaceSync: "v1" });
    for (const [code, expected] of [["as-is", { sync: "none", reportHead: true }], ["fresh", { sync: "discard" }]] as const) {
      brain.calls.length = 0;
      const options = targetedOptions(brain.socketPath, repo, "shell", "start", "--code", code, "--", "npm", "test");
      const connection = await createMachineRemoteConnection(options, "Box");
      try {
        await connection.request("ade/actions/call", shellCreate);
      } finally {
        connection.close();
      }
      const remoteWork = brain.calls[0]!.request.params.arguments.args.remoteWork;
      expect(remoteWork).toMatchObject({ workspaceSync: true, head: expect.stringMatching(/^[0-9a-f]{40}$/), ...expected });
      expect(remoteWork).not.toHaveProperty("patchBase64");
      expect(remoteWork).not.toHaveProperty("bundleBase64");
    }
  });

  it.each([
    ["a non-Git folder", false, false],
    ["a Git checkout with no origin", true, false],
  ])("falls back to anyProject scope for a workspace shell in %s", async (_label, isGit, hasOrigin) => {
    const root = isGit ? gitRepo("no-origin", { origin: hasOrigin }) : path.join(dir, "plain");
    if (!isGit) fs.mkdirSync(root, { recursive: true });
    const brain = await serveBrain({ workspaceSync: "v1" });
    const options = targetedOptions(brain.socketPath, root, "shell", "start", "--", "npm", "test");
    const connection = await createMachineRemoteConnection(options, "Box");
    try {
      await connection.request("ade/actions/call", shellCreate);
    } finally {
      connection.close();
    }
    const forwarded = brain.calls[0]!;
    expect(forwarded.scope).toEqual({ kind: "anyProject", originUrl: null });
    const remoteWork = forwarded.request.params.arguments.args.remoteWork;
    expect(remoteWork).toMatchObject({ workspaceSync: true, argv: ["npm", "test"], exitWhenDone: true });
    expect(remoteWork.sourceRootDigest).toBe(createHash("sha256").update(fs.realpathSync.native(root)).digest("hex"));
    expect(remoteWork).not.toHaveProperty("patchBase64");
    expect(remoteWork).not.toHaveProperty("bundleBase64");
    if (isGit) {
      expect(remoteWork.head).toMatch(/^[0-9a-f]{40}$/);
    } else {
      expect(remoteWork).not.toHaveProperty("head");
      expect(remoteWork).not.toHaveProperty("branch");
      expect(remoteWork).not.toHaveProperty("fetchRef");
    }
  });

  it("keeps the legacy one-way patch path when the source brain is older", async () => {
    const repo = gitRepo("legacy", { origin: true, remoteRef: true });
    fs.writeFileSync(path.join(repo, "a.txt"), "dirty\n");
    const brain = await serveBrain({ workspaceSync: "legacy" });
    const options = targetedOptions(brain.socketPath, repo, "shell", "start", "--", "npm", "test");
    const connection = await createMachineRemoteConnection(options, "Box");
    try {
      await connection.request("ade/actions/call", shellCreate);
    } finally {
      connection.close();
    }
    const remoteWork = brain.calls[0]!.request.params.arguments.args.remoteWork;
    expect(remoteWork).not.toHaveProperty("workspaceSync");
    expect(remoteWork).not.toHaveProperty("deviceOnly");
    expect(typeof remoteWork.patchBase64).toBe("string");
    expect(remoteWork).toMatchObject({ argv: ["npm", "test"], exitWhenDone: true });
  });

  it("emits deviceOnly for pure screen calls without requiring git", async () => {
    const plain = path.join(dir, "screen-only");
    fs.mkdirSync(plain, { recursive: true });
    const brain = await serveBrain({ workspaceSync: "v1" });
    const options = targetedOptions(brain.socketPath, plain, "screen", "start");
    const connection = await createMachineRemoteConnection(options, "Box");
    try {
      await connection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "mac_desktop", action: "start", args: {} },
      });
    } finally {
      connection.close();
    }
    const forwarded = brain.calls[0]!;
    expect(forwarded.scope).toEqual({ kind: "anyProject", originUrl: null });
    expect(forwarded.request.params.arguments.args.remoteWork).toEqual({ deviceOnly: true, sync: "none" });
  });

  it("uses anyProject with the repo origin for device-only calls from a Git checkout, so nothing auto-clones", async () => {
    const repo = gitRepo("device-git", { origin: true });
    const brain = await serveBrain({ workspaceSync: "v1" });
    const options = targetedOptions(brain.socketPath, repo, "screen", "start");
    const connection = await createMachineRemoteConnection(options, "Box");
    try {
      await connection.request("ade/actions/call", {
        name: "run_ade_action",
        arguments: { domain: "mac_desktop", action: "start", args: {} },
      });
    } finally {
      connection.close();
    }
    const forwarded = brain.calls[0]!;
    expect(forwarded.scope).toEqual({ kind: "anyProject", originUrl: "https://github.com/example/repo.git" });
    expect(forwarded.request.params.arguments.args.remoteWork).toEqual({ deviceOnly: true, sync: "none" });
  });

  it("emits workspaceSync for Apple, Android and App Control code calls, and deviceOnly for device controls", async () => {
    const repo = gitRepo("surfaces", { origin: true, originUrl: currentOrigin() });
    const brain = await serveBrain({ workspaceSync: "v1" });
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["ios_simulator", { action: "launch", args: {} }, { workspaceSync: true }],
      ["ios_simulator", { action: "tap", args: {} }, { deviceOnly: true, sync: "none" }],
      ["android_emulator", { action: "installApp", args: { gradle: {} } }, { workspaceSync: true }],
      ["android_emulator", { action: "tap", args: {} }, { deviceOnly: true, sync: "none" }],
      ["app_control", { action: "launch", args: { cwd: repo } }, { workspaceSync: true }],
      ["app_control", { action: "observe", args: {} }, { deviceOnly: true, sync: "none" }],
    ];
    for (const [domain, rest, expected] of cases) {
      brain.calls.length = 0;
      const base = targetedOptions(brain.socketPath, repo, "apple", "launch");
      const options = expected.workspaceSync ? base : { ...base, machineWorkCopy: undefined };
      const connection = await createMachineRemoteConnection(options, "Box");
      try {
        await connection.request("ade/actions/call", { name: "run_ade_action", arguments: { domain, ...rest } });
      } finally {
        connection.close();
      }
      const forwarded = brain.calls[0]!;
      expect(forwarded.machine).toBe("k-box");
      const remoteWork = forwarded.request.params.arguments.args.remoteWork;
      expect(remoteWork, `${domain}.${String(rest.action)}`).toMatchObject(expected);
      if (expected.workspaceSync) {
        expect(forwarded.scope).toEqual({ kind: "repo", originUrl: currentOrigin() });
        expect(remoteWork.sourceRootDigest).toBe(createHash("sha256").update(fs.realpathSync.native(repo)).digest("hex"));
        expect(remoteWork).not.toHaveProperty("patchBase64");
        expect(remoteWork).not.toHaveProperty("bundleBase64");
      } else {
        // Device-only code skips repo scope so the target cannot auto-clone and instead uses any project.
        expect(forwarded.scope).toEqual({ kind: "anyProject", originUrl: currentOrigin() });
      }
    }
  });
});

describe("runner_ensure code flag", () => {
  it("sends code:false for device-only and scratch work and keeps code work cloned", async () => {
    const repo = gitRepo("runner", { origin: true });
    const plain = path.join(dir, "runner-local-only");
    fs.mkdirSync(plain, { recursive: true });
    const brain = await serveBrain({
      workspaceSync: "v1",
      onCloudCall: (action) => action === "runner_ensure"
        ? { domain: "cloud", action, result: { instanceId: "inst-1", machineKey: "mk-1", os: "linux", size: "medium", created: true, woke: false }, statusHints: [] }
        : { result: { enabled: false } },
    });
    const prevCloud = process.env.ADE_CLOUD_INSTANCE_ID;
    delete process.env.ADE_CLOUD_INSTANCE_ID;
    try {
      const run = async (root: string, command: string[]) => {
        brain.cloudCalls.length = 0;
        const parsed = extractMachineTargeting(parseCliArgs([
          "--socket", brain.socketPath, "--project-root", root, ...withMachineFlag(command, "cloud"),
        ]));
        const ensured = await ensureCloudRunnerTarget(parsed, { mayStart: true });
        return { parsed, ensured, ensure: brain.cloudCalls.find((call) => call.action === "runner_ensure")!.args };
      };
      expect(cloudRunnerCommandNeedsCode(extractMachineTargeting(parseCliArgs(["--project-root", repo, "screen", "start"])))).toBe(false);
      expect(cloudRunnerCommandNeedsCode(extractMachineTargeting(parseCliArgs(["--project-root", repo, "shell", "start", "--machine", "Box", "--no-code", "--", "uname"])))).toBe(false);

      const device = await run(repo, ["screen", "start"]);
      expect(device.ensure).toMatchObject({ code: false });
      expect(device.ensure).not.toHaveProperty("projectOrigin");
      expect(device.ensured.options.machineClone).toBe(false);

      const scratch = await run(repo, ["shell", "start", "--no-code", "--", "uname"]);
      expect(scratch.ensure).toMatchObject({ code: false });
      expect(scratch.ensured.options.machineClone).toBe(false);

      const code = await run(repo, ["shell", "start", "--", "npm", "test"]);
      expect(code.ensure).not.toHaveProperty("code");
      expect(code.ensure).toMatchObject({ projectOrigin: "https://github.com/example/repo.git" });
      expect(code.ensured.options.machineClone).toBe(true);

      // A local-only folder shell syncs its folder after boot; the runner must
      // not warm-clone or set up an unrelated repository project.
      const local = await run(plain, ["shell", "start", "--", "npm", "test"]);
      expect(local.ensure).toMatchObject({ code: false });
      expect(local.ensure).not.toHaveProperty("projectOrigin");
      expect(local.ensured.options.machineClone).toBe(false);
    } finally {
      if (prevCloud !== undefined) process.env.ADE_CLOUD_INSTANCE_ID = prevCloud;
      else delete process.env.ADE_CLOUD_INSTANCE_ID;
    }
  });
});
