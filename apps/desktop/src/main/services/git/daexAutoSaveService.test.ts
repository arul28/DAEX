import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserClient, defaultStackParser, Scope } from "@sentry/react";
import { connectSentry, type SentryApi } from "../../../shared/sentry/capture";
import { createSentryEventHooks } from "../../../shared/sentry/eventFilter";
import { createDaexAutoSaveService, reportTerminalAutoSave } from "./daexAutoSaveService";
import * as transport from "./gitTransportAuth";
import * as gitMod from "./git";
const { runGit } = gitMod;
import { containsSecretContent, containsSecretContentAsync, forEachGitObject } from "./gitHistorySafety";

let root: string;
let cwd: string;
const hosted = "https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git";
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const saveArgs = () => ({ worktreePath: cwd, laneId: "lane", machineKey: "computer" });
const offline = { exitCode: 1, stdout: "", stderr: "offline" };
const token = "ghp_" + "x".repeat(32);
const writeBlob = (name: string, content: string | Buffer): string => {
  fs.writeFileSync(path.join(cwd, name), content);
  return git("hash-object", "-w", name);
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-safety-")));
  cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(cwd, ".gitignore"), ".env\n.ade/\n.daex/\n");
  fs.writeFileSync(path.join(cwd, "config"), "safe");
  git("add", ".");
  git("commit", "-qm", "initial");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

it("isolates terminal private save failures after retries and distinguishes an intact local copy", async () => {
  const envelopes: string[] = [];
  const client = new BrowserClient({
    dsn: "https://public@example.invalid/1", integrations: [], stackParser: defaultStackParser,
    beforeSend: createSentryEventHooks().beforeSend,
    transport: () => ({
      send: async (envelope) => { envelopes.push(JSON.stringify(envelope)); return { statusCode: 200 }; },
      flush: async () => true,
    }),
  });
  let scope = new Scope();
  connectSentry({
    withScope: (fn) => {
      scope = new Scope();
      scope.setClient(client);
      scope.addBreadcrumb({ message: "private-crumb" });
      scope.addAttachment({ filename: "private.txt", data: "private-content" });
      fn(scope);
    },
    captureException: (error, hint) => scope.captureException(error, hint),
    addBreadcrumb: () => {}, logger: { warn: () => {}, error: () => {} },
  });
  try {
    git("remote", "add", "origin", hosted);
    const remote = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
    const service = createDaexAutoSaveService();
    const save = () => service.saveLaneSnapshot(saveArgs());
    reportTerminalAutoSave("turn_end", await save());
    remote.mockResolvedValue({ exitCode: 0, stdout: "private-malformed-ref", stderr: "" });
    const local = await save();
    expect(local).toMatchObject({ status: "saved_local", reason: "sync_failed" });
    reportTerminalAutoSave("periodic_10m", local);
    reportTerminalAutoSave("periodic_10m", local);
    git("update-ref", "-d", "refs/daex/local-save/lane");
    git("update-ref", "refs/daex/local-save", "HEAD");
    const failed = await save();
    expect(failed.status).toBe("failed");
    reportTerminalAutoSave("turn_error_after_wait", failed);
    await client.flush();
    expect(envelopes).toHaveLength(2);
    expect(envelopes.join("")).not.toMatch(/private-|attachment|breadcrumbs|stacktrace|git\.ade-app|computer|host-safety-/);
    expect(envelopes.map((raw) => JSON.parse(raw)[1][0][1].tags)).toEqual([
      expect.objectContaining({ stage: "auto_save_sync", failure_kind: "invalid_ref", outcome: "saved_local", trigger: "periodic_10m" }),
      expect.objectContaining({ stage: "auto_save", failure_kind: "local_ref", outcome: "failed", trigger: "turn_error", retry: "after_wait" }),
    ]);
  } finally {
    connectSentry(null as unknown as SentryApi);
    await client.close();
  }
});

