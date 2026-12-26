import fs from "node:fs";
import path from "node:path";
import type { AppleLocalReleasePlan, AppleLocalReleaseResult, AppleReleasePreflightCheck } from "../../../shared/types/iosSimulator";
import { readJsonOrNull } from "../expo/expoProjectDetect";

/**
 * `daex apple release --dry-run`: the preflight checklist's table, result
 * and the file checks (Info.plist, App Store icon) that read only the disk.
 * `appleLocalRelease.ts` runs the checks that need its project discovery.
 */

/** Folders a project walk never enters (dependencies, build output, DAEX's own). */
export const SKIPPED_DIRS = new Set(["node_modules", "android", "build", "dist", ".git", ".ade", ".daex", "Pods", "DerivedData"]);

/** The checklist, in the order it prints, with each check's label. */
export const CHECK_LABELS: Readonly<Record<AppleReleasePreflightCheck["id"], string>> = {
  xcode: "Xcode",
  appStoreConnect: "App Store Connect",
  project: "Project",
  cocoapods: "CocoaPods",
  scheme: "Scheme",
  bundleId: "Bundle ID",
  appRecord: "App in App Store Connect",
  version: "Version and build",
  developmentTeam: "Developer team",
  signingKeychain: "Signing keychain",
  infoPlist: "Info.plist",
  appIcon: "App icon",
  exportCompliance: "Export compliance",
};

export const CHECK_ORDER = Object.keys(CHECK_LABELS) as AppleReleasePreflightCheck["id"][];

/** A check without its label; the table above supplies it. */
export type PreflightEntry = Omit<AppleReleasePreflightCheck, "label">;

export function labeled(entry: PreflightEntry): AppleReleasePreflightCheck {
  return { ...entry, label: CHECK_LABELS[entry.id] };
}

/** The dry run's answer: `ok` only when no check failed; every check is listed in a fixed order. */
export function dryRunPreflightResult(input: {
  checks: AppleReleasePreflightCheck[];
  startedAt: number;
  configuration: string;
  exportOnly: boolean;
  projectKind: AppleLocalReleaseResult["projectKind"];
  appName?: string | null;
  bundleId?: string | null;
  version?: string | null;
  buildNumber?: string | null;
  scheme?: string | null;
  containerPath?: string | null;
  warnings?: string[];
  plan?: AppleLocalReleasePlan;
}): AppleLocalReleaseResult {
  const checks = [...input.checks].sort((a, b) => CHECK_ORDER.indexOf(a.id) - CHECK_ORDER.indexOf(b.id));
  const failed = checks.filter((entry) => entry.status === "fail");
  const nextSteps = failed.length > 0
    ? [
      `Dry run found ${failed.length} problem${failed.length === 1 ? "" : "s"} a real release would stop on; nothing was built or uploaded.`,
      ...failed.map((entry) => `${entry.label}: ${entry.detail}`),
    ]
    : [
      "Dry run passed: no archive was built and nothing was uploaded.",
      input.exportOnly
        ? "Re-run without --dry-run to export a signed .ipa locally."
        : "Replace --dry-run with --upload to archive, sign, and upload to App Store Connect (TestFlight).",
    ];
  return {
    ok: failed.length === 0,
    checks,
    appName: input.appName ?? null,
    bundleId: input.bundleId ?? null,
    version: input.version ?? null,
    buildNumber: input.buildNumber ?? null,
    scheme: input.scheme ?? null,
    configuration: input.configuration,
    projectKind: input.projectKind,
    containerPath: input.containerPath ?? null,
    ipaPath: null,
    uploaded: false,
    dryRun: true,
    exportOnly: input.exportOnly,
    warnings: input.warnings ?? [],
    nextSteps,
    elapsedMs: Date.now() - input.startedAt,
    ...(input.plan ? { plan: input.plan } : {}),
  };
}

export async function infoPlistCheck(input: { appDir: string; sourceRoot: string; infoPlistFile: string | null; generated: boolean }): Promise<PreflightEntry> {
  if (input.infoPlistFile) {
    const plistPath = path.isAbsolute(input.infoPlistFile) ? input.infoPlistFile : path.resolve(input.sourceRoot, input.infoPlistFile);
    const exists = await fs.promises.stat(plistPath).then((stat) => stat.isFile(), () => false);
    return exists
      ? { id: "infoPlist", status: "pass", detail: path.relative(input.appDir, plistPath) || plistPath }
      : { id: "infoPlist", status: "fail", detail: `INFOPLIST_FILE points at ${plistPath}, which does not exist.` };
  }
  return input.generated
    ? { id: "infoPlist", status: "pass", detail: "Generated at build time." }
    : { id: "infoPlist", status: "skip", detail: "Build settings did not name one; the archive step decides." };
}

/** An `.appiconset` named `iconName` under `dir` (skipping dependency folders), depth-limited. */
async function findAppIcon(dir: string, iconName: string, depth = 5): Promise<string | null> {
  if (depth < 0) return null;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  // Icon Composer's `<name>.icon` (Xcode 26+) first: it supplies every size, the App Store one included.
  for (const suffix of [".icon", ".appiconset"]) {
    const hit = entries.find((entry) => entry.isDirectory() && entry.name === `${iconName}${suffix}`);
    if (hit) return path.join(dir, hit.name);
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIPPED_DIRS.has(entry.name) || entry.name.endsWith(".appiconset") || entry.name.endsWith(".icon")) continue;
    const found = await findAppIcon(path.join(dir, entry.name), iconName, depth - 1);
    if (found) return found;
  }
  return null;
}

export async function appIconCheck(input: {
  appDir: string;
  projectKind: AppleLocalReleaseResult["projectKind"];
  iconName: string;
  appJsonIcon: unknown;
}): Promise<PreflightEntry> {
  if (input.projectKind === "expo" && typeof input.appJsonIcon === "string" && input.appJsonIcon.trim()) {
    const iconPath = path.resolve(input.appDir, input.appJsonIcon.trim());
    const exists = await fs.promises.stat(iconPath).then((stat) => stat.isFile(), () => false);
    return exists
      ? { id: "appIcon", status: "pass", detail: `expo icon ${input.appJsonIcon}` }
      : { id: "appIcon", status: "fail", detail: `app.json names icon ${input.appJsonIcon}, which does not exist.` };
  }
  const set = await findAppIcon(input.appDir, input.iconName);
  if (set?.endsWith(".icon")) return { id: "appIcon", status: "pass", detail: path.relative(input.appDir, set) };
  if (!set) {
    return { id: "appIcon", status: "fail", detail: `No ${input.iconName}.appiconset found; App Store Connect rejects an upload without a 1024×1024 app icon.` };
  }
  const contents = await readJsonOrNull<{ images?: Array<{ filename?: unknown; size?: unknown; idiom?: unknown }> }>(path.join(set, "Contents.json"));
  const images = Array.isArray(contents?.images) ? contents.images : [];
  // The App Store icon: a 1024×1024 entry (single-size `universal` or the `ios-marketing` slot) whose file is there.
  const storeIcon = images.find((image) =>
    typeof image?.filename === "string" && image.filename
    && (image.size === "1024x1024" || image.idiom === "ios-marketing")
    && fs.existsSync(path.join(set, image.filename)));
  return storeIcon
    ? { id: "appIcon", status: "pass", detail: `${path.relative(input.appDir, set)} (${String(storeIcon.filename)})` }
    : { id: "appIcon", status: "fail", detail: `${path.relative(input.appDir, set)} has no 1024×1024 App Store icon image on disk; App Store Connect rejects the upload without one.` };
}

