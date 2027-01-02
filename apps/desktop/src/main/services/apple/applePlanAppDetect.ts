import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  AppleAppStack,
  ApplePlanAppCapabilities,
  ApplePlatformTarget,
  MobilePlanFacts,
} from "../../../shared/applePlan";
import {
  detectExpoProject,
  EXPO_DYNAMIC_CONFIG_FILES,
  readJsonOrNull,
} from "../expo/expoProjectDetect";
import { appleWorkspacePath } from "./appleWorkspace";
import { isPathInside } from "../shared/pathCompare";
import { resolveExpoCliScript } from "../expo/expoMetroService";
import {
  applicationTargets,
  hasTestTarget,
  iosBuildSetting,
  iphoneApplicationTargets,
  literalBundleId,
  parseXcodeProject,
  releaseConfiguration,
} from "./xcodeProjectFile";

const MAX_DYNAMIC_CONFIG_BYTES = 256 * 1024;
const MAX_SCAN_FILES = 120;
const MAX_SCAN_DEPTH = 4;

const PUSH_PACKAGES = [
  "expo-notifications",
  "@react-native-firebase/messaging",
  "onesignal-expo-plugin",
  "react-native-onesignal",
  "@capacitor/push-notifications",
  "firebase_messaging",
];

const IAP_PACKAGES = [
  "react-native-iap",
  "expo-iap",
  "react-native-purchases",
  "expo-in-app-purchases",
  "react-native-adapty",
  "@revenuecat/purchases-capacitor",
  "in_app_purchase",
  "purchases_flutter",
];

const WIDGET_PACKAGES = [
  "expo-apple-targets",
  "@bacons/apple-targets",
  "react-native-widget-extension",
];

const ICLOUD_PACKAGES = [
  "react-native-cloud-store",
  "expo-icloud-storage",
  "react-native-cloud-fs",
];

type PackageJsonShape = {
  name?: unknown;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
};

export type DynamicExpoConfigIntrospector = (
  appRoot: string,
) => Promise<{
  bundleIdentifier?: string | null;
  plugins?: string[];
  entitlements?: Record<string, unknown> | null;
  supportsTablet?: boolean | null;
} | null>;

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readTextOrNull(p: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(p, "utf8");
  } catch {
    return null;
  }
}

