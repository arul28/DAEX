import type { FilesWorkspace } from "../../../shared/types";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { isAccountAnsweredPin } from "../../../shared/adeCloud/binding";
import { isPathEqualOrDescendant, isWindowsAbsolutePath, normalizePath } from "../../lib/pathUtils";
import { cacheScopeKey } from "../../lib/tabBindingKey";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { rootAppStoreApi } from "../../state/appStore";
import { showToast } from "../app/toast/toastStore";
import { createPinnedFilesApi, type PinnedFilesApi } from "../files/v2/pinnedFilesApi";
import { withChatPin } from "./chatMachinePin";
import {
  parseWorkspacePathLocation,
  resolveFilesNavigationTarget,
  type WorkspacePathLocation,
} from "./chatWorkspacePaths";

const BOUND_MACHINE_CACHE_KEY = "bound";
const RESOLVED_MEDIA_TARGETS_MAX = 500;
const PATH_PROBE_LIMIT = 60;
const MAX_CROSS_MACHINE_PROBE_TARGETS = 6;

export function machineCacheKey(pin: OpenProjectBinding | null | undefined): string {
  return cacheScopeKey(pin) ?? BOUND_MACHINE_CACHE_KEY;
}

export const cachedFilesWorkspaces = new Map<string, FilesWorkspace[]>();
const inflightFilesWorkspaces = new Map<string, Promise<FilesWorkspace[]>>();
const resolvedMediaTargets = new Map<string, {
  expiresAt: number;
  target: { workspaceId: string; relativePath: string };
}>();
const mediaWorkspaceLists = new Map<string, {
  expiresAt: number;
  pending: Promise<FilesWorkspace[]>;
}>();

export type MediaPathClass =
  | { kind: "resolved"; target: { workspaceId: string; relativePath: string } }
  | { kind: "outside" }
  | { kind: "unavailable" };

export type WorkspacePathProbe =
  | { kind: "file"; path: string }
  | { kind: "directory"; path: string }
  | { kind: "ambiguous"; query: string }
  | { kind: "missing" }
  | { kind: "error" };

export type ResolvedChatFileTarget =
  | {
      kind: "resolved";
      path: string;
      pathType: "file" | "directory";
      workspaceId: string;
      workspaceName: string;
      laneId: string | null;
      pin: OpenProjectBinding | null;
      startLine?: number;
      startColumn?: number;
      /** True only for legacy empty-roster open pass-through (never a verified transfer target). */
      unverified?: boolean;
    }
  | {
      kind: "ambiguous";
      query: string;
      workspaceId: string | null;
      laneId: string | null;
      pin: OpenProjectBinding | null;
    }
  | {
      kind: "outside";
      rawPath: string;
    }
  | {
      kind: "missing";
      path: string;
      workspaceName: string | null;
      hasDirectory: boolean;
    };

export function resetFilesWorkspaceCacheForTests(): void {
  cachedFilesWorkspaces.clear();
  inflightFilesWorkspaces.clear();
  resolvedMediaTargets.clear();
  mediaWorkspaceLists.clear();
}

export async function loadFilesWorkspaces(
  pin: OpenProjectBinding | null | undefined,
  force = false,
): Promise<FilesWorkspace[]> {
  const key = machineCacheKey(pin);
  const cached = cachedFilesWorkspaces.get(key) ?? null;
  if (!force && cached) return cached;
  const listWorkspaces = typeof window !== "undefined" ? window.ade?.files?.listWorkspaces : undefined;
  if (typeof listWorkspaces !== "function") return cached ?? [];
  const inflight = inflightFilesWorkspaces.get(key);
  if (force && inflight) {
    await inflight.catch(() => undefined);
  }
  let pending = inflightFilesWorkspaces.get(key);
  if (!pending) {
    pending = withChatPin(pin, (chatPin) => listWorkspaces({}, chatPin))
      .then((reply) => {
        const rows: unknown[] = Array.isArray(reply) ? reply : [];
        const next = rows.filter((workspace): workspace is FilesWorkspace =>
          typeof (workspace as FilesWorkspace | null)?.rootPath === "string");
        if (next.length !== rows.length || !Array.isArray(reply)) {
          logRendererDebugEvent("renderer.files_workspaces_malformed", {
            dropped: rows.length - next.length,
            total: rows.length,
            notArray: !Array.isArray(reply),
          });
        }
        cachedFilesWorkspaces.set(key, next);
        return next;
      })
      .catch(() => cachedFilesWorkspaces.get(key) ?? [])
      .finally(() => {
        inflightFilesWorkspaces.delete(key);
      });
    inflightFilesWorkspaces.set(key, pending);
  }
  return pending;
}

