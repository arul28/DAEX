import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { borrowedLoginFileName, syncBorrowedLogins } from "./borrowedLogins";

import type { CliProxyApiAuthFile } from "./cliProxyApiManagement";
import { createProxyActionDomainService, createProxyService } from "./proxyService";
import type { CliProxyApiSupervisorStatus } from "./cliProxyApiSupervisor";
import {
  CLI_PROXY_API_RELEASE,
  assets,
  resolvePlatformKey,
  version,
} from "./cliProxyApiRelease";
import { proxyEnvForSubscription, type ProxySubscriptionProviderConnection } from "./proxyEnv";

function makeStatus(): CliProxyApiSupervisorStatus {
  return {
    installed: true,
    running: true,
    pid: 1234,
    port: 43123,
    apiKey: "api-key",
    managementKey: "management-key",
    version: "7.3.7",
    platformKey: "linux-amd64",
    binaryPath: "/tmp/proxy/cli-proxy-api",
    configPath: "/tmp/proxy/config.yaml",
    statePath: "/tmp/proxy/state.json",
  };
}

function makeFile(overrides: Partial<CliProxyApiAuthFile> = {}): CliProxyApiAuthFile {
  return {
    id: "codex-login",
    auth_index: "auth-1",
    provider: "codex",
    email: "user@example.test",
    disabled: false,
    ...overrides,
  };
}

const connection: ProxySubscriptionProviderConnection = {
  provider: "grok",
  port: 43123,
  apiKey: "proxy-api-key",
  prefix: "sub-ab12cd34",
  model: "grok-4.6",
};

/**
 * The proxy feature suite: the release pin the installer trusts, the env each
 * harness receives from a subscription login, and the action handlers over a
 * mocked supervisor and management client. One file per the folder budget; the
 * HTTP-fixture management-client test and the supervisor keep their own files.
 */
describe("proxy action handlers", () => {
  it("reads its analytics sink at capture time, not at wiring time", async () => {
    // The brain builds the proxy lazily, before its analytics service exists.
    // A sink captured when the service was wired would be null forever.
    const captured: Array<Record<string, unknown>> = [];
    let analytics: { captureInternal: (input: unknown) => void } | null = null;
    let running = false;
    const service = createProxyService({
      supervisor: {
        getStatus: () => ({ ...makeStatus(), running }),
        ensureRunning: async () => { running = true; return { ...makeStatus(), running: true }; },
        stop: async () => undefined,
      },
      managementClientFactory: () => ({ listAuthFiles: async () => [] } as never),
      getAnalytics: () => analytics,
    });
    analytics = { captureInternal: (input) => { captured.push(input as Record<string, unknown>); } };
    await service.ensureRunning();
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      surface: "api",
      properties: { feature: "proxy", action: "start", outcome: "completed" },
    });
  });

  it("disables legacy Claude/Codex logins on start, refuses proxy sign-in/re-enable, and keeps logout", async () => {
    const files: CliProxyApiAuthFile[] = [
      makeFile({ id: "codex-old", provider: "codex", disabled: false }),
      makeFile({ id: "claude-old", provider: "claude", disabled: false }),
    ];
    const status = makeStatus();
    const supervisor = {
      getStatus: vi.fn(() => status),
      ensureRunning: vi.fn(async () => status),
      stop: vi.fn(async () => undefined),
    };
    const management = {
      listAuthFiles: vi.fn(async () => files),
      getAuthUrl: vi.fn(async () => ({ status: "error", error: "retired" })),
      getAuthStatus: vi.fn(async () => ({ status: "ok" })),
      deleteAuthFile: vi.fn(async () => ({ status: "ok" })),
      patchAuthFileFields: vi.fn(async () => ({ status: "ok" })),
      setAuthFileStatus: vi.fn(async ({ name, disabled }: { name: string; disabled: boolean }) => {
        const hit = files.find((f) => f.id === name);
        if (hit) hit.disabled = disabled;
        return { status: "ok" };
      }),
    };
    const service = createProxyService({
      supervisor,
      managementClientFactory: () => management,
    });
    const actions = createProxyActionDomainService(service);

    expect(await actions.ensureRunning()).toMatchObject({
      installed: true,
      running: true,
      port: 43123,
      version: "7.3.7",
    });
    expect(management.setAuthFileStatus).toHaveBeenCalledWith({ name: "codex-old", disabled: true });
    expect(management.setAuthFileStatus).toHaveBeenCalledWith({ name: "claude-old", disabled: true });

    expect(() => actions.signIn({ provider: "claude" } as never)).toThrow(/retired/i);
    expect(() => actions.signIn({ provider: "codex" } as never)).toThrow(/retired/i);
    await expect(actions.setDisabled({ loginId: "codex-old", disabled: false })).rejects.toThrow(/Sign in to Codex/i);
    await expect(actions.setDisabled({ loginId: "claude-old", disabled: false })).rejects.toThrow(/Sign in to Claude Code/i);

    await expect(actions.signOut({ loginId: "codex-old" })).resolves.toEqual({ ok: true });
    expect(management.deleteAuthFile).toHaveBeenCalledWith("codex-old");
    expect(supervisor.ensureRunning).toHaveBeenCalled();

    await expect(actions.stop()).resolves.toEqual({ ok: true });
    expect(supervisor.stop).toHaveBeenCalled();
  });
});

