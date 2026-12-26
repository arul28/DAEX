/**
 * Desktop-only DAEX Cloud bridge hooks for the runtime daemon (`cloud.*`).
 * `registerCloudIpc` fills this in; unset, the bridge answers that this
 * desktop can't handle the call.
 */

import type { CloudExternalApprovalRequest } from "../../../shared/cloudExternalApproval";

export type CloudDesktopActions = {
  /** Broadcast pending out-of-chat approval requests (terminal CLI / DAEX MCP) to desktop windows. */
  notifyExternalApprovals?: (approvals: CloudExternalApprovalRequest[]) => void | Promise<void>;
};

let actions: CloudDesktopActions | null = null;

export function setCloudDesktopActions(next: CloudDesktopActions | null): void {
  actions = next;
}

export function cloudDesktopActions(): CloudDesktopActions | null {
  return actions;
}