function loadMediaWorkspaces(pin: OpenProjectBinding | null): Promise<FilesWorkspace[]> {
  const key = machineCacheKey(pin);
  const cached = mediaWorkspaceLists.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.pending;
  const pending = loadFilesWorkspaces(pin, true);
  mediaWorkspaceLists.set(key, { expiresAt: Date.now() + 30_000, pending });
  void pending.catch(() => mediaWorkspaceLists.delete(key));
  return pending;
}

export async function classifyMediaPath(args: {
  path: string | WorkspacePathLocation;
  laneId: string | null;
  pin: OpenProjectBinding | null;
}): Promise<MediaPathClass> {
  const path = typeof args.path === "string" ? parseWorkspacePathLocation(args.path) : args.path;
  if (!path) return { kind: "unavailable" };
  const key = `${machineCacheKey(args.pin)}\0${args.laneId ?? ""}\0${normalizePath(path.path)}`;
  const cached = resolvedMediaTargets.get(key);
  if (cached) {
    if (cached.expiresAt > Date.now()) return { kind: "resolved", target: cached.target };
    resolvedMediaTargets.delete(key);
  }

  const workspaces = await loadMediaWorkspaces(args.pin);
  const target = resolveFilesNavigationTarget({
    path,
    workspaces,
    fallbackLaneId: args.laneId,
  });
  const workspace = target
    ? target.workspace
      ?? workspaces.find((candidate) => candidate.laneId === target.laneId)
      ?? workspaces.find((candidate) => candidate.kind === "primary")
    : undefined;
  if (!target || !workspace) {
    const candidate = normalizePath(path.path);
    const absolute = candidate.startsWith("/") || isWindowsAbsolutePath(candidate);
    const outside = absolute
      && workspaces.length > 0
      && !workspaces.some((root) => isPathEqualOrDescendant(candidate, normalizePath(root.rootPath)));
    return { kind: outside ? "outside" : "unavailable" };
  }
  const resolved = { workspaceId: workspace.id, relativePath: target.openFilePath };
  if (resolvedMediaTargets.size >= RESOLVED_MEDIA_TARGETS_MAX) {
    const oldest = resolvedMediaTargets.keys().next().value;
    if (oldest !== undefined) resolvedMediaTargets.delete(oldest);
  }
  resolvedMediaTargets.set(key, { target: resolved, expiresAt: Date.now() + 30_000 });
  return { kind: "resolved", target: resolved };
}

