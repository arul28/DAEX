import fs from "node:fs";
import path from "node:path";
import type { ProjectConfigFile } from "../../../shared/types";
import { YAML } from "../shared/lazyPackages";
import { isRecord } from "../shared/utils";
import { writeFileAtomic } from "../state/durableFile";
import { gitStillWorking, isRepositorysFile, LOCAL_SETTINGS_FILE, ownerOfSettings, SETTINGS_COPY } from "./dataFolderCheck";
import { splitRepositoryConfig, type RefusedConfigPart } from "./projectConfigCarryOver";

/**
 * A project's `local.yaml`, read by whose it is (`dataFolderCheck.ts`).
 *
 * - The person's own file, which is nearly every project: read and written
 *   in place.
 * - A file that is or was part of the repository: it sets only what
 *   `splitRepositoryConfig` allows, DAEX never writes it, and the person's own
 *   settings are in `secrets/local.yaml` beside it and win over it.
 */

export type LocalSettings = {
  /** The person's settings, and the exact text they came from. */
  config: ProjectConfigFile;
  raw: string;
  /** What the repository's file sets here; null when the file is not the repository's. */
  repository: ProjectConfigFile | null;
  /** Settings the repository's file holds that are not used (`laneEnvInit`, `ai.permissions`). */
  ignored: string[];
  /** Where the person's settings are saved. */
  path: string;
};

type Coerce = (raw: unknown) => ProjectConfigFile;

function readText(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "";
    throw error;
  }
}

const parse = (text: string): unknown => (text.trim() ? YAML.parse(text) : null);

/** A repository's file that can't be read sets nothing; it must not take the person's settings down with it. */
function parseRepository(filePath: string): unknown {
  try {
    return parse(readText(filePath));
  } catch {
    return null;
  }
}

/** Whether `config` sets the value at a dotted `ignored` path (`ai.permissions`). */
export function configSets(config: ProjectConfigFile, keyPath: readonly string[]): boolean {
  let value: unknown = config;
  for (const key of keyPath) value = isRecord(value) ? value[key] : undefined;
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return isRecord(value) ? Object.keys(value).length > 0 : true;
}

/** The refused parts that mean something to DAEX, as dotted paths. */
function ignoredPaths(raw: unknown, refused: readonly RefusedConfigPart[], coerce: Coerce): string[] {
  if (refused.length === 0) return [];
  const read = coerce(raw);
  return refused.filter((part) => configSets(read, part.path)).map((part) => part.path.join("."));
}

/** Where the person's settings are. */
export function localSettingsPath(adeDir: string): string {
  const copy = path.join(adeDir, SETTINGS_COPY);
  return isRepositorysFile(adeDir, LOCAL_SETTINGS_FILE) || fs.existsSync(copy) ? copy : path.join(adeDir, LOCAL_SETTINGS_FILE);
}

/** By file: what this process wrote there last. That is the person's, so git is not asked. */
const written = new Map<string, string>();

function stampOf(filePath: string): string | null {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = fs.lstatSync(filePath, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(":");
  } catch {
    return null;
  }
}

/** Whose the project's `local.yaml` is. `busy`: git is writing here, and the file may be one it just put there. */
export function ownerOfLocalSettings(adeDir: string): "person" | "repository" | "busy" {
  if (isRepositorysFile(adeDir, LOCAL_SETTINGS_FILE)) return "repository";
  const own = path.join(adeDir, LOCAL_SETTINGS_FILE);
  const stamp = stampOf(own);
  return stamp === null || stamp === written.get(own) ? "person" : ownerOfSettings(adeDir);
}

/** `unsure`: git may be putting the file there right now, so it is read as the repository's. */
export function readLocalSettings(adeDir: string, coerce: Coerce, unsure = false): LocalSettings {
  const own = path.join(adeDir, LOCAL_SETTINGS_FILE);
  const persons = unsure ? path.join(adeDir, SETTINGS_COPY) : localSettingsPath(adeDir);
  const text = readText(persons);
  const read = { config: coerce(parse(text)), raw: text, path: persons };
  if (persons === own) return { ...read, repository: null, ignored: [] };
  const raw = parseRepository(own);
  const { allowed, refused } = splitRepositoryConfig(raw);
  return { ...read, repository: coerce(allowed), ignored: ignoredPaths(raw, refused, coerce) };
}

/** Where a save of the person's settings goes. Throws while git may be putting a file of the repository's there. */
export function localSettingsTarget(adeDir: string): string {
  if (ownerOfLocalSettings(adeDir) === "busy") throw gitStillWorking();
  return localSettingsPath(adeDir);
}

/** Save the person's settings to `target`, a `localSettingsTarget` answer. */
export function writeLocalSettings(target: string, text: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeFileAtomic(target, text, { mode: 0o600, fsync: true });
  const stamp = stampOf(target);
  if (stamp) written.set(target, stamp);
}
