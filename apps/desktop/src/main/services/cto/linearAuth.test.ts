import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDirectoryLink } from "../../../test/symlinks";
import { openLocalProjectHome } from "../projects/projectHome";
import { createLinearClient } from "./linearClient";
import { createLinearCredentialService } from "./linearCredentialService";
import { ElectronSafeStorageCredentialStore, EncryptedFileCredentialStore } from "../../../../../ade-cli/src/services/credentials/credentialStore";
import {
  createLinearOAuthService,
  LINEAR_MOBILE_OAUTH_REDIRECT_URI,
} from "./linearOAuthService";
import {
  LINEAR_OAUTH_TOKEN_URL,
  refreshLinearOAuthAccessToken,
} from "./linearTokenRefresh";

const safeStorageMock = vi.hoisted(() => ({
  isEncryptionAvailable: vi.fn(() => true),
  getSelectedStorageBackend: vi.fn(() => "gnome_libsecret"),
  encryptString: vi.fn((value: string) => Buffer.from(`enc:${value}`, "utf8")),
  decryptString: vi.fn((value: Buffer) => {
    const raw = value.toString("utf8");
    return raw.startsWith("enc:") ? raw.slice(4) : raw;
  }),
}));

vi.mock("electron", () => ({
  safeStorage: safeStorageMock,
}));

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: vi.fn(),
    error: () => {},
  } as any;
}

class MemoryCredentialStore {
  readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.getSync(key);
  }

  async set(key: string, value: string): Promise<void> {
    this.setSync(key, value);
  }

  async delete(key: string): Promise<void> {
    this.deleteSync(key);
  }

  getSync(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setSync(key: string, value: string): void {
    this.values.set(key, value);
  }

  deleteSync(key: string): void {
    this.values.delete(key);
  }
}

/** A project whose origin names it on every machine: its Linear connection syncs under this scope. */
const LINEAR_REPO_SCOPE = "repo:github.com/acme/app";
function withGitRemote(root: string): void {
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".git", "config"), '[remote "origin"]\n\turl = https://github.com/acme/app.git\n');
}

function linearVaultConnection(connection: { token: string; authMode: "manual" | "oauth"; refreshToken?: string | null; expiresAt?: string | null }) {
  return JSON.stringify({
    v: 1,
    authMode: connection.authMode,
    token: connection.token,
    refreshToken: connection.refreshToken ?? null,
    expiresAt: connection.expiresAt ?? null,
  });
}

function linearVaultItem(refreshOwner: string | null, updatedAt = "2026-09-16T00:00:00.000Z") {
  return { scope: LINEAR_REPO_SCOPE, kind: "integration", key: "linear", value: null, updatedAt, refreshOwner };
}

function createVaultMock() {
  return {
    list: vi.fn(async () => ({ ok: true, value: [] })),
    get: vi.fn(async () => ({ ok: true, value: null })),
    set: vi.fn(async () => ({ ok: true, value: null })),
    remove: vi.fn(async () => ({ ok: true, value: null })),
    sync: vi.fn(async () => ({ ok: true, value: null })),
  };
}

// =====================================================================
// linearCredentialService
// =====================================================================

