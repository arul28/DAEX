import {
  APP_STORE_CONNECT_CHECK_BUDGET_MS,
  emptyAppStoreConnectStatus,
  type AppStoreConnectConnectArgs,
  type AppStoreConnectStatus,
} from "../../../shared/appStoreConnect";
import type {
  AppStoreConnectActivityEntry,
  AppStoreConnectAppStatus,
  AppStoreConnectAppsResult,
} from "../../../shared/appStoreConnectOverview";
import type { WhereScope } from "../../../shared/whereScope";
import type { AdapterInfra } from "./types";

/** Connect and Verify may download asc on that computer first; the answer still has to travel back. */
const CHECK_TIMEOUT_MS = APP_STORE_CONNECT_CHECK_BUDGET_MS + 10_000;

/**
 * The account's App Store Connect key, through the connected computer's
 * brain (`appStoreConnect.*` sync commands, account-wide: no project). The
 * key goes in with `connect` and never comes back.
 */
export function createAppStoreConnectNamespace(infra: AdapterInfra): NonNullable<Window["ade"]["appStoreConnect"]> {
  const { commands } = infra;
  // The home's reads ask Apple, so an error is the answer: never an empty list
  // in its place. `authoritative` reads reject rather than resolve a fallback;
  // the call's type still asks for one.
  const homeRead = <T,>() => ({
    idempotent: true as const,
    authoritative: true,
    requireProject: false,
    timeoutMs: CHECK_TIMEOUT_MS,
    fallback: (): T => {
      throw new Error("App Store Connect has no offline answer.");
    },
  });
  const mutation = (timeoutMs?: number) => ({ idempotent: false as const, requireProject: false, ...(timeoutMs ? { timeoutMs } : {}) });
  return {
    getStatus: async (): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.getStatus", {}, {
        fallback: emptyAppStoreConnectStatus(),
        idempotent: true,
        authoritative: true,
        requireProject: false,
      }),
    connect: async (args: AppStoreConnectConnectArgs): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.connect", { ...args }, mutation(CHECK_TIMEOUT_MS)),
    verify: async (args?: { teamId?: string }): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.verify", args ? { ...args } : {}, mutation(CHECK_TIMEOUT_MS)),
    disconnect: async (): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.disconnect", {}, mutation()),
    setWhere: async (where: WhereScope | null): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.setWhere", { where }, mutation()),
    setDefaultTeam: async (teamId: string): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.setDefaultTeam", { teamId }, mutation()),
    removeTeam: async (teamId: string): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.removeTeam", { teamId }, mutation()),
    setProjectTeam: async (args: { projectKey: string; projectAliases?: readonly string[]; teamId: string | null }): Promise<AppStoreConnectStatus> =>
      await commands.call("appStoreConnect.setProjectTeam", { ...args }, mutation()),
    listApps: async (args?: { teamId?: string; fresh?: boolean }): Promise<AppStoreConnectAppsResult> =>
      await commands.call("appStoreConnect.listApps", args ? { ...args } : {}, homeRead<AppStoreConnectAppsResult>()),
    appStatus: async (args: { appId: string; teamId?: string; fresh?: boolean }): Promise<AppStoreConnectAppStatus> =>
      await commands.call("appStoreConnect.appStatus", { ...args }, homeRead<AppStoreConnectAppStatus>()),
    activity: async (args?: { teamId?: string }): Promise<{ entries: AppStoreConnectActivityEntry[] }> =>
      await commands.call("appStoreConnect.activity", args ? { ...args } : {}, { idempotent: true, requireProject: false, fallback: { entries: [] } }),
  };
}
