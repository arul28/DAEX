import { withoutExtendedLengthPrefix } from "../../shared/pathCase";
import { isWindowsAbsolutePath, normalizePath, normalizePathForComparison, normalizeSeparators } from "../../shared/pathNormalize";
import { rendererHostPlatform } from "./platform";

export { isWindowsAbsolutePath, isWindowsDrivePath, isWindowsUncPath, normalizePath, normalizePathForComparison } from "../../shared/pathNormalize";

/** Abbreviate the user's home directory to `~` for compact local paths. */
export function abbreviateHome(value: string): string {
  // HOME isn't reliably set on Windows; fall back to USERPROFILE so Windows
  // local paths still abbreviate. Compare with separators normalized so a
  // backslash home prefix still matches a normalized value.
  const rawHome = typeof process !== "undefined"
    ? (process.env?.HOME ?? process.env?.USERPROFILE ?? "")
    : "";
  const home = normalizeSeparators(rawHome);
  const normalized = normalizeSeparators(value);
  if (home && (normalized === home || normalized.startsWith(`${home}/`))) {
    return `~${normalized.slice(home.length)}`;
  }
  return value;
}

/** POSIX temp folders: macOS (`/tmp` is `/private/tmp`, `$TMPDIR` is under `/var/folders`) and Linux. */
const POSIX_TEMP_ROOTS = ["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", "/var/folders", "/private/var/folders"];

/**
 * A folder inside the system's temp location, by the path's own shape, so a
 * path from another machine is judged by that machine's rules: macOS `/tmp`,
 * `/private/tmp` and `/var/folders` (where `$TMPDIR` lives); Linux `/tmp` and
 * `/var/tmp`; Windows `%TEMP%` (`<home>\AppData\Local\Temp`) and
 * `C:\Windows\Temp`, compared without case. A `$TMPDIR` moved somewhere else is
 * not known here.
 */
