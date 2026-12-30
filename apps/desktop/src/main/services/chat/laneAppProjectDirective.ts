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

const CACHE_TTL_MS = 30_000;

/**
 * Whether a package.json depends on `expo`: the same rule as
 * `detectExpoProject` (expo/expoProjectDetect.ts), read synchronously.
 */
function dependsOnExpo(dir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(dir, "package.json"), "utf8");
    if (raw.length > 512 * 1024) return false;
    const pkg = JSON.parse(raw) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
    return Boolean(pkg.dependencies?.expo ?? pkg.devDependencies?.expo);
  } catch {
    return false;
  }
}

/** An Xcode project, workspace or XcodeGen spec, as `detectXcodeSource` (apple/applePlanAppDetect.ts) finds one. */
function holdsXcodeSource(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some((name) => /\.(?:xcodeproj|xcworkspace)$/.test(name) || name === "project.yml");
  } catch {
    return false;
  }
}

/**
 * A top-level read with the plan's own rules: an Expo app, or an Xcode source
 * at the root or in a bare React Native `ios/` folder. Synchronous because the
 * send path is; a Swift package alone gets no hint (it may be no app at all),
 * and a monorepo with its app deeper down is left to the skill.
 */
function detectLaneAppProjectKind(worktreePath: string): LaneAppProjectKind | null {
  if (dependsOnExpo(worktreePath)) return "expo";
  if (holdsXcodeSource(worktreePath) || holdsXcodeSource(path.join(worktreePath, "ios"))) return "ios";
  return null;
}

/** Which kind of app a worktree is, cached per worktree so a send never rescans a folder. */
export function createLaneAppProjectLookup(): (worktreePath: string) => LaneAppProjectKind | null {
  const cache = new Map<string, { kind: LaneAppProjectKind | null; at: number }>();
  return (worktreePath) => {
    const key = worktreePath.trim();
    if (!key) return null;
    const hit = cache.get(key);
    const t = Date.now();
    if (hit && t - hit.at < CACHE_TTL_MS) return hit.kind;
    const kind = detectLaneAppProjectKind(key);
    if (cache.size > 256) cache.clear();
    cache.set(key, { kind, at: t });
    return kind;
  };
}

/** The DAEX that launched the agent, as its shell runs it (`"$DAEX_CLI_PATH"` / `& "$env:DAEX_CLI_PATH"`). */
export function laneCliPrefix(shell: LaneDirectiveShell): string {
  return shell === "powershell" ? "& \"$env:DAEX_CLI_PATH\"" : "\"$DAEX_CLI_PATH\"";
}

/** The one line that sends app work through the plan card first. */
export function buildLaneAppProjectLine(kind: LaneAppProjectKind, shell: LaneDirectiveShell): string {
  const cli = laneCliPrefix(shell);
  const what = kind === "expo" ? "an Expo app" : "an iOS app";
  const direct = kind === "expo" ? "`npx expo start`, `xcodebuild`, `xcrun simctl`" : "`xcodebuild`, `xcrun simctl`";
  return `This lane is ${what}. Follow \`daex-apple\`. For “use my Mac Studio”, route to the unique trusted match with \`${cli} devices use "ios@Mac Studio"\` or one action's \`--machine "Mac Studio"\`. Reuse a valid pick for later steps and helpers. Inspect \`${cli} apple plan <preview|test|my-iphone|share|ship> --text\`. Add \`--ask\` only for required decisions, approvals or a plan's wait instruction. Follow the returned steps. Fix and retry failed steps on the same computer. Never start with ${direct} or a generic run skill.`;
}
