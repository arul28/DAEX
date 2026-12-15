import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { UserBrowserAttachInput } from "../../../../desktop/src/main/services/userBrowser/userBrowserAttachService";
import { readDevToolsActivePort } from "../../../../desktop/src/main/services/userBrowser/userBrowserDiscovery";

/** How long a just-launched lane Chromium has to write its DevTools port file. */
const PORT_FILE_WAIT_MS = 3_000;
const PORT_FILE_POLL_MS = 50;
/** A port file this much older than the open may be a killed run's leftover. */
const PORT_FILE_CLOCK_SLACK_MS = 1_000;

/**
 * Which `DevToolsActivePort` an attach may use: `existing` takes the file on
 * disk at once (the page went to the lane's running Chromium, which wrote it
 * when it started, or, started without remote debugging by `daex screen
 * open`, never will); `fresh_or_any` waits for one written since `notBeforeMs`
 * and then takes any; `fresh_only` takes only a newer one (none was there, or it was dead).
 */
type PortFileWait = "existing" | "fresh_or_any" | "fresh_only";

/** Waits for a parseable `DevToolsActivePort`, the file `attach` connects through. */
async function waitForPortFile(profileDir: string, notBeforeMs: number, mode: PortFileWait): Promise<boolean> {
  const deadline = Date.now() + PORT_FILE_WAIT_MS;
  for (;;) {
    const writtenAtMs = readDevToolsActivePort(profileDir)?.writtenAt.getTime() ?? null;
    if (writtenAtMs != null && (mode === "existing" || writtenAtMs >= notBeforeMs - PORT_FILE_CLOCK_SLACK_MS)) return true;
    if (mode === "existing") return false;
    if (Date.now() >= deadline) return mode === "fresh_or_any" && writtenAtMs != null;
    await new Promise((resolve) => setTimeout(resolve, PORT_FILE_POLL_MS));
  }
}

function attachFailureReason(error: unknown): "port_closed" | "timeout" | "no_tab" | "other" {
  const message = error instanceof Error ? error.message : String(error);
  if (/ECONNREFUSED|not listening|\b404\b/i.test(message)) return "port_closed";
  if (/timed out|did not accept/i.test(message)) return "timeout";
  if (/\btab\b/i.test(message)) return "no_tab";
  return "other";
}

/**
 * After `openOnLaneScreen` put a page on a Linux lane screen with remote
 * debugging on, attach the chat to that Chromium. Its `daex browser
 * observe/click/fill` then read and act over CDP in milliseconds, instead of
 * failing for want of a desktop bridge (a DAEX Cloud Linux box has none) or
 * crawling the page through AT-SPI for seconds. Never throws: false leaves
 * the chat on the lane screen's `daex screen` commands, as before.
 */
export async function attachChatToLaneScreenBrowser(args: {
  chatSessionId: string;
  laneId: string;
  profileDir: string;
  /** When the open started, to tell this launch's port file from a leftover. */
  startedAtMs: number;
  /** The open launched a new Chromium (a new window), rather than handing the page to a running one. */
  freshLaunch: boolean;
  attach: (input: UserBrowserAttachInput) => Promise<unknown>;
  logger: Pick<Logger, "info" | "warn">;
}): Promise<boolean> {
  const waitStartedAt = Date.now();
  const attachOnce = async (
    wait: PortFileWait,
    notBeforeMs: number,
  ): Promise<"attached" | "no_port_file" | ReturnType<typeof attachFailureReason>> => {
    if (!(await waitForPortFile(args.profileDir, notBeforeMs, wait))) return "no_port_file";
    try {
      await args.attach({ chatSessionId: args.chatSessionId, userDataDir: args.profileDir, browser: "chromium", laneScreenLaneId: args.laneId });
      return "attached";
    } catch (error) {
      return attachFailureReason(error);
    }
  };
  let outcome = await attachOnce(args.freshLaunch ? "fresh_or_any" : "existing", args.startedAtMs);
  // No new window can also be a cold Chromium slower than the driver's window
  // watch, with no port file yet or a killed run's one still on disk: wait
  // for its own file. (A running Chromium started without a port costs the wait.)
  if ((outcome === "port_closed" || outcome === "no_port_file") && !args.freshLaunch) {
    outcome = await attachOnce("fresh_only", Date.now());
  }
  if (outcome !== "attached") {
    // A class, not the message: attach errors name the machine.
    args.logger.warn("built_in_browser.lane_screen_cdp_attach_failed", { reason: outcome, ms: Date.now() - waitStartedAt });
    return false;
  }
  args.logger.info("built_in_browser.lane_screen_cdp_attached", { ms: Date.now() - waitStartedAt });
  return true;
}
