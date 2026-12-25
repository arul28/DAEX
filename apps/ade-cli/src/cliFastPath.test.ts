import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli";
import { isRegisteredProjectRoot, runCliFastPath } from "./cliFastPath";

const WINDOWS = process.platform === "win32";

it("takes a lane folder for its project only when the project's Git data names the folder back", () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ade-fp-lane-")));
  try {
    const project = path.join(home, "app");
    const lane = path.join(project, ".ade", "worktrees", "lane");
    const admin = path.join(project, ".git", "worktrees", "lane");
    fs.mkdirSync(lane, { recursive: true });
    fs.mkdirSync(admin, { recursive: true });
    fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ projects: [{ projectId: "p-1", rootPath: project }] }));
    fs.writeFileSync(path.join(lane, ".git"), `gitdir: ${admin}\n`);
    const isRoot = () => isRegisteredProjectRoot(lane, { ADE_HOME: home });
    // Any folder can hold such a pointer: an empty or left-over Git record proves nothing.
    expect(isRoot()).toBe(false);
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(home, "elsewhere", ".git")}\n`);
    expect(isRoot()).toBe(false);
    fs.writeFileSync(path.join(admin, "gitdir"), `${path.join(lane, ".git")}\n`);
    expect(isRoot()).toBe(true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

describe("runtime status fast path", () => {
  let home: string;
  let brain: net.Server;
  /** The method of every request the brain got, one list per connection. */
  let connections: string[][];

  /** A brain on the endpoint kind this system uses: a named pipe on Windows. */
  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fp-"));
    for (const name of Object.keys(process.env)) {
      if (/^(ADE|DAEX)_/.test(name)) vi.stubEnv(name, "");
    }
    const endpoint = WINDOWS
      ? `\\\\.\\pipe\\ade-fast-path-${crypto.randomBytes(8).toString("hex")}`
      : path.join(home, "s.sock");
    vi.stubEnv("ADE_HOME", home);
    vi.stubEnv("ADE_RUNTIME_SOCKET_PATH", endpoint);
    connections = [];
    const runtimeInfo = {
      version: "1.2.3", desktopAppVersion: "1.2.4", buildHash: "abc", defaultRole: "cto",
      packageChannel: "stable", projectRoot: "/p", pid: 42, uptimeMs: 5,
    };
    brain = net.createServer((socket) => {
      const methods: string[] = [];
      connections.push(methods);
      socket.on("error", () => {});
      let buffered = "";
      socket.on("data", (chunk) => {
        buffered += String(chunk);
        for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
          const { id, method } = JSON.parse(buffered.slice(0, end)) as { id: number; method: string };
          buffered = buffered.slice(end + 1);
          methods.push(method);
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { runtimeInfo } })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => brain.once("error", reject).listen(endpoint, resolve));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await new Promise((resolve) => brain.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([[[]], [["--json"]], [["--text"]]])("prints what the full CLI prints for %j, and on Windows leaves the brain to it", async (flags) => {
    const argv = ["runtime", "status", ...flags];
    const full = await runCli(argv);
    expect(full.output).toContain("1.2.3");
    expect(full.exitCode).toBe(0);
    expect(connections.splice(0)).toEqual([["ade/initialize"]]);

    expect(await runCliFastPath(argv)).toEqual(WINDOWS ? { handled: false } : { handled: true, stdout: full.output });
    expect(connections).toEqual(WINDOWS ? [] : [["ade/initialize"]]);
  });
});
