/**
 * `daex setup`'s Linux lane screen step: installs what the screen needs (a
 * virtual display, a window manager, the accessibility bus, ffmpeg and a
 * browser) with the same installer `daex screen setup --allow-prompt` runs.
 */
import {
  installLinuxDesktopPackages,
  linuxBrowserMissing,
  linuxDesktopMissingRequirements,
  linuxFfmpegHasH264,
} from "../../../desktop/src/main/services/linuxDesktop/linuxDesktopSetup";
import { BRAND } from "../../../desktop/src/shared/brand";
import { primeSudo } from "./setupSudo";
import type { SetupStepResult } from "./setup";
import type { SetupProgress } from "./setupRender";

export async function setupLaneScreen(args: {
  interactive: boolean;
  onProgress: (progress: SetupProgress) => void;
  line: (text: string) => void;
}): Promise<SetupStepResult> {
  const missing = linuxDesktopMissingRequirements();
  const browserMissing = linuxBrowserMissing();
  if (!missing.length && !browserMissing) return encoderChecked({ ok: true, detail: "ready" });
  primeSudo(args.interactive, args.line, `  ${BRAND.NAME} installs the lane screen (a virtual display and a browser) with sudo, once:`);
  args.onProgress({ fraction: null, item: [...missing, ...(browserMissing ? ["chromium"] : [])].join(", ") });
  const result = await installLinuxDesktopPackages(missing);
  if (result.installed) return encoderChecked({ ok: true, detail: result.alreadyInstalled ? "ready" : "installed" });
  return {
    ok: false,
    detail: result.needsUser ? "needs sudo to install" : "install failed",
    nextAction: result.command ?? `${BRAND.CLI} screen setup --allow-prompt`,
  };
}

/** A screen whose ffmpeg cannot encode H.264 cannot stream: not "ready". */
function encoderChecked(ready: SetupStepResult): SetupStepResult {
  if (linuxFfmpegHasH264() !== false) return ready;
  return {
    ok: false,
    detail: "ffmpeg has no H.264 encoder",
    nextAction: "install a full ffmpeg build (one with libx264 or libopenh264)",
  };
}
