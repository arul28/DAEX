# Universal Search

Desktop ⌘K searches open tabs, commands, settings and registered projects,
including projects with no open tab. Each machine looks up its own projects.
An index hit identifies a specific project and destination, such as a chat
message, a scrollback byte offset, a PR, a file line or a proof artifact.

The index is a **machine-local, disposable cache** at
`.ade/cache/search-index.db` (SQLite + FTS5): never inside `ade.db`, never
synced, rebuilt by deleting the file. Text is ingested on a debounced background
queue. The same `searchService` backs the ⌘K palette and `daex search` (`ade
search` still works) through the `search` action domain.

## Source file map

- `apps/desktop/src/main/services/search/searchService.ts` — the core: the
  debounced queue (one serialized `workChain`), per-source processors (chat,
  terminal, PR, PR sweep, lane git), cursors in the `sources` table,
  `startBackfill`, and `query` (FTS candidates + delegation + ranking + cursor
  paging). Hooks: `notifyChatEvent`, `notifyTerminalData`, `notifySessionChanged`,
  `notifyPrChanged`, `notifyLaneActivity`.
- `searchIndexDb.ts` — DDL (`docs`, `docs_fts`, `sources`, `meta`),
  `SEARCH_INDEX_SCHEMA_VERSION`, drop-and-recreate on mismatch or corruption,
  `openSearchIndexDbReadOnly`.
- `searchIndexQuery.ts` — the one FTS candidate query, shared by the live service
  and `querySearchIndexReadOnly`.
- `searchLanes.ts` matches the stored and displayed lane names for both live
  and closed projects. `searchSnippets.ts` builds bounded previews after ranking.
  `shared/searchTitleRank.ts` keeps the router and palette in the same order.
- `searchQueryParser.ts`, `searchRanking.ts`, `terminalChunking.ts`
  (newline-aligned, ANSI-stripped chunks keyed by byte offset;
  `sanitizeIndexedText`).
- `searchServiceWiring.ts` — `createProjectSearchService`, shared by desktop
  main and the brain (`apps/ade-cli/src/bootstrap.ts`).
- `apps/desktop/src/shared/types/search.ts` — the contract.
- `apps/desktop/src/main/services/adeActions/registry.ts` — the `search` domain
  (`query`, `indexStatus`, `rebuildIndex`; `rebuildIndex` is CTO-only).
- `apps/ade-cli/src/adeRpcServer.ts` — `scopeSearchAdeActionArgs` strips any
  caller `callerScope`.
- `apps/ade-cli/src/multiProjectRpcServer.ts` — the machine search policy (below).
- `apps/desktop/src/preload/preload.ts` — `window.ade.search`, runtime-only (no
  in-process fallback).
- Palette: `renderer/components/app/commandPaletteSearch.tsx`
  (`useUniversalSearch`, result rows, `withIndexedLaneName`), `CommandPalette.tsx`
  (`activateResult`); web adapter `renderer/webclient/adapter/search.ts`.
- CLI: `apps/ade-cli/src/cli.ts` (`buildSearchPlan`; exit 1 on no results, 2 on a
  usage error); skill `apps/desktop/resources/agent-skills/daex-search/SKILL.md`.

## Gotchas / fragile areas

- **Search runs on each machine, by pin.** Desktop asks main for one registered
  project per connected computer via `listSearchPins`. Local Home search uses
  a dedicated read-only action and works without a bound project. Offline and
  resting computers stay asleep. The hosted client searches online repository
  copies via `useOnlineCopyPins`. Files and Work use the responding copy directly.
  Screens that require the foreground copy switch to it before opening the result.
- **Hot-path enqueue stays cheap.** `notify*` hooks touch only the in-memory
  queue and timer; all IO is in the drain.
- **Schema changes mean drop-and-rebuild**: bump `SEARCH_INDEX_SCHEMA_VERSION`;
  never hand-migrate the cache.
- **Torn-tail rule.** Processors never consume an unterminated final line on an
  active file. A shrunk file reindexes the session. A `.gz` compaction is not a
  shrink: processors track `{ path, mtimeMs, compressedSize, metaHash,
  metaUpdatedAt }` in `sources.state` to skip unchanged archives via
  `fs.promises.stat`, and stream changed archives asynchronously with
  `readHistoryFileSize` / `openHistoryReadStream` so cursors survive without
  blocking the brain loop.
- **Branches come from the primary lane only**; commits are per lane (100
  recent).
- **PR documents use local rows only** (title, number, URL from `listAll()`);
  never call `getDetail` / `getComments` from indexing (GitHub quota).
- **Delegated sources are best effort** and skipped for filter-only queries.
- **Snippet markers** (`\u0001` / `\u0002`) work only because indexed text is
  sanitized; never index raw bytes.

## Key concepts

### Ingestion queue and cursors

`notify*` hooks enqueue a source with a per-kind debounce (chat 300 ms, terminal
1,200 ms, PR 500 ms, lane git 1,000 ms). Chat and terminal transcripts are read
incrementally from a byte cursor (4 MiB per pass); PR and lane-git docs are
rebuilt wholesale. `startBackfill` runs once after boot (10 s on desktop),
enqueues everything and drops docs of deleted sessions.

