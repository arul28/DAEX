import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ADE_ACCOUNT_DIRECTORY_URL } from "../../../shared/accountDirectory";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import { createDaexAutoSaveService } from "./daexAutoSaveService";
import * as transport from "./gitTransportAuth";
import * as gitProcess from "./git";
import { runGit } from "./git";
import * as credentialHelper from "../../../../../ade-cli/src/services/github/gitCredentialHelper";
import { createProjectScaffoldService } from "../projects/projectScaffoldService";
import { createDaexGitTokenClient } from "../codeHosts/daexGitTokenClient";
import { FIRST_COMMIT } from "../../../../../account-directory/src/artifacts/contract";
import { DAEX_COMPUTER_NOT_REGISTERED_CODE } from "../../../shared/codedError";
import { EMPTY_PROJECT_WORDS } from "../../../shared/emptyProjectWords";
import { checkPublishHistory, publishProjectRefs } from "../github/publishProjectRefs";
import { switchHostedOrigin } from "../projects/publishedOrigin";
import { createLaneFinishService } from "../lanes/laneFinishService";

let root: string;
let cwd: string;
const hosted = "https://git.ade-app.dev/p/abcdefghijklmnopqrstuvwx.git";
const github = "https://github.com/test/project.git";
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const saveArgs = () => ({ worktreePath: cwd, laneId: "lane", machineKey: "computer" });
const offline = { exitCode: 1, stdout: "", stderr: "offline" };
const token = "ghp_" + "x".repeat(32);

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

it.each(["expo", "swiftui"] as const)("commits all generated %s starter files", async (template) => {
  const service = createProjectScaffoldService({
    logger: { warn() {}, info() {}, debug() {}, error() {} } as never, githubService: {} as never,
  });
  const { rootPath } = await service.createLocalProject({ template, name: "Starter", parentDir: root, initialCommit: true });
  expect(git("-C", rootPath, "ls-tree", "-r", "--name-only", "HEAD")).toMatch(template === "expo" ? /package\.json/ : /\.swift/);
  expect(git("-C", rootPath, "status", "--porcelain")).toBe("");
});

