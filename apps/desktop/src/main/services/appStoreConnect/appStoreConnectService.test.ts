import { spawn } from "node:child_process";
import crypto, { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_PENDING_DEVICE_KEY,
  APP_STORE_CONNECT_TEAMS_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KEY,
  decodeAppStoreConnectCredential,
  decodeAppStoreConnectVaultBundle,
  emptyAppStoreConnectStatus,
  encodeAppStoreConnectCredential,
  encodeAppStoreConnectVaultBundle,
  mergeAppStoreConnectVaultParts,
  resolveAppStoreConnectTeam,
  type AppStoreConnectVaultCredential,
} from "../../../shared/appStoreConnect";
import { thisDesktopOnlyRefusal } from "../../../shared/adeActionAccess";
import { connectAccountMark } from "../../../shared/integrationConnect";
import { isUserOnlyAdeAction } from "../adeActions/actionPolicy";
import { buildIntegrationConnectAdapters } from "../integrations/integrationConnectAdapters";
import { ACCOUNT_VAULT_NO_REVISION, type AccountVaultWhereChange } from "../../../shared/types/accountVault";
import { normalizeProjectsScope, projectsAllowsProject, type WhereScope } from "../../../shared/whereScope";
import {
  createAppleIdSignInManager,
  inspectExistingDaexKey,
  parseAvailableProvidersFromError,
  parseTrustedPhoneOptions,
  type AscWebRunner,
} from "./appleIdSignIn";
import {
  ASC_TEMP_OWNER_PID_FILE,
  ascArgsSafeForBearerToken,
  ascArgsUseWebSession,
  ascChildEnv,
  ascChildEnvWithBearerToken,
  ascChildEnvWithLocalLogin,
  ascLocalLoginEnv,
  ascWebIsolationEnv,
  buildAscLoopbackHelperCommand,
  mintAppStoreConnectJwt,
  parseAscWebAuthStatusJson,
  reclaimStaleAscTempDirs,
  redactAscOutput,
  withAscBearerTokenEnv,
} from "./ascProcess";
import {
  ASC_ALLOWLISTED_SKILLS,
  ASC_SKILLS_COMMIT,
  prependDaexAscPreamble,
  syncAscProjectSkills,
} from "./ascProjectSkills";
import { createAppStoreConnectService, type AppStoreConnectVault } from "./appStoreConnectService";
import { classifyAscActivity } from "../../../shared/appStoreConnectOverview";

// A throwaway EC P-256 PKCS#8 key made for this run (never a real Apple key).
const PEM = (generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string).trim();
const ISSUER = "69a6de7f-1234-47e3-e053-5b8c7c11a4d1";
const CONNECT = { keyId: "abcde12345", issuerId: ISSUER.toUpperCase(), privateKeyPem: PEM.replace(/\n/g, "\r\n"), keyName: "AuthKey_ABCDE12345" };

type Row = { value: string | null; withheld?: true; deleted?: boolean; where?: WhereScope; revision: string };

