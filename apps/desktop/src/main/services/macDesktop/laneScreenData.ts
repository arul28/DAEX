/**
 * What a screen driver keeps on disk for one lane or scout: its private browser
 * profiles (cookies, sign-ins) and its logs. The drivers name the folders
 * (`lane/mod.rs`, `launch.rs`, `host.cpp`); a Mac keeps none.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Ids the drivers use as a folder name unchanged: a lane's UUID or a scout's `bot_…`. */
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** `lane_folder_key` in `launch.rs`: the profiles of a snap browser are outside the DAEX home. */
function snapFolderKey(laneDir: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(laneDir)) hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return `${path.basename(laneDir)}-${(hash & 0xffffffffffn).toString(16).padStart(10, "0")}`;
}

export function laneScreenDataFolders(laneId: string, adeHome: string): string[] {
  if (!PLAIN_ID.test(laneId)) return [];
  if (process.platform === "win32") return [path.join(adeHome, "windows-desktop", "lanes", laneId)];
  if (process.platform !== "linux") return [];
  const laneDir = path.join(adeHome, "linux-desktop", "lanes", laneId);
  const snaps = path.join(os.homedir(), "snap");
  let names: string[] = [];
  try {
    names = fs.readdirSync(snaps);
  } catch {
    // No snap apps here.
  }
  return [laneDir, ...names.map((name) => path.join(snaps, name, "common", "daex-lanes", snapFolderKey(laneDir)))];
}

/** For good: a deleted lane's browser sign-ins go with it. Throws when a folder could not be removed. */
export async function removeLaneScreenData(laneId: string, adeHome: string): Promise<void> {
  for (const folder of laneScreenDataFolders(laneId, adeHome)) {
    await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}