- A steer indexes once (`chat:<session>:steer:<steerId>`, first row wins);
  `queued` rows are not indexed.
- A chat's meta document carries the identifiers of its linked PRs (`#1237`,
  `owner/repo#1237`, URL, title). `prTermsByChatSession` is rebuilt on every PR
  index and sweep, and only chats whose terms changed reindex.

### Deterministic ranking

Titles rank by exact match, whole word, prefix and substring, followed by
body matches. Single-project and sparse searches use BM25 for body matches.
For common terms, the desktop palette takes a bounded set of recently indexed
matches and ranks by recency within each tier. A separate title lookup keeps
older exact matches in contention when the prefix fills the page. A direct
PR number like `#42` takes priority over transcripts that mention 42.

### Query syntax

Bare terms match as prefixes in any order. Use `"quoted phrases"` for an exact
phrase. Search understands `kind:`, `lane:<id-or-name>`, `session:<id>` and
`since:<7d|2026-06-01>`. An exact session lookup checks live metadata first.
Only an explicit `kind:linear` or `kind:issue` asks Linear over the network.
Ordinary desktop queries can match issues already linked to live lanes.

In the desktop palette, use `>` for commands, `kind:tab` for open tabs,
`kind:project` for projects, and `project:"My project" kind:pr checkout`
to restrict a search to a project name. The Type filter also offers files,
commits, branches, proof, automation, lanes, chats, terminals and issues.

### Machine search policy

The desktop sets `allProjects` on `search.query`. The machine router checks
the client and caller before widening scope. A regular CLI query still
searches the selected project and project-backed chats across the registry.
Personal chats stay outside this index. The CLI accepts `--kind automation`
for the selected project. Use `daex projects list` for the catalogue.

Desktop requests indexed results first and asks ready projects for live
results once typing settles. Each machine searches up to four ready projects
at once, preserving their order even when lookups finish out of order.
Index reads include chats, terminals, PRs,
commits and branches. Ready runtimes provide file paths and matching lines,
lane data, proof, automation rules and up to 50 recent runs. The background
queue caches up to 500 primary checkout paths, 200 proof records and automation
metadata for subsequent closed-project searches. Failed proof or automation
reads preserve the previous snapshot. File contents stay live.

For a closed project, including the preferred project on Home, the router
reads the existing search index and lane metadata without starting a runtime.
Missing indexes have no indexed hits. Unreadable or incompatible indexes
are reported in `projectsUnavailable`. Each hit carries `projectId`,
`projectName` and `projectRoot`. The router interleaves projects within
ranking tiers and bounds each page. The palette ignores stale responses and
preserves an explicit selection by destination when new sections appear.

### With no computer awake

With no computer online the palette makes no search call and matches only the
rows Work already holds (saved chats and copies, cloud lanes). On open it reads
the account lane index once (`useLaneMentions`) to name results that came with no
lane name.

### The ⌘K palette

`CommandPalette.tsx` and the tab picker use the same live tab model. The picker
appears when tabs overflow or another window has project tabs. It lists this window’s tabs first, separates windows with dividers and marks tabs
in other windows with an overlapping-windows icon. A check marks the active tab.
Enter switches to the matching copy across windows. ⌘Enter (Ctrl+Enter off macOS)
opens a separate window. For a project with no open copy, main opens a new
window. `main/services/search/windowSearch.ts` resolves the destination from
the registry, waits for a background tab to activate and checks the receiving
window and binding before handing over the hit. Reloading or closing a window
invalidates pending requests. `searchResultNavigation.ts` maps the hit to a
typed navigation target after hydration. Threads show the owner machine. With a chat on screen, **Find "…" in this chat** (`chat/chatFindPalette.ts`,
section `chatFind` in `commandPaletteSections.ts`) hands the words to that chat's
find bar. A selected lane adds **Open PR #N** (or a create-PR command) from the
same selector as the Lanes badge (`commandPaletteLanePr.ts`). Queries of three or
more words (or two with no direct match) ask Jev (`usePaletteSuggestions.ts`,
`commandPaletteSuggestions.ts`) after 500 ms to rank up to 20 commands; a
**Suggested** group shows when the top probability is ≥0.35 (each shown ≥0.15),
and still needs an explicit click or Enter. Icons and captions are in
`commandPaletteMarks.tsx`.

### Dual-host limitation

When the desktop and the brain both run a project, each ingests into the shared
index. Writes converge (deterministic ids, idempotent upserts, shared cursors,
WAL + `busy_timeout`) at the cost of duplicate IO and some `SQLITE_BUSY` noise.

## Cross-links

- [Chat](../chat/README.md), [Terminals and Sessions](../terminals-and-sessions/README.md),
  [Pull requests](../pull-requests/README.md) — the indexed sources.
- [Deeplinks](../deeplinks/README.md) — result links and anchors.
- [Files and Editor](../files-and-editor/README.md) — the delegated `file` kind.
- [Storage and recovery](../storage-and-recovery/README.md) — `.gz` history.