export async function probeWorkspacePath(args: {
  workspaceId: string;
  path: string;
  pin: OpenProjectBinding | null | undefined;
  refreshIndex?: boolean;
  includeIgnored?: boolean;
  /** When true, return `{ kind: "error" }` on quickOpen failures instead of assuming a file. */
  reportErrors?: boolean;
  /** When true (absolute paths), require exact path or directory match — never substitute a suffix match. */
  exactOnly?: boolean;
}): Promise<WorkspacePathProbe> {
  const quickOpen = typeof window !== "undefined" ? window.ade?.files?.quickOpen : undefined;
  if (typeof quickOpen !== "function") return { kind: "file", path: args.path };

  const normalized = normalizePath(args.path).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalized.length) return { kind: "missing" };

  let items: { path: string }[] = [];
  try {
    items = await withChatPin(args.pin, (chatPin) => quickOpen({
      workspaceId: args.workspaceId,
      query: normalized,
      limit: PATH_PROBE_LIMIT,
      includeIgnored: args.includeIgnored ?? false,
      ...(args.refreshIndex ? { refreshIndex: true } : {}),
    }, chatPin));
  } catch {
    return args.reportErrors ? { kind: "error" } : { kind: "file", path: normalized };
  }

  const lowered = normalized.toLowerCase();
  // Prefer exact-case match first (preserves Linux case-sensitive files like `src/Foo.ts` vs `src/foo.ts`),
  // then fall back to case-insensitive match for Windows/macOS parity.
  const exact = items.find((item) => normalizePath(item.path) === normalized)
    ?? items.find((item) => normalizePath(item.path).toLowerCase() === lowered);
  if (exact) return { kind: "file", path: normalizePath(exact.path) };

  const directoryPrefix = `${lowered}/`;
  if (items.some((item) => normalizePath(item.path).toLowerCase().startsWith(directoryPrefix))) {
    return { kind: "directory", path: normalized };
  }

  if (args.exactOnly) return { kind: "missing" };

  const exactSuffix = `/${normalized}`;
  const exactSuffixMatches = items.filter((item) => normalizePath(item.path).endsWith(exactSuffix));
  if (exactSuffixMatches.length === 1) return { kind: "file", path: normalizePath(exactSuffixMatches[0]!.path) };
  if (exactSuffixMatches.length > 1) return { kind: "ambiguous", query: normalized };

  const suffix = `/${lowered}`;
  const matches = items.filter((item) => normalizePath(item.path).toLowerCase().endsWith(suffix));
  if (matches.length === 1) return { kind: "file", path: normalizePath(matches[0]!.path) };
  if (matches.length > 1) return { kind: "ambiguous", query: normalized };
  return { kind: "missing" };
}

async function workspaceFileProbeResult(args: {
  workspaceId: string;
  path: string;
  pin: OpenProjectBinding | null | undefined;
}): Promise<"exists" | "directory" | "missing" | "error"> {
  const readFile = typeof window !== "undefined" ? window.ade?.files?.readFile : undefined;
  if (typeof readFile !== "function") return "exists";
  try {
    await withChatPin(args.pin, (chatPin) => readFile({ workspaceId: args.workspaceId, path: args.path }, chatPin));
    return "exists";
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/does not exist|ENOENT|no such file|not found|404/i.test(msg)) return "missing";
    if (/EISDIR|is a directory|not a file/i.test(msg)) return "directory";
    return "error";
  }
}