describe("linearCredentialService", () => {
  beforeEach(() => {
    safeStorageMock.isEncryptionAvailable.mockReset();
    safeStorageMock.encryptString.mockReset();
    safeStorageMock.decryptString.mockReset();
    safeStorageMock.isEncryptionAvailable.mockReturnValue(true);
    safeStorageMock.getSelectedStorageBackend.mockReturnValue("gnome_libsecret");
    safeStorageMock.encryptString.mockImplementation((value: string) => Buffer.from(`enc:${value}`, "utf8"));
    safeStorageMock.decryptString.mockImplementation((value: Buffer) => {
      const raw = value.toString("utf8");
      return raw.startsWith("enc:") ? raw.slice(4) : raw;
    });
  });

  it("stores token encrypted and reads it back", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-cred-"));
    const adeDir = path.join(root, ".ade");
    const service = createLinearCredentialService({
      adeDir,
      logger: createLogger(),
    });

    service.setToken("lin_api_123");
    expect(service.getToken()).toBe("lin_api_123");
    expect(service.getStatus().tokenStored).toBe(true);

    const tokenPath = path.join(adeDir, "secrets", "linear-token.v1.bin");
    expect(fs.existsSync(tokenPath)).toBe(true);
    const onDisk = fs.readFileSync(tokenPath);
    expect(onDisk.toString("utf8")).toMatch(/^enc:/);
  });

  it("imports token once from legacy local.secret.yaml when encrypted store is empty", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-legacy-"));
    const adeDir = path.join(root, ".ade");
    fs.mkdirSync(adeDir, { recursive: true });
    fs.writeFileSync(
      path.join(openLocalProjectHome(root, null), "local.secret.yaml"),
      "linear:\n  token: lin_legacy_abc\n",
      "utf8"
    );

    const service = createLinearCredentialService({
      adeDir,
      logger: createLogger(),
    });

    expect(service.getToken()).toBe("lin_legacy_abc");

    const sentinelPath = path.join(adeDir, "secrets", "linear-token.imported.v1");
    expect(fs.existsSync(sentinelPath)).toBe(true);
    expect(fs.readFileSync(sentinelPath, "utf8")).toContain("imported");
  });

  it("migrates legacy project-local Linear credentials into the injected credential store once", () => {
    const previousAdeLinearApi = process.env.ADE_LINEAR_API;
    const previousLinearApiKey = process.env.LINEAR_API_KEY;
    const previousAdeLinearToken = process.env.ADE_LINEAR_TOKEN;
    const previousLinearToken = process.env.LINEAR_TOKEN;
    try {
      delete process.env.ADE_LINEAR_API;
      delete process.env.LINEAR_API_KEY;
      delete process.env.ADE_LINEAR_TOKEN;
      delete process.env.LINEAR_TOKEN;

      const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-machine-migrate-"));
      const adeDir = path.join(root, ".ade");
      const secretsDir = path.join(adeDir, "secrets");
      fs.mkdirSync(secretsDir, { recursive: true });
      fs.writeFileSync(
        path.join(secretsDir, "linear-token.v1.bin"),
        Buffer.from("enc:" + JSON.stringify({
          token: "lin_project_token",
          authMode: "oauth",
          refreshToken: "refresh-project",
          expiresAt: "2026-05-13T12:00:00.000Z",
        })),
      );
      fs.writeFileSync(
        path.join(secretsDir, "linear-oauth-client.v1.bin"),
        Buffer.from("enc:" + JSON.stringify({
          clientId: "client-project",
          clientSecret: "secret-project",
        })),
      );
      const credentialStore = new MemoryCredentialStore();
      const service = createLinearCredentialService({
        adeDir,
        logger: createLogger(),
        credentialStore,
      });

      expect(service.getToken()).toBe("lin_project_token");
      expect(service.getStatus()).toMatchObject({
        authMode: "oauth",
        refreshTokenStored: true,
        tokenExpiresAt: "2026-05-13T12:00:00.000Z",
      });
      expect(service.getOAuthClientCredentials()).toEqual({
        clientId: "client-project",
        clientSecret: "secret-project",
      });
      expect(credentialStore.values.get("linear.token.v1")).toBe("lin_project_token");
      expect(credentialStore.values.get("linear.refreshToken.v1")).toBe("refresh-project");
      expect(JSON.parse(credentialStore.values.get("linear.oauthClient.v1") ?? "{}")).toEqual({
        clientId: "client-project",
        clientSecret: "secret-project",
      });
      expect(fs.existsSync(path.join(secretsDir, "linear-token.v1.bin"))).toBe(false);
      expect(fs.existsSync(path.join(secretsDir, "linear-oauth-client.v1.bin"))).toBe(false);

      service.clearToken();
      const reloaded = createLinearCredentialService({
        adeDir,
        logger: createLogger(),
        credentialStore,
      });

      expect(reloaded.getToken()).toBeNull();
      expect(credentialStore.values.has("linear.token.v1")).toBe(false);
    } finally {
      if (previousAdeLinearApi === undefined) delete process.env.ADE_LINEAR_API;
      else process.env.ADE_LINEAR_API = previousAdeLinearApi;
      if (previousLinearApiKey === undefined) delete process.env.LINEAR_API_KEY;
      else process.env.LINEAR_API_KEY = previousLinearApiKey;
      if (previousAdeLinearToken === undefined) delete process.env.ADE_LINEAR_TOKEN;
      else process.env.ADE_LINEAR_TOKEN = previousAdeLinearToken;
      if (previousLinearToken === undefined) delete process.env.LINEAR_TOKEN;
      else process.env.LINEAR_TOKEN = previousLinearToken;
    }
  });

  it("keeps tokens it cannot read while Linux has no keyring, and migrates them once it does", () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "linux" });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-no-keyring-"));
    try {
      const adeDir = path.join(root, ".ade");
      const secrets = path.join(adeDir, "secrets");
      fs.mkdirSync(secrets, { recursive: true });
      const tokenPath = path.join(secrets, "linear-token.v1.bin");
      const oauthClientPath = path.join(secrets, "linear-oauth-client.v1.bin");
      const stored = 'enc:{"token":"lin_newer","authMode":"oauth","refreshToken":"refresh-newer"}';
      fs.writeFileSync(tokenPath, stored);
      fs.writeFileSync(oauthClientPath, 'enc:{"clientId":"client-newer"}');
      fs.writeFileSync(path.join(openLocalProjectHome(root, null), "local.secret.yaml"), "linear:\n  token: lin_older\n");
      const credentialStore = new MemoryCredentialStore();
      safeStorageMock.getSelectedStorageBackend.mockReturnValue("basic_text");

      createLinearCredentialService({ adeDir, logger: createLogger(), credentialStore: credentialStore as any }).getToken();

      expect(fs.readFileSync(tokenPath, "utf8")).toBe(stored);
      expect(fs.existsSync(oauthClientPath)).toBe(true);
      expect(credentialStore.values.has("linear.token.v1")).toBe(false);

      safeStorageMock.getSelectedStorageBackend.mockReturnValue("gnome_libsecret");
      const recovered = createLinearCredentialService({ adeDir, logger: createLogger(), credentialStore: credentialStore as any });

      expect(recovered.getToken()).toBe("lin_newer");
      expect(credentialStore.values.get("linear.refreshToken.v1")).toBe("refresh-newer");
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("stamps this machine as Linear refreshOwner when writing the vault grant", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-vault-owner-"));
    withGitRemote(root);
    const store = new MemoryCredentialStore();
    const vault = createVaultMock();
    const service = createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger: createLogger(),
      credentialStore: store,
      getAccountVault: () => vault as never,
      getAccountUserId: () => "account-a",
      getDeviceId: () => "device-a",
    });

    service.setOAuthToken({ accessToken: "at", refreshToken: "rt-account" });

    expect(vault.set).toHaveBeenCalledWith(
      LINEAR_REPO_SCOPE,
      "integration",
      "linear",
      linearVaultConnection({ token: "at", authMode: "oauth", refreshToken: "rt-account" }),
      { refreshOwner: "device-a", expectedAccountUserId: "account-a" },
    );
  });

  it("removes the Linear connection from both local storage and the account vault", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-vault-remove-"));
    withGitRemote(root);
    const store = new MemoryCredentialStore();
    const vault = createVaultMock();
    const service = createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger: createLogger(),
      credentialStore: store,
      getAccountVault: () => vault as never,
      getAccountUserId: () => "account-a",
    });
    service.setOAuthToken({ accessToken: "at", refreshToken: "rt-account" });
    vault.set.mockClear();

    service.clearToken();

    expect(store.getSync("linear.token.v1")).toBeNull();
    expect(store.getSync("linear.refreshToken.v1")).toBeNull();
    expect(vault.remove).toHaveBeenCalledWith(LINEAR_REPO_SCOPE, "integration", "linear", { expectedAccountUserId: "account-a" });
  });

  it("does not block or throw when the account vault is unavailable", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-vault-unavailable-"));
    const store = new MemoryCredentialStore();
    const logger = createLogger();
    const service = createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger,
      credentialStore: store,
      getAccountVault: () => null,
    });

    expect(() => service.setOAuthToken({ accessToken: "at", refreshToken: "rt-local" })).not.toThrow();
    expect(store.getSync("linear.refreshToken.v1")).toBe("rt-local");
    await expect(service.hydrateFromVault()).resolves.toBeUndefined();
    expect(() => service.clearToken()).not.toThrow();
  });
});

// =====================================================================
// linearOAuthService
// =====================================================================

function createCredentialsMock(overrides?: {
  clientSecret?: string | null;
  clientSource?: "ade-app" | "custom";
}) {
  return {
    getOAuthClientCredentials: vi.fn(() => ({
      clientId: "test-client-id",
      clientSecret: overrides?.clientSecret ?? "test-client-secret",
    })),
    getOAuthClientSource: vi.fn(() => overrides?.clientSource ?? "custom"),
    setOAuthToken: vi.fn(),
  };
}

