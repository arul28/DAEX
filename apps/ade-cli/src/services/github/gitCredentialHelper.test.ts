import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_ADE_ACCOUNT_DIRECTORY_URL } from "../../../../desktop/src/shared/accountDirectory";
import { createDaexGitTokenClient, machineGitTokenClient, setDefaultDaexGitTokenClient } from "../../../../desktop/src/main/services/codeHosts/daexGitTokenClient";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADE_GIT_CREDENTIAL_HELPER_KEY,
  createBrainGitTokens,
  adeGitCredentialHelperValue,
  ensureCloudGitCredentialHelper,
  formatGitCredentialMissingMessage,
  githubOwnerFromCredentialPath,
  parseAdeGitCredentialHelperLauncher,
  repairCloudLocalCredentialHelper,
  runGitCredentialHelper,
  readHostedCredential,
  resolveDaexCredentialLauncherPath,
} from "./gitCredentialHelper";

async function invokeHelper(
  operation: string,
  requestText: string,
  deps: {
    readToken: (ctx: { owner: string | null }) => Promise<string | null>;
    readDaexToken?: Parameters<typeof runGitCredentialHelper>[1]["readDaexToken"];
    describeFailure?: (ctx: { owner: string | null; error: unknown }) => Promise<string | null> | string | null;
  },
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (chunk) => { out += String(chunk); });
  stderr.on("data", (chunk) => { err += String(chunk); });
  stdin.end(requestText);
  const exitCode = await runGitCredentialHelper(operation, { ...deps, stdin, stdout, stderr });
  return { exitCode, stdout: out, stderr: err };
}

it("stops the credential chain when an agent cannot reach the broker", async () => {
  const slug = "abcdefghijklmnopqrstuvwx";
  const broker = createBrainGitTokens({ env: { ADE_CHAT_SESSION_ID: "chat" }, sockDir: path.join(os.tmpdir(), "no-broker") });
  const answer = await invokeHelper("get", "protocol=https\nhost=git.ade-app.dev\npath=p/" + slug + ".git\n\n", {
    readToken: async () => null,
    readDaexToken: () => readHostedCredential((scope) => broker.read(slug, scope)),
  });
  expect(answer.stdout).toBe("quit=true\n");
});

