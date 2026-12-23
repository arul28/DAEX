import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedFileCredentialStore } from "../credentials/credentialStore";
import type { AccountAuthService } from "./accountAuthService";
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
  resolveAccountOAuthConfig,
} from "./sharedAccountAuthService";
import { WEB_CLIENT_BASE_URL } from "../../../../desktop/src/shared/webClientUrl";

const tempPaths: string[] = [];
const activeServices: AccountAuthService[] = [];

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
  it("uses ADE production when no environment override exists", async () => {
    const service = getSharedAccountAuthService({
      secretsDir: uniqueSecretsDir(),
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

  it("routes a development Clerk environment through the isolated development device bridge", async () => {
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
      env: {
        CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
        CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
      } as NodeJS.ProcessEnv,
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
    const service = getSharedAccountAuthService({ secretsDir: uniqueSecretsDir(), env: {} as NodeJS.ProcessEnv });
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
    spare.keep("second refresh", "second stored");
    spare.drop("first stored");
    expect(spare.read("second stored")).toBe("second refresh");
    expect(spare.read("first stored")).toBeNull();
    spare.drop("second stored");
    expect(spare.read("second stored")).toBeNull();
  });

  it("refuses half a pair from the environment", async () => {
    const service = getSharedAccountAuthService({
      secretsDir: uniqueSecretsDir(),
      env: { CLERK_ISSUER: "https://issuer-a.example.test" } as NodeJS.ProcessEnv,
    });
    activeServices.push(service);

    // Never paired with DAEX's own client id: login reports unconfigured.
    await expect(service.startLogin()).rejects.toThrow(/not configured/i);
  });

  it("atomically replaces environment development pairs when packaged", () => {
    const packagedDevelopmentEnv = {
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv;
    const productionConfig = {
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      clientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    };

    expect(resolveAccountOAuthConfig(packagedDevelopmentEnv)).toEqual(productionConfig);
    expect(resolveAccountOAuthConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: "https://another.clerk.accounts.dev",
      CLERK_OAUTH_CLIENT_ID: "another-development-client",
    } as NodeJS.ProcessEnv)).toEqual(productionConfig);
  });

  it("honors non-packaged, escape-hatch, and custom production overrides", () => {
    const developmentConfig = {
      issuer: DEVELOPMENT_ADE_CLERK_ISSUER,
      clientId: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    };
    expect(resolveAccountOAuthConfig({
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual(developmentConfig);
    expect(resolveAccountOAuthConfig({
      ADE_RUNTIME_PACKAGED: "1",
      ADE_ALLOW_DEVELOPMENT_CLERK: "1",
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual(developmentConfig);
    expect(resolveAccountOAuthConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: "https://clerk.example.com",
      CLERK_OAUTH_CLIENT_ID: "custom-client",
    } as NodeJS.ProcessEnv)).toEqual({
      issuer: "https://clerk.example.com",
      clientId: "custom-client",
    });
  });

  it("replaces a packaged development OAuth client id behind a custom issuer", () => {
    expect(resolveAccountOAuthConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: "https://clerk.example.com",
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual({
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      clientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
  });
});

describe("getSharedAccountAttestationConfig", () => {
  it("uses the complete ADE production verifier when there are no overrides", () => {
    expect(getSharedAccountAttestationConfig({} as NodeJS.ProcessEnv)).toEqual({
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      jwksUrl: DEFAULT_ADE_CLERK_JWKS_URL,
      oauthClientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    });
  });

  it("atomically replaces packaged development issuers and JWKS URLs", () => {
    const productionConfig = {
      issuer: DEFAULT_ADE_CLERK_ISSUER,
      jwksUrl: DEFAULT_ADE_CLERK_JWKS_URL,
      oauthClientId: DEFAULT_ADE_CLERK_OAUTH_CLIENT_ID,
    };

    expect(getSharedAccountAttestationConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: "https://clerk.example.com",
      CLERK_JWKS_URL: "https://another.clerk.accounts.dev/.well-known/jwks.json",
      CLERK_OAUTH_CLIENT_ID: "custom-client",
    } as NodeJS.ProcessEnv)).toEqual(productionConfig);
    expect(getSharedAccountAttestationConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_JWKS_URL: `${DEVELOPMENT_ADE_CLERK_ISSUER}/.well-known/jwks.json`,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual(productionConfig);
    expect(getSharedAccountAttestationConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: "https://clerk.example.com",
      CLERK_JWKS_URL: "https://clerk.example.com/.well-known/jwks.json",
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual(productionConfig);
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
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_JWKS_URL: developmentJwksUrl,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual(developmentConfig);
    expect(getSharedAccountAttestationConfig({
      ADE_RUNTIME_PACKAGED: "1",
      ADE_ALLOW_DEVELOPMENT_CLERK: "1",
      CLERK_ISSUER: DEVELOPMENT_ADE_CLERK_ISSUER,
      CLERK_JWKS_URL: developmentJwksUrl,
      CLERK_OAUTH_CLIENT_ID: DEVELOPMENT_ADE_CLERK_OAUTH_CLIENT_ID,
    } as NodeJS.ProcessEnv)).toEqual(developmentConfig);
    expect(getSharedAccountAttestationConfig({
      ADE_RUNTIME_PACKAGED: "1",
      CLERK_ISSUER: "https://clerk.example.com",
      CLERK_JWKS_URL: "https://clerk.example.com/.well-known/jwks.json",
      CLERK_OAUTH_CLIENT_ID: "custom-client",
    } as NodeJS.ProcessEnv)).toEqual({
      issuer: "https://clerk.example.com",
      jwksUrl: "https://clerk.example.com/.well-known/jwks.json",
      oauthClientId: "custom-client",
    });
  });
});

describe("getSharedAccountDirectoryBaseUrl", () => {
  it("sends the account token only to https or this computer", () => {
    const from = (url: string) => getSharedAccountDirectoryBaseUrl({ ADE_ACCOUNT_DIRECTORY_URL: url } as NodeJS.ProcessEnv);
    expect(getSharedAccountDirectoryBaseUrl({} as NodeJS.ProcessEnv)).toBe(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL);
    expect(from("https://directory.example.test/")).toBe("https://directory.example.test");
    expect(from("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    for (const refused of ["http://directory.example.test", "https://user:pass@directory.example.test", "directory.example.test"]) {
      expect(from(refused)).toBeNull();
    }
  });

  it("forces every packaged development directory path to production", () => {
    const env = {
      ADE_RUNTIME_PACKAGED: "1",
      ADE_ACCOUNT_DIRECTORY_URL: DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
    } as NodeJS.ProcessEnv;

    expect(getSharedAccountDirectoryBaseUrl(env)).toBe(DEFAULT_ADE_ACCOUNT_DIRECTORY_URL);
    expect(getSharedAccountDirectoryBaseUrl({
      ADE_RUNTIME_PACKAGED: "1",
      ADE_ALLOW_DEVELOPMENT_CLERK: "1",
      ADE_ACCOUNT_DIRECTORY_URL: DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL,
    } as NodeJS.ProcessEnv)).toBe(DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL);
  });
});
