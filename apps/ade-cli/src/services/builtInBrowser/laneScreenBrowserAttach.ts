import fs from "node:fs";
import path from "node:path";

import type { Logger } from "../../../../desktop/src/main/services/logging/logger";

/** How long a just-launched lane Chromium has to write its DevTools port file. */
const PORT_FILE_WAIT_MS = 3_000;
const PORT_FILE_POLL_MS = 50;
/** A port file this much older than the open may be a killed run's leftover. */
const PORT_FILE_CLOCK_SLACK_MS = 1_000;

function portFileMtimeMs(profileDir: string): number | null {
  try {
    return fs.statSync(path.join(profileDir, "DevToolsActivePort")).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Waits for the lane Chromium's `DevToolsActivePort`: one written by this
 * launch, or (after the wait) any, since a Chromium the lane already ran with
 * remote debugging keeps its older file. False when there is none at all.
 */
async function waitForPortFile(profileDir: string, startedAtMs: number): Promise<boolean> {
  const deadline = Date.now() + PORT_FILE_WAIT_MS;
  for (;;) {
    const mtime = portFileMtimeMs(profileDir);
    if (mtime != null && mtime >= startedAtMs - PORT_FILE_CLOCK_SLACK_MS) return true;
    if (Date.now() >= deadline) return mtime != null;
    await new Promise((resolve) => setTimeout(resolve, PORT_FILE_POLL_MS));
  }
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
  profileDir: string;
  /** When the open started, to tell this launch's port file from a leftover. */
  startedAtMs: number;
  attach: (input: { chatSessionId: string; userDataDir: string; browser: "chromium" }) => Promise<unknown>;
  logger: Pick<Logger, "info" | "warn">;
}): Promise<boolean> {
  const waitStartedAt = Date.now();
  if (!(await waitForPortFile(args.profileDir, args.startedAtMs))) {
    args.logger.warn("built_in_browser.lane_screen_cdp_attach_failed", {
      stage: "port_file",
      waitMs: Date.now() - waitStartedAt,
    });
    return false;
  }
  const attachStartedAt = Date.now();
  try {
    await args.attach({ chatSessionId: args.chatSessionId, userDataDir: args.profileDir, browser: "chromium" });
  } catch (error) {
    args.logger.warn("built_in_browser.lane_screen_cdp_attach_failed", {
      stage: "attach",
      waitMs: attachStartedAt - waitStartedAt,
      attachMs: Date.now() - attachStartedAt,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
  args.logger.info("built_in_browser.lane_screen_cdp_attached", {
    waitMs: attachStartedAt - waitStartedAt,
    attachMs: Date.now() - attachStartedAt,
  });
  return true;
}