describe("resolveDaexCredentialLauncherPath", () => {
  const original = Object.getOwnPropertyDescriptor(process.versions, "electron");
  beforeEach(() => { Object.defineProperty(process.versions, "electron", { value: "40.0.0", configurable: true }); });
  afterEach(() => {
    if (original) Object.defineProperty(process.versions, "electron", original);
    else delete (process.versions as Record<string, string | undefined>).electron;
  });

  it("never records the app itself, and finds the command the app installs on each system", () => {
    const macApp = "/Applications/DAEX.app/Contents/MacOS/DAEX";
    const winApp = "C:\\Users\\dev\\AppData\\Local\\Programs\\DAEX\\DAEX.exe";
    const resolve = (app: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, ...installed: string[]) =>
      resolveDaexCredentialLauncherPath(platform === "win32" ? "C:\\ade" : "/ade-home", (file) => [app, ...installed].includes(file), app, platform, env);
    const mac = { HOME: "/Users/dev" };
    const win = { USERPROFILE: "C:\\Users\\dev", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" };

    expect(resolve(macApp, "darwin", mac)).toBeNull();
    expect(resolve(winApp, "win32", win)).toBeNull();
    const macShim = "/Applications/DAEX.app/Contents/Resources/ade-cli/bin/daex";
    expect(resolve(macApp, "darwin", mac, macShim)).toBe(macShim);
    expect(resolve(macApp, "darwin", mac, macShim, "/Users/dev/.local/bin/daex")).toBe("/Users/dev/.local/bin/daex");
    const winCommand = "C:\\Users\\dev\\AppData\\Local\\ADE\\bin\\daex.cmd";
    expect(resolve(winApp, "win32", win, winCommand)).toBe(winCommand);
  });
});

describe("runGitCredentialHelper", () => {
  it("skips readToken and prints nothing for non-github.com or non-https requests", async () => {
    const readToken = vi.fn(async () => "ghp_should_not_run");
    const gitlab = await invokeHelper("get", "protocol=https\nhost=gitlab.com\n\n", { readToken });
    expect(gitlab).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    const http = await invokeHelper("get", "protocol=http\nhost=github.com\n\n", { readToken });
    expect(http).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(readToken).not.toHaveBeenCalled();
  });

  it("only answers DAEX HTTPS requests carrying a project path and never asks GitHub", async () => {
    const slug = "abcdefghijklmnopqrstuvwx";
    const readToken = vi.fn(async () => "not-for-daex");
    const token = "daex_git_v1_" + "x".repeat(32);
    const id = "ap_" + "a".repeat(32);
    const requests: string[] = [];
    const client = createDaexGitTokenClient({
      getAccountAccessToken: async () => "account-fixture",
      getAccountDirectoryBaseUrl: () => DEFAULT_ADE_ACCOUNT_DIRECTORY_URL,
      getMachineKey: () => "machine-fixture",
      resolveProjectIdBySlug: () => null, // Cloud computer before its first project sync.
      fetchImpl: async (url, init) => {
        const target = new URL(String(url));
        requests.push(target.pathname + target.search);
        if (init?.method === "POST") {
          expect(JSON.parse(String(init.body))).toEqual({ scope: "write", machineKey: "machine-fixture" });
          return Response.json({ token });
        }
        return Response.json({ projects: [{ id, host: "daex", stableId: slug }] });
      },
    });
    const readDaexToken = vi.fn(async ({ slug }: { slug: string }) => (await client.getTokenForSlug(slug, "write"))?.token ?? null);
    for (const host of ["git.ade-app.dev", "git-dev.ade-app.dev"]) {
      const request = "protocol=https\nhost=" + host + "\npath=p/" + slug + ".git\n\n";
      const answer = await invokeHelper("get", request, { readToken, readDaexToken });
      expect(answer.stdout).toBe("username=x\npassword=" + token + "\n");
      expect(readDaexToken).toHaveBeenCalledWith({ slug, host });
      for (const denied of [request.replace("https", "http"), request.replace(slug, "other"), request.replace(host, host + ".invalid")]) {
        expect((await invokeHelper("get", denied, { readToken, readDaexToken })).stdout).toBe("");
      }
    }
    expect(requests).toEqual(["/account/projects?hosted=1", "/account/projects/" + id + "/git-token"]);
    expect(readDaexToken).toHaveBeenCalledTimes(2);
    expect(readToken).not.toHaveBeenCalled();
  });

  it("clears cached and pending Git credentials across machine account transitions", async () => {
    let signedOut!: () => void;
    let signedIn!: () => void;
    const detach = vi.fn();
    const auth = {
      onSignedOut: (listener: () => void) => { signedOut = listener; return detach; },
      onSignedIn: (listener: () => void) => { signedIn = listener; return detach; },
    };
    const slug = "abcdefghijklmnopqrstuvwx";
    const token = (letter: string) => "daex_git_v1_" + letter.repeat(32);
    let resolveMint!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { resolveMint = resolve; });
    let started!: () => void;
    const mintStarted = new Promise<void>((resolve) => { started = resolve; });
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(Response.json({ token: token("a") }))
      .mockImplementationOnce(() => { started(); return pending; })
      .mockResolvedValueOnce(Response.json({ token: token("b") }));
    const deps = {
      getAccountAccessToken: async () => "account-fixture",
      getAccountDirectoryBaseUrl: () => DEFAULT_ADE_ACCOUNT_DIRECTORY_URL,
      getMachineKey: () => "machine-fixture",
      resolveProjectIdBySlug: () => "ap_" + "a".repeat(32),
      isTemporaryAccountError: () => true,
      fetchImpl,
    };
    try {
      const first = machineGitTokenClient(auth, deps);
      const second = machineGitTokenClient(auth, deps);
      expect((await first.getTokenForSlug(slug, "read"))?.token).toBe(token("a"));
      const oldWrite = second.getTokenForSlug(slug, "write");
      await mintStarted;
      signedOut();
      signedIn();
      resolveMint(Response.json({ token: token("x") }));
      expect(await oldWrite).toBeNull();
      expect((await second.getTokenForSlug(slug, "read"))?.token).toBe(token("b"));
    } finally {
      setDefaultDaexGitTokenClient(null);
    }
    expect(detach).toHaveBeenCalledTimes(2);
  });

  it("recovers a published alias with read scope when writes are frozen", async () => {
    const slug = "abcdefghijklmnopqrstuvwx";
    const scopes: string[] = [];
    const token = "daex_git_v1_" + "r".repeat(32);
    const client = createDaexGitTokenClient({
      getAccountAccessToken: async () => "account-fixture",
      getAccountDirectoryBaseUrl: () => DEFAULT_ADE_ACCOUNT_DIRECTORY_URL,
      getMachineKey: () => "machine-fixture",
      resolveProjectIdBySlug: () => null,
      fetchImpl: async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ projects: [{
          id: "ap_" + "b".repeat(32), host: "github.com", aliases: ["repo:git.ade-app.dev/p/" + slug],
        }] });
        const { scope } = JSON.parse(String(init.body));
        scopes.push(scope);
        return scope === "write" ? new Response(null, { status: 403 }) : Response.json({ token, scope });
      },
    });
    const response = await invokeHelper("get", "protocol=https\nhost=git.ade-app.dev\npath=p/" + slug + ".git\n\n", {
      readToken: async () => null,
      readDaexToken: ({ slug }) => readHostedCredential(async (scope) => (await client.getTokenForSlug(slug, scope))?.token ?? null),
    });
    expect(scopes).toEqual(["write", "read"]);
    expect(response.stdout).toContain("password=" + token);
  });

  it("extracts owner from git credential path and answers https://github.com", async () => {
    const readToken = vi.fn(async () => "ghu_account_app_token");
    const res = await invokeHelper("get", "protocol=https\nhost=github.com\npath=acme-org/web.git\n\n", { readToken });
    expect(readToken).toHaveBeenCalledWith({ owner: "acme-org" });
    expect(res).toEqual({
      exitCode: 0,
      stdout: "username=x-access-token\npassword=ghu_account_app_token\n",
      stderr: "",
    });
  });

  it("prints actionable stderr message from describeFailure when no credential can push", async () => {
    const res = await invokeHelper("get", "protocol=https\nhost=github.com\npath=acme-org/web.git\n\n", {
      readToken: async () => { throw new Error("GitHub auth missing"); },
      describeFailure: ({ owner }) => formatGitCredentialMissingMessage({ kind: "app_not_installed", owner: owner ?? "acme-org" }),
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("isn't installed on acme-org");
    expect(res.stderr).toContain("gh auth login");
  });

  it("validates githubOwnerFromCredentialPath and parseAdeGitCredentialHelperLauncher", () => {
    expect(githubOwnerFromCredentialPath("/acme-org/repo.git")).toBe("acme-org");
    expect(githubOwnerFromCredentialPath("bad owner/repo")).toBeNull();
    expect(parseAdeGitCredentialHelperLauncher("!'/opt/ade/bin/ade' git credential")).toBe("/opt/ade/bin/ade");
    expect(parseAdeGitCredentialHelperLauncher("!'/home/node/.ade/bin/daex' git credential")).toBe("/home/node/.ade/bin/daex");
    expect(parseAdeGitCredentialHelperLauncher("!gh auth git-credential")).toBeNull();
  });
});