/** The account vault as this computer sees it, with revisions, tombstones, withheld guards, and account checks like the real store. */
function fakeVault(options?: { currentUserId?: () => string | null }) {
  const rows = new Map<string, Row>();
  const whereCalls: Array<{ keys: string[]; change: AccountVaultWhereChange }> = [];
  let revSeq = 0;
  const nextRev = () => `r${(revSeq += 1)}`;
  const revOf = (row: Row | undefined): string => row?.revision ?? ACCOUNT_VAULT_NO_REVISION;
  const checkUser = (expected?: string) => {
    if (!expected || !options?.currentUserId) return true;
    return options.currentUserId() === expected;
  };
  const vault: AppStoreConnectVault = {
    get: (_scope, _kind, key) => rows.get(key)?.value ?? null,
    list: () => [...rows.entries()].map(([key, row]) => ({
      kind: "integration",
      key,
      revision: row.revision,
      ...(row.withheld ? { withheld: true as const } : {}),
      ...(row.deleted ? { deleted: true } : {}),
      ...(row.where ? { where: row.where } : {}),
    })),
    set: (_scope, _kind, key, value, opts) => {
      if (!checkUser(opts?.expectedAccountUserId)) return false;
      const current = rows.get(key);
      if (opts?.expectedRevision !== undefined) {
        if (revOf(current) !== opts.expectedRevision) return false;
        if (current && !current.deleted && current.withheld) return false;
      }
      rows.set(key, {
        ...current,
        value,
        deleted: false,
        revision: nextRev(),
        ...(opts?.where !== undefined ? { where: opts.where ?? undefined } : {}),
      });
      return true;
    },
    remove: (_scope, _kind, key, opts) => {
      if (!checkUser(opts?.expectedAccountUserId)) return false;
      const current = rows.get(key);
      if (opts?.expectedRevision !== undefined) {
        if (revOf(current) !== opts.expectedRevision) return false;
        if (current && !current.deleted && current.withheld) return false;
      }
      rows.set(key, { value: null, deleted: true, revision: nextRev() });
      return true;
    },
    setWhere: async (items, change) => {
      whereCalls.push({ keys: items.map((i) => i.key), change });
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
      updateSync: (updater: (map: Record<string, string>) => boolean | void) => {
        const snap: Record<string, string> = Object.fromEntries(values.entries());
        const shouldWrite = updater(snap);
        if (shouldWrite !== false) {
          values.clear();
          for (const [k, v] of Object.entries(snap)) values.set(k, v);
        }
      },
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
      accountUserId: () => (signedIn ? "user-1" : null),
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
    const raw = rows.get(APP_STORE_CONNECT_VAULT_KEY)?.value ?? null;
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
    duringCheck = () => rows.set(APP_STORE_CONNECT_VAULT_KEY, { ...rows.get(APP_STORE_CONNECT_VAULT_KEY)!, revision: "rotated-elsewhere" });
    await expect(service.verify()).rejects.toThrow(/changed on another computer/);
    duringCheck = null;

    await service.disconnect();
    expect(rows.get(APP_STORE_CONNECT_VAULT_KEY)?.deleted).toBe(true);
    expect(service.getStatus().connected).toBe(false);
    expect(recorded).toContain("connected:completed");
    expect(recorded).toContain("connected:failed");
    expect(recorded).toContain("disconnected:completed");
  });

  it("keeps the key to the computers it is for, refuses writes against withheld/unreadable rows, and strips auth env case-insensitively", async () => {
    const { vault, rows, whereCalls } = fakeVault();
    const device = fakeDevice();
    let checkCalls = 0;
    const service = createAppStoreConnectService({
      vault: () => vault,
      accountUserId: () => "user-1",
      device: () => device.store,
      check: async () => {
        checkCalls += 1;
        return { ok: true };
      },
      prepare: () => {},
    });

    // H4: Kept off this computer: never a key saved here earlier, and connect/verify refused before Apple check.
    device.values.set(APP_STORE_CONNECT_DEVICE_KEY, JSON.stringify({ keyId: "OLDKEY1234", issuerId: ISSUER, privateKeyPem: PEM }));
    rows.set(APP_STORE_CONNECT_VAULT_KEY, { value: null, withheld: true, revision: "r1" });
    expect(service.getStatus()).toMatchObject({ connected: false, offHere: true, keyId: null });
    await expect(service.verify()).rejects.toThrow(/turned off on this computer/i);
    await expect(service.connect(CONNECT)).rejects.toThrow(/turned off on this computer/i);
    expect(checkCalls).toBe(0);
    expect(rows.get(APP_STORE_CONNECT_VAULT_KEY)?.withheld).toBe(true);

    // H4: The account has an unreadable entry: refused before overwrite.
    rows.set(APP_STORE_CONNECT_VAULT_KEY, { value: "not json", revision: "r2" });
    expect(service.getStatus()).toMatchObject({ connected: false, keyId: null });
    await expect(service.connect(CONNECT)).rejects.toThrow(/cannot be read/i);
    expect(checkCalls).toBe(0);

    // Computers: all of them is no restriction; a chosen list goes as is.
    await service.setWhere({ where: { mode: "everywhere", machines: [] } });
    await service.setWhere({ where: { mode: "only", machines: ["studio"] } });
    expect(whereCalls.map((w) => w.change)).toEqual([{ where: null }, { where: { mode: "only", machines: ["studio"] } }]);

    // H11: asc gets this key only — mixed-case Windows inherited auth vars are stripped.
    const env = ascChildEnv(
      {
        PATH: "/usr/bin",
        Asc_Profile: "work",
        asc_private_key_path: "/tmp/other.p8",
        asc_bearer_token: "leaked-token",
        Asc_Bearer_Token_Command: "echo bad",
        ASC_APP_ID: "123",
      },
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
    expect(Object.keys(env).some((k) => k.toLowerCase() === "asc_profile")).toBe(false);
    expect(Object.keys(env).some((k) => k.toLowerCase() === "asc_private_key_path")).toBe(false);
    expect(Object.keys(env).some((k) => k.toLowerCase() === "asc_bearer_token")).toBe(false);
    expect(Object.keys(env).some((k) => k.toLowerCase() === "asc_bearer_token_command")).toBe(false);

    const webEnv = ascWebIsolationEnv({ asc_bearer_token: "bad", Asc_Web_Password: "old", PATH: "/usr/bin" }, "/tmp/s");
    expect(Object.keys(webEnv).some((k) => k.toLowerCase() === "asc_bearer_token")).toBe(false);
    expect(Object.keys(webEnv).some((k) => k.toLowerCase() === "asc_web_password")).toBe(false);
  });

  it("stores additional teams separately so legacy desktop Verify never erases them, and preserves project bindings across platforms", async () => {
    const { vault, rows, whereCalls } = fakeVault();
    const device = fakeDevice();
    const issuer2 = "44b2ae10-9876-41a2-b109-123456789abc";
    const service = createAppStoreConnectService({
      vault: () => vault,
      accountUserId: () => "user-1",
      device: () => device.store,
      check: async () => ({ ok: true, appsCount: 3 }),
      prepare: () => {},
      now: () => new Date("2026-12-11T00:00:00.000Z"),
    });

    // Legacy single-key entry decodes as 1-team bundle and creates no companion row.
    await service.connect({ ...CONNECT, teamName: "Acme Studio" });
    const singleRaw = rows.get(APP_STORE_CONNECT_VAULT_KEY)?.value ?? "";
    expect(JSON.parse(singleRaw)).not.toHaveProperty("teams");
    expect(rows.has(APP_STORE_CONNECT_TEAMS_VAULT_KEY)).toBe(false);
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

    // H5: Primary `appstore` remains strictly single-key while extra teams live in `appstore_teams`.
    const primaryRaw = rows.get(APP_STORE_CONNECT_VAULT_KEY)?.value ?? "";
    expect(JSON.parse(primaryRaw)).not.toHaveProperty("teams");
    expect(rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.value).toBeTruthy();

    // Simulate an older desktop client running Verify: decodes ONLY top-level `appstore` and writes single-key JSON back.
    const legacyDecoded = decodeAppStoreConnectCredential(primaryRaw)!;
    const legacyRewritten = encodeAppStoreConnectCredential({
      keyId: legacyDecoded.keyId,
      issuerId: legacyDecoded.issuerId,
      privateKeyPem: legacyDecoded.privateKeyPem,
      keyName: legacyDecoded.keyName,
      verifiedAt: "2026-12-12T00:00:00.000Z",
    });
    rows.set(APP_STORE_CONNECT_VAULT_KEY, { value: legacyRewritten, revision: "legacy-verify-rev" });

    // Extra team, project binding, primary teamName, AND updated verifiedAt all survive!
    const afterLegacyVerify = service.getStatus();
    expect(afterLegacyVerify.teams).toHaveLength(2);
    expect(afterLegacyVerify.verifiedAt).toBe("2026-12-12T00:00:00.000Z");
    expect(afterLegacyVerify.teamName).toBe("Acme Studio");
    expect(afterLegacyVerify.projectTeams).toEqual({ "repo:github.com/client/app": issuer2 });

    // setWhere covers both `appstore` and `appstore_teams`.
    await service.setWhere({ where: { mode: "only", machines: ["studio"] } });
    expect(whereCalls.at(-1)?.keys).toEqual([APP_STORE_CONNECT_VAULT_KEY, APP_STORE_CONNECT_TEAMS_VAULT_KEY]);

    // H12: Windows backslash/forward-slash local project keys match seamlessly.
    const bundle = mergeAppStoreConnectVaultParts(
      rows.get(APP_STORE_CONNECT_VAULT_KEY)?.value,
      rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.value,
    )!;
    const winBoundBundle = {
      ...bundle,
      projectTeams: { ...bundle.projectTeams, "local:c:\\src\\app": issuer2 },
    };
    const byWinPath = resolveAppStoreConnectTeam(winBoundBundle, { projectKeys: ["local:c:/src/app"] });
    expect(byWinPath.ok && byWinPath.team.keyId).toBe("ZYXWV98765");
    expect(resolveAppStoreConnectTeam(bundle, { teamSelector: "NoSuchTeam" })).toMatchObject({ ok: false, reason: "not_found" });

    // Rotating one team's key without `addTeam` preserves other teams and bindings.
    const rotated = await service.connect({ keyId: "ROTAT12345", issuerId: ISSUER, privateKeyPem: PEM });
    expect(rotated.teams).toHaveLength(2);
    expect(rotated.keyId).toBe("ROTAT12345");
    expect(rotated.projectTeams).toEqual({ "repo:github.com/client/app": issuer2 });

    // Switching default team updates top-level default; removing team cleans dangling bindings and drops companion row.
    const switched = await service.setDefaultTeam({ teamId: issuer2 });
    expect(switched.keyId).toBe("ZYXWV98765");
    expect(decodeAppStoreConnectCredential(rows.get(APP_STORE_CONNECT_VAULT_KEY)?.value)?.keyId).toBe("ZYXWV98765");

    const afterRemove = await service.removeTeam({ teamId: issuer2 });
    expect(afterRemove.teams).toHaveLength(1);
    expect(afterRemove.keyId).toBe("ROTAT12345");
    expect(afterRemove.projectTeams).toEqual({});
    expect(rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.deleted).toBe(true);
  });

  it("enforces H2/H3/H6/H7: separates device vs account bundles, blocks cross-account writes, guards device verify, and checks CAS on first write & last-team removal", async () => {
    let activeUser: string | null = null;
    const { vault, rows } = fakeVault({ currentUserId: () => activeUser });
    const device = fakeDevice();
    const issuer2 = "44b2ae10-9876-41a2-b109-123456789abc";
    let duringCheck: (() => void) | null = null;
    const service = createAppStoreConnectService({
      vault: () => (activeUser ? vault : null),
      accountUserId: () => activeUser,
      device: () => device.store,
      check: async () => {
        duringCheck?.();
        return { ok: true };
      },
      prepare: () => {},
      now: () => new Date("2026-12-11T00:00:00.000Z"),
    });

    // H2: Signed out -> connect Team A + project binding -> sign in -> add Team B.
    // Team A must NOT be silently uploaded to account, and device copy stays intact!
    await service.connect({ ...CONNECT, teamName: "Device Team A", projectKey: "repo:github.com/acme/device-app" });
    activeUser = "user-a";
    const statusB = await service.connect({
      keyId: "TEAMB12345",
      issuerId: issuer2,
      privateKeyPem: PEM,
      teamName: "Account Team B",
      addTeam: true,
    });
    expect(statusB.storage).toBe("account");
    expect(statusB.teams?.map((t) => t.keyId)).toEqual(["TEAMB12345"]);
    expect(statusB.projectTeams).toEqual({});
    expect(device.values.has(APP_STORE_CONNECT_DEVICE_KEY)).toBe(true);

    // H3: Switching accounts on the SAME shared vault object during Apple check refuses to save!
    duringCheck = () => { activeUser = "user-b"; };
    await expect(service.connect({ ...CONNECT, addTeam: true })).rejects.toThrow(/sign-in changed/);
    duringCheck = null;

    // H7: Last-team removal checks revision — if modified concurrently, refuses!
    activeUser = "user-a";
    const origRemove = vault.remove;
    let sawExpectedRevision: string | undefined;
    vault.remove = (scope, kind, key, opts) => {
      sawExpectedRevision = opts?.expectedRevision;
      return origRemove(scope, kind, key, opts);
    };
    await service.removeTeam({ teamId: issuer2 });
    expect(sawExpectedRevision).toBeTruthy();
    expect(sawExpectedRevision).not.toBe(ACCOUNT_VAULT_NO_REVISION);

    // H7: Re-connecting after tombstone passes tombstone revision (not undefined/absent).
    let sawSetExpectedRevision: string | undefined;
    const origSet = vault.set;
    vault.set = (scope, kind, key, value, opts) => {
      sawSetExpectedRevision = opts?.expectedRevision;
      return origSet(scope, kind, key, value, opts);
    };
    await service.connect(CONNECT);
    expect(sawSetExpectedRevision).toBeTruthy();
    expect(sawSetExpectedRevision).not.toBe(ACCOUNT_VAULT_NO_REVISION);
    vault.set = origSet;

    // NEW-1: Failed setDefaultTeam CAS on `appstore` after writing `appstore_teams` never drops any team.
    await service.connect({ keyId: "TEAMB12345", issuerId: issuer2, privateKeyPem: PEM, teamName: "Client Beta", addTeam: true });
    const origSetForSwap = vault.set;
    vault.set = (scope, kind, key, value, opts) => {
      if (key === APP_STORE_CONNECT_VAULT_KEY) return false;
      return origSetForSwap(scope, kind, key, value, opts);
    };
    await expect(service.setDefaultTeam({ teamId: issuer2 })).rejects.toThrow(/changed on another computer/);
    vault.set = origSetForSwap;
    expect(service.getStatus().teams?.map((t) => t.keyId).sort()).toEqual(["ABCDE12345", "TEAMB12345"]);

    // NEW-1 (remove default): Removing default A from [A, B] writes primary B FIRST, so a CAS conflict
    // on primary NEVER deletes `appstore_teams` or loses team B.
    vault.set = (scope, kind, key, value, opts) => {
      if (key === APP_STORE_CONNECT_VAULT_KEY) return false;
      return origSetForSwap(scope, kind, key, value, opts);
    };
    await expect(service.removeTeam({ teamId: ISSUER })).rejects.toThrow(/changed on another computer/);
    vault.set = origSetForSwap;
    expect(rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.deleted).not.toBe(true);
    expect(service.getStatus().teams?.map((t) => t.keyId).sort()).toEqual(["ABCDE12345", "TEAMB12345"]);

    // NEW-5: Legacy disconnect + reconnect (whether unrelated issuer OR same issuer with a new keyId)
    // ignores stale `appstore_teams`.
    const issuer3 = "33333333-3333-4333-8333-333333333333";
    const staleAddon = rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)!.value;
    const mergedAfterLegacyReplace = mergeAppStoreConnectVaultParts(
      encodeAppStoreConnectCredential({ keyId: "NEWLG12345", issuerId: issuer3, privateKeyPem: PEM }),
      staleAddon,
    );
    expect(mergedAfterLegacyReplace?.teams.map((t) => t.keyId)).toEqual(["NEWLG12345"]);
    const mergedAfterSameIssuerNewKey = mergeAppStoreConnectVaultParts(
      encodeAppStoreConnectCredential({ keyId: "ROTAT99999", issuerId: issuer2, privateKeyPem: PEM }),
      staleAddon,
    );
    expect(mergedAfterSameIssuerNewKey?.teams.map((t) => t.keyId)).toEqual(["ROTAT99999"]);

    // H5: Pre-split legacy combined bundle auto-migrates to split `appstore` + `appstore_teams` on getStatus.
    rows.clear();
    rows.set(APP_STORE_CONNECT_VAULT_KEY, {
      value: encodeAppStoreConnectVaultBundle({
        defaultTeamId: ISSUER,
        teams: [
          { id: ISSUER, keyId: "ABCDE12345", issuerId: ISSUER, privateKeyPem: PEM, teamName: "Acme" },
          { id: issuer2, keyId: "TEAMB12345", issuerId: issuer2, privateKeyPem: PEM, teamName: "Beta" },
        ],
        projectTeams: {},
      }),
      revision: "legacy-r1",
    });
    const migratedStatus = service.getStatus();
    expect(migratedStatus.teams).toHaveLength(2);
    expect(rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.value).toBeTruthy();
    expect(JSON.parse(rows.get(APP_STORE_CONNECT_VAULT_KEY)!.value!).teams).toBeUndefined();

    // H4: Withheld companion row with missing primary still blocks connect and is never deleted.
    rows.clear();
    rows.set(APP_STORE_CONNECT_TEAMS_VAULT_KEY, { value: null, withheld: true, revision: "r-withheld" });
    expect(service.getStatus().offHere).toBe(true);
    await expect(service.connect(CONNECT)).rejects.toThrow(/turned off on this computer/);
    expect(rows.get(APP_STORE_CONNECT_TEAMS_VAULT_KEY)?.withheld).toBe(true);

    // NEW-2: Same-issuer different key and account disconnect NEVER delete unrelated device-only keys.
    rows.clear();
    device.values.clear();
    device.store.setSync(
      APP_STORE_CONNECT_DEVICE_KEY,
      encodeAppStoreConnectCredential({ keyId: "DEVKEY1234", issuerId: ISSUER, privateKeyPem: PEM }),
    );
    await service.connect({ keyId: "ACCTK98765", issuerId: ISSUER, privateKeyPem: PEM });
    expect(decodeAppStoreConnectCredential(device.store.getSync(APP_STORE_CONNECT_DEVICE_KEY))?.keyId).toBe("DEVKEY1234");
    await service.disconnect();
    expect(decodeAppStoreConnectCredential(device.store.getSync(APP_STORE_CONNECT_DEVICE_KEY))?.keyId).toBe("DEVKEY1234");

    // NEW-3: Legacy Windows `local:c:\src\app` project scopes still match normalized `local:c:/src/app` for `except` and `only`.
    const legacyExcept = normalizeProjectsScope({ mode: "except", projects: ["local:C:\\src\\app"] });
    expect(projectsAllowsProject(legacyExcept, ["local:c:/src/app"])).toBe(false);
    const legacyOnly = normalizeProjectsScope({ mode: "only", projects: ["local:C:\\src\\app"] });
    expect(projectsAllowsProject(legacyOnly, ["local:c:/src/app"])).toBe(true);

    // H6: Device verification rereads atomically — preserves concurrent add AND refuses to resurrect disconnected key.
    activeUser = null;
    device.values.clear();
    await service.connect(CONNECT);
    duringCheck = () => {
      duringCheck = null;
      // Concurrently add Team B directly to device store while Team A is verifying.
      void service.connect({ keyId: "CONCU98765", issuerId: issuer2, privateKeyPem: PEM, addTeam: true });
    };
    const verifiedDevice = await service.verify();
    expect(verifiedDevice.teams?.map((t) => t.keyId).sort()).toEqual(["ABCDE12345", "CONCU98765"]);

    duringCheck = () => {
      device.values.clear();
    };
    await expect(service.verify()).rejects.toThrow(/changed on another computer/);
    duringCheck = null;
    expect(device.values.size).toBe(0);
  });

  it("enforces H1 local-only policy for every Apple ID onboarding action", () => {
    for (const action of [
      "appleIdStart",
      "appleIdStatus",
      "appleIdSubmitCode",
      "appleIdSelectTeam",
      "appleIdConfirmCreate",
      "appleIdCancel",
      "appleIdWarmSession",
    ]) {
      expect(thisDesktopOnlyRefusal("app_store_connect", action)).toEqual(expect.any(String));
    }
  });

  it("mints fresh ES256 JWTs on demand via loopback bearer command (M2) without writing JWTs to disk", async () => {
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
        {
          PATH: "/usr/bin",
          asc_private_key: "leaked",
          Asc_Profile: "other",
          Asc_Web_Broker_Token: "broker-secret",
          AsC_WeB_SeSSion_Cache: "0",
          aSc_WeB_bRoKer_Url: "https://evil.test",
        },
        cred,
        path.join(dir, "config.json"),
      );
      expect(env.ASC_BEARER_TOKEN_COMMAND).toBeTruthy();
      expect(Object.keys(env).some((k) => k.toLowerCase() === "asc_private_key")).toBe(false);
      expect(Object.keys(env).some((k) => k.toLowerCase() === "asc_profile")).toBe(false);
      expect(Object.keys(env).some((k) => k.toLowerCase().startsWith("asc_web_"))).toBe(false);
      expect(redactAscOutput(`Bearer ${jwt} myacinfo=secretcookie`)).not.toContain(parts[2]!);
      expect(redactAscOutput(`myacinfo=secretcookie`)).not.toContain("secretcookie");

      // NEW-12: Windows helper command uses quote-free PowerShell -EncodedCommand with paths in env vars.
      const winCmd = buildAscLoopbackHelperCommand({
        helperPath: "C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\daex-asc-1\\get-bearer.cjs",
        embedded: false,
        envPrefix: "DAEX_ASC_BEARER",
        platform: "win32",
        nodeExecPath: "C:\\Program Files\\DAEX\\ADE.exe",
      });
      expect(winCmd.command).toMatch(/^powershell\.exe -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
      expect(winCmd.command).not.toContain('"');
      expect(winCmd.env.DAEX_ASC_BEARER_BIN).toBe("C:\\Program Files\\DAEX\\ADE.exe");

      // NEW-4: Stale temp dir reclamation ignores unmarked dirs and live-PID dirs even when >30m old, while reclaiming dead-PID dirs.
      const reclaimRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-reclaim-test-"));
      try {
        const unmarked = path.join(reclaimRoot, "daex-asc-notes");
        const liveDir = path.join(reclaimRoot, "daex-asc-live");
        const deadDir = path.join(reclaimRoot, "daex-asc-dead");
        fs.mkdirSync(unmarked);
        fs.mkdirSync(liveDir);
        fs.mkdirSync(deadDir);
        fs.writeFileSync(path.join(liveDir, ASC_TEMP_OWNER_PID_FILE), `${process.pid}\n`);
        fs.writeFileSync(path.join(deadDir, ASC_TEMP_OWNER_PID_FILE), "99999999\n");
        const removed = await reclaimStaleAscTempDirs({ tempRoot: reclaimRoot, maxAgeMs: 0 });
        expect(removed).toBe(1);
        expect(fs.existsSync(unmarked)).toBe(true);
        expect(fs.existsSync(liveDir)).toBe(true);
        expect(fs.existsSync(deadDir)).toBe(false);
      } finally {
        fs.rmSync(reclaimRoot, { recursive: true, force: true });
      }

      // M2: Loopback renewal command produces valid verifiable JWTs on every call with no bearer.jwt file on disk.
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "daex-asc-loopback-"));
      try {
        await withAscBearerTokenEnv(
          { PATH: process.env.PATH, asc_bearer_token: "stale" },
          cred,
          path.join(dir2, "config.json"),
          async (loopEnv) => {
            expect(fs.existsSync(path.join(dir2, "bearer.jwt"))).toBe(false);
            const first = await run2faHelper(loopEnv.ASC_BEARER_TOKEN_COMMAND!, loopEnv);
            const second = await run2faHelper(loopEnv.ASC_BEARER_TOKEN_COMMAND!, loopEnv);
            expect(first.code).toBe(0);
            expect(second.code).toBe(0);
            expect(first.stdout.split(".")).toHaveLength(3);
            expect(second.stdout.split(".")).toHaveLength(3);
          },
        );
      } finally {
        fs.rmSync(dir2, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function run2faHelper(command: string, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn("cmd.exe", ["/d", "/s", "/c", command], { env, windowsHide: true })
      : spawn("/bin/sh", ["-c", command], { env, windowsHide: true });
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", () => resolve({ code: 1, stdout: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: stdout.trim() }));
  });
}

describe("App Store Connect home", () => {
  const tempRoots: string[] = [];
  afterEach(() => {
    for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  /** Sanitized answers in pinned asc 7.17.0's shapes (`apps list`, `status`, `builds list --fields iconAssetToken`). */
  const ASC = {
    apps: JSON.stringify({
      data: [
        { type: "apps", id: "6700000001", attributes: { name: "Acme Shop", bundleId: "com.acme.shop", sku: "ACME" }, relationships: {} },
        { type: "apps", id: "6700000002", attributes: { name: "Trailhead", bundleId: "com.acme.trail", sku: "TRAIL" } },
      ],
      meta: { paging: { total: 51, limit: 50 } },
    }),
    status: JSON.stringify({
      app: { id: "6700000001", bundleId: "com.acme.shop", name: "Acme Shop" },
      summary: { health: "yellow", nextAction: "Prepare metadata and submit for review.", nextCommands: [{ command: "asc validate", mutates: false }], blockers: [] },
      builds: { latest: { id: "b1", version: "2.4.0", buildNumber: "412", processingState: "VALID", expired: false, uploadedDate: "2026-12-11T15:53:17-08:00", platform: "IOS" } },
      testflight: { betaReviewState: "APPROVED", internalBuildState: "IN_BETA_TESTING", externalBuildState: "IN_BETA_TESTING", submittedDate: "2026-12-11T15:55:48-08:00" },
      appstore: { versionId: "v1", version: "1.0", state: "PREPARE_FOR_SUBMISSION", platform: "IOS", createdDate: "2026-06-03T08:41:40-07:00" },
      review: {},
      links: { appStoreConnect: "https://appstoreconnect.apple.com/apps/6700000001", testFlight: "https://evil.example/testflight" },
    }),
    builds: (template: string) => JSON.stringify({ data: [{ type: "builds", id: "b1", attributes: { iconAssetToken: { templateUrl: template, width: 152, height: 152 } } }] }),
  };

  it("reads Apple's answers as asc prints them, with only digit app IDs reaching asc, only Apple links and icons kept, and unreadable output refused in words", async () => {
    const device = fakeDevice();
    const calls: string[][] = [];
    let iconTemplate = "https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/ea/AppIcon76x76.png/{w}x{h}bb.{f}";
    let statusOut = ASC.status;
    const service = createAppStoreConnectService({
      vault: () => null,
      // The real file store reads settled values for these reads, like this.
      device: () => ({ ...device.store, getSettledSync: device.store.getSync }),
      check: accepted,
      prepare: () => {},
      readJson: async (credential, args) => {
        calls.push([...args]);
        expect(credential.privateKeyPem).toContain("PRIVATE KEY");
        if (args[0] === "apps") return { ok: true, stdout: ASC.apps };
        if (args[0] === "status") return { ok: true, stdout: statusOut };
        return { ok: true, stdout: ASC.builds(iconTemplate) };
      },
    });
    await service.connect(CONNECT);

    const apps = await service.listApps();
    expect(apps.apps.map((app) => [app.id, app.name, app.bundleId])).toEqual([["6700000001", "Acme Shop", "com.acme.shop"], ["6700000002", "Trailhead", "com.acme.trail"]]);
    expect(apps.truncated).toBe(true);
    expect(JSON.stringify(apps)).not.toContain(PEM.split("\n")[1]!);

    const status = await service.appStatus({ appId: "6700000001" });
    expect(status).toMatchObject({
      health: "yellow",
      nextAction: "Prepare metadata and submit for review.",
      latestBuild: { version: "2.4.0", buildNumber: "412", processingState: "VALID", expired: false },
      testflight: { state: "IN_BETA_TESTING", betaReviewState: "APPROVED" },
      appStore: { version: "1.0", state: "PREPARE_FOR_SUBMISSION" },
      review: null,
      iconUrl: "https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/ea/AppIcon76x76.png/120x120bb.png",
      // A link that is not App Store Connect's never reaches the page.
      links: { appStoreConnect: "https://appstoreconnect.apple.com/apps/6700000001", testFlight: null },
    });

    // Anything but Apple's numeric app ID is refused before asc runs.
    const before = calls.length;
    for (const appId of ["--profile", "6700000001 --app x", "../x", ""]) {
      await expect(service.appStatus({ appId })).rejects.toThrow(/Pick one of the listed apps/);
    }
    expect(calls.length).toBe(before);
    expect(calls.every((args) => !args.some((arg) => arg.includes("..")))).toBe(true);

    // An icon from anywhere but Apple's image host is dropped; unreadable output is a plain refusal.
    iconTemplate = "https://evil.example/{w}x{h}.{f}";
    statusOut = "not json";
    await expect(service.appStatus({ appId: "6700000002" })).rejects.toThrow(/couldn't be read/);
    statusOut = ASC.status;
    expect((await service.appStatus({ appId: "6700000002" })).iconUrl).toBeNull();
  });

  it("records only what shipped and for which team, never paths or other arguments, and shows each team only its own work", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-asc-activity-"));
    tempRoots.push(root);
    expect(classifyAscActivity(["publish", "testflight", "--app", "6700000001", "--ipa", "/Users/me/secret/App.ipa", "--group", "g1"])).toEqual({
      kind: "upload",
      title: "Uploaded a build and sent it to TestFlight",
      app: "6700000001",
    });
    for (const args of [
      ["builds", "list", "--app", "1"],
      ["release", "stage", "--app", "1", "--dry-run=true"],
      ["publish", "appstore", "--app", "1", "--dry-run"],
      ["testflight", "groups", "list", "--name", "submit"],
    ]) expect(classifyAscActivity(args)).toBeNull();
    expect(classifyAscActivity(["--profile", "ci", "review", "submit", "--app=com.acme.shop", "--confirm"])).toMatchObject({ kind: "review", app: "com.acme.shop" });

    const file = path.join(root, "app-store-connect-activity.jsonl");
    const line = (team: string, title: string) => JSON.stringify({ at: "2026-12-12T10:00:00.000Z", kind: "upload", title, app: "x", team });
    fs.writeFileSync(`${file}.1`, `${line(ISSUER, "Ours, rotated")}\n`);
    fs.writeFileSync(file, `${line("44b2ae10-9876-41a2-b109-123456789abc", "Another team")}\n${line(ISSUER.toUpperCase(), "Ours")}\n{torn`);
    const device = fakeDevice();
    const service = createAppStoreConnectService({
      vault: () => null,
      device: () => ({ ...device.store, getSettledSync: device.store.getSync }),
      check: accepted,
      prepare: () => {},
      activityFile: () => file,
    });
    expect((await service.activity()).entries).toEqual([]);
    await service.connect(CONNECT);
    const { entries } = await service.activity();
    expect(entries.map((entry) => entry.title)).toEqual(["Ours", "Ours, rotated"]);
    expect(entries.every((entry) => entry.team === ISSUER)).toBe(true);
    // Just after a rotation there is no live file: the rotated lines still show.
    fs.rmSync(file);
    expect((await service.activity()).entries.map((entry) => entry.title)).toEqual(["Ours, rotated"]);
  });
});

describe("Apple ID 1-click onboarding & asc project skills", () => {
  const tempRoots: string[] = [];
  afterEach(() => {
    for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  const TEAM_B_ISSUER = "44b2ae10-9876-41a2-b109-123456789abc";

  it("enumerates providers from real asc 7.17.0 login response (B1), requires explicit team confirmation, runs 2FA + mint, keeps the sign-in only while a team is left, and wipes temp dir", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-appleid-test-"));
    tempRoots.push(tempRoot);
    const saved: AppStoreConnectVaultCredential[] = [];
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    let observed2faCode = "";

    const runner: AscWebRunner = async ({ args, env }) => {
      seenEnvs.push({ ...env });
      const cmd = args.slice(0, 3).join(" ");
      if (cmd === "web auth login") {
        expect(args.join(" ")).not.toContain("s3cr3t-pass");
        expect(env.ASC_WEB_PASSWORD).toBe("s3cr3t-pass");
        expect(env.ASC_BYPASS_KEYCHAIN).toBe("1");
        expect(env.ASC_WEB_DONT_STORE_PASSWORD).toBe("1");
        expect(env.ASC_WEB_SESSION_CACHE_BACKEND).toBe("file");
        expect(env.ASC_WEB_SESSION_CACHE_DIR?.startsWith(tempRoot)).toBe(true);
        expect(env.DO_NOT_TRACK).toBe("1");
        expect(env.ASC_TELEMETRY_DISABLED).toBe("1");

        const cmdIdx = args.indexOf("--two-factor-code-command");
        expect(cmdIdx).toBeGreaterThan(-1);
        const helperRes = await run2faHelper(args[cmdIdx + 1]!, env);
        expect(helperRes.code).toBe(0);
        observed2faCode = helperRes.stdout;
        // Real asc 7.17.0 login response contains ONLY the active provider, never availableProviders!
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            authenticated: true,
            passwordStored: false,
            source: "fresh",
            appleId: "dev@example.com",
            providerId: 101,
            publicProviderId: ISSUER,
          }),
          stderr: "",
        };
      }
      if (cmd === "web api-keys list" && args.includes("__daex_enumerate_providers__")) {
        expect(env.ASC_READ_ONLY).toBe("1");
        return {
          exitCode: 2,
          stdout: "",
          stderr: `Error: web provider selection failed: provider selection public-provider-id "__daex_enumerate_providers__" did not match any available providers (available: 101 / ${ISSUER} / Acme, Inc., 202 / ${TEAM_B_ISSUER} / Client Org)`,
        };
      }
      if (cmd === "web api-keys list") {
        expect(env.ASC_WEB_PASSWORD).toBeUndefined();
        expect(args).toContain("--public-provider-id");
        const provider = args[args.indexOf("--public-provider-id") + 1];
        expect(args).toContain("--provider-id");
        expect(args).toContain(provider === TEAM_B_ISSUER ? "202" : "101");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ keys: [{ id: "OTHERKEY01", name: "CI Release", kind: "team", active: true }] }),
          stderr: "",
        };
      }
      if (cmd === "web api-keys create") {
        const outDir = args[args.indexOf("--output-dir") + 1]!;
        const provider = args[args.indexOf("--public-provider-id") + 1];
        const keyId = provider === TEAM_B_ISSUER ? "9A8B7C6D5E" : "1B2C3D4E5F";
        const p8Path = path.join(outDir, `AuthKey_${keyId}.p8`);
        fs.writeFileSync(p8Path, `${PEM}\n`, { mode: 0o600 });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ keyId, issuerId: provider, p8Path, name: "DAEX" }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected command: ${cmd}` };
    };

    const manager = createAppleIdSignInManager({
      resolveBinaryPath: async () => "/fake/asc",
      runner,
      tempRoot,
      saveMintedCredential: async (cred) => {
        saved.push(cred);
        return emptyAppStoreConnectStatus({
          connected: true,
          keyId: cred.keyId,
          issuerId: cred.issuerId,
          teamName: cred.teamName ?? null,
          storage: "account",
        });
      },
    });

    const started = await manager.start({ appleId: "dev@example.com", password: "s3cr3t-pass" });
    expect(started.phase).toBe("needs_2fa");

    const afterCode = await manager.submitCode(started.sessionId, "654321");
    expect(observed2faCode).toBe("654321");
    expect(afterCode.phase).toBe("needs_team");
    expect(afterCode.teams).toEqual([
      { publicProviderId: ISSUER, providerId: 101, name: "Acme, Inc." },
      { publicProviderId: TEAM_B_ISSUER, providerId: 202, name: "Client Org" },
    ]);

    const done = await manager.selectTeam(started.sessionId, TEAM_B_ISSUER);
    expect(done.phase).toBe("completed");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ keyId: "9A8B7C6D5E", issuerId: TEAM_B_ISSUER, teamName: "Client Org" });
    expect(seenEnvs.length).toBe(4);

    // Acme is still to add, so the Apple sign-in stays (with its deadline)
    // and the next team needs no second login.
    expect(done.addTeamUntil).toEqual(expect.any(String));
    expect(Date.parse(done.addTeamUntil!)).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    expect(fs.readdirSync(tempRoot)).toHaveLength(1);
    expect(manager.warmSession()?.sessionId).toBe(started.sessionId);
    await expect(manager.selectTeam(started.sessionId, TEAM_B_ISSUER)).rejects.toThrow(/already connected/);

    const second = await manager.selectTeam(started.sessionId, ISSUER);
    expect(second.phase).toBe("completed");
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({ keyId: "1B2C3D4E5F", issuerId: ISSUER, teamName: "Acme, Inc." });
    expect(seenEnvs.filter((env) => env.ASC_WEB_PASSWORD).length).toBe(1);
    // No team left: the sign-in and its folder are gone at once.
    expect(second.addTeamUntil).toBeNull();
    expect(manager.warmSession()).toBeNull();
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("refuses automatic key creation when provider identity cannot be confirmed (B1) or key list is truncated (M1), and parses upstream SMS phone lists (M3)", async () => {
    // M3: exact upstream asc 7.17.0 multi-phone SMS error fixture
    const smsError = "2fa challenge setup failed: multiple trusted phone numbers are available; select one by ID: 1 (+1 (•••) •••-••11), 2 (+1 (•••) •••-••22); pass --two-factor-phone-id or set ASC_WEB_2FA_PHONE_ID";
    expect(parseTrustedPhoneOptions(smsError)).toEqual([
      { id: 1, number: "+1 (•••) •••-••11" },
      { id: 2, number: "+1 (•••) •••-••22" },
    ]);

    // B1 & NEW-6: provider parser handles commas in team names and nameless non-UUID public identifiers
    expect(parseAvailableProvidersFromError(`(available: 101 / ${ISSUER} / Acme, LLC, 202 / ${TEAM_B_ISSUER} / Beta, 303 / NONUUID1234)`)).toEqual([
      { publicProviderId: ISSUER, providerId: 101, name: "Acme, LLC" },
      { publicProviderId: TEAM_B_ISSUER, providerId: 202, name: "Beta" },
      { publicProviderId: "NONUUID1234", providerId: 303, name: "Team 303" },
    ]);

    // M1: truncated JSON, prefix+garbage, malformed entries, and individual-only fallback all fail closed.
    expect(inspectExistingDaexKey('{"keys":[{"keyId":"EXIST12345","name":"DAEX"')).toEqual({ ok: false, reason: "invalid_json" });
    expect(inspectExistingDaexKey('{"keys":[]} trailing truncated')).toEqual({ ok: false, reason: "invalid_json" });
    expect(inspectExistingDaexKey('{"keys":[{"name":"DAEX","kind":"team","active":true}]}')).toEqual({ ok: false, reason: "unexpected_shape" });
    expect(inspectExistingDaexKey('{"keys":[{"keyId":"INDIV12345","name":"Personal","kind":"individual","active":true}]}')).toEqual({ ok: false, reason: "team_keys_unverified" });
    // M1: Empty listing cannot distinguish zero team keys from upstream `listTeamKeys` fallback -> require explicit confirmation.
    expect(inspectExistingDaexKey('{"keys":[]}')).toEqual({ ok: true, key: null, unverifiedEmpty: true });

    // B1: unconfirmable provider refuses to create key
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-appleid-b1-"));
    tempRoots.push(tempRoot);
    let createCalled = false;
    const manager = createAppleIdSignInManager({
      resolveBinaryPath: async () => "/fake/asc",
      tempRoot,
      runner: async ({ args }) => {
        const cmd = args.slice(0, 3).join(" ");
        if (cmd === "web auth login") {
          return { exitCode: 0, stdout: JSON.stringify({ authenticated: true, publicProviderId: ISSUER }), stderr: "" };
        }
        if (cmd === "web api-keys list") {
          return { exitCode: 1, stdout: "", stderr: "unexpected error without available list" };
        }
        if (cmd === "web api-keys create") createCalled = true;
        return { exitCode: 1, stdout: "", stderr: "" };
      },
      saveMintedCredential: async () => emptyAppStoreConnectStatus({ connected: true }),
    });
    const failed = await manager.start({ appleId: "dev@example.com", password: "pw" });
    expect(failed.phase).toBe("error");
    expect(createCalled).toBe(false);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("pauses when an active DAEX key already exists, cancels cleanly during verify without saving (H8), and preserves minted key in pending storage on verify failure (H9)", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-appleid-existing-"));
    tempRoots.push(tempRoot);
    const device = fakeDevice();
    const { vault, rows } = fakeVault();
    let releaseVerify: (() => void) | null = null;
    let verifyShouldFail = false;

    const runner: AscWebRunner = async ({ args }) => {
      const cmd = args.slice(0, 3).join(" ");
      if (cmd === "web auth login") {
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true, providerId: 101, publicProviderId: ISSUER }), stderr: "" };
      }
      if (cmd === "web api-keys list" && args.includes("__daex_enumerate_providers__")) {
        return { exitCode: 2, stdout: "", stderr: `(available: 101 / ${ISSUER} / Acme Studio)` };
      }
      if (cmd === "web api-keys list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            keys: [{ keyId: "EXIST12345", name: "DAEX", kind: "team", roles: ["ADMIN"], active: true }],
          }),
          stderr: "",
        };
      }
      if (cmd === "web api-keys create") {
        const outDir = args[args.indexOf("--output-dir") + 1]!;
        const p8Path = path.join(outDir, "AuthKey_MINTD12345.p8");
        fs.writeFileSync(p8Path, `${PEM}\n`, { mode: 0o600 });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ keyId: "MINTD12345", issuerId: ISSUER, p8Path, name: "DAEX" }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const service = createAppStoreConnectService({
      vault: () => vault,
      accountUserId: () => "user-1",
      device: () => device.store,
      resolveBinaryPath: async () => "/fake/asc",
      webRunner: runner,
      check: async () => {
        if (releaseVerify) {
          await new Promise<void>((resolve) => {
            const prev = releaseVerify;
            releaseVerify = () => {
              prev?.();
              resolve();
            };
          });
        }
        if (verifyShouldFail) {
          return { ok: false, failure: { kind: "timeout", message: "Apple timed out." } };
        }
        return { ok: true };
      },
      prepare: () => {},
    });

    // H9: Verify failure preserves the newly created key in encrypted pending storage and names the Key ID.
    verifyShouldFail = true;
    const s1 = await service.appleIdStart({ appleId: "dev@example.com", password: "pw" });
    expect(s1.phase).toBe("needs_team");
    const s2 = await service.appleIdSelectTeam({ sessionId: s1.sessionId, publicProviderId: ISSUER });
    expect(s2.phase).toBe("existing_key");
    const s3 = await service.appleIdConfirmCreate({ sessionId: s1.sessionId });
    expect(s3.phase).toBe("error");
    expect(s3.createdKey?.keyId).toBe("MINTD12345");
    expect(s3.error).toContain("MINTD12345");
    const pendingRaw = device.values.get(APP_STORE_CONNECT_PENDING_DEVICE_KEY);
    expect(pendingRaw).toBeTruthy();
    expect(JSON.parse(pendingRaw!).MINTD12345?.keyId).toBe("MINTD12345");
    expect(service.getStatus().pendingKeys?.map((k) => k.keyId)).toEqual(["MINTD12345"]);
    expect(rows.size).toBe(0);

    // Cross-account isolation: another DAEX account on this computer cannot see or import account A's pending key.
    const otherAccountService = createAppStoreConnectService({
      vault: () => vault,
      accountUserId: () => "user_other",
      device: () => device.store,
      check: async () => ({ ok: true }),
      prepare: () => {},
    });
    expect(otherAccountService.getStatus().pendingKeys).toBeUndefined();
    await expect(otherAccountService.connect({ pendingKeyId: "MINTD12345" })).rejects.toThrow(/not found/);

    // H9 recovery: connect({ pendingKeyId }) verifies, saves, and clears the pending key once server revision is confirmed.
    verifyShouldFail = false;
    const recovered = await service.connect({ pendingKeyId: "MINTD12345" });
    expect(recovered.connected).toBe(true);
    expect(recovered.keyId).toBe("MINTD12345");
    expect(device.values.get(APP_STORE_CONNECT_PENDING_DEVICE_KEY)).toBeUndefined();
    rows.clear();

    // H8: Cancel during verifying_key aborts persistence even when Apple check subsequently resolves!
    verifyShouldFail = false;
    device.values.clear();
    let resolvePendingCheck!: () => void;
    let notifyCheckStarted!: () => void;
    const checkStarted = new Promise<void>((resolve) => {
      notifyCheckStarted = resolve;
    });
    const manager = createAppleIdSignInManager({
      resolveBinaryPath: async () => "/fake/asc",
      runner,
      tempRoot,
      saveMintedCredential: async (cred, opts) => {
        notifyCheckStarted();
        await new Promise<void>((resolve) => {
          resolvePendingCheck = resolve;
        });
        if (opts.signal?.aborted) throw new Error("cancelled");
        rows.set(APP_STORE_CONNECT_VAULT_KEY, { value: encodeAppStoreConnectCredential(cred), revision: "r99" });
        return emptyAppStoreConnectStatus({ connected: true });
      },
    });
    const c1 = await manager.start({ appleId: "dev@example.com", password: "pw" });
    const c2 = await manager.selectTeam(c1.sessionId, ISSUER);
    expect(c2.phase).toBe("existing_key");
    const confirmPromise = manager.confirmCreateKey(c1.sessionId);
    await checkStarted;
    await manager.cancel(c1.sessionId);
    resolvePendingCheck();
    await confirmPromise;
    expect(rows.size).toBe(0);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("syncs allowlisted asc skills atomically and preserves user-created and user-modified skill folders (H13)", async () => {
    const allowlist = new Set<string>(ASC_ALLOWLISTED_SKILLS);
    expect(allowlist.has("asc-cli-usage")).toBe(false);
    expect(allowlist.has("asc-signing-setup")).toBe(false);
    expect(allowlist.has("asc-app-create-ui")).toBe(false);

    const base = fs.mkdtempSync(path.join(os.tmpdir(), "daex-asc-skills-"));
    tempRoots.push(base);
    const cacheDir = path.join(base, "cache");
    const cached = path.join(cacheDir, ASC_SKILLS_COMMIT);
    for (const name of ["asc-release-flow", "asc-build-lifecycle"]) {
      fs.mkdirSync(path.join(cached, name), { recursive: true });
      fs.writeFileSync(path.join(cached, name, "SKILL.md"), prependDaexAscPreamble(`---\nname: ${name}\n---\n\n# ${name}\n`));
    }
    fs.writeFileSync(path.join(cached, ".complete"), "");

    const project = path.join(base, "project");
    const own = path.join(project, ".daex", "skills", "asc-release-flow");
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, "SKILL.md"), "custom project release notes\n");

    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "do not delete\n");
    fs.writeFileSync(
      path.join(project, ".daex", "skills", ".daex-asc-skills.json"),
      JSON.stringify({ commit: "older", skills: ["../../../outside"], source: "x" }),
    );

    const first = await syncAscProjectSkills(project, { cacheDir });
    const second = await syncAscProjectSkills(project, { cacheDir });

    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("do not delete\n");
    expect(first.skipped).toContain("asc-release-flow");
    expect(first.installed).toEqual(["asc-build-lifecycle"]);
    expect(second.alreadyCurrent).toBe(true);
    expect(fs.readFileSync(path.join(own, "SKILL.md"), "utf8")).toBe("custom project release notes\n");
    expect(fs.readFileSync(path.join(project, ".daex", "skills", "asc-build-lifecycle", "SKILL.md"), "utf8")).toContain(
      "DAEX routing and credentials win",
    );

    // H13: If the user edits a DAEX-managed skill and a new sync runs, their modification is preserved.
    const managedFile = path.join(project, ".daex", "skills", "asc-build-lifecycle", "SKILL.md");
    fs.writeFileSync(managedFile, "user customized build lifecycle notes\n");
    const manifestPath = path.join(project, ".daex", "skills", ".daex-asc-skills.json");
    const m = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { commit: string; skills: string[]; source: string; hashes?: Record<string, string> };
    fs.writeFileSync(manifestPath, JSON.stringify({ ...m, commit: "older-commit" }));
    const third = await syncAscProjectSkills(project, { cacheDir });
    expect(third.skipped).toContain("asc-build-lifecycle");
    expect(fs.readFileSync(managedFile, "utf8")).toBe("user customized build lifecycle notes\n");
  });

  it("keeps local asc login off by default, enforces user-only guards, and surfaces web-session expiry once opted in", async () => {
    expect(isUserOnlyAdeAction("app_store_connect", "setAllowLocalAscLogin")).toBe(true);
    expect(thisDesktopOnlyRefusal("app_store_connect", "setAllowLocalAscLogin")).toEqual(expect.any(String));

    const device = fakeDevice();
    let webProbeCalls = 0;
    const now = new Date("2026-12-19T12:00:00.000Z");
    const expiring = parseAscWebAuthStatusJson(
      JSON.stringify({ authenticated: true, expiresAt: "2026-12-19T18:00:00.000Z", autoSignIn: false }),
      now,
    )!;
    expect(expiring.state).toBe("expiring_soon");
    expect(expiring.summary).toMatch(/expires in ~6h/i);

    const expired = parseAscWebAuthStatusJson(
      JSON.stringify({ authenticated: true, expiresAt: "2026-12-18T10:00:00.000Z" }),
      now,
    )!;
    expect(expired.state).toBe("expired");
    expect(expired.authenticated).toBe(false);

    const paused = parseAscWebAuthStatusJson(
      JSON.stringify({ authenticated: false, autoSignIn: true, autoSignInPausedUntil: "2026-12-19T15:00:00.000Z" }),
      now,
    )!;
    expect(paused.state).toBe("expired");
    expect(paused.summary).toMatch(/paused until/i);

    // `asc` checks the session with Apple and gives an ended one no expiry date, only its account.
    const ended = JSON.stringify({ authenticated: false, appleId: "person@example.com", autoSignIn: false });
    expect(parseAscWebAuthStatusJson(ended, now)?.state).toBe("expired");
    expect(parseAscWebAuthStatusJson(JSON.stringify({ authenticated: false }), now)?.state).toBe("not_signed_in");

    const service = createAppStoreConnectService({
      vault: () => null,
      device: () => device.store,
      now: () => now,
      readLocalWebSession: async () => {
        webProbeCalls += 1;
        return expiring;
      },
    });

    // Strict default: OFF, never probes local keychain/web session.
    expect(service.getStatus().allowLocalAscLogin).toBe(false);
    expect(await service.getLocalWebSessionStatus()).toBeNull();
    expect(webProbeCalls).toBe(0);

    // Connect adapter stays disconnected before opt-in and refuses remote save("local_asc") bypasses.
    const adapter = buildIntegrationConnectAdapters({ appStoreConnect: service }).appstore!;
    expect((await adapter.status()).connected).toBe(false);
    await expect(adapter.save("local_asc", {})).rejects.toThrow(/desktop app/i);
    expect((await adapter.checkSignIn!("local_asc")).connected).toBe(false);

    // Local desktop toggle enables opt-in; self-run checkSignIn and status now report connected + expiry.
    expect(service.setAllowLocalAscLogin({ enabled: true }).allowLocalAscLogin).toBe(true);
    expect((await adapter.checkSignIn!("local_asc")).connected).toBe(true);

    const afterStatus = await adapter.status();
    expect(afterStatus.connected).toBe(true);
    expect(afterStatus.detail).toContain("expires in ~6h");
    expect(webProbeCalls).toBe(1);

    // Turning back OFF clears the device flag and immediately stops local web probes.
    expect(service.setAllowLocalAscLogin({ enabled: false }).allowLocalAscLogin).toBe(false);
    expect(await service.getLocalWebSessionStatus()).toBeNull();

    // Env contracts: default isolation sets ASC_BYPASS_KEYCHAIN=1; opted-in local env omits it and preserves ASC_WEB_*.
    const baseEnv = { PATH: "/usr/bin", ASC_BYPASS_KEYCHAIN: "1", ASC_WEB_SESSION_CACHE_BACKEND: "keychain", ASC_PROFILE: "work" };
    const localEnv = ascLocalLoginEnv(baseEnv);
    expect(localEnv.ASC_BYPASS_KEYCHAIN).toBeUndefined();
    expect(localEnv.ASC_CONFIG_PATH).toBeUndefined();
    expect(localEnv.ASC_PROFILE).toBe("work");
    expect(localEnv.ASC_WEB_SESSION_CACHE_BACKEND).toBe("keychain");
    expect(localEnv.ASC_TELEMETRY_DISABLED).toBe("1");

    const combined = ascChildEnvWithLocalLogin(baseEnv, { keyId: "ABCDE12345", issuerId: ISSUER, privateKeyPem: PEM });
    expect(combined.ASC_BYPASS_KEYCHAIN).toBeUndefined();
    expect(combined.ASC_CONFIG_PATH).toBeUndefined();
    expect(combined.ASC_PROFILE).toBeUndefined();
    expect(combined.ASC_WEB_SESSION_CACHE_BACKEND).toBe("keychain");
    expect(combined.ASC_KEY_ID).toBe("ABCDE12345");
    expect(ascArgsUseWebSession(["--verbose", "web", "review", "list"])).toBe(true);
    expect(ascArgsUseWebSession(["apps", "list"])).toBe(false);
  });

  it("finds an Apple ID key that another computer of the same account saves while the connect card checks", async () => {
    const { vault } = fakeVault();
    let account: string | null = "user_a";
    let pulls = 0;
    const service = createAppStoreConnectService({ vault: () => vault, accountUserId: () => account, device: () => fakeDevice().store });
    const adapter = buildIntegrationConnectAdapters({
      appStoreConnect: service,
      account: () => (account ? {
        userId: account,
        // The other computer's upload reaches the account between two reads.
        sync: async () => {
          pulls += 1;
          if (pulls === 2) {
            vault.set("all", "integration", APP_STORE_CONNECT_VAULT_KEY, encodeAppStoreConnectCredential({
              keyId: "ABCDE12345", issuerId: ISSUER, privateKeyPem: PEM, keyName: null,
            }));
          }
        },
      } : null),
    }).appstore!;

    const { signInAccount } = await adapter.status();
    expect(signInAccount).toBe(connectAccountMark("user_a"));
    expect(signInAccount).not.toBe(connectAccountMark("user_b"));

    vi.useFakeTimers();
    try {
      const check = adapter.checkSignIn!("apple_id");
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await check).connected).toBe(true);
      expect(pulls).toBe(2);
    } finally {
      vi.useRealTimers();
    }

    // Signed out, a sign-in on another computer can't reach this one: the card is told nothing.
    account = null;
    expect((await adapter.status()).signInAccount).toBeNull();
  });
});
