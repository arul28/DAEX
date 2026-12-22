import {
  cleanSessionTitle,
  createBatchYielder,
  cwdIsInScope,
  MAX_EXTERNAL_SESSION_LIMIT,
  normalizeExternalSessionLimit,
  normalizeProviderCwd,
  recordWithFile,
  sortDiscoveryRecords,
  type ExternalSessionDiscoveryArgs,
  type ExternalSessionDiscoveryRecord,
} from "./discoveryUtils";
import {
  listOpenCodeStoreSessions,
  openAdeOpenCodeStore,
  openUserOpenCodeStore,
  readOpenCodeSessionPreview,
  readOpenCodeV1UserMessageCount,
  type OpenCodeStoreHandle,
  type OpenCodeStoreSessionRow,
} from "./openCodeStore";

/**
 * ADE runs its own background prompts (terminal summaries, commit messages,
 * chat titles…) through OpenCode, titled `ADE <task>` by
 * the 1.x `providerTaskRunner.runOpenCodeTask`. They landed in the user's
 * OpenCode store and are never the user's work: on 2026-09-23 they were 155 of
 * 271 listed rows. Matched by the exact task names, so a user session titled
 * "ADE router …" still lists.
 */
const ADE_BACKGROUND_TASK_TITLES = new Set([
  // Current `AiFeatureKey` values.
  "narratives",
  "conflict_proposals",
  "terminal_summaries",
  "initial_context",
  "api_credentials",
  // Names older builds used.
  "commit_messages",
  "pr_descriptions",
  "session summary",
  "initial chat title",
]);

export function isAdeBackgroundTaskTitle(title: string | null | undefined): boolean {
  const match = /^ADE (.+)$/u.exec(title?.trim() ?? "");
  return Boolean(match && ADE_BACKGROUND_TASK_TITLES.has(match[1]!.trim().toLowerCase()));
}

export async function discoverOpenCodeSessions(
  args: ExternalSessionDiscoveryArgs = {},
): Promise<ExternalSessionDiscoveryRecord[]> {
  const limit = normalizeExternalSessionLimit(args.limit);
  const lookupId = args.sessionId?.trim() || null;
  const userStore = openUserOpenCodeStore(args);
  // ADE-launched terminals and chats run on ADE's managed server, so their
  // sessions never land in the user's own store. Only the import path opts in
  // to that store; every other caller keeps reading the user's sessions.
  const adeStore = args.includeAdeOwned ? openAdeOpenCodeStore(args) : null;
  // No store (OpenCode never ran here) or an unknown schema is an empty list,
  // not an error.
  if (!userStore && !adeStore) return [];
  if (args.scanStats) args.scanStats.filesRead += (userStore ? 1 : 0) + (adeStore ? 1 : 0);

  const yielder = createBatchYielder(args.scanStats);
  try {
    // ADE's own background rows and out-of-scope rows are dropped after the
    // query, so a scoped or plain list reads a wider window than it returns.
    const requestedLimit = lookupId
      ? 1
      : Math.min(MAX_EXTERNAL_SESSION_LIMIT, args.scopeRoots?.length ? Math.max(limit, 1000) : Math.max(limit * 4, 200));
    // DAEX's own chats (`metadata.adeSurface === "chat"`) live in the managed
    // store alongside OpenCode terminals. Exclude them before the SQL LIMIT so
    // they never fill the cap or appear as importable, except on an exact
    // `sessionId` lookup with `includeAdeOwned: true`.
    const excludeAdeChat = !(lookupId && args.includeAdeOwned);

    type TaggedRow = {
      row: OpenCodeStoreSessionRow;
      adeOwned: boolean;
      store: OpenCodeStoreHandle;
    };
    const readStore = (
      store: OpenCodeStoreHandle | null,
      adeOwned: boolean,
    ): TaggedRow[] => {
      if (!store) return [];
      try {
        const rows = listOpenCodeStoreSessions(store, {
          limit: requestedLimit,
          sessionId: lookupId,
          excludeAdeChat,
        }).map((row) => ({ row, adeOwned, store }));
        if (args.scanStats) args.scanStats.readable += 1;
        return rows;
      } catch (error) {
        if (args.scanStats) args.scanStats.unreadable += 1;
        // One malformed or mid-migration store must not take the healthy
        // store's rows with it (the service would show a false empty list).
        args.logger?.warn?.("external_sessions.opencode_store_query_failed", {
          adeOwned,
          error: error instanceof Error ? error.message : String(error),
        });
        return [];
      }
    };

    const userRows = readStore(userStore, false);
    const yAfterUser = yielder.maybeYield();
    if (yAfterUser) await yAfterUser;
    const adeRows = readStore(adeStore, true);
    const rows = [...userRows, ...adeRows];
    // The same id can exist in both stores after an older build copied a
    // session across. The newer row is the one the person last used; on a tie
    // ADE's own store wins.
    const byId = new Map<string, TaggedRow>();
    for (const entry of rows) {
      const existing = byId.get(entry.row.id);
      if (
        !existing
        || (entry.row.updatedAt ?? 0) > (existing.row.updatedAt ?? 0)
        || ((entry.row.updatedAt ?? 0) === (existing.row.updatedAt ?? 0) && entry.adeOwned)
      ) {
        byId.set(entry.row.id, entry);
      }
    }

    const filtered: TaggedRow[] = [];
    for (const entry of byId.values()) {
      const { row } = entry;
      const rowCwd = normalizeProviderCwd(row.directory);
      if (!cwdIsInScope(rowCwd, args.scopeRoots)) continue;
      if (isAdeBackgroundTaskTitle(row.title)) continue;
      filtered.push(entry);
    }
    filtered.sort((left, right) => (right.row.updatedAt ?? 0) - (left.row.updatedAt ?? 0));

    const records: ExternalSessionDiscoveryRecord[] = [];
    for (const entry of filtered.slice(0, limit)) {
      const y = yielder.maybeYield();
      if (y) await y;
      const { row, store } = entry;
      const rowCwd = normalizeProviderCwd(row.directory);
      const preview = readOpenCodeSessionPreview(store, row.id, row.sourceSchema);
      const messageCount = row.userMessageCount ?? (
        row.sourceSchema === "v1" ? readOpenCodeV1UserMessageCount(store, row.id) : null
      );
      records.push({
        ...recordWithFile({
          provider: "opencode",
          id: row.id,
          cwd: rowCwd,
          title: cleanSessionTitle(row.title),
          preview,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          messageCount,
          filePath: null,
          sourceMtimeMs: row.updatedAt,
        }),
        adeOwned: entry.adeOwned,
      });
    }
    return sortDiscoveryRecords(records, limit);
  } catch (error) {
    throw new Error(`OpenCode session discovery failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    yielder.finish();
    userStore?.close();
    adeStore?.close();
  }
}
