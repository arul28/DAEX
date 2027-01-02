import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captureError = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/sentry/capture", () => ({ captureError }));
const runReapedCommand = vi.hoisted(() => vi.fn());
vi.mock("../shared/runReapedCommand", () => ({ runReapedCommand }));
vi.mock("../ai/providerCredentialSources", () => ({ probeMacosLoginKeychainUnlockState: async () => "unlocked" }));
vi.mock("../ai/providerLoginChanged", () => ({ noteProviderIdentityChanged: vi.fn() }));
vi.mock("../shared/offThreadSpawn", () => ({
  execFileAuto: async () => ({ exitCode: process.platform === "darwin" ? 44 : 0, stdout: "([], [])", stderr: "" }),
}));
vi.mock("../ai/acpExecutables", () => ({
  resolveAcpExecutable: () => ({ path: "/pinned/agy", args: [], source: "pinned" }),
}));

import * as keyStore from "../ai/apiKeyStore";
import { readAntigravityTokenFileEmail, hasWindowsCmdkeyTarget, invalidateAntigravityAuthCache, parseKeychainCreatedAtMs } from "../ai/antigravityAuth";
import { createAntigravityQuotaReader, resolveAntigravityAccountEmail, type AntigravityEmailSources } from "./antigravityLiveQuota";

const USAGE_STDOUT = JSON.stringify({
  command: {
    name: "usage",
    data: {
      groups: [{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.6, reset_time: "2099-01-01T00:00:00Z" }] }],
    },
  },
});
const CREDITS_STDOUT = JSON.stringify({ command: { name: "credits", data: { remaining_credits: 0 } } });

const jwt = (claims: Record<string, unknown>): string =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

