/**
 * Where a DAEX Cloud Mac's new Xcode build data goes once its drive is nearly
 * full: the Mac's own disk (`/`), which a stop erases, so a build never fails
 * for lack of space on `~/drive`.
 *
 * The drive care (`apps/ade-cli/src/services/power/cloudMacDriveCare.ts`) turns
 * the overflow on; it lasts until the Mac stops. Then:
 * - Xcode's own DerivedData link points at `<scratch>/DerivedData`, a real
 *   folder with a link to each project already on the drive. Those projects
 *   build on incrementally; a new one goes to the Mac's own disk whole, its
 *   package checkouts included (the drive has no room for them).
 * - A build folder on the drive (a lane's `-derivedDataPath`) keeps the parts
 *   it has, and a missing part becomes a link to the Mac's own disk
 *   ({@link overflowMissingBuildData}). Its `SourcePackages` stays on the drive.
 *
 * Such a link outlives the disk it points at. Each one is named in
 * {@link linkListPath} before it is made, and the next session removes it
 * before its brain starts (`infra/ade-cloud-mac/drive/layout.sh`).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { isAdeCloudMac } from "../adeCloud/cloudComputerRules";

type OverflowLogger = { info: (event: string, data?: Record<string, unknown>) => void };

/** The Mac's scratch folder on its own disk. `layout.sh` names it too. */
const scratchRoot = (home: string): string => path.join(home, ".daex-scratch");
/** While the overflow is on: Xcode's DerivedData root on the Mac's own disk. */
export const overflowRootPath = (home: string): string => path.join(scratchRoot(home), "DerivedData");
/** A link to the DerivedData root on the drive that the overflow root stands in for. */
export const overflowDriveRootLinkPath = (home: string): string => path.join(scratchRoot(home), "DerivedData-drive-root");
/** The links on the drive that point at the scratch folder, one path a line. */
const linkListPath = (home: string): string => path.join(home, "drive", ".daex", "scratch-links");

/** The parts of a build folder that hold the space, and that Xcode makes again. */
const BUILD_DATA_PARTS = ["Build", "Index.noindex", "ModuleCache.noindex", "CompilationCache.noindex", "SDKExplicitPrecompiledModules"];

/** Only a real folder at its own place: one reached through a link is not DAEX's. */
export function buildDataOverflowOn(home: string): boolean {
  return isAtOwnPlace(home, overflowRootPath(home));
}

/** Makes the link unless something is there already. */
export function linkUnlessThere(target: string, at: string): boolean {
  try {
    fs.symlinkSync(target, at);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") return false;
    throw error;
  }
}

/** A link whose target is gone. */
export function isDeadLink(at: string): boolean {
  return fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() === true && !fs.existsSync(at);
}

/**
 * Before a build into `buildFolder`: removes a part that is a dead link into
 * the scratch folder (Xcode can't write through one) and, while the overflow
 * is on, sends each part the folder on the drive does not have to the Mac's
 * own disk. Does nothing on any other computer. Best effort: a failure leaves
 * the folder as it was, on the drive.
 */
export function overflowMissingBuildData(buildFolder: string, logger?: OverflowLogger, home = os.homedir()): string[] {
  if (!isAdeCloudMac()) return [];
  const moved: string[] = [];
  try {
    const drive = fs.realpathSync(path.join(home, "drive"));
    // With no `layout.sh` on the drive, nothing would remove the links later: the parts stay on the drive.
    const on = buildDataOverflowOn(home) && fs.existsSync(path.join(home, "drive", ".daex", "layout.sh"));
    if (on) fs.mkdirSync(buildFolder, { recursive: true });
    const folder = fs.realpathSync(buildFolder);
    // The link list has one path a line.
    if (!folder.startsWith(`${drive}${path.sep}`) || folder.includes("\n")) return [];
    const scratch = path.join(scratchRoot(home), "build-data", createHash("sha256").update(folder).digest("hex").slice(0, 16));
    for (const part of BUILD_DATA_PARTS) {
      const at = path.join(folder, part);
      if (isDeadLink(at) && fs.readlinkSync(at).startsWith(`${scratchRoot(home)}${path.sep}`)) fs.unlinkSync(at);
      if (!on || fs.lstatSync(at, { throwIfNoEntry: false })) continue;
      fs.mkdirSync(path.join(scratch, part), { recursive: true });
      // Named first: a link the next session doesn't know of would break its builds.
      fs.appendFileSync(linkListPath(home), `${at}\n`, { mode: 0o600 });
      if (linkUnlessThere(path.join(scratch, part), at)) moved.push(part);
    }
  } catch (error) {
    logger?.info("ios_simulator.build_data_overflow_failed", { buildFolder, error: error instanceof Error ? error.message : String(error) });
  }
  if (moved.length > 0) logger?.info("ios_simulator.build_data_overflow", { buildFolder, parts: moved });
  return moved;
}

/** Whether `real` (a real path) lies in the scratch folder's build data. */
export function isOverflowBuildData(real: string, home = os.homedir()): boolean {
  if (!isAdeCloudMac()) return false;
  try {
    return real.startsWith(`${fs.realpathSync(path.join(scratchRoot(home), "build-data"))}${path.sep}`);
  } catch {
    return false;
  }
}
