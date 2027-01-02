/**
 * DAEX Verify's decisions, as pure functions: whether a pull request is reviewed, where,
 * what that computer may hold, and when the shared snapshot may be made again. The server
 * decides with them and the engine checks again with them before it runs anything.
 */
import type { VerifyIngressEvent, VerifyMachineTarget, VerifyProofMode, VerifyRepoConfig, VerifySandboxPolicy, VerifySnapshotPiggyback, VerifySnapshotRefreshPolicy } from "./verifyTypes";

/**
 * Whether `value` matches a glob: `*` is anything but `/`, `**` anything, `**` + `/` any folders or none.
 * Walks the value once per piece of the pattern, so no pattern can make it slow the way a RegExp can be.
 */
export function verifyGlobMatches(pattern: string, value: string): boolean {
  let row: boolean[] = [true, ...new Array<boolean>(value.length).fill(false)];
  for (const piece of pattern.match(/\*\*\/|\*\*|\*|[^*]/g) ?? []) {
    let open = false;
    row = row.map((reached, at) => {
      if (piece.length === 1 && piece !== "*") return at > 0 && row[at - 1]! && value[at - 1] === piece;
      if (piece === "*" && at > 0 && value[at - 1] === "/") open = false;
      const before = open;
      open ||= reached;
      return piece === "**/" ? reached || (before && value[at - 1] === "/") : open;
    });
  }
  return row[value.length]!;
}

/** A pattern without a `/` names a file in any folder (`*.md`), as in `.gitignore`. */
const pathMatches = (pattern: string, path: string): boolean =>
  verifyGlobMatches(pattern, path) || (!pattern.includes("/") && verifyGlobMatches(pattern, path.slice(path.lastIndexOf("/") + 1)));
const anyOf = (patterns: readonly string[], value: string, matches = verifyGlobMatches): boolean => patterns.some((pattern) => matches(pattern, value));
const named = (names: readonly string[], value: string | null): boolean => value !== null && names.some((name) => name.toLowerCase() === value.toLowerCase());

/** Whether the repository's rules name files, so the pull request's file list is needed to decide. */
export const verifyNeedsPaths = ({ filters, computeConfig }: VerifyRepoConfig): boolean =>
  Boolean(filters.pathInclude.length || filters.pathExclude.length || computeConfig.pathBasedMachines.length);

export const verifyReviewedPaths = (paths: readonly string[], { pathInclude, pathExclude }: VerifyRepoConfig["filters"]): string[] =>
  paths.filter((path) => (!pathInclude.length || anyOf(pathInclude, path, pathMatches)) && !anyOf(pathExclude, path, pathMatches));

/**
 * DAEX Cloud can't run a review yet. A Cloud computer is signed in to the account, so an agent there
 * could read the vault and a GitHub token, which `verifySandboxPolicy` forbids. Until there is a
 * computer without them, the settings keep a Cloud choice but nothing starts on it.
 */
export const VERIFY_CLOUD_COMPUTERS = false;
/** Why this repository can't be turned on with its computers, or null. */
export function verifyComputeRefusal({ computeConfig }: VerifyRepoConfig): string | null {
  const targets = [computeConfig.target, ...computeConfig.pathBasedMachines.map((entry) => entry.target)];
  return !VERIFY_CLOUD_COMPUTERS && targets.some((target) => target.kind === "cloud" || target.cloudFallback) ? "Verify can't run on DAEX Cloud yet. Pick one of your own computers." : null;
}

/** Where a run goes: the first computer named for a changed file, else the repository's. */
export function verifyTargetFor({ computeConfig }: VerifyRepoConfig, changedPaths: readonly string[] | undefined): VerifyMachineTarget {
  return computeConfig.pathBasedMachines.find((entry) => changedPaths?.some((path) => anyOf(entry.paths, path, pathMatches)))?.target ?? computeConfig.target;
}

export type VerifyDecision = { run: true } | { run: false; reason: string };
const no = (reason: string): VerifyDecision => ({ run: false, reason });

/**
 * Whether an event on a pull request starts a review. `comment` (`@daex verify` by someone
 * with write access) and `manual` (the owner, in DAEX) are a person asking: the trigger and the
 * filters are for what starts by itself, so only the fork policy applies to them.
 */
