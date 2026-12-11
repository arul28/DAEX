import crypto, { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  APP_STORE_CONNECT_DEVICE_KEY,
  decodeAppStoreConnectCredential,
  decodeAppStoreConnectVaultBundle,
  resolveAppStoreConnectTeam,
  type AppStoreConnectVaultCredential,
} from "../../../shared/appStoreConnect";
import type { AccountVaultWhereChange } from "../../../shared/types/accountVault";
import type { WhereScope } from "../../../shared/whereScope";
import {
  ascArgsSafeForBearerToken,
  ascChildEnv,
  ascChildEnvWithBearerToken,
  mintAppStoreConnectJwt,
} from "./ascProcess";
import { createAppStoreConnectService, type AppStoreConnectVault } from "./appStoreConnectService";

// A throwaway EC P-256 PKCS#8 key made for this run (never a real Apple key).
const PEM = (generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string).trim();
const ISSUER = "69a6de7f-1234-47e3-e053-5b8c7c11a4d1";
const CONNECT = { keyId: "abcde12345", issuerId: ISSUER.toUpperCase(), privateKeyPem: PEM.replace(/\n/g, "\r\n"), keyName: "AuthKey_ABCDE12345" };

type Row = { value: string | null; withheld?: true; deleted?: boolean; where?: WhereScope; revision?: string };

/** The account vault as this computer sees it, with revisions like the real store. */
function fakeVault() {
  const rows = new Map<string, Row>();
  const whereCalls: AccountVaultWhereChange[] = [];
  const vault: AppStoreConnectVault = {
    get: (_scope, _kind, key) => rows.get(key)?.value ?? null,
    list: () => [...rows.entries()].map(([key, row]) => ({ kind: "integration", key, revision: row.revision, ...(row.withheld ? { withheld: true as const } : {}), ...(row.deleted ? { deleted: true } : {}), ...(row.where ? { where: row.where } : {}) })),
    set: (_scope, _kind, key, value, options) => {
      const current = rows.get(key);
      if (options?.expectedRevision !== undefined && current?.revision !== options.expectedRevision) return false;
      rows.set(key, { ...current, value, deleted: false, revision: `r${Number((current?.revision ?? "r0").slice(1)) + 1}` });
      return true;
    },
    remove: (_scope, _kind, key) => {
      rows.set(key, { value: null, deleted: true });
      return true;
    },
    setWhere: async (_items, change) => {
      whereCalls.push(change);
      return "ok";
    },
  };
  return { vault, rows, whereCalls };
}

function fakeDevice() {
  const values = new Map<string, string>();
  return {
    values,
    store: {
      getSync: (key: string) => values.get(key) ?? null,
      setSync: (key: string, value: string) => void values.set(key, value),
      deleteSync: (key: string) => void values.delete(key),
    },
  };
}

const accepted = async () => ({ ok: true as const });
const refused = async () => ({ ok: false as const, failure: { kind: "rejected" as const, message: "Apple did not accept this key." } });

