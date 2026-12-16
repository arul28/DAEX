import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A fast static read of a folder: is it an Expo app, which SDK, and does it
 * look like it needs a compiled dev build rather than Expo Go. No child
 * process, no network, no config evaluation (`app.config.ts` is read as text).
 *
 * `likelyNeedsDevBuild` is a guess made before Metro runs. Metro's own
 * `/_expo/open` answer (`availableRuntimes`, see `expoMetroService.ts`) is the
 * authority once the server is up.
 */
export type ExpoProjectDetection = {
  isExpo: boolean;
  sdkMajor: number | null;
  hasExpoDevClient: boolean;
  hasIosDir: boolean;
  hasAndroidDir: boolean;
  bundleIdentifier: string | null;
  likelyNeedsDevBuild: boolean;
  /** Why each answer came out as it did, in plain words, for logs and blockers. */
  reasons: string[];
};

/**
 * Packages with native code Expo Go does not ship. One of them in
 * `dependencies` means the app needs its own build.
 */
const NATIVE_PACKAGES_OUTSIDE_EXPO_GO = [
  "react-native-vision-camera",
  "react-native-purchases",
  "react-native-mmkv",
  "react-native-iap",
  "react-native-ble-plx",
  "react-native-health",
  "@stripe/stripe-terminal-react-native",
];
const NATIVE_SCOPES_OUTSIDE_EXPO_GO = ["@react-native-firebase/"];

const MAX_PARENT_LOOKUPS = 6;

/** Expo's dynamic config files, in the order Expo looks for them. They run after `app.json` and may change it. */
export const EXPO_DYNAMIC_CONFIG_FILES = ["app.config.ts", "app.config.js", "app.config.mjs", "app.config.cjs"] as const;

type PackageJson = {
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  version?: unknown;
};