export async function probeTerminalPath(args: {
  location: WorkspacePathLocation;
  laneId: string | null;
  cwd: string | null;
  pin: OpenProjectBinding | null;
}): Promise<{ openable: boolean; path: string; error?: boolean }> {
  const closed = { openable: false, path: args.location.path };
  const failed = { openable: false, path: args.location.path, error: true as const };
  let workspaces = await loadFilesWorkspaces(args.pin);
  if (workspaces.length === 0) workspaces = await loadFilesWorkspaces(args.pin, true);
  if (workspaces.length === 0) return failed;
  const target = resolveFilesNavigationTarget({
    path: args.location,
    workspaces,
    fallbackLaneId: args.laneId,
  });
  if (!target) return closed;
  const workspace = target.workspace
    ?? workspaces.find((candidate) => candidate.laneId === target.laneId)
    ?? null;
  if (!workspace) return closed;

  if (!target.workspace && args.cwd) {
    const root = normalizePath(workspace.rootPath);
    const cwd = normalizePath(args.cwd);
    if (isPathEqualOrDescendant(cwd, root)) {
      const joined = `${cwd.replace(/\/+$/, "")}/${target.openFilePath}`;
      const relative = joined.slice(root.length).replace(/^\/+/, "");
      const probe = await probeWorkspacePath({
        workspaceId: workspace.id,
        path: relative,
        pin: args.pin,
        reportErrors: true,
      });
      if (probe.kind === "file" && normalizePath(probe.path).toLowerCase() === relative.toLowerCase()) {
        return { openable: true, path: joined };
      }
      if (probe.kind === "directory") return { openable: true, path: joined };
      // When the CWD probe fails (e.g. transient transport error), do not fall
      // through to the workspace root — a root file of the same name (such as
      // `package.json` while cwd is `apps/web`) would mislink and cache the
      // wrong file. Return failed immediately so the hover is not cached.
      if (probe.kind === "error") return failed;
    }
  }

  const probe = await probeWorkspacePath({
    workspaceId: workspace.id,
    path: target.openFilePath,
    pin: args.pin,
    reportErrors: true,
  });
  const hadProbeError = probe.kind === "error";
  if (!hadProbeError && probe.kind !== "missing") return { openable: true, path: args.location.path };

  if (!target.openFilePath.includes("/") || !/\.[A-Za-z0-9]{1,8}$/.test(target.openFilePath)) {
    return hadProbeError ? failed : closed;
  }
  const readStatus = await workspaceFileProbeResult({ workspaceId: workspace.id, path: target.openFilePath, pin: args.pin });
  if (readStatus === "exists" || readStatus === "directory") {
    return { openable: true, path: args.location.path };
  }
  if (readStatus === "error" || hadProbeError) return failed;
  return closed;
}

function otherOnlineMachinePins(excludePin: OpenProjectBinding | null | undefined): OpenProjectBinding[] {
  const state = rootAppStoreApi.getState();
  const activeBinding = state.projectBinding ?? null;
  const excludeKey = excludePin?.key ?? activeBinding?.key ?? null;
  const seen = new Set<string>(excludeKey ? [excludeKey] : []);
  const pins: OpenProjectBinding[] = [];

  if (activeBinding && !seen.has(activeBinding.key) && !isAccountAnsweredPin(activeBinding)) {
    seen.add(activeBinding.key);
    pins.push(activeBinding);
  }
  const entries = Object.values(state.crossMachineLanesByMachineId ?? {});
  for (const entry of entries) {
    if (!entry.online || !entry.binding) continue;
    if (seen.has(entry.binding.key) || isAccountAnsweredPin(entry.binding)) continue;
    seen.add(entry.binding.key);
    pins.push(entry.binding);
    if (pins.length >= MAX_CROSS_MACHINE_PROBE_TARGETS) break;
  }
  return pins;
}

type WorkspaceProbeOutcome =
  | { kind: "resolved"; result: Extract<ResolvedChatFileTarget, { kind: "resolved" }> }
  | { kind: "ambiguous"; query: string; workspaceId: string | null; laneId: string | null; pin: OpenProjectBinding | null }
  | { kind: "missing" };

