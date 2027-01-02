import { BRAND } from "../../../shared/brand";
import { withRefusalCode } from "../../../shared/codedError";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  classifyRemoteUpdateTransportFailure,
  describeFetchTransportFailure,
} from "../../../shared/fetchTransportFailure";
import { captureError, sendSentryLog } from "../../../shared/sentry/capture";
import { setTrafficCopInstallTiming } from "../../../shared/trafficCopClient";
import type { AutoUpdatePreferences, UpdateInstallTiming } from "../../../shared/types/core";
import { installTimingFromPatch } from "../../../shared/updateInstallTiming";

/** The account server and this computer's sign-in, read again for each save. */
type ReadAccount = () => Promise<{
  baseUrl: string | null;
  auth: { accessToken: string; machineKey: string | null } | null;
  signedIn: boolean;
}>;

type WarnLogger = { warn(event: string, meta: Record<string, unknown>): void };

/** A choice the account did not take: a lost connection is a log line, anything else a Sentry issue. */
export function reportAccountUpdateChoiceFailure(error: unknown, args: {
  baseUrl: string;
  step: "account_track_switch" | "account_install_timing";
}): void {
  const transportKind = classifyRemoteUpdateTransportFailure(error, args.baseUrl);
  if (transportKind) {
    sendSentryLog("warn", "auto_update.remote_transport_failure", {
      area: "auto_update",
      step: args.step,
      kind: transportKind,
      code: describeFetchTransportFailure(error) ?? transportKind,
    });
    return;
  }
  captureError(error, {
    level: "warning",
    tags: { area: "auto_update", step: args.step },
    fingerprint: ["auto_update", `${args.step}_failed`],
  });
}

const notSaved = (cause?: unknown): AdeExpectedError => new AdeExpectedError(
  `${BRAND.NAME} couldn't save this to your account right now. Check your connection and try again.`,
  "network",
  { cause },
);

/**
 * Saves when updates install for every signed-in computer. False when the
 * choice stays this computer's own: signed out, or a server from before it.
 * Throws when the account could not be reached: a choice kept here alone would
 * be undone by the next answer of the server.
 */
export async function saveInstallTimingOnAccount(
  installTiming: UpdateInstallTiming,
  args: { account: ReadAccount; logger?: WarnLogger | null },
): Promise<boolean> {
  const { baseUrl, auth, signedIn } = await args.account();
  if (!baseUrl) return false;
  if (!auth) {
    if (!signedIn) return false;
    throw notSaved();
  }
  try {
    return await setTrafficCopInstallTiming({ baseUrl, ...auth, installTiming });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : null;
    args.logger?.warn("autoUpdate.account_install_timing_failed", {
      installTiming,
      error: message,
      ...(code ? { code } : {}),
    });
    if (code === "account_blocked" || code === "rate_limited") {
      throw new AdeExpectedError(withRefusalCode(code, message), "user", { cause: error });
    }
    reportAccountUpdateChoiceFailure(error, { baseUrl, step: "account_install_timing" });
    throw notSaved(error);
  }
}

/** Settings › Install updates on this desktop: the account first, then this computer. */
export async function setDesktopInstallTiming(args: {
  patch: unknown;
  account: ReadAccount;
  autoUpdateService: {
    getPreferences(): AutoUpdatePreferences;
    setPreferences(next: unknown): AutoUpdatePreferences;
  };
  logger: WarnLogger;
}): Promise<AutoUpdatePreferences> {
  const current = args.autoUpdateService.getPreferences();
  const installTiming = installTimingFromPatch(args.patch, current);
  const asked = (args.patch && typeof args.patch === "object" ? args.patch : {}) as {
    installTiming?: unknown;
    automaticInstall?: unknown;
    onlyWhenIdle?: unknown;
  };
  const idleOnlyWhileManual = current.installTiming === "manual"
    && installTiming === "manual"
    && typeof asked.onlyWhenIdle === "boolean"
    && asked.installTiming === undefined
    && asked.automaticInstall === undefined;
  if (!idleOnlyWhileManual) {
    await saveInstallTimingOnAccount(installTiming, { account: args.account, logger: args.logger });
  }
  return args.autoUpdateService.setPreferences({
    installTiming,
    ...(installTiming === "manual" && typeof asked.onlyWhenIdle === "boolean" ? { onlyWhenIdle: asked.onlyWhenIdle } : {}),
  });
}
