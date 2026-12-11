import { spawn } from "node:child_process";
import crypto, { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  APP_STORE_CONNECT_DEVICE_KEY,
  decodeAppStoreConnectCredential,
  decodeAppStoreConnectVaultBundle,
  emptyAppStoreConnectStatus,
  resolveAppStoreConnectTeam,
  type AppStoreConnectVaultCredential,
} from "../../../shared/appStoreConnect";
import type { AccountVaultWhereChange } from "../../../shared/types/accountVault";
import type { WhereScope } from "../../../shared/whereScope";
import { createAppleIdSignInManager, type AscWebRunner } from "./appleIdSignIn";
import {
  ascArgsSafeForBearerToken,
  ascChildEnv,
  ascChildEnvWithBearerToken,
  mintAppStoreConnectJwt,
  redactAscOutput,
} from "./ascProcess";
import {
  ASC_ALLOWLISTED_SKILLS,
  ASC_SKILLS_COMMIT,
  prependDaexAscPreamble,
  syncAscProjectSkills,
} from "./ascProjectSkills";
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
    const byProject = resolveAppStoreConnectTeam(bundle, { projectKeys: ["repo:github.com/client/app"] });
    expect(byProject.ok && byProject.team.keyId).toBe("ZYXWV98765");
    const byDefault = resolveAppStoreConnectTeam(bundle, { projectKeys: ["repo:github.com/acme/other"] });
    expect(byDefault.ok && byDefault.team.keyId).toBe("ABCDE12345");
    const byName = resolveAppStoreConnectTeam(bundle, { teamSelector: "Client Org" });
    expect(byName.ok && byName.team.keyId).toBe("ZYXWV98765");
    // Explicit unknown or ambiguous selector must never silently fall back to the default team.
    expect(resolveAppStoreConnectTeam(bundle, { teamSelector: "NoSuchTeam" })).toMatchObject({ ok: false, reason: "not_found" });
    const sharedPrefixBundle = {
      ...bundle,
      teams: bundle.teams.map((t, i) => ({ ...t, teamName: i === 0 ? "Acme iOS" : "Acme Enterprise" })),
    };
    expect(resolveAppStoreConnectTeam(sharedPrefixBundle, { teamSelector: "Acme" })).toMatchObject({ ok: false, reason: "ambiguous" });

    // Rotating one team's key without `addTeam` (e.g. from iOS) preserves other teams and bindings.
    const rotated = await service.connect({ keyId: "ROTAT12345", issuerId: ISSUER, privateKeyPem: PEM });
    expect(rotated.teams).toHaveLength(2);
    expect(rotated.keyId).toBe("ROTAT12345");
    expect(rotated.projectTeams).toEqual({ "repo:github.com/client/app": issuer2 });

    // Switching default team updates top-level default; removing team cleans dangling bindings.
    const switched = await service.setDefaultTeam({ teamId: issuer2 });
    expect(switched.keyId).toBe("ZYXWV98765");
    expect(decodeAppStoreConnectCredential(rows.get("appstore")?.value)?.keyId).toBe("ZYXWV98765");

    const afterRemove = await service.removeTeam({ teamId: issuer2 });
    expect(afterRemove.teams).toHaveLength(1);
    expect(afterRemove.keyId).toBe("ROTAT12345");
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
      expect(redactAscOutput(`Bearer ${jwt} myacinfo=secretcookie`)).not.toContain(parts[2]!);
      expect(redactAscOutput(`myacinfo=secretcookie`)).not.toContain("secretcookie");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function run2faHelper(command: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === "win32";
    const child = isWin
      ? spawn("cmd.exe", ["/d", "/s", "/c", command], { windowsVerbatimArguments: true, windowsHide: true })
      : spawn("/bin/sh", ["-c", command], { windowsHide: true });
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.on("error", () => resolve({ code: 1, stdout: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: stdout.trim() }));
  });
}

describe("Apple ID 1-click onboarding & asc project skills", () => {
  const tempRoots: string[] = [];
  afterEach(() => {
    for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  const TEAM_B_ISSUER = "44b2ae10-9876-41a2-b109-123456789abc";

  it("isolates Apple ID session state, runs shell loopback 2FA + team pick + mint, and wipes temp dir", async () => {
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
        const helperRes = await run2faHelper(args[cmdIdx + 1]!);
        expect(helperRes.code).toBe(0);
        observed2faCode = helperRes.stdout;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            publicProviderId: ISSUER,
            availableProviders: [
              { publicProviderId: ISSUER, providerId: 101, name: "Acme Studio" },
              { publicProviderId: TEAM_B_ISSUER, providerId: 202, name: "Client Org" },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "web api-keys list") {
        expect(env.ASC_WEB_PASSWORD).toBeUndefined();
        return { exitCode: 0, stdout: JSON.stringify({ keys: [] }), stderr: "" };
      }
      if (cmd === "web api-keys create") {
        const outDir = args[args.indexOf("--output-dir") + 1]!;
        const p8Path = path.join(outDir, "AuthKey_9A8B7C6D5E.p8");
        fs.writeFileSync(p8Path, `${PEM}\n`, { mode: 0o600 });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ keyId: "9A8B7C6D5E", issuerId: TEAM_B_ISSUER, p8Path, name: "DAEX" }),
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
    expect(afterCode.teams).toHaveLength(2);

    const done = await manager.selectTeam(started.sessionId, TEAM_B_ISSUER);
    expect(done.phase).toBe("completed");
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ keyId: "9A8B7C6D5E", issuerId: TEAM_B_ISSUER, teamName: "Client Org" });
    expect(fs.readdirSync(tempRoot)).toEqual([]);
    expect(seenEnvs.length).toBe(3);
  });

  it("pauses when an active DAEX key already exists instead of blindly duplicating, and wipes temp dir on error", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-appleid-existing-"));
    tempRoots.push(tempRoot);
    let createCalled = false;

    const runner: AscWebRunner = async ({ args }) => {
      const cmd = args.slice(0, 3).join(" ");
      if (cmd === "web auth login") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ publicProviderId: ISSUER, teamName: "Acme Studio", availableProviders: [] }),
          stderr: "",
        };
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
        createCalled = true;
        return { exitCode: 1, stdout: "", stderr: "403 FORBIDDEN: Admin role required" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const manager = createAppleIdSignInManager({
      resolveBinaryPath: async () => "/fake/asc",
      runner,
      tempRoot,
      saveMintedCredential: async () => emptyAppStoreConnectStatus({ connected: true }),
    });

    const started = await manager.start({ appleId: "dev@example.com", password: "pw" });
    expect(started.phase).toBe("existing_key");
    expect(started.existingKey?.keyId).toBe("EXIST12345");
    expect(createCalled).toBe(false);

    const failed = await manager.confirmCreateKey(started.sessionId);
    expect(createCalled).toBe(true);
    expect(failed.phase).toBe("error");
    expect(failed.errorKind).toBe("not_admin");
    expect(failed.suggestManualP8).toBe(true);
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("syncs allowlisted asc skills with DAEX preamble and refuses to overwrite project skills or traverse outside root", async () => {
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
  });
});
