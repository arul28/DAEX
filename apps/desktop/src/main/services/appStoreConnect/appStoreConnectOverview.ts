import fs from "node:fs";
import type { AppStoreConnectTeamCredential, AppStoreConnectVaultCredential } from "../../../shared/appStoreConnect";
import {
  parseAscActivityLines,
  parseAscAppStatus,
  parseAscAppsList,
  parseAscBuildIcon,
  type AppStoreConnectActivityEntry,
  type AppStoreConnectAppStatus,
  type AppStoreConnectAppsResult,
} from "../../../shared/appStoreConnectOverview";
import type { AscReadResult } from "./ascProcess";

/**
 * The App Store Connect home's reads (Settings › Integrations › App Store
 * Connect, the web client and the phone): the team's apps, one app's state,
 * and what `daex asc` shipped on this computer. Reads only: asc runs with
 * `ASC_READ_ONLY=1` (`runAscReadJson`).
 *
 * Each answer is kept for two minutes per team and app, so opening the page
 * again is instant, and at most three asc reads run at once however many app
 * cards ask. A failed read is not kept: the next look asks Apple again.
 */

const TTL_MS = 2 * 60_000;
/** "Refresh" asks Apple again, but never for an answer younger than this (one person, many clicks or clients). */
const FRESH_FLOOR_MS = 15_000;
const MAX_READS = 3;

type Warn = (event: string, data?: Record<string, unknown>) => void;

export type AppStoreConnectOverviewDeps = {
  /** The connected team to read for: `teamId`, else the default. Throws a refusal the page shows as it is. */
  team: (teamId: string | null) => AppStoreConnectTeamCredential;
  readJson: (credential: AppStoreConnectVaultCredential, args: readonly string[]) => Promise<AscReadResult>;
  /** The refusal to throw for a failed Apple read. */
  fail: (message: string) => Error;
  /** The file `daex asc` appends shipped work to on this computer; null when there is none. */
  activityFile?: () => string | null;
  now: () => Date;
  warn: Warn;
};

/** A file's text, or "" when it does not exist; any other failure is thrown. */
async function readIfPresent(file: string): Promise<string> {
  try {
    return await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "";
    throw error;
  }
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function createAppStoreConnectOverview(deps: AppStoreConnectOverviewDeps) {
  const appsCache = new Map<string, { at: number; value: Promise<AppStoreConnectAppsResult> }>();
  const statusCache = new Map<string, { at: number; value: Promise<AppStoreConnectAppStatus> }>();

  // A freed slot passes straight to the next waiter, so a new caller can
  // never slip in between and make a fourth concurrent read.
  let reads = 0;
  const waiting: Array<() => void> = [];
  const withReadSlot = async <T,>(run: () => Promise<T>): Promise<T> => {
    if (reads >= MAX_READS) await new Promise<void>((resolve) => waiting.push(resolve));
    else reads += 1;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else reads -= 1;
    }
  };

  const cached = <T,>(cache: Map<string, { at: number; value: Promise<T> }>, key: string, fresh: boolean, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    const at = deps.now().getTime();
    if (hit && at - hit.at < (fresh ? FRESH_FLOOR_MS : TTL_MS)) return hit.value;
    const value = load();
    cache.set(key, { at, value });
    value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key); });
    return value;
  };

  const read = async (team: AppStoreConnectTeamCredential, args: readonly string[]): Promise<string> => {
    const result = await withReadSlot(() => deps.readJson(team, args));
    if (!result.ok) throw deps.fail(result.failure.message);
    return result.stdout;
  };
  /** asc's JSON, parsed; output it cannot read is a plain refusal, never a raw SyntaxError. */
  const parsed = <T,>(parse: () => T): T => {
    try {
      return parse();
    } catch (error) {
      deps.warn("app_store_connect.read_unparseable", { message: error instanceof Error ? error.message : String(error) });
      throw deps.fail("Apple's answer couldn't be read. Try again in a moment.");
    }
  };

  const teamFor = (args: Record<string, unknown>) =>
    deps.team(typeof args.teamId === "string" && args.teamId.trim() ? args.teamId : null);
  // A new key for the same team is a new cache entry.
  const keyOf = (team: AppStoreConnectTeamCredential, ...parts: string[]) => [team.id, team.keyId, ...parts].join(":");

  return {
    async listApps(rawArgs?: unknown): Promise<AppStoreConnectAppsResult> {
      const args = asRecord(rawArgs);
      const team = teamFor(args);
      return await cached(appsCache, keyOf(team), args.fresh === true, async () => {
        const stdout = await read(team, ["apps", "list", "--limit", "50", "--sort", "name"]);
        const { apps, total } = parsed(() => parseAscAppsList(stdout));
        return {
          teamId: team.id,
          teamName: team.teamName ?? null,
          apps,
          truncated: total != null && total > apps.length,
          fetchedAt: deps.now().toISOString(),
        };
      });
    },

    async appStatus(rawArgs?: unknown): Promise<AppStoreConnectAppStatus> {
      const args = asRecord(rawArgs);
      const appId = typeof args.appId === "string" ? args.appId.trim() : "";
      // Apple's app IDs are numbers; anything else never reaches asc's argv.
      if (!/^\d{1,20}$/.test(appId)) throw deps.fail("Pick one of the listed apps.");
      const team = teamFor(args);
      return await cached(statusCache, keyOf(team, appId), args.fresh === true, async () => {
        const [status, builds] = await Promise.all([
          read(team, ["status", "--app", appId]),
          // The icon is a nicety: a failed read leaves the card's monogram.
          read(team, ["builds", "list", "--app", appId, "--limit", "1", "--sort", "-uploadedDate", "--fields", "iconAssetToken"]).catch((error: unknown) => {
            deps.warn("app_store_connect.icon_read_failed", { message: error instanceof Error ? error.message : String(error) });
            return "";
          }),
        ]);
        return parsed(() => parseAscAppStatus(appId, status, builds ? parseAscBuildIcon(builds) : null, deps.now().toISOString()));
      });
    },

    /** What `daex asc` shipped on this computer for the team (`teamId`, else the default). */
    async activity(rawArgs?: unknown): Promise<{ entries: AppStoreConnectActivityEntry[] }> {
      const file = deps.activityFile?.() ?? null;
      if (!file) return { entries: [] };
      let issuer: string | null = null;
      try {
        issuer = teamFor(asRecord(rawArgs)).issuerId.toLowerCase();
      } catch {
        // Not connected here: nothing to show.
        return { entries: [] };
      }
      try {
        // The rotated file first, so the newest lines come last. Either may be
        // missing: just after a rotation there is no live file yet.
        const older = await readIfPresent(`${file}.1`);
        const current = await readIfPresent(file);
        // Only this team's work (another DAEX account on this computer, or
        // another team, never sees it), and the newest of those.
        return { entries: parseAscActivityLines(older + current, 30, (entry) => entry.team === issuer) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          deps.warn("app_store_connect.activity_read_failed", { message: error instanceof Error ? error.message : String(error) });
        }
        return { entries: [] };
      }
    },
  };
}
