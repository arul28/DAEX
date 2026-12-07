import { describe, expect, it } from "vitest";
import { isUsageLimitFailureText } from "../../../shared/usageLimitResumePresentation";
import type { AgentChatEventEnvelope } from "../../../shared/types";
import type { UsageAccount, UsageWindow } from "../../../shared/types/usage";
import {
  buildSubagentFailureSummary,
  formatCrossAccountFailureHint,
  latestTurnErrorMessage,
  resolveSubagentFailureKind,
  subagentFailureHeadline,
} from "./spawnFailureDiagnostics";

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const inHours = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

function account(partial: Partial<UsageAccount> & Pick<UsageAccount, "id" | "provider">): UsageAccount {
  return { machines: [], ...partial };
}

function window(accountId: string, provider: UsageWindow["provider"], percentUsed: number, resetsAt: string, windowType: UsageWindow["windowType"] = "five_hour"): UsageWindow {
  return { provider, accountId, windowType, percentUsed, resetsAt, resetsInMs: Date.parse(resetsAt) - NOW };
}

describe("subagent failure headline and kind", () => {
  it("leads a usage limit with words the timeline folds as a limit, bounded", () => {
    const headline = subagentFailureHeadline("usage_limit", `Out of credits for now. ${"x".repeat(400)}`);
    expect(headline.startsWith("Usage limit reached: Out of credits")).toBe(true);
    expect(headline.length).toBeLessThanOrEqual(200);
    expect(isUsageLimitFailureText(headline)).toBe(true);
    expect(subagentFailureHeadline("usage_limit", null)).toBe("Usage limit reached.");
  });

  it("keeps the real error, and says Turn failed only with no words at all", () => {
    expect(subagentFailureHeadline("server_overloaded", "  Overloaded:\n try again  ")).toBe("Overloaded: try again");
    expect(subagentFailureHeadline(undefined, "")).toBe("Turn failed.");
  });

  it("classifies a usage limit above its rate-limit kind, and sign-in categories as auth", () => {
    expect(resolveSubagentFailureKind({ turnErrorKind: "rate_limit", failureMessage: "You've hit your 5-hour limit" })).toBe("usage_limit");
    expect(resolveSubagentFailureKind({ turnErrorKind: "other", usageLimitTurn: true })).toBe("usage_limit");
    expect(resolveSubagentFailureKind({ turnErrorKind: "permission", turnErrorCategory: "agent_cli_auth" })).toBe("auth");
    expect(resolveSubagentFailureKind({ turnErrorCategory: "network" })).toBe("network");
    expect(resolveSubagentFailureKind({ turnErrorCategory: "unknown" })).toBeUndefined();
  });

  it("reads the turn's error from history after a restart without bleeding across turns", () => {
    const history = [
      { sessionId: "c", timestamp: "", event: { type: "error", message: "older", turnId: "t1" } },
      { sessionId: "c", timestamp: "", event: { type: "error", message: "untagged-t1" } },
      { sessionId: "c", timestamp: "", event: { type: "done", turnId: "t1", status: "failed" } },
      { sessionId: "c", timestamp: "", event: { type: "error", message: "Quota exceeded", turnId: "t2" } },
      { sessionId: "c", timestamp: "", event: { type: "done", turnId: "t2", status: "failed" } },
      { sessionId: "c", timestamp: "", event: { type: "user_message", text: "retry" } },
      { sessionId: "c", timestamp: "", event: { type: "done", turnId: "t3", status: "failed" } },
    ] as unknown as AgentChatEventEnvelope[];
    expect(latestTurnErrorMessage(history, "t2")).toBe("Quota exceeded");
    expect(latestTurnErrorMessage(history, "t1")).toBe("older");
    expect(latestTurnErrorMessage(history, "t3")).toBeNull();
    expect(latestTurnErrorMessage(history, "t9")).toBeNull();
  });
});