/** HTTP GET with an independent socket so callback-concurrency tests are real. */
function httpGet(url: string): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    let resolved = false;
    let statusCode = 0;
    let body = "";

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        agent: false,
      },
      (res) => {
        statusCode = res.statusCode ?? 0;
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          if (!resolved) { resolved = true; resolve({ statusCode, body }); }
        });
        res.on("error", () => {
          if (!resolved) { resolved = true; resolve({ statusCode, body }); }
        });
      }
    );
    req.on("error", () => {
      if (!resolved) { resolved = true; resolve({ statusCode, body }); }
    });
    req.setTimeout(5000, () => {
      req.destroy();
      if (!resolved) { resolved = true; resolve({ statusCode: 0, body: "" }); }
    });
    req.end();
  });
}

const activeServices: Array<ReturnType<typeof createLinearOAuthService>> = [];

// The service binds Linear's callback on one fixed port (19836, the redirect
// URI Linear has on file). Another process on a shared CI runner can hold it,
// so in this file a bind of 19836 lands on a free port picked before each test;
// every bind in the same test (another service's, a restart's) asks for that
// same port, so they collide exactly as two binds of 19836 would. The port is
// below the range the OS hands out by itself, so no other process gets it
// between a close and the next bind.
const LINEAR_CALLBACK_PORT = 19836;
let boundCallbackPort = 0;
// The open listener that found the port free. The next bind takes it over: after
// a close the system can hold the port for a moment, and a new bind then fails.
let openCallbackPort: http.Server | null = null;
const realListen = http.Server.prototype.listen;
beforeAll(() => {
  http.Server.prototype.listen = function (this: http.Server, ...listenArgs: unknown[]) {
    if (listenArgs[0] === LINEAR_CALLBACK_PORT) {
      listenArgs[0] = boundCallbackPort;
      // A bind of another address does not take it over, so it collides and fails.
      if (openCallbackPort && listenArgs[1] === "127.0.0.1") {
        listenArgs.splice(0, 2, openCallbackPort);
        openCallbackPort = null;
      }
    }
    return Reflect.apply(realListen, this, listenArgs) as http.Server;
  } as typeof realListen;
});
afterAll(() => {
  http.Server.prototype.listen = realListen;
});
/** Opens the port and keeps it open for the next bind. False when it is not free. */
async function openPort(port: number): Promise<boolean> {
  const listener = http.createServer();
  const free = await new Promise<boolean>((resolve) => {
    listener.once("error", () => resolve(false));
    Reflect.apply(realListen, listener, [port, "127.0.0.1", () => resolve(true)]);
  });
  if (free) openCallbackPort = listener;
  return free;
}
async function closeOpenPort(): Promise<void> {
  const open = openCallbackPort;
  openCallbackPort = null;
  if (!open) return;
  const closed = new Promise<void>((resolve) => open.close(() => resolve()));
  open.closeAllConnections();
  await closed;
}
beforeEach(async () => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (!(await openPort(port))) continue;
    boundCallbackPort = port;
    return;
  }
  throw new Error("No free port for the Linear callback of this test.");
});
/** The port this test's callback listener holds, as the redirect URI names it. */
const callbackRedirect = (): string => `:${boundCallbackPort}/oauth/callback`;

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until the port is free, then keeps it open for the next bind. */
async function waitForCallbackPortFree(): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await openPort(boundCallbackPort)) return;
    await waitMs(10);
  }
  throw new Error("Linear OAuth callback port 19836 stayed in use after disposing test servers.");
}

async function waitForSessionStatus(
  service: ReturnType<typeof createLinearOAuthService>,
  sessionId: string,
  expectedStatus: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = service.getSession(sessionId);
    if (session.status === expectedStatus) return;
    await waitMs(10);
  }
  const session = service.getSession(sessionId);
  expect(session.status, `Timed out waiting for session ${sessionId} to reach status '${expectedStatus}'`).toBe(expectedStatus);
}

afterEach(async () => {
  await Promise.all(activeServices.map((service) => service.dispose()));
  activeServices.length = 0;
  // Still open here: no service of this test had the port at the end.
  if (!openCallbackPort) await waitForCallbackPortFree();
  await closeOpenPort();
});