/** A JSON file's value, or null when it is missing or not JSON. */
export async function readJsonOrNull<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch {
    return null;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The SDK major an `expo` version pins: an exact version or a `~` / `^` /
 * `=` range on one major (`~58.1.2`, `^57.0.0`, `58`, `58.x`). Null for
 * anything that spans or hides the major (`>=57.0.0 <59`, `*`, tags, URLs,
 * `workspace:`), so the installed copy decides instead.
 */
export function expoSdkMajorFromRange(range: unknown): number | null {
  if (typeof range !== "string") return null;
  const match = /^[~^=]?v?(\d+)(?:\.(?:\d+|[xX*])){0,2}(?:[-+][0-9A-Za-z.-]+)?$/.exec(range.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) && major > 0 ? major : null;
}

/** The `sdkVersions` key `api.expo.dev` uses for an SDK major: `58` -> `"58.0.0"`. */
export function expoSdkVersionKey(sdkMajor: number): string {
  return `${sdkMajor}.0.0`;
}

/** The version of the `expo` package Node would load for this project (its own `node_modules`, then the workspace's). */
async function installedExpoMajor(projectDir: string): Promise<number | null> {
  let dir = projectDir;
  for (let depth = 0; depth <= MAX_PARENT_LOOKUPS; depth += 1) {
    const pkg = await readJsonOrNull<PackageJson>(path.join(dir, "node_modules", "expo", "package.json"));
    if (pkg) return expoSdkMajorFromRange(pkg.version);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

type AppJson = { expo?: { ios?: { bundleIdentifier?: unknown } }; ios?: { bundleIdentifier?: unknown } };

/**
 * `ios.bundleIdentifier` as Expo resolves it. A dynamic `app.config.(ts|js|mjs|cjs)`
 * runs after `app.json` and may override it, so it decides first: a literal
 * in it, read as text, or null when only evaluating it would tell. `app.json`
 * answers only when there is no dynamic config.
 */
async function readBundleIdentifier(projectDir: string, reasons: string[]): Promise<string | null> {
  for (const name of EXPO_DYNAMIC_CONFIG_FILES) {
    const source = await readText(path.join(projectDir, name));
    if (source === null) continue;
    const literal = /\bbundleIdentifier\s*:\s*(["'`])([A-Za-z0-9.-]+)\1/.exec(source);
    if (literal) return literal[2]!;
    reasons.push(`${name} sets its config in code; the bundle identifier is only known once Expo evaluates it.`);
    return null;
  }
  const appJson = await readJsonOrNull<AppJson>(path.join(projectDir, "app.json"));
  const fromJson = appJson?.expo?.ios?.bundleIdentifier ?? appJson?.ios?.bundleIdentifier;
  return typeof fromJson === "string" && fromJson.trim() ? fromJson.trim() : null;
}

/**
 * Whether a native folder is Continuous Native Generation output (`expo
 * prebuild` makes it and `.gitignore` ignores it) rather than a committed,
 * hand-edited native project.
 */
export async function isGeneratedNativeDir(projectDir: string, folder: "ios" | "android"): Promise<boolean> {
  const gitignore = await readText(path.join(projectDir, ".gitignore"));
  if (!gitignore) return false;
  return gitignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => line === `/${folder}` || line === `/${folder}/` || line === folder || line === `${folder}/`);
}

export async function detectExpoProject(projectDir: string): Promise<ExpoProjectDetection> {
  const root = path.resolve(projectDir);
  const reasons: string[] = [];
  const [pkg, hasIosDir, hasAndroidDir] = await Promise.all([
    readJsonOrNull<PackageJson>(path.join(root, "package.json")),
    isDirectory(path.join(root, "ios")),
    isDirectory(path.join(root, "android")),
  ]);
  const result: ExpoProjectDetection = {
    isExpo: false,
    sdkMajor: null,
    hasExpoDevClient: false,
    hasIosDir,
    hasAndroidDir,
    bundleIdentifier: null,
    likelyNeedsDevBuild: false,
    reasons,
  };
  if (!pkg) {
    reasons.push("No readable package.json.");
    return result;
  }
  const dependencies = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };
  if (!("expo" in dependencies)) {
    reasons.push("package.json does not depend on expo.");
    return result;
  }
  result.isExpo = true;

  result.sdkMajor = expoSdkMajorFromRange(dependencies.expo);
  if (result.sdkMajor !== null) {
    reasons.push(`package.json pins expo ${String(dependencies.expo)} (SDK ${result.sdkMajor}).`);
  } else {
    result.sdkMajor = await installedExpoMajor(root);
    reasons.push(
      result.sdkMajor !== null
        ? `package.json does not pin an expo version; the installed expo is SDK ${result.sdkMajor}.`
        : `package.json does not pin an expo version and none is installed; the SDK is unknown.`,
    );
  }

  result.bundleIdentifier = await readBundleIdentifier(root, reasons);

  result.hasExpoDevClient = "expo-dev-client" in dependencies;
  if (result.hasExpoDevClient) {
    result.likelyNeedsDevBuild = true;
    reasons.push("expo-dev-client is installed, so the app is meant to run in its own dev build.");
  }

  const outsideExpoGo = Object.keys(pkg.dependencies ?? {}).filter(
    (name) => NATIVE_PACKAGES_OUTSIDE_EXPO_GO.includes(name) || NATIVE_SCOPES_OUTSIDE_EXPO_GO.some((scope) => name.startsWith(scope)),
  );
  if (outsideExpoGo.length) {
    result.likelyNeedsDevBuild = true;
    reasons.push(`${outsideExpoGo.join(", ")} ${outsideExpoGo.length === 1 ? "has" : "have"} native code Expo Go does not include.`);
  }

  if (hasIosDir) {
    if (await isGeneratedNativeDir(root, "ios")) {
      reasons.push("ios/ is generated by expo prebuild (it is in .gitignore); Expo Go still runs the app.");
    } else {
      result.likelyNeedsDevBuild = true;
      reasons.push("ios/ is a committed native project, which may hold native code Expo Go does not run.");
    }
  }
  if (!result.likelyNeedsDevBuild) reasons.push("Nothing here needs native code beyond Expo Go.");
  return result;
}

/**
 * The app's own name for a person to read: `expo.name` from app.json, else the
 * package name, else the folder. A folder alone misleads: an app synced to
 * another Mac lives in a DAEX folder named `files`.
 */
export function expoAppDisplayName(projectDir: string): string {
  const read = (file: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(projectDir, file), "utf8"));
      return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
  const app = read("app.json");
  const expo = app && typeof app.expo === "object" && app.expo ? app.expo as Record<string, unknown> : null;
  return text(expo?.name) ?? text(app?.name) ?? text(read("package.json")?.name) ?? path.basename(projectDir);
}

/**
 * Whether Expo's CLI on this computer is signed in, read from its own state
 * file (`$EXPO_HOME` or `~/.expo/state.json`) or an `EXPO_TOKEN`; nothing is
 * spawned. Expo Go on a real iPhone opens a relayed project only when the CLI
 * serving it and Expo Go are signed in to the same Expo account.
 */
export function readExpoCliAccount(env: NodeJS.ProcessEnv = process.env): { signedIn: boolean; username: string | null } {
  if (env.EXPO_TOKEN?.trim()) return { signedIn: true, username: null };
  try {
    const home = env.EXPO_HOME?.trim() || path.join(os.homedir(), ".expo");
    const state = JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")) as { auth?: { sessionSecret?: unknown; username?: unknown } | null };
    const auth = state?.auth;
    const signedIn = typeof auth?.sessionSecret === "string" && auth.sessionSecret.length > 0;
    return { signedIn, username: signedIn && typeof auth?.username === "string" && auth.username.trim() ? auth.username.trim() : null };
  } catch {
    return { signedIn: false, username: null };
  }
}
