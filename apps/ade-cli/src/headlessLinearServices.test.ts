import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const ghAuthTokenMock = vi.hoisted(() => vi.fn());

// `gh auth token` runs as a spawned child (reaped with its helpers). The
// mock answers through an execFile-style callback, so a test decides when and
// how gh exits; the child it returns has no pid, so no real group is signalled.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const commandArgs = args[1];
      if (
        Array.isArray(commandArgs)
        && commandArgs[0] === "auth"
        && commandArgs[1] === "token"
        && ghAuthTokenMock.getMockImplementation()
      ) {
        const stream = () => Object.assign(new EventEmitter(), { destroy: () => undefined, resume: () => undefined });
        const child = Object.assign(new EventEmitter(), {
          stdout: stream(),
          stderr: stream(),
          pid: undefined,
          kill: () => true,
        });
        ghAuthTokenMock(args[0], commandArgs, args[2], (error: Error | null, stdout: string, stderr: string) => {
          // After the caller has attached its listeners, as a real child would.
          queueMicrotask(() => {
            if (stdout) child.stdout.emit("data", Buffer.from(stdout, "utf8"));
            if (stderr) child.stderr.emit("data", Buffer.from(stderr, "utf8"));
            const code = error ? 1 : 0;
            child.emit("exit", code);
            child.emit("close", code);
          });
        });
        return child as unknown as ReturnType<typeof actual.spawn>;
      }
      return actual.spawn(...args);
    },
  };
});

const originalDisableGhAuthFallback = process.env.ADE_DISABLE_GH_AUTH_FALLBACK;

afterAll(() => {
  if (originalDisableGhAuthFallback == null) {
    delete process.env.ADE_DISABLE_GH_AUTH_FALLBACK;
  } else {
    process.env.ADE_DISABLE_GH_AUTH_FALLBACK = originalDisableGhAuthFallback;
  }
});

import { GIT_PROJECT_ENV } from "../../desktop/src/main/services/git/gitReadEnv";
import { runClientRequest } from "../../desktop/src/main/services/runtime/callerScope";
import { EncryptedFileCredentialStore } from "./services/credentials/credentialStore";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";
import { createHeadlessGitHubService } from "./headlessLinearServices";
import { createHeadlessLinearServices } from "./headlessProjectServices";
import {
  clearGithubCredentialHealth,
  githubCredentialCooldown,
  recordGithubCredentialFailure,
} from "../../desktop/src/main/services/github/githubCredentialHealth";
import {
  configureGithubRequestAccounting,
  emitGithubRequestUsageSummary,
  resetGithubRequestAccounting,
} from "../../desktop/src/main/services/github/githubRequestAccounting";

const HEADLESS_GITHUB_ENV_KEYS = [
  ...Object.keys(GIT_PROJECT_ENV),
  "ADE_HOME",
  "ADE_GITHUB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GH_CONFIG_DIR",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "ADE_DISABLE_OFF_THREAD_SPAWN",
] as const;

