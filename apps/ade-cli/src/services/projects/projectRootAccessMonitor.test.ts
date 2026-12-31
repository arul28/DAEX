import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openReadOnlyDatabase } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { unansweringRootOf } from "../../../../desktop/src/main/services/state/unansweringRoots";
import { createMultiProjectRpcRequestHandler } from "../../multiProjectRpcServer";
import { folderIsNotAnswering } from "./projectFolderPresence";
import { ProjectRegistry } from "./projectRegistry";
import {
  onProjectRootStorageWaitChange,
  PROJECT_ROOT_PROBE_INTERVAL_MS,
  PROJECT_ROOT_PROBE_TIMEOUT_MS,
  readProjectRootStorageWait,
  reportProjectRootNotAnswering,
} from "./projectRootAccessMonitor";

/** Resolves on the next change the monitor announces. */
function nextChange(): Promise<void> {
  return new Promise((resolve) => {
    const stop = onProjectRootStorageWaitChange(() => {
      stop();
      resolve();
    });
  });
}

/**
 * A drive that can stall on each platform, which no machine running this has.
 * On Windows, a letter holding neither the system, the home folder nor
 * ADE_HOME: the monitor never marks those as a whole.
 */
function stallCapableDrive(): { drive: string; id: string } {
  const id = `ade-drive-wait-${process.pid}-${Date.now()}`;
  const usedLetters = new Set(
    [process.env.SystemDrive ?? "C:", os.homedir(), process.env.ADE_HOME ?? ""]
      .map((value) => value.charAt(0).toUpperCase()),
  );
  const freeLetter = [..."QRSTUVWXYZ"].find((letter) => !usedLetters.has(letter)) ?? "Z";
  const drive = process.platform === "darwin"
    ? `/Volumes/${id}`
    : process.platform === "win32"
      ? `${freeLetter}:\\`
      : `/mnt/${id}`;
  return { drive, id };
}

