import path from "node:path";
import type { RemoteOpenProjectBinding } from "../../../shared/types";
import {
  MAX_SAVED_REPOSITORY_TABS,
  type SavedRepositoryTab,
  type SavedWindowRepositoryTabs,
} from "../../../shared/windowRepositoryTabs";
import { pathsEqual } from "../shared/pathCompare";
import { parseMainWindowState, type MainWindowState } from "../state/mainWindowState";
import type {
  UpdateWorkspaceState,
  UpdateWorkspaceTab,
  UpdateWorkspaceWindowState,
} from "../state/globalState";

export type { UpdateWorkspaceState, UpdateWorkspaceTab, UpdateWorkspaceWindowState };

/** Hard cap so a corrupted state file can never spawn an unbounded window storm. */
export const MAX_RESTORED_UPDATE_WINDOWS = 16;

export type RestoredUpdateWorkspaceWindow = {
  windowState: MainWindowState | null;
  tabs: UpdateWorkspaceTab[];
  localRoots: string[];
  activeLocalRoot: string | null;
  activeRemoteBinding: RemoteOpenProjectBinding | null;
  activeTabIndex: number | null;
  focused: boolean;
  repositoryTabs: SavedWindowRepositoryTabs | null;
};

export type UpdateWorkspaceRestore = {
  /** Deduplicated local roots across every restored window (for warming + legacy callers). */
  localRoots: string[];
  /** Active local root of the primary window when its active tab is local. */
  activeLocalRoot: string | null;
  /**
   * Ordered windows to restore after an update restart. Index 0 is the primary
   * (initial) window; indices 1..N are secondary windows.
   */
  windows: RestoredUpdateWorkspaceWindow[];
};

const MAX_TEXT = 4096;

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= MAX_TEXT ? trimmed : null;
}

function defaultParseRemoteBinding(value: unknown): RemoteOpenProjectBinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row.kind !== "remote") return null;
  const targetId = cleanText(row.targetId);
  const projectId = cleanText(row.projectId);
  const rootPath = cleanText(row.rootPath);
  const displayName = cleanText(row.displayName);
  const runtimeName = cleanText(row.runtimeName);
  if (!targetId || !projectId || !rootPath || !displayName || !runtimeName) return null;
  const transport = row.transport === "ssh" || row.transport === "paired"
    ? row.transport
    : "ssh";
  const hostname = cleanText(row.hostname) ?? runtimeName;
  const key = cleanText(row.key) ?? `remote:${targetId}:${projectId}`;
  const gitOriginUrl = cleanText(row.gitOriginUrl);
  return {
    kind: "remote",
    key,
    targetId,
    projectId,
    rootPath,
    displayName,
    runtimeName,
    transport,
    hostname,
    iconDataUrl: null,
    ...(gitOriginUrl ? { gitOriginUrl } : {}),
  };
}

function sameRemoteBinding(a: RemoteOpenProjectBinding, b: RemoteOpenProjectBinding): boolean {
  return a.key === b.key || (a.targetId === b.targetId && a.projectId === b.projectId);
}

function defaultTabId(tab: UpdateWorkspaceTab): string {
  if (tab.kind === "local") return tab.id ?? tab.rootPath;
  if (tab.kind === "remote") return tab.id ?? tab.binding.key;
  return tab.id;
}

function defaultTabDisplayName(tab: UpdateWorkspaceTab): string {
  if (tab.kind === "local") return tab.displayName ?? (path.basename(tab.rootPath) || tab.rootPath);
  if (tab.kind === "remote") return tab.displayName ?? tab.binding.displayName;
  return tab.displayName;
}

