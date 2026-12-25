import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli";
import { runCliFastPath } from "./cliFastPath";
import { resolveMachineEndpointNames } from "./services/projects/machineLayout";

/** A brain that answers `ade/initialize`, on the endpoint kind this system uses (a named pipe on Windows). */
describe("runtime status fast path", () => {
  let home: string;
  const servers: net.Server[] = [];

  async function startBrain(endpoint: string): Promise<void> {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      let buffered = "";
      socket.on("data", (chunk) => {
        buffered += String(chunk);
        for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
          const { id } = JSON.parse(buffered.slice(0, end)) as { id: number };
          buffered = buffered.slice(end + 1);
          socket.write(`${JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              runtimeInfo: {
                version: "1.2.3", desktopAppVersion: "1.2.4", buildHash: "abc", defaultRole: "cto",
                packageChannel: "stable", projectRoot: "/p", pid: 42, uptimeMs: 5,
              },
            },
          })}\n`);
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(endpoint, resolve));
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fp-"));
    for (const name of Object.keys(process.env)) {
      if (/^(ADE|DAEX)_/.test(name)) vi.stubEnv(name, "");
    }
    vi.stubEnv("ADE_HOME", home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([[[]], [["--json"]], [["--text"]]])("prints exactly what the full CLI prints for %j", async (flags) => {
    const id = crypto.randomBytes(8).toString("hex");
    const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\ade-fast-path-${id}` : path.join(home, "s.sock");
    await startBrain(endpoint);
    vi.stubEnv("ADE_RUNTIME_SOCKET_PATH", endpoint);
    const argv = ["runtime", "status", ...flags];
    const full = await runCli(argv);
    expect(full.output).toContain("1.2.3");
    expect(await runCliFastPath(argv)).toEqual({ handled: true, stdout: full.output });
    expect(full.exitCode).toBe(0);
  });

  it.runIf(process.platform === "win32")("leaves a brain on an older pipe name, and its note, to the full CLI", async () => {
    const [current, older] = resolveMachineEndpointNames().runtime;
    expect(older).toBeTruthy();
    await startBrain(older!);
    expect(JSON.parse((await runCli(["runtime", "status"])).output)).toMatchObject({
      socketPath: older,
      endpointNote: expect.stringContaining(current!),
    });
    expect(await runCliFastPath(["runtime", "status"])).toEqual({ handled: false });
  });
});
