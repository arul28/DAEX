import { describe, expect, it } from "vitest";
import {
  buildClaudeToolApprovalOptions,
  claudeToolApprovalFlags,
} from "./claudePermissionDialog";

describe("claude permission dialog options", () => {
  it("reads both SDK ask flags from either camelCase or snake_case options", () => {
    expect(claudeToolApprovalFlags({ defaultToNo: true, suppressAlwaysAllowRule: true })).toEqual({
      defaultToNo: true,
      suppressAlwaysAllowRule: true,
    });
    expect(claudeToolApprovalFlags({ default_to_no: true, suppress_always_allow_rule: true })).toEqual({
      defaultToNo: true,
      suppressAlwaysAllowRule: true,
    });
    expect(claudeToolApprovalFlags({ defaultToNo: false })).toEqual({
      defaultToNo: false,
      suppressAlwaysAllowRule: false,
    });
    expect(claudeToolApprovalFlags({})).toEqual({ defaultToNo: false, suppressAlwaysAllowRule: false });
    expect(claudeToolApprovalFlags(null)).toEqual({ defaultToNo: false, suppressAlwaysAllowRule: false });
    expect(claudeToolApprovalFlags([])).toEqual({ defaultToNo: false, suppressAlwaysAllowRule: false });
  });

  it.each([
    { name: "a rule decided it", options: { decisionReasonType: "rule" } },
    { name: "the ask names its rule", options: { matchedAskRule: "Bash(rm:*)" } },
  ])("offers no session-wide answer when the user's own ask rule raised it: $name", ({ options }) => {
    const flags = claudeToolApprovalFlags(options);
    expect(flags.askRuleForced).toBe(true);
    expect(buildClaudeToolApprovalOptions(flags).map((option) => option.value)).toEqual(["allow", "deny"]);
    expect(claudeToolApprovalFlags({ decisionReasonType: "mode" }).askRuleForced).toBeUndefined();
  });

  it("omits a recommended Allow and the session override on elevated-risk asks", () => {
    expect(buildClaudeToolApprovalOptions({ defaultToNo: true, suppressAlwaysAllowRule: false })).toEqual([
      { label: "Allow", value: "allow" },
      { label: "Deny", value: "deny" },
    ]);
  });

  it("drops Allow for Session when the SDK suppresses the always-allow rule", () => {
    expect(buildClaudeToolApprovalOptions({ defaultToNo: false, suppressAlwaysAllowRule: true })).toEqual([
      { label: "Allow", value: "allow" },
      { label: "Deny", value: "deny" },
    ]);
  });

  it("keeps Allow recommended plus the session allow on ordinary asks", () => {
    expect(buildClaudeToolApprovalOptions({ defaultToNo: false, suppressAlwaysAllowRule: false }, "Allow this command for this chat")).toEqual([
      { label: "Allow", value: "allow", recommended: true },
      { label: "Allow this command for this chat", value: "allow_session" },
      { label: "Deny", value: "deny" },
    ]);
  });
});
