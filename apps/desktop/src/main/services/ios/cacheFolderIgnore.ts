import fs from "node:fs";
import path from "node:path";

const marked = new Set<string>();

/**
 * Keeps DAEX's build and screenshot caches (`<folder>/.daex/cache`) out of
 * git: a `.gitignore` of `*` inside the cache folder itself, so a person's
 * own app folder (no ignore file of its own, maybe no git yet) never commits
 * them, and nothing of theirs is edited. Best effort and once per folder.
 */
export function ignoreCacheFolder(adeDir: string): void {
  const cacheDir = path.join(adeDir, "cache");
  if (marked.has(cacheDir)) return;
  marked.add(cacheDir);
  try {
    // A linked .daex or cache folder may point outside the person's folder: never write through it.
    for (const dir of [adeDir, cacheDir]) {
      if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) return;
    }
    const marker = path.join(cacheDir, ".gitignore");
    if (fs.existsSync(marker)) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(marker, "# DAEX caches: never committed.\n*\n", { flag: "wx" });
  } catch {
    // A folder that can't be written is reported by the build that needs it.
  }
}