describe("CLIProxyAPI release pin", () => {
  it("pins a checksum and a download of the pinned version for every platform", () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(CLI_PROXY_API_RELEASE.version).toBe(version);
    expect(Object.keys(assets)).toEqual([
      "darwin-arm64",
      "darwin-amd64",
      "linux-amd64",
      "linux-arm64",
      "windows-amd64",
      "windows-arm64",
    ]);
    for (const asset of Object.values(assets)) {
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(asset.url).toContain(`/releases/download/v${version}/`);
      expect(asset.binaryName).toMatch(/^cli-proxy-api(?:\.exe)?$/);
    }
    expect(assets["darwin-arm64"].url).toContain("darwin_aarch64.tar.gz");
    expect(assets["linux-arm64"].url).toContain("linux_aarch64.tar.gz");
    expect(assets["windows-arm64"].url).toContain("windows_aarch64.zip");
  });

  it("resolves supported Node platform and architecture pairs", () => {
    expect(resolvePlatformKey("darwin", "arm64")).toBe("darwin-arm64");
    expect(resolvePlatformKey("darwin", "x64")).toBe("darwin-amd64");
    expect(resolvePlatformKey("linux", "x64")).toBe("linux-amd64");
    expect(resolvePlatformKey("linux", "arm64")).toBe("linux-arm64");
    expect(resolvePlatformKey("win32", "x64")).toBe("windows-amd64");
    expect(resolvePlatformKey("win32", "arm64")).toBe("windows-arm64");
    expect(() => resolvePlatformKey("freebsd", "x64")).toThrow(/does not support platform/);
    expect(() => resolvePlatformKey("linux", "arm")).toThrow(/does not support architecture/);
  });
});

describe("proxyEnvForSubscription", () => {
  it("builds Claude gateway environment with a prefixed model", () => {
    expect(proxyEnvForSubscription(connection, "claude")).toEqual({
      model: "sub-ab12cd34/grok-4.6",
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:43123",
        ANTHROPIC_AUTH_TOKEN: "proxy-api-key",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        ANTHROPIC_MODEL: "sub-ab12cd34/grok-4.6",
      },
    });
  });

  it("builds the Codex responses provider fragment", () => {
    const result = proxyEnvForSubscription(connection, "codex");
    expect(result.model).toBe("sub-ab12cd34/grok-4.6");
    expect(result.codexConfigToml).toContain("[model_providers.ade-proxy]");
    expect(result.codexConfigToml).toContain('base_url = "http://127.0.0.1:43123/v1"');
    expect(result.codexConfigToml).toContain('wire_api = "responses"');
    expect(result.codexConfigToml).toContain('experimental_bearer_token = "proxy-api-key"');
    expect(result.codexConfigToml).toContain("requires_openai_auth = true");
  });

  it("builds the OpenCode provider block", () => {
    expect(proxyEnvForSubscription(connection, "opencode")).toMatchObject({
      model: "sub-ab12cd34/grok-4.6",
      opencodeProvider: {
        baseURL: "http://127.0.0.1:43123/v1",
        apiKey: "proxy-api-key",
        model: "sub-ab12cd34/grok-4.6",
      },
    });
  });
});

