import fs from "node:fs";
import path from "node:path";
import type { FileChangeEvent } from "../../../shared/types";
import { watchTree, type TreeWatcher, type TreeWatcherEvent, type TreeWatcherOptions } from "../shared/treeWatcher";
import { pathKey } from "../shared/pathCompare";
import { normalizeNativeRelative } from "../shared/utils";
import { ADE_DIR_NAME_PATTERN, isUnderAdeDirRelative, withCurrentAdeDirName } from "../../../shared/adeDirNames";
import { isVolatileAdeRuntimePath } from "../../../shared/adeLayout";

type WatchCallback = (event: FileChangeEvent) => void;

type WatchSubscription = {
  subKey: string;
  watcherKey: string | null;
  watcher: ManagedWatcher | null;
  workspaceId: string;
  senderId: number;
  rootPath: string;
  callback: WatchCallback;
  includeIgnored: boolean;
  defaultRefCount: number;
  includeIgnoredRefCount: number;
};

type ManagedWatcher = {
  watcherKey: string;
  rootPath: string;
  includeIgnored: boolean;
  watcher: TreeWatcher;
  subscribers: Set<WatchSubscription>;
  active: boolean;
  ready: boolean;
  closeAfterReady: boolean;
  closing: boolean;
};

const EVENT_DEBOUNCE_MS = 140;
const EVENT_MAX_WAIT_MS = 600;
const BURST_COLLAPSE_THRESHOLD = 24;
const IDLE_WATCHER_CLOSE_MS = 15_000;
const BUILD_ARTIFACT_DIR_PATTERN =
  /(^|[/\\])(DerivedData|target|\.next|\.nuxt|\.turbo|\.parcel-cache|\.pytest_cache|__pycache__|\.venv|Pods|coverage)($|[/\\])/;
function isVolatileAdePath(relPath: string): boolean {
  return isVolatileAdeRuntimePath(relPath, "watcher");
}

/** `isVolatileAdePath` at any depth: a nested project's data folder counts too. */
function isVolatileAdePathAtAnyDepth(rawRelPath: string): boolean {
  const relPath = withCurrentAdeDirName(rawRelPath);
  if (isVolatileAdePath(relPath)) return true;
  const marker = "/.daex/";
  let index = relPath.indexOf(marker);
  while (index >= 0) {
    if (isVolatileAdePath(relPath.slice(index + 1))) return true;
    index = relPath.indexOf(marker, index + marker.length);
  }
  return false;
}

function mapEventType(kind: "add" | "change" | "unlink" | "addDir" | "unlinkDir"): FileChangeEvent["type"] {
  if (kind === "add" || kind === "addDir") return "created";
  if (kind === "unlink" || kind === "unlinkDir") return "deleted";
  return "modified";
}

type PendingBatch = {
  timer: NodeJS.Timeout;
  firstQueuedAt: number;
  eventsByPath: Map<string, TreeWatcherEvent>;
};

