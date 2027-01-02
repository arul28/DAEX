import type { FileChangeEvent, FileContent, FilesReadFileRangeResult, FilesWorkspace, WriteTextAtomicArgs } from "../../../shared/types";
import type { HarnessArtifactContent } from "../../../shared/harnessArtifactPaths";
import { expectedErrorKind, markExpected } from "../../../shared/expectedError";
import { AdeSyncError, type SupportedFileAction } from "../sync";
import { reportPersistenceFailure } from "../../lib/reportPersistenceFailure";
import type { AdapterInfra, AdeNamespace } from "./types";
import { stableCacheKey } from "./infra/cacheKey";
import { createCoalescingReadCache } from "./infra/coalescingReadCache";
import { diffFileCommandArgs, fileContentFromBlob, requestFileBlob } from "./infra/fileBlob";
import { FILE_DELETE_TIMEOUT_MS } from "../../../shared/removeTreeTimeouts";
import { assertWebRuntimePinRoutable, type RuntimePinArg } from "./runtimePinGuard";

export function createFilesNamespace(infra: AdapterInfra): AdeNamespace<"files"> {
  const { client, events, state } = infra;
  const knownWorkspaceIdsByProject = new Map<string, Set<string>>();
  const HOT_FILE_READ_TTL_MS = 3_000;
  // Web `watchChanges` is a no-op, so external edits on the host do not push
  // per-file invalidations to the browser. Use pure in-flight deduplication
  // (0 ms post-resolution TTL) for search reads so overlapping equivalent
  // queries share one request without serving stale results after edits.
  const IN_FLIGHT_SEARCH_DEDUP_TTL_MS = 0;
  const SEARCH_CACHE_MAX_ENTRIES = 64;
  const readCache = createCoalescingReadCache(HOT_FILE_READ_TTL_MS);
  const searchCache = createCoalescingReadCache(IN_FLIGHT_SEARCH_DEDUP_TTL_MS, { maxEntries: SEARCH_CACHE_MAX_ENTRIES });
  const inFlightQuickOpenRefreshes = new Map<string, number>();
  const KEY_SEPARATOR = "\u0000";

  function clearReadCache(): void {
    readCache.clear();
    searchCache.clear();
  }

  function evictQuickOpenCache(workspaceId: string): void {
    searchCache.invalidate((key) => {
      const parsed = parsedReadCacheKey(key);
      return !parsed || (parsed.action === "quickOpen" && (!workspaceId || parsed.workspaceId === workspaceId));
    });
  }

  function hasInFlightQuickOpenRefresh(workspaceId: string): boolean {
    if ((inFlightQuickOpenRefreshes.get("") ?? 0) > 0) return true;
    return workspaceId ? (inFlightQuickOpenRefreshes.get(workspaceId) ?? 0) > 0 : inFlightQuickOpenRefreshes.size > 0;
  }

  function projectScopeKey(): string {
    const projectId = state.getProjectId();
    if (projectId) return `id:${projectId}`;
    const rootPath = state.getProject()?.rootPath;
    if (rootPath) return `root:${rootPath}`;
    return "missing-project";
  }

  let projectEpoch = 0;
  let currentProjectKey = projectScopeKey();

  function advanceProjectBoundary(): void {
    projectEpoch += 1;
    currentProjectKey = projectScopeKey();
    clearReadCache();
  }

  function isClientTemporarilyUnavailable(): boolean {
    const status = typeof client.getStatus === "function" ? client.getStatus() : null;
    if (!status) return false;
    return status.readiness === "disconnected"
      || status.readiness === "restoring"
      || status.state === "disconnected"
      || status.state === "reconnecting";
  }

  // Read-cache keys carry their scope in dedicated segments so eviction can match
  // project/action/workspace/path exactly instead of substring-matching the
  // serialized args.
  function readCacheKey(action: string, args: Record<string, unknown>, scopeKey = projectScopeKey()): string {
    const scopePath = args.parentPath ?? args.path;
    return [
      scopeKey,
      action,
      stringField(args, "workspaceId"),
      typeof scopePath === "string" ? scopePath : "",
      stableCacheKey(args),
    ].join(KEY_SEPARATOR);
  }

  function parsedReadCacheKey(key: string): { action: string; workspaceId: string; path: string } | null {
    const parts = key.split(KEY_SEPARATOR);
    if (parts.length < 5) return null;
    return { action: parts[1]!, workspaceId: parts[2]!, path: parts[3]! };
  }

  /**
   * Drop only the cached listings a write can invalidate: the workspace roster
   * is unaffected by file writes, and a directory listing only changes when the
   * write lands at or under it. Clearing the whole cache made every save re-list
   * the tree and re-resolve workspaces on the next read.
   */
  function evictReadsForWrite(args: unknown, changedPaths: string[]): void {
    const record = asRecord(args);
    const workspaceId = stringField(record, "workspaceId");
    if (!workspaceId) {
      clearReadCache();
      return;
    }
    const changed = changedPaths.filter(Boolean);
    const parents = changed.map(parentDirectoryPath);
    readCache.invalidate((key) => {
      const parsed = parsedReadCacheKey(key);
      if (!parsed) return true;
      if (parsed.workspaceId !== workspaceId) return false;
      if (parsed.action === "listWorkspaces") return false;
      if (parsed.action === "listTreeChildren") {
        // Ancestor listings show the changed entry itself; descendant listings
        // are stale wholesale when a directory is renamed or removed.
        return parents.some((parent) => isAtOrUnder(parent, parsed.path))
          || changed.some((changedPath) => isAtOrUnder(parsed.path, changedPath));
      }
      return true;
    });
    searchCache.invalidate((key) => {
      const parsed = parsedReadCacheKey(key);
      return !parsed || parsed.workspaceId === workspaceId;
    });
  }

  function rememberWorkspaceId(workspaceId: string): void {
    if (!workspaceId) return;
    const projectKey = state.getProjectId() ?? "missing-project";
    const known = knownWorkspaceIdsByProject.get(projectKey) ?? new Set<string>();
    known.add(workspaceId);
    knownWorkspaceIdsByProject.set(projectKey, known);
  }

  // The host answers file_request with a structured `result`: an array/object for
  // listing/search/range actions, and a SyncFileBlob ONLY for readFile/readArtifact.
  // The sync client resolves requestFile() with that `result` directly, so return
  // it as-is. (The earlier code treated every result as a blob and JSON.parsed a
  // `content` field, which silently emptied listWorkspaces/listTree and crashed the
  // Files tab downstream on undefined paths.)
  async function requestResult<T>(
    action: SupportedFileAction,
    args: unknown,
    fallback: T,
    options: {
      cache?: boolean;
      surfaceErrors?: boolean;
      cacheStore?: ReturnType<typeof createCoalescingReadCache>;
      cacheArgs?: Record<string, unknown>;
    } = {},
  ): Promise<T> {
    const record = asRecord(args);
    const startedEpoch = projectEpoch;
    const projectId = state.getProjectId();
    const startedScopeKey = projectScopeKey();
    const cacheStore = options.cacheStore ?? readCache;
    const cacheKey = options.cache
      ? readCacheKey(action, options.cacheArgs ?? record, startedScopeKey)
      : null;

    const fetchResult = async (): Promise<T> => {
      const result = await client.requestFile(action, record as never, {
        projectId,
      });
      if (projectEpoch !== startedEpoch || projectScopeKey() !== startedScopeKey) {
        throw markExpected(
          new AdeSyncError(
            "The active project changed before the request completed.",
            "project_changed",
          ),
          "environment",
        );
      }
      return (result ?? fallback) as T;
    };

    try {
      return cacheKey
        ? await cacheStore.coalesce(cacheKey, fetchResult)
        : await fetchResult();
    } catch (error) {
      if (options.surfaceErrors) throw error;
      return fallback;
    }
  }

  // Write failures must reach the caller. Swallowing them let the Files
  // workbench mark a tab saved for bytes that never left the browser.
  async function requestVoid(
    action: SupportedFileAction,
    args: unknown,
    event?: FileChangeEvent,
    timeoutMs?: number,
  ): Promise<void> {
    try {
      await requestFileBlob(client, state, action, asRecord(args), timeoutMs);
    } catch (error) {
      // The editor retries transport drops and timeouts, but a project
      // switch ends the write. Peer replies always carry their payload.
      if (action === "writeText" && error instanceof AdeSyncError && error.details === undefined && error.code === "project_changed") {
        reportPersistenceFailure("web_file_save", "outcome_unknown");
      }
      throw error;
    }
    evictReadsForWrite(args, event ? [event.path, event.oldPath ?? ""] : []);
    if (event) events.emit("filesChanged", event);
  }

  infra.addDispose(
    events.on("projectBoundary", () => {
      advanceProjectBoundary();
    })
  );

  infra.addDispose(
    events.on("projectChanged", () => {
      if (projectScopeKey() !== currentProjectKey) advanceProjectBoundary();
    })
  );

  if (typeof client.onActiveProjectChanged === "function") {
    infra.addDispose(
      client.onActiveProjectChanged(() => {
        if (projectScopeKey() !== currentProjectKey) advanceProjectBoundary();
      })
    );
  }

  infra.addDispose(
    events.on("filesInvalidated", (event) => {
      clearReadCache();
      const projectKey = state.getProjectId() ?? "missing-project";
      const workspaceIds = knownWorkspaceIdsByProject.get(projectKey) ?? new Set(["*"]);
      for (const workspaceId of workspaceIds) {
        events.emit("filesChanged", {
          workspaceId,
          type: "modified",
          path: "",
          ts: event.at,
        });
      }
    })
  );

  // Every pinned member of the Electron `files.*` contract routes through this:
  // the web adapter speaks to one machine, so a pin naming another must fail
  // loudly instead of reading or writing the wrong machine's files.
  function guardPin(operation: string, pin: RuntimePinArg): void {
    assertWebRuntimePinRoutable(`files.${operation}`, pin, infra);
  }

  const files: Record<string, unknown> = {
    writeTextAtomic: async (args: WriteTextAtomicArgs, pin?: RuntimePinArg) => {
      guardPin("writeTextAtomic", pin);
      try {
        await infra.commands.call("files.writeTextAtomic", diffFileCommandArgs(args), { idempotent: false });
      } catch (error) {
        // Only local timers, handoffs and lost replies. Reconnecting does
        // not retry a diff save. Peer errors carry a payload and no local
        // network mark, even when their codes match.
        if (error instanceof AdeSyncError) {
          if (error.details === undefined && error.code === "timeout") reportPersistenceFailure("web_diff_save", "timeout");
          if ((error.details === undefined && error.code === "project_changed")
            || (error.code === "connection_lost_outcome_unknown" && expectedErrorKind(error) === "network")) {
            reportPersistenceFailure("web_diff_save", "outcome_unknown");
          }
        }
        throw error;
      }
      const workspaceFile = { workspaceId: args.laneId, path: args.path };
      evictReadsForWrite(workspaceFile, [args.path]);
      events.emit("filesChanged", changeEvent(workspaceFile, "modified"));
    },
    listWorkspaces: async (args?: unknown, pin?: RuntimePinArg) => {
      guardPin("listWorkspaces", pin);
      const workspaces = await requestResult<FilesWorkspace[]>(
        "listWorkspaces",
        args,
        [],
        { cache: true, surfaceErrors: true },
      );
      for (const workspace of workspaces) rememberWorkspaceId(workspace.id);
      return workspaces;
    },
    listTree: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("listTree", pin);
      rememberWorkspaceId(stringField(asRecord(args), "workspaceId"));
      return await requestResult("listTree", args, [], { cache: true, surfaceErrors: true });
    },
    listTreeChildren: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("listTreeChildren", pin);
      rememberWorkspaceId(stringField(asRecord(args), "workspaceId"));
      return await requestResult("listTreeChildren", args, {
        parentPath: stringField(asRecord(args), "parentPath"),
        children: [],
        offset: numberField(asRecord(args), "offset") ?? 0,
        limit: numberField(asRecord(args), "limit") ?? 500,
        total: 0,
        nextOffset: null,
      }, { cache: true, surfaceErrors: true });
    },
    refreshGitDecorations: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("refreshGitDecorations", pin);
      const result = await requestResult("refreshGitDecorations", args, {
        workspaceId: stringField(asRecord(args), "workspaceId"),
        files: [],
        directories: [],
      });
      events.emit("filesGitStatus", result);
      return result;
    },
    openExternalPath: async (args: unknown) => ({
      workspace: stringField(asRecord(args), "workspaceId"),
      openPath: stringField(asRecord(args), "path"),
      pathType: "file",
      ok: false,
      error: "unsupported",
    }),
    // Rejects on a transport failure, exactly as the desktop host's `readFile`
    // does. Answering a dropped relay call with empty content made a failure
    // indistinguishable from a genuinely empty file: callers cached the "" and
    // rendered a blank editor over a file that was fine on disk.
    readFile: async (args: unknown, pin?: RuntimePinArg): Promise<FileContent> => {
      guardPin("readFile", pin);
      return fileContentFromBlob(await requestFileBlob(client, state, "readFile", asRecord(args)));
    },
    readFileRange: async (args: unknown, pin?: RuntimePinArg): Promise<FilesReadFileRangeResult> => {
      guardPin("readFileRange", pin);
      const record = asRecord(args);
      return await requestResult(
        "readFileRange",
        args,
        {
          path: stringField(record, "path"),
          encoding: "utf-8",
          content: "",
          rangeStart: numberField(record, "offset") ?? 0,
          rangeEnd: numberField(record, "offset") ?? 0,
          nextOffset: null,
          totalSize: 0,
          eof: true,
        },
        // Surface transport errors so streamed previews and downloads never silently truncate.
        { surfaceErrors: true },
      );
    },
    readHarnessArtifact: async (args: unknown, pin?: RuntimePinArg): Promise<HarnessArtifactContent> => {
      guardPin("readHarnessArtifact", pin);
      return await requestResult<HarnessArtifactContent>("readHarnessArtifact", args, undefined as never, { surfaceErrors: true });
    },
    gitBlame: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("gitBlame", pin);
      return await requestResult("gitBlame", args, { path: stringField(asRecord(args), "path"), lines: [] });
    },
    writeText: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("writeText", pin);
      await requestVoid("writeText", args, changeEvent(args, "modified"));
    },
    createFile: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("createFile", pin);
      await requestVoid("createFile", args, changeEvent(args, "created"));
    },
    createDirectory: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("createDirectory", pin);
      await requestVoid("createDirectory", args, changeEvent(args, "created"));
    },
    rename: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("rename", pin);
      const record = asRecord(args);
      await requestVoid("rename", args, {
        workspaceId: stringField(record, "workspaceId"),
        type: "renamed",
        path: stringField(record, "newPath"),
        oldPath: stringField(record, "oldPath"),
        ts: new Date().toISOString(),
        origin: "self",
      });
    },
    delete: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("delete", pin);
      await requestVoid("deletePath", args, changeEvent(args, "deleted"), FILE_DELETE_TIMEOUT_MS);
    },
    watchChanges: async (_args?: unknown, pin?: RuntimePinArg) => {
      guardPin("watchChanges", pin);
      return undefined;
    },
    stopWatching: async (_args?: unknown, pin?: RuntimePinArg) => {
      guardPin("stopWatching", pin);
      return undefined;
    },
    quickOpen: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("quickOpen", pin);
      const record = asRecord(args);
      const workspaceId = stringField(record, "workspaceId");
      rememberWorkspaceId(workspaceId);
      const refreshIndex = record.refreshIndex === true;
      if (refreshIndex) {
        evictQuickOpenCache(workspaceId);
        inFlightQuickOpenRefreshes.set(workspaceId, (inFlightQuickOpenRefreshes.get(workspaceId) ?? 0) + 1);
        try {
          return await requestResult("quickOpen", args, [], {
            cache: false,
            cacheStore: searchCache,
            cacheArgs: normalizedQuickOpenCacheArgs(record),
            surfaceErrors: true,
          });
        } finally {
          const remaining = (inFlightQuickOpenRefreshes.get(workspaceId) ?? 1) - 1;
          if (remaining > 0) inFlightQuickOpenRefreshes.set(workspaceId, remaining);
          else inFlightQuickOpenRefreshes.delete(workspaceId);
          evictQuickOpenCache(workspaceId);
        }
      }
      return await requestResult("quickOpen", args, [], {
        cache: !hasInFlightQuickOpenRefresh(workspaceId) && !isClientTemporarilyUnavailable(),
        cacheStore: searchCache,
        cacheArgs: normalizedQuickOpenCacheArgs(record),
        surfaceErrors: true,
      });
    },
    searchText: async (args: unknown, pin?: RuntimePinArg) => {
      guardPin("searchText", pin);
      const record = asRecord(args);
      rememberWorkspaceId(stringField(record, "workspaceId"));
      return await requestResult("searchText", args, [], {
        cache: !isClientTemporarilyUnavailable(),
        cacheStore: searchCache,
        cacheArgs: normalizedSearchTextCacheArgs(record),
        surfaceErrors: true,
      });
    },
    onChange: (listener: (event: unknown) => void) => events.on("filesChanged", listener as never),
  };
  return files as AdeNamespace<"files">;
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === "object" ? (args as Record<string, unknown>) : {};
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function changeEvent(args: unknown, type: FileChangeEvent["type"]): FileChangeEvent {
  const record = asRecord(args);
  return {
    workspaceId: stringField(record, "workspaceId"),
    type,
    path: stringField(record, "path"),
    ts: new Date().toISOString(),
    origin: "self",
  };
}

