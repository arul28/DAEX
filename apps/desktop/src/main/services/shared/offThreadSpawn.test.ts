import { once } from "node:events";
import readline from "node:readline";
import { describe, expect, it } from "vitest";
import { execFileOffThread, offThreadSpawnEnabled, spawnOffThread, terminateOffThreadChildTree } from "./offThreadSpawn";
import { resolveWindowsCmdInvocation } from "./processExecution";

describe("offThreadSpawn contracts", () => {
  it("keeps Linux opt-in per caller and respects the process override", () => {
    expect(offThreadSpawnEnabled({})).toBe(process.platform === "win32");
    expect(offThreadSpawnEnabled({}, { linux: true })).toBe(["linux", "win32"].includes(process.platform));
    expect(offThreadSpawnEnabled({ ADE_DISABLE_OFF_THREAD_SPAWN: "1" }, { linux: true })).toBe(false);
  });

  it("reports a failed start as an error without emitting spawn", async () => {
    const child = spawnOffThread(`ade-missing-off-thread-binary-${process.pid}-${Date.now()}`, []);
    const events: string[] = [];
    const error = await new Promise<NodeJS.ErrnoException>((resolve) => {
      child.once("spawn", () => events.push("spawn"));
      child.once("error", (err) => {
        events.push("error");
        resolve(err as NodeJS.ErrnoException);
      });
    });
    expect(events).toEqual(["error"]);
    expect(error.code).toBe("ENOENT");
    expect(child.pid).toBeUndefined();
  });

  it("preserves Unicode stdin across multiple worker flushes", async () => {
    const stdin = "stdin-π-".repeat(24_000);
    const child = spawnOffThread(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"]);
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end(stdin);
    expect(await closed).toBe(0);
    expect(Buffer.concat(stdout).toString("utf8")).toBe(stdin);
  });

  it("provides Writable stdin callbacks and finish for interactive children", async () => {
    const child = spawnOffThread(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { keepStdinOpen: true });
    const stdout: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    const finished = once(child.stdin, "finish");
    await new Promise<void>((resolve, reject) => {
      child.stdin.write("first\n", (error) => (error ? reject(error) : resolve()));
    });
    await new Promise<void>((resolve) => {
      child.stdin.end("second\n", () => resolve());
    });
    await finished;
    expect(child.stdin.writableEnded).toBe(true);
    expect(child.stdin.write("late\n")).toBe(false);
    expect(await closed).toBe(0);
    expect(Buffer.concat(stdout).toString("utf8")).toBe("first\nsecond\n");
  });

  it.runIf(process.platform !== "win32")(
    "signals the detached process group so a grandchild receives tree termination",
    async () => {
      const grandchildScript = `
        const fs = require("node:fs");
        process.on("SIGTERM", () => {
          fs.writeSync(1, "grandchild-term\\n");
          process.exit(0);
        });
        fs.writeSync(1, "grandchild-ready\\n");
        setTimeout(() => process.exit(1), 10_000);
      `;
      const childScript = `
        const { spawn } = require("node:child_process");
        spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], {
          stdio: ["ignore", "inherit", "ignore"],
        });
      `;
      const child = spawnOffThread(process.execPath, ["-e", childScript], { detached: true });
      let output = "";
      const ready = new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString("utf8");
          if (output.includes("grandchild-ready")) resolve();
        });
      });
      const closed = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code));
      });
      await Promise.race([ready, closed]);
      expect(terminateOffThreadChildTree(child, "SIGTERM")).toBe(true);
      expect(child.killed).toBe(true);
      await closed;
      expect(output).toContain("grandchild-term");
    },
  );

  it("streams stdout through a Readable PassThrough compatible with readline and closes cleanly", async () => {
    const child = spawnOffThread(
      process.execPath,
      ["-e", "process.stdout.write('alpha\\nbeta\\n'); process.stderr.write('err-line\\n');"],
    );
    const lines: string[] = [];
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => lines.push(line));
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });
    rl.close();

    expect(exitCode).toBe(0);
    expect(lines).toEqual(["alpha", "beta"]);
    expect(stderr.trim()).toBe("err-line");
    expect(child.stdin.writable).toBe(false);
  });

  it("cancels cleanly when killed synchronously before the microtask posts the spawn", async () => {
    const child = spawnOffThread(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)"],
      { keepStdinOpen: true },
    );
    expect(child.stdin.writable).toBe(true);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    expect(child.kill("SIGTERM")).toBe(true);
    expect(child.killed).toBe(true);
    const result = await closed;
    expect(result.code).toBeNull();
    expect(result.signal).toBe("SIGTERM");
    expect(child.pid).toBeUndefined();
    expect(child.stdin.writable).toBe(false);
  });

  it.runIf(process.platform === "win32")(
    "forwards windowsVerbatimArguments for cmd.exe /d /s /c invocations on Windows",
    async () => {
      const invocation = resolveWindowsCmdInvocation(
        process.execPath,
        ["-e", "process.stdout.write('verbatim-ok')"],
      );
      expect(invocation.windowsVerbatimArguments).toBe(true);
      const result = await execFileOffThread(invocation.command, invocation.args, {
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        timeoutMs: 10_000,
      });
      expect(result.error).toBeNull();
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("verbatim-ok");
    },
  );
});
