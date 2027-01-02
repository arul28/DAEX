import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../shared/sentry/capture", () => ({ captureError: vi.fn() }));
const runReapedCommand = vi.hoisted(() => vi.fn());
vi.mock("../shared/runReapedCommand", () => ({ runReapedCommand }));
vi.mock("../ai/acpExecutables", () => ({
  resolveGrokExecutable: () => ({ path: "/pinned/grok", args: [], source: "pinned" }),
}));

import type { UsageSnapshot } from "../../../shared/types";
import { createGrokQuotaReader, parseGrokUsage } from "./grokLiveQuota";

const snapshotOf = (...accountIds: string[]) =>
  ({ windows: accountIds.map((accountId) => ({ provider: "grok", accountId })) }) as unknown as UsageSnapshot;

/** A 2.0.31 answer, with a later reset. */
const USAGE = {
  status: "ok", plan: "Ultra", period: "weekly", usedPercent: 17.640581279898907, resetsAt: "2099-01-06T22:36:51Z",
  payAsYouGo: { mode: "limited", usedCents: 1240, limitCents: 5000 }, partialFailure: null,
};
const LOGIN = { "cursor::session": { key: "access", refresh_token: "refresh", auth_mode: "oidc", email: null, user_id: "user-1", expires_at: "2099-01-01T00:00:00Z" } };
const OLD_LOGIN = { "https://auth.x.ai::client": { key: "access", refresh_token: "refresh", auth_mode: "oidc", email: "a@example.test" } };

