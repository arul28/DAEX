import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrainGitTokens, GitTokenRefusedError } from "../../../../../ade-cli/src/services/github/gitCredentialHelper";
import { resolveMachineAdeLayout } from "../../../../../ade-cli/src/services/projects/machineLayout";
import type { AppGrantReader } from "../../../shared/github/githubAppGrant";
import type { AgentChatEvent } from "../../../shared/types/chat";
import { setDefaultDaexGitTokenClient, type DaexGitTokenClient } from "../codeHosts/daexGitTokenClient";
import { createGithubSessionEnv } from "./githubSessionEnv";
import {
  configureGithubShellShim,
  githubShellShimEnv,
  noteGuestTurnForGitTokens,
  resetGithubShellShim,
  setGithubShellTokenAnswer,
} from "./githubShellShim";

const APP = "ghu_app_token";
const GH_COPY = "gho_account_copy";
const PAT = "ghp_saved_pat";

function service(input: {
  appToken: string | null;
  installed: boolean;
  canPush?: boolean;
  ghCopy: string | null;
  pat?: string | null;
  ownGhLogin?: boolean;
}) {
  const permissions = input.installed
    ? { contents: input.canPush === false ? "read" : "write" }
    : {};
  const readGrant = (async () => ({ installed: input.installed, permissions })) as unknown as AppGrantReader;
  return createGithubSessionEnv({
    // A service that does not answer shells leaves the process-wide answer alone.
    answersShells: false,
    readAccountAppToken: async () => input.appToken,
    peekAccountAppToken: () => input.appToken,
    peekAccountGhToken: () => input.ghCopy,
    peekAccountPatToken: () => input.pat ?? null,
    readGrant,
    readRepoOwner: async () => "yoink-labs",
    hasOwnGhLogin: () => input.ownGhLogin ?? false,
  });
}

describe("createGithubSessionEnv", () => {
  // The shim is not configured in this process, so a session gets the token itself.
  it.each([
    { name: "App installed on the owner", appToken: APP, installed: true, ghCopy: GH_COPY, expected: APP },
    { name: "owner without the App, account gh copy", appToken: APP, installed: false, ghCopy: GH_COPY, expected: GH_COPY },
    { name: "no App sign-in, account gh copy", appToken: null, installed: false, ghCopy: GH_COPY, expected: GH_COPY },
    { name: "owner without the App, no copy", appToken: APP, installed: false, ghCopy: null, expected: null },
  ])("gives gh the right token: $name", async ({ appToken, installed, ghCopy, expected }) => {
    const env = service({ appToken, installed, ghCopy });
    expect(await env.tokenForOwner("yoink-labs")).toBe(expected);
    const session = await env.forSession({});
    expect(session?.GH_TOKEN ?? null).toBe(expected);
  });

  it("gates git transport on contents:write and falls back to account gh copy or PAT", async () => {
    const readOnlyApp = service({ appToken: APP, installed: true, canPush: false, ghCopy: GH_COPY, pat: PAT });
    expect(await readOnlyApp.tokenForOwner("yoink-labs")).toBe(APP);
    expect(await readOnlyApp.tokenForOwner("yoink-labs", { use: "git" })).toBe(GH_COPY);

    const orgWithoutAppPatOnly = service({ appToken: APP, installed: false, ghCopy: null, pat: PAT });
    expect(await orgWithoutAppPatOnly.tokenForOwner("yoink-labs", { use: "git" })).toBe(PAT);

    const writableApp = service({ appToken: APP, installed: true, canPush: true, ghCopy: GH_COPY, pat: PAT });
    expect(await writableApp.tokenForOwner("yoink-labs", { use: "git" })).toBe(APP);

    const readOnlyAppNoFallback = service({ appToken: APP, installed: true, canPush: false, ghCopy: null, pat: null });
    expect(await readOnlyAppNoFallback.tokenForOwner("yoink-labs", { use: "git" })).toBe(APP);
  });

  it.each([
    { name: "gh has its own login", env: {}, ownGhLogin: true },
    { name: "the session has its own token", env: { GITHUB_TOKEN: "ghp_own" }, ownGhLogin: false },
  ])("adds nothing when $name", async ({ env, ownGhLogin }) => {
    const sessionEnv = service({ appToken: APP, installed: false, ghCopy: GH_COPY, ownGhLogin });
    expect(await sessionEnv.forSession(env)).toBeNull();
  });
});

const slug = "abcdefghijklmnopqrstuvwx";
const foreignSlug = "zyxwvutsrqponmlkjihgfedc";
const token = (letter: string) => "daex_git_v1_" + letter.repeat(32);

let base = "";
let projectRoot = "";
let shellEnv: NodeJS.ProcessEnv = {};
let sockDir = "";
let writesFrozen = false;
// Held here: the endpoint keeps only a weak reference to a project's service.
const githubAnswer = async () => null;
const forgetToken = vi.fn();

function git(operation: "fill" | "reject", request: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["credential", operation], { cwd: projectRoot, env: shellEnv, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(request);
  });
}
const requestFor = (repo: string) => `protocol=https\nhost=git.ade-app.dev\npath=p/${repo}.git\n`;

function userMessage(metadata?: Record<string, unknown>): AgentChatEvent {
  return { type: "user_message", text: "hello", ...(metadata ? { metadata } : {}) } as AgentChatEvent;
}