function isolateHeadlessGithubAuth(prefix: string, options: { emptyGhConfig?: boolean } = {}) {
  const previousEnvironment = new Map(
    HEADLESS_GITHUB_ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  for (const key of Object.keys(GIT_PROJECT_ENV)) delete process.env[key];
  const previousFetch = globalThis.fetch;
  const temporaryDirectories = [fs.mkdtempSync(path.join(os.tmpdir(), prefix))];
  process.env.ADE_HOME = temporaryDirectories[0];
  delete process.env.ADE_GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  if (options.emptyGhConfig) {
    const ghConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}gh-`));
    temporaryDirectories.push(ghConfigDir);
    process.env.GH_CONFIG_DIR = ghConfigDir;
  }
  return {
    restore(): void {
      globalThis.fetch = previousFetch;
      for (const [key, value] of previousEnvironment) {
        if (value == null) delete process.env[key];
        else process.env[key] = value;
      }
      for (const temporaryDirectory of temporaryDirectories) {
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
      }
    },
  };
}

function storeHeadlessAppUserToken(token = "ghu_app_user_token"): void {
  new EncryptedFileCredentialStore().setSync("github.appUserToken.v1", JSON.stringify({
    accessToken: token,
    tokenType: "bearer",
    scope: null,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    refreshToken: null,
    refreshTokenExpiresAt: null,
    userLogin: "octocat",
    updatedAt: new Date().toISOString(),
  }));
}

function createDeps(overrides: Record<string, any> = {}) {
  const projectRoot = overrides.projectRoot ?? "/tmp/ade-project";
  const adeDir = overrides.adeDir ?? path.join(projectRoot, ".ade");
  return {
    projectRoot,
    adeDir,
    settingsDir: adeDir,
    paths: {
      adeDir,
      logsDir: path.join(adeDir, "logs"),
      testLogsDir: path.join(adeDir, "logs", "tests"),
      transcriptsDir: path.join(adeDir, "transcripts"),
      worktreesDir: path.join(adeDir, "worktrees"),
      packsDir: path.join(adeDir, "packs"),
      dbPath: path.join(adeDir, "ade.db"),
      socketPath: path.join(adeDir, "ade.sock"),
      cacheDir: path.join(adeDir, "cache"),
      artifactsDir: path.join(adeDir, "artifacts"),
      chatSessionsDir: path.join(adeDir, "chats", "sessions"),
      chatTranscriptsDir: path.join(adeDir, "chats", "transcripts"),
      orchestratorCacheDir: path.join(adeDir, "cache", "orchestrator"),
    },
    projectId: "project-1",
    db: {} as any,
    logger: { debug() {}, info() {}, warn() {}, error() {} } as any,
    projectConfigService: {} as any,
    laneService: {} as any,
    operationService: {} as any,
    conflictService: {} as any,
    openExternal: async () => {},
    ...overrides,
  };
}

describe("headlessLinearServices", () => {
  beforeEach(() => {
    clearGithubCredentialHealth();
    process.env.ADE_DISABLE_GH_AUTH_FALLBACK = "1";
    vi.clearAllMocks();
  });

  // Same two-owner parity requirement as the outage corroboration below: a
  // packaged, runtime-bound install spends its GitHub quota through THIS owner,
  // so accounting wired only into the desktop service would report nothing for
  // the topology the incident actually happened in.
  it("counts GitHub requests spent through the headless owner", async () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousFetch = globalThis.fetch;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-github-usage-"));
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ login: "arul28" }), {
      status: 200,
      headers: { "content-type": "application/json", "x-oauth-scopes": "repo" },
    })) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;
    const summaryLogger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      { fetchImpl },
    );
    try {
      // Constructed first so the service's own brain-sink resolver is replaced
      // rather than raced: no test may open the real ~/.ade/runtime log.
      resetGithubRequestAccounting();
      configureGithubRequestAccounting(() => summaryLogger as never);

      githubService.setToken("ghp_usage_token");
      const status = await githubService.getStatus({ forceRefresh: true });
      emitGithubRequestUsageSummary("manual");

      const call = summaryLogger.info.mock.calls.at(-1);
      expect(call?.[0]).toBe("github.request_usage_summary");
      const meta = call?.[1] as { windowTotal: number; buckets: Array<Record<string, unknown>> };
      expect(meta.windowTotal).toBeGreaterThan(0);
      // The status probe's `/user` call must land under the credential it used,
      // not under `unknown` — the summary exists to attribute spend to a token.
      expect(status.authSource).toBe("pat");
      expect(meta.buckets).toContainEqual(expect.objectContaining({
        component: "user",
        tokenSource: "pat",
        outcome: "2xx",
      }));
      expect(meta.buckets).not.toContainEqual(expect.objectContaining({
        tokenSource: "unknown",
      }));
    } finally {
      resetGithubRequestAccounting();
      globalThis.fetch = previousFetch;
      if (previousAdeHome == null) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
    }
  });

  it("clears only changed PAT health when headless credentials change", () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-pat-health-", {
      emptyGhConfig: true,
    });
    const credentialStore = new EncryptedFileCredentialStore();
    credentialStore.setSync("github.token.v1", "ghp_old_token");
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
    );
    const environmentCandidate = {
      source: "environment" as const,
      token: "ghp_environment_token",
      capabilities: ["read", "write"] as const,
    };
    const oldPatCandidate = {
      source: "pat" as const,
      token: "ghp_old_token",
      capabilities: ["read", "write"] as const,
    };
    const newPatCandidate = {
      source: "pat" as const,
      token: "ghp_new_token",
      capabilities: ["read", "write"] as const,
    };
    const invalid = { kind: "invalid_token" as const, message: "Bad credentials", retryAt: null };

    try {
      recordGithubCredentialFailure(environmentCandidate, invalid, null);
      recordGithubCredentialFailure(oldPatCandidate, invalid, null);
      recordGithubCredentialFailure(newPatCandidate, invalid, null);

      githubService.setToken("ghp_new_token");
      expect(githubCredentialCooldown(oldPatCandidate)).toBeNull();
      expect(githubCredentialCooldown(newPatCandidate)).toBeNull();
      expect(githubCredentialCooldown(environmentCandidate)).not.toBeNull();

      recordGithubCredentialFailure(newPatCandidate, invalid, null);
      githubService.clearToken();
      expect(githubCredentialCooldown(newPatCandidate)).toBeNull();
      expect(githubCredentialCooldown(environmentCandidate)).not.toBeNull();
    } finally {
      environment.restore();
    }
  });

  // A PAT saved over an unreadable store re-seals it with a key this process
  // holds, so the "ADE can't read your saved sign-in" verdict is stale the
  // moment the write lands. Without clearing it there, every later read
  // short-circuits on the in-memory override and never re-reads the store, so
  // the status kept reporting a broken store forever after the user fixed it.
  it("stops reporting an unreadable credential store after a replacement PAT is saved", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-store-recovery-", {
      emptyGhConfig: true,
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ login: "octocat" }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-oauth-scopes": "repo, workflow",
      },
    })) as unknown as typeof fetch;
    try {
      const { secretsDir } = resolveMachineAdeLayout();
      fs.mkdirSync(secretsDir, { recursive: true });
      // An undecryptable store returns an EMPTY view instead of throwing, which
      // is exactly why the read state has to be tracked separately.
      fs.writeFileSync(path.join(secretsDir, "credentials.json.enc"), "not-json", "utf8");
      const githubService = createHeadlessGitHubService(
        "/tmp/ade-project",
        { debug() {}, info() {}, warn() {}, error() {} } as any,
      );

      await expect(githubService.getStatus({ forceRefresh: true })).resolves.toMatchObject({
        credentialStoreUnreadable: true,
      });

      githubService.setToken("ghp_replacement_token");
      await expect(githubService.getStatus({ forceRefresh: true })).resolves.toMatchObject({
        credentialStoreUnreadable: false,
      });
    } finally {
      globalThis.fetch = previousFetch;
      environment.restore();
    }
  });

  it("clears only App health when headless App authorization is removed", () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-app-health-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
    );
    const appCandidate = {
      source: "app" as const,
      token: "ghu_app_user_token",
      capabilities: ["read"] as const,
    };
    const environmentCandidate = {
      source: "environment" as const,
      token: "ghp_environment_token",
      capabilities: ["read", "write"] as const,
    };
    const invalid = { kind: "invalid_token" as const, message: "Bad credentials", retryAt: null };

    try {
      recordGithubCredentialFailure(appCandidate, invalid, null);
      recordGithubCredentialFailure(environmentCandidate, invalid, null);

      githubService.clearAppUserAuth();
      expect(githubCredentialCooldown(appCandidate)).toBeNull();
      expect(githubCredentialCooldown(environmentCandidate)).not.toBeNull();
    } finally {
      environment.restore();
    }
  });

  it("creates secret gists through the headless GitHub service", async () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousFetch = globalThis.fetch;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-github-gist-"));
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 201,
      headers: new Headers(),
      text: async () => JSON.stringify({
        id: "gist-1",
        html_url: "https://gist.github.com/octocat/gist-1",
      }),
    })) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
    );
    try {
      githubService.setToken("ghp_test_token");
      const result = await githubService.createSecretGist({
        description: "ADE transcript",
        files: {
          "README.md": { content: "# Transcript\n" },
        },
      });

      expect(result).toEqual({
        id: "gist-1",
        htmlUrl: "https://gist.github.com/octocat/gist-1",
      });
      expect(fetchImpl).toHaveBeenCalledWith(
        expect.objectContaining({ pathname: "/gists" }),
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            description: "ADE transcript",
            public: false,
            files: {
              "README.md": { content: "# Transcript\n" },
            },
          }),
        }),
      );
    } finally {
      globalThis.fetch = previousFetch;
      if (previousAdeHome == null) {
        delete process.env.ADE_HOME;
      } else {
        process.env.ADE_HOME = previousAdeHome;
      }
    }
  });

  it("rechecks an included Git rewrite before a write and refuses an unreadable target", async () => {
    const environment = isolateHeadlessGithubAuth("ade-github-origin-", { emptyGhConfig: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-origin-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      const rules = path.join(root, ".git", "rules");
      fs.appendFileSync(path.join(root, ".git", "config"), `
[remote "origin"]
  url = https://github.com/original/shop.git
[include]
  path = rules
`);
      process.env.GIT_DIR = path.join(root, "unrelated.git");
      const service = createHeadlessGitHubService(root, createDeps().logger);
      expect((await service.getRemoteStatus()).repo?.owner).toBe("original");
      fs.writeFileSync(rules, '[url "https://github.com/fork/"]\n  insteadOf = https://github.com/original/\n');
      expect(await service.getRepoOrThrow()).toEqual({ owner: "fork", name: "shop" });
      fs.writeFileSync(rules, "[invalid");
      await expect(service.getRepoOrThrow()).rejects.toThrow();
      expect(await service.getRemoteStatus()).toMatchObject({ repo: null, originUnknown: true });
      fs.writeFileSync(rules, "");
      expect((await service.getRepoOrThrow()).owner).toBe("original");
    } finally {
      environment.restore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not block a saved token when the client leaves during its repository check", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-left-", { emptyGhConfig: true });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-left-project-"));
    const client = new AbortController();
    let repositoryChecks = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/repos/acme/shop") {
        repositoryChecks += 1;
        client.abort(new Error("The connection that sent this request closed."));
        throw client.signal.reason;
      }
      return new Response(JSON.stringify(pathname === "/user" ? { login: "octocat" } : { number: 7 }));
    }) as typeof fetch;
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/shop.git"], { cwd: root });
      new EncryptedFileCredentialStore().setSync("github.token.v1", "github_pat_saved");
      const service = createHeadlessGitHubService(root, createDeps().logger, {
        ghAuthTokenProvider: () => ({ token: null, ghCliPath: null, ghAuthError: null }),
      });

      const verified = await runClientRequest(client.signal, () => service.verifyStoredPat());
      expect(verified.failure?.kind).toBe("unknown");
      expect(repositoryChecks).toBe(1);

      const issue = await service.apiRequest<{ number: number }>({
        method: "POST",
        path: "/repos/acme/shop/issues",
        body: { title: "Bug" },
      });
      expect(issue.data.number).toBe(7);
    } finally {
      environment.restore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // The background service runs publish. `/orgs/{login}/repos` 404s for a
  // personal login, and a leftover empty repo of the same name must not take
  // a private project if it is public.
  it("publishes a personal project through /user/repos and never into a public leftover", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-publish-", { emptyGhConfig: true });
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-publish-project-"));
    execFileSync("git", ["init", "-q"], { cwd: projectRoot });
    const requests: string[] = [];
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "x-oauth-scopes": "repo, workflow" },
    });
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url.pathname}`);
      if (url.pathname === "/user") return json(200, { login: "octocat" });
      if (method === "POST" && url.pathname === "/user/repos") {
        return json(422, {
          message: "Repository creation failed.",
          errors: [{ message: "name already exists on this account" }],
        });
      }
      if (method === "GET" && url.pathname === "/repos/octocat/proj") {
        return json(200, {
          owner: { login: "octocat" },
          name: "proj",
          full_name: "octocat/proj",
          clone_url: "https://github.com/octocat/proj.git",
          html_url: "https://github.com/octocat/proj",
          size: 0,
          private: false,
        });
      }
      return json(404, { message: "Not Found" });
    }) as unknown as typeof fetch;
    try {
      const githubService = createHeadlessGitHubService(
        projectRoot,
        { debug() {}, info() {}, warn() {}, error() {} } as any,
      );
      githubService.setToken("ghp_test_token");

      const failure = await githubService
        .publishCurrentProject({ owner: "octocat", name: "proj", isPrivate: true })
        .then(() => null, (error: unknown) => error as Error & { code?: string });

      expect(failure?.code).toBe("repo_name_taken");
      expect(requests.filter((request) => request.startsWith("POST "))).toEqual(["POST /user/repos"]);
      expect(execFileSync("git", ["remote"], { cwd: projectRoot, encoding: "utf8" }).trim()).toBe("");
    } finally {
      environment.restore();
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("reads Linear credentials from the project store and GitHub credentials from the shared machine store", () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousAdeLinearApi = process.env.ADE_LINEAR_API;
    const previousLinearApiKey = process.env.LINEAR_API_KEY;
    const previousAdeLinearToken = process.env.ADE_LINEAR_TOKEN;
    const previousLinearToken = process.env.LINEAR_TOKEN;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-shared-credentials-"));
    delete process.env.ADE_LINEAR_API;
    delete process.env.LINEAR_API_KEY;
    delete process.env.ADE_LINEAR_TOKEN;
    delete process.env.LINEAR_TOKEN;
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-project-"));
    const adeDir = path.join(projectRoot, ".ade");
    const projectCredentialStore = new EncryptedFileCredentialStore({
      secretsDir: path.join(adeDir, "secrets"),
    });
    projectCredentialStore.setSync("linear.token.v1", "lin_project_token");
    const machineCredentialStore = new EncryptedFileCredentialStore();
    machineCredentialStore.setSync("github.token.v1", "ghp_shared_token");

    const services = createHeadlessLinearServices(createDeps({ projectRoot, adeDir }));
    try {
      expect(services.linearCredentialService.getTokenOrThrow()).toBe("lin_project_token");
      const githubService = createHeadlessGitHubService(
        projectRoot,
        { debug() {}, info() {}, warn() {}, error() {} } as any,
      );
      expect(githubService.getTokenOrThrow()).toBe("ghp_shared_token");
    } finally {
      services.dispose();
      if (previousAdeHome == null) {
        delete process.env.ADE_HOME;
      } else {
        process.env.ADE_HOME = previousAdeHome;
      }
      if (previousAdeLinearApi == null) delete process.env.ADE_LINEAR_API;
      else process.env.ADE_LINEAR_API = previousAdeLinearApi;
      if (previousLinearApiKey == null) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = previousLinearApiKey;
      if (previousAdeLinearToken == null) delete process.env.ADE_LINEAR_TOKEN;
      else process.env.ADE_LINEAR_TOKEN = previousAdeLinearToken;
      if (previousLinearToken == null) delete process.env.LINEAR_TOKEN;
      else process.env.LINEAR_TOKEN = previousLinearToken;
    }
  });

  it("falls back from a rejected GitHub App token to a stored PAT", async () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousAdeGitHubToken = process.env.ADE_GITHUB_TOKEN;
    const previousGitHubToken = process.env.GITHUB_TOKEN;
    const previousGhToken = process.env.GH_TOKEN;
    const previousGhConfigDir = process.env.GH_CONFIG_DIR;
    const previousFetch = globalThis.fetch;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-github-app-"));
    process.env.GH_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-gh-config-"));
    delete process.env.ADE_GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    const machineCredentialStore = new EncryptedFileCredentialStore();
    machineCredentialStore.setSync("github.token.v1", "ghp_stored_token");
    machineCredentialStore.setSync("github.appUserToken.v1", JSON.stringify({
      accessToken: "ghu_app_user_token",
      tokenType: "bearer",
      scope: null,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      refreshToken: null,
      refreshTokenExpiresAt: null,
      userLogin: "octocat",
      updatedAt: new Date().toISOString(),
    }));
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization !== "Bearer ghp_stored_token") {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      return new Response(JSON.stringify({ login: "octocat" }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-oauth-scopes": "repo, workflow",
        },
      });
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;

    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
    );
    try {
      await expect(githubService.getStatus({ forceRefresh: true })).resolves.toMatchObject({
        authSource: "pat",
        writeAuthSource: "pat",
        connected: true,
        patTokenStored: true,
        userLogin: "octocat",
      });
      expect(fetchImpl).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          headers: expect.objectContaining({
            authorization: "Bearer ghp_stored_token",
          }),
        }),
      );
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: "Bearer ghu_app_user_token" }),
        }),
      );
    } finally {
      globalThis.fetch = previousFetch;
      if (previousAdeHome == null) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
      if (previousAdeGitHubToken == null) delete process.env.ADE_GITHUB_TOKEN;
      else process.env.ADE_GITHUB_TOKEN = previousAdeGitHubToken;
      if (previousGitHubToken == null) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousGitHubToken;
      if (previousGhToken == null) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousGhToken;
      if (previousGhConfigDir == null) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = previousGhConfigDir;
    }
  });

  it("falls back when headless GraphQL returns rate-limit errors with HTTP 200", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-graphql-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    const authorizations: string[] = [];
    const resetAt = Math.floor(Date.now() / 1_000) + 3600;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      authorizations.push(authorization);
      if (authorization === "Bearer ghu_app_user_token") {
        return new Response(JSON.stringify({
          data: null,
          errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
        }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetAt),
            "x-ratelimit-resource": "graphql",
          },
        });
      }
      return new Response(JSON.stringify({ data: { viewer: { login: "octocat" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: "gho_cli_token",
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );
    try {
      await expect(githubService.apiRequest({
        method: "POST",
        path: "/graphql",
        capability: "read",
        body: { query: "query { viewer { login } }" },
      })).resolves.toMatchObject({ data: { data: { viewer: { login: "octocat" } } } });
      expect(authorizations).toEqual([
        "Bearer ghu_app_user_token",
        "Bearer gho_cli_token",
      ]);
    } finally {
      environment.restore();
    }
  });

  it("preserves an earlier headless REST rate limit after fallback permission failure", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-rest-rate-precedence-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    const resetAt = Math.floor(Date.now() / 1_000) + 3_600;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => (
      new Headers(init?.headers).get("authorization") === "Bearer ghu_app_user_token"
        ? new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
            status: 403,
            headers: {
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(resetAt),
              "x-ratelimit-resource": "core",
            },
          })
        : new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 })
    )) as unknown as typeof fetch;
    const service = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: "gho_cli_token",
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );

    try {
      await expect(service.apiRequest({ method: "GET", path: "/repos/acme/ade" }))
        .rejects.toMatchObject({
          name: "GitHubRateLimitError",
          rateLimitResetAtMs: resetAt * 1_000,
        });
    } finally {
      environment.restore();
    }
  });

  it("preserves an earlier headless GraphQL rate limit after fallback permission failure", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-graphql-rate-precedence-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    const resetAt = Math.floor(Date.now() / 1_000) + 3_600;
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => (
      new Headers(init?.headers).get("authorization") === "Bearer ghu_app_user_token"
        ? new Response(JSON.stringify({
            data: null,
            errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
          }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(resetAt),
              "x-ratelimit-resource": "graphql",
            },
          })
        : new Response(JSON.stringify({
            data: null,
            errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }],
          }), { status: 200, headers: { "content-type": "application/json" } })
    )) as unknown as typeof fetch;
    const service = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: "gho_cli_token",
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );

    try {
      await expect(service.apiRequest({
        method: "POST",
        path: "/graphql",
        capability: "read",
        body: { query: "query { viewer { login } }" },
      })).rejects.toMatchObject({
        name: "GitHubRateLimitError",
        rateLimitResetAtMs: resetAt * 1_000,
      });
    } finally {
      environment.restore();
    }
  });

  it("limits headless 404 fallback to repository-scoped requests", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-404-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    const authorizations: string[] = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
      if (authorizations.length === 2) {
        return new Response(JSON.stringify([{ id: 1 }]), { status: 200 });
      }
      if (authorizations.length === 3) {
        return new Response(JSON.stringify([{ number: 2 }]), { status: 200 });
      }
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }) as unknown as typeof fetch;
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: "gho_cli_token",
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );
    try {
      await expect(githubService.apiRequest({ method: "GET", path: "/repos/acme/ade/issues" }))
        .resolves.toMatchObject({ data: [{ id: 1 }] });
      await expect(githubService.apiRequest({ method: "GET", path: "/repos/acme/ade/pulls" }))
        .resolves.toMatchObject({ data: [{ number: 2 }] });
      await expect(githubService.apiRequest({ method: "GET", path: "/user/emails" }))
        .rejects.toThrow("Not Found");
      expect(authorizations).toEqual([
        "Bearer ghu_app_user_token",
        "Bearer gho_cli_token",
        "Bearer ghu_app_user_token",
        "Bearer ghu_app_user_token",
      ]);
    } finally {
      environment.restore();
    }
  });

  it("keeps App reads connected without advertising an invalid GitHub CLI writer", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-app-only-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    const authorizations: string[] = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      authorizations.push(authorization);
      return authorization === "Bearer ghu_app_user_token"
        ? new Response(JSON.stringify({ login: "octocat" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        : new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
    }) as unknown as typeof fetch;
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: "gho_invalid_cli_token",
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );

    try {
      await expect(githubService.getStatus({ forceRefresh: true })).resolves.toMatchObject({
        authSource: "app",
        writeAuthSource: "none",
        connected: true,
        userLogin: "octocat",
      });
      expect(authorizations).toEqual([
        "Bearer ghu_app_user_token",
        "Bearer gho_invalid_cli_token",
      ]);
      await expect(githubService.getTokenOrThrowAsync()).rejects.toThrow("GitHub write access is unavailable");
      await expect(githubService.getReadTokenOrThrowAsync()).resolves.toBe("ghu_app_user_token");
      await expect(githubService.getGitTransportTokenOrThrowAsync()).rejects.toThrow("GitHub auth missing");
    } finally {
      environment.restore();
    }
  });

  it("uses a stored PAT instead of the App token for headless Git transport", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-transport-", {
      emptyGhConfig: true,
    });
    storeHeadlessAppUserToken();
    new EncryptedFileCredentialStore().setSync("github.token.v1", "github_pat_read_only_contents");
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: null,
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );

    try {
      await expect(githubService.getReadTokenOrThrowAsync()).resolves.toBe("ghu_app_user_token");
      await expect(githubService.getGitTransportTokenOrThrowAsync())
        .resolves.toBe("github_pat_read_only_contents");
    } finally {
      environment.restore();
    }
  });

  it("drops a cached headless writer when that credential disappears", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-github-cache-");
    const machineCredentialStore = new EncryptedFileCredentialStore();
    machineCredentialStore.setSync("github.appUserToken.v1", JSON.stringify({
      accessToken: "ghu_app_user_token",
      tokenType: "bearer",
      scope: null,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      refreshToken: null,
      refreshTokenExpiresAt: null,
      userLogin: "octocat",
      updatedAt: new Date().toISOString(),
    }));
    let ghToken: string | null = "gho_cli_token";
    const authorizations: string[] = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(JSON.stringify({ login: "octocat" }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-oauth-scopes": authorizations.at(-1) === "Bearer gho_cli_token"
            ? "repo, workflow"
            : "",
        },
      });
    }) as unknown as typeof fetch;
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      {
        ghAuthTokenProvider: () => ({
          token: ghToken,
          ghCliPath: "/opt/homebrew/bin/gh",
          ghAuthError: null,
        }),
      },
    );

    try {
      await expect(githubService.getStatus()).resolves.toMatchObject({
        authSource: "app",
        writeAuthSource: "gh",
        connected: true,
      });
      ghToken = null;
      await expect(githubService.getStatus()).resolves.toMatchObject({
        authSource: "app",
        writeAuthSource: "none",
        connected: true,
      });
      expect(authorizations).toEqual([
        "Bearer ghu_app_user_token",
        "Bearer gho_cli_token",
        "Bearer ghu_app_user_token",
      ]);
    } finally {
      environment.restore();
    }
  });

  it("reads the github.com token even when GH_HOST names another host", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-gh-token-host-", {
      emptyGhConfig: true,
    });
    process.env.ADE_DISABLE_OFF_THREAD_SPAWN = "1";
    process.env.GH_HOST = "ghe.corp.example";
    process.env.GH_ENTERPRISE_TOKEN = "gho_enterprise";
    process.env.GITHUB_ENTERPRISE_TOKEN = "gho_enterprise";
    delete process.env.ADE_DISABLE_GH_AUTH_FALLBACK;
    // gh answers for GH_HOST unless --hostname names a host, so an unscoped
    // lookup would hand ADE the enterprise token and send it to github.com.
    ghAuthTokenMock.mockImplementation((_file, args, _options, callback) => {
      const askedForGithub =
        Array.isArray(args)
        && args.includes("--hostname")
        && args[args.indexOf("--hostname") + 1] === "github.com";
      (callback as (error: null, stdout: string, stderr: string) => void)(
        null,
        `${askedForGithub ? "gho_github_com" : "gho_enterprise"}\n`,
        "",
      );
      return undefined;
    });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ login: "octocat" }), {
      status: 200,
      headers: { "content-type": "application/json", "x-oauth-scopes": "repo, workflow" },
    })) as unknown as typeof fetch;
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      { fetchImpl },
    );

    try {
      await expect(githubService.getReadTokenOrThrowAsync()).resolves.toBe("gho_github_com");
      expect(ghAuthTokenMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining(["auth", "token", "--hostname", "github.com"]),
        expect.anything(),
        expect.anything(),
      );
    } finally {
      ghAuthTokenMock.mockReset();
      environment.restore();
    }
  });

  it("does not let a cleared in-flight gh lookup replace the newer credential", async () => {
    const environment = isolateHeadlessGithubAuth("ade-headless-gh-token-cache-race-", {
      emptyGhConfig: true,
    });
    process.env.ADE_DISABLE_OFF_THREAD_SPAWN = "1";
    delete process.env.ADE_DISABLE_GH_AUTH_FALLBACK;
    const hostsFile = path.join(process.env.GH_CONFIG_DIR!, "hosts.yml");
    fs.writeFileSync(hostsFile, "github.com:\n  user: race\n");
    const callbacks: Array<(error: null, stdout: string, stderr: string) => void> = [];
    ghAuthTokenMock.mockImplementation((_file, _args, _options, callback) => {
      callbacks.push(callback as (error: null, stdout: string, stderr: string) => void);
      return undefined;
    });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ login: "octocat" }), {
      status: 200,
      headers: { "content-type": "application/json", "x-oauth-scopes": "repo, workflow" },
    })) as unknown as typeof fetch;
    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
      { fetchImpl },
    );

    try {
      const oldLookup = githubService.getReadTokenOrThrowAsync();
      await vi.waitFor(() => expect(callbacks).toHaveLength(1));

      const forcedRefresh = githubService.getStatus({ forceRefresh: true });
      await vi.waitFor(() => expect(callbacks).toHaveLength(2));
      callbacks[1](null, "gho_new\n", "");
      await forcedRefresh;
      callbacks[0](null, "gho_old\n", "");

      await expect(oldLookup).resolves.toBe("gho_old");
      await expect(githubService.getReadTokenOrThrowAsync()).resolves.toBe("gho_new");
      expect(callbacks).toHaveLength(2);
      expect(fetchImpl).toHaveBeenCalled();
    } finally {
      ghAuthTokenMock.mockReset();
      environment.restore();
    }
  });

  it("falls back from a rejected GitHub App token to GitHub CLI", async () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousAdeGitHubToken = process.env.ADE_GITHUB_TOKEN;
    const previousGitHubToken = process.env.GITHUB_TOKEN;
    const previousGhToken = process.env.GH_TOKEN;
    const previousGhConfigDir = process.env.GH_CONFIG_DIR;
    const previousDisableGhAuthFallback = process.env.ADE_DISABLE_GH_AUTH_FALLBACK;
    const previousFetch = globalThis.fetch;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-github-app-"));
    process.env.GH_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-gh-config-"));
    delete process.env.ADE_GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.ADE_DISABLE_GH_AUTH_FALLBACK;
    fs.writeFileSync(
      path.join(process.env.GH_CONFIG_DIR, "hosts.yml"),
      "github.com:\n  oauth_token: gho_cli_token\n",
    );
    const machineCredentialStore = new EncryptedFileCredentialStore();
    machineCredentialStore.setSync("github.token.v1", "ghp_stored_token");
    machineCredentialStore.setSync("github.appUserToken.v1", JSON.stringify({
      accessToken: "ghu_app_user_token",
      tokenType: "bearer",
      scope: null,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
      refreshToken: null,
      refreshTokenExpiresAt: null,
      userLogin: "octocat",
      updatedAt: new Date().toISOString(),
    }));
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization !== "Bearer gho_cli_token") {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      return new Response(JSON.stringify({ login: "octocat" }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-oauth-scopes": "repo, workflow",
        },
      });
    }) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;

    const githubService = createHeadlessGitHubService(
      "/tmp/ade-project",
      { debug() {}, info() {}, warn() {}, error() {} } as any,
    );
    try {
      await expect(githubService.getStatus({ forceRefresh: true })).resolves.toMatchObject({
        authSource: "gh",
        writeAuthSource: "gh",
        connected: true,
        patTokenStored: true,
        userLogin: "octocat",
      });
      expect(fetchImpl).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          headers: expect.objectContaining({
            authorization: "Bearer gho_cli_token",
          }),
        }),
      );
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: "Bearer ghu_app_user_token" }),
        }),
      );
    } finally {
      globalThis.fetch = previousFetch;
      if (previousAdeHome == null) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
      if (previousAdeGitHubToken == null) delete process.env.ADE_GITHUB_TOKEN;
      else process.env.ADE_GITHUB_TOKEN = previousAdeGitHubToken;
      if (previousGitHubToken == null) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = previousGitHubToken;
      if (previousGhToken == null) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previousGhToken;
      if (previousGhConfigDir == null) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = previousGhConfigDir;
      if (previousDisableGhAuthFallback == null) delete process.env.ADE_DISABLE_GH_AUTH_FALLBACK;
      else process.env.ADE_DISABLE_GH_AUTH_FALLBACK = previousDisableGhAuthFallback;
    }
  });

  it("does not share Linear credentials between headless projects", () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousAdeLinearApi = process.env.ADE_LINEAR_API;
    const previousLinearApiKey = process.env.LINEAR_API_KEY;
    const previousAdeLinearToken = process.env.ADE_LINEAR_TOKEN;
    const previousLinearToken = process.env.LINEAR_TOKEN;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-isolation-"));
    delete process.env.ADE_LINEAR_API;
    delete process.env.LINEAR_API_KEY;
    delete process.env.ADE_LINEAR_TOKEN;
    delete process.env.LINEAR_TOKEN;
    const projectOneRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-project-one-"));
    const projectTwoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-project-two-"));
    const projectOneAdeDir = path.join(projectOneRoot, ".ade");
    const projectTwoAdeDir = path.join(projectTwoRoot, ".ade");

    const projectOneCredentials = new EncryptedFileCredentialStore({
      secretsDir: path.join(projectOneAdeDir, "secrets"),
    });
    projectOneCredentials.setSync("linear.token.v1", "lin_project_one");
    const machineCredentials = new EncryptedFileCredentialStore();
    machineCredentials.setSync("linear.token.v1", "lin_machine_should_not_bleed");

    const projectOne = createHeadlessLinearServices(createDeps({
      projectRoot: projectOneRoot,
      adeDir: projectOneAdeDir,
    }));
    const projectTwo = createHeadlessLinearServices(createDeps({
      projectRoot: projectTwoRoot,
      adeDir: projectTwoAdeDir,
    }));
    try {
      expect(projectOne.linearCredentialService.getTokenOrThrow()).toBe("lin_project_one");
      expect(projectTwo.linearCredentialService.getStatus().tokenStored).toBe(false);
      expect(() => projectTwo.linearCredentialService.getTokenOrThrow()).toThrow("Linear token missing");
    } finally {
      projectOne.dispose();
      projectTwo.dispose();
      if (previousAdeHome == null) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
      if (previousAdeLinearApi == null) delete process.env.ADE_LINEAR_API;
      else process.env.ADE_LINEAR_API = previousAdeLinearApi;
      if (previousLinearApiKey == null) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = previousLinearApiKey;
      if (previousAdeLinearToken == null) delete process.env.ADE_LINEAR_TOKEN;
      else process.env.ADE_LINEAR_TOKEN = previousAdeLinearToken;
      if (previousLinearToken == null) delete process.env.LINEAR_TOKEN;
      else process.env.LINEAR_TOKEN = previousLinearToken;
    }
  });

  it("clears headless OAuth credentials when forced refresh gets invalid_grant without rotation", async () => {
    const previousAdeHome = process.env.ADE_HOME;
    const previousFetch = globalThis.fetch;
    process.env.ADE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-forced-refresh-"));
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid_grant" }),
    })) as unknown as typeof fetch;
    globalThis.fetch = fetchImpl;
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headless-linear-forced-project-"));
    const adeDir = path.join(projectRoot, ".ade");
    const services = createHeadlessLinearServices(createDeps({ projectRoot, adeDir }));
    try {
      services.linearCredentialService.setOAuthToken({
        accessToken: "at_rejected",
        refreshToken: "rt_dead",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

      await services.linearCredentialService.ensureFreshToken({ force: true });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(services.linearCredentialService.getStatus().tokenStored).toBe(false);
    } finally {
      services.dispose();
      globalThis.fetch = previousFetch;
      if (previousAdeHome == null) delete process.env.ADE_HOME;
      else process.env.ADE_HOME = previousAdeHome;
    }
  });

});