function buildRepositoryTabsFromWorkspaceTabs(
  tabs: readonly UpdateWorkspaceTab[],
  activeTabIndex: number | null,
): SavedWindowRepositoryTabs | null {
  if (tabs.length === 0) return null;
  const savedTabs: SavedRepositoryTab[] = [];
  const seenIds = new Set<string>();
  let activeId: string | null = null;
  for (let i = 0; i < tabs.length && savedTabs.length < MAX_SAVED_REPOSITORY_TABS; i++) {
    const tab = tabs[i]!;
    let id = defaultTabId(tab);
    if (seenIds.has(id)) {
      id = tab.kind === "local"
        ? `local:${tab.rootPath}`
        : tab.kind === "remote"
          ? tab.binding.key
          : `${tab.id}:${i}`;
    }
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const displayName = defaultTabDisplayName(tab);
    if (tab.kind === "local") {
      savedTabs.push({ id, displayName, copy: { kind: "local", rootPath: tab.rootPath } });
    } else if (tab.kind === "remote") {
      savedTabs.push({ id, displayName, copy: { kind: "remote", binding: { ...tab.binding, iconDataUrl: null } } });
    } else {
      savedTabs.push({ id, displayName, copy: null });
    }
    if (activeTabIndex === i) activeId = id;
  }
  return savedTabs.length > 0 ? { tabs: savedTabs, activeId } : null;
}

/** The saved tabs with one local folder in front, added at the end when it has no tab yet. */
export function repositoryTabsWithFolderInFront(
  saved: SavedWindowRepositoryTabs | null,
  rootPath: string,
): SavedWindowRepositoryTabs {
  const tabs = saved?.tabs ?? [];
  const open = tabs.find((tab) => tab.copy?.kind === "local" && pathsEqual(tab.copy.rootPath, rootPath));
  if (open) return { tabs, activeId: open.id };
  const id = `local:${rootPath}`;
  const added: SavedRepositoryTab = { id, displayName: path.basename(rootPath) || rootPath, copy: { kind: "local", rootPath } };
  return { tabs: [...tabs, added], activeId: id };
}

/**
 * Captures one live desktop window's bounds, ordered tabs (local + remote/SSH +
 * cloud), and active tab for restart continuity across updates.
 */
