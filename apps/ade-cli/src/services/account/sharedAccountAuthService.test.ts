import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import { ACCOUNT_SESSION_CREDENTIAL_KEY, createAccountAuthService, type AccountAuthService } from "./accountAuthService";
import { ACCOUNT_SESSION_ROTATION_JOURNAL_KEY } from "./accountSessionRotationJournal";
import { createUnsavedSessionSpare } from "./accountUnsavedSession";
import {
  DEFAULT_ADE_CLERK_ISSUER,
  DEFAULT_ADE_CLERK_JWKS_URL,
  DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
  DEFAULT_ADE_ACCOUNT_DIRECTORY_URL,
  DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
  DEVELOPMENT_ADE_CLERK_ISSUER,
  DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
} from "../../../../desktop/src/shared/accountDirectory";
import {
  getSharedAccountAttestationConfig,
  getSharedAccountAuthService,
  getSharedAccountDirectoryBaseUrl,
  registerAccountConfigProjectRoot,
  resolveAccountOAuthConfig,
  resolveOfficialAccountDirectoryBaseUrl,
  setAccountConfigRootSkip,
} from "./sharedAccountAuthService";
import { expectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import { WEB_CLIENT_BASE_URL } from "../../../../desktop/src/shared/webClientUrl";

const tempPaths: string[] = [];
const activeServices: AccountAuthService[] = [];

/** A project whose secrets are still in the old per-project store (read before the move). */
function makeProjectRoot(secrets: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-shared-account-"));
  tempPaths.push(root);
  const dir = path.join(root, ".ade", "secrets");
  fs.mkdirSync(dir, { recursive: true });
  const credentialsPath = path.join(dir, "project-secrets.v1.enc");
  const store = new EncryptedFileCredentialStore({ credentialsPath, machineKeyPath: path.join(dir, ".project-secrets-key"), lockPath: `${credentialsPath}.lock` });
  store.updateSync((values) => {
    const entries: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(secrets)) {
      values[`secret:${name}`] = value;
      entries[name] = { createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", valueLength: value.length, storage: "device" };
    }
    values.__ade_project_secrets_index_v1 = JSON.stringify({ version: 1, entries });
  });
  return root;
}

function uniqueSecretsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-shared-account-store-"));
  tempPaths.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const service of activeServices.splice(0)) service.dispose();
  for (const target of tempPaths.splice(0)) fs.rmSync(target, { recursive: true, force: true });
});

