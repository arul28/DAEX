import readline from "node:readline";
import { describe, expect, it } from "vitest";
import { execFileOffThread, spawnOffThread } from "./offThreadSpawn";
import { resolveWindowsCmdInvocation } from "./processExecution";

describe("offThreadSpawn contracts", () => {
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
