import fs from "node:fs";
import path from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// A module of its own so the boot shim's crash referee can read a bundle's
// Info.plist without `nativeHelperPaths.ts` and the CLI service manager it
// imports: every source file the boot shim bundles is part of the shell's
// `shellNativeHash` (scripts/release-tools/layers/shell-compat.mjs).

/** Bundle facts of a macOS app, from its Info.plist. */
export type MacAppBundleInfo = {
  id: string | null;
  version: string | null;
  /** `CFBundleExecutable`: the file in `Contents/MacOS`. */
  executable: string | null;
};

/** Bundle facts already read, by Info.plist path and file identity: status polls resolve helpers often. */
const bundleInfoCache = new Map<string, { stamp: string; info: MacAppBundleInfo }>();

function plistString(raw: string, key: string): string | null {
  const match = new RegExp(`<key>\\s*${key}\\s*</key>\\s*<string>\\s*([^<]+?)\\s*</string>`, "i").exec(raw);
  return match?.[1]?.trim() || null;
}

function bundleInfoFromXml(raw: string): MacAppBundleInfo {
  return {
    id: plistString(raw, "CFBundleIdentifier"),
    version: plistString(raw, "CFBundleShortVersionString"),
    executable: plistString(raw, "CFBundleExecutable"),
  };
}

/**
 * The bundle id, short version and executable of a macOS app bundle. XML
 * Info.plists are read directly; a binary one goes through `plutil`. Null when
 * the bundle has no Info.plist.
 */
export function readMacAppBundleInfo(appPath: string): MacAppBundleInfo | null {
  const plist = path.join(appPath, "Contents", "Info.plist");
  try {
    const stat = fs.statSync(plist);
    // The inode matters: an update swaps a new bundle in at the same path, and
    // its Info.plist can carry the same mtime.
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = bundleInfoCache.get(plist);
    if (cached && cached.stamp === stamp) return cached.info;
    const raw = fs.readFileSync(plist);
    let info: MacAppBundleInfo;
    if (raw.subarray(0, 6).toString("latin1") === "bplist" && process.platform === "darwin") {
      const converted = spawnSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", plist], {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      info = bundleInfoFromXml(converted.status === 0 ? String(converted.stdout ?? "") : "");
    } else {
      info = bundleInfoFromXml(raw.toString("utf8"));
    }
    bundleInfoCache.set(plist, { stamp, info });
    return info;
  } catch {
    return null;
  }
}

/**
 * Async variant of {@link readMacAppBundleInfo} that avoids blocking the event
 * loop on `plutil` when reading binary Info.plists. Shares the same inode-keyed
 * cache as the sync helper.
 */
export async function readMacAppBundleInfoAsync(appPath: string): Promise<MacAppBundleInfo | null> {
  const plist = path.join(appPath, "Contents", "Info.plist");
  try {
    const stat = await fs.promises.stat(plist);
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = bundleInfoCache.get(plist);
    if (cached && cached.stamp === stamp) return cached.info;
    const raw = await fs.promises.readFile(plist);
    let info: MacAppBundleInfo;
    if (raw.subarray(0, 6).toString("latin1") === "bplist" && process.platform === "darwin") {
      try {
        const { stdout } = await execFileAsync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", plist], {
          encoding: "utf8",
          timeout: 5_000,
          windowsHide: true,
        });
        info = bundleInfoFromXml(String(stdout ?? ""));
      } catch {
        info = bundleInfoFromXml("");
      }
    } else {
      info = bundleInfoFromXml(raw.toString("utf8"));
    }
    bundleInfoCache.set(plist, { stamp, info });
    return info;
  } catch {
    return null;
  }
}