async function probeWorkspaces(args: {
  workspaces: readonly FilesWorkspace[];
  openFilePath: string;
  pin: OpenProjectBinding | null;
  startLine?: number;
  startColumn?: number;
  isPrimarySweep: boolean;
  exactOnly?: boolean;
}): Promise<WorkspaceProbeOutcome> {
  const { workspaces, openFilePath, pin, startLine, startColumn, isPrimarySweep, exactOnly = false } = args;
  const hasDirectory = openFilePath.includes("/");

  for (const workspace of workspaces) {
    let probe = await probeWorkspacePath({
      workspaceId: workspace.id,
      path: openFilePath,
      pin,
      reportErrors: true,
      exactOnly,
    });
    if (probe.kind === "missing" && !hasDirectory && !exactOnly) {
      // Bare filenames for newly generated or gitignored outputs (e.g. `report.pdf`
      // in an ignored build/output folder) also need an ignored-file probe across
      // sibling lanes and connected machines, not only the primary workspace.
      probe = await probeWorkspacePath({
        workspaceId: workspace.id,
        path: openFilePath,
        pin,
        refreshIndex: isPrimarySweep,
        includeIgnored: true,
        reportErrors: true,
        exactOnly,
      });
    }
    if (probe.kind === "ambiguous") {
      return {
        kind: "ambiguous",
        query: probe.query,
        workspaceId: workspace.id,
        laneId: workspace.laneId ?? null,
        pin,
      };
    }
    if (probe.kind === "file" || probe.kind === "directory") {
      return {
        kind: "resolved",
        result: {
          kind: "resolved",
          path: probe.path,
          pathType: probe.kind === "directory" ? "directory" : "file",
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          laneId: workspace.laneId ?? null,
          pin,
          startLine: probe.kind === "directory" ? undefined : startLine,
          startColumn: probe.kind === "directory" ? undefined : startColumn,
        },
      };
    }
    // On `missing` or `error` (e.g. resting DAEX Cloud where quickOpen throws),
    // verify directly with readFile when the path is concrete. Require confirmed
    // existence (`exists` or `directory`) so a transient error never stops us
    // from finding the real file on another lane or connected machine.
    if (hasDirectory || exactOnly || (probe.kind === "error" && isPrimarySweep)) {
      const status = await workspaceFileProbeResult({ workspaceId: workspace.id, path: openFilePath, pin });
      if (status === "exists" || status === "directory") {
        const isDir = status === "directory";
        return {
          kind: "resolved",
          result: {
            kind: "resolved",
            path: openFilePath,
            pathType: isDir ? "directory" : "file",
            workspaceId: workspace.id,
            workspaceName: workspace.name,
            laneId: workspace.laneId ?? null,
            pin,
            startLine: isDir ? undefined : startLine,
            startColumn: isDir ? undefined : startColumn,
          },
        };
      }
    }
  }
  return { kind: "missing" };
}

/**
 * Resolve a file path mentioned in chat against the chat's own workspace first,
 * then other lanes on the same machine, then other connected machines.
 */