describe("linearOAuthService", () => {

  it("closes the callback listener when both the primary and fallback responses throw", async () => {
    const credentials = createCredentialsMock();
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: "linear-access-token-123" }),
      })) as any,
    });
    activeServices.push(service);
    const { authUrl, redirectUri } = await service.startSession();
    const state = new URL(authUrl).searchParams.get("state")!;
    const writeHeadSpy = vi.spyOn(http.ServerResponse.prototype, "writeHead")
      .mockImplementation(() => {
        throw new Error("response write failed");
      });

    try {
      await expect(httpGet(`${redirectUri}?code=test-code&state=${state}`)).resolves.toMatchObject({
        statusCode: 0,
      });
      await expect(service.startSession()).resolves.toMatchObject({
        redirectUri: expect.stringContaining(callbackRedirect()),
      });
    } finally {
      writeHeadSpy.mockRestore();
    }
  });

  it("waits for the callback listener to close when disposal races a failed response write", async () => {
    const credentials = createCredentialsMock();
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: "linear-access-token-123" }),
      })) as any,
    });
    activeServices.push(service);
    const { authUrl, redirectUri } = await service.startSession();
    const state = new URL(authUrl).searchParams.get("state")!;
    const originalWriteHead = http.ServerResponse.prototype.writeHead;
    let disposePromise: Promise<void> | null = null;
    let writeAttempts = 0;
    const writeHeadSpy = vi.spyOn(http.ServerResponse.prototype, "writeHead").mockImplementation(function (
      this: http.ServerResponse,
      ...args: Parameters<http.ServerResponse["writeHead"]>
    ) {
      writeAttempts += 1;
      if (writeAttempts === 1) {
        disposePromise = service.dispose();
        throw new Error("response write failed");
      }
      return Reflect.apply(originalWriteHead, this, args);
    } as http.ServerResponse["writeHead"]);

    try {
      await httpGet(`${redirectUri}?code=test-code&state=${state}`);
      await expect(disposePromise).resolves.toBeUndefined();

      const replacement = createLinearOAuthService({
        credentials: createCredentialsMock() as any,
        logger: createLogger(),
      });
      activeServices.push(replacement);
      await expect(replacement.startSession()).resolves.toMatchObject({
        redirectUri: expect.stringContaining(callbackRedirect()),
      });
    } finally {
      writeHeadSpy.mockRestore();
    }
  });

  it("lets only one concurrent callback exchange the single-use authorization code", async () => {
    const credentials = createCredentialsMock();
    let resolveExchange!: (response: {
      ok: boolean;
      status: number;
      json: () => Promise<{ access_token: string }>;
    }) => void;
    const mockFetch = vi.fn(() => new Promise((resolve) => {
      resolveExchange = resolve;
    })) as any;
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: mockFetch,
    });
    activeServices.push(service);

    const { authUrl, redirectUri } = await service.startSession();
    const stateParam = new URL(authUrl).searchParams.get("state")!;
    const callbackUrl = `${redirectUri}?code=test-code&state=${stateParam}`;
    const firstCallback = httpGet(callbackUrl);
    const secondCallback = httpGet(callbackUrl);
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    // The refused callback answers while the other one still exchanges the code.
    expect((await Promise.race([firstCallback, secondCallback])).statusCode).toBe(409);

    resolveExchange({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "linear-access-token-123" }),
    });

    const responses = await Promise.race([
      Promise.all([firstCallback, secondCallback]),
      waitMs(1_000).then(() => {
        throw new Error("Concurrent OAuth callbacks did not finish");
      }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(responses.find((response) => response.statusCode === 409)?.body).toContain(
      "already being completed",
    );
    expect(credentials.setOAuthToken).toHaveBeenCalledTimes(1);
  });

  it("does not let a duplicate error callback abort the callback exchanging the code", async () => {
    const credentials = createCredentialsMock();
    let markExchangeStarted!: () => void;
    const exchangeStarted = new Promise<void>((resolve) => {
      markExchangeStarted = resolve;
    });
    let releaseExchange!: (response: {
      ok: boolean;
      status: number;
      json: () => Promise<{ access_token: string }>;
    }) => void;
    const mockFetch = vi.fn(() => new Promise((resolve) => {
      releaseExchange = resolve;
      markExchangeStarted();
    })) as any;
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: mockFetch,
    });
    activeServices.push(service);

    const { sessionId, authUrl, redirectUri } = await service.startSession();
    const stateParam = new URL(authUrl).searchParams.get("state")!;
    const exchangingCallback = httpGet(`${redirectUri}?code=test-code&state=${stateParam}`);
    await exchangeStarted;

    const errorCallback = httpGet(
      `${redirectUri}?error=access_denied&error_description=User+declined&state=${stateParam}`,
    );
    await expect(errorCallback).resolves.toMatchObject({
      statusCode: 409,
      body: expect.stringContaining("already being completed"),
    });

    releaseExchange({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "linear-access-token-123" }),
    });
    await expect(exchangingCallback).resolves.toMatchObject({ statusCode: 200 });
    expect(service.getSession(sessionId)).toMatchObject({
      status: "completed",
      error: null,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(credentials.setOAuthToken).toHaveBeenCalledTimes(1);
  });

  it("rejects stale OAuth callbacks without failing the active session", async () => {
    const credentials = createCredentialsMock();
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "linear-access-token-123" }),
    })) as any;
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: mockFetch,
    });
    activeServices.push(service);

    const { sessionId, authUrl, redirectUri } = await service.startSession();
    const stateParam = new URL(authUrl).searchParams.get("state")!;

    const staleCallbackUrl = `${redirectUri}?code=stale-code&state=wrong-state`;
    const staleResponse = await httpGet(staleCallbackUrl);

    expect(staleResponse.statusCode).toBe(400);
    expect(service.getSession(sessionId).status).toBe("pending");
    expect(credentials.setOAuthToken).not.toHaveBeenCalled();

    const callbackUrl = `${redirectUri}?code=test-code&state=${stateParam}`;
    await httpGet(callbackUrl);

    await waitForSessionStatus(service, sessionId, "completed");
    expect(credentials.setOAuthToken).toHaveBeenCalledWith(expect.objectContaining({
      accessToken: "linear-access-token-123",
    }));
  });

  it("coalesces concurrent session starts behind one callback listener", async () => {
    const service = createLinearOAuthService({
      credentials: createCredentialsMock() as any,
      logger: createLogger(),
    });
    activeServices.push(service);

    const firstStart = service.startSession();
    const secondStart = service.startSession();

    expect(secondStart).toBe(firstStart);
    const [first, second] = await Promise.all([firstStart, secondStart]);
    expect(second).toEqual(first);
    expect(service.getSession(first.sessionId).status).toBe("pending");
  });

  it("aborts an active token exchange before replacing its callback listener", async () => {
    const credentials = createCredentialsMock();
    let markExchangeStarted: (() => void) | null = null;
    const exchangeStarted = new Promise<void>((resolve) => {
      markExchangeStarted = resolve;
    });
    const mockFetch = vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      markExchangeStarted?.();
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    })) as any;
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: mockFetch,
    });
    activeServices.push(service);

    const first = await service.startSession();
    const state = new URL(first.authUrl).searchParams.get("state")!;
    const callback = httpGet(`${first.redirectUri}?code=slow-code&state=${state}`);
    await exchangeStarted;

    const second = await Promise.race([
      service.startSession(),
      waitMs(1_000).then(() => {
        throw new Error("Replacement OAuth session timed out");
      }),
    ]);
    await callback;

    expect(service.getSession(first.sessionId)).toMatchObject({
      status: "expired",
      error: expect.stringContaining("Superseded"),
    });
    expect(service.getSession(second.sessionId).status).toBe("pending");
    expect(credentials.setOAuthToken).not.toHaveBeenCalled();
  });

  it("does not bind a callback listener after disposal interrupts startup", async () => {
    let markPortBound!: () => void;
    const portBound = new Promise<void>((resolve) => {
      markPortBound = resolve;
    });
    let releaseListeningCallback!: () => void;
    const listeningCallbackReleased = new Promise<void>((resolve) => {
      releaseListeningCallback = resolve;
    });
    const originalListen = http.Server.prototype.listen;
    const listenSpy = vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (
      this: http.Server,
      ...listenArgs: unknown[]
    ) {
      const callback = typeof listenArgs.at(-1) === "function"
        ? listenArgs.pop() as () => void
        : null;
      return Reflect.apply(originalListen, this, [...listenArgs, () => {
        markPortBound();
        void listeningCallbackReleased.then(() => callback?.());
      }]) as http.Server;
    } as typeof originalListen);
    const service = createLinearOAuthService({
      credentials: createCredentialsMock() as any,
      logger: createLogger(),
    });
    activeServices.push(service);

    try {
      const interruptedStart = service.startSession();
      await portBound;
      const disposal = service.dispose();
      releaseListeningCallback();

      await expect(interruptedStart).rejects.toThrow("no longer active");
      await disposal;
    } finally {
      releaseListeningCallback();
      listenSpy.mockRestore();
    }

    // The system can hold the port for a moment after the close. A listener that stays still fails here.
    await waitForCallbackPortFree();
    const replacement = createLinearOAuthService({
      credentials: createCredentialsMock() as any,
      logger: createLogger(),
    });
    activeServices.push(replacement);
    await expect(replacement.startSession()).resolves.toMatchObject({
      redirectUri: expect.stringContaining(callbackRedirect()),
    });
  });

  it.each(["user", "agent-install"] as const)("a cancelled %s sign-in saves nothing, and a late approval reaches nothing", async (purpose) => {
    const credentials = createCredentialsMock({ clientSecret: null, clientSource: "ade-app" });
    const installAgent = vi.fn(async () => undefined);
    let answerExchange!: (response: unknown) => void;
    // Ignores the abort, as a reply that was already on its way does.
    const mockFetch = vi.fn(() => new Promise((resolve) => { answerExchange = resolve; }));
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: mockFetch as any,
    });
    service.setAgentTokenHandler(installAgent);
    activeServices.push(service);
    const callbackOf = (session: { authUrl: string; redirectUri: string }) =>
      `${session.redirectUri}?code=test-code&state=${new URL(session.authUrl).searchParams.get("state")}`;

    const exchanging = await service.startSession({ purpose });
    const callback = httpGet(callbackOf(exchanging));
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await expect(service.cancelSession(exchanging.sessionId)).resolves.toMatchObject({ status: "expired" });
    answerExchange({ ok: true, status: 200, json: async () => ({ access_token: "late-token" }) });
    expect((await callback).statusCode).toBe(0);

    // The port is free for the next one, and nobody listens once that is cancelled too.
    const waiting = await service.startSession({ purpose });
    await service.cancelSession(waiting.sessionId);
    expect((await httpGet(callbackOf(waiting))).statusCode).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(credentials.setOAuthToken).not.toHaveBeenCalled();
    expect(installAgent).not.toHaveBeenCalled();
  });

  it("does not call an agent install cancelled while its token is being saved", async () => {
    let finishInstall!: () => void;
    const installAgent = vi.fn(() => new Promise<void>((resolve) => { finishInstall = resolve; }));
    const service = createLinearOAuthService({
      credentials: createCredentialsMock({ clientSecret: null, clientSource: "ade-app" }) as any,
      logger: createLogger(),
      fetchImpl: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ access_token: "app-token" }) })) as any,
    });
    service.setAgentTokenHandler(installAgent);
    activeServices.push(service);
    const { sessionId, authUrl, redirectUri } = await service.startSession({ purpose: "agent-install" });
    const callback = httpGet(`${redirectUri}?code=test-code&state=${new URL(authUrl).searchParams.get("state")}`);
    await vi.waitFor(() => expect(installAgent).toHaveBeenCalledTimes(1));

    await expect(service.cancelSession(sessionId)).resolves.toMatchObject({ status: "pending" });
    finishInstall();
    expect((await callback).statusCode).toBe(200);
    expect(service.getSession(sessionId).status).toBe("completed");
  });

  it("dispose clears all sessions and closes servers", async () => {
    const credentials = createCredentialsMock();
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
    });
    const { sessionId } = await service.startSession();

    await service.dispose();

    const session = service.getSession(sessionId);
    expect(session.status).toBe("expired");
  });

  it("uses PKCE flow when no client secret is provided", async () => {
    const credentials = createCredentialsMock({ clientSecret: null });
    credentials.getOAuthClientCredentials.mockReturnValue({
      clientId: "public-client-id",
      clientSecret: null as any,
    });

    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
    });
    activeServices.push(service);

    const result = await service.startSession();
    const authUrl = new URL(result.authUrl);

    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(authUrl.searchParams.get("client_id")).toBe("public-client-id");
  });

  it("does not use PKCE when client secret is provided", async () => {
    const credentials = createCredentialsMock();
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
    });
    activeServices.push(service);

    const result = await service.startSession();
    const authUrl = new URL(result.authUrl);

    expect(authUrl.searchParams.get("code_challenge_method")).toBeNull();
    expect(authUrl.searchParams.get("code_challenge")).toBeNull();
  });

  it("exchanges an external OAuth code once, also when a client that lost the answer asks again", async () => {
    const credentials = createCredentialsMock({ clientSecret: null, clientSource: "ade-app" });
    let resolveExchange!: (response: {
      ok: boolean;
      status: number;
      json: () => Promise<{ access_token: string }>;
    }) => void;
    const mockFetch = vi.fn(() => new Promise((resolve) => {
      resolveExchange = resolve;
    })) as any;
    const service = createLinearOAuthService({
      credentials: credentials as any,
      logger: createLogger(),
      fetchImpl: mockFetch,
    });
    activeServices.push(service);

    const started = await service.startExternalSession({
      redirectUri: LINEAR_MOBILE_OAUTH_REDIRECT_URI,
      stateMark: "web-ade",
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state")!;
    expect(state).toMatch(/^web-ade\.[0-9a-f-]{36}$/);
    const firstCompletion = service.completeExternalSession({
      sessionId: started.sessionId,
      code: "mobile-authorization-code",
      state,
    });
    const duplicateCompletion = service.completeExternalSession({
      sessionId: started.sessionId,
      code: "mobile-authorization-code",
      state,
    });
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));

    resolveExchange({
      ok: true,
      status: 200,
      json: async () => ({ access_token: "linear-mobile-access-token" }),
    });
    const [firstResult, duplicateResult] = await Promise.all([
      firstCompletion,
      duplicateCompletion,
    ]);

    expect(firstResult).toEqual({ ok: true });
    expect(duplicateResult).toEqual({ ok: true });
    const again = { sessionId: started.sessionId, code: "mobile-authorization-code" };
    await expect(service.completeExternalSession({ ...again, state })).resolves.toEqual({ ok: true });
    await expect(service.completeExternalSession({ ...again, state: "another-state" })).resolves.toMatchObject({ ok: false });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(credentials.setOAuthToken).toHaveBeenCalledTimes(1);
  });

  it("a disconnect ends the sign-ins before it, also one whose code Linear exchanges now", async () => {
    let disconnects = 0;
    let duringExchange = () => {};
    const credentials = { ...createCredentialsMock({ clientSecret: null, clientSource: "ade-app" }), getDisconnects: () => disconnects };
    const mockFetch = vi.fn(async () => {
      duringExchange();
      return { ok: true, status: 200, json: async () => ({ access_token: "late-token" }) };
    });
    const service = createLinearOAuthService({ credentials: credentials as any, logger: createLogger(), fetchImpl: mockFetch as any });
    activeServices.push(service);
    const start = async () => {
      const { sessionId, authorizeUrl } = await service.startExternalSession({ redirectUri: LINEAR_MOBILE_OAUTH_REDIRECT_URI });
      return { sessionId, code: "code", state: new URL(authorizeUrl).searchParams.get("state")! };
    };
    const ended = { ok: false, message: expect.stringContaining("Linear was disconnected") };

    const waiting = await start();
    disconnects += 1;
    await expect(service.completeExternalSession(waiting)).resolves.toEqual(ended);
    expect(mockFetch).not.toHaveBeenCalled();
    duringExchange = () => { disconnects += 1; };
    await expect(service.completeExternalSession(await start())).resolves.toEqual(ended);
    expect(credentials.setOAuthToken).not.toHaveBeenCalled();
    duringExchange = () => {};
    await expect(service.completeExternalSession(await start())).resolves.toEqual({ ok: true });
  });

});

