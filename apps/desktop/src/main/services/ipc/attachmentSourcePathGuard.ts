import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ADE_ALPHA_HOME_NAME,
  ADE_DIR_NAMES,
  LEGACY_ADE_ALPHA_HOME_NAME,
} from "../../../shared/adeDirNames";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isPathInside } from "../shared/pathCompare";

export const ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE = "Attachment path is not allowed.";

function isUncPath(raw: string): boolean {
  return raw.startsWith("\\\\") || raw.startsWith("//");
}

function realpathOrSelf(candidate: string): string {
  try {
    return fs.realpathSync.native(candidate);
  } catch {
    return candidate;
  }
}

function sensitiveAttachmentDenyRoots(options: {
  homeDir?: string;
  projectRoot?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): string[] {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const roots: string[] = [];

  const homeDirNames = new Set<string>([
    ...ADE_DIR_NAMES,
    ADE_ALPHA_HOME_NAME,
    LEGACY_ADE_ALPHA_HOME_NAME,
  ]);
  const channel = env.ADE_PACKAGE_CHANNEL?.trim().toLowerCase();
  if (channel && channel !== "beta" && /^[a-z0-9-]+$/.test(channel)) {
    homeDirNames.add(`.daex-${channel}`);
    homeDirNames.add(`.ade-${channel}`);
  }

  const adeHomes = new Set<string>();
  for (const customHome of [env.ADE_HOME, env.DAEX_HOME]) {
    const trimmedCustom = customHome?.trim();
    if (trimmedCustom && path.isAbsolute(trimmedCustom)) {
      adeHomes.add(path.resolve(trimmedCustom));
    }
  }
  if (home) {
    for (const dirName of homeDirNames) {
      adeHomes.add(path.join(home, dirName));
    }
  }
  for (const adeHome of adeHomes) {
    roots.push(
      path.join(adeHome, "secrets"),
      // Each project's settings, with the keys of its lane templates.
      path.join(adeHome, "project-data"),
      path.join(adeHome, "account-settings.json"),
      path.join(adeHome, "account-settings-owner.json"),
      path.join(adeHome, "account-vault.json"),
      path.join(adeHome, "vault.json"),
    );
  }

  if (home) {
    // OS / developer credential stores
    roots.push(
      path.join(home, ".ssh"),
      path.join(home, ".aws"),
      path.join(home, ".gnupg"),
      path.join(home, ".kube"),
      path.join(home, ".docker", "config.json"),
      path.join(home, ".netrc"),
      path.join(home, ".npmrc"),
      path.join(home, ".pypirc"),
      path.join(home, ".git-credentials"),
      path.join(home, "Library", "Keychains"),
    );
  }

  if (options.projectRoot?.trim()) {
    const projectRoot = path.resolve(options.projectRoot.trim());
    for (const dirName of ADE_DIR_NAMES) {
      roots.push(path.join(projectRoot, dirName, "secrets"));
    }
  }

  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    const localAppData = env.LOCALAPPDATA?.trim();
    if (appData) {
      roots.push(
        path.join(appData, "Microsoft", "Protect"),
        path.join(appData, "Microsoft", "Credentials"),
      );
    }
    if (localAppData) {
      roots.push(
        path.join(localAppData, "Microsoft", "Credentials"),
        path.join(localAppData, "Microsoft", "Vault"),
      );
    }
  } else {
    roots.push("/etc/shadow", "/etc/master.passwd", "/etc/sudoers", "/proc");
  }

  return roots.map((root) => realpathOrSelf(path.resolve(root)));
}

/**
 * Validates a renderer-supplied `sourcePath` before main-process attachment
 * staging or upload reads it from disk.
 *
 * Keeps drag-and-drop and file-picker UX seamless (Desktop, Downloads,
 * Documents, project files, and temp captures all work), while blocking
 * arbitrary exfiltration of sensitive credential stores, DAEX/ADE secrets,
 * symlinks into denied paths, Windows UNC paths, and non-regular files.
 */
export function validateAttachmentSourcePath(
  rawSourcePath: string,
  options: {
    projectRoot?: string | null;
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const trimmed = typeof rawSourcePath === "string" ? rawSourcePath.trim() : "";
  if (!trimmed || trimmed.includes("\0")) {
    throw new AdeExpectedError(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE, "user");
  }
  if (isUncPath(trimmed) || !path.isAbsolute(trimmed)) {
    throw new AdeExpectedError(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE, "user");
  }
  const resolved = path.resolve(trimmed);
  let canonical: string;
  let stat: fs.Stats;
  try {
    canonical = fs.realpathSync.native(resolved);
    stat = fs.statSync(canonical);
  } catch {
    throw new AdeExpectedError(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE, "user");
  }
  if (!stat.isFile()) {
    throw new AdeExpectedError(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE, "user");
  }
  const segments = canonical.split(/[/\\]+/).filter(Boolean).map((segment) => segment.toLowerCase());
  const adeDirLower = new Set(
    [...ADE_DIR_NAMES, ADE_ALPHA_HOME_NAME, LEGACY_ADE_ALPHA_HOME_NAME].map((name) => name.toLowerCase()),
  );
  for (let i = 0; i + 1 < segments.length; i += 1) {
    if (adeDirLower.has(segments[i]!) && segments[i + 1] === "secrets") {
      throw new AdeExpectedError(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE, "user");
    }
  }
  const deniedRoots = sensitiveAttachmentDenyRoots(options);
  for (const denied of deniedRoots) {
    if (isPathInside(canonical, denied)) {
      throw new AdeExpectedError(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE, "user");
    }
  }
  return canonical;
}