export async function resolveChatWorkspaceFileTarget(args: {
  path: string | WorkspacePathLocation;
  laneId: string | null;
  pin: OpenProjectBinding | null;
  onWorkspacesLoaded?: (workspaces: FilesWorkspace[]) => void;
}): Promise<ResolvedChatFileTarget> {
  const { path, laneId, pin, onWorkspacesLoaded } = args;
  const rawPath = typeof path === "string" ? path : path.path;
  const parsed = typeof path === "string" ? parseWorkspacePathLocation(path) : path;
  const normalizedRaw = parsed ? normalizePath(parsed.path) : normalizePath(rawPath);
  const isAbsolute = normalizedRaw.startsWith("/") || isWindowsAbsolutePath(normalizedRaw);

  const primaryWorkspaces = await loadFilesWorkspaces(pin, true);
  onWorkspacesLoaded?.(primaryWorkspaces);

  const primaryTarget = resolveFilesNavigationTarget({
    path,
    workspaces: primaryWorkspaces,
    fallbackLaneId: laneId,
  });

  let primaryWorkspace: FilesWorkspace | null = null;
  if (primaryTarget) {
    primaryWorkspace = primaryTarget.workspace
      ?? (primaryTarget.laneId
        ? primaryWorkspaces.find((candidate) => candidate.laneId === primaryTarget.laneId) ?? null
        : null)
      ?? primaryWorkspaces.find((candidate) => candidate.kind === "primary")
      ?? primaryWorkspaces[0]
      ?? null;

    if (primaryWorkspace) {
      const primaryOutcome = await probeWorkspaces({
        workspaces: [primaryWorkspace],
        openFilePath: primaryTarget.openFilePath,
        pin,
        startLine: primaryTarget.startLine,
        startColumn: primaryTarget.startColumn,
        isPrimarySweep: true,
        exactOnly: isAbsolute,
      });
      if (primaryOutcome.kind === "resolved") return primaryOutcome.result;
      if (primaryOutcome.kind === "ambiguous") return primaryOutcome;
    }

    if (!isAbsolute && primaryWorkspaces.length > 1) {
      const siblingWorkspaces = primaryWorkspaces.filter((candidate) => candidate.id !== primaryWorkspace?.id);
      const siblingOutcome = await probeWorkspaces({
        workspaces: siblingWorkspaces,
        openFilePath: primaryTarget.openFilePath,
        pin,
        startLine: primaryTarget.startLine,
        startColumn: primaryTarget.startColumn,
        isPrimarySweep: false,
      });
      if (siblingOutcome.kind === "resolved") return siblingOutcome.result;
      if (siblingOutcome.kind === "ambiguous") return siblingOutcome;
    }
  }

  let matchedForeignTarget: { path: string; workspaceName: string } | null = null;

  // Cross-machine fallback: checks other online connected machines before giving up
  // or falling back to an empty-roster pass-through.
  for (const otherPin of otherOnlineMachinePins(pin)) {
    let otherWorkspaces = await loadFilesWorkspaces(otherPin, false);
    let refreshedForeignRoster = false;
    if (otherWorkspaces.length === 0) {
      otherWorkspaces = await loadFilesWorkspaces(otherPin, true);
      refreshedForeignRoster = true;
    }
    if (otherWorkspaces.length === 0) continue;

    if (isAbsolute) {
      let matched = resolveFilesNavigationTarget({
        path,
        workspaces: otherWorkspaces,
        fallbackLaneId: null,
      });
      if (!matched?.workspace && !refreshedForeignRoster) {
        // A newly created worktree on the foreign machine might not be in the cached roster yet.
        otherWorkspaces = await loadFilesWorkspaces(otherPin, true);
        matched = resolveFilesNavigationTarget({
          path,
          workspaces: otherWorkspaces,
          fallbackLaneId: null,
        });
      }
      if (!matched?.workspace) continue;
      if (!matchedForeignTarget) {
        matchedForeignTarget = { path: matched.openFilePath, workspaceName: matched.workspace.name };
      }
      const outcome = await probeWorkspaces({
        workspaces: [matched.workspace],
        openFilePath: matched.openFilePath,
        pin: otherPin,
        startLine: matched.startLine,
        startColumn: matched.startColumn,
        isPrimarySweep: true,
        exactOnly: true,
      });
      if (outcome.kind === "resolved") return outcome.result;
      if (outcome.kind === "ambiguous") return outcome;
      continue;
    }

    if (primaryTarget) {
      const ordered = [...otherWorkspaces].sort((a, b) => {
        const aRank = laneId && a.laneId === laneId ? 0 : a.kind === "primary" ? 2 : 1;
        const bRank = laneId && b.laneId === laneId ? 0 : b.kind === "primary" ? 2 : 1;
        return aRank - bRank;
      });
      const outcome = await probeWorkspaces({
        workspaces: ordered,
        openFilePath: primaryTarget.openFilePath,
        pin: otherPin,
        startLine: primaryTarget.startLine,
        startColumn: primaryTarget.startColumn,
        isPrimarySweep: false,
      });
      if (outcome.kind === "resolved") return outcome.result;
      if (outcome.kind === "ambiguous") return outcome;
    }
  }

  // Empty-roster pass-through (e.g. minimal runtime/test seam with no workspaces listed).
  // Marked `unverified` so transfers never target an unconfirmed lane ID as a workspace ID.
  if (primaryTarget && !primaryWorkspace && !isAbsolute) {
    return {
      kind: "resolved",
      path: primaryTarget.openFilePath,
      pathType: "file",
      workspaceId: primaryTarget.laneId ?? "",
      workspaceName: "this project",
      laneId: primaryTarget.laneId,
      pin,
      startLine: primaryTarget.startLine,
      startColumn: primaryTarget.startColumn,
      unverified: true,
    };
  }

  if (!primaryTarget) {
    if (matchedForeignTarget) {
      return {
        kind: "missing",
        path: matchedForeignTarget.path,
        workspaceName: matchedForeignTarget.workspaceName,
        hasDirectory: matchedForeignTarget.path.includes("/"),
      };
    }
    return { kind: "outside", rawPath };
  }
  return {
    kind: "missing",
    path: primaryTarget.openFilePath,
    workspaceName: primaryWorkspace?.name ?? null,
    hasDirectory: primaryTarget.openFilePath.includes("/"),
  };
}