// One blocking read of such a folder holds the brain, for every project and every client.
it("lists a project on a mount that never answers, with its saved origin, and never reads its folder on the event loop", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ade-hung-list-")));
  vi.stubEnv("ADE_HOME", path.join(root, "home"));
  const giveUp: Array<() => void> = [];
  try {
    const hung = path.join(root, "hung");
    fs.mkdirSync(path.join(hung, ".git"), { recursive: true });
    const origin = "https://github.com/example/hung.git";
    fs.writeFileSync(path.join(hung, ".git", "config"), `[remote "origin"]\n\turl = ${origin}\n`);
    const registry = new ProjectRegistry();
    const { projectId } = registry.add(hung, { catalogVisibility: "recent", registrationSource: "cli-explicit" });
    registry.setFolderReadSkip((_projectId, rootPath) => folderIsNotAnswering(rootPath));
    const handler = createMultiProjectRpcRequestHandler({ serverVersion: "test", projectRegistry: registry });
    await handler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: { clientInfo: { name: "ade-cli" }, identity: { callerId: "cli", role: "cto" } } });

    // Its disk answers now. That answer is still kept when the list next looks at the folders.
    await registry.listForRpc();

    // The mount stops: a read off the event loop never ends, and one on it is recorded.
    const heldTheBrain: string[] = [];
    const heldAThread: string[] = [];
    const drive = path.parse(hung).root;
    const inHung = (target: unknown): boolean => typeof target === "string" && target.startsWith(hung);
    // Enough such reads take every thread of the pool: the project list's own file waits behind them too.
    const waits = (target: unknown): boolean => inHung(target) || String(target).endsWith("projects.json");
    for (const name of ["stat", "lstat", "readFile", "readdir", "realpath"] as const) {
      const real = fs.promises[name] as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs.promises, name).mockImplementation(((...args: unknown[]) => {
        if (inHung(args[0])) heldAThread.push(`${name} ${String(args[0])}`);
        // The drive itself answers, at once.
        if (args[0] === drive) return Promise.resolve({ isDirectory: () => true });
        return waits(args[0]) ? new Promise((_resolve, reject) => giveUp.push(() => reject(Object.assign(new Error("gone"), { code: "ENOENT" })))) : real.apply(fs.promises, args);
      }) as never);
    }
    for (const name of ["statSync", "lstatSync", "existsSync", "readFileSync", "readdirSync", "realpathSync"] as const) {
      const real = fs[name] as (...args: unknown[]) => unknown;
      vi.spyOn(fs, name).mockImplementation(Object.assign((...args: unknown[]) => {
        if (inHung(args[0])) heldTheBrain.push(`${name} ${String(args[0])}`);
        return real.apply(fs, args);
      }, real) as never);
    }
    vi.setSystemTime(Date.now() + 7_000);
    const list = () => handler({ jsonrpc: "2.0", id: 2, method: "projects.list", params: {} });
    for (const answer of [await list(), await list()]) {
      expect(answer).toMatchObject([{ projectId, gitOriginUrl: origin, folderState: "unknown", icon: { dataUrl: null } }]);
    }
    // One check of the folder holds a thread. The icon and the marks start no other read behind it.
    expect(heldAThread).toEqual([`stat ${hung}`]);
    // Every other reader of the registry skips the folder too, from then on.
    expect(registry.list()).toMatchObject([{ projectId, gitOriginUrl: origin }]);
    expect(registry.get(projectId)?.gitOriginUrl).toBe(origin);
    // The system gives up on the share much later and says "no such folder". That is still no disk that
    // answers: neither for the list's check, nor for the one that the first read after it starts.
    for (const _check of ["the list's", "a later read's"]) {
      vi.setSystemTime(Date.now() + 60_000);
      for (const end of giveUp.splice(0)) end();
      await new Promise((resolve) => setImmediate(resolve));
      vi.setSystemTime(Date.now() + 6_000);
      expect(registry.get(projectId)?.gitOriginUrl).toBe(origin);
    }
    // Nor is the folder deleted, which would take the project off Home.
    expect(await list()).toMatchObject([{ projectId, exists: true, folderState: "unknown" }]);
    expect(heldTheBrain).toEqual([]);
  } finally {
    // The last retry still owns a per-drive probe slot.
    for (const end of giveUp.splice(0)) end();
    await new Promise((resolve) => setImmediate(resolve));
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("projectRootAccessMonitor", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // A named pipe blocks `open()` until a writer arrives: the same wait a macOS
  // permission prompt or a hung drive puts on a file.
  it.skipIf(process.platform === "win32")(
    "fails fast under a folder whose file hung, and lets it back in once the file answers",
    async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-root-wait-")));
      const hung = path.join(root, "hung");
      execFileSync("mkfifo", [hung]);
      const dbPath = path.join(root, ".ade", "ade.db");
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        // A writer opening the pipe answers the probe's pending open.
        void fs.promises.open(hung, "w").then((handle) => handle.close());
      };
      try {
        reportProjectRootNotAnswering(root, "test", { path: hung });

        expect(readProjectRootStorageWait()).toMatchObject({ path: root, reason: "not_answering" });
        // A native open under the folder would join the wait; it fails at once instead.
        expect(() => openReadOnlyDatabase(dbPath)).toThrow(
          expect.objectContaining({ code: "storage_read_failed" }),
        );

        const recovered = nextChange();
        release();
        await recovered;

        expect(readProjectRootStorageWait()).toBeNull();
        // The guard is gone: the open now fails for its own reason (no file), not the wait.
        let error: unknown;
        try {
          openReadOnlyDatabase(dbPath).close();
        } catch (caught) {
          error = caught;
        }
        expect((error as { code?: unknown } | undefined)?.code).not.toBe("storage_read_failed");
      } finally {
        release();
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Mac Studio, 2026-11-26: a hung external drive held two projects. Each
  // restarted brain marked only the project the last one died on, froze on the
  // other, and was killed: seven hours of restarts. The whole drive is marked.
  it("marks the whole drive, so a sibling project on it fails fast too, until the drive answers", async () => {
    const { drive, id } = stallCapableDrive();
    const hungProject = path.join(drive, id, "hung-project");
    const siblingProject = path.join(drive, id, "sibling-project");
    // The drive does not exist, so the probe's open fails at once and clears
    // the wait: the guard is read before that, synchronously.
    // Resolves on the change that clears the wait, however many come first.
    const cleared = new Promise<void>((resolve) => {
      const stop = onProjectRootStorageWaitChange(() => {
        if (readProjectRootStorageWait() !== null) return;
        stop();
        resolve();
      });
    });
    reportProjectRootNotAnswering(hungProject, "previous_brain_wedge", {
      path: path.join(hungProject, ".git", "config"),
    });

    expect(unansweringRootOf(path.join(siblingProject, ".git", "config"))).not.toBeNull();
    expect(() => openReadOnlyDatabase(path.join(siblingProject, ".ade", "ade.db"))).toThrow(
      expect.objectContaining({ code: "storage_read_failed" }),
    );

    await cleared;
    expect(unansweringRootOf(path.join(siblingProject, ".git", "config"))).toBeNull();
    expect(readProjectRootStorageWait()).toBeNull();
  });

  // Mac Studio, 2026-12-22: 28 of 32 marks came from a deadline that fired up
  // to 44 s late on a busy brain, and each one ended healthy agents.
  it("marks a drive that hangs, and not one whose answer waited behind a busy process", async () => {
    vi.useFakeTimers();
    // A monitor of its own: the shared one may already run on a real interval.
    vi.resetModules();
    const { unwatchProjectRoot, watchProjectRoot } = await import("./projectRootAccessMonitor");
    const { unansweringRootOf } = await import("../../../../desktop/src/main/services/state/unansweringRoots");
    const { drive, id } = stallCapableDrive();
    const project = path.join(drive, id, "project");
    let answer!: () => void;
    const listing = () => new Promise<fs.Dir>((resolve) => {
      answer = () => resolve({ read: async () => null, close: async () => undefined } as unknown as fs.Dir);
    });
    vi.spyOn(fs.promises, "opendir").mockImplementation(listing);
    vi.spyOn(fs.promises, "readdir").mockResolvedValue([] as never);
    watchProjectRoot(project);
    try {
      // The process was stuck past the deadline, and hears the answer after it.
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_INTERVAL_MS);
      vi.setSystemTime(Date.now() + 44_000);
      vi.advanceTimersByTime(PROJECT_ROOT_PROBE_TIMEOUT_MS);
      expect(unansweringRootOf(project)).toBeNull();
      answer();
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_TIMEOUT_MS);
      expect(unansweringRootOf(project)).toBeNull();

      // Stuck from the start of the listing: its deadline is only a little late.
      answer();
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_INTERVAL_MS);
      vi.setSystemTime(Date.now() + 200);
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_TIMEOUT_MS - 500);
      expect(unansweringRootOf(project)).toBeNull();
      answer();
      await vi.advanceTimersByTimeAsync(0);

      // The next listing never answers: marked at its deadline.
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_INTERVAL_MS + PROJECT_ROOT_PROBE_TIMEOUT_MS);
      expect(unansweringRootOf(project)).not.toBeNull();
      answer();
      await vi.advanceTimersByTimeAsync(0);
      expect(unansweringRootOf(project)).toBeNull();

      // A process that stays busy does not put off the mark without an end.
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_INTERVAL_MS);
      for (let late = 0; late < 5; late += 1) {
        vi.setSystemTime(Date.now() + 10_000);
        await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_TIMEOUT_MS);
      }
      expect(unansweringRootOf(project)).not.toBeNull();
    } finally {
      answer();
      await vi.advanceTimersByTimeAsync(0);
      unwatchProjectRoot(project);
      await vi.advanceTimersByTimeAsync(PROJECT_ROOT_PROBE_INTERVAL_MS);
    }
  });
});
