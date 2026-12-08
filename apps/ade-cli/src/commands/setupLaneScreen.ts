/**
 * `daex setup`'s Linux lane screen step: installs what the screen needs (a
 * virtual display, a window manager, the accessibility bus, ffmpeg and a
 * browser) with the same installer `daex screen setup --allow-prompt` runs.
 */
import { spawnSync } from "node:child_process";
import {
  installLinuxDesktopPackages,
  linuxBrowserMissing,
  linuxDesktopMissingRequirements,
} from "../../../desktop/src/main/services/linuxDesktop/linuxDesktopSetup";
import { BRAND } from "../../../desktop/src/shared/brand";
import type { SetupStepResult } from "./setup";
import type { SetupProgress } from "./setupRender";

export async function setupLaneScreen(args: {
  interactive: boolean;
  onProgress: (progress: SetupProgress) => void;
  line: (text: string) => void;
}): Promise<SetupStepResult> {
  const missing = linuxDesktopMissingRequirements();
  const browserMissing = linuxBrowserMissing();
  if (!missing.length && !browserMissing) return { ok: true, detail: "ready" };
  // A terminal can answer one sudo password prompt; the install itself then
  // runs with `sudo -n` on the cached credential. With no terminal (CI,
  // automation) only passwordless sudo or root can install.
  if (args.interactive && typeof process.getuid === "function" && process.getuid() !== 0) {
    if (spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status !== 0) {
      args.line(`  ${BRAND.NAME} installs the lane screen (a virtual display and a browser) with sudo, once:`);
      spawnSync("sudo", ["-v"], { stdio: "inherit" });
    }
  }
  args.onProgress({ fraction: null, item: [...missing, ...(browserMissing ? ["chromium"] : [])].join(", ") });
  const result = await installLinuxDesktopPackages(missing);
  if (result.installed) return { ok: true, detail: result.alreadyInstalled ? "ready" : "installed" };
  return {
    ok: false,
    detail: result.needsUser ? "needs sudo to install" : "install failed",
    nextAction: result.command ?? `${BRAND.CLI} screen setup --allow-prompt`,
  };
}