/** `""` for a root-level entry, otherwise the containing directory. */
function parentDirectoryPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "" : normalized.slice(0, index);
}

function normalizedQuickOpenCacheArgs(record: Record<string, unknown>): Record<string, unknown> {
  const rawLimit = numberField(record, "limit");
  const limit = rawLimit != null ? Math.max(1, Math.min(500, rawLimit)) : 120;
  return {
    ...record,
    workspaceId: stringField(record, "workspaceId"),
    query: stringField(record, "query").trim(),
    limit,
    includeIgnored: Boolean(record.includeIgnored),
    allowComposerPrefixFallback: Boolean(record.allowComposerPrefixFallback),
    includeDirectories: Boolean(record.includeDirectories),
    refuseIgnored: Boolean(record.refuseIgnored),
    refreshIndex: false,
  };
}

function normalizedSearchTextCacheArgs(record: Record<string, unknown>): Record<string, unknown> {
  const rawLimit = numberField(record, "limit");
  const limit = rawLimit != null ? Math.max(1, Math.min(5000, rawLimit)) : 250;
  return {
    ...record,
    workspaceId: stringField(record, "workspaceId"),
    query: stringField(record, "query").trim(),
    limit,
    includeIgnored: Boolean(record.includeIgnored),
    refuseIgnored: Boolean(record.refuseIgnored),
  };
}

function isAtOrUnder(path: string, directory: string): boolean {
  if (!directory) return true;
  return path === directory || path.startsWith(`${directory}/`);
}