/**
 * Lent logins: what each lend pass keeps, which account's login it lends, and
 * how often the keeper re-runs a pass. Real files in a scratch auth folder; the
 * provider CLIs are never started (no renewal, or an injected pass).
 */
describe("lent logins", () => {
  const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "ade-lent-"));

  it("always removes borrowed Claude and Codex logins while keeping non-borrowed proxy files", async () => {
    const authDir = scratch();
    const lentClaude = path.join(authDir, "ade-borrow-claude-claude.json");
    const lentCodex = path.join(authDir, "ade-borrow-codex-codex.json");
    const lentCodexWork = path.join(authDir, "ade-borrow-codex-work.json");
    const lentGrok = path.join(authDir, borrowedLoginFileName("grok", "grok"));
    const proxyOwnLogin = path.join(authDir, "claude-user@example.test.json");
    for (const file of [lentClaude, lentCodex, lentCodexWork, lentGrok, proxyOwnLogin]) fs.writeFileSync(file, "{}");

    const outcomes = await syncBorrowedLogins({
      authDir,
      accounts: [
        { id: "work", provider: "claude", configHome: authDir, isDefault: false } as never,
        { id: "codex", provider: "codex", configHome: authDir, isDefault: true } as never,
      ],
      renew: false,
    });

    expect(outcomes).toEqual([]);
    expect(fs.existsSync(lentClaude)).toBe(false);
    expect(fs.existsSync(lentCodex)).toBe(false);
    expect(fs.existsSync(lentCodexWork)).toBe(false);
    expect(fs.existsSync(lentGrok)).toBe(false);
    expect(fs.existsSync(proxyOwnLogin)).toBe(true);
  });

  it("backs off a login whose renewal keeps failing without missing another login's renew window", async () => {
    vi.useFakeTimers();
    try {
      const root = scratch();
      const authDir = path.join(root, "auth");
      fs.mkdirSync(authDir);
      const now = Date.now();
      const lend = (id: string, expiresInMs: number) =>
        fs.writeFileSync(
          path.join(authDir, borrowedLoginFileName("grok", id)),
          JSON.stringify({ ade_provider: "grok", expired: new Date(now + expiresInMs).toISOString() }),
        );
      lend("overdue", 100_000); // inside Grok's 200 s renew window: overdue, and its renewal fails
      lend("upcoming", 245_000); // Grok's renew time is 200 s before expiry: 45 s from now
      const syncLogins = vi.fn(async () => []);
      const service = createProxyService({
        supervisor: {
          getStatus: () => ({ ...makeStatus(), configPath: path.join(root, "config.yaml") }),
          ensureRunning: async () => ({ ...makeStatus(), configPath: path.join(root, "config.yaml") }),
          stop: async () => undefined,
        },
        managementClientFactory: () => ({ listAuthFiles: async () => [] } as never),
        listBorrowableAccounts: () => [],
        syncLogins,
        fetchModels: null,
      });

      await service.ensureRunning();
      expect(syncLogins).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(29_000);
      // A failing renewal is retried on a backoff, not every few seconds.
      expect(syncLogins).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(21_000);
      // The retry at 30 s, then the upcoming Grok login's renew time at 45 s, despite the backoff.
      expect(syncLogins).toHaveBeenCalledTimes(3);
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
