import fs from "node:fs";
import path from "node:path";

const marked = new Set<string>();

/**
 * Keeps DAEX's build and screenshot caches (`<folder>/.daex/cache`), or another
 * folder it makes there for itself, out of git: a `.gitignore` of `*` inside
 * that folder, so a person's own app folder (no ignore file of its own, maybe
 * no git yet) or a lane never commits them, and nothing of theirs is edited.
 * Best effort and once per folder.
 */
export function ignoreCacheFolder(adeDir: string, name = "cache"): void {
  const cacheDir = path.join(adeDir, name);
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
    fs.writeFileSync(marker, `# DAEX ${name === "cache" ? "caches" : "files"}: never committed.\n*\n`, { flag: "wx" });
  } catch {
    // A folder that can't be written is reported by the build that needs it.
  }
}