// =====================================================================
// linearClient
// =====================================================================

describe("linearClient", () => {

  it("strips a pasted bearer prefix from a manual API key, and never repeats a key it can't send", async () => {
    let token = "Bearer lin_api_test";
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      // `fetch` builds these headers, and its own refusal has the whole value in it.
      expect(new Headers(init?.headers).get("authorization")).toBe("lin_api_test");
      return new Response(
        JSON.stringify({
          data: {
            viewer: { id: "viewer-1", name: "Alex" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    });

    const client = createLinearClient({
      credentials: {
        getTokenOrThrow: () => token,
        getStatus: () => ({ authMode: "manual" }),
      } as any,
      fetchImpl: fetchImpl as any,
      logger: null,
    });

    await expect(client.getViewer()).resolves.toEqual({ id: "viewer-1", name: "Alex" });
    fetchImpl.mockClear();
    token = "lin_api_secret\nlin_api_secret";
    const refusal = await client.getViewer().then(() => "sent", (error: Error) => error.message);
    expect(refusal).not.toMatch(/sent|lin_api/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("linearCredentialService OAuth token refresh", () => {
  const ENV_KEYS = ["ADE_LINEAR_API", "LINEAR_API_KEY", "ADE_LINEAR_TOKEN", "LINEAR_TOKEN"] as const;
  let savedEnv: Record<string, string | undefined> = {};
  const removableProjects: string[] = [];

  function removableProject(prefix: string) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    removableProjects.push(scratch);
    const drive = path.join(scratch, "drive");
    fs.mkdirSync(drive);
    if (process.platform !== "win32") return drive;
    // Windows cannot move a directory with the renewal lock held open.
    // Detach the path to the drive while the data and real lock stay put.
    const root = path.join(scratch, "project");
    createTestDirectoryLink(drive, root);
    return root;
  }

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    for (const scratch of removableProjects.splice(0)) fs.rmSync(scratch, { recursive: true, force: true });
  });

  function makeService(fetchImpl: unknown) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-refresh-"));
    return createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger: createLogger(),
      credentialStore: new MemoryCredentialStore(),
      fetchImpl: fetchImpl as typeof fetch,
    });
  }

  function okResponse(payload: unknown) {
    return { ok: true, status: 200, json: async () => payload };
  }

  it("refreshes an OAuth access token near expiry and rotates the refresh token", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      okResponse({ access_token: "at_refreshed", refresh_token: "rt_rotated", expires_in: 86399 }),
    );
    const service = makeService(fetchImpl);
    // 30s from expiry -> inside the refresh buffer.
    service.setOAuthToken({
      accessToken: "at_old",
      refreshToken: "rt_old",
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
    });

    await service.ensureFreshToken();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][1]?.body ?? "")).toContain("grant_type=refresh_token");
    expect(service.getToken()).toBe("at_refreshed");
    expect(service.getStatus()).toMatchObject({ authMode: "oauth", refreshTokenStored: true });
  });

  it.each(["the disk is full", "the drive goes away"])("keeps a renewed grant when %s during the exchange, and does not send the spent token again", async (fault) => {
    const root = removableProject("ade-linear-refused-");
    const adeDir = path.join(root, ".ade");
    const store = new EncryptedFileCredentialStore({ secretsDir: path.join(adeDir, "secrets"), projectRoot: root });
    let repair = () => {};
    const fetchImpl = vi.fn(async () => {
      if (fault === "the disk is full") {
        const fullDisk = vi.spyOn(store, "setSync").mockImplementation(() => {
          throw new Error("ENOSPC: no space left on device");
        });
        repair = () => fullDisk.mockRestore();
      } else {
        fs.renameSync(root, `${root}-away`);
        repair = () => fs.renameSync(`${root}-away`, root);
      }
      return okResponse({ access_token: "at_2", refresh_token: "rt_2", expires_in: 86399 });
    });
    const start = () => createLinearCredentialService({ adeDir, logger: createLogger(), credentialStore: store, fetchImpl: fetchImpl as unknown as typeof fetch });
    const service = start();
    service.setOAuthToken({ accessToken: "at_1", refreshToken: "rt_1", expiresAt: new Date(Date.now() + 30_000).toISOString() });
    await expect(service.ensureFreshToken()).rejects.toThrow();
    await service.ensureFreshToken();
    expect([service.getToken(), service.getRefreshToken()]).toEqual(["at_2", "rt_2"]);

    repair();
    await service.ensureFreshToken();
    expect([start().getToken(), start().getRefreshToken()]).toEqual(["at_2", "rt_2"]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    service.clearToken();
    await service.ensureFreshToken();
    expect(service.getToken()).toBeNull();
  });

  /** A project whose connection came from the account, with a refresh token that is due, over the Electron store of the desktop. */
  async function signedInFromAccount(fetchImpl: () => Promise<unknown>) {
    const root = removableProject("ade-linear-signed-out-");
    withGitRemote(root);
    const store = new ElectronSafeStorageCredentialStore({ secretsDir: path.join(root, ".ade", "secrets"), projectRoot: root, safeStorage: safeStorageMock });
    const connection = {
      ok: true,
      value: linearVaultConnection({ token: "at_1", authMode: "oauth", refreshToken: "rt_1", expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    };
    const vault = createVaultMock();
    vault.list.mockResolvedValue({ ok: true, value: [linearVaultItem("this-device")] } as never);
    vault.get.mockResolvedValue(connection as never);
    const account = { userId: "account-a" as string | null };
    const linear = vi.fn(fetchImpl);
    const start = () => createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger: createLogger(),
      credentialStore: store,
      fetchImpl: linear as unknown as typeof fetch,
      getAccountVault: () => vault as never,
      getAccountUserId: () => account.userId,
      getDeviceId: () => "this-device",
    });
    const service = start();
    await service.hydrateFromVault();
    expect([service.getToken(), service.getRefreshToken()]).toEqual(["at_1", "rt_1"]);
    const signOut = (how: "clearToken" | "purgeAccountCredentials") => {
      if (how === "purgeAccountCredentials") account.userId = null;
      service[how]();
    };
    return { root, store, vault, account, linear, connection, start, service, signOut };
  }

  it.each([
    { how: "clearToken", fault: "the disk is full" },
    { how: "clearToken", fault: "the drive is away" },
    { how: "purgeAccountCredentials", fault: "the disk is full" },
    { how: "purgeAccountCredentials", fault: "the drive is away" },
  ] as const)("stays signed out after $how while $fault", async ({ how, fault }) => {
    const { root, store, vault, linear, start, service, signOut } = await signedInFromAccount(async () => okResponse({ access_token: "at_2", expires_in: 86399 }));
    let repair = () => fs.renameSync(`${root}-away`, root);
    // No read follows this sign-in, so the sign-out must know by itself what it replaces.
    if (how === "clearToken") service.setOAuthToken({ accessToken: "at_own", refreshToken: "rt_own", expiresAt: new Date(Date.now() - 60_000).toISOString() });
    if (fault === "the drive is away") {
      fs.renameSync(root, `${root}-away`);
      expect(start().getToken()).toBeNull();
    } else {
      const writes = (["setSync", "deleteSync"] as const).map((write) => vi.spyOn(store, write).mockImplementation(() => {
        throw new Error("ENOSPC: no space left on device");
      }));
      repair = () => writes.forEach((write) => write.mockRestore());
    }
    // The person sees that a disconnect is not saved. An account sign-out goes on.
    if (how === "purgeAccountCredentials" && fault === "the drive is away") signOut(how);
    else expect(() => signOut(how)).toThrow(fault === "the disk is full" ? "ENOSPC" : "isn't there");
    await service.ensureFreshToken();
    expect([service.getToken(), service.getRefreshToken(), service.getStatus().tokenStored]).toEqual([null, null, false]);
    expect(() => service.setToken("lin_early")).toThrow(fault === "the disk is full" ? "ENOSPC" : "isn't there");
    // Nothing made the folder of the missing drive again, and a disconnect reaches the account.
    expect(fs.existsSync(root)).toBe(fault === "the disk is full");
    expect(vault.remove).toHaveBeenCalledTimes(how === "clearToken" ? 1 : 0);

    repair();
    // A plain read saves it: a signed-out project sends Linear no request.
    expect(service.getToken()).toBeNull();
    expect([start().getToken(), start().getRefreshToken()]).toEqual([null, null]);
    service.setToken("lin_new");
    expect([service.getToken(), start().getToken()]).toEqual(["lin_new", "lin_new"]);
    expect(linear).not.toHaveBeenCalled();
  });

  it.each([
    { how: "clearToken", during: "the account sync" },
    { how: "clearToken", during: "the wait for another computer's renewal" },
    { how: "clearToken", during: "the exchange" },
    { how: "clearToken", during: "the publish" },
    { how: "purgeAccountCredentials", during: "the exchange" },
    { how: "purgeAccountCredentials", during: "the exchange, with the drive away" },
    { how: "account switch", during: "the exchange, with the drive away" },
  ] as const)("a $how during $during stays", async ({ how, during }) => {
    const signOut = () => {
      if (how !== "account switch") return project.signOut(how);
      project.account.userId = "account-b";
      project.service.purgeAccountCredentials();
    };
    const project = await signedInFromAccount(async () => {
      if (during === "the exchange, with the drive away") fs.renameSync(project.root, `${project.root}-away`);
      if (during.startsWith("the exchange")) signOut();
      return okResponse({ access_token: "at_2", refresh_token: "rt_2", expires_in: 86399 });
    });
    const { root, vault, linear, connection, start, service } = project;
    if (during === "the wait for another computer's renewal") {
      vault.list.mockResolvedValue({ ok: true, value: [linearVaultItem("other-device", new Date().toISOString())] } as never);
      vault.get.mockResolvedValueOnce(connection as never).mockImplementationOnce(async () => {
        signOut();
        return { ok: true, value: linearVaultConnection({ token: "at_2", authMode: "oauth", refreshToken: "rt_2", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }) } as never;
      });
    }
    if (during === "the account sync") {
      vault.get.mockImplementation(async () => {
        signOut();
        return connection as never;
      });
    }
    if (during === "the publish") {
      vault.set.mockImplementation(async () => {
        signOut();
        return { ok: false, message: "offline" } as never;
      });
    }
    if (during === "the account sync") await service.hydrateFromVault();
    // The renewal of a connection that is gone ends without an error, also while the drive is away.
    else await service.ensureFreshToken();
    expect(service.getToken()).toBeNull();
    if (during === "the exchange, with the drive away") fs.renameSync(`${root}-away`, root);
    expect([service.getToken(), start().getToken()]).toEqual([null, null]);
    expect(linear).toHaveBeenCalledTimes(during.startsWith("the exchange") || during === "the publish" ? 1 : 0);
    // No second try after the sign-out, and nothing for the next account.
    expect(vault.set).toHaveBeenCalledTimes(during === "the publish" ? 1 : 0);
  });

  it("a moment without an account or a drive loses no removal, no shared grant and no connection", async () => {
    const { root, vault, account, linear, connection, start, service } = await signedInFromAccount(async () => okResponse({ access_token: "at_2", refresh_token: "rt_2", expires_in: 86399 }));
    vault.get.mockImplementationOnce(async () => {
      account.userId = null;
      return connection as never;
    });
    await service.ensureFreshToken();
    expect(linear).not.toHaveBeenCalled();
    account.userId = "account-a";
    await service.ensureFreshToken();
    expect([service.getToken(), linear.mock.calls.length, vault.set.mock.calls.length]).toEqual(["at_2", 1, 1]);

    // An empty answer while the drive is away does not stay after it is back.
    const opened = start();
    fs.renameSync(root, `${root}-away`);
    expect(opened.getToken()).toBeNull();
    fs.renameSync(`${root}-away`, root);
    expect(opened.getToken()).toBe("at_2");

    vi.useFakeTimers({ now: Date.parse("2026-12-25T00:00:00.000Z") });
    vault.remove.mockResolvedValue({ ok: false, message: "offline" } as never);
    service.clearToken();
    await service.hydrateFromVault();
    expect(service.getToken()).toBeNull();
    account.userId = null;
    await vi.advanceTimersByTimeAsync(5_000);
    account.userId = "account-a";
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vault.remove).toHaveBeenCalledTimes(2);

    // Each try failed, so the next sync tries again. It keeps a connection that another computer saved later.
    vault.list.mockResolvedValue({ ok: true, value: [{ ...linearVaultItem("this-device"), revision: "r1" }] } as never);
    await Promise.all([service.hydrateFromVault(), service.hydrateFromVault()]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([service.getToken(), vault.remove.mock.calls.length]).toEqual([null, 5]);
    expect(vault.remove).toHaveBeenLastCalledWith(LINEAR_REPO_SCOPE, "integration", "linear", { expectedAccountUserId: "account-a", expectedRevision: "r1" });
    vault.list.mockResolvedValue({ ok: true, value: [linearVaultItem("other-device", "2026-12-26T00:00:00.000Z")] } as never);
    await service.hydrateFromVault();
    expect([service.getToken(), vault.remove.mock.calls.length]).toEqual(["at_1", 5]);
  });

  it("does not refresh a Linear grant owned by another machine, also after the DAEX session expired", async () => {
    const fetchImpl = vi.fn(async () => okResponse({ access_token: "at_stolen" }));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-refresh-owner-"));
    withGitRemote(root);
    const expiresAt = new Date(Date.now() + 30_000).toISOString();
    const vault = createVaultMock();
    const account = { userId: "account-a" as string | null };
    vault.list.mockResolvedValue({ ok: true, value: [linearVaultItem("other-device", new Date().toISOString())] } as never);
    vault.get.mockResolvedValue({
      ok: true,
      value: linearVaultConnection({ token: "at_old", authMode: "oauth", refreshToken: "rt_old", expiresAt }),
    } as never);
    const service = createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger: createLogger(),
      credentialStore: new MemoryCredentialStore(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      getAccountVault: () => vault as never,
      getAccountUserId: () => account.userId,
      getDeviceId: () => "this-device",
    });
    service.setOAuthToken({
      accessToken: "at_old",
      refreshToken: "rt_old",
      expiresAt,
    });

    await service.ensureFreshToken();
    account.userId = null;
    await service.ensureFreshToken({ force: true });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(service.getToken()).toBe("at_old");
  });

  it("clears the connection when the refresh token is rejected (invalid_grant)", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid_grant" }),
    }));
    const service = makeService(fetchImpl);
    service.setOAuthToken({
      accessToken: "at_old",
      refreshToken: "rt_dead",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    await service.ensureFreshToken();

    expect(service.getToken()).toBeNull();
    expect(service.getStatus().tokenStored).toBe(false);
  });

  it("keeps the connection when invalid_grant follows a concurrent refresh rotation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-linear-refresh-race-"));
    const store = new MemoryCredentialStore();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("refresh_token=rt_old")) {
        store.setSync("linear.token.v1", "at_from_peer");
        store.setSync("linear.authMode.v1", "oauth");
        store.setSync("linear.refreshToken.v1", "rt_new");
        store.setSync(
          "linear.tokenExpiresAt.v1",
          new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        );
        return {
          ok: false,
          status: 400,
          json: async () => ({ error: "invalid_grant" }),
        };
      }
      return okResponse({ access_token: "at", refresh_token: "rt", expires_in: 86399 });
    });
    const service = createLinearCredentialService({
      adeDir: path.join(root, ".ade"),
      logger: createLogger(),
      credentialStore: store,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    service.setOAuthToken({
      accessToken: "at_old",
      refreshToken: "rt_old",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    await service.ensureFreshToken();

    expect(service.getToken()).toBe("at_from_peer");
    expect(service.getStatus()).toMatchObject({
      tokenStored: true,
      authMode: "oauth",
      refreshTokenStored: true,
    });
  });

  it("does not keep a forced-refresh invalid_grant just because the recorded expiry is fresh", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: "invalid_grant" }),
    }));
    const service = makeService(fetchImpl);
    service.setOAuthToken({
      accessToken: "at_rejected",
      refreshToken: "rt_dead",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });

    await service.ensureFreshToken({ force: true });

    expect(service.getToken()).toBeNull();
    expect(service.getStatus().tokenStored).toBe(false);
  });

  it("keeps the existing token on a transient refresh failure", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({}),
    }));
    const service = makeService(fetchImpl);
    service.setOAuthToken({
      accessToken: "at_keep",
      refreshToken: "rt",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    await service.ensureFreshToken();

    expect(service.getToken()).toBe("at_keep");
    expect(service.getStatus().tokenStored).toBe(true);
  });
});

