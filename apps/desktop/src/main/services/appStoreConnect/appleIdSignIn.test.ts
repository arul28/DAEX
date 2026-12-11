import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emptyAppStoreConnectStatus, type AppStoreConnectVaultCredential } from "../../../shared/appStoreConnect";
import { classifyAppleIdError, createAppleIdSignInManager, type AscWebRunner } from "./appleIdSignIn";

const TEST_PEM = (generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string).trim();
const TEAM_A_ISSUER = "69a6de7f-1234-47e3-e053-5b8c7c11a4d1";
const TEAM_B_ISSUER = "44b2ae10-9876-41a2-b109-123456789abc";

function run2faHelper(command: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    const match = /^"([^"]+)"\s+"([^"]+)"$/.exec(command.trim());
    if (!match) {
      resolve({ code: 1, stdout: "" });
      return;
    }
    execFile(match[1]!, [match[2]!], (err, stdout) => {
      resolve({ code: err ? 1 : 0, stdout: stdout.trim() });
    });
  });
}

describe("Apple ID 1-click onboarding", () => {
  const tempRoots: string[] = [];
  afterEach(() => {
    for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("isolates session state in an ephemeral dir, runs loopback 2FA + team pick + mint, and wipes temp dir on completion", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "daex-appleid-test-"));
    tempRoots.push(tempRoot);
    const saved: AppStoreConnectVaultCredential[] = [];
    const seenEnvs: NodeJS.ProcessEnv[] = [];
    let observed2faCode = "";

    const runner: AscWebRunner = async ({ args, env }) => {
      seenEnvs.push({ ...env });
      const cmd = args.slice(0, 3).join(" ");
      if (cmd === "web auth login") {
        // Password passed only via env, never argv, with full isolation vars.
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
            publicProviderId: TEAM_A_ISSUER,
            availableProviders: [
              { publicProviderId: TEAM_A_ISSUER, providerId: 101, name: "Acme Studio" },
              { publicProviderId: TEAM_B_ISSUER, providerId: 202, name: "Client Org" },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "web api-keys list") {
        // Password must never leak into subsequent subcommands.
        expect(env.ASC_WEB_PASSWORD).toBeUndefined();
        return { exitCode: 0, stdout: JSON.stringify({ keys: [] }), stderr: "" };
      }
      if (cmd === "web api-keys create") {
        const outDir = args[args.indexOf("--output-dir") + 1]!;
        const p8Path = path.join(outDir, "AuthKey_9A8B7C6D5E.p8");
        fs.writeFileSync(p8Path, `${TEST_PEM}\n`, { mode: 0o600 });
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            keyId: "9A8B7C6D5E",
            issuerId: TEAM_B_ISSUER,
            p8Path,
            name: "DAEX",
          }),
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

    // Ephemeral session directory must be wiped completely once completed.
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
          stdout: JSON.stringify({ publicProviderId: TEAM_A_ISSUER, teamName: "Acme Studio", availableProviders: [] }),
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
    // Ephemeral session directory is wiped even when creation fails.
    expect(fs.readdirSync(tempRoot)).toEqual([]);
  });

  it("classifies Apple -20209 lockout, non-Admin 403, and expired Developer Program agreements into calm guidance", () => {
    expect(classifyAppleIdError("service error -20209 account locked for security reasons", "login")).toMatchObject({
      kind: "locked",
      suggestManualP8: true,
    });
    expect(classifyAppleIdError("HTTP 403 FORBIDDEN: user does not have permission", "create_key")).toMatchObject({
      kind: "not_admin",
      suggestManualP8: true,
    });
    expect(classifyAppleIdError("HTTP 403 FORBIDDEN: Program License Agreement expired", "create_key")).toMatchObject({
      kind: "agreement_expired",
      suggestManualP8: false,
    });
  });
});