let home: string;
const cliDir = () => path.join(home, ".gemini", "antigravity-cli");
const writeToken = (body: Record<string, unknown>): void => {
  fs.mkdirSync(cliDir(), { recursive: true });
  fs.writeFileSync(path.join(cliDir(), "antigravity-oauth-token"), JSON.stringify(body));
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agy-email-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  invalidateAntigravityAuthCache();
  runReapedCommand.mockReset();
  runReapedCommand.mockImplementation(async (_cmd: string, args: string[]) => ({
    exitCode: 0,
    stdout: args.includes("/usage") ? USAGE_STDOUT : CREDITS_STDOUT,
    stderr: "",
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateAntigravityAuthCache();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Antigravity account email", () => {
  it("names a file-store reading by the token's email only, so windows and account share one id", async () => {
    writeToken({
      token: { access_token: "ya29.secret-access", refresh_token: "1//secret-refresh" },
      id_token: jwt({ email: "Person@Example.com", sub: "123" }),
    });
    const reader = createAntigravityQuotaReader();
    const result = await reader.poll({ reason: "user" });

    expect(result.disposition ?? "fresh").toBe("fresh");
    const fresh = result as { windows: Array<{ accountId?: string }>; accountEmail?: string };
    expect(fresh.accountEmail).toBe("Person@Example.com");
    expect(fresh.windows.length).toBeGreaterThan(0);
    // `usageAccountId` lower-cases: the same id `stampProviderAccounts` gives the row.
    expect(fresh.windows.every((window) => window.accountId === "antigravity:person@example.com")).toBe(true);
    // Nothing of the token leaves the reader.
    expect(JSON.stringify(result)).not.toMatch(/secret-access|secret-refresh|e30\./);
  });

  it("prefers id_token_email and returns no email on a key method even with a token file", async () => {
    writeToken({ token: { refresh_token: "r" }, id_token_email: "win@example.com", id_token: jwt({ email: "other@example.com" }) });
    expect(await resolveAntigravityAccountEmail()).toBe("win@example.com");

    fs.writeFileSync(path.join(cliDir(), "settings.json"), JSON.stringify({ auth: { type: "gemini-api-key" } }));
    expect(await resolveAntigravityAccountEmail()).toBeNull();
  });

  it("rejects malformed claims and oversized unified tokens without falling back to a stale file", () => {
    writeToken({ id_token_email: "old@example.com" });
    const unified = path.join(cliDir(), "antigravity-oauth-token-unified");
    for (const [value, expected] of [["new@example.com", "new@example.com"], ["<bad@example.com>", null], ["a".repeat(262144) + "@x.test", null]]) {
      fs.writeFileSync(unified, JSON.stringify({ id_token: jwt({ email: value }) }));
      fs.utimesSync(unified, Date.now() / 1000 + 5, Date.now() / 1000 + 5);
      expect(readAntigravityTokenFileEmail()).toEqual({ exists: true, email: expected });
    }
  });

  it("reads keyring email via agy status without vault allow and preserves cdat parsing across hourly refreshes", async () => {
    const statusEmail = vi.fn(async () => "a@example.com");
    const sources = (keyringItemExists: boolean): AntigravityEmailSources => ({
      method: () => null,
      tokenFile: () => ({ exists: false, email: null }),
      keyringItemExists: async () => keyringItemExists,
      statusEmail,
    });
    // Hourly `security add-generic-password -U` updates mdat while preserving cdat.
    const refreshedStdout = `    "cdat"<timedate>=0x00 "20261201115900Z\\000"\n    "mdat"<timedate>=0x00 "20261201140000Z\\000"`;
    expect(parseKeychainCreatedAtMs(refreshedStdout)).toBe(Date.UTC(2026, 11, 1, 11, 59, 0));
    expect(await resolveAntigravityAccountEmail(sources(true))).toBe("a@example.com");
    expect(statusEmail).toHaveBeenCalledTimes(1);
    expect(await resolveAntigravityAccountEmail(sources(false))).toBeNull();
    expect(statusEmail).toHaveBeenCalledTimes(1);
    expect(await resolveAntigravityAccountEmail({
      ...sources(true), tokenFile: () => ({ exists: true, email: "stale@example.com" }),
    })).toBe("a@example.com");
  });
});

describe("Antigravity peer read request", () => {
  it("starts one read per cache window and refuses while a read runs", async () => {
    writeToken({ token: { refresh_token: "r" }, id_token_email: "a@example.com" });
    const reader = createAntigravityQuotaReader();
    const now = Date.now();

    expect(reader.requestRead(now)).toBe(true);
    const polled = reader.poll({ reason: "automatic" });
    // Single flight: a second peer while agy runs gets no second read.
    expect(reader.requestRead(now)).toBe(false);
    await polled;
    expect(runReapedCommand).toHaveBeenCalledTimes(2);

    // The fresh reading stands for the 5 min cache.
    expect(reader.requestRead(Date.now() + 4 * 60_000)).toBe(false);
    expect(reader.requestRead(Date.now() + 5 * 60_000 + 1)).toBe(true);
  });

  it.each([
    { command: "/usage", phase: "usage_command" },
    { command: "/credits", phase: "credits_command" },
  ])("reports a stalled $command once at the shared quota deadline", async ({ command, phase }) => {
    vi.useFakeTimers();
    try {
      writeToken({ id_token_email: "a@example.com" });
      captureError.mockClear();
      runReapedCommand.mockImplementation(async (_cmd, args: string[], options) => {
        if (!args.includes(command)) return { exitCode: 0, stdout: args.includes("/usage") ? USAGE_STDOUT : "", stderr: "" };
        return new Promise(resolve => {
          setTimeout(() => resolve({ exitCode: null, timedOut: true }), options.timeoutMs);
        });
      });
      const reading = createAntigravityQuotaReader().poll({ reason: "user" });
      await vi.advanceTimersByTimeAsync(12_000);
      await reading;
      expect(captureError).toHaveBeenCalledTimes(1);
      expect(captureError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
        level: "warning",
        tags: { area: "antigravity_live_quota", step: "timeout" },
        fingerprint: ["usage", "antigravity_live_quota", "timeout"],
        extra: { antigravityQuotaPhase: phase },
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips Google quota for a saved Gemini fallback with no recorded method", async () => {
    vi.spyOn(keyStore, "getApiCredentialKey").mockReturnValue("test-gemini-key");
    const reader = createAntigravityQuotaReader();
    expect(await resolveAntigravityAccountEmail()).toBeNull();
    expect(await reader.poll({ reason: "user" })).toEqual({ windows: [], errors: [] });
    expect(reader.requestRead(Date.now() + 10 * 60_000)).toBe(false);
    expect(runReapedCommand).not.toHaveBeenCalled();
  });

  it("refuses when there is no account quota to read (a key method)", async () => {
    // A key method, not an absent sign-in: that check would ask this machine's real keyring.
    fs.mkdirSync(cliDir(), { recursive: true });
    fs.writeFileSync(path.join(cliDir(), "settings.json"), JSON.stringify({ auth: { type: "gemini-api-key" } }));
    const reader = createAntigravityQuotaReader();
    await reader.poll({ reason: "user" });
    expect(reader.requestRead(Date.now() + 10 * 60_000)).toBe(false);
    expect(runReapedCommand).not.toHaveBeenCalled();
  });
});

describe("hasWindowsCmdkeyTarget", () => {
  it("rejects empty cmdkey output even when the header echoes the target, and matches target lines", () => {
    expect(hasWindowsCmdkeyTarget("\nCurrently stored credentials:\n\n* NONE *\n", "gemini:antigravity")).toBe(false);
    expect(hasWindowsCmdkeyTarget("\nCurrently stored credentials for gemini:antigravity:\n\n* NONE *\n", "gemini:antigravity")).toBe(false);
    expect(hasWindowsCmdkeyTarget("    Target: LegacyGeneric:target=gemini:antigravity\n    Type: Generic\n", "gemini:antigravity")).toBe(true);
    expect(hasWindowsCmdkeyTarget("    Ziel: LegacyGeneric:target=gemini:antigravity\n", "gemini:antigravity")).toBe(true);
    expect(hasWindowsCmdkeyTarget("    Target: gemini:antigravity\n", "gemini:antigravity")).toBe(true);
    expect(hasWindowsCmdkeyTarget("    Target: LegacyGeneric:target=gemini:antigravity-other\n", "gemini:antigravity")).toBe(false);
    expect(hasWindowsCmdkeyTarget("    Target: Domain:foo:gemini:antigravity\n", "gemini:antigravity")).toBe(false);
  });
});
