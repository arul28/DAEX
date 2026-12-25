import { foldsCase, type ContainmentPlatform } from "./pathCase";

/**
 * Path spelling and comparison by string alone, for code with no `node:path`
 * (the renderer, the hosted web client). The main process and the brain
 * compare their own folders with `pathKey`
 * (`main/services/shared/pathCompare.ts`); both take their case rule from
 * `foldsCase`.
 */

export function normalizeSeparators(value: string): string {
  return value.replace(/\\/g, "/");
}

function isWindowsDriveRoot(value: string): boolean {
  return /^[A-Za-z]:\/$/.test(value);
}

function isWindowsUncRoot(value: string): boolean {
  return /^\/\/[^/]+\/[^/]+$/.test(value);
}

function isRootPath(value: string): boolean {
  return value === "/" || isWindowsDriveRoot(value) || isWindowsUncRoot(value);
}

export function isWindowsDrivePath(value: string): boolean {
  const trimmed = value.trim();
  return /^\/?[A-Za-z]:[\\/]/.test(trimmed) || /^[A-Za-z]:$/.test(trimmed);
}

export function isWindowsUncPath(value: string): boolean {
  const trimmed = value.trim();
  return /^(?:\\\\|\/\/)[^/\\]/.test(trimmed);
}

export function isWindowsAbsolutePath(value: string): boolean {
  return isWindowsDrivePath(value) || isWindowsUncPath(value);
}

function splitNormalizedPath(value: string): { root: string; segments: string[] } {
  if (!value.length) return { root: "", segments: [] };

  if (value.startsWith("//")) {
    const match = value.match(/^\/\/([^/]+)\/([^/]+)(?:\/(.*))?$/);
    if (!match) return { root: value, segments: [] };
    const [, server, share, rest = ""] = match;
    return {
      root: `//${server}/${share}`,
      segments: rest.split("/").filter(Boolean),
    };
  }

  if (/^[A-Za-z]:\//.test(value)) {
    return {
      root: `${value.slice(0, 2)}/`,
      segments: value.slice(3).split("/").filter(Boolean),
    };
  }

  if (value.startsWith("/")) {
    return {
      root: "/",
      segments: value.slice(1).split("/").filter(Boolean),
    };
  }

  return {
    root: "",
    segments: value.split("/").filter(Boolean),
  };
}

function collapsePathSegments(root: string, segments: string[]): string[] {
  const collapsed: string[] = [];

  for (const segment of segments) {
    if (!segment.length || segment === ".") continue;

    if (segment === "..") {
      if (collapsed.length > 0 && collapsed[collapsed.length - 1] !== "..") {
        collapsed.pop();
        continue;
      }
      if (!root.length) {
        collapsed.push("..");
      }
      continue;
    }

    collapsed.push(segment);
  }

  return collapsed;
}

export function normalizePath(value: string): string {
  const normalizedInput = normalizeSeparators(value);
  if (!normalizedInput.length) return "";

  const collapsed = normalizedInput.startsWith("//")
    ? `//${normalizedInput.slice(2).replace(/\/+/g, "/")}`
    : normalizedInput.replace(/\/+/g, "/");
  const normalizedDrivePrefix = collapsed.replace(/^\/([A-Za-z]:)(?=\/|$)/, "$1");

  if (/^[A-Za-z]:$/.test(normalizedDrivePrefix)) return `${normalizedDrivePrefix}/`;
  if (isRootPath(normalizedDrivePrefix)) return normalizedDrivePrefix;

  const { root, segments } = splitNormalizedPath(normalizedDrivePrefix.replace(/\/+$/g, ""));
  const normalizedSegments = collapsePathSegments(root, segments);

  if (!root.length) return normalizedSegments.join("/");
  if (!normalizedSegments.length) return root;
  return root === "/" ? `/${normalizedSegments.join("/")}` : `${root}${root.endsWith("/") ? "" : "/"}${normalizedSegments.join("/")}`;
}

/** Windows' extended-length prefix gone: `\\?\C:\x` is `C:\x`, and `\\?\UNC\server\share` is `\\server\share`. */
function withoutExtendedLengthPrefix(value: string): string {
  return value
    .replace(/^[\\/]{2}\?[\\/]UNC[\\/]/i, "//")
    .replace(/^[\\/]{2}\?[\\/](?=[A-Za-z]:)/, "");
}

/**
 * A comparison key for a path, never for display. A path in a Windows shape
 * always folds case. Any other path says nothing about its volume, so it folds
 * only when the caller knows the `platform` of the computer it is on: macOS
 * folds (its volumes do by default), Linux and an unknown computer do not.
 */
export function normalizePathForComparison(value: string, platform: ContainmentPlatform = "posix"): string {
  const normalized = normalizePath(withoutExtendedLengthPrefix(value));
  return isWindowsAbsolutePath(normalized) || foldsCase(platform) ? normalized.toLowerCase() : normalized;
}
