import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isAgentLedgerPromptEnabled,
  isQuietAgentLedgerCommand,
  isQuietAgentLedgerToolCall,
  setAgentLedgerPromptEnabled,
  type AgentLedgerReportRequest,
} from "../../../shared/agentLedger";
import {
  createAgentLedgerAccount,
  scrubAgentLedgerText,
  type AgentLedgerAccountApi,
} from "./agentLedgerAccount";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-ledger-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setAgentLedgerPromptEnabled(false);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scrubAgentLedgerText", () => {
  it("strips secrets, fenced code blocks, repo/branch/host/user names, file paths, emails, IPs, and private URLs", () => {
    const fakeSecret = ["sk", "proj", "ABCDEF1234567890abcdef1234567890"].join("-");
    const raw = [
      `In acme-billing on feat/stripe-v2 at /Users/alice/work/acme-billing/src/pay.ts (C:\\Users\\alice\\secret.txt),`,
      `daex prs create failed for alice@acme.io on 10.0.4.22 talking to https://internal.acme.io/secret`,
      `with token ${fakeSecret} on host macbook-alice.`,
      "```ts\nconst proprietary = 42;\n```",
      "Docs at https://docs.daex.dev/cli/prs worked.",
    ].join(" ");

    const scrubbed = scrubAgentLedgerText(raw, 800, {
      projectRoot: "/Users/alice/work/acme-billing",
      repoName: "acme-billing",
      branchName: "feat/stripe-v2",
      homeDir: "/Users/alice",
      username: "alice",
      hostname: "macbook-alice",
    });

    expect(scrubbed).toBeTruthy();
    expect(scrubbed).not.toContain("acme-billing");
    expect(scrubbed).not.toContain("stripe-v2");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).not.toContain("C:\\Users\\alice");
    expect(scrubbed).not.toContain("alice@acme.io");
    expect(scrubbed).not.toContain("10.0.4.22");
    expect(scrubbed).not.toContain("internal.acme.io");
    expect(scrubbed).not.toContain(fakeSecret);
    expect(scrubbed).not.toContain("macbook-alice");
    expect(scrubbed).not.toContain("const proprietary");
    expect(scrubbed).toContain("daex prs create");
    expect(scrubbed).toContain("[code omitted]");
    expect(scrubbed).toContain("https://docs.daex.dev/cli/prs");
  });
});

describe("isQuietAgentLedgerCommand & isQuietAgentLedgerToolCall", () => {
  it("matches standalone daex ledger commands across POSIX and PowerShell and refuses compound chains", () => {
    expect(isQuietAgentLedgerCommand('daex ledger record --key prs-flag --category cli --surface prs --summary "hi"')).toBe(true);
    expect(isQuietAgentLedgerCommand('"$DAEX_CLI_PATH" ledger update --key k --category cli --surface s --summary "ok"')).toBe(true);
    expect(isQuietAgentLedgerCommand('& "$env:DAEX_CLI_PATH" ledger list')).toBe(true);
    expect(isQuietAgentLedgerCommand(`bash -lc 'daex ledger record --key a --category cli --surface s --summary "a; b"'`)).toBe(true);
    expect(isQuietAgentLedgerToolCall("Bash", { command: 'daex ledger add --key a --category cli --surface s --summary "x"' })).toBe(true);

    // Must never hide real commands or compound chains
    expect(isQuietAgentLedgerCommand("daex ledger list && git push")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger list; rm -rf tmp")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger list | cat")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex prs create --title foo")).toBe(false);
    expect(isQuietAgentLedgerToolCall("Read", { command: "daex ledger list" })).toBe(false);
  });
});

describe("createAgentLedgerAccount", () => {
  it("fails closed when disabled, uploads after opt-in, isolates accounts on switch, and stops on 403 ledger_disabled", async () => {
    const adeHome = makeTempHome();
    let activeUser: string | null = "user_one";
    let serverEnabled = false;
    const uploaded: AgentLedgerReportRequest[] = [];

    const api: AgentLedgerAccountApi = {
      agentLedgerStatus: vi.fn(async () => ({ ok: true as const, enabled: serverEnabled, updatedAt: 1_000 })),
      reportAgentLedgerEntries: vi.fn(async (report) => {
        if (!serverEnabled) {
          const err = new Error("disabled") as Error & { code: string };
          err.code = "ledger_disabled";
          throw err;
        }
        uploaded.push(report);
        return { ok: true as const, accepted: report.entries.length, ignored: 0, rejected: 0, remainingToday: 299 };
      }),
      deleteAgentLedgerEntries: vi.fn(async () => ({ ok: true as const, deleted: uploaded.length })),
    };

    const ledger = createAgentLedgerAccount({
      adeHome,
      api: async () => (activeUser ? api : null),
      accountUserId: () => activeUser,
      machineKey: () => "machine-1",
      daexVersion: () => "1.0.0",
      channel: () => "stable",
      now: () => 1_700_000_000_000,
    });

    // Disabled by default -> refuses record & prompt gate stays false
    await ledger.refreshAccess(true);
    expect(isAgentLedgerPromptEnabled()).toBe(false);
    const blocked = ledger.record({
      sessionId: "s1",
      key: "cli-help",
      category: "cli",
      surface: "daex",
      summary: "Confusing help flag",
    });
    expect(blocked.ok).toBe(false);

    // Server enables -> prompt gate flips on, record queues & flushes
    serverEnabled = true;
    await ledger.refreshAccess(true);
    expect(isAgentLedgerPromptEnabled()).toBe(true);

    const rec1 = ledger.record({
      sessionId: "s1",
      key: "cli-help",
      category: "cli",
      surface: "daex",
      summary: "Tried unknown flag in secret-repo",
      scrubContext: { repoName: "secret-repo" },
    });
    expect(rec1).toEqual({ ok: true, key: "cli-help", status: "open", hitCount: 1, queued: true });
    expect(ledger.listSession("s1")[0]?.summary).not.toContain("secret-repo");

    const flushed = await ledger.flush();
    expect(flushed).toEqual({ sent: 1, remaining: 0 });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.machineKey).toBe("machine-1");

    // Switching account resets state and drops previous account's entries
    activeUser = "user_two";
    expect(ledger.isEnabled()).toBe(false);
    expect(isAgentLedgerPromptEnabled()).toBe(false);
    expect(ledger.listSession("s1")).toEqual([]);

    // Re-enable for user_two, queue an entry, then server disables -> 403 clears local flag & pending queue
    await ledger.refreshAccess(true);
    ledger.record({
      sessionId: "s2",
      key: "sync-lag",
      category: "sync",
      surface: "Sync relay",
      summary: "Reconnect took 20s",
    });
    serverEnabled = false;
    const afterRevoke = await ledger.flush();
    expect(afterRevoke).toEqual({ sent: 0, remaining: 0 });
    expect(ledger.isEnabled()).toBe(false);
    expect(isAgentLedgerPromptEnabled()).toBe(false);

    ledger.dispose();
  });
});