export function isSystemTempPath(value: string): boolean {
  const normalized = normalizePath(value.trim());
  if (!normalized) return false;
  if (isWindowsAbsolutePath(normalized)) {
    const lower = normalized.toLowerCase();
    return /^(?:\/\/\?\/)?[a-z]:\/windows\/temp(?:\/|$)/.test(lower) || /\/appdata\/local\/temp(?:\/|$)/.test(lower);
  }
  return POSIX_TEMP_ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`));
}

/** `normalizePathForComparison` for a folder on this computer: macOS and Windows fold case, Linux does not. */
export function localPathKey(value: string): string {
  return normalizePathForComparison(value, rendererHostPlatform());
}

/** True when both paths name one folder on this computer, however each writer spelled it. */
export function sameLocalPath(left: string | null | undefined, right: string | null | undefined): boolean {
  return !!left && !!right && (left === right || localPathKey(left) === localPathKey(right));
}

const LOCAL_BINDING_PREFIX = "local:";

/**
 * `OpenProjectBinding.key` as a comparison key. A local key carries a folder
 * path, which two writers can spell in two ways; a remote key is ids only.
 */
export function bindingComparisonKey(key: string): string {
  return key.startsWith(LOCAL_BINDING_PREFIX)
    ? `${LOCAL_BINDING_PREFIX}${localPathKey(key.slice(LOCAL_BINDING_PREFIX.length))}`
    : key;
}

/** True when both binding keys name one checkout. */
export function sameBindingKey(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === right) return left != null;
  // Two different remote keys are two checkouts; only local keys carry a path.
  return !!left?.startsWith(LOCAL_BINDING_PREFIX) && !!right?.startsWith(LOCAL_BINDING_PREFIX)
    && bindingComparisonKey(left) === bindingComparisonKey(right);
}

/** `normalizePath`, with a Windows folder written with its extended-length prefix (`\\?\C:\x`) read as the plain one. */
function normalizePlainPath(value: string): string {
  return normalizePath(withoutExtendedLengthPrefix(value));
}

export function normalizePathForWorkspaceComparison(value: string, workspaceRoot?: string | null): string {
  const normalized = normalizePlainPath(value);
  if (!normalized.length) return "";
  const normalizedWorkspaceRoot = normalizePlainPath(workspaceRoot ?? "");
  return isWindowsAbsolutePath(normalizedWorkspaceRoot) || isWindowsAbsolutePath(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

export function joinParentAndName(parent: string, name: string): string {
  const trimmedParent = parent.trim();
  const trimmedName = name.trim();
  if (!trimmedParent) return trimmedName;
  if (!trimmedName) return normalizePath(trimmedParent);
  const stripped = trimmedParent.replace(/[\\/]+$/, "");
  return normalizePath(`${stripped}/${trimmedName}`);
}

export function arePathsEqual(left: string, right: string, workspaceRoot?: string | null): boolean {
  return normalizePathForWorkspaceComparison(left, workspaceRoot) === normalizePathForWorkspaceComparison(right, workspaceRoot);
}

export function isPathEqualOrDescendant(filePath: string, rootPath: string, workspaceRoot?: string | null): boolean {
  const normalizedPath = normalizePathForWorkspaceComparison(filePath, workspaceRoot ?? rootPath);
  const normalizedRoot = normalizePathForWorkspaceComparison(rootPath, workspaceRoot ?? rootPath);
  if (!normalizedRoot) return normalizedPath.length === 0;
  if (normalizedPath === normalizedRoot) return true;
  return normalizedRoot.endsWith("/")
    ? normalizedPath.startsWith(normalizedRoot)
    : normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function remapPathForRename(filePath: string, oldPath: string, newPath: string, workspaceRoot?: string | null): string {
  const normalizedPath = normalizePlainPath(filePath);
  const normalizedOld = normalizePlainPath(oldPath);
  const normalizedNew = normalizePlainPath(newPath);
  if (!normalizedOld || !normalizedNew) return normalizedPath;

  const normalizedPathComparable = normalizePathForWorkspaceComparison(normalizedPath, workspaceRoot ?? oldPath);
  const normalizedOldComparable = normalizePathForWorkspaceComparison(normalizedOld, workspaceRoot ?? oldPath);
  if (normalizedPathComparable === normalizedOldComparable) return normalizedNew;

  const prefix = normalizedOldComparable.endsWith("/")
    ? normalizedOldComparable
    : `${normalizedOldComparable}/`;
  if (!normalizedPathComparable.startsWith(prefix)) return normalizedPath;
  return `${normalizedNew}${normalizedPath.slice(normalizedOld.length)}`;
}

/**
 * A map by `OpenProjectBinding.key` that finds one checkout however its folder
 * is spelled. Reading it back gives each key as it was last set, never the
 * folded comparison key, which names no folder on a disk that keeps case.
 */
export class BindingKeyMap<V> implements ReadonlyMap<string, V> {
  readonly #byComparisonKey = new Map<string, [key: string, value: V]>();

  get size(): number { return this.#byComparisonKey.size; }
  get(key: string): V | undefined { return this.#byComparisonKey.get(bindingComparisonKey(key))?.[1]; }
  has(key: string): boolean { return this.#byComparisonKey.has(bindingComparisonKey(key)); }
  set(key: string, value: V): this {
    this.#byComparisonKey.set(bindingComparisonKey(key), [key, value]);
    return this;
  }
  delete(key: string): boolean { return this.#byComparisonKey.delete(bindingComparisonKey(key)); }
  clear(): void { this.#byComparisonKey.clear(); }

  entries() { return this.#byComparisonKey.values(); }
  keys() { return new Map(this.entries()).keys(); }
  values() { return new Map(this.entries()).values(); }
  [Symbol.iterator]() { return this.entries(); }
  forEach(visit: (value: V, key: string, map: ReadonlyMap<string, V>) => void): void {
    for (const [key, value] of this.entries()) visit(value, key, this);
  }
}