it("keeps both refs off the remote when only an unsent ancestor contains a secret", async () => {
  git("remote", "add", "origin", hosted);
  git("switch", "-qc", "topic");
  fs.writeFileSync(path.join(cwd, "config"), token);
  git("commit", "-qam", "private");
  const network = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
  await createDaexAutoSaveService().saveLaneSnapshot(saveArgs());
  git("reset", "--hard", "HEAD~1");
  network.mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  const result = await createDaexAutoSaveService().saveLaneSnapshot({ ...saveArgs(), branchName: "topic" });
  expect(result).toMatchObject({ status: "saved_local", reason: "secret_in_history", error: expect.stringContaining("may contain a secret") });
  expect(git("show", "refs/daex/local-save/lane:config")).toBe("safe");
  expect(network.mock.calls.some(([args]) => args.includes("push"))).toBe(false);
});

it("preserves the remote recovery tip after losing the local ref and skips a drifted branch", async () => {
  const dest = path.join(root, "origin.git");
  git("init", "--bare", dest);
  git("remote", "add", "origin", hosted);
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockImplementation((args, opts) =>
    runGit(args.map((arg) => arg === hosted ? dest : arg), opts));
  const save = () => createDaexAutoSaveService().saveLaneSnapshot({ ...saveArgs(), branchName: "topic" });
  fs.writeFileSync(path.join(cwd, "draft"), "draft");
  expect(await save()).toMatchObject({ status: "saved", branchPushed: false });
  const ref = "refs/daex/save/lane/computer";
  const first = git("-C", dest, "rev-parse", ref);
  git("update-ref", "-d", "refs/daex/local-save/lane");
  fs.writeFileSync(path.join(cwd, "draft"), "next");
  expect(await save()).toMatchObject({ status: "saved", branchPushed: false });
  git("-C", dest, "merge-base", "--is-ancestor", first, ref);
  expect(git("-C", dest, "show", ref + ":draft")).toBe("next");
});

it("checks every committed name even when a safe path shares the blob", async () => {
  git("remote", "add", "origin", hosted);
  fs.copyFileSync(path.join(cwd, "config"), path.join(cwd, ".env"));
  git("add", "-f", ".env");
  git("commit", "-qm", "copy");
  const remote = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
  expect(await createDaexAutoSaveService().saveLaneSnapshot(saveArgs())).toMatchObject({
    status: "saved_local", reason: "secret_in_history",
  });
  expect(remote.mock.calls.some(([args]) => args.includes("push"))).toBe(false);
});

it("lets other work run between full Git objects without skipping the next safety check", async () => {
  const first = writeBlob("first.txt", "safe");
  const second = writeBlob("second.txt", Buffer.from(token, "utf16le"));
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const order: string[] = [];
  const refused = new Error("blocked");
  await expect(forEachGitObject(cwd, [first, second], (oid, content) => {
    order.push(oid);
    if (oid === first) {
      setImmediate(() => order.push("other work"));
      now += 100;
    }
    if (content !== "too_large" && containsSecretContent(content.toString("utf8"))) throw refused;
  })).rejects.toBe(refused);
  expect(order).toEqual([first, "other work", second]);
});

it("scans large blobs off the main loop and keeps secrets with NUL bytes", async () => {
  const large = "a".repeat(1024 * 1024 + 17);
  const clean = writeBlob("large-clean.txt", large);
  const secret = writeBlob("large-secret.txt", `${large}\n${token}`);
  const utf16 = writeBlob("large-utf16.txt", Buffer.from(`${large}\n${token}`, "utf16le"));
  const workerPosts = vi.spyOn(Worker.prototype, "postMessage");
  const workerTerminations = vi.spyOn(Worker.prototype, "terminate");
  const found: Array<[string, boolean]> = [];
  await forEachGitObject(cwd, [clean, secret, utf16], async (oid, content) => {
    expect(content).not.toBe("too_large");
    if (content !== "too_large") found.push([oid, await containsSecretContentAsync(content)]);
  });
  expect(found).toEqual([[clean, false], [secret, true], [utf16, true]]);
  const npmrc = Buffer.from(`${"a".repeat(1024 * 1024 + 17)}\n_auth=secret`);
  await expect(containsSecretContentAsync(npmrc, true)).resolves.toBe(true);
  await expect(containsSecretContentAsync(npmrc)).resolves.toBe(false);
  const blobPosts = workerPosts.mock.calls.filter(([message]) => typeof message === "object" && message !== null && "bytes" in message);
  expect(blobPosts).toHaveLength(5);
  expect(workerTerminations).not.toHaveBeenCalled();
});

