/**
 * The App Store Connect home in Settings: the team's apps, where each one
 * stands (latest build, TestFlight, App Review) and what DAEX agents did
 * through the connection. Read from Apple with DAEX's pinned `asc` in the
 * brain; the renderer only ever sees these shapes, never a key.
 */

export type AppStoreConnectApp = {
  id: string;
  name: string;
  bundleId: string | null;
  sku: string | null;
};

export type AppStoreConnectAppsResult = {
  teamId: string | null;
  teamName: string | null;
  apps: AppStoreConnectApp[];
  /** More apps exist than were read (the list stops at 50). */
  truncated: boolean;
  fetchedAt: string;
};

export type AppStoreConnectHealth = "green" | "yellow" | "red" | "unknown";

export type AppStoreConnectAppStatus = {
  appId: string;
  health: AppStoreConnectHealth;
  /** Apple's next step for this app, in plain words ("No action needed."). */
  nextAction: string | null;
  blockers: string[];
  latestBuild: {
    version: string | null;
    buildNumber: string | null;
    processingState: string | null;
    expired: boolean;
    uploadedAt: string | null;
  } | null;
  testflight: {
    /** External testing state when there is one, else internal. */
    state: string | null;
    betaReviewState: string | null;
    submittedAt: string | null;
  } | null;
  appStore: {
    version: string | null;
    state: string | null;
    createdAt: string | null;
  } | null;
  review: {
    state: string | null;
    submittedAt: string | null;
  } | null;
  /** The app icon from the latest build, a `https://*.mzstatic.com` URL. */
  iconUrl: string | null;
  links: {
    appStoreConnect: string | null;
    testFlight: string | null;
  };
  fetchedAt: string;
};

export type AppStoreConnectActivityKind = "upload" | "testflight" | "review" | "release" | "listing";

/** One thing a DAEX agent did through the connection, recorded by `daex asc`. */
export type AppStoreConnectActivityEntry = {
  at: string;
  kind: AppStoreConnectActivityKind;
  title: string;
  /** What the agent passed as `--app` (an ID, bundle ID or name), when it did. */
  app: string | null;
  /** The team's issuer ID (lowercase; not a secret), so each team's page shows its own work. */
  team?: string | null;
};

export const APP_STORE_CONNECT_ACTIVITY_FILE = "app-store-connect-activity.jsonl";
export const APP_STORE_CONNECT_ACTIVITY_KEEP = 200;

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** `asc apps list --output json` → apps. Throws on output that is not asc's JSON. */
export function parseAscAppsList(stdout: string): { apps: AppStoreConnectApp[]; total: number | null } {
  const parsed = rec(JSON.parse(stdout));
  const data = Array.isArray(parsed.data) ? parsed.data : null;
  if (!data) throw new Error("asc returned an unexpected app list.");
  const apps: AppStoreConnectApp[] = [];
  for (const row of data) {
    const item = rec(row);
    const attributes = rec(item.attributes);
    const id = str(item.id);
    if (!id) continue;
    apps.push({
      id,
      name: str(attributes.name) ?? id,
      bundleId: str(attributes.bundleId),
      sku: str(attributes.sku),
    });
  }
  const total = rec(rec(parsed.meta).paging).total;
  return { apps, total: typeof total === "number" && Number.isFinite(total) ? total : null };
}

const HTTPS_MZSTATIC = /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.mzstatic\.com\//i;

/** The icon of an `asc builds list --output json` answer's first build, sized for a card. */
export function parseAscBuildIcon(stdout: string, size = 120): string | null {
  try {
    const parsed = rec(JSON.parse(stdout));
    const first = Array.isArray(parsed.data) ? rec(parsed.data[0]) : {};
    const template = str(rec(rec(first.attributes).iconAssetToken).templateUrl);
    if (!template || !HTTPS_MZSTATIC.test(template)) return null;
    return template.replace("{w}", String(size)).replace("{h}", String(size)).replace("{f}", "png");
  } catch {
    return null;
  }
}

function httpsAppleLink(value: unknown): string | null {
  const link = str(value);
  return link && /^https:\/\/appstoreconnect\.apple\.com\//.test(link) ? link : null;
}

/** `asc status --app <id> --output json` → one app's state. Throws on output that is not asc's JSON. */
export function parseAscAppStatus(appId: string, stdout: string, iconUrl: string | null, fetchedAt: string): AppStoreConnectAppStatus {
  const parsed = rec(JSON.parse(stdout));
  if (!parsed.app && !parsed.summary) throw new Error("asc returned an unexpected status.");
  const summary = rec(parsed.summary);
  const health = summary.health === "green" || summary.health === "yellow" || summary.health === "red" ? summary.health : "unknown";
  const blockers = Array.isArray(summary.blockers)
    ? summary.blockers.map((b) => (typeof b === "string" ? b : str(rec(b).message) ?? str(rec(b).reason))).filter((b): b is string => Boolean(b))
    : [];
  const latest = rec(rec(parsed.builds).latest);
  const testflight = rec(parsed.testflight);
  const appstore = rec(parsed.appstore);
  const review = rec(parsed.review);
  const links = rec(parsed.links);
  const hasLatest = Object.keys(latest).length > 0;
  const tfState = str(testflight.externalBuildState) ?? str(testflight.internalBuildState);
  return {
    appId,
    health,
    nextAction: str(summary.nextAction),
    blockers,
    latestBuild: hasLatest
      ? {
          version: str(latest.version),
          buildNumber: str(latest.buildNumber),
          processingState: str(latest.processingState),
          expired: latest.expired === true,
          uploadedAt: str(latest.uploadedDate),
        }
      : null,
    testflight: tfState || str(testflight.betaReviewState)
      ? { state: tfState, betaReviewState: str(testflight.betaReviewState), submittedAt: str(testflight.submittedDate) }
      : null,
    appStore: str(appstore.state)
      ? { version: str(appstore.version), state: str(appstore.state), createdAt: str(appstore.createdDate) }
      : null,
    review: str(review.state) ? { state: str(review.state), submittedAt: str(review.submittedDate) } : null,
    iconUrl,
    links: {
      appStoreConnect: httpsAppleLink(links.appStoreConnect),
      testFlight: httpsAppleLink(links.testFlight),
    },
    fetchedAt,
  };
}