const NOW = Date.parse("2026-05-29T12:00:00.000Z");

function okResponse(payload: unknown) {
  return { ok: true, status: 200, json: async () => payload } as unknown as Response;
}
function errResponse(status: number, payload: unknown) {
  return { ok: false, status, json: async () => payload } as unknown as Response;
}

describe("refreshLinearOAuthAccessToken", () => {
  const base = { refreshToken: "rt_old", clientId: "client-123" };

  it("exchanges the refresh token, rotates it, and computes the new expiry", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      okResponse({ access_token: "at_new", refresh_token: "rt_new", expires_in: 86399 }),
    );
    const result = await refreshLinearOAuthAccessToken({ ...base, fetchImpl: fetchImpl as unknown as typeof fetch, nowMs: NOW });

    expect(result).toEqual({
      ok: true,
      accessToken: "at_new",
      refreshToken: "rt_new",
      expiresAt: new Date(NOW + 86399 * 1000).toISOString(),
    });
    const call = fetchImpl.mock.calls[0];
    expect(call[0]).toBe(LINEAR_OAUTH_TOKEN_URL);
    const body = String(call[1]?.body ?? "");
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain("refresh_token=rt_old");
    expect(body).toContain("client_id=client-123");
    expect(body).not.toContain("client_secret");
  });

  it("includes client_secret only for a confidential client", async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) =>
      okResponse({ access_token: "at", expires_in: 100 }),
    );
    await refreshLinearOAuthAccessToken({ ...base, clientSecret: "shh", fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(String(fetchImpl.mock.calls[0][1]?.body ?? "")).toContain("client_secret=shh");
  });

  it("flags invalid_grant as a dead refresh token (caller should reconnect)", async () => {
    const fetchImpl = vi.fn(async () => errResponse(400, { error: "invalid_grant", error_description: "expired" }));
    const result = await refreshLinearOAuthAccessToken({ ...base, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result).toMatchObject({ ok: false, invalidGrant: true, status: 400, message: "expired" });
  });

  it("treats 5xx and network errors as transient, not invalid_grant", async () => {
    const five = vi.fn(async () => errResponse(503, {}));
    expect(await refreshLinearOAuthAccessToken({ ...base, fetchImpl: five as unknown as typeof fetch }))
      .toMatchObject({ ok: false, invalidGrant: false, status: 503 });

    const net = vi.fn(async () => { throw new Error("ECONNRESET"); });
    expect(await refreshLinearOAuthAccessToken({ ...base, fetchImpl: net as unknown as typeof fetch }))
      .toMatchObject({ ok: false, invalidGrant: false, status: 0, message: "ECONNRESET" });
  });

});
