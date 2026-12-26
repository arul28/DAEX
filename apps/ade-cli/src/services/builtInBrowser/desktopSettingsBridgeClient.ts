import { DesktopSettingsDisconnected, DesktopSettingUnknown, type DesktopAppSettingsPort, type DesktopAppSettingValue } from "../../../../desktop/src/shared/desktopAppSettings";
import { AdeExpectedError } from "../../../../desktop/src/shared/expectedError";
import { resolveDesktopGlobalStatePath } from "../runtime/updatePolicyStore";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { JsonRpcErrorCode } from "../../jsonrpc";
import { JsonRpcResponseError, RpcRequestTimeoutError } from "../../lib/jsonRpcClient";
import { createDesktopBridgeConnection } from "./desktopBridgeConnection";

/** The desktop app's own settings as the brain reaches them, over the desktop bridge. */
export const DESKTOP_SETTINGS_BRIDGE_PREFIX = "desktop_settings.";

const TIMEOUT_MS = 10_000;
const NO_DESKTOP = new DesktopSettingsDisconnected().message;

export function createDesktopSettingsBridgeClient(args: { socketPath: string }): DesktopAppSettingsPort & { dispose(): void } {
  const connection = createDesktopBridgeConnection({ ...args, unavailableMessage: NO_DESKTOP, closedMessage: NO_DESKTOP });
  const call = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    try {
      return await connection.request<T>(`${DESKTOP_SETTINGS_BRIDGE_PREFIX}${method}`, params, TIMEOUT_MS);
    } catch (error) {
      if (error instanceof JsonRpcResponseError && error.rpcCode === JsonRpcErrorCode.methodNotFound) throw new DesktopSettingUnknown(error.message);
      // Anything but the app's own answer means no app is there to ask.
      if (error instanceof JsonRpcResponseError || error instanceof RpcRequestTimeoutError) throw new AdeExpectedError(error.message, "environment");
      throw new DesktopSettingsDisconnected();
    }
  };
  return {
    desktopStatePath: resolveDesktopGlobalStatePath,
    machineAdeDir: () => resolveMachineAdeLayout().adeDir,
    get: async (setting) => (await call<{ value: DesktopAppSettingValue }>("get", { setting })).value,
    set: async (setting, value) => {
      await call("set", { setting, ...(value === undefined ? {} : { value }) });
    },
    dispose: () => connection.close(),
  };
}