describe("getSharedAccountAuthService resolves CLERK OAuth config as an atomic pair", () => {
  it("exposes the project-aware issuer resolver shared by desktop and publisher", () => {
    const developmentRoot = makeProjectRoot({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });

    expect(resolveAccountOAuthConfig({
      env: {} as NodeJS.ProcessEnv,
      projectRoots: [developmentRoot],
    })).toEqual({
      issuer: DEVELOPMENT_ADE_CLERK_ISSUER,
      clientId: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
  });

  it("keeps an unconfigured active project on production despite an inactive development project", () => {
    const activeRoot = makeProjectRoot({});
    const inactiveDevelopmentRoot = makeProjectRoot({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });

    expect(resolveOfficialAccountDirectoryBaseUrl({
      env: {} as NodeJS.ProcessEnv,
      projectRoots: [activeRoot],
    })).toBe(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL);
    expect(resolveOfficialAccountDirectoryBaseUrl({
      env: {} as NodeJS.ProcessEnv,
      projectRoots: [inactiveDevelopmentRoot],
    })).toBe(DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL);
  });

  it("uses ADE production when no project or environment override exists", async () => {
    const service = getSharedAccountAuthService({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {} as NodeJS.ProcessEnv,
    });
    activeServices.push(service);

    const start = await service.startLogin();
    // ADE production signs in on ADE Web's page, which goes on to Clerk.
    const signInPage = new URL(start.authorizeUrl);
    expect(signInPage.origin + signInPage.pathname).toBe(`${WEB_CLIENT_BASE_URL}/sign-in`);
    const authorizeUrl = new URL(signInPage.searchParams.get("continue") ?? "");
    expect(authorizeUrl.origin).toBe(DEFAULT_ADE_CLERK_ISSUER);
    expect(authorizeUrl.searchParams.get("client_id")).toBe(
      DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    );
  });

  it("routes a development Clerk project through the isolated development device bridge", async () => {
    const developmentRoot = makeProjectRoot({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      requests.push(String(input));
      return new Response(JSON.stringify({
        device_code: "device-code",
        user_code: "ABCD-EFGH",
        verification_uri: `${DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL}/device`,
        verification_uri_complete: `${DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL}/device?user_code=ABCD-EFGH`,
        expires_in: 600,
        interval: 5,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }));
    const service = getSharedAccountAuthService({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [developmentRoot],
      env: {} as NodeJS.ProcessEnv,
    });
    activeServices.push(service);

    await service.startDeviceLogin();

    expect(requests).toEqual([`${DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL}/device/code`]);
  });

  it("reports a sign-in it could not save as failed, not as signed in", async () => {
    // Reports success and keeps nothing: only reading it back can tell.
    const save = vi.spyOn(EncryptedFileCredentialStore.prototype, "setSync").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => Response.json(String(input).endsWith("/device/code")
      ? { device_code: "device-code", user_code: "ABCD-EFGH", verification_uri: `${DEFAULT_ADE_ACCOUNT_DIRECTORY_URL}/device`, expires_in: 600, interval: 5 }
      : {
          access_token: `e30.${Buffer.from(JSON.stringify({ sub: "device-user" })).toString("base64url")}.x`,
          refresh_token: "device-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
          pairing_grant: "grant",
        })));
    const service = getSharedAccountAuthService({ secretsDir: uniqueSecretsDir(), projectRoots: () => [], env: {} as NodeJS.ProcessEnv });
    activeServices.push(service);
    const onSignedIn = vi.fn();
    service.onSignedIn(onSignedIn);

    try {
      const { sessionId } = await service.startDeviceLogin();
      await expect(service.pollDeviceLogin(sessionId)).resolves.toMatchObject({
        status: "error",
        message: expect.stringContaining("could not save your sign-in"),
        authStatus: { signedIn: false },
      });
      expect(save).toHaveBeenCalled();
      expect(onSignedIn).not.toHaveBeenCalled();
      expect(service.consumePairingGrant()).toBeNull();
    } finally {
      save.mockRestore();
    }
  });

  it("keeps a newer unsaved sign-in when an older one is dropped", () => {
    const spare = createUnsavedSessionSpare(new EncryptedFileCredentialStore({ secretsDir: uniqueSecretsDir() }));
    const sessionRaw = JSON.stringify({ refreshToken: "refresh-2" });
    spare.keep(sessionRaw, ["stored", "refresh-1"]);
    spare.drop("refresh-1");
    expect(spare.read("refresh-1")).toEqual({ sessionRaw, replaces: ["stored", "refresh-1"] });
    expect(spare.read("refresh-2")).toBeNull();
    spare.drop("refresh-2");
    expect(spare.read("refresh-1")).toBeNull();
  });

  // Two processes on one computer, each with its own access to the shared file. Only the newest refresh token works.
  const twoProcesses = () => {
    const secretsDir = uniqueSecretsDir();
    const openFile = () => new EncryptedFileCredentialStore({ secretsDir });
    const openSpare = () => new EncryptedFileCredentialStore({ secretsDir, credentialsPath: path.join(secretsDir, "spare.enc"), cacheSettledReads: false });
    const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    openFile().setSync(ACCOUNT_SESSION_CREDENTIAL_KEY, JSON.stringify({
      accessToken: jwt({ sub: "user", exp: 1 }), refreshToken: "refresh-old", userId: "user",
      expiresAt: "2026-07-14T11:00:00.000Z", obtainedAt: "2026-07-14T10:00:00.000Z",
    }));
    const clock = { nowMs: Date.parse("2026-07-14T12:00:00.000Z") };
    const sent: (string | null)[] = [];
    const during: { keepsToken?: boolean; exchange?: (token: string | null) => Promise<void>; userinfo?: () => Promise<Record<string, unknown>> } = {};
    const fetchImpl = async (input: string, init?: RequestInit) => {
      if (input.endsWith("/oauth/userinfo")) return Response.json(await during.userinfo?.() ?? {});
      const token = new URLSearchParams(String(init?.body)).get("refresh_token");
      const jti = `refresh-${sent.push(token)}`;
      const refresh_token = during.keepsToken ? token : jti;
      await during.exchange?.(token);
      const access_token = jwt({ sub: "user", exp: Math.floor(clock.nowMs / 1000) + 3_600, jti });
      return Response.json({ access_token, refresh_token, expires_in: 3_600 });
    };
    const start = (pid: number, refusing: { on: boolean }) => {
      const credentialStore = openFile();
      const { updateKeySync } = credentialStore;
      credentialStore.updateKeySync = (key, mutator) => {
        if (refusing.on && key === ACCOUNT_SESSION_CREDENTIAL_KEY) throw new Error("another program holds the file");
        updateKeySync.call(credentialStore, key, mutator);
      };
      const service = createAccountAuthService({
        credentialStore,
        unsavedSessionSpare: createUnsavedSessionSpare(openSpare()),
        getOAuthConfig: () => ({ issuer: "https://clerk.example.test", clientId: "client-public" }),
        fetchImpl,
        refreshRotationWaitMs: 0,
        now: () => clock.nowMs,
        pid,
        pidAlive: () => true,
      });
      activeServices.push(service);
      return service;
    };
    const stored = (key = ACCOUNT_SESSION_CREDENTIAL_KEY) => JSON.parse(openFile().getSync(key) ?? "null") as Record<string, unknown> | null;
    const unsaved = () => openSpare().getSync("account.unsaved-session.v1");
    // As v1.2.153-beta.5 keeps it: named by the hash of the stored text.
    const setUnsavedInOldFormat = () => openSpare().setSync("account.unsaved-session.v1", JSON.stringify({
      ...JSON.parse(unsaved()!),
      replaces: createHash("sha256").update(openFile().getSync(ACCOUNT_SESSION_CREDENTIAL_KEY)!, "utf8").digest("hex"),
    }));
    const setStored = (patch: Record<string, unknown>) =>
      openFile().setSync(ACCOUNT_SESSION_CREDENTIAL_KEY, JSON.stringify({ ...stored(), ...patch }));
    return { clock, sent, during, start, stored, setStored, unsaved, setUnsavedInOldFormat };
  };

  it.each([
    {
      name: "both hold one that is not saved",
      run: async ({ clock, start, stored }: ReturnType<typeof twoProcesses>) => {
        const [firstRefusing, secondRefusing] = [{ on: true }, { on: true }];
        const [first, second] = [start(101, firstRefusing), start(102, secondRefusing)];
        await first.getAccessToken();
        // The second process takes "refresh-1" from the spare file and uses it up.
        clock.nowMs += 150_000;
        await second.getAccessToken({ forceRefresh: true });
        firstRefusing.on = false;
        await first.getAccessToken();
        await vi.waitFor(() => expect(stored()).toMatchObject({ refreshToken: "refresh-1" }));
        // What the second process began is still marked as begun.
        expect(stored(ACCOUNT_SESSION_ROTATION_JOURNAL_KEY)).toMatchObject({ pid: 102 });
        secondRefusing.on = false;
        clock.nowMs += 15_000;
        await second.getAccessToken();
        return {};
      },
    },
    {
      name: "one writes the profile while the other refreshes",
      run: async ({ sent, during, start }: ReturnType<typeof twoProcesses>) => {
        const [first, second] = [start(101, { on: false }), start(102, { on: false })];
        let refreshed: Promise<string> | null = null;
        let profileIsWritten!: () => void;
        const profileWritten = new Promise<void>((resolve) => { profileIsWritten = resolve; });
        during.exchange = async (token) => { if (token === "refresh-1") await profileWritten; };
        during.userinfo = async () => {
          during.userinfo = undefined;
          refreshed = second.getAccessToken({ forceRefresh: true });
          await vi.waitFor(() => expect(sent).toContain("refresh-1"));
          return { sub: "user", picture: "https://img.example.test/new.png" };
        };
        await first.getAccessToken();
        profileIsWritten();
        await refreshed;
        return { imageUrl: "https://img.example.test/new.png" };
      },
    },
    {
      name: "the clock went back and the provider keeps the refresh token",
      run: async ({ clock, during, start }: ReturnType<typeof twoProcesses>) => {
        await start(101, { on: false }).getAccessToken();
        clock.nowMs -= 7_200_000;
        during.keepsToken = true;
        await start(102, { on: false }).getAccessToken({ forceRefresh: true });
        return { refreshToken: "refresh-1", obtainedAt: new Date(clock.nowMs).toISOString() };
      },
    },
    {
      name: "one had the used-up token refused while the other could not save",
      run: async ({ clock, start, setStored }: ReturnType<typeof twoProcesses>) => {
        await start(101, { on: true }).getAccessToken();
        setStored({ rejectedAt: new Date(clock.nowMs).toISOString() });
        clock.nowMs += 3_600_000;
        await start(102, { on: false }).getAccessToken();
        return {};
      },
    },
    {
      name: "an older build kept one that is not saved",
      run: async ({ clock, start, setUnsavedInOldFormat }: ReturnType<typeof twoProcesses>) => {
        await start(101, { on: true }).getAccessToken();
        setUnsavedInOldFormat();
        clock.nowMs += 3_600_000;
        await start(102, { on: false }).getAccessToken();
        return {};
      },
    },
    {
      name: "an old refresh answers after a new sign-in",
      secondToken: "refresh-new",
      run: async ({ clock, during, start, setStored }: ReturnType<typeof twoProcesses>) => {
        const refusing = { on: true };
        const [first, second] = [start(101, { on: false }), start(102, refusing)];
        during.exchange = async () => {
          during.exchange = undefined;
          setStored({ refreshToken: "refresh-new" });
          clock.nowMs += 150_000;
          await second.getAccessToken();
        };
        await first.getAccessToken();
        // It took the newer one from the spare file, and saves it now.
        await first.getAccessToken();
        refusing.on = false;
        clock.nowMs += 15_000;
        await second.getAccessToken();
        return {};
      },
    },
  ])("keeps the newest sign-in of two processes when $name", async ({ run, secondToken = "refresh-1" }) => {
    const processes = twoProcesses();
    const profile = await run(processes);
    await vi.waitFor(() => expect(processes.stored()).toMatchObject({ refreshToken: "refresh-2", ...profile }));
    expect(processes.sent).toEqual(["refresh-old", secondToken]);
    expect(processes.unsaved()).toBeNull();
    expect(processes.stored(ACCOUNT_SESSION_ROTATION_JOURNAL_KEY)).toBeNull();
  });

  it("does not combine an issuer from one project with a clientId from another", async () => {
    const issuerRoot = makeProjectRoot({ CLERK_ISSUER: "https://issuer-a.example.test" });
    const clientRoot = makeProjectRoot({ CLERK_OAUTH_CLIENT_ID: "client-from-b" });
    const service = getSharedAccountAuthService({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [issuerRoot, clientRoot],
      env: {} as NodeJS.ProcessEnv,
    });
    activeServices.push(service);

    // The first root yields only an issuer; its clientId half must come from that
    // same root or env — never cross-mixed from clientRoot. With no env fallback
    // the pair is incomplete, so login is reported unconfigured rather than
    // silently pairing issuer-a with client-from-b.
    await expect(service.startLogin()).rejects.toThrow(/not configured/i);
  });

  it("fills the missing half of the winning root's pair from env", async () => {
    const issuerRoot = makeProjectRoot({ CLERK_ISSUER: "https://issuer-a.example.test" });
    const service = getSharedAccountAuthService({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [issuerRoot],
      env: { CLERK_OAUTH_CLIENT_ID: "client-from-env" } as NodeJS.ProcessEnv,
    });
    activeServices.push(service);

    const start = await service.startLogin();
    const authorizeUrl = new URL(start.authorizeUrl);
    expect(authorizeUrl.origin).toBe("https://issuer-a.example.test");
    expect(authorizeUrl.searchParams.get("client_id")).toBe("client-from-env");
  });

  it("prioritizes the invoking project root over a project registered earlier", async () => {
    const otherRoot = makeProjectRoot({
      CLERK_ISSUER: "https://other.example.test",
      CLERK_OAUTH_CLIENT_ID: "other-client",
    });
    const invokingRoot = makeProjectRoot({
      CLERK_ISSUER: "https://invoking.example.test",
      CLERK_OAUTH_CLIENT_ID: "invoking-client",
    });
    const secretsDir = uniqueSecretsDir();
    // `other` is registered first (as registerAccountProjects would for the
    // machine's registered projects); `ade login` then prioritizes its invoking
    // root so that project's Clerk app wins, not `other`'s.
    registerAccountConfigProjectRoot(otherRoot, secretsDir);
    registerAccountConfigProjectRoot(invokingRoot, secretsDir, { prioritize: true });
    const service = getSharedAccountAuthService({
      secretsDir,
      projectRoots: () => [],
      env: {} as NodeJS.ProcessEnv,
    });
    activeServices.push(service);

    const start = await service.startLogin();
    const authorizeUrl = new URL(start.authorizeUrl);
    expect(authorizeUrl.origin).toBe("https://invoking.example.test");
    expect(authorizeUrl.searchParams.get("client_id")).toBe("invoking-client");
  });

  it("atomically replaces project and environment development pairs when packaged", () => {
    const developmentRoot = makeProjectRoot({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
    const packagedDevelopmentEnv = {
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv;
    const productionConfig = {
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      clientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    };

    expect(resolveAccountOAuthConfig({
      env: { ADE_RUNTIME_PACKAGED: "1" } as NodeJS.ProcessEnv,
      projectRoots: [developmentRoot],
    })).toEqual(productionConfig);
    expect(resolveAccountOAuthConfig({
      env: packagedDevelopmentEnv,
      projectRoots: [],
    })).toEqual(productionConfig);
    expect(resolveAccountOAuthConfig({
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: "https://another.clerk.accounts.dev",
        CLERK_OAUTH_CLIENT_ID: "another-development-client",
      } as NodeJS.ProcessEnv,
      projectRoots: [],
    })).toEqual(productionConfig);
  });

  it("honors non-packaged, escape-hatch, and custom production overrides", () => {
    const developmentConfig = {
      issuer: DEVELOPMENT_ADE_CLERK_ISSUER,
      clientId: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    };
    expect(resolveAccountOAuthConfig({
      env: {
        CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
      projectRoots: [],
    })).toEqual(developmentConfig);
    expect(resolveAccountOAuthConfig({
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        ADE_ALLOW_DEVELOPMENT_CLERK: "1",
        CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
      projectRoots: [],
    })).toEqual(developmentConfig);
    expect(resolveAccountOAuthConfig({
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: "https://clerk.example.com",
        CLERK_OAUTH_CLIENT_ID: "custom-client",
      } as NodeJS.ProcessEnv,
      projectRoots: [],
    })).toEqual({
      issuer: "https://clerk.example.com",
      clientId: "custom-client",
    });
  });

  it("replaces a packaged development OAuth client id behind a custom issuer", () => {
    expect(resolveAccountOAuthConfig({
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: "https://clerk.example.com",
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
      projectRoots: [],
    })).toEqual({
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      clientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
  });
});

describe("account settings of a project refused as too slow to open", () => {
  // The defaults must never stand in for a refused project's own settings: a
  // session refreshed against the wrong issuer is marked signed out.
  it("are answered from their last read, or unavailable, never from the defaults", () => {
    const custom = { CLERK_ISSUER: "https://issuer-a.example.test", CLERK_OAUTH_CLIENT_ID: "client-a" };
    const readBefore = makeProjectRoot(custom);
    const neverRead = makeProjectRoot(custom);
    const refused = new Set<string>();
    setAccountConfigRootSkip((root) => refused.has(root), uniqueSecretsDir());
    try {
      const env = {} as NodeJS.ProcessEnv;
      expect(resolveAccountOAuthConfig({ env, projectRoots: [readBefore] }))
        .toEqual({ issuer: custom.CLERK_ISSUER, clientId: custom.CLERK_OAUTH_CLIENT_ID });

      // A read that fails (the drive hiccups just before the refusal) is not
      // an answer: it must not replace what was read with "none".
      const readFileSync = fs.readFileSync;
      const failing = vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
        if (typeof file === "string" && file.startsWith(readBefore)) {
          throw Object.assign(new Error(`EIO: i/o error, read '${file}'`), { code: "EIO" });
        }
        return (readFileSync as (...args: unknown[]) => unknown)(file, options);
      }) as typeof fs.readFileSync);
      try {
        resolveAccountOAuthConfig({ env, projectRoots: [readBefore] });
      } finally {
        failing.mockRestore();
      }

      refused.add(readBefore);
      refused.add(neverRead);
      // Its folder is not read again: the settings are the ones last read.
      fs.rmSync(readBefore, { recursive: true, force: true });
      expect(resolveAccountOAuthConfig({ env, projectRoots: [readBefore] }))
        .toEqual({ issuer: custom.CLERK_ISSUER, clientId: custom.CLERK_OAUTH_CLIENT_ID });

      // Never read before: unavailable, not ADE's defaults.
      let thrown: unknown = null;
      try {
        resolveAccountOAuthConfig({ env, projectRoots: [neverRead] });
      } catch (error) {
        thrown = error;
      }
      expect(expectedErrorKind(thrown)).toBe("environment");
    } finally {
      setAccountConfigRootSkip(() => false, uniqueSecretsDir());
    }
  });
});

describe("getSharedAccountAttestationConfig", () => {
  it("uses the complete ADE production verifier when there are no overrides", () => {
    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {} as NodeJS.ProcessEnv,
    })).toEqual({
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      jwksUrl: DEFAULT_ADE_CLERK_JWKS_URL,
      oauthClientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
  });

  it("resolves issuer, JWKS URL, and OAuth client id from one winning project", () => {
    const issuerRoot = makeProjectRoot({ CLERK_ISSUER: "https://issuer-a.example.test" });
    const otherRoot = makeProjectRoot({
      CLERK_JWKS_URL: "https://wrong-project.example.test/jwks",
      CLERK_OAUTH_CLIENT_ID: "wrong-project-client",
    });

    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [issuerRoot, otherRoot],
      env: {
        CLERK_JWKS_URL: "https://env.example.test/jwks",
        CLERK_OAUTH_CLIENT_ID: "env-client",
      } as NodeJS.ProcessEnv,
    })).toEqual({
      issuer: "https://issuer-a.example.test",
      jwksUrl: "https://env.example.test/jwks",
      oauthClientId: "env-client",
    });
  });

  it("atomically replaces packaged development issuers and JWKS URLs", () => {
    const developmentRoot = makeProjectRoot({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_JWKS_URL: `${DEVELOPMENT_ADE_CLERK_ISSUER}/.well-known/jwks.json`,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
    const productionConfig = {
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      jwksUrl: DEFAULT_ADE_CLERK_JWKS_URL,
      oauthClientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    };

    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [developmentRoot],
      env: { ADE_RUNTIME_PACKAGED: "1" } as NodeJS.ProcessEnv,
    })).toEqual(productionConfig);
    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: "https://clerk.example.com",
        CLERK_JWKS_URL: "https://another.clerk.accounts.dev/.well-known/jwks.json",
        CLERK_OAUTH_CLIENT_ID: "custom-client",
      } as NodeJS.ProcessEnv,
    })).toEqual(productionConfig);
    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
        CLERK_JWKS_URL: `${DEVELOPMENT_ADE_CLERK_ISSUER}/.well-known/jwks.json`,
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
    })).toEqual(productionConfig);
    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: "https://clerk.example.com",
        CLERK_JWKS_URL: "https://clerk.example.com/.well-known/jwks.json",
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
    })).toEqual(productionConfig);
  });

  it("honors non-packaged, escape-hatch, and custom production verifiers", () => {
    const developmentJwksUrl =
      `${DEVELOPMENT_ADE_CLERK_ISSUER}/.well-known/jwks.json`;
    const developmentConfig = {
      issuer: DEVELOPMENT_ADE_CLERK_ISSUER,
      jwksUrl: developmentJwksUrl,
      oauthClientId: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    };

    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
        CLERK_JWKS_URL: developmentJwksUrl,
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
    })).toEqual(developmentConfig);
    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        ADE_ALLOW_DEVELOPMENT_CLERK: "1",
        CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
        CLERK_JWKS_URL: developmentJwksUrl,
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
    })).toEqual(developmentConfig);
    expect(getSharedAccountAttestationConfig({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        CLERK_ISSUER: "https://clerk.example.com",
        CLERK_JWKS_URL: "https://clerk.example.com/.well-known/jwks.json",
        CLERK_OAUTH_CLIENT_ID: "custom-client",
      } as NodeJS.ProcessEnv,
    })).toEqual({
      issuer: "https://clerk.example.com",
      jwksUrl: "https://clerk.example.com/.well-known/jwks.json",
      oauthClientId: "custom-client",
    });
  });
});