export function buildUpdateWorkspaceWindowSnapshot(args: {
  windowState: MainWindowState | null;
  focused: boolean;
  repositoryTabs: SavedWindowRepositoryTabs | null | undefined;
  localTabRoots: readonly string[];
  activeLocalRoot: string | null;
  activeRemoteBinding: RemoteOpenProjectBinding | null;
  normalizeProjectPath: (value: string) => string;
  sanitizeRemoteBinding?: (value: unknown) => RemoteOpenProjectBinding | null;
}): UpdateWorkspaceWindowState {
  const parseRemote = args.sanitizeRemoteBinding ?? defaultParseRemoteBinding;
  const tabs: UpdateWorkspaceTab[] = [];

  const pushLocal = (rawRoot: string, meta?: { id?: string; displayName?: string }): void => {
    if (tabs.length >= MAX_SAVED_REPOSITORY_TABS) return;
    const rootPath = args.normalizeProjectPath(rawRoot);
    if (!rootPath) return;
    if (tabs.some((existing) => existing.kind === "local" && pathsEqual(existing.rootPath, rootPath))) return;
    tabs.push({
      kind: "local",
      rootPath,
      ...(meta?.id ? { id: meta.id } : {}),
      ...(meta?.displayName ? { displayName: meta.displayName } : {}),
    });
  };

  const pushRemote = (rawBinding: unknown, meta?: { id?: string; displayName?: string }): void => {
    if (tabs.length >= MAX_SAVED_REPOSITORY_TABS) return;
    const binding = parseRemote(rawBinding);
    if (!binding) return;
    const stripped: RemoteOpenProjectBinding = { ...binding, iconDataUrl: null };
    if (tabs.some((existing) => existing.kind === "remote" && sameRemoteBinding(existing.binding, stripped))) return;
    tabs.push({
      kind: "remote",
      binding: stripped,
      ...(meta?.id ? { id: meta.id } : {}),
      ...(meta?.displayName ? { displayName: meta.displayName } : {}),
    });
  };

  const pushCloud = (id: string, displayName: string): void => {
    if (tabs.length >= MAX_SAVED_REPOSITORY_TABS) return;
    const cleanId = cleanText(id);
    if (!cleanId) return;
    if (tabs.some((existing) => existing.kind === "cloud" && existing.id === cleanId)) return;
    tabs.push({ kind: "cloud", id: cleanId, displayName: cleanText(displayName) ?? cleanId });
  };

  if (args.repositoryTabs && Array.isArray(args.repositoryTabs.tabs)) {
    for (const tab of args.repositoryTabs.tabs) {
      if (tab.copy?.kind === "local") {
        pushLocal(tab.copy.rootPath, { id: tab.id, displayName: tab.displayName });
      } else if (tab.copy?.kind === "remote") {
        pushRemote(tab.copy.binding, { id: tab.id, displayName: tab.displayName });
      } else if (tab.copy === null) {
        pushCloud(tab.id, tab.displayName);
      }
    }
  }

  for (const root of args.localTabRoots) {
    if (typeof root === "string") pushLocal(root);
  }
  const normalizedActiveLocal = args.activeLocalRoot ? args.normalizeProjectPath(args.activeLocalRoot) : "";
  if (normalizedActiveLocal) pushLocal(normalizedActiveLocal);

  const sanitizedActiveRemote = args.activeRemoteBinding ? parseRemote(args.activeRemoteBinding) : null;
  if (sanitizedActiveRemote) pushRemote(sanitizedActiveRemote);

  let activeTabIndex: number | null = null;
  if (args.repositoryTabs != null) {
    // Honor the renderer's canonical active selection when present — including
    // an explicit `activeId: null` when the user opened Home/New Tab while the
    // previous project remained bound in main.
    if (args.repositoryTabs.activeId != null) {
      const byId = tabs.findIndex((entry) => entry.id === args.repositoryTabs!.activeId);
      if (byId >= 0) {
        activeTabIndex = byId;
      } else if (sanitizedActiveRemote) {
        const idx = tabs.findIndex(
          (entry) => entry.kind === "remote" && sameRemoteBinding(entry.binding, sanitizedActiveRemote),
        );
        if (idx >= 0) activeTabIndex = idx;
      } else if (normalizedActiveLocal) {
        const idx = tabs.findIndex(
          (entry) => entry.kind === "local" && pathsEqual(entry.rootPath, normalizedActiveLocal),
        );
        if (idx >= 0) activeTabIndex = idx;
      }
    }
  } else if (sanitizedActiveRemote) {
    const idx = tabs.findIndex(
      (entry) => entry.kind === "remote" && sameRemoteBinding(entry.binding, sanitizedActiveRemote),
    );
    if (idx >= 0) activeTabIndex = idx;
  } else if (normalizedActiveLocal) {
    const idx = tabs.findIndex(
      (entry) => entry.kind === "local" && pathsEqual(entry.rootPath, normalizedActiveLocal),
    );
    if (idx >= 0) activeTabIndex = idx;
  }

  const repositoryTabs = buildRepositoryTabsFromWorkspaceTabs(tabs, activeTabIndex);
  const windowState = parseMainWindowState(args.windowState);

  return {
    ...(windowState ? { windowState } : {}),
    tabs,
    activeTabIndex,
    ...(args.focused ? { focused: true } : {}),
    ...(repositoryTabs ? { repositoryTabs } : {}),
  };
}

/**
 * Open windows and project tabs (local + remote/SSH) to put back after an
 * update relaunch.
 * - An explicit launch (env root, or a project the OS handed the app) wins.
 * - A normal launch leaves the snapshot unread.
 * - Handles both the multi-window/remote-aware `windows` snapshot and legacy
 *   `localRoots`-only payloads written by older builds.
 */
