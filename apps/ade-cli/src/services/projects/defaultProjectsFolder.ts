import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveMachineAdeDir } from "./machineLayout";

export function absoluteFolder(value: string): string {
  if (typeof value !== "string" || value.includes("\0")) throw new Error("Choose a folder.");
  const expanded = value.replace(/^~(?=[\\/]|$)/, () => os.homedir());
  if (!path.isAbsolute(expanded) || (process.platform === "win32" && !/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(expanded))) {
    throw new Error("Choose a full folder path on this computer.");
  }
  return path.resolve(expanded);
}

const preference = (home: string) => path.join(home, "default-projects-folder.json");

export async function getDefaultFolder(home = resolveMachineAdeDir()): Promise<string> {
  try {
    return absoluteFolder(JSON.parse(await fs.readFile(preference(home), "utf8")).dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(os.homedir(), "Projects");
  }
}

export async function setDefaultFolder(dir: string | null, home = resolveMachineAdeDir()): Promise<string> {
  const file = preference(home);
  if (dir === null) {
    await fs.rm(file, { force: true });
    return getDefaultFolder(home);
  }
  const resolved = await fs.realpath(absoluteFolder(dir));
  if (!(await fs.stat(resolved)).isDirectory()) throw new Error("Choose a folder.");
  await fs.access(resolved, fs.constants.W_OK);
  await fs.mkdir(home, { recursive: true });
  const temp = file + "." + randomUUID();
  try {
    await fs.writeFile(temp, JSON.stringify({ dir: resolved }), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
  return resolved;
}
