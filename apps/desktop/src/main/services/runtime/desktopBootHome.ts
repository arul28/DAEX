import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";

export type DesktopBootChannel = "alpha";

function normalizeChannel(value: unknown): DesktopBootChannel | null {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized === "alpha" ? "alpha" : null;
}

/**
 * Resolves the Desktop package channel before `main.ts`'s
 * `applyPackagedChannelDefaults()` runs, using the exact same precedence as
 * `readBundledAdePackageChannel()` in `main.ts`:
 *   1. `env.ADE_PACKAGE_CHANNEL`
 *   2. `<appDir>/package.json` `adePackageChannel`
 *   3. `<appDir>/package.json` `productName` matching `/\balpha\b/i`
 *   4. `appName` matching `/\balpha\b/i`
 */
export function resolveDesktopBootChannel(options: {
  appDir: string;
  appName?: string | null;
  env?: NodeJS.ProcessEnv;
}): DesktopBootChannel | null {
  const env = options.env ?? process.env;
  const envChannel = normalizeChannel(env.ADE_PACKAGE_CHANNEL);
  if (envChannel) return envChannel;

  try {
    const packageJsonPath = path.join(options.appDir, "package.json");
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      const packageChannel = normalizeChannel(parsed.adePackageChannel);
      if (packageChannel) return packageChannel;
      const productName = typeof parsed.productName === "string" ? parsed.productName : "";
      if (/\balpha\b/i.test(productName)) return "alpha";
    }
  } catch {
    // Missing or unreadable package.json — fall through to appName.
  }

  const appName = typeof options.appName === "string" ? options.appName : "";
  if (/\balpha\b/i.test(appName)) return "alpha";
  return null;
}

/**
 * Resolves the ADE home directory for Desktop boot-shim records before
 * `main.ts` executes, ensuring Alpha builds use `~/.ade-alpha` (never
 * touching the stable installation's layer store or launch markers).
 */
export function resolveDesktopBootAdeHome(options: {
  appDir: string;
  appName?: string | null;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}): { adeHome: string; channel: DesktopBootChannel | null } {
  const env = options.env ?? process.env;
  const channel = resolveDesktopBootChannel(options);
  const explicit = env.ADE_HOME?.trim() || env.DAEX_HOME?.trim();
  if (explicit) {
    return { adeHome: path.resolve(explicit), channel };
  }
  return {
    adeHome: resolveDefaultAdeHome(channel, options.homeDir ?? os.homedir()),
    channel,
  };
}