export function selectUpdateWorkspaceRestore(args: {
  restoreRequested: boolean;
  explicitLaunch: boolean;
  saved: UpdateWorkspaceState | null | undefined;
  normalizeProjectPath: (value: string) => string;
  isLikelyRepoRoot: (value: string) => boolean;
  parseRemoteBinding?: (value: unknown) => RemoteOpenProjectBinding | null;
  onParseWarning?: (reason: string, detail?: string) => void;
}): UpdateWorkspaceRestore {
  if (!args.restoreRequested || args.explicitLaunch) {
    return { localRoots: [], activeLocalRoot: null, windows: [] };
  }
  const parseRemote = args.parseRemoteBinding ?? defaultParseRemoteBinding;

  const rawWindows = args.saved?.windows;
  if (Array.isArray(rawWindows) && rawWindows.length > 0) {
    const parsedWindows: RestoredUpdateWorkspaceWindow[] = [];
    const allLocalRoots: string[] = [];

    for (const rawWin of rawWindows) {
      if (parsedWindows.length >= MAX_RESTORED_UPDATE_WINDOWS) break;
      if (!rawWin || typeof rawWin !== "object" || Array.isArray(rawWin)) {
        args.onParseWarning?.("malformed_window_entry");
        continue;
      }
      const winRecord = rawWin as Record<string, unknown>;
      const windowState = parseMainWindowState(winRecord.windowState);
      const rawTabs = Array.isArray(winRecord.tabs) ? winRecord.tabs : [];
      const rawActiveIdx =
        typeof winRecord.activeTabIndex === "number"
        && Number.isInteger(winRecord.activeTabIndex)
        && winRecord.activeTabIndex >= 0
        && winRecord.activeTabIndex < rawTabs.length
          ? winRecord.activeTabIndex
          : null;

      const tabs: UpdateWorkspaceTab[] = [];
      const windowLocalRoots: string[] = [];
      let activeTabIndex: number | null = null;

      for (let i = 0; i < rawTabs.length && tabs.length < MAX_SAVED_REPOSITORY_TABS; i++) {
        const entry = rawTabs[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          args.onParseWarning?.("malformed_tab_entry");
          continue;
        }
        const tab = entry as Record<string, unknown>;
        const id = cleanText(tab.id) ?? undefined;
        const displayName = cleanText(tab.displayName) ?? undefined;

        if (tab.kind === "local") {
          if (typeof tab.rootPath !== "string") continue;
          const rootPath = args.normalizeProjectPath(tab.rootPath);
          // The tab in front stays even when its folder is missing (an unplugged
          // drive): its window says so. Another project never takes its place.
          if (!rootPath || (rawActiveIdx !== i && !args.isLikelyRepoRoot(rootPath))) continue;
          const existingIdx = tabs.findIndex(
            (existing) => existing.kind === "local" && pathsEqual(existing.rootPath, rootPath),
          );
          if (existingIdx >= 0) {
            if (rawActiveIdx === i) activeTabIndex = existingIdx;
            continue;
          }
          const idx = tabs.push({
            kind: "local",
            rootPath,
            ...(id ? { id } : {}),
            ...(displayName ? { displayName } : {}),
          }) - 1;
          windowLocalRoots.push(rootPath);
          if (!allLocalRoots.some((existing) => pathsEqual(existing, rootPath))) {
            allLocalRoots.push(rootPath);
          }
          if (rawActiveIdx === i) activeTabIndex = idx;
        } else if (tab.kind === "remote") {
          const binding = parseRemote(tab.binding);
          if (!binding) {
            args.onParseWarning?.("invalid_remote_binding");
            continue;
          }
          const stripped: RemoteOpenProjectBinding = { ...binding, iconDataUrl: null };
          const existingIdx = tabs.findIndex(
            (existing) => existing.kind === "remote" && sameRemoteBinding(existing.binding, stripped),
          );
          if (existingIdx >= 0) {
            if (rawActiveIdx === i) activeTabIndex = existingIdx;
            continue;
          }
          const idx = tabs.push({
            kind: "remote",
            binding: stripped,
            ...(id ? { id } : {}),
            ...(displayName ? { displayName } : {}),
          }) - 1;
          if (rawActiveIdx === i) activeTabIndex = idx;
        } else if (tab.kind === "cloud") {
          if (!id) continue;
          const existingIdx = tabs.findIndex((existing) => existing.kind === "cloud" && existing.id === id);
          if (existingIdx >= 0) {
            if (rawActiveIdx === i) activeTabIndex = existingIdx;
            continue;
          }
          const idx = tabs.push({ kind: "cloud", id, displayName: displayName ?? id }) - 1;
          if (rawActiveIdx === i) activeTabIndex = idx;
        }
      }

      // Drop a window whose tabs were ALL deleted/unparseable checkouts, while
      // keeping a genuine Home window (0 raw tabs with saved bounds).
      if (rawTabs.length > 0 && tabs.length === 0) continue;
      if (rawTabs.length === 0 && !windowState) continue;

      if (activeTabIndex == null && rawActiveIdx != null && tabs.length > 0) {
        activeTabIndex = 0;
      }

      const activeTab = activeTabIndex != null ? tabs[activeTabIndex] ?? null : null;
      const activeLocalRoot = activeTab?.kind === "local" ? activeTab.rootPath : null;
      const activeRemoteBinding = activeTab?.kind === "remote" ? activeTab.binding : null;
      const repositoryTabs = buildRepositoryTabsFromWorkspaceTabs(tabs, activeTabIndex);

      parsedWindows.push({
        windowState,
        tabs,
        localRoots: windowLocalRoots,
        activeLocalRoot,
        activeRemoteBinding,
        activeTabIndex,
        focused: winRecord.focused === true,
        repositoryTabs,
      });
    }

    if (parsedWindows.length > 0) {
      // Put the focused window at index 0 so it maps to `initialWindow` while
      // keeping the relative order of all remaining windows intact.
      const focusedIndex = parsedWindows.findIndex((entry) => entry.focused);
      const orderedWindows = focusedIndex > 0
        ? [
            parsedWindows[focusedIndex]!,
            ...parsedWindows.slice(0, focusedIndex),
            ...parsedWindows.slice(focusedIndex + 1),
          ]
        : parsedWindows;
      return {
        localRoots: allLocalRoots,
        activeLocalRoot: orderedWindows[0]?.activeLocalRoot ?? null,
        windows: orderedWindows,
      };
    }
  }

  // Legacy `localRoots`-only snapshot fallback (older builds or empty `windows`).
  const requestedActive = typeof args.saved?.activeLocalRoot === "string"
    ? args.normalizeProjectPath(args.saved.activeLocalRoot)
    : "";
  const localRoots: string[] = [];
  for (const entry of args.saved?.localRoots ?? []) {
    if (typeof entry !== "string") continue;
    const root = args.normalizeProjectPath(entry);
    if (!root || localRoots.some((existing) => pathsEqual(existing, root))) continue;
    if (!pathsEqual(root, requestedActive) && !args.isLikelyRepoRoot(root)) continue;
    localRoots.push(root);
  }
  const activeLocalRoot = localRoots.find((root) => pathsEqual(root, requestedActive))
    ?? localRoots[0]
    ?? null;
  const legacyTabs: UpdateWorkspaceTab[] = localRoots.map((rootPath) => ({ kind: "local", rootPath }));
  const activeTabIndex = activeLocalRoot
    ? localRoots.findIndex((root) => pathsEqual(root, activeLocalRoot))
    : null;
  const windows: RestoredUpdateWorkspaceWindow[] = localRoots.length > 0
    ? [
        {
          windowState: null,
          tabs: legacyTabs,
          localRoots,
          activeLocalRoot,
          activeRemoteBinding: null,
          activeTabIndex: activeTabIndex != null && activeTabIndex >= 0 ? activeTabIndex : 0,
          focused: true,
          repositoryTabs: null,
        },
      ]
    : [];
  return { localRoots, activeLocalRoot, windows };
}