export function createFileWatcherService() {
  const subscriptions = new Map<string, WatchSubscription>();
  /** Shared OS tree watchers multiplexed by `(rootPath, includeIgnored)` across windows. */
  const sharedWatchers = new Map<string, ManagedWatcher>();
  const pendingBySub = new Map<string, PendingBatch>();
  const pendingCloseBySub = new Map<string, NodeJS.Timeout>();
  const pendingCloseByWatcher = new Map<string, NodeJS.Timeout>();

  const makeWatcherKey = (rootPath: string, includeIgnored: boolean): string => {
    const absolute = path.resolve(rootPath);
    let canonical = absolute;
    try {
      canonical = fs.realpathSync.native(absolute);
    } catch {
      // Keep resolved path when realpath fails.
    }
    // On POSIX (including case-sensitive macOS volumes), `realpathSync.native`
    // resolves symlinks and canonical case on case-insensitive APFS without
    // collapsing distinct case-sensitive folders like `/repos/App` vs `/repos/app`.
    const folderIdentity = process.platform === "win32" ? pathKey(canonical) : canonical;
    return `${folderIdentity}::${includeIgnored ? "all" : "default"}`;
  };

  const clearPending = (key: string): void => {
    const pending = pendingBySub.get(key);
    if (pending) {
      clearTimeout(pending.timer);
      pendingBySub.delete(key);
    }
  };

  const clearPendingClose = (key: string): void => {
    const timeout = pendingCloseBySub.get(key);
    if (!timeout) return;
    clearTimeout(timeout);
    pendingCloseBySub.delete(key);
  };

  const clearPendingWatcherClose = (watcherKey: string): void => {
    const timeout = pendingCloseByWatcher.get(watcherKey);
    if (!timeout) return;
    clearTimeout(timeout);
    pendingCloseByWatcher.delete(watcherKey);
  };

  const closeManagedWatcher = (managed: ManagedWatcher | null): void => {
    if (!managed || managed.closing) return;
    managed.active = false;
    clearPendingWatcherClose(managed.watcherKey);
    if (sharedWatchers.get(managed.watcherKey) === managed) {
      sharedWatchers.delete(managed.watcherKey);
    }

    if (!managed.ready) {
      // Close once the first scan is done, so a close never races the scan.
      managed.closeAfterReady = true;
      return;
    }

    managed.closing = true;
    void managed.watcher.close().catch(() => {
      // ignore close errors
    });
  };

  const detachWatcher = (subscription: WatchSubscription | undefined, immediate = false): void => {
    if (!subscription?.watcher) return;
    const managed = subscription.watcher;
    subscription.watcher = null;
    subscription.watcherKey = null;
    managed.subscribers.delete(subscription);
    if (managed.subscribers.size > 0) return;
    if (immediate) {
      closeManagedWatcher(managed);
      return;
    }
    clearPendingWatcherClose(managed.watcherKey);
    const timeout = setTimeout(() => {
      pendingCloseByWatcher.delete(managed.watcherKey);
      if (managed.subscribers.size > 0) return;
      closeManagedWatcher(managed);
    }, IDLE_WATCHER_CLOSE_MS);
    timeout.unref?.();
    pendingCloseByWatcher.set(managed.watcherKey, timeout);
  };

  const scheduleIdleClose = (key: string, subscription: WatchSubscription): void => {
    clearPendingClose(key);
    const timeout = setTimeout(() => {
      pendingCloseBySub.delete(key);
      const current = subscriptions.get(key);
      if (!current) return;
      if (current.defaultRefCount > 0 || current.includeIgnoredRefCount > 0) return;
      clearPending(key);
      subscriptions.delete(key);
      detachWatcher(subscription, true);
    }, IDLE_WATCHER_CLOSE_MS);
    timeout.unref?.();
    pendingCloseBySub.set(key, timeout);
  };

  const ALWAYS_IGNORED_PATTERNS: RegExp[] = [
    /(^|[/\\])\.git($|[/\\])/,
    /(^|[/\\])node_modules($|[/\\])/,
  ];
  const DEFAULT_IGNORED_PATTERNS: RegExp[] = [
    ...ALWAYS_IGNORED_PATTERNS,
    new RegExp(String.raw`(^|[/\\])${ADE_DIR_NAME_PATTERN}($|[/\\])`),
  ];

  const ignoredPatternsFor = (rootPath: string, includeIgnored: boolean): TreeWatcherOptions["ignored"] => [
    ...(includeIgnored ? ALWAYS_IGNORED_PATTERNS : DEFAULT_IGNORED_PATTERNS),
    (candidatePath: string) => {
      const relPath = normalizeNativeRelative(path.relative(rootPath, candidatePath));
      if (!relPath || relPath.startsWith("../") || path.isAbsolute(relPath)) return false;
      // Match build-artifact folders on the workspace-relative path so a repo
      // cloned under an ancestor named `target` or `coverage` is never blinded.
      if (BUILD_ARTIFACT_DIR_PATTERN.test(relPath)) return true;
      return isVolatileAdePathAtAnyDepth(relPath);
    },
  ];

  const attachWatcher = (subscription: WatchSubscription): void => {
    const nextWatcherKey = makeWatcherKey(subscription.rootPath, subscription.includeIgnored);
    if (subscription.watcher && subscription.watcher.active && subscription.watcherKey === nextWatcherKey) {
      return;
    }
    detachWatcher(subscription);

    let managed = sharedWatchers.get(nextWatcherKey);
    if (managed && managed.active && !managed.closing) {
      clearPendingWatcherClose(nextWatcherKey);
      managed.subscribers.add(subscription);
      subscription.watcher = managed;
      subscription.watcherKey = nextWatcherKey;
      return;
    }

    const watcher = watchTree(subscription.rootPath, {
      awaitWriteFinish: {
        stabilityThreshold: 120,
        pollInterval: 50,
      },
      ignored: ignoredPatternsFor(subscription.rootPath, subscription.includeIgnored),
    });
    managed = {
      watcherKey: nextWatcherKey,
      rootPath: subscription.rootPath,
      includeIgnored: subscription.includeIgnored,
      watcher,
      subscribers: new Set([subscription]),
      active: true,
      ready: false,
      closeAfterReady: false,
      closing: false,
    };
    sharedWatchers.set(nextWatcherKey, managed);
    subscription.watcher = managed;
    subscription.watcherKey = nextWatcherKey;

    const currentManaged = managed;
    watcher.once("ready", () => {
      currentManaged.ready = true;
      if (!currentManaged.closeAfterReady) return;
      setImmediate(() => closeManagedWatcher(currentManaged));
    });

    const forward = (kind: TreeWatcherEvent, absPath: string) => {
      if (!currentManaged.active || currentManaged.subscribers.size === 0) return;
      const relRaw = path.relative(currentManaged.rootPath, absPath);
      const relPath = normalizeNativeRelative(relRaw);
      if (!relPath || relPath.startsWith(".git/") || relPath === ".git") return;
      if (BUILD_ARTIFACT_DIR_PATTERN.test(relPath)) return;
      if (!currentManaged.includeIgnored && isUnderAdeDirRelative(relPath)) return;
      if (isVolatileAdePath(relPath)) return;
      for (const subscriber of currentManaged.subscribers) {
        if (subscriber.watcher !== currentManaged) continue;
        enqueueBatched(subscriber.subKey, subscriber, kind, relPath);
      }
    };

    watcher.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EMFILE" || code === "ENFILE") {
        for (const subscriber of Array.from(currentManaged.subscribers)) {
          clearPending(subscriber.subKey);
          clearPendingClose(subscriber.subKey);
          subscriptions.delete(subscriber.subKey);
          subscriber.watcher = null;
          subscriber.watcherKey = null;
        }
        currentManaged.subscribers.clear();
        closeManagedWatcher(currentManaged);
      }
      // Other errors are non-fatal for the watcher; ignore silently
    });

    watcher.on("add", (absPath) => forward("add", absPath));
    watcher.on("change", (absPath) => forward("change", absPath));
    watcher.on("unlink", (absPath) => forward("unlink", absPath));
    watcher.on("addDir", (absPath) => forward("addDir", absPath));
    watcher.on("unlinkDir", (absPath) => forward("unlinkDir", absPath));
  };

  const stop = (workspaceId: string, senderId: number, includeIgnored = false): void => {
    const key = `${workspaceId}:${senderId}`;
    const current = subscriptions.get(key);
    if (!current) return;

    if (includeIgnored) {
      if (current.includeIgnoredRefCount <= 0) return;
      current.includeIgnoredRefCount -= 1;
    } else {
      if (current.defaultRefCount <= 0) return;
      current.defaultRefCount -= 1;
    }

    if (current.defaultRefCount === 0 && current.includeIgnoredRefCount === 0) {
      // Keep an idle watcher alive briefly so rapid route changes do not
      // thrash watcher setup/teardown on large repos.
      scheduleIdleClose(key, current);
      return;
    }

    clearPendingClose(key);
    const nextIncludeIgnored = current.includeIgnoredRefCount > 0;
    if (nextIncludeIgnored !== current.includeIgnored) {
      current.includeIgnored = nextIncludeIgnored;
      attachWatcher(current);
    }
  };

  const stopAllForSender = (senderId: number): void => {
    const toRemove: string[] = [];
    for (const [key, sub] of subscriptions) {
      if (sub.senderId !== senderId) continue;
      clearPendingClose(key);
      clearPending(key);
      detachWatcher(sub, true);
      toRemove.push(key);
    }
    for (const key of toRemove) {
      subscriptions.delete(key);
    }
  };

  const stopAllForWorkspace = (workspaceId: string): number => {
    const toRemove: string[] = [];
    for (const [key, sub] of subscriptions) {
      if (sub.workspaceId !== workspaceId) continue;
      clearPendingClose(key);
      clearPending(key);
      detachWatcher(sub, true);
      toRemove.push(key);
    }
    for (const key of toRemove) {
      subscriptions.delete(key);
    }
    return toRemove.length;
  };

  const countActiveForWorkspace = (workspaceId: string): number => {
    let count = 0;
    for (const sub of subscriptions.values()) {
      if (sub.workspaceId !== workspaceId) continue;
      if (sub.watcher) count += 1;
    }
    return count;
  };

  const flushBatch = (subKey: string, subscription: WatchSubscription): void => {
    const batch = pendingBySub.get(subKey);
    if (!batch) return;
    pendingBySub.delete(subKey);
    if (subscriptions.get(subKey) !== subscription) return;
    const ts = new Date().toISOString();
    // Collapse large bursts (e.g. git checkout, package install, build output)
    // into a single path-less workspace refresh instead of flooding IPC with
    // one message per file.
    if (batch.eventsByPath.size > BURST_COLLAPSE_THRESHOLD) {
      subscription.callback({
        workspaceId: subscription.workspaceId,
        type: "modified",
        path: "",
        ts,
      });
      return;
    }
    for (const [relPath, kind] of batch.eventsByPath) {
      subscription.callback({
        workspaceId: subscription.workspaceId,
        type: mapEventType(kind),
        path: relPath,
        ts,
      });
    }
  };

  const enqueueBatched = (
    subKey: string,
    subscription: WatchSubscription,
    kind: TreeWatcherEvent,
    relPath: string
  ): void => {
    const now = Date.now();
    const existing = pendingBySub.get(subKey);
    if (existing) {
      const prevKind = existing.eventsByPath.get(relPath);
      // Preserve a newly-created file as "add" when an immediate content write follows.
      if (!(prevKind === "add" && kind === "change")) {
        existing.eventsByPath.set(relPath, kind);
      }
      const remainingCap = EVENT_MAX_WAIT_MS - (now - existing.firstQueuedAt);
      if (remainingCap <= 0) {
        clearTimeout(existing.timer);
        flushBatch(subKey, subscription);
        return;
      }
      clearTimeout(existing.timer);
      existing.timer = setTimeout(
        () => flushBatch(subKey, subscription),
        Math.min(EVENT_DEBOUNCE_MS, remainingCap),
      );
      return;
    }
    const eventsByPath = new Map<string, TreeWatcherEvent>([[relPath, kind]]);
    const timer = setTimeout(() => flushBatch(subKey, subscription), EVENT_DEBOUNCE_MS);
    pendingBySub.set(subKey, { timer, firstQueuedAt: now, eventsByPath });
  };

  return {
    watch(
      args: { workspaceId: string; rootPath: string; senderId: number; includeIgnored?: boolean },
      callback: WatchCallback
    ): void {
      const key = `${args.workspaceId}:${args.senderId}`;
      const requestedIncludeIgnored = Boolean(args.includeIgnored);
      const current = subscriptions.get(key);
      if (current) {
        clearPendingClose(key);
        const rootPathChanged = current.rootPath !== args.rootPath;
        current.callback = callback;
        current.rootPath = args.rootPath;
        if (requestedIncludeIgnored) {
          current.includeIgnoredRefCount += 1;
        } else {
          current.defaultRefCount += 1;
        }
        const nextIncludeIgnored = current.includeIgnoredRefCount > 0;
        if (rootPathChanged || current.includeIgnored !== nextIncludeIgnored || !current.watcher) {
          current.includeIgnored = nextIncludeIgnored;
          attachWatcher(current);
        }
        return;
      }

      const subscription: WatchSubscription = {
        subKey: key,
        watcherKey: null,
        watcher: null,
        workspaceId: args.workspaceId,
        senderId: args.senderId,
        rootPath: args.rootPath,
        callback,
        includeIgnored: requestedIncludeIgnored,
        defaultRefCount: requestedIncludeIgnored ? 0 : 1,
        includeIgnoredRefCount: requestedIncludeIgnored ? 1 : 0
      };
      subscriptions.set(key, subscription);
      attachWatcher(subscription);
    },

    stop,

    stopAllForSender,

    stopAllForWorkspace,

    countActiveForWorkspace,

    disposeAll(): void {
      for (const key of pendingCloseBySub.keys()) {
        clearPendingClose(key);
      }
      for (const watcherKey of pendingCloseByWatcher.keys()) {
        clearPendingWatcherClose(watcherKey);
      }
      for (const entry of subscriptions.values()) {
        detachWatcher(entry, true);
      }
      subscriptions.clear();
      for (const managed of Array.from(sharedWatchers.values())) {
        closeManagedWatcher(managed);
      }
      sharedWatchers.clear();

      for (const pending of pendingBySub.values()) {
        clearTimeout(pending.timer);
      }
      pendingBySub.clear();
    }
  };
}
