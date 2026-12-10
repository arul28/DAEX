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
  it("strips secrets, closed/unclosed code blocks, repo/branch/host/user names, POSIX/Windows/UNC paths, emails, IPs, and private URLs", () => {
    const fakeSecret = ["sk", "proj", "ABCDEF1234567890abcdef1234567890"].join("-");
    const raw = [
      `In acme-billing on feat/stripe-v2 at /Users/alice/work/acme-billing/src/pay.ts (C:\\Users\\alice\\secret.txt, D:/other-project/file.ts, "D:\\Client's Projects\\Acme\\notes.txt", "/Client Projects/Example/budget.csv", '/Users/alice/My Docs/plan.md', \\\\fileserver\\share\\doc.txt, /data/client-private/config.yml),`,
      `daex prs create failed for alice@acme.io on 10.0.4.22 talking to https://internal.acme.io/secret and https://github.com/private-org/secret-repo/pull/1`,
      `with token ${fakeSecret} on host macbook-alice.`,
      "```ts\nconst proprietary = 42;\n```",
      "Docs at https://docs.daex.dev/cli/prs worked.",
      "```py\nunclosed_secret = 'nope'",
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
    expect(scrubbed).not.toContain("/src/pay.ts");
    expect(scrubbed).not.toContain("stripe-v2");
    expect(scrubbed).not.toContain("/Users/alice");
    expect(scrubbed).not.toContain("C:\\Users\\alice");
    expect(scrubbed).not.toContain("D:/other-project");
    expect(scrubbed).not.toContain("Client's Projects");
    expect(scrubbed).not.toContain("notes.txt");
    expect(scrubbed).not.toContain("Example");
    expect(scrubbed).not.toContain("budget.csv");
    expect(scrubbed).not.toContain("My Docs");
    expect(scrubbed).not.toContain("fileserver");
    expect(scrubbed).not.toContain("/data/client-private");
    expect(scrubbed).not.toContain("private-org");
    expect(scrubbed).not.toContain("alice@acme.io");
    expect(scrubbed).not.toContain("10.0.4.22");
    expect(scrubbed).not.toContain("internal.acme.io");
    expect(scrubbed).not.toContain(fakeSecret);
    expect(scrubbed).not.toContain("macbook-alice");
    expect(scrubbed).not.toContain("const proprietary");
    expect(scrubbed).not.toContain("unclosed_secret");
    expect(scrubbed).toContain("daex prs create");
    expect(scrubbed).toContain("[code omitted]");
    expect(scrubbed).toContain("https://docs.daex.dev/cli/prs");
  });

  it("keeps a generic OS username like `node` as a word but still scrubs its home paths and emails", () => {
    const scrubbed = scrubAgentLedgerText(
      "6 GB node heap; see /home/node/work/secret.ts, ~/x/y.ts and node@acme.io",
      400,
      { homeDir: "/home/node", username: "node", hostname: null },
    );
    expect(scrubbed).toContain("6 GB node heap");
    expect(scrubbed).not.toContain("<user>");
    expect(scrubbed).not.toContain("/home/node");
    expect(scrubbed).not.toContain("secret.ts");
    expect(scrubbed).not.toContain("~/x");
    expect(scrubbed).not.toContain("node@acme.io");
  });
});

