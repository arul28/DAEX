import fs from "node:fs";
import path from "node:path";
import type { LaneDirectiveShell } from "./laneAndroidDeviceDirective";

/**
 * The turn-time hint that tells an agent its lane is an iOS or Expo app, so
 * "run the app" starts with the plan card instead of raw `xcodebuild`.
 *
 * The device hint (`laneAppleDeviceDirective`) only exists once a simulator is
 * bound to the lane. In a fresh app project there is none, so a small model
 * asked "can you run the Swift app?" never saw a DAEX line about Apple work: it
 * picked the generic run skill, built with `xcodebuild`, booted a simulator
 * with `simctl`, and the person never got to choose where it runs.
 */

export type LaneAppProjectKind = "ios" | "expo";

/** Which kind of app a worktree is. Must be cheap: it runs on every send. */
export type LaneAppProjectLookup = (worktreePath: string) => LaneAppProjectKind | null;

const CACHE_TTL_MS = 30_000;

function hasExpoDependency(dir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(dir, "package.json"), "utf8");
    if (raw.length > 512 * 1024) return false;
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return Boolean(pkg.dependencies?.expo ?? pkg.devDependencies?.expo);
  } catch {
    return false;
  }
}

function hasXcodeProject(entries: readonly string[]): boolean {
  return entries.some((name) => name.endsWith(".xcodeproj") || name.endsWith(".xcworkspace"));
}

/**
 * A top-level read only: an Expo app (`app.json` / `app.config.*` beside a
 * package.json that depends on `expo`), or an Xcode project at the root or in
 * a bare React Native `ios/` folder. A monorepo with an app deeper down gets
 * no hint; the skill still covers it.
 */
export function detectLaneAppProjectKind(worktreePath: string): LaneAppProjectKind | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(worktreePath);
  } catch {
    return null;
  }
  const hasExpoConfig = entries.some((name) => name === "app.json" || /^app\.config\.(ts|js|mjs|cjs)$/.test(name));
  if (hasExpoConfig && entries.includes("package.json") && hasExpoDependency(worktreePath)) return "expo";
  if (hasXcodeProject(entries)) return "ios";
  if (entries.includes("ios")) {
    try {
      if (hasXcodeProject(fs.readdirSync(path.join(worktreePath, "ios")))) return "ios";
    } catch {
      // Not a folder, or unreadable: no hint.
    }
  }
  return null;
}

/** The default lookup, cached per worktree so a send never rescans a folder. */
export function createLaneAppProjectLookup(now: () => number = Date.now): LaneAppProjectLookup {
  const cache = new Map<string, { kind: LaneAppProjectKind | null; at: number }>();
  return (worktreePath) => {
    const key = worktreePath.trim();
    if (!key) return null;
    const hit = cache.get(key);
    const t = now();
    if (hit && t - hit.at < CACHE_TTL_MS) return hit.kind;
    const kind = detectLaneAppProjectKind(key);
    if (cache.size > 256) cache.clear();
    cache.set(key, { kind, at: t });
    return kind;
  };
}

/** The one line that sends app work through the plan card first. */
export function buildLaneAppProjectLine(kind: LaneAppProjectKind, shell: LaneDirectiveShell): string {
  const cli = shell === "powershell" ? "& \"$env:DAEX_CLI_PATH\"" : "\"$DAEX_CLI_PATH\"";
  const what = kind === "expo" ? "an Expo app" : "an iOS app";
  const direct = kind === "expo" ? "`npx expo start`, `xcodebuild`, `xcrun simctl`" : "`xcodebuild`, `xcrun simctl`";
  return `This lane is ${what}. To run, preview, test, put it on a phone, share or ship it, first run \`${cli} apple plan <preview|test|my-iphone|share|ship> --ask --text\` and let the person pick on the card; their pick is their approval, so never ask again with your own question tool; then run the steps it returns (skill \`daex-apple\`). Never start with ${direct} or a generic run skill: they skip the person's choice.`;
}