it("does not ask Git for a DAEX project's copy without a sign-in, and says why there is none", async () => {
  const client = createDaexGitTokenClient({
    getAccountAccessToken: async () => "account-fixture",
    getAccountDirectoryBaseUrl: () => DEFAULT_ADE_ACCOUNT_DIRECTORY_URL,
    getMachineKey: () => "machine-fixture",
    resolveProjectIdBySlug: () => "ap_" + "a".repeat(32),
    fetchImpl: async () => Response.json({ error: { code: "unknown_machine", message: "Sign in on this computer first." } }, { status: 403 }),
  });
  const ran = vi.spyOn(gitProcess, "runGit");
  const service = createProjectScaffoldService({
    logger: { warn() {}, info() {}, debug() {}, error() {} } as never, githubService: {} as never, getDaexGitTokenClient: () => client,
  });
  await expect(service.cloneRepository({ url: hosted, parentDir: root, name: "copy" })).rejects.toMatchObject({
    // The start of a cloud computer waits on this code (`cloudBootLaunch.ts`).
    code: DAEX_COMPUTER_NOT_REGISTERED_CODE, message: expect.stringMatching(/isn't on your DAEX account yet/),
  });
  expect(ran.mock.calls.filter(([args]) => args.includes("clone"))).toEqual([]);
});

it("keeps the checkout and isolated helper when initial push verification goes offline", async () => {
  const home = path.join(root, "home");
  vi.stubEnv("ADE_HOME", home);
  fs.mkdirSync(path.join(home, "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, "bin", process.platform === "win32" ? "daex.cmd" : "daex"), "", { mode: 0o755 });
  const original = gitProcess.runGit;
  vi.spyOn(gitProcess, "runGit").mockImplementation(async (args, opts) => {
    if (args[0] === "push") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "ls-remote") return offline;
    return original(args, opts);
  });
  const service = createProjectScaffoldService({
    logger: { warn() {}, info() {}, debug() {}, error() {} } as never, githubService: {} as never,
  });
  await expect(service.createLocalProject({ name: "new", parentDir: root, daexRemoteUrl: hosted })).rejects.toThrow(EMPTY_PROJECT_WORDS.firstUploadFailed);
  const project = path.join(root, "new");
  expect(git("-C", project, "show", "HEAD:README.md")).toContain("new");
  const helpers = git("-C", project, "config", "--local", "--null", "--get-all", "credential.https://git.ade-app.dev.helper");
  expect(helpers.split("\0")).toEqual(["", expect.stringMatching(/^!.* git credential$/), ""]);
});

it("keeps a new project with only the credential reset when this computer has no CLI", async () => {
  vi.spyOn(credentialHelper, "resolveDaexCredentialLauncherPath").mockReturnValue(null);
  const original = gitProcess.runGit;
  let tip = "";
  vi.spyOn(gitProcess, "runGit").mockImplementation(async (args, opts) => {
    if (args[0] === "push") tip = (await original(["rev-parse", "HEAD"], opts)).stdout.trim();
    if (args[0] === "push") return { exitCode: 0, stdout: "", stderr: "" };
    if (args[0] === "ls-remote") return { exitCode: 0, stdout: tip + "\trefs/heads/main\n", stderr: "" };
    return original(args, opts);
  });
  const warnings: string[] = [];
  const service = createProjectScaffoldService({
    logger: { warn: (event: string) => { warnings.push(event); }, info() {}, debug() {}, error() {} } as never, githubService: {} as never,
  });
  const { rootPath } = await service.createLocalProject({ name: "bare", parentDir: root, daexRemoteUrl: hosted });
  expect(git("-C", rootPath, "config", "--local", "--null", "--get-all", "credential.https://git.ade-app.dev.helper")).toBe("\0");
  // On the commit a cloud computer makes for an empty project, so both share their history.
  expect(git("-C", rootPath, "rev-list", "--max-parents=0", "HEAD")).toBe(FIRST_COMMIT.oid);
  expect(warnings).toContain("project_scaffold.daex_credential_helper_skipped");
});

it("switches the origin to GitHub whole or not at all", async () => {
  const addresses = () => [git("config", "--get-all", "remote.origin.url"), git("remote", "get-url", "--push", "--all", "origin")];
  git("remote", "add", "origin", hosted);
  git("remote", "set-url", "--push", "origin", hosted);
  // Git would still answer with the DAEX address after the switch.
  git("config", `url.${hosted}.insteadOf`, github);
  await expect(switchHostedOrigin(cwd, hosted, github)).rejects.toThrow(/another address/);
  expect(addresses()).toEqual([hosted, hosted]);
  git("config", "--unset", `url.${hosted}.insteadOf`);

  // An address that another file names can't be switched here.
  git("remote", "remove", "origin");
  const shared = path.join(root, "shared.config");
  fs.writeFileSync(shared, `[remote "origin"]\n\turl = ${hosted}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
  git("config", "include.path", shared);
  await expect(switchHostedOrigin(cwd, hosted, github)).rejects.toMatchObject({ code: "origin_set_elsewhere" });
  expect(addresses()).toEqual([hosted, hosted]);
  git("config", "--unset", "include.path");

  // A person's own rule for GitHub is no other address.
  git("remote", "add", "origin", hosted);
  git("config", "url.git@github.com:.insteadOf", "https://github.com/");
  await switchHostedOrigin(cwd, hosted, github);
  expect(git("config", "--get-all", "remote.origin.url")).toBe(github);
});

it("refuses a distinct push URL and a pushInsteadOf rewrite masked by an explicit push URL", async () => {
  git("remote", "add", "origin", hosted);
  git("remote", "set-url", "--push", "origin", github);
  const network = vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
  const service = createDaexAutoSaveService();
  expect((await service.saveLaneSnapshot(saveArgs())).status).toBe("skipped");
  git("remote", "set-url", "--push", "origin", hosted);
  git("config", "url." + github + ".pushInsteadOf", hosted);
  expect((await service.saveLaneSnapshot(saveArgs())).status).toBe("skipped");
  expect(network).not.toHaveBeenCalled();
});

it("chains a trailing save, excluding tracked secrets without modifying the index or working files", async () => {
  git("remote", "add", "origin", hosted);
  fs.writeFileSync(path.join(cwd, "config"), token);
  git("add", "config");
  const originalIndex = git("write-tree");
  const service = createDaexAutoSaveService();
  let trailing: ReturnType<typeof service.saveLaneSnapshot> | undefined;
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockImplementationOnce(async () => {
    fs.writeFileSync(path.join(cwd, "late"), "second turn");
    trailing = service.saveLaneSnapshot(saveArgs());
    return offline;
  }).mockResolvedValue(offline);
  const result = await service.saveLaneSnapshot(saveArgs());
  expect(result.status).toBe("saved_local");
  expect(await trailing).toEqual(result);
  const ref = "refs/daex/local-save/lane";
  expect(git("show", ref + ":late")).toBe("second turn");
  expect(git("log", "-2", "--first-parent", "--format=%s", ref)).toBe("daex:auto-save\ndaex:auto-save");
  // The committed version, not a deletion that a restore would repeat.
  expect(git("show", ref + ":config")).toBe("safe");
  expect(git("write-tree")).toBe(originalIndex);
  expect(fs.readFileSync(path.join(cwd, "config"), "utf8")).toBe(token);
});

it("keeps every HEAD commit, a conflicted file and the committed .npmrc in the save, and no UTF-16 secret", async () => {
  git("remote", "add", "origin", hosted);
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
  fs.writeFileSync(path.join(cwd, ".npmrc"), "engine-strict=true");
  git("add", ".npmrc");
  git("commit", "-qm", "npm settings");
  const service = createDaexAutoSaveService();
  await service.saveLaneSnapshot(saveArgs());
  git("switch", "-qc", "theirs");
  git("rm", "-q", "config");
  git("commit", "-qm", "delete config");
  git("switch", "-q", "main");
  fs.writeFileSync(path.join(cwd, "config"), "my edit");
  git("commit", "-qam", "after the first save");
  const head = git("rev-parse", "HEAD");
  expect(() => git("merge", "theirs")).toThrow();
  expect(git("status", "--porcelain", "config")).toBe("UD config");
  fs.writeFileSync(path.join(cwd, ".npmrc"), "_authToken=private");
  fs.writeFileSync(path.join(cwd, "notes.txt"), Buffer.from("\ufeffkey: " + token + "\r\n", "utf16le"));
  const result = await service.saveLaneSnapshot(saveArgs());
  expect(result).toMatchObject({ status: "saved_local", skippedSecretFiles: [".npmrc", "notes.txt"] });
  const ref = "refs/daex/local-save/lane";
  git("merge-base", "--is-ancestor", head, ref);
  expect(git("show", ref + ":.npmrc")).toBe("engine-strict=true");
  expect(git("show", ref + ":config")).toBe("my edit");
  expect(git("ls-tree", "--name-only", ref)).not.toContain("notes.txt");
});

it("never reports a local save when the recovery ref cannot be written", async () => {
  git("remote", "add", "origin", hosted);
  git("update-ref", "refs/daex/local-save", "HEAD");
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockResolvedValue(offline);
  expect(await createDaexAutoSaveService().saveLaneSnapshot(saveArgs())).toMatchObject({ status: "failed", reason: "local_ref_failed" });
});

it.each(["finish", "undo"])("aborts %s before a tracked file overwrites an ignored .env", async (mode) => {
  const secret = path.join(cwd, ".env");
  const lane = path.join(root, "lane");
  if (mode === "undo") {
    fs.writeFileSync(secret, "tracked");
    git("add", "-f", ".env");
    git("commit", "-qm", "track");
  }
  git("worktree", "add", "-qb", "topic", lane);
  if (mode === "finish") {
    fs.writeFileSync(path.join(lane, ".env"), "tracked");
    git("-C", lane, "add", "-f", ".env");
  } else {
    git("-C", lane, "rm", ".env");
  }
  git("-C", lane, "commit", "-qm", "change");
  const service = createLaneFinishService({
    projectRoot: cwd, getDefaultBranch: () => "main",
    getLane: () => ({ id: "lane", name: "topic", branchRef: "topic", worktreePath: lane, laneType: "worktree" }),
  });
  const args = { laneId: "lane" };
  if (mode === "undo") expect((await service.finishLane(args)).status).toBe("merged");
  const bytes = Buffer.from([0, 13, 255, 10, 99]);
  fs.writeFileSync(secret, bytes);
  const head = git("rev-parse", "HEAD");
  await expect(mode === "finish" ? service.finishLane(args) : service.undoLaneFinish(args)).rejects.toThrow(/ignored file/);
  expect(fs.readFileSync(secret)).toEqual(bytes);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
});

const laneFixture = () => {
  const lane = path.join(root, "lane");
  git("worktree", "add", "-qb", "topic", lane);
  const service = createLaneFinishService({
    projectRoot: cwd, getDefaultBranch: () => "main",
    getLane: () => ({ id: "lane", name: "topic", branchRef: "topic", worktreePath: lane, laneType: "worktree" }),
  });
  return { lane, service, args: { laneId: "lane" } };
};

it("answers a second undo with the first one, so the next merge still brings the lane's files", async () => {
  const { lane, service, args } = laneFixture();
  fs.writeFileSync(path.join(lane, "feature"), "lane work");
  git("-C", lane, "add", "feature");
  git("-C", lane, "commit", "-qm", "feature");
  const merged = await service.finishLane(args);
  if (merged.status !== "merged") throw new Error(merged.status);
  const first = await service.undoLaneFinish(args);
  const main = git("rev-parse", "main");
  expect(await service.undoLaneFinish(args)).toMatchObject({ ...first, primaryUpdated: false });
  expect(git("rev-parse", "main")).toBe(main);
  expect((await service.finishLane(args)).status).toBe("merged");
  expect(fs.readFileSync(path.join(cwd, "feature"), "utf8")).toBe("lane work");
  // An older merge that main no longer has cannot be undone into an empty commit.
  await service.undoLaneFinish(args);
  await expect(service.undoLaneFinish({ ...args, mergeCommitSha: merged.mergeCommitSha })).rejects.toMatchObject({ code: "invalid_undo_commit" });
});

// A folder without write permission stops Git like an open file does on Windows. Root ignores it.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("puts the main checkout back when a locked file stops the merge", async () => {
  fs.mkdirSync(path.join(cwd, "locked"));
  fs.writeFileSync(path.join(cwd, "locked", "file"), "old");
  git("add", ".");
  git("commit", "-qm", "locked");
  const { lane, service, args } = laneFixture();
  fs.writeFileSync(path.join(lane, "config"), "new");
  fs.mkdirSync(path.join(lane, "added"));
  fs.writeFileSync(path.join(lane, "added", "file"), "new");
  fs.writeFileSync(path.join(lane, "locked", "file"), "new");
  git("-C", lane, "add", ".");
  git("-C", lane, "commit", "-qm", "change");
  fs.writeFileSync(path.join(cwd, ".env"), "mine");
  const head = git("rev-parse", "HEAD");
  fs.chmodSync(path.join(cwd, "locked"), 0o555);
  try {
    await expect(service.finishLane(args)).rejects.toMatchObject({ code: "primary_locked", message: expect.stringContaining("locked/file") });
  } finally {
    fs.chmodSync(path.join(cwd, "locked"), 0o755);
  }
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
  expect(fs.readFileSync(path.join(cwd, "config"), "utf8")).toBe("safe");
  expect(fs.existsSync(path.join(cwd, "added"))).toBe(false);
  expect(fs.readFileSync(path.join(cwd, ".env"), "utf8")).toBe("mine");
  expect((await service.finishLane(args)).status).toBe("merged");
});

it("names the file and commit of a secret in public history, and lets harmless names through", async () => {
  fs.writeFileSync(path.join(cwd, ".env.development"), "PORT=3000");
  fs.writeFileSync(path.join(cwd, "talk.key"), "slides");
  git("add", "-f", ".");
  git("commit", "-qm", "harmless");
  await checkPublishHistory(cwd, false);
  fs.writeFileSync(path.join(cwd, "log.txt"), Buffer.from(token, "utf16le"));
  git("add", ".");
  git("commit", "-qm", "log");
  await expect(checkPublishHistory(cwd, false)).rejects.toThrow("'log.txt' (commit " + git("rev-parse", "--short", "HEAD") + ")");
  git("reset", "-q", "--hard", "HEAD~1");
  git("commit", "-q", "--allow-empty", "-m", "use " + token);
  await expect(checkPublishHistory(cwd, false)).rejects.toThrow(/message of commit/);
  git("reset", "-q", "--hard", "HEAD~1");
  fs.writeFileSync(path.join(cwd, ".env"), "A=1");
  git("add", "-f", ".env");
  git("commit", "-qm", "env");
  await expect(checkPublishHistory(cwd, false)).rejects.toThrow("'.env' (commit");
});

it("checks every public blob pathname, including copies of safe files after a secret-looking directory", async () => {
  fs.mkdirSync(path.join(cwd, "empty.key"));
  fs.writeFileSync(path.join(cwd, "empty.key", "file"), "safe");
  fs.writeFileSync(path.join(cwd, ".env"), "safe");
  git("add", "-f", ".");
  git("commit", "-qm", "copy");
  await expect(checkPublishHistory(cwd, false)).rejects.toThrow("'.env'");
});

it("checks public history on outgoing branches even when HEAD is clean", async () => {
  git("switch", "-qc", "topic");
  fs.writeFileSync(path.join(cwd, "config"), token);
  git("commit", "-qam", "secret");
  git("switch", "-q", "main");
  await expect(checkPublishHistory(cwd, false)).rejects.toThrow(/secret/);
});

it("serializes publish after a private push and resumes a verified transfer after a failed switch", async () => {
  const source = path.join(root, "source.git");
  const destination = path.join(root, "github.git");
  git("clone", "-q", "--bare", ".", source);
  git("init", "-q", "--bare", destination);
  git("remote", "add", "origin", hosted);
  git("remote", "add", "daex-backup", "https://example.com/mine.git");
  const frozen = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "ahead");
  git("tag", "v1");
  const tip = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(cwd, "draft"), "private");
  let switching = 0;
  let pushing = false;
  const switches: Record<string, unknown>[] = [];
  const publish = () => publishProjectRefs({
    projectRoot: cwd, accountProjectId: "ap_" + "a".repeat(32), origin: parseCodeHostRemote(hosted),
    target: { owner: "test", name: "project", repoId: 42, isPrivate: true, cloneUrl: github },
    getAccountDirectoryBaseUrl: () => DEFAULT_ADE_ACCOUNT_DIRECTORY_URL, getAccountAccessToken: async () => "fixture",
    logger: { warn() {} },
    fetchImpl: async (url, init) => {
      expect(pushing).toBe(false);
      const step = String(url).split("/").at(-1);
      if (step === "switch") {
        switches.push(JSON.parse(String(init?.body)));
        if (!switching++) return new Response(null, { status: 503 });
      }
      return Response.json({
        moveId: "move", ok: true, sourceManifest: { "refs/heads/main": frozen }, privateSaveRefs: ["refs/daex/save/lane/computer"],
        state: step === "switch" ? "switched" : step === "start" ? "checking" : "frozen",
      });
    },
  });
  let pending: Promise<unknown> | undefined;
  let githubPushes = 0;
  vi.spyOn(transport, "runGitWithGithubAuthFallback").mockImplementation(async (args, opts) => {
    if (args.some((arg) => arg.includes(":refs/daex/save/"))) {
      expect(args).toContain(hosted);
      expect(args).not.toContain("origin");
      pushing = true;
      pending = publish().catch((error) => error);
      const result = await runGit(args.map((arg) => arg === hosted ? source : arg), opts);
      pushing = false;
      return result;
    }
    if (args.includes("push")) githubPushes++;
    return runGit(args.map((arg) => arg === "origin" || arg === hosted ? source : arg === github ? destination : arg), opts);
  });
  expect((await createDaexAutoSaveService().saveLaneSnapshot(saveArgs())).status).toBe("saved");
  expect(await pending).toBeInstanceOf(Error);
  git("tag", "-f", "v1", frozen);
  await expect(publish()).rejects.toMatchObject({ code: "repo_name_taken" });
  git("tag", "-f", "v1", tip);
  git("reset", "--soft", frozen);
  await expect(publish()).rejects.toMatchObject({ code: "repo_name_taken" });
  git("reset", "--soft", tip);
  // Work goes on between the tries: a new lane's branch, and a commit on main.
  git("branch", "new-lane", frozen);
  git("commit", "--allow-empty", "-qm", "later");
  const later = git("rev-parse", "HEAD");
  expect(await publish()).toMatchObject({ state: "pushed", recoveryNote: expect.stringContaining("not pushed") });
  expect(githubPushes).toBe(2);
  expect(git("remote", "get-url", "daex-backup")).toBe("https://example.com/mine.git");
  expect(git("remote", "get-url", "daex-backup-2")).toBe(hosted);
  expect(switches).toHaveLength(2);
  expect(switches[1]).toMatchObject({ verifiedRefs: { "refs/heads/main": later, "refs/heads/new-lane": frozen, "refs/tags/v1": tip }, fastForwardedFrom: { "refs/heads/main": frozen } });
  expect(git("-C", destination, "for-each-ref", "refs/daex")).toBe("");
  expect(git("-C", source, "show", "refs/daex/save/lane/computer:draft")).toBe("private");
  expect((await createDaexAutoSaveService().saveLaneSnapshot(saveArgs())).status).toBe("skipped");
}, 30_000);