describe("ensureCloudGitCredentialHelper & repairCloudLocalCredentialHelper", () => {
  let dir: string;
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, nosystem: process.env.GIT_CONFIG_NOSYSTEM };
  const gitGlobal = (args: string[]): string => {
    try {
      return execFileSync("git", ["config", "--global", ...args], { encoding: "utf8" });
    } catch {
      return "";
    }
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-git-cred-helper-"));
    process.env.GIT_CONFIG_GLOBAL = path.join(dir, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  });

  afterEach(() => {
    if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = saved.global;
    if (saved.nosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = saved.nosystem;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes global helper, updates its own launcher path, and never overwrites a user helper", async () => {
    const adeHome = path.join(dir, "ade");
    const first = await ensureCloudGitCredentialHelper({ adeHome, launcher: "/opt/ade/bin/ade" });
    expect(first).toEqual({ state: "written", launcher: "/opt/ade/bin/ade" });
    expect(gitGlobal(["--get-all", ADE_GIT_CREDENTIAL_HELPER_KEY]).trimEnd().split(/\r?\n/)).toEqual([
      "",
      adeGitCredentialHelperValue("/opt/ade/bin/ade"),
    ]);

    for (const host of ["git.ade-app.dev", "git-dev.ade-app.dev"]) {
      const prefix = "credential.https://" + host;
      expect(gitGlobal(["--get-all", prefix + ".helper"]).trimEnd().split(/\r?\n/)).toEqual(["", adeGitCredentialHelperValue("/opt/ade/bin/ade")]);
      expect(gitGlobal([prefix + ".useHttpPath"]).trim()).toBe("true");
      expect(gitGlobal([prefix + ".interactive"]).trim()).toBe("false");
    }
    const again = await ensureCloudGitCredentialHelper({ adeHome, launcher: "/opt/ade/bin/ade" });
    expect(again).toEqual({ state: "current", launcher: "/opt/ade/bin/ade" });

    const updated = await ensureCloudGitCredentialHelper({ adeHome, launcher: "/home/node/.ade/bin/ade" });
    expect(updated).toEqual({ state: "written", launcher: "/home/node/.ade/bin/ade" });
    expect(gitGlobal(["--get-all", ADE_GIT_CREDENTIAL_HELPER_KEY]).trimEnd().split(/\r?\n/)).toEqual([
      "",
      adeGitCredentialHelperValue("/home/node/.ade/bin/ade"),
    ]);

    // A person configures their own helper: DAEX must keep it.
    execFileSync("git", ["config", "--global", "--replace-all", ADE_GIT_CREDENTIAL_HELPER_KEY, "!gh auth git-credential"]);
    const kept = await ensureCloudGitCredentialHelper({ adeHome, launcher: "/opt/ade/bin/ade" });
    expect(kept).toEqual({ state: "kept" });
    expect(gitGlobal(["--get-all", ADE_GIT_CREDENTIAL_HELPER_KEY]).trim()).toBe("!gh auth git-credential");
  });

  it("repairs a stale local DAEX credential helper path (e.g. after a cloud computer move) while leaving live or user helpers alone", async () => {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "--local", "--add", ADE_GIT_CREDENTIAL_HELPER_KEY, ""], { cwd: repo });
    execFileSync("git", ["config", "--local", "--add", ADE_GIT_CREDENTIAL_HELPER_KEY, adeGitCredentialHelperValue("/home/node/.ade/bin/ade")], { cwd: repo });

    const local = (...args: string[]) => execFileSync("git", ["config", "--local", ...args], { cwd: repo, encoding: "utf8" }).trimEnd();
    const prefix = "credential.https://git.ade-app.dev";
    local(prefix + ".helper", adeGitCredentialHelperValue("/home/node/.ade/bin/ade"));
    local(prefix + ".useHttpPath", "false");
    local("credential.https://git-dev.ade-app.dev.helper", "custom");

    const repaired = await repairCloudLocalCredentialHelper(repo, {
      launcher: "/opt/ade/bin/ade",
      isExecutable: (file) => file === "/opt/ade/bin/ade",
    });
    expect(repaired).toBe("repaired");
    const entries = execFileSync("git", ["config", "--local", "--get-all", ADE_GIT_CREDENTIAL_HELPER_KEY], { cwd: repo, encoding: "utf8" })
      .trimEnd()
      .split(/\r?\n/);
    expect(entries).toEqual(["", adeGitCredentialHelperValue("/opt/ade/bin/ade")]);

    expect(local("--get-all", prefix + ".helper").split(/\r?\n/)).toEqual(["", adeGitCredentialHelperValue("/opt/ade/bin/ade")]);
    expect(local(prefix + ".useHttpPath")).toBe("true");
    expect(local(prefix + ".interactive")).toBe("false");
    expect(local("credential.https://git-dev.ade-app.dev.helper")).toBe("custom");

    // Already live: unchanged.
    const unchanged = await repairCloudLocalCredentialHelper(repo, {
      launcher: "/opt/ade/bin/ade",
      isExecutable: (file) => file === "/opt/ade/bin/ade",
    });
    expect(unchanged).toBe("unchanged");
  });
});
