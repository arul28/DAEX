import type {
  CloudLaneApprovalAlwaysOption,
  CloudLaneApprovalCardMetadata,
} from "./cloudLaneApprovalCard";

/**
 * Out-of-chat approval requests for DAEX Cloud actions invoked from a terminal
 * CLI or DAEX MCP without a live DAEX chat.
 *
 * Displayed natively in the DAEX desktop app (all windows) and sent as an
 * actionable push notification to signed-in iPhones. Never handled over an
 * external hosted web page.
 */

export type CloudExternalApprovalCaller = "cli" | "mcp";

export type CloudExternalApprovalChoice =
  | "yes"
  | "alternative"
  | CloudLaneApprovalAlwaysOption["value"];

export type CloudExternalApprovalRequest = {
  id: string;
  caller: CloudExternalApprovalCaller;
  /** Human-readable source label shown on the card (e.g. "Terminal CLI", "DAEX MCP"). */
  callerLabel: string;
  title: string;
  question: string;
  body: string;
  confirmLabel: string;
  confirmDetail?: string;
  alternative?: { label: string; detail?: string };
  laneCard?: CloudLaneApprovalCardMetadata | null;
  launchId?: string | null;
  createdAt: number;
  expiresAt: number;
};

export type CloudExternalApprovalAnswer = {
  decision: "accept" | "decline" | "cancel";
  choice?: CloudExternalApprovalChoice;
  byPerson?: boolean;
};

export type CloudExternalApprovalResult = CloudExternalApprovalAnswer & {
  timedOut?: boolean;
};

/** iOS actionable notification category for out-of-chat DAEX Cloud approvals. */
export const CLOUD_APPROVAL_NOTIFICATION_CATEGORY = "ADE_CLOUD_APPROVAL";