describe("cross-account quota hint", () => {
  it("names a local account with room and one signed in only on other machines, for any provider", () => {
    const snapshot = {
      windows: [
        window("antigravity:me@x.com", "antigravity", 100, inHours(2)),
        window("antigravity:work@x.com", "antigravity", 40, inHours(3)),
        window("antigravity:remote@x.com", "antigravity", 6, inHours(4)),
      ],
      accounts: [
        account({ id: "antigravity:me@x.com", provider: "antigravity", email: "me@x.com" }),
        account({ id: "antigravity:work@x.com", provider: "antigravity", email: "work@x.com" }),
        account({
          id: "antigravity:remote@x.com",
          provider: "antigravity",
          email: "remote@x.com",
          notSignedInHere: true,
          machines: [{ label: "Mac Studio" }, { label: "MacBook" }],
        }),
      ],
    };
    // Two local rows: the child names its own account by id.
    const hint = formatCrossAccountFailureHint({
      provider: "antigravity",
      currentInstanceId: "me@x.com",
      failureKind: "usage_limit",
      snapshot,
      nowMs: NOW,
    });
    expect(hint).toContain("This Antigravity account (me@x.com) is at its 5-hour limit; it resets in 2h (2026-12-06 14:00 UTC).");
    expect(hint).toContain("Another Antigravity account (work@x.com, 60% left) is signed in on this computer and has room.");
    expect(hint).toContain("Another Antigravity account (remote@x.com, 94% left) is signed in on Mac Studio, MacBook — not on this computer.");
  });

  it("skips signed-out logins and copies of the same login, names the binding exhausted window, and qualifies unpolled alternates", () => {
    const snapshot = {
      windows: [
        window("claude:claude", "claude", 100, inHours(2), "five_hour"),
        window("claude:claude", "claude", 100, inHours(6), "weekly"),
        window("claude:copy", "claude", 0, inHours(3)),
        window("claude:gone", "claude", 0, inHours(3)),
        window("claude:full", "claude", 100, inHours(1)),
      ],
      accounts: [
        account({ id: "claude:claude", provider: "claude", instanceId: "claude", email: "me@x.com" }),
        account({ id: "claude:copy", provider: "claude", instanceId: "copy", email: "ME@x.com" }),
        account({ id: "claude:gone", provider: "claude", instanceId: "gone", email: "gone@x.com", login: "signed_out" }),
        account({ id: "claude:full", provider: "claude", instanceId: "full", email: "full@x.com" }),
      ],
    };
    const hint = formatCrossAccountFailureHint({ provider: "claude", currentInstanceId: "claude", failureKind: "usage_limit", snapshot, nowMs: NOW });
    expect(hint).not.toContain("gone@x.com");
    expect(hint).not.toContain("Another Claude account");
    // Weekly resets at +6h (after 5-hour at +2h), so weekly is the binding window named with the +6h reset.
    expect(hint).toContain("is at its weekly limit; it resets in 6h");
    expect(hint).toContain("No other Claude account has room; the soonest reset is in 1h (2026-12-06 13:00 UTC) (full@x.com).");

    // An unpolled alternate (or one with only non-finite readings) must not trigger "No other account has room".
    const withUnpolled = {
      windows: [
        ...snapshot.windows,
        { provider: "claude" as const, accountId: "claude:unpolled", windowType: "weekly" as const, percentUsed: Number.NaN },
      ],
      accounts: [
        ...snapshot.accounts,
        account({ id: "claude:unpolled", provider: "claude", instanceId: "unpolled", email: "unpolled@x.com" }),
      ],
    };
    const qualified = formatCrossAccountFailureHint({ provider: "claude", currentInstanceId: "claude", failureKind: "usage_limit", snapshot: withUnpolled, nowMs: NOW });
    expect(qualified).not.toContain("No other Claude account has room");
    expect(qualified).toContain("1 other account has no usage reading yet.");
  });

  it("adds nothing for other failures, and never breaks the summary without a snapshot", () => {
    expect(formatCrossAccountFailureHint({ provider: "codex", failureKind: "network", snapshot: { windows: [], accounts: [] }, nowMs: NOW })).toBeNull();
    expect(buildSubagentFailureSummary({ provider: "codex", failureKind: "usage_limit", failureMessage: "429 quota exceeded", snapshot: null })).toBe("Usage limit reached: 429 quota exceeded");
  });
});