export type ResolvedChatTransferTarget = {
  resolved: Extract<ResolvedChatFileTarget, { kind: "resolved" }>;
  pin: OpenProjectBinding;
  files: PinnedFilesApi;
};

/**
 * Shared resolution helper for chat download and Copy-to actions across
 * inline file links, changed-file rows, and attachment chips.
 */
export async function resolveChatTransferTarget(args: {
  target: string | WorkspacePathLocation;
  resolveWorkspacePath?: (path: string | WorkspacePathLocation) => Promise<ResolvedChatFileTarget>;
  laneId?: string | null;
  pin?: OpenProjectBinding | null;
  fallbackPin?: OpenProjectBinding | null;
  /** Local-only fallback for files outside every project workspace. */
  allowLocalExternalFallback?: boolean;
}): Promise<ResolvedChatTransferTarget | null> {
  const resolved = args.resolveWorkspacePath
    ? await args.resolveWorkspacePath(args.target)
    : await resolveChatWorkspaceFileTarget({
        path: args.target,
        laneId: args.laneId ?? null,
        pin: args.pin ?? null,
      });

  if (resolved.kind === "resolved") {
    const effectivePin = resolved.pin ?? args.pin ?? args.fallbackPin ?? null;
    if (!effectivePin || !resolved.workspaceId || resolved.unverified) {
      showToast({
        tone: "error",
        title: "Can't access that file",
        message: "Open this project on a connected computer first.",
      });
      return null;
    }
    return {
      resolved,
      pin: effectivePin,
      files: createPinnedFilesApi(effectivePin),
    };
  }

  // Local attachment outside every project workspace (mirrors ChatAttachmentPreviewModal).
  if (
    resolved.kind === "outside"
    && args.allowLocalExternalFallback
    && typeof window !== "undefined"
    && typeof window.ade?.files?.openExternalPath === "function"
  ) {
    const rawPath = typeof args.target === "string" ? args.target : args.target.path;
    const effectivePin = args.pin ?? args.fallbackPin ?? null;
    if (effectivePin && effectivePin.kind === "local") {
      try {
        const opened = await window.ade.files.openExternalPath({ path: rawPath });
        if (opened.openPath) {
          return {
            resolved: {
              kind: "resolved",
              path: opened.openPath,
              pathType: opened.pathType,
              workspaceId: opened.workspace.id,
              workspaceName: opened.workspace.name,
              laneId: null,
              pin: effectivePin,
            },
            pin: effectivePin,
            files: createPinnedFilesApi(effectivePin),
          };
        }
      } catch {
        // Fall through to the standard outside-project error toast below.
      }
    }
  }

  if (resolved.kind === "ambiguous") {
    showToast({
      tone: "info",
      title: "Multiple matching files",
      message: `Click "${resolved.query}" to pick which copy to open first.`,
      replayMask: { message: true },
      report: false,
    });
  } else {
    showToast({
      tone: "error",
      title: "Can't find that file",
      message: resolved.kind === "outside"
        ? `${resolved.rawPath} isn't inside this project.`
        : `${resolved.path} doesn't exist in ${resolved.workspaceName ?? "this project"}.`,
      replayMask: { message: true },
    });
  }
  return null;
}