async function hasNodeModules(appRoot: string): Promise<boolean> {
  let dir = path.resolve(appRoot);
  for (let depth = 0; depth < 5; depth += 1) {
    if (await isDir(path.join(dir, "node_modules"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

async function hasInstalledPackage(appRoot: string, packageName: string): Promise<boolean> {
  const parts = packageName.split("/");
  let dir = path.resolve(appRoot);
  for (let depth = 0; depth < 5; depth += 1) {
    if (await isDir(path.join(dir, "node_modules", ...parts))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

type StaticDynamicConfigResult = {
  isPurelyStatic: boolean;
  bundleIdentifier?: string | null;
  plugins?: string[];
  entitlements?: Record<string, unknown> | null;
  supportsTablet?: boolean | null;
};

/**
 * Purely static text inspection of `app.config.(ts|js|mjs|cjs)`.
 * Read-only planning NEVER executes project code (`getConfig()`, `require()`, or
 * child `node` processes) so an untrusted checkout cannot read local files or
 * make network requests before the user approves anything.
 */
async function staticInspectDynamicExpoConfig(
  appRoot: string,
  dynamicConfigFile: string,
): Promise<StaticDynamicConfigResult | null> {
  const filePath = path.join(appRoot, dynamicConfigFile);
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_DYNAMIC_CONFIG_BYTES) return null;
  } catch {
    return null;
  }
  const source = await readTextOrNull(filePath);
  if (source === null) return null;

  // Strip comments so commented-out lines do not trigger false positives.
  const uncommented = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  // Any runtime code (imports other than `import type`, require, process.env,
  // dynamic function export, or function calls) cannot be resolved statically.
  const hasRuntimeImport = /^\s*import\s+(?!type\b)/m.test(uncommented);
  const hasDynamicCode = hasRuntimeImport
    || /\brequire\s*\(/.test(uncommented)
    || /\bprocess\s*\./.test(uncommented)
    || /\bexport\s+default\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(uncommented)
    || /\bmodule\.exports\s*=\s*(?:async\s*)?(?:\([^)]*\)\s*=>|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(uncommented);

  const bundleMatch = /\bbundleIdentifier\s*:\s*(["'`])([A-Za-z0-9.-]+)\1/.exec(uncommented);
  const tabletMatch = /\bsupportsTablet\s*:\s*(true|false)\b/.exec(uncommented);

  const plugins: string[] = [];
  const pluginsBlock = /\bplugins\s*:\s*\[([\s\S]*?)\]/.exec(uncommented);
  if (pluginsBlock?.[1]) {
    const strMatches = pluginsBlock[1].matchAll(/(["'])([@A-Za-z0-9._/-]+)\1/g);
    for (const m of strMatches) {
      if (m[2]) plugins.push(m[2]);
    }
  }

  const entitlements: Record<string, unknown> = {};
  if (/["']aps-environment["']/.test(uncommented)) {
    entitlements["aps-environment"] = true;
  }
  if (/["']com\.apple\.security\.application-groups["']/.test(uncommented)) {
    entitlements["com.apple.security.application-groups"] = true;
  }
  if (/["']com\.apple\.developer\.icloud-container-identifiers["']/.test(uncommented)) {
    entitlements["com.apple.developer.icloud-container-identifiers"] = true;
  }
  if (/["']com\.apple\.developer\.icloud-services["']/.test(uncommented)) {
    entitlements["com.apple.developer.icloud-services"] = true;
  }

  return {
    isPurelyStatic: !hasDynamicCode,
    bundleIdentifier: bundleMatch?.[2] ?? null,
    plugins,
    entitlements: Object.keys(entitlements).length > 0 ? entitlements : null,
    supportsTablet: tabletMatch ? tabletMatch[1] === "true" : null,
  };
}

async function listSubEntries(dir: string): Promise<fs.Dirent[]> {
  try {
    return await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function collectFiles(
  root: string,
  predicate: (relPath: string, name: string) => boolean,
  maxDepth = MAX_SCAN_DEPTH,
): Promise<string[]> {
  const results: string[] = [];
  const skipDirs = new Set([
    "node_modules",
    ".git",
    ".ade",
    ".daex",
    "DerivedData",
    "build",
    "dist",
    ".expo",
    "Pods",
    ".next",
    ".turbo",
    "android",
  ]);
  const walk = async (dir: string, relBase: string, depth: number): Promise<void> => {
    if (depth > maxDepth || results.length >= MAX_SCAN_FILES) return;
    // Inspect top-level build manifests before sampling nested Swift
    // sources. A large Sources/ tree must not crowd out the test targets
    // or Metal shader files.
    const entries = await listSubEntries(dir);
    const priority = (name: string) => (
      name.endsWith(".xcodeproj") || name === "project.yml" || name === "Package.swift"
        ? 0
        : name === "ios"
          ? 1
          : name.endsWith(".metal")
            ? 2
            : 3
    );
    entries.sort((a, b) => priority(a.name) - priority(b.name));
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) break;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isFile() && predicate(rel, entry.name)) {
        results.push(abs);
      }
      if (entry.isDirectory() && !skipDirs.has(entry.name) && !entry.name.endsWith(".xcassets")) {
        await walk(abs, rel, depth + 1);
      }
    }
  };
  await walk(root, "", 0);
  return results;
}

type XcodeSource = "project" | "xcodegen" | "package";

async function detectSharedXcodeScheme(containerPath: string): Promise<string | null> {
  const schemesDir = path.join(containerPath, "xcshareddata", "xcschemes");
  const entries = await listSubEntries(schemesDir);
  const schemes = entries
    .filter((item) => item.isFile() && item.name.endsWith(".xcscheme"))
    .map((item) => item.name.slice(0, -".xcscheme".length).trim())
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  if (schemes.length === 1) return schemes[0]!;
  if (schemes.length > 1) {
    const baseName = path.basename(containerPath).replace(/\.(?:xcodeproj|xcworkspace)$/, "");
    const exact = schemes.find((name) => name === baseName);
    if (exact) return exact;
  }
  return null;
}

/** Native build runners cd to the selected folder. Retain the folder that
 * actually owns the container/spec, including an app's nested ios directory. */
async function detectXcodeSource(dir: string): Promise<{
  kind: XcodeSource;
  root: string;
  projectPath?: string;
  scheme?: string | null;
  generated?: boolean;
} | null> {
  const entries = await listSubEntries(dir);
  const folders = [{ root: dir, entries }];
  if (entries.some((item) => item.name === "ios" && item.isDirectory())) {
    const root = path.join(dir, "ios");
    folders.push({ root, entries: await listSubEntries(root) });
  }
  for (const folder of folders) {
    const containers = folder.entries
      .filter((item) => item.isDirectory() && /\.(?:xcodeproj|xcworkspace)$/.test(item.name))
      .sort((a, b) => {
        const aWs = a.name.endsWith(".xcworkspace") ? 0 : 1;
        const bWs = b.name.endsWith(".xcworkspace") ? 0 : 1;
        return aWs - bWs || a.name.localeCompare(b.name);
      });
    if (containers.length > 0) {
      const primary = containers[0]!;
      const projectPath = path.join(folder.root, primary.name);
      let scheme = await detectSharedXcodeScheme(projectPath);
      if (!scheme && primary.name.endsWith(".xcworkspace")) {
        // CocoaPods and similar workspaces often keep shared schemes in the sibling .xcodeproj.
        const wsBase = primary.name.slice(0, -".xcworkspace".length);
        const siblingProjects = containers
          .filter((item) => item.name.endsWith(".xcodeproj"))
          .sort((a, b) => {
            const aMatch = a.name.slice(0, -".xcodeproj".length) === wsBase ? 0 : 1;
            const bMatch = b.name.slice(0, -".xcodeproj".length) === wsBase ? 0 : 1;
            return aMatch - bMatch || a.name.localeCompare(b.name);
          });
        for (const sibling of siblingProjects) {
          scheme = await detectSharedXcodeScheme(path.join(folder.root, sibling.name));
          if (scheme) break;
        }
      }
      const generated = folder.entries.some((item) => item.isFile() && item.name === "project.yml");
      return { kind: "project", root: folder.root, projectPath, scheme, generated };
    }
  }
  for (const folder of folders) {
    if (folder.entries.some((item) => item.isFile() && item.name === "project.yml")) {
      return { kind: "xcodegen", root: folder.root };
    }
  }
  return entries.some((item) => item.isFile() && item.name === "Package.swift") ? { kind: "package", root: dir } : null;
}

/** Limit concurrent reads and release each batch before reading the next.
 * Large generated source files should not crowd out the project manifest. */
async function* readAppleFiles(files: string[]) {
  for (let i = 0; i < files.length; i += 4) {
    const batch = await Promise.all(files.slice(i, i + 4).map(async (filePath) => {
      const limit = path.basename(filePath) === "project.pbxproj" ? 16 * 1024 * 1024 : 1024 * 1024;
      const size = (await fs.promises.stat(filePath).catch(() => null))?.size;
      return { filePath, text: size != null && size <= limit ? await readTextOrNull(filePath) : null };
    }));
    yield* batch;
  }
}

/** Read XcodeGen targets without generating a project or evaluating build scripts.
 * Includes are relative to their spec, bounded and confined to this app. */
async function xcodeGenHasTests(root: string, file: string, text: string): Promise<boolean> {
  type Target = { type?: string; templates?: string[] };
  type Spec = { targets?: Record<string, Target>; targetTemplates?: Record<string, Target>; include?: unknown };
  const targets = new Map<string, Target>();
  const templates = new Map<string, Target>();
  const seen = new Set<string>();
  async function visit(spec: string, source?: string): Promise<void> {
    if (seen.has(spec) || seen.size >= 32) return;
    seen.add(spec);
    try {
      if (!source && (await fs.promises.stat(spec)).size > MAX_DYNAMIC_CONFIG_BYTES) return;
      const yaml = parseYaml(source ?? await fs.promises.readFile(spec, "utf8"), { maxAliasCount: 32, logLevel: "silent" }) as Spec;
      const includes = Array.isArray(yaml?.include) ? yaml.include : [yaml?.include];
      for (const entry of includes) {
        const name = typeof entry === "string" ? entry : entry?.path;
        if (typeof name !== "string" || !/\.(ya?ml|json)$/i.test(name)) continue;
        try {
          await visit(appleWorkspacePath(root, path.resolve(path.dirname(spec), name), "file"));
        } catch { /* Missing optional include or outside this app. */ }
      }
      for (const [key, target] of Object.entries(yaml?.targets ?? {})) targets.set(key, target);
      for (const [key, template] of Object.entries(yaml?.targetTemplates ?? {})) templates.set(key, template);
    } catch { /* An unreadable spec is not evidence of a test target. */ }
  }
  await visit(file, text);
  const visited = new Set<Target>();
  function isTest(target?: Target): boolean {
    if (!target || visited.has(target)) return false;
    visited.add(target);
    if (target.type) return target.type === "bundle.unit-test" || target.type === "bundle.ui-testing";
    return Array.isArray(target.templates) && target.templates.some((key) => isTest(templates.get(key)));
  }
  return [...targets.values()].some(isTest);
}

async function classifySingleAppDir(
  dir: string,
  introspector: DynamicExpoConfigIntrospector | null,
  options: { allowDynamicIntrospect?: boolean } = {},
): Promise<{
  root: string;
  stack: AppleAppStack;
  hasXCTestTarget: boolean;
  xcodeProjectUnreadable?: boolean;
  xcodeGenSpec?: boolean;
  xcodeSource?: XcodeSource | null;
  jsTestRunners: string[];
  bundleIdentifier: string | null;
  expoSdkMajor: number | null;
  dynamicConfigState: "none" | "introspected" | "unknown";
  capabilities: ApplePlanAppCapabilities;
  capabilityEvidence: string[];
  existingTooling: { easJson: boolean; matchfile: boolean };
  platformTargets: ApplePlatformTarget[];
  minXcodeVersion: string | null;
  reasons: string[];
}> {
  const reasons: string[] = [];
  const evidence = new Set<string>();
  const capabilities: ApplePlanAppCapabilities = {
    push: false,
    iap: false,
    appGroups: false,
    widgets: false,
    icloud: false,
  };
  const targets = new Set<ApplePlatformTarget>();

  const [pkg, pubspec, hasEasJson, hasMatchfileRoot, hasMatchfileFastlane, xcodeSource, expoDetection] = await Promise.all([
    readJsonOrNull<PackageJsonShape>(path.join(dir, "package.json")),
    readTextOrNull(path.join(dir, "pubspec.yaml")),
    pathExists(path.join(dir, "eas.json")),
    pathExists(path.join(dir, "Matchfile")),
    pathExists(path.join(dir, "fastlane", "Matchfile")),
    detectXcodeSource(dir),
    detectExpoProject(dir),
  ]);

  const allDeps: Record<string, unknown> = {
    ...(pkg?.devDependencies ?? {}),
    ...(pkg?.dependencies ?? {}),
  };
  const depNames = Object.keys(allDeps);

  let stack: AppleAppStack = "other";
  let bundleIdentifier: string | null = expoDetection.bundleIdentifier;
  const expoSdkMajor: number | null = expoDetection.sdkMajor;
  let dynamicConfigState: "none" | "introspected" | "unknown" = "none";

  // 1. Classify primary stack
  if (expoDetection.isExpo) {
    reasons.push(...expoDetection.reasons);
    const dynamicConfigFile = (await Promise.all(
      EXPO_DYNAMIC_CONFIG_FILES.map(async (name) => ((await pathExists(path.join(dir, name))) ? name : null)),
    )).find((name) => name !== null) ?? null;

    if (dynamicConfigFile) {
      const modulesPresent = await hasNodeModules(dir);
      const applyConfigFields = (cfg: {
        bundleIdentifier?: string | null;
        plugins?: string[];
        entitlements?: Record<string, unknown> | null;
        supportsTablet?: boolean | null;
      }) => {
        if (cfg.bundleIdentifier) bundleIdentifier = cfg.bundleIdentifier;
        if (cfg.supportsTablet) targets.add("ipados");
        const plugins = cfg.plugins ?? [];
        if (plugins.some((p) => /expo-notifications|onesignal|firebase\/messaging/i.test(p))) {
          capabilities.push = true;
          evidence.add("expo-config:push-plugin");
        }
        if (plugins.some((p) => /apple-targets|widget/i.test(p))) {
          capabilities.widgets = true;
          evidence.add("expo-config:widget-plugin");
        }
        const ent = cfg.entitlements ?? {};
        if ("aps-environment" in ent) {
          capabilities.push = true;
          evidence.add("expo-config:aps-environment");
        }
        if ("com.apple.security.application-groups" in ent) {
          capabilities.appGroups = true;
          evidence.add("expo-config:app-groups");
        }
        if ("com.apple.developer.icloud-container-identifiers" in ent || "com.apple.developer.icloud-services" in ent) {
          capabilities.icloud = true;
          evidence.add("expo-config:icloud");
        }
      };

      if (modulesPresent && options.allowDynamicIntrospect !== false && introspector) {
        const introspected = await introspector(dir);
        if (introspected) {
          dynamicConfigState = "introspected";
          applyConfigFields(introspected);
        } else {
          dynamicConfigState = "unknown";
          reasons.push(`${dynamicConfigFile} could not be evaluated; dynamic config capabilities remain unknown.`);
        }
      } else if (modulesPresent && options.allowDynamicIntrospect !== false) {
        // Read-only planning NEVER executes untrusted project JS/TS; inspect static literals only.
        const staticRead = await staticInspectDynamicExpoConfig(dir, dynamicConfigFile);
        if (staticRead?.isPurelyStatic) {
          dynamicConfigState = "introspected";
          applyConfigFields(staticRead);
        } else {
          if (staticRead) applyConfigFields(staticRead);
          dynamicConfigState = "unknown";
          reasons.push(`${dynamicConfigFile} runs code dynamically; read-only planning will not execute project config.`);
        }
      } else {
        dynamicConfigState = "unknown";
        reasons.push(`${dynamicConfigFile} is present without node_modules; skipping guesswork until dependencies are installed.`);
      }
    }

    // Check app.json static entitlements & tablet support when no dynamic config overrides
    const appJson = await readJsonOrNull<{
      expo?: {
        ios?: {
          supportsTablet?: boolean;
          entitlements?: Record<string, unknown>;
        };
        plugins?: unknown[];
      };
    }>(path.join(dir, "app.json"));
    if (appJson?.expo?.ios?.supportsTablet) targets.add("ipados");
    const staticEnt = appJson?.expo?.ios?.entitlements ?? {};
    if ("aps-environment" in staticEnt) {
      capabilities.push = true;
      evidence.add("app.json:aps-environment");
    }
    if ("com.apple.security.application-groups" in staticEnt) {
      capabilities.appGroups = true;
      evidence.add("app.json:app-groups");
    }
    if ("com.apple.developer.icloud-container-identifiers" in staticEnt || "com.apple.developer.icloud-services" in staticEnt) {
      capabilities.icloud = true;
      evidence.add("app.json:icloud");
    }

    const needsNativeFromWidgetsOrIap = depNames.some(
      (name) => WIDGET_PACKAGES.includes(name) || IAP_PACKAGES.includes(name),
    );
    stack = expoDetection.likelyNeedsDevBuild || needsNativeFromWidgetsOrIap || capabilities.widgets
      ? "native-expo"
      : "expo-go-compatible";
    targets.add("ios");
  } else if (pubspec !== null && /\bflutter\s*:/m.test(pubspec)) {
    stack = "flutter";
    targets.add("ios");
    reasons.push("Detected Flutter project via pubspec.yaml.");
  } else if (
    depNames.some((name) => name === "@capacitor/core" || name === "@capacitor/ios")
    || (await pathExists(path.join(dir, "capacitor.config.ts")))
    || (await pathExists(path.join(dir, "capacitor.config.json")))
  ) {
    stack = "capacitor";
    targets.add("ios");
    reasons.push("Detected Capacitor project.");
  } else if ("react-native" in allDeps) {
    stack = "bare-rn";
    targets.add("ios");
    reasons.push("Detected bare React Native project.");
  } else if (xcodeSource) {
    stack = "swiftui-xcode";
    reasons.push("Detected native Apple / Xcode project.");
  }

  // 2. Scan JS/Dart package dependencies for capabilities (IAP has no entitlement!)
  for (const dep of depNames) {
    if (PUSH_PACKAGES.includes(dep)) {
      capabilities.push = true;
      evidence.add(`dep:${dep}`);
    }
    if (IAP_PACKAGES.includes(dep)) {
      capabilities.iap = true;
      evidence.add(`dep:${dep}`);
    }
    if (WIDGET_PACKAGES.includes(dep)) {
      capabilities.widgets = true;
      evidence.add(`dep:${dep}`);
    }
    if (ICLOUD_PACKAGES.includes(dep)) {
      capabilities.icloud = true;
      evidence.add(`dep:${dep}`);
    }
  }
  if (pubspec) {
    for (const pkgName of IAP_PACKAGES) {
      if (new RegExp(`^\\s*${pkgName}\\s*:`, "m").test(pubspec)) {
        capabilities.iap = true;
        evidence.add(`pubspec:${pkgName}`);
      }
    }
    for (const pkgName of PUSH_PACKAGES) {
      if (new RegExp(`^\\s*${pkgName}\\s*:`, "m").test(pubspec)) {
        capabilities.push = true;
        evidence.add(`pubspec:${pkgName}`);
      }
    }
  }

  if (stack === "other") return { root: dir, stack, bundleIdentifier, expoSdkMajor, dynamicConfigState, capabilities,
    capabilityEvidence: [...evidence].sort(), existingTooling: { easJson: hasEasJson, matchfile: hasMatchfileRoot || hasMatchfileFastlane },
    platformTargets: [], minXcodeVersion: null, reasons, hasXCTestTarget: false, jsTestRunners: [] };

  // 3. Scan entitlements, pbxproj, Package.swift, Metal shaders, and Swift source files for Apple capabilities & platform targets
  const appleFiles = await collectFiles(
    dir,
    (_rel, name) =>
      name.endsWith(".entitlements")
      || name === "project.pbxproj"
      || name === "Package.swift"
      || name === "project.yml"
      || name === "Podfile"
      || name === ".xcode-version"
      || name.endsWith(".metal")
      || name.endsWith(".swift"),
  );
  const readableAppleFiles: string[] = [];
  for (const filePath of appleFiles) {
    if (filePath.endsWith(".metal")) {
      evidence.add(`metal:file:${path.basename(filePath)}`);
    } else {
      readableAppleFiles.push(filePath);
    }
  }

  let minXcodeVersion: string | null = null;
  let hasXCTestTarget = false;
  let projectsRead = 0;
  let projectsUnread = 0;
  const jsTestRunners: string[] = [];
  const modulesPresentForTests = await hasNodeModules(dir);
  const scriptMentions = (runner: string) =>
    Object.values(pkg?.scripts ?? {}).some((script) =>
      typeof script === "string" && script.split(/\s+/).includes(runner));
  const jestDeclared = "jest" in allDeps || "jest-expo" in allDeps;
  const jestMentioned = jestDeclared || scriptMentions("jest");
  if (jestMentioned) {
    const needsReactTestRenderer = expoDetection.isExpo || "react-native" in allDeps;
    const installHint = expoDetection.isExpo
      ? "`npx expo install jest-expo jest react-test-renderer -- --save-dev`"
      : "`npm install --save-dev jest react-test-renderer`";
    if (modulesPresentForTests) {
      const [hasJest, hasRtr] = await Promise.all([
        hasInstalledPackage(dir, "jest"),
        needsReactTestRenderer ? hasInstalledPackage(dir, "react-test-renderer") : Promise.resolve(true),
      ]);
      if (hasJest && hasRtr) {
        jsTestRunners.push("jest");
      } else {
        const missing = [!hasJest ? "jest" : null, !hasRtr ? "react-test-renderer" : null].filter(Boolean);
        reasons.push(
          `Jest test dependencies (${missing.join(", ")}) are missing from node_modules; install with ${installHint} before running \`npm test\`.`,
        );
      }
    } else {
      const hasRtrDeclared = !needsReactTestRenderer || "react-test-renderer" in allDeps;
      if (jestDeclared && hasRtrDeclared) {
        jsTestRunners.push("jest");
      } else {
        const missing = [!jestDeclared ? "jest" : null, !hasRtrDeclared ? "react-test-renderer" : null].filter(Boolean);
        reasons.push(
          `Jest test dependencies (${missing.join(", ")}) are not installed; install with ${installHint} before running \`npm test\`.`,
        );
      }
    }
  }
  const vitestDeclared = "vitest" in allDeps;
  if (vitestDeclared || scriptMentions("vitest")) {
    if (modulesPresentForTests ? await hasInstalledPackage(dir, "vitest") : vitestDeclared) {
      jsTestRunners.push("vitest");
    }
  }

  for await (const { filePath, text } of readAppleFiles(readableAppleFiles)) {
    const base = path.basename(filePath);
    if (!text) continue;

    if (base === ".xcode-version") {
      const m = /(\d+(?:\.\d+){0,2})/.exec(text.trim());
      if (m) minXcodeVersion = m[1]!;
      continue;
    }

    if (base.endsWith(".entitlements")) {
      if (text.includes("aps-environment")) {
        capabilities.push = true;
        evidence.add(`entitlement:${base}:aps-environment`);
      }
      if (text.includes("com.apple.security.application-groups")) {
        capabilities.appGroups = true;
        evidence.add(`entitlement:${base}:app-groups`);
      }
      if (
        text.includes("com.apple.developer.icloud-container-identifiers")
        || text.includes("com.apple.developer.icloud-services")
        || text.includes("com.apple.developer.ubiquity-kvstore-identifier")
      ) {
        capabilities.icloud = true;
        evidence.add(`entitlement:${base}:icloud`);
      }
    }

    if (base === "project.pbxproj" || base === "project.yml") {
      let settingsText = text;
      if (base === "project.yml") {
        hasXCTestTarget ||= await xcodeGenHasTests(dir, filePath, text);
      } else {
        const project = parseXcodeProject(text, path.dirname(path.dirname(filePath)));
        if (!project) {
          projectsUnread += 1;
          reasons.push(`${path.basename(path.dirname(filePath))} can't be read as an Xcode project.`);
          continue;
        }
        projectsRead += 1;
        hasXCTestTarget ||= hasTestTarget(project);
        // The app target's own ID, as a release builds it: the scheme's app first.
        const apps = iphoneApplicationTargets(project);
        const app = apps.find((target) => target.name === xcodeSource?.scheme) ?? apps[0] ?? applicationTargets(project)[0];
        bundleIdentifier ??= app ? literalBundleId(iosBuildSetting(releaseConfiguration(app)?.settings ?? {}, "PRODUCT_BUNDLE_IDENTIFIER")) : null;
        // One spelling for both file formats: the checks below read it like project.yml.
        settingsText = project.allSettings
          .flatMap((settings) => Object.entries(settings).map(([key, value]) => `${key} = ${value}`)).join("\n");
      }
      if (!bundleIdentifier && base === "project.yml") {
        // The app's own ID, not a test or extension target's. Extensions extend
        // the app's ID, so an ID others build on is the app's; else the first
        // plain one in file order. Only test or extension IDs: left unknown.
        // A value built from build variables ($(…) or ${…}) is skipped, not cut
        // down to its literal part.
        const ids = [...text.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*:\s*"?([^";\s]+)"?/g)]
          .map((match) => match[1]!)
          .filter((id) => literalBundleId(id) !== null);
        const plain = ids.filter((id) => !/(?:UI)?Tests$/.test(id)
          && !/[.-](?:ui)?tests?$|[.-](?:widget|extension|intents|clip|watchkitapp|watchkitextension|notification\w*)$/i.test(id));
        const pick = plain.find((id) => ids.some((other) => other !== id && other.startsWith(`${id}.`))) ?? plain[0];
        if (pick) bundleIdentifier = pick;
      }
      if (/\b(?:StoreKit|StoreKit2)\b/.test(text)) {
        capabilities.iap = true;
        evidence.add(`${base}:StoreKit`);
      }
      if (/\bWidgetKit\b|com\.apple\.widgetkit-extension|widget-extension/i.test(text)) {
        capabilities.widgets = true;
        evidence.add(`${base}:WidgetKit`);
      }
      if (/\bCloudKit\b/.test(text)) {
        capabilities.icloud = true;
        evidence.add(`${base}:CloudKit`);
      }
      if (/sourcecode\.metal\b|[\w.-]+\.metal\b/.test(text)) {
        evidence.add(`metal:${base}`);
      }
      if (/SDKROOT\s*[:=]\s*"?iphoneos"?|SUPPORTED_PLATFORMS[^\n]*iphoneos|platform:\s*iOS/i.test(settingsText)) {
        targets.add("ios");
      }
      if (/TARGETED_DEVICE_FAMILY\s*[:=]\s*"?1,2"?|TARGETED_DEVICE_FAMILY\s*[:=]\s*"?2"?/.test(settingsText)) {
        targets.add("ipados");
      }
      if (/SDKROOT\s*[:=]\s*"?watchos"?|SUPPORTED_PLATFORMS[^\n]*watchos|platform:\s*watchOS/i.test(settingsText)) {
        targets.add("watchos");
      }
      if (/SDKROOT\s*[:=]\s*"?appletvos"?|SUPPORTED_PLATFORMS[^\n]*appletvos|platform:\s*tvOS/i.test(settingsText)) {
        targets.add("tvos");
      }
      if (/SDKROOT\s*[:=]\s*"?xros"?|SUPPORTED_PLATFORMS[^\n]*xros|platform:\s*visionOS/i.test(settingsText)) {
        targets.add("visionos");
      }
      if (/SDKROOT\s*[:=]\s*"?macosx"?|SUPPORTED_PLATFORMS[^\n]*macosx|platform:\s*macOS/i.test(settingsText)) {
        targets.add("macos");
      }
    }

    if (base === "Package.swift") {
      if (/\.iOS\(/.test(text)) {
        targets.add("ios");
      }
      if (/\.macOS\(/.test(text)) {
        targets.add("macos");
      }
      if (/\.watchOS\(/.test(text)) {
        targets.add("watchos");
      }
      if (/\.tvOS\(/.test(text)) {
        targets.add("tvos");
      }
      if (/\.visionOS\(/.test(text)) {
        targets.add("visionos");
      }
      if (/purchases-ios|RevenueCat|StoreKit/i.test(text)) {
        capabilities.iap = true;
        evidence.add("Package.swift:IAP");
      }
      if (/[\w.-]+\.metal\b|\b(?:MetalPetal|mlx-swift|swift-metal|llama\.cpp|whisper\.cpp)\b/i.test(text)) {
        evidence.add("metal:Package.swift");
      }
    }

    if (base === "Podfile") {
      if (/RevenueCat|PurchasesHybridCommon/i.test(text)) {
        capabilities.iap = true;
        evidence.add("Podfile:RevenueCat");
      }
      if (/[\w.-]+\.metal\b|\b(?:MetalPetal|mlx-swift)\b/i.test(text)) {
        evidence.add("metal:Podfile");
      }
    }

    if (base.endsWith(".swift")) {
      if (/^\s*import\s+StoreKit\b/m.test(text) || /^\s*import\s+RevenueCat\b/m.test(text)) {
        capabilities.iap = true;
        evidence.add(`swift:${base}:StoreKit`);
      }
      if (/^\s*import\s+WidgetKit\b/m.test(text)) {
        capabilities.widgets = true;
        evidence.add(`swift:${base}:WidgetKit`);
      }
      if (/^\s*import\s+CloudKit\b/m.test(text)) {
        capabilities.icloud = true;
        evidence.add(`swift:${base}:CloudKit`);
      }
      if (/registerForRemoteNotifications\b|UNUserNotificationCenter\b/.test(text)) {
        capabilities.push = true;
        evidence.add(`swift:${base}:Push`);
      }
      if (/\bShaderLibrary\b/.test(text)) {
        evidence.add(`metal:swift:${base}`);
      }
    }
  }

  if (targets.size === 0) targets.add("ios");
  // A fresh `expo init` app has no node_modules yet: the plan's preview step adds --install.
  // The same check `expo preview` makes before it says deps_missing (Expo's own CLI is installed).
  const dependenciesInstalled = expoDetection.isExpo ? resolveExpoCliScript(dir) !== null : undefined;

  const appRoot = stack === "swiftui-xcode" && xcodeSource ? xcodeSource.root : dir;
  let xcodeProjectPath: string | null = null;
  if (xcodeSource?.projectPath && isPathInside(xcodeSource.projectPath, appRoot)) {
    const rel = path.relative(appRoot, xcodeSource.projectPath).split(path.sep).join("/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      xcodeProjectPath = rel;
    }
  }

  return {
    root: appRoot,
    stack,
    ...(dependenciesInstalled !== undefined ? { dependenciesInstalled } : {}),
    xcodeSource: xcodeSource?.kind ?? null,
    ...(xcodeProjectPath ? { xcodeProjectPath } : {}),
    ...(xcodeSource?.scheme ? { xcodeScheme: xcodeSource.scheme } : {}),
    ...(xcodeSource?.generated ? { xcodeGenSpec: true } : {}),
    ...(projectsUnread > 0 && projectsRead === 0 ? { xcodeProjectUnreadable: true } : {}),
    hasXCTestTarget,
    jsTestRunners,
    bundleIdentifier,
    expoSdkMajor,
    dynamicConfigState,
    capabilities,
    capabilityEvidence: [...evidence].sort(),
    existingTooling: {
      easJson: hasEasJson,
      matchfile: hasMatchfileRoot || hasMatchfileFastlane,
    },
    platformTargets: [...targets],
    minXcodeVersion,
    reasons,
  };
}

/** Whether the detected app contains `.metal` shader files or Metal shader dependencies requiring Xcode's Metal Toolchain. */
export function appUsesMetalShaders(app: Pick<MobilePlanFacts["app"], "capabilityEvidence">): boolean {
  return app.capabilityEvidence.some((entry) => entry.startsWith("metal:"));
}

/**
 * Inspects a project or monorepo root to produce Fact #5 (`facts.app`) for
 * `daex apple plan`. Never modifies files and never guesses when a dynamic
 * `app.config.ts` exists without `node_modules`.
 */
export async function detectAppleAppFact(input: {
  rootPath: string | null;
  explicitSubpath?: string | null;
  introspectDynamicConfig?: DynamicExpoConfigIntrospector;
}): Promise<MobilePlanFacts["app"]> {
  const empty: MobilePlanFacts["app"] = {
    root: input.rootPath,
    stack: "other",
    platformTargets: [],
    bundleIdentifier: null,
    expoSdkMajor: null,
    dynamicConfigState: "none",
    capabilities: { push: false, iap: false, appGroups: false, widgets: false, icloud: false },
    capabilityEvidence: [],
    existingTooling: { easJson: false, matchfile: false },
    candidateTargets: [],
    minXcodeVersion: null,
    reasons: input.rootPath ? [] : ["No project folder provided."],
  };
  if (!input.rootPath) return empty;

  const targetDir = appleWorkspacePath(input.rootPath, input.explicitSubpath ?? ".");

  const introspector = input.introspectDynamicConfig ?? null;
  const rootResult = await classifySingleAppDir(targetDir, introspector, { allowDynamicIntrospect: true });

  // If the target itself is a concrete mobile app, or the caller pinned an explicit subpath, return it directly.
  if (rootResult.stack !== "other" || input.explicitSubpath) {
    return {
      ...rootResult,
      candidateTargets: [],
    };
  }

  // Otherwise scan monorepo locations: direct children, apps/*, packages/*
  const candidateDirs: Array<{ abs: string; rel: string; name: string }> = [];
  const seen = new Set<string>();
  const addContainerChildren = async (containerRel: string) => {
    const containerAbs = containerRel ? path.join(targetDir, containerRel) : targetDir;
    // apps/ or packages/ can itself be a link to a foreign checkout.
    if (containerRel && !(await fs.promises.lstat(containerAbs).catch(() => null))?.isDirectory()) return;
    const entries = await listSubEntries(containerAbs);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      if (!containerRel && (entry.name === "apps" || entry.name === "packages")) continue;
      const rel = containerRel ? `${containerRel}/${entry.name}` : entry.name;
      const abs = path.join(containerAbs, entry.name);
      if (seen.has(abs)) continue;
      seen.add(abs);
      candidateDirs.push({ abs, rel, name: entry.name });
    }
  };
  await Promise.all([
    addContainerChildren(""),
    addContainerChildren("apps"),
    addContainerChildren("packages"),
  ]);

  const detected: Array<{
    abs: string;
    rel: string;
    name: string;
    result: Awaited<ReturnType<typeof classifySingleAppDir>>;
  }> = [];

  // Bound sibling discovery and keep its order deterministic. Never
  // evaluate an unselected sibling’s dynamic config.
  candidateDirs.sort((a, b) => a.rel.localeCompare(b.rel));
  for (let start = 0; start < candidateDirs.length; start += 6) {
    const batch = await Promise.all(candidateDirs.slice(start, start + 6).map(async (cand) => ({
      ...cand, result: await classifySingleAppDir(cand.abs, introspector, { allowDynamicIntrospect: false }),
    })));
    detected.push(...batch.filter((item) => item.result.stack !== "other"));
  }

  if (detected.length === 1) {
    const only = detected[0]!;
    // Single discovered app: now safe to introspect its dynamic config if node_modules exist.
    const refined = only.result.dynamicConfigState === "unknown"
      ? await classifySingleAppDir(only.abs, introspector, { allowDynamicIntrospect: true })
      : only.result;
    return {
      ...refined,
      candidateTargets: [{ path: only.rel, name: only.name, stack: refined.stack }],
      reasons: [`Detected single mobile app at ${only.rel}.`, ...refined.reasons],
    };
  }

  if (detected.length > 1) {
    const mergedTargets = new Set<ApplePlatformTarget>();
    const mergedEvidence = new Set<string>();
    const mergedCaps: ApplePlanAppCapabilities = { push: false, iap: false, appGroups: false, widgets: false, icloud: false };
    let easJson = rootResult.existingTooling.easJson;
    let matchfile = rootResult.existingTooling.matchfile;
    for (const item of detected) {
      for (const t of item.result.platformTargets) mergedTargets.add(t);
      for (const ev of item.result.capabilityEvidence) mergedEvidence.add(ev);
      if (item.result.capabilities.push) mergedCaps.push = true;
      if (item.result.capabilities.iap) mergedCaps.iap = true;
      if (item.result.capabilities.appGroups) mergedCaps.appGroups = true;
      if (item.result.capabilities.widgets) mergedCaps.widgets = true;
      if (item.result.capabilities.icloud) mergedCaps.icloud = true;
      if (item.result.existingTooling.easJson) easJson = true;
      if (item.result.existingTooling.matchfile) matchfile = true;
    }
    return {
      root: targetDir,
      stack: "monorepo-multi-target",
      platformTargets: [...mergedTargets],
      bundleIdentifier: null,
      expoSdkMajor: null,
      dynamicConfigState: detected.some((d) => d.result.dynamicConfigState === "unknown") ? "unknown" : "none",
      capabilities: mergedCaps,
      capabilityEvidence: [...mergedEvidence].sort(),
      existingTooling: { easJson, matchfile },
      candidateTargets: detected
        .map((d) => ({ path: d.rel, name: d.name, stack: d.result.stack }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      minXcodeVersion: null,
      reasons: [`Found ${detected.length} mobile app targets: ${detected.map((d) => d.rel).join(", ")}.`],
    };
  }

  return {
    ...rootResult,
    candidateTargets: [],
  };
}