/** asc's root flags that take a separate value (`asc --help`: `--profile`, `--report`, …). */
const ASC_ROOT_VALUE_FLAGS = new Set(["--profile", "--report", "--report-file", "--error-format", "--output"]);

/** The value after `--app` / `--app=` in an asc command line. */
function appFlag(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--app" && i + 1 < args.length) return str(args[i + 1]);
    if (arg.startsWith("--app=")) return str(arg.slice("--app=".length));
  }
  return null;
}

/**
 * Whether a finished `asc` command shipped something worth showing on the
 * App Store Connect home, and in what words. Reads, dry runs and plans are
 * never activity.
 */
export function classifyAscActivity(args: readonly string[]): Omit<AppStoreConnectActivityEntry, "at" | "team"> | null {
  const isOn = (arg: string, flag: string) => arg === flag || (arg.startsWith(`${flag}=`) && !/=(false|0)$/i.test(arg));
  if (args.some((arg) => isOn(arg, "--dry-run") || isOn(arg, "--read-only") || arg === "--help" || arg === "-h")) return null;
  // The command is its leading words: skip asc's root flags that take a value
  // (`--profile x`), then stop at the first flag, so a flag's value
  // (`--name submit`) is never read as a command word.
  const words: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (ASC_ROOT_VALUE_FLAGS.has(arg) && words.length === 0) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      if (words.length === 0) continue;
      break;
    }
    words.push(arg.toLowerCase());
  }
  const [group, sub, third] = words;
  const app = appFlag(args);
  if (group === "publish" && sub === "testflight") return { kind: "upload", title: "Uploaded a build and sent it to TestFlight", app };
  if (group === "publish" && sub === "appstore") return { kind: "review", title: "Uploaded a build for the App Store", app };
  if (group === "builds" && sub === "upload") return { kind: "upload", title: "Uploaded a build", app };
  if (group === "xcode" && sub === "upload") return { kind: "upload", title: "Uploaded a build", app };
  if (group === "distribute" && (sub === "execute" || sub === "publish" || sub === "run")) return { kind: "upload", title: "Distributed a build", app };
  if (group === "testflight" && words.some((w) => /^(distribute|add-groups|add-testers|add|submit|invite)$/.test(w))) {
    return { kind: "testflight", title: "Sent a build to TestFlight testers", app };
  }
  if ((group === "review" && (sub === "submit" || sub === "submissions-submit")) || (group === "submit" && (sub === "create" || sub === "submit"))) {
    return { kind: "review", title: "Submitted for App Review", app };
  }
  if (group === "release" && sub && sub !== "status" && sub !== "plan") return { kind: "release", title: "Ran an App Store release", app };
  if (group === "versions" && sub === "release") return { kind: "release", title: "Released a version to the App Store", app };
  if ((group === "metadata" && (sub === "push" || sub === "apply")) || (group === "localizations" && sub === "update")) {
    return { kind: "listing", title: "Updated the App Store listing", app };
  }
  if (group === "screenshots" && (sub === "upload" || third === "upload")) return { kind: "listing", title: "Uploaded App Store screenshots", app };
  return null;
}

/** Reads the activity file's lines, newest first, skipping anything malformed; `keep` picks which count toward `limit`. */
export function parseAscActivityLines(
  text: string,
  limit = 30,
  keep: (entry: AppStoreConnectActivityEntry) => boolean = () => true,
): AppStoreConnectActivityEntry[] {
  const out: AppStoreConnectActivityEntry[] = [];
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      const row = rec(JSON.parse(line));
      const at = str(row.at);
      const title = str(row.title);
      const kind = row.kind;
      if (!at || !title || Number.isNaN(Date.parse(at))) continue;
      if (kind !== "upload" && kind !== "testflight" && kind !== "review" && kind !== "release" && kind !== "listing") continue;
      const entry: AppStoreConnectActivityEntry = {
        at,
        kind,
        title: title.slice(0, 120),
        app: str(row.app)?.slice(0, 120) ?? null,
        team: str(row.team)?.toLowerCase() ?? null,
      };
      if (keep(entry)) out.push(entry);
    } catch {
      // A torn last line from a crash is skipped, never fatal.
    }
  }
  return out;
}
