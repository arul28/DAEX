import type { PendingInputOption } from "./types/chat";

/** The approval values that answer the decision question. */
const CLAUDE_APPROVAL_ALLOW_VALUE = "allow";
const CLAUDE_APPROVAL_DENY_VALUE = "deny";
/** The approval value that persists a session-wide allow. */
const CLAUDE_APPROVAL_ALLOW_SESSION_VALUE = "allow_session";

/**
 * Whether an approval's option list offers the session-wide choice.
 *
 * The one place that decides whether the session-wide option is offered, so the
 * builder that omits the option and the cards that render the controls cannot
 * disagree about which value means "persist this for the session".
 */
export function claudeApprovalOptionsOfferSession(
  options: readonly PendingInputOption[] | null | undefined,
): boolean {
  return (options ?? []).some((option) => option.value === CLAUDE_APPROVAL_ALLOW_SESSION_VALUE);
}

/**
 * The SDK ask flags that ride on canUseTool's options, read once.
 *
 * `defaultToNo` is an elevated-risk ask (`default_to_no`): do not pre-select
 * Allow. `suppressAlwaysAllowRule` says accepting this ask would write a
 * session-wide allow rule broader than the ask's own action, so the SDK forbids
 * the persistent choice. Either one removes the session-wide option; both can
 * be set at once.
 *
 * `askRuleForced` says the user's own `permissions.ask` rule raised this ask:
 * `decisionReasonType: "rule"`, or `matchedAskRule` when the ask keeps the
 * tool's own reason (measured on 2.1.319). The SDK tells hosts to treat that as
 * a request for a human answer, so outside full-auto nothing answers it
 * automatically, and no session-wide choice is offered. Present only when true.
 */
export type ClaudeToolApprovalFlags = {
  defaultToNo: boolean;
  suppressAlwaysAllowRule: boolean;
  askRuleForced?: true;
};

/**
 * The one reader of both SDK ask flags, so no call site parses them twice and
 * the two approvals that consume them cannot disagree.
 *
 * The snake_case spellings are read too, defensively: they are the spellings
 * the SDK uses on ask results, and a runtime shape that puts either on the
 * options object must not slip past the gate. The field reads are static so a
 * typo cannot silently disable the security-relevant suppression.
 */
export function claudeToolApprovalFlags(sdkOptions: unknown): ClaudeToolApprovalFlags {
  if (!sdkOptions || typeof sdkOptions !== "object" || Array.isArray(sdkOptions)) {
    return { defaultToNo: false, suppressAlwaysAllowRule: false };
  }
  const record = sdkOptions as Record<string, unknown>;
  const askRuleForced = Boolean(record.matchedAskRule ?? record.matched_ask_rule)
    || record.decisionReasonType === "rule"
    || record.decision_reason_type === "rule";
  return {
    defaultToNo: record.defaultToNo === true || record.default_to_no === true,
    suppressAlwaysAllowRule:
      record.suppressAlwaysAllowRule === true || record.suppress_always_allow_rule === true,
    ...(askRuleForced ? { askRuleForced: true as const } : {}),
  };
}

export function buildClaudeToolApprovalOptions(
  args: ClaudeToolApprovalFlags,
  sessionLabel?: string | null,
): PendingInputOption[] {
  if (args.defaultToNo || args.suppressAlwaysAllowRule || args.askRuleForced) {
    return [
      { label: "Allow", value: CLAUDE_APPROVAL_ALLOW_VALUE },
      { label: "Deny", value: CLAUDE_APPROVAL_DENY_VALUE },
    ];
  }
  return [
    { label: "Allow", value: CLAUDE_APPROVAL_ALLOW_VALUE, recommended: true },
    { label: sessionLabel?.trim() || "Allow for this chat", value: CLAUDE_APPROVAL_ALLOW_SESSION_VALUE },
    { label: "Deny", value: CLAUDE_APPROVAL_DENY_VALUE },
  ];
}
