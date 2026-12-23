import type { CloudDesktopActions } from "../../../../desktop/src/main/services/adeCloud/cloudDesktopActions";
import { createDesktopBridgeConnection } from "./desktopBridgeConnection";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * DAEX Cloud desktop bridge client for the runtime daemon (`cloud.*`): pushes
 * pending out-of-chat approval requests to the attached desktop app.
 */

export const CLOUD_BRIDGE_PREFIX = "cloud.";
export const CLOUD_BRIDGE_METHODS = ["notifyExternalApprovals"] as const;
export type CloudBridgeMethod = (typeof CLOUD_BRIDGE_METHODS)[number];

export function isCloudBridgeMethod(name: string): name is CloudBridgeMethod {
  return (CLOUD_BRIDGE_METHODS as readonly string[]).includes(name);
}

export const CLOUD_NO_DESKTOP = `No ${BRAND.NAME} desktop window is attached to this ${BRAND.NAME}.`;

const NOTIFY_TIMEOUT_MS = 5_000;

export function createCloudDesktopBridgeClient(args: { socketPath: string }): CloudDesktopActions & { dispose(): void } {
  const connection = createDesktopBridgeConnection({
    ...args,
    unavailableMessage: CLOUD_NO_DESKTOP,
    closedMessage: `The ${BRAND.CLOUD_NAME} bridge was disposed.`,
  });
  return {
    notifyExternalApprovals: async (approvals) => {
      await connection.request(`${CLOUD_BRIDGE_PREFIX}notifyExternalApprovals`, { input: { approvals } }, NOTIFY_TIMEOUT_MS);
    },
    dispose: () => connection.close(),
  };
}