let home: string;
let usage: { exitCode: number; stdout: string; stderr: string };
const signIn = (auth: unknown) => fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify(auth));
const usageRuns = () => runReapedCommand.mock.calls.filter(([, args]) => args.includes("usage"));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-grok-quota-"));
  vi.stubEnv("GROK_HOME", home);
  vi.stubEnv("XAI_API_KEY", "ambient-key");
  vi.useFakeTimers({ toFake: ["Date"] });
  usage = { exitCode: 0, stdout: JSON.stringify(USAGE), stderr: "" };
  runReapedCommand.mockReset();
  runReapedCommand.mockImplementation(async (_command: string, args: string[]) => ({
    timedOut: false, error: null, stderr: "",
    ...(args.includes("usage") ? usage : { exitCode: 0, stdout: JSON.stringify({ userInfo: { email: "ada@example.test" } }) }),
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("Grok Build usage reader", () => {
  it("publishes the plan reading of the signed-in account, never an ambient key's", async () => {
    signIn(LOGIN);
    const reader = createGrokQuotaReader();
    // The tracker's own timer starts nothing.
    expect((await reader.poll({ reason: "automatic" })).disposition).toBe("preserve_previous");
    expect(runReapedCommand).not.toHaveBeenCalled();

    const result = await reader.poll({ reason: "automatic", onScreen: true });
    expect(result).toMatchObject({
      windows: [{ provider: "grok", windowType: "weekly", percentUsed: USAGE.usedPercent, resetsAt: USAGE.resetsAt, accountId: "grok:ada@example.test" }],
      accountEmail: "ada@example.test",
      accountPlan: "Ultra",
      providerMessages: [{ message: "$12.40 of $50.00 pay-as-you-go used" }],
    });
    expect(usageRuns()[0]?.[2].env.XAI_API_KEY).toBeUndefined();
    expect((await reader.poll({ reason: "automatic", onScreen: true })).disposition).toBe("preserve_previous");
    expect(usageRuns()).toHaveLength(1);
  });

  it("starts nothing for a Grok 1.x login, and nothing unasked when DAEX does not use Grok", async () => {
    signIn(OLD_LOGIN);
    const reader = createGrokQuotaReader();
    expect((await reader.poll({ reason: "user" })).disposition).toBe("not_signed_in");
    signIn({ ...OLD_LOGIN, ...LOGIN });
    expect((await reader.poll({ reason: "automatic", onScreen: true, localOnly: true })).disposition).toBe("not_signed_in");
    expect(runReapedCommand).not.toHaveBeenCalled();
    // A Refresh's reading stays through the local-only polls after it.
    expect((await reader.poll({ reason: "user" })).windows).toHaveLength(1);
    expect((await reader.poll({ reason: "automatic", localOnly: true })).disposition).toBe("preserve_previous");
    // Another account's login does not inherit it.
    signIn({ "cursor::session": { ...LOGIN["cursor::session"], user_id: "user-2" } });
    expect((await reader.poll({ reason: "automatic", localOnly: true })).disposition).toBe("not_signed_in");
  });

  it("never leaves one account's percent standing for another", async () => {
    signIn(LOGIN);
    const reader = createGrokQuotaReader();
    await reader.poll({ reason: "user" });
    const previousSnapshot = snapshotOf("grok:ada@example.test");
    // Another login, signed in outside DAEX while nobody looks.
    signIn({ "cursor::session": { ...LOGIN["cursor::session"], user_id: "user-2", email: "bob@example.test" } });
    expect((await reader.poll({ reason: "automatic", previousSnapshot })).disposition).toBe("not_signed_in");
    usage = { exitCode: 1, stdout: "", stderr: "Error: service unavailable" };
    expect(await reader.poll({ reason: "user", previousSnapshot })).toMatchObject({
      errorKind: "unavailable",
      accountEmail: "bob@example.test",
      absentAccounts: [{ accountId: "grok:ada@example.test" }],
    });
    // After a restart nothing ties the saved reading to a login that names no email.
    signIn(LOGIN);
    expect((await createGrokQuotaReader().poll({ reason: "automatic", previousSnapshot })).disposition).toBe("not_signed_in");
    // A file caught half-written is not a sign-out.
    fs.writeFileSync(path.join(home, "auth.json"), "{\"cursor::ses");
    expect((await reader.poll({ reason: "automatic" })).disposition).toBe("preserve_previous");
  });

  it("drops a percent past its reset, and one read while the login changed", async () => {
    signIn(LOGIN);
    const reader = createGrokQuotaReader();
    usage.stdout = JSON.stringify({ ...USAGE, resetsAt: new Date(Date.now() + 30_000).toISOString() });
    const first = await reader.poll({ reason: "user" });
    vi.setSystemTime(Date.now() + 45_000);
    const previousSnapshot = { ...snapshotOf("grok:ada@example.test"), windows: first.windows };
    expect((await reader.poll({ reason: "automatic", onScreen: true, previousSnapshot })).disposition).toBe("not_signed_in");
    const answer = runReapedCommand.getMockImplementation()!;
    runReapedCommand.mockImplementation(async (command: string, args: string[]) => {
      if (args.includes("usage")) signIn({ "cursor::session": { ...LOGIN["cursor::session"], user_id: "user-2" } });
      return answer(command, args);
    });
    vi.setSystemTime(Date.now() + 60_000);
    expect((await reader.poll({ reason: "automatic", onScreen: true, previousSnapshot })).windows).toEqual([]);
  });

  it("reads on a phone's Refresh, and restores a reading the snapshot lost", async () => {
    signIn(LOGIN);
    const reader = createGrokQuotaReader();
    expect((await reader.poll({ reason: "remote", explicitRefresh: true })).windows).toHaveLength(1);
    // Grok switched off, then on again.
    expect((await reader.poll({ reason: "automatic", previousSnapshot: snapshotOf() })).windows).toHaveLength(1);
    expect(usageRuns()).toHaveLength(1);
  });

  it("reports a failed read once, and hides an account Grok refuses", async () => {
    signIn(LOGIN);
    const reader = createGrokQuotaReader();
    usage = { exitCode: 1, stdout: "", stderr: "Error: service unavailable" };
    expect(await reader.poll({ reason: "user" })).toMatchObject({ windows: [], errorKind: "unavailable", errors: [expect.stringContaining("exit 1")] });
    expect((await reader.poll({ reason: "automatic" })).disposition).toBe("preserve_previous");
    vi.setSystemTime(Date.now() + 6 * 60_000);
    usage = { exitCode: 1, stdout: "", stderr: "Error: Not signed in. Run `grok login`." };
    expect((await reader.poll({ reason: "user" })).disposition).toBe("not_signed_in");
  });

  it("never turns an unknown or partly failed answer into a percent", () => {
    for (const status of ["managedByTeam", "apiKey", "modelEndpoint", "selfMetered", "noBillingData"]) {
      expect(parseGrokUsage(JSON.stringify({ status }))).toEqual({ kind: "no_plan" });
    }
    expect(parseGrokUsage(JSON.stringify({ ...USAGE, usedPercent: null, partialFailure: "usage failed" }))).toBeNull();
    expect(parseGrokUsage(JSON.stringify({ ...USAGE, usedPercent: 140 }))).toBeNull();
    expect(parseGrokUsage(JSON.stringify({ ...USAGE, period: "daily" }))).toBeNull();
    expect(parseGrokUsage(JSON.stringify({ status: "somethingNew" }))).toBeNull();
    expect(parseGrokUsage("Plan: Ultra")).toBeNull();
  });
});