export function verifyRunDecision(
  config: VerifyRepoConfig,
  event: Pick<VerifyIngressEvent, "author" | "authorIsBot" | "draft" | "isFork" | "headRef" | "baseRef" | "labels" | "changedPaths"> & { kind: VerifyIngressEvent["kind"] | "manual" },
): VerifyDecision {
  const { filters } = config;
  if (!config.enabled) return no("Verify is off for this repository.");
  if (event.isFork && filters.forkPolicy === "skip") return no("Verify does not review pull requests from forks of this repository.");
  if (event.kind === "comment" || event.kind === "manual") return { run: true };
  if (event.kind === "closed") return no("The pull request is closed.");
  if (event.isFork && filters.forkPolicy === "maintainer_trigger") return no("A pull request from a fork waits for a maintainer to comment “@daex verify”.");
  if (config.trigger === "manual_only") return no("Verify runs only when someone asks.");
  if (event.draft && (config.trigger === "ready_for_review" || filters.ignoreDrafts)) return no("The pull request is a draft.");
  if (event.authorIsBot && filters.ignoreBots) return no("A bot opened this pull request.");
  if (filters.authors.length && !named(filters.authors, event.author)) return no("Its author is not on this repository's list.");
  if (filters.branches.length && !anyOf(filters.branches, event.headRef)) return no("Its branch is not on this repository's list.");
  if (filters.targetBranches.length && !anyOf(filters.targetBranches, event.baseRef)) return no("Its target branch is not on this repository's list.");
  if (filters.labels.length && !event.labels.some((label) => named(filters.labels, label))) return no("It has none of this repository's labels.");
  if (event.changedPaths && !verifyReviewedPaths(event.changedPaths, filters).length) return no("It changes no file that Verify reviews here.");
  return { run: true };
}

/**
 * What the computer of a run may hold. It never gets a personal GitHub token or anything from the
 * personal vault: the server posts the review. The app's own secrets reach only code from the
 * repository itself. Nothing in a fork is run, only read: anyone can open one.
 */
export function verifySandboxPolicy(config: VerifyRepoConfig, { isFork }: { isFork: boolean }): VerifySandboxPolicy {
  return {
    personalGithubToken: false,
    personalVault: false,
    secretNames: isFork ? [] : [...config.environmentConfig.verifySecretNames],
    runsCode: !isFork,
  };
}

const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether a Verify computer may make the repository's shared snapshot again. Every later cloud
 * computer of the account starts from that disk, so it is only ever taken from a clean checkout of
 * the default branch on a computer that never checked out a pull request.
 */
export function verifyMayRefreshSnapshot(
  policy: VerifySnapshotRefreshPolicy,
  at: VerifySnapshotPiggyback,
  { commitDrift, lastRefreshAt, now }: { commitDrift: number; lastRefreshAt: number | null; now: number },
): VerifyDecision {
  if (at.untrustedCodeSeen) return no("This computer has checked out a pull request.");
  if (!at.defaultBranch || at.branch !== at.defaultBranch || !at.clean) return no("The checkout is not a clean default branch.");
  if (policy === "manual") return no("The snapshot is refreshed by hand.");
  if (!at.lockfileChanged && at.commitsBehind < commitDrift) return no("The snapshot is recent enough.");
  if (policy === "weekly" && lastRefreshAt !== null && now - lastRefreshAt < WEEK_MS) return no("The snapshot was refreshed this week.");
  return { run: true };
}

/* ---- 3-way visual proof routing ---- */

const TEST_OR_META_FILE_RE = /\.(?:test|spec|stories|story|d)\.[a-z0-9]+$|\.(?:md|txt|sql|lock|ya?ml|toml|ini|env|gitignore|dockerignore)$/i;
const NON_UI_DIR_RE = /(?:^|\/)(?:__tests__|fixtures?|mocks?|migrations?)\//i;
const AUX_NON_UI_DIR_RE = /(?:^|\/)(?:tests?|scripts?|docs?)\//i;
const APP_ROUTE_DIR_RE = /(?:^|\/)(?:app|pages|routes|views|components)\//i;
const WEB_UI_EXT_RE = /\.(?:tsx|jsx|css|scss|sass|less|styl|html?|vue|svelte|astro|mdx|svg|dart|erb|ejs|hbs|handlebars|mustache|pug|jade|njk|twig|php|razor|cshtml|vbhtml|liquid|jinja|jinja2|j2|tmpl|gohtml|heex|leex|eex|haml|slim|ftl|vm)$/i;
const WEB_UI_DIR_RE = /(?:^|\/)(?:renderer|frontend|client|web|components|views|screens|pages|layouts|styles|ui|public|assets)\//i;
const WEB_UI_SCRIPT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const IOS_UI_EXT_RE = /\.(?:swift|storyboard|xib)$/i;
const IOS_UI_DIR_RE = /(?:^|\/)(?:ios|apple)\//i;
const IOS_DIR_UI_EXT_RE = /\.(?:swift|storyboard|xib|m|mm|h|metal)$/i;
const IOS_SIMULATOR_CMD_RE = /\b(?:xcodebuild|simctl|daex\s+apple|ade\s+apple|expo\s+run:ios|react-native\s+run-ios|flutter\s+run)\b/i;