describe("getSharedAccountDirectoryBaseUrl", () => {
  it("uses the prioritized project's account directory secret for every account surface", () => {
    const otherRoot = makeProjectRoot({
      ADE_ACCOUNT_DIRECTORY_URL: "https://other-directory.example.test",
    });
    const invokingRoot = makeProjectRoot({
      ADE_ACCOUNT_DIRECTORY_URL: "https://invoking-directory.example.test",
    });
    const secretsDir = uniqueSecretsDir();
    registerAccountConfigProjectRoot(otherRoot, secretsDir);
    registerAccountConfigProjectRoot(invokingRoot, secretsDir, { prioritize: true });

    expect(getSharedAccountDirectoryBaseUrl({
      secretsDir,
      env: {
        ADE_ACCOUNT_DIRECTORY_URL: "https://environment-directory.example.test",
      } as NodeJS.ProcessEnv,
    })).toBe("https://invoking-directory.example.test");
  });

  it("forces every packaged development directory path to production", () => {
    const developmentRoot = makeProjectRoot({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
    const developmentDirectoryRoot = makeProjectRoot({
      ADE_ACCOUNT_DIRECTORY_URL: DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
    });
    const env = {
      ADE_RUNTIME_PACKAGED: "1",
      ADE_ACCOUNT_DIRECTORY_URL: DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
    } as NodeJS.ProcessEnv;

    expect(getSharedAccountDirectoryBaseUrl({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [developmentRoot],
      env: { ADE_RUNTIME_PACKAGED: "1" } as NodeJS.ProcessEnv,
    })).toBe(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL);
    expect(getSharedAccountDirectoryBaseUrl({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [developmentDirectoryRoot],
      env,
    })).toBe(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL);
    expect(getSharedAccountDirectoryBaseUrl({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env,
    })).toBe(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL);
    expect(getSharedAccountDirectoryBaseUrl({
      secretsDir: uniqueSecretsDir(),
      projectRoots: () => [],
      env: {
        ADE_RUNTIME_PACKAGED: "1",
        ADE_ALLOW_DEVELOPMENT_CLERK: "1",
        ADE_ACCOUNT_DIRECTORY_URL: DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
      } as NodeJS.ProcessEnv,
    })).toBe(DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL);
  });
});