it("falls back to the sync scan when the worker cannot take a large blob", async () => {
  const large = Buffer.from(`${"a".repeat(1024 * 1024 + 17)}\n${token}`);
  const clean = Buffer.from("a".repeat(1024 * 1024 + 17));
  vi.spyOn(Worker.prototype, "postMessage").mockImplementation(() => {
    throw new Error("worker unavailable");
  });
  await expect(containsSecretContentAsync(large)).resolves.toBe(true);
  await expect(containsSecretContentAsync(clean)).resolves.toBe(false);
});

it("preserves skipped content secrets and the saved tree when an autosave scan yields", async () => {
  git("remote", "add", "origin", hosted);
  fs.writeFileSync(path.join(cwd, "claims.txt"), token);
  fs.writeFileSync(path.join(cwd, "utf16.txt"), Buffer.from(token, "utf16le"));
  fs.writeFileSync(path.join(cwd, "clean.txt"), "safe\n");
  const network = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (now += 50));
  const result = await createDaexAutoSaveService().saveLaneSnapshot(saveArgs());
  if (result.status !== "saved_local") throw new Error(`expected saved_local, got ${result.status}`);
  expect(result.reason).toBe("sync_failed");
  expect([...result.skippedSecretFiles].sort()).toEqual(["claims.txt", "utf16.txt"]);
  expect(git("show", "refs/daex/local-save/lane:clean.txt")).toBe("safe");
  expect(git("ls-tree", "-r", "--name-only", "refs/daex/local-save/lane").split("\n").sort()).toEqual([
    ".gitignore",
    "clean.txt",
    "config",
  ]);
  expect(network.mock.calls.some(([args]) => args.includes("push"))).toBe(false);
});