/** Whether a portless `bootRecipe.start` command explicitly targets an iOS Simulator app (not a web/Node server missing a detected port). */
export function verifyIsIosSimulatorStartCommand(command: string | null | undefined): boolean {
  return Boolean(command && IOS_SIMULATOR_CMD_RE.test(command));
}

/** Whether any changed path looks like an iOS / Apple UI change. */
export function verifyHasIosUiChanges(paths: readonly string[]): boolean {
  return paths.some((raw) => {
    const file = raw.replace(/\\/g, "/").trim();
    if (!file || TEST_OR_META_FILE_RE.test(file) || NON_UI_DIR_RE.test(file) || /Tests?\//.test(file) || /Tests?\.swift$/.test(file)) return false;
    if (IOS_UI_EXT_RE.test(file)) return true;
    return IOS_UI_DIR_RE.test(file) && (IOS_DIR_UI_EXT_RE.test(file) || /\.xcassets\//i.test(file));
  });
}

/** Whether any changed path affects a visible web, desktop, or mobile UI surface. */
export function verifyHasUiChanges(paths: readonly string[]): boolean {
  if (verifyHasIosUiChanges(paths)) return true;
  return paths.some((raw) => {
    const file = raw.replace(/\\/g, "/").trim();
    if (!file || TEST_OR_META_FILE_RE.test(file) || NON_UI_DIR_RE.test(file)) return false;
    if (WEB_UI_EXT_RE.test(file)) {
      // Allow real pages/templates under docs/ or scripts/ routes (e.g. apps/web/app/docs/page.tsx),
      // while still excluding standalone test helper files under tests/ outside app/pages routes.
      if (/(?:^|\/)tests?\//i.test(file) && !APP_ROUTE_DIR_RE.test(file)) return false;
      return true;
    }
    if (WEB_UI_DIR_RE.test(file) && WEB_UI_SCRIPT_RE.test(file)) {
      if (AUX_NON_UI_DIR_RE.test(file) && !APP_ROUTE_DIR_RE.test(file)) return false;
      return true;
    }
    return false;
  });
}

/** Whether this repository's settings may start the app server or simulator during a review. */
export function verifyConfigMayBootApp(config: Pick<VerifyRepoConfig, "proofMode" | "environmentConfig">): boolean {
  if (config.proofMode === "code_only") return false;
  const recipe = config.environmentConfig.bootRecipe;
  const hasStart = Boolean(recipe?.start && (recipe.port || verifyIsIosSimulatorStartCommand(recipe.start)));
  if (!hasStart) return false;
  return config.proofMode === "always" || config.environmentConfig.mode === "code_and_ui";
}

/**
 * Whether reviews for this repository may contend over shared host ports (booted web app or Docker
 * Compose services started by `bootRecipe.install`), so Verify must serialize runs rather than
 * starting two at once.
 */
export function verifyConfigUsesSharedPorts(
  config: Pick<VerifyRepoConfig, "proofMode" | "environmentConfig">,
  hasComposeFile = false,
): boolean {
  if (verifyConfigMayBootApp(config)) return true;
  if (config.environmentConfig.mode === "code_and_ui") return true;
  const recipe = config.environmentConfig.bootRecipe;
  const commands = [...(recipe?.install ?? []), recipe?.start ?? "", ...(recipe?.smoke ?? [])];
  if (commands.some((command) => /\bdocker\b/i.test(command))) return true;
  return hasComposeFile;
}

export type VerifyVisualProofSurface = "browser" | "ios_simulator";

export type VerifyVisualProofPlan = {
  /** Whether the engine should boot the project's app server. */
  bootApp: boolean;
  /** Whether Scientist and the engine should capture and attach live screenshot/video proof. */
  captureVisualProof: boolean;
  /** Effective proof mode applied to this run. */
  effectiveMode: VerifyProofMode;
  /** Preferred visual capture surface, or null when visual proof is inactive. */
  surface: VerifyVisualProofSurface | null;
  /** True when visual proof is active (the machine and model may run a little longer). */
  runsLonger: boolean;
  /** Short human-readable explanation of why this mode was chosen. */
  reason: string;
};

/**
 * Decides whether a review boots the app and captures live screenshot/video proof.
 *
 * - `code_only`: never boots the app or captures visual proof (fastest).
 * - `always`: always boots the configured app and captures live visual proof when a surface exists
 *   (runs a little longer).
 * - `auto`: boots the app and lets the model decide when visual proof adds real evidence for
 *   UI/web/iOS changes, while skipping app boot on pure backend diffs.
 */
export function verifyVisualProofPlan(
  config: Pick<VerifyRepoConfig, "proofMode" | "environmentConfig">,
  options: {
    runsCode: boolean;
    changedPaths: readonly string[];
    platform?: string;
    hasPriorScripted?: boolean;
  },
): VerifyVisualProofPlan {
  if (!options.runsCode) {
    return {
      bootApp: false,
      captureVisualProof: false,
      effectiveMode: "code_only",
      surface: null,
      runsLonger: false,
      reason: "Fork pull request: code is only read, not run.",
    };
  }
  const mode = config.proofMode ?? "auto";
  if (mode === "code_only") {
    return {
      bootApp: false,
      captureVisualProof: false,
      effectiveMode: "code_only",
      surface: null,
      runsLonger: false,
      reason: "Visual proof mode is set to code_only.",
    };
  }
  const recipe = config.environmentConfig.bootRecipe;
  const hasWebApp = Boolean(recipe?.start && recipe?.port);
  const hasSimulatorBoot = Boolean(recipe?.start && !recipe?.port && verifyIsIosSimulatorStartCommand(recipe.start));
  const envAllowsApp = config.environmentConfig.mode === "code_and_ui";
  const isMac = (options.platform ?? "linux") === "darwin";
  const iosUi = isMac && verifyHasIosUiChanges(options.changedPaths);
  const webUi = options.changedPaths.some((file) => !verifyHasIosUiChanges([file]) && verifyHasUiChanges([file]));

  if (mode === "always") {
    if (iosUi && hasSimulatorBoot) {
      return {
        bootApp: true,
        captureVisualProof: true,
        effectiveMode: "always",
        surface: "ios_simulator",
        runsLonger: true,
        reason: "Always visual proof mode: booting Verify-owned iOS Simulator for live proof (runs a little longer).",
      };
    }
    if (hasWebApp) {
      return {
        bootApp: true,
        captureVisualProof: true,
        effectiveMode: "always",
        surface: "browser",
        runsLonger: true,
        reason: "Always visual proof mode: booting app for live screenshot/video proof (runs a little longer).",
      };
    }
    if (isMac && hasSimulatorBoot) {
      return {
        bootApp: true,
        captureVisualProof: true,
        effectiveMode: "always",
        surface: "ios_simulator",
        runsLonger: true,
        reason: "Always visual proof mode: booting Verify-owned iOS Simulator for live proof (runs a little longer).",
      };
    }
    return {
      bootApp: false,
      captureVisualProof: false,
      effectiveMode: "always",
      surface: null,
      runsLonger: false,
      reason: "No runnable web app or Verify-owned macOS iOS Simulator environment is configured for visual proof.",
    };
  }

  // `auto`: boot the app when UI/web/mobile files changed (or when prior scripted findings need rechecking).
  if (envAllowsApp && hasWebApp && webUi) {
    return {
      bootApp: true,
      captureVisualProof: true,
      effectiveMode: "auto",
      surface: "browser",
      runsLonger: true,
      reason: "Auto proof mode: UI changes detected; booting app for visual proof if needed (runs a little longer).",
    };
  }
  // When an explicit iOS simulator recipe is configured (Swift, React Native, Expo, or Flutter) and
  // `proofMode` is `auto`, boot the simulator for any UI change (Swift, TSX/JSX, Dart, etc.).
  // Note: settings saves portless simulator recipes with `environmentConfig.mode: "code_only"`, so
  // explicit `hasSimulatorBoot` does not require `envAllowsApp`.
  if (isMac && hasSimulatorBoot && (iosUi || webUi)) {
    return {
      bootApp: true,
      captureVisualProof: true,
      effectiveMode: "auto",
      surface: "ios_simulator",
      runsLonger: true,
      reason: "Auto proof mode: mobile UI changes detected with configured simulator environment (runs a little longer).",
    };
  }
  if (envAllowsApp && hasWebApp && options.hasPriorScripted) {
    return {
      bootApp: true,
      captureVisualProof: false,
      effectiveMode: "auto",
      surface: null,
      runsLonger: true,
      reason: "Auto proof mode: booting app to recheck earlier findings.",
    };
  }
  if (isMac && hasSimulatorBoot && options.hasPriorScripted) {
    return {
      bootApp: true,
      captureVisualProof: false,
      effectiveMode: "auto",
      surface: null,
      runsLonger: true,
      reason: "Auto proof mode: booting Verify-owned iOS Simulator to recheck earlier findings.",
    };
  }
  return {
    bootApp: false,
    captureVisualProof: false,
    effectiveMode: "auto",
    surface: null,
    runsLonger: false,
    reason: envAllowsApp && hasWebApp
      ? "Auto proof mode: no UI, web, or mobile files changed; skipping app boot."
      : "Auto proof mode: code-only environment configured.",
  };
}
