import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type BrowserHistoryEntry = {
  browser: "Safari" | "Chrome" | "Brave" | "Arc" | "Edge";
  url: string;
  title: string;
  visitedAt: string;
};

export type BrowserHistoryResult = {
  ok: boolean;
  entries: BrowserHistoryEntry[];
  sources: string[];
  reason?: string;
};

function sanitizeTerms(raw: string | undefined): string[] {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .trim()
    .toLowerCase()
    .split(/[\s,|]+/)
    .map((t) => t.replace(/[^a-z0-9._:/@-]/g, ""))
    .filter((t) => t.length >= 2)
    .slice(0, 6);
}

function sqlLikeEscape(term: string): string {
  return term.replace(/'/g, "''").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function resolveScratchTmpDir(): string {
  const devDir = "/Volumes/Dev/scratch/daex-cua-history";
  try {
    if (fs.existsSync("/Volumes/Dev")) {
      fs.mkdirSync(devDir, { recursive: true });
      return devDir;
    }
  } catch {
    // fallback to tmpdir
  }
  const fallback = path.join(os.tmpdir(), "daex-cua-history");
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

async function querySqliteReadOnly(dbPath: string, sql: string): Promise<string | null> {
  if (!fs.existsSync(dbPath)) return null;
  // Copy locked WAL databases (Chrome) or open read-only directly (Safari).
  const tryDirect = async () => {
    const { stdout } = await execFileAsync(
      "/usr/bin/sqlite3",
      ["-readonly", "-json", dbPath, sql],
      { timeout: 2_500, maxBuffer: 512 * 1024 },
    );
    return stdout;
  };
  try {
    return await tryDirect();
  } catch {
    // Fallback: snapshot db (and wal if present) to scratch dir so locked browsers never block!
    const tmpDir = resolveScratchTmpDir();
    const copyPath = path.join(tmpDir, `hist-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`);
    try {
      fs.copyFileSync(dbPath, copyPath);
      const wal = `${dbPath}-wal`;
      if (fs.existsSync(wal)) {
        try {
          fs.copyFileSync(wal, `${copyPath}-wal`);
        } catch {
          // ignore
        }
      }
      const { stdout } = await execFileAsync(
        "/usr/bin/sqlite3",
        ["-readonly", "-json", copyPath, sql],
        { timeout: 2_500, maxBuffer: 512 * 1024 },
      );
      return stdout;
    } catch {
      return null;
    } finally {
      fs.rmSync(copyPath, { force: true });
      fs.rmSync(`${copyPath}-wal`, { force: true });
      fs.rmSync(`${copyPath}-shm`, { force: true });
    }
  }
}

/**
 * Read-only macOS Safari + Chrome History lookup (~15–35ms).
 * Never mutates any browser DB; gracefully falls back when Full Disk Access is unavailable.
 */
export async function searchBrowserHistory(opts?: {
  query?: string;
  limit?: number;
  browser?: "Safari" | "Chrome" | "Brave" | "Arc" | "Edge" | "all";
}): Promise<BrowserHistoryResult> {
  const limit = Math.max(1, Math.min(35, Math.round(opts?.limit ?? 18)));
  const terms = sanitizeTerms(opts?.query);
  const browserFilter = opts?.browser ?? "all";
  const entries: BrowserHistoryEntry[] = [];
  const sources: string[] = [];

  if (process.platform !== "darwin") {
    return { ok: false, entries: [], sources: [], reason: "macos_only" };
  }

  const home = os.homedir();
  const safariDb = path.join(home, "Library", "Safari", "History.db");
  const chromiumRoots: ReadonlyArray<{ browser: "Chrome" | "Brave" | "Arc" | "Edge"; userDataDir: string }> = [
    { browser: "Chrome", userDataDir: path.join(home, "Library", "Application Support", "Google", "Chrome") },
    { browser: "Brave", userDataDir: path.join(home, "Library", "Application Support", "BraveSoftware", "Brave-Browser") },
    { browser: "Arc", userDataDir: path.join(home, "Library", "Application Support", "Arc", "User Data") },
    { browser: "Edge", userDataDir: path.join(home, "Library", "Application Support", "Microsoft Edge") },
  ];

  if ((browserFilter === "all" || browserFilter === "Safari") && fs.existsSync(safariDb)) {
    const whereClause = terms.length
      ? `WHERE ${terms
          .map((t) => {
            const esc = sqlLikeEscape(t);
            return `(LOWER(hi.url) LIKE '%${esc}%' ESCAPE '\\' OR LOWER(COALESCE(hv.title, '')) LIKE '%${esc}%' ESCAPE '\\')`;
          })
          .join(" OR ")}`
      : "";
    const sql = `
      SELECT hi.url AS url,
             COALESCE(hv.title, '') AS title,
             datetime(hv.visit_time + 978307200, 'unixepoch', 'localtime') AS visitedAt
      FROM history_visits hv
      JOIN history_items hi ON hi.id = hv.history_item
      ${whereClause}
      ORDER BY hv.visit_time DESC
      LIMIT ${limit};
    `;
    const raw = await querySqliteReadOnly(safariDb, sql);
    if (raw != null) {
      sources.push("Safari");
      try {
        const rows = JSON.parse(raw || "[]") as Array<{ url?: string; title?: string; visitedAt?: string }>;
        for (const r of rows) {
          if (typeof r.url === "string" && r.url) {
            entries.push({
              browser: "Safari",
              url: r.url.slice(0, 260),
              title: String(r.title || "").slice(0, 100),
              visitedAt: String(r.visitedAt || ""),
            });
          }
        }
      } catch {
        // ignore parse failure
      }
    }
  }

  for (const root of chromiumRoots) {
    if (browserFilter !== "all" && browserFilter !== root.browser) continue;
    if (!fs.existsSync(root.userDataDir)) continue;
    let profileDirs: string[] = [];
    try {
      profileDirs = fs
        .readdirSync(root.userDataDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && (d.name === "Default" || /^Profile \d+$/i.test(d.name)))
        .map((d) => path.join(root.userDataDir, d.name, "History"))
        .filter((p) => fs.existsSync(p))
        .slice(0, 4);
    } catch {
      profileDirs = [];
    }
    const whereClause = terms.length
      ? `WHERE ${terms
          .map((t) => {
            const esc = sqlLikeEscape(t);
            return `(LOWER(url) LIKE '%${esc}%' ESCAPE '\\' OR LOWER(COALESCE(title, '')) LIKE '%${esc}%' ESCAPE '\\')`;
          })
          .join(" OR ")}`
      : "";
    const sql = `
      SELECT url,
             COALESCE(title, '') AS title,
             datetime((last_visit_time / 1000000) - 11644473600, 'unixepoch', 'localtime') AS visitedAt
      FROM urls
      ${whereClause}
      ORDER BY last_visit_time DESC
      LIMIT ${limit};
    `;
    let addedSource = false;
    for (const dbPath of profileDirs) {
      const raw = await querySqliteReadOnly(dbPath, sql);
      if (raw == null) continue;
      if (!addedSource) {
        sources.push(root.browser);
        addedSource = true;
      }
      try {
        const rows = JSON.parse(raw || "[]") as Array<{ url?: string; title?: string; visitedAt?: string }>;
        for (const r of rows) {
          if (typeof r.url === "string" && r.url) {
            entries.push({
              browser: root.browser,
              url: r.url.slice(0, 260),
              title: String(r.title || "").slice(0, 100),
              visitedAt: String(r.visitedAt || ""),
            });
          }
        }
      } catch {
        // ignore
      }
    }
  }

  entries.sort((a, b) => (b.visitedAt || "").localeCompare(a.visitedAt || ""));
  const trimmed = entries.slice(0, limit);
  if (sources.length === 0) {
    return {
      ok: false,
      entries: [],
      sources: [],
      reason: "Browser history DB unavailable or lacks Full Disk Access — open History visually with Cmd+Y instead.",
    };
  }
  return { ok: true, entries: trimmed, sources };
}