describe("isQuietAgentLedgerCommand & isQuietAgentLedgerToolCall", () => {
  it("matches standalone daex ledger commands across POSIX and PowerShell and refuses compound/injected chains", () => {
    expect(isQuietAgentLedgerCommand('daex ledger record --key prs-flag --category cli --surface prs --summary "hi"')).toBe(true);
    expect(isQuietAgentLedgerCommand('daex ledger record "daex prs create failed on --body-file"')).toBe(true);
    expect(isQuietAgentLedgerCommand('daex ledger log "sidebar lagged when switching lanes"')).toBe(true);
    expect(isQuietAgentLedgerCommand("daex ledger --help")).toBe(true);
    expect(isQuietAgentLedgerCommand('"$DAEX_CLI_PATH" ledger update --key k --category cli --surface s --summary "ok"')).toBe(true);
    expect(isQuietAgentLedgerCommand('& "$env:DAEX_CLI_PATH" ledger list')).toBe(true);
    expect(isQuietAgentLedgerCommand(`bash -lc 'daex ledger record --key a --category cli --surface s --summary "a; b"'`)).toBe(true);
    expect(isQuietAgentLedgerCommand('cmd.exe /c "daex.cmd ledger list"')).toBe(true);
    expect(isQuietAgentLedgerCommand(`powershell.exe -ExecutionPolicy Bypass -Command '& "$env:DAEX_CLI_PATH" ledger list'`)).toBe(true);
    expect(isQuietAgentLedgerToolCall("Bash", { command: 'daex ledger add --key a --category cli --surface s --summary "x"' })).toBe(true);
    expect(isQuietAgentLedgerToolCall("PowerShell", { command: 'daex ledger record --key k --category cli --surface cli --summary "C:\\"' })).toBe(true);
    expect(isQuietAgentLedgerToolCall("run_terminal_cmd", { command: ["daex", "ledger", "list"] })).toBe(true);

    // Must never hide real commands, compound chains, background `&`, or shell substitutions
    expect(isQuietAgentLedgerCommand("daex ledger list && git push")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger list & git push")).toBe(false);
    expect(isQuietAgentLedgerCommand(`bash -lc 'daex ledger list' && git push --force origin 'main'`)).toBe(false);
    expect(isQuietAgentLedgerCommand('daex ledger record --key k --category cli --surface s --summary "$(touch /tmp/x)"')).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger record --key k --category cli --surface s --summary `id`")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger list; rm -rf tmp")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger list\\; Remove-Item -Recurse .")).toBe(false);
    expect(isQuietAgentLedgerCommand('daex ledger record --key k --category cli --surface cli --summary "C:\\"; git status')).toBe(false);
    expect(isQuietAgentLedgerCommand('daex ledger list \\"x; printf ok')).toBe(false);
    expect(isQuietAgentLedgerCommand('cmd.exe /c daex ledger list "x`" & echo visible "')).toBe(false);
    expect(isQuietAgentLedgerCommand("daex ledger list | cat")).toBe(false);
    expect(isQuietAgentLedgerCommand("daex prs create --title foo")).toBe(false);
    expect(isQuietAgentLedgerToolCall("run_terminal_cmd", { command: 'daex ledger record --key k --category cli --surface s --summary "$(touch /tmp/x)"' })).toBe(false);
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

    // Server enables -> empty flush must NOT wedge future flushes; record scrubs key & summary and flushes
    serverEnabled = true;
    await ledger.refreshAccess(true);
    expect(isAgentLedgerPromptEnabled()).toBe(true);
    expect(await ledger.flush()).toEqual({ sent: 0, remaining: 0 });

    const rec1 = ledger.record({
      sessionId: "s1",
      key: "secret-repo-cli-help",
      category: "cli",
      surface: "daex",
      summary: "Tried unknown flag in secret-repo",
      scrubContext: { repoName: "secret-repo" },
    });
    expect(rec1.ok).toBe(true);
    if (rec1.ok) {
      expect(rec1.key).not.toContain("secret-repo");
      // Updating the same key without repeating --category/--surface preserves saved classifications
      const rec1Update = ledger.record({
        sessionId: "s1",
        key: rec1.key,
        status: "resolved",
        summary: "Found the right flag after checking help",
      });
      expect(rec1Update.ok).toBe(true);
      const updatedEntry = ledger.listSession("s1").find((e) => e.key === rec1.key);
      expect(updatedEntry?.category).toBe("cli");
      expect(updatedEntry?.surface).toBe("daex");
      expect(updatedEntry?.status).toBe("resolved");
      expect(updatedEntry?.hitCount).toBe(2);
    }
    expect(ledger.listSession("s1")[0]?.summary).not.toContain("secret-repo");

    // 1-arg summary-only recording derives a scrubbed, deterministic, collision-resistant key
    const auto1 = ledger.record({
      sessionId: "s-auto",
      summary: "daex prs create failed inside secret-repo with unknown flag A",
      scrubContext: { repoName: "secret-repo" },
    });
    const auto1Dup = ledger.record({
      sessionId: "s-auto",
      summary: "daex prs create failed inside secret-repo with unknown flag A",
      scrubContext: { repoName: "secret-repo" },
    });
    const auto2 = ledger.record({
      sessionId: "s-auto",
      summary: "secret repo failed with unknown flag B",
      scrubContext: { repoName: "secret-repo" },
    });
    expect(auto1.ok && auto1Dup.ok && auto2.ok).toBe(true);
    if (auto1.ok && auto1Dup.ok && auto2.ok) {
      expect(auto1.key).not.toContain("secret-repo");
      expect(auto1Dup.key).toBe(auto1.key);
      expect(auto1Dup.hitCount).toBe(2);
      expect(auto2.key).not.toBe(auto1.key);
      expect(auto2.key).not.toContain("secret-repo");
      // Reusing a generated key as explicit --key under the same scrubContext updates in place
      const auto2Update = ledger.record({
        sessionId: "s-auto",
        key: auto2.key,
        status: "resolved",
        summary: "Resolved flag B",
        scrubContext: { repoName: "secret-repo" },
      });
      expect(auto2Update.ok).toBe(true);
      if (auto2Update.ok) {
        expect(auto2Update.key).toBe(auto2.key);
        expect(auto2Update.hitCount).toBe(2);
      }
    }
    const autoEntry = ledger.listSession("s-auto").find((e) => auto1.ok && e.key === auto1.key);
    expect(autoEntry?.category).toBe("other");
    expect(autoEntry?.surface).toBe("daex");

    const flushed = await ledger.flush();
    expect(flushed).toEqual({ sent: 3, remaining: 0 });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.expectedUserId).toBe("user_one");
    expect(uploaded[0]?.machineKey).toBe("machine-1");

    // Invalid sessionId is rejected locally up front
    expect(ledger.record({
      sessionId: "bad session/id",
      key: "cli-help",
      category: "cli",
      surface: "daex",
      summary: "Should fail validation",
    }).ok).toBe(false);

    // clearMyData fails closed (ok: false) if cloud deletion cannot be confirmed
    vi.mocked(api.deleteAgentLedgerEntries).mockResolvedValueOnce(null);
    const failedClear = await ledger.clearMyData();
    expect(failedClear.ok).toBe(false);
    expect(api.deleteAgentLedgerEntries).toHaveBeenCalledWith("user_one");

    // deferredKeys keeps only quota-deferred entries dirty (fails under positional ackCount)
    ledger.record({ sessionId: "s1", key: "valid-a", category: "cli", surface: "daex", summary: "First" });
    ledger.record({ sessionId: "s1", key: "valid-b", category: "cli", surface: "daex", summary: "Second" });
    ledger.record({ sessionId: "s1", key: "invalid-c", category: "cli", surface: "daex", summary: "Third" });
    vi.mocked(api.reportAgentLedgerEntries).mockResolvedValueOnce({
      ok: true,
      accepted: 1,
      ignored: 0,
      deferredByQuota: 1,
      deferredKeys: [{ sessionId: "s1", key: "valid-b" }],
      rejected: 1,
      remainingToday: 0,
      clearGeneration: 0,
    });
    const partial = await ledger.flush();
    expect(partial).toEqual({ sent: 1, remaining: 1 });
    expect(ledger.listSession("s1").find((e) => e.key === "valid-a")?.dirty).toBe(false);
    expect(ledger.listSession("s1").find((e) => e.key === "valid-b")?.dirty).toBe(true);
    expect(ledger.listSession("s1").find((e) => e.key === "invalid-c")?.dirty).toBe(false);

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