it("classifies auto_save stage failures into closed op/cause tags without leaking stderr or paths", async () => {
  const envelopes: string[] = [];
  const client = new BrowserClient({
    dsn: "https://public@example.invalid/1", integrations: [], stackParser: defaultStackParser,
    beforeSend: createSentryEventHooks({ perFingerprintPerHour: 20, totalPerHour: 50 }).beforeSend,
    transport: () => ({
      send: async (envelope) => { envelopes.push(JSON.stringify(envelope)); return { statusCode: 200 }; },
      flush: async () => true,
    }),
  });
  let scope = new Scope();
  connectSentry({
    withScope: (fn) => {
      scope = new Scope();
      scope.setClient(client);
      fn(scope);
    },
    captureException: (error, hint) => scope.captureException(error, hint),
    addBreadcrumb: () => {}, logger: { warn: () => {}, error: () => {} },
  });
  const baseNow = Date.now() + 2 * 60 * 60 * 1000;
  const nowSpy = vi.spyOn(Date, "now");
  const realRunGit = gitMod.runGit;
  try {
    git("remote", "add", "origin", hosted);
    fs.writeFileSync(path.join(cwd, "changed.txt"), "data\n");
    const service = createDaexAutoSaveService();
    const cases: Array<{
      name: string;
      matchCmd: (args: string[]) => boolean;
      result: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean };
      expectedOp: string;
      expectedCause: string;
      removeConfig?: boolean;
    }> = [
      {
        name: "timeout",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: { exitCode: 124, stdout: "", stderr: "git timed out on private-file.txt", timedOut: true },
        expectedOp: "add",
        expectedCause: "timeout",
      },
      {
        name: "permission-over-unindexable",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "error: open(\"private-locked.txt\"): Permission denied\nerror: unable to index file 'private-locked.txt'",
        },
        expectedOp: "add",
        expectedCause: "permission",
      },
      {
        name: "missing-path",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: { exitCode: 128, stdout: "", stderr: "fatal: pathspec 'private-gone.txt' did not match any files" },
        expectedOp: "add",
        expectedCause: "missing_path",
      },
      {
        name: "object-db-permission",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "error: insufficient permission for adding an object to repository database .git/objects\nerror: unable to index file 'private-obj.txt'",
        },
        expectedOp: "add",
        expectedCause: "permission",
      },
      {
        name: "line-ending-not-hijacked-by-filename",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: LF would be replaced by CRLF in private permission denied.txt",
        },
        expectedOp: "add",
        expectedCause: "line_ending",
      },
      {
        name: "clean-filter-failed",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: private/large.bin: clean filter 'lfs' failed\r\n",
        },
        expectedOp: "add",
        expectedCause: "filter_failed",
      },
      {
        name: "lock-create-disk-full",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: Unable to create '/tmp/private/daex-autosave-idx-123.lock': No space left on device\r\n",
        },
        expectedOp: "add",
        expectedCause: "disk_full",
      },
      {
        name: "lock-create-permission",
        matchCmd: (args) => args.includes("add") && args.includes("--pathspec-from-file=-"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: Unable to create '/tmp/private/daex-autosave-idx-123.lock': Permission denied",
        },
        expectedOp: "add",
        expectedCause: "permission",
      },
      {
        name: "index-lock-on-remove",
        matchCmd: (args) => args[0] === "update-index" && args.includes("--force-remove"),
        result: {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: Unable to create '/tmp/private/daex-autosave-idx-123.lock': File exists.",
        },
        expectedOp: "remove",
        expectedCause: "index_lock",
        removeConfig: true,
      },
    ];
    let step = 0;
    for (const item of cases) {
      if (item.removeConfig && fs.existsSync(path.join(cwd, "config"))) {
        fs.unlinkSync(path.join(cwd, "config"));
      }
      let sawEnglishEnv = false;
      const runSpy = vi.spyOn(gitMod, "runGit").mockImplementation(async (args, opts) => {
        if (item.matchCmd(args)) {
          sawEnglishEnv = opts.env?.LANGUAGE === "C" && opts.env?.LC_MESSAGES === "C";
          return {
            exitCode: item.result.exitCode,
            stdout: item.result.stdout,
            stderr: item.result.stderr,
            timedOut: item.result.timedOut === true,
          };
        }
        return realRunGit(args, opts);
      });
      nowSpy.mockReturnValue(baseNow + (step++) * 2 * 60 * 60 * 1000);
      let caught: unknown = null;
      try {
        await service.saveLaneSnapshot(saveArgs());
      } catch (error) {
        caught = error;
      } finally {
        runSpy.mockRestore();
      }
      expect(sawEnglishEnv, item.name).toBe(true);
      expect(caught, item.name).toBeInstanceOf(Error);
      reportTerminalAutoSave("periodic_10m", null, caught);
    }
    // Plain unattributed stage error still reports without stage_op/stage_cause.
    nowSpy.mockReturnValue(baseNow + (step++) * 2 * 60 * 60 * 1000);
    reportTerminalAutoSave("turn_end", null, new Error("Failed to stage the snapshot: private-unattributed"));
    await client.flush();
    expect(envelopes).toHaveLength(cases.length + 1);
    expect(envelopes.join("")).not.toMatch(/private-|daex-autosave-idx|host-safety-/);
    const parsed = envelopes.map((raw) => JSON.parse(raw)[1][0][1]);
    expect(parsed.map((event) => event.fingerprint)).toEqual(Array(cases.length + 1).fill(["desktop", "auto_save", "stage"]));
    expect(parsed.slice(0, cases.length).map((event) => ({
      stage_op: event.tags.stage_op,
      stage_cause: event.tags.stage_cause,
    }))).toEqual(cases.map((item) => ({ stage_op: item.expectedOp, stage_cause: item.expectedCause })));
    expect(parsed[cases.length].tags).not.toHaveProperty("stage_op");
    expect(parsed[cases.length].tags).not.toHaveProperty("stage_cause");
  } finally {
    nowSpy.mockRestore();
    connectSentry(null as unknown as SentryApi);
    await client.close();
  }
});