describe("App Store Connect key", () => {
  it("is stored only after Apple accepts it, in the shape the cloud builder reads, and never moved or overwritten by a check", async () => {
    const { vault, rows } = fakeVault();
    const device = fakeDevice();
    let signedIn = true;
    let asked = 0;
    let check: typeof accepted | typeof refused = accepted;
    let duringCheck: (() => void) | null = null;
    const recorded: string[] = [];
    const service = createAppStoreConnectService({
      vault: () => (signedIn ? vault : null),
      device: () => device.store,
      check: async () => {
        asked += 1;
        duringCheck?.();
        return await check();
      },
      prepare: () => {},
      now: () => new Date("2026-12-11T00:00:00.000Z"),
      record: (action, outcome) => recorded.push(`${action}:${outcome}`),
    });

    // Bad input fails before Apple is asked.
    await expect(service.connect({ ...CONNECT, keyId: "short" })).rejects.toThrow(/Key ID/);
    await expect(service.connect({ ...CONNECT, issuerId: "not-a-uuid" })).rejects.toThrow(/Issuer ID/);
    await expect(service.connect({ ...CONNECT, privateKeyPem: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----" })).rejects.toThrow(/certificate/);
    expect(asked).toBe(0);

    // A key Apple refuses is stored nowhere, signed in or out.
    check = refused;
    await expect(service.connect(CONNECT)).rejects.toThrow("Apple did not accept this key.");
    signedIn = false;
    await expect(service.connect(CONNECT)).rejects.toThrow("Apple did not accept this key.");
    expect(rows.size).toBe(0);
    expect(device.values.size).toBe(0);

    // Signed out: this computer's file. A sign-in during Apple's check saves nothing.
    check = accepted;
    duringCheck = () => { signedIn = true; };
    await expect(service.connect(CONNECT)).rejects.toThrow(/sign-in changed/);
    expect(rows.size + device.values.size).toBe(0);
    duringCheck = null;
    signedIn = false;
    await service.connect(CONNECT);
    expect(service.getStatus()).toMatchObject({ connected: true, storage: "device" });

    // Verify while signed in keeps a key saved here where it is.
    signedIn = true;
    await service.verify();
    expect(rows.size).toBe(0);
    expect(device.values.has(APP_STORE_CONNECT_DEVICE_KEY)).toBe(true);

    // Connect signed in: the account's item, in the cloud builder's shape; the local copy goes.
    await service.connect(CONNECT);
    const raw = rows.get("appstore")?.value ?? null;
    const stored = JSON.parse(raw ?? "{}") as AppStoreConnectVaultCredential;
    expect(Object.keys(stored).sort()).toEqual(["issuerId", "keyId", "keyName", "privateKeyPem", "verifiedAt"]);
    expect(stored).toMatchObject({ keyId: "ABCDE12345", issuerId: ISSUER, keyName: "AuthKey_ABCDE12345", verifiedAt: "2026-12-11T00:00:00.000Z" });
    // CRLF from a Windows paste is normalized; the builder gets one LF PEM.
    expect(stored.privateKeyPem).toBe(`${PEM}\n`);
    expect(decodeAppStoreConnectCredential(raw)?.keyId).toBe("ABCDE12345");
    expect(device.values.has(APP_STORE_CONNECT_DEVICE_KEY)).toBe(false);
    const status = service.getStatus();
    expect(status).toMatchObject({ connected: true, keyId: "ABCDE12345", storage: "account" });
    expect(JSON.stringify(status)).not.toContain(PEM.split("\n")[1]!);

    // Another computer rotates the key while Apple checks the old one: verify refuses.
    duringCheck = () => rows.set("appstore", { ...rows.get("appstore")!, revision: "rotated-elsewhere" });
    await expect(service.verify()).rejects.toThrow(/changed on another computer/);
    duringCheck = null;

    await service.disconnect();
    expect(rows.get("appstore")?.deleted).toBe(true);
    expect(service.getStatus().connected).toBe(false);
    expect(recorded).toContain("connected:completed");
    expect(recorded).toContain("connected:failed");
    expect(recorded).toContain("disconnected:completed");
  });

  it("keeps the key to the computers it is for, and gives asc only this key", async () => {
    const { vault, rows, whereCalls } = fakeVault();
    const device = fakeDevice();
    const service = createAppStoreConnectService({ vault: () => vault, device: () => device.store, check: accepted, prepare: () => {} });

    // Kept off this computer: never a key saved here earlier, and no check.
    device.values.set(APP_STORE_CONNECT_DEVICE_KEY, JSON.stringify({ keyId: "OLDKEY1234", issuerId: ISSUER, privateKeyPem: PEM }));
    rows.set("appstore", { value: null, withheld: true, revision: "r1" });
    expect(service.getStatus()).toMatchObject({ connected: false, offHere: true, keyId: null });
    await expect(service.verify()).rejects.toThrow(/turned off on this computer/i);

    // The account has a key this computer cannot read: not the older local copy either.
    rows.set("appstore", { value: "not json", revision: "r2" });
    expect(service.getStatus()).toMatchObject({ connected: false, keyId: null });

    // Computers: all of them is no restriction; a chosen list goes as is.
    await service.setWhere({ where: { mode: "everywhere", machines: [] } });
    await service.setWhere({ where: { mode: "only", machines: ["studio"] } });
    expect(whereCalls).toEqual([{ where: null }, { where: { mode: "only", machines: ["studio"] } }]);

    // asc gets this key only: inherited profiles, key paths and tokens are dropped.
    const env = ascChildEnv(
      { PATH: "/usr/bin", ASC_PROFILE: "work", ASC_PRIVATE_KEY_PATH: "/tmp/other.p8", ASC_BEARER_TOKEN: "x", ASC_APP_ID: "123" },
      { keyId: "ABCDE12345", issuerId: ISSUER, privateKeyPem: `${PEM}\n` },
      "/tmp/daex-asc-x/config.json",
    );
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      ASC_APP_ID: "123",
      ASC_KEY_TYPE: "team",
      ASC_KEY_ID: "ABCDE12345",
      ASC_ISSUER_ID: ISSUER,
      ASC_PRIVATE_KEY: `${PEM}\n`,
      ASC_CONFIG_PATH: "/tmp/daex-asc-x/config.json",
      ASC_BYPASS_KEYCHAIN: "1",
      DO_NOT_TRACK: "1",
    });
    expect(env.ASC_PROFILE).toBeUndefined();
    expect(env.ASC_PRIVATE_KEY_PATH).toBeUndefined();
    expect(env.ASC_BEARER_TOKEN).toBeUndefined();
  });

  it("supports multiple teams with per-project bindings while preserving legacy single-key top-level vault shape", async () => {
    const { vault, rows } = fakeVault();
    const device = fakeDevice();
    const issuer2 = "44b2ae10-9876-41a2-b109-123456789abc";
    const service = createAppStoreConnectService({
      vault: () => vault,
      device: () => device.store,
      check: async () => ({ ok: true, appsCount: 3 }),
      prepare: () => {},
      now: () => new Date("2026-12-11T00:00:00.000Z"),
    });

    // Legacy single-key entry decodes as 1-team bundle.
    await service.connect({ ...CONNECT, teamName: "Acme Studio" });
    const singleRaw = rows.get("appstore")?.value ?? "";
    expect(JSON.parse(singleRaw)).not.toHaveProperty("teams");
    expect(decodeAppStoreConnectVaultBundle(singleRaw)?.teams).toHaveLength(1);

    // Add a second team and bind it to a specific project.
    const multiStatus = await service.connect({
      keyId: "ZYXWV98765",
      issuerId: issuer2,
      privateKeyPem: PEM,
      keyName: "DAEX",
      teamName: "Client Org",
      addTeam: true,
      projectKey: "repo:github.com/client/app",
    });
    expect(multiStatus.teams).toHaveLength(2);
    expect(multiStatus.keyId).toBe("ABCDE12345");
    expect(multiStatus.projectTeams).toEqual({ "repo:github.com/client/app": issuer2 });

    // Top-level vault fields stay compatible with single-key readers (cloud builder).
    const multiRaw = rows.get("appstore")?.value ?? "";
    expect(decodeAppStoreConnectCredential(multiRaw)?.keyId).toBe("ABCDE12345");
    const bundle = decodeAppStoreConnectVaultBundle(multiRaw)!;
    expect(resolveAppStoreConnectTeam(bundle, { projectKeys: ["repo:github.com/client/app"] }).keyId).toBe("ZYXWV98765");
    expect(resolveAppStoreConnectTeam(bundle, { projectKeys: ["repo:github.com/acme/other"] }).keyId).toBe("ABCDE12345");
    expect(resolveAppStoreConnectTeam(bundle, { teamSelector: "Client Org" }).keyId).toBe("ZYXWV98765");

    // Switching default team updates top-level default; removing team cleans dangling bindings.
    const switched = await service.setDefaultTeam({ teamId: issuer2 });
    expect(switched.keyId).toBe("ZYXWV98765");
    expect(decodeAppStoreConnectCredential(rows.get("appstore")?.value)?.keyId).toBe("ZYXWV98765");

    const afterRemove = await service.removeTeam({ teamId: issuer2 });
    expect(afterRemove.teams).toHaveLength(1);
    expect(afterRemove.keyId).toBe("ABCDE12345");
    expect(afterRemove.projectTeams).toEqual({});
  });

  it("mints verifiable short-lived ES256 JWTs for standard REST commands without exposing the private key", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const pubKey = pair.publicKey;
    const cred: AppStoreConnectVaultCredential = { keyId: "ABCDE12345", issuerId: ISSUER, privateKeyPem: privPem };

    const jwt = mintAppStoreConnectJwt(cred, { nowSec: 1_700_000_000, ttlSec: 600 });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    expect(JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"))).toEqual({
      alg: "ES256",
      kid: "ABCDE12345",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"))).toEqual({
      iss: ISSUER,
      iat: 1_700_000_000,
      exp: 1_700_000_600,
      aud: "appstoreconnect-v1",
    });
    const verified = crypto.verify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`, "utf8"),
      { key: pubKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(parts[2]!, "base64url"),
    );
    expect(verified).toBe(true);

    expect(ascArgsSafeForBearerToken(["apps", "list", "--output", "json"])).toBe(true);
    expect(ascArgsSafeForBearerToken(["builds", "list", "--wait"])).toBe(false);
    expect(ascArgsSafeForBearerToken(["xcode", "archive"])).toBe(false);
    expect(ascArgsSafeForBearerToken(["signing", "sync"])).toBe(false);
    expect(ascArgsSafeForBearerToken(["web", "apps", "create"])).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-asc-bearer-test-"));
    try {
      const env = await ascChildEnvWithBearerToken(
        { PATH: "/usr/bin", ASC_PRIVATE_KEY: "leaked", ASC_PROFILE: "other" },
        cred,
        path.join(dir, "config.json"),
      );
      expect(env.ASC_BEARER_TOKEN_COMMAND).toBeTruthy();
      expect(env.ASC_PRIVATE_KEY).toBeUndefined();
      expect(env.ASC_PROFILE).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