describe.skipIf(process.platform === "win32")("DAEX Git tokens for a session", () => {
  beforeEach(async () => {
    // A Unix socket path has a limit of about 100 bytes.
    const tmpRoot = process.platform !== "win32" && os.tmpdir().length > 40 ? "/tmp" : os.tmpdir();
    base = fs.realpathSync(fs.mkdtempSync(path.join(tmpRoot, "gs-")));
    projectRoot = path.join(base, "project");
    fs.mkdirSync(projectRoot);
    execFileSync("git", ["init", "-q"], { cwd: projectRoot });
    execFileSync("git", ["remote", "add", "origin", `https://git.ade-app.dev/p/${slug}.git`], { cwd: projectRoot });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: base, ADE_HOME: path.join(base, "h"), ADE_PROJECT_ROOT: projectRoot,
      GIT_CONFIG_GLOBAL: path.join(base, "none"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "",
    };
    sockDir = resolveMachineAdeLayout(env).sockDir;
    writesFrozen = false;
    forgetToken.mockReset();
    setDefaultDaexGitTokenClient({
      forgetToken,
      clear: () => {},
      getTokenForSlug: async (_slug: string, scope: "read" | "write") => {
        const value = scope === "read" ? token("r") : writesFrozen ? null : token("w");
        return value ? { token: value, expiresAt: Date.now() + 60_000, scope } : null;
      },
    } as unknown as DaexGitTokenClient);
    expect(configureGithubShellShim({ env, shimsRoot: path.join(base, "shims") })).toBeNull();
    const projectKey = setGithubShellTokenAnswer(githubAnswer);
    await vi.waitFor(() => {
      const added = githubShellShimEnv(env, null, process.platform, projectKey, { codeHostKind: "daex" });
      expect(added).not.toBeNull();
      shellEnv = { ...env, ...added, ADE_CHAT_SESSION_ID: "chat-host" };
    });
  });

  afterEach(async () => {
    await resetGithubShellShim();
    setGithubShellTokenAnswer(null);
    setDefaultDaexGitTokenClient(null);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("gives real Git the project's own token only, falls back to read, and forgets a refused token", async () => {
    expect((await git("fill", requestFor(slug))).stdout).toContain(`password=${token("w")}`);
    expect((await git("fill", requestFor(foreignSlug))).stdout).not.toContain("daex_git_v1_");
    writesFrozen = true;
    expect((await git("fill", requestFor(slug))).stdout).toContain(`password=${token("r")}`);
    await git("reject", `${requestFor(slug)}username=x\npassword=${token("r")}\n`);
    expect(forgetToken).toHaveBeenCalledWith(slug, token("r"));
  });

  it("asks Git for an origin the config file can't settle: this project's own, as Git rewrites it", async () => {
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd });
    run(projectRoot, "config", "extensions.worktreeConfig", "true");
    const foreign = path.join(base, "foreign");
    run(base, "init", "-q", foreign);
    run(foreign, "remote", "add", "origin", `https://git.ade-app.dev/p/${foreignSlug}.git`);
    vi.stubEnv("GIT_DIR", path.join(foreign, ".git"));
    try {
      expect((await git("fill", requestFor(slug))).stdout).toContain(`password=${token("w")}`);
      expect((await git("fill", requestFor(foreignSlug))).stdout).not.toContain("daex_git_v1_");
    } finally {
      vi.unstubAllEnvs();
    }
    run(projectRoot, "config", "url.https://example.com/.insteadOf", "https://git.ade-app.dev/");
    expect((await git("fill", requestFor(slug))).stdout).not.toContain("daex_git_v1_");
  });

  it("gives no token while a guest drives a chat of the project, whatever the caller claims", async () => {
    const tokensFor = (chat: string | undefined) => createBrainGitTokens({ env: { ...shellEnv, ADE_CHAT_SESSION_ID: chat }, sockDir });
    const terminal = () => createBrainGitTokens({ env: {}, sockDir });
    expect(await tokensFor("chat-guest").read(slug, "write")).toBe(token("w"));
    expect(await terminal().read(slug, "write")).toBe(token("w"));

    noteGuestTurnForGitTokens(projectRoot, "chat-guest", userMessage({
      author: { kind: "guest", name: "Guest", userId: "user_guest" }, laneShareGuestSend: true,
    }));
    await expect(tokensFor("chat-guest").read(slug, "write")).rejects.toBeInstanceOf(GitTokenRefusedError);
    for (const spoofed of [tokensFor("chat-host"), tokensFor(undefined), terminal()]) {
      await expect(spoofed.read(slug, "write")).rejects.toBeInstanceOf(GitTokenRefusedError);
    }
    expect((await git("fill", requestFor(slug))).stdout).not.toContain("daex_git_v1_");

    // The host writes while the guest's turn runs: the turn is still the guest's.
    noteGuestTurnForGitTokens(projectRoot, "chat-guest", userMessage());
    await expect(tokensFor("chat-host").read(slug, "write")).rejects.toBeInstanceOf(GitTokenRefusedError);
    noteGuestTurnForGitTokens(projectRoot, "chat-guest", { type: "done" } as AgentChatEvent);
    noteGuestTurnForGitTokens(projectRoot, "chat-guest", userMessage());
    expect(await tokensFor("chat-guest").read(slug, "write")).toBe(token("w"));
  });
});
