import {
  memo,
  useCallback,
  useDeferredValue,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { FolderSimple, MagnifyingGlass } from "@phosphor-icons/react";
import type { RecentProjectGroup } from "../app/projectTabGrouping";
import { ACCOUNT_MACHINE_TARGET_PREFIX, recentProjectLocationKey } from "../app/projectTabGrouping";
import type { AppState } from "../../state/appStore";
import type { useWebMachines } from "../../webclient/workspace/WebWorkspaceContext";
import { matchesAllWords, searchWords } from "../../lib/searchWords";
import { FitList } from "../home/HomeFitList";
import { Dialog } from "../ui/dialog";
import { LaneShareHomeRows } from "../laneShare/guest/LaneShareHomeRows";
import { WelcomeCardHead } from "./ProjectWelcomeSidePanels";
import { requestAddProject } from "../../state/addProjectRequest";
import { BRAND } from "../../../shared/brand";
import { RecentProjectRow, type WebRowChrome } from "./ProjectWelcomeWebRows";
import { welcomeDisplayPath } from "./projectPathText";
import type { HomeProjectRow } from "./homeProjectRows";
import type { RecentProjectSummary, RemoteRuntimeConnectionState } from "../../../shared/types";
import type { LaneShareReceivedEntry } from "../../../shared/types/laneShare";

type WebMachine = ReturnType<typeof useWebMachines>[number];

type RowContext = {
  connectionByTarget: Map<string, RemoteRuntimeConnectionState>;
  connectingKeys: Set<string>;
  pendingForgetKeys: Set<string>;
  /** The row whose open is in flight; every other row waits. */
  openingRowKey: string | null;
  /** The open local project's root, to mark its row open. */
  openRootPath: string | null;
  projectBinding: AppState["projectBinding"];
  webMode: boolean;
  webMachineByKey: Map<string, WebMachine>;
  /** Web: machines by account machine key (an account row names its computer that way). */
  webMachineByAccountKey: Map<string, WebMachine>;
  onOpen: (rp: RecentProjectSummary) => void;
  onTogglePin: (group: RecentProjectGroup) => Promise<void> | void;
  /** The row's X: the remove window for an account project, forget with Undo for a local folder. */
  onRemove: (row: HomeProjectRow) => void;
  /** A row hidden from this list: list it again. */
  onShowAgain: (row: HomeProjectRow) => void;
  onMerge: (rp: RecentProjectSummary) => void;
  onRowMenu: (menu: { x: number; y: number; key: string; closeDialog?: () => void }) => void;
};

function webMachineFor(ctx: RowContext, targetId: string | undefined): WebMachine | null {
  if (!ctx.webMode || !targetId) return null;
  if (targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)) {
    return ctx.webMachineByAccountKey.get(targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length)) ?? null;
  }
  return ctx.webMachineByKey.get(targetId) ?? null;
}

/**
 * One project, with its live connection, open and busy state. In the full
 * Projects dialog, `closeDialog` shuts it: the row menu can open the copies
 * menu, which belongs to the top bar, and a modal dialog covers that.
 */
const ProjectsCardRowView = memo(function ProjectsCardRowView({ row, ctx, closeDialog, hiddenOnList = false }: {
  row: HomeProjectRow;
  ctx: RowContext;
  closeDialog?: () => void;
  /** Hidden from this list and shown on request: its button lists it again. */
  hiddenOnList?: boolean;
}) {
  const { group, rp, key } = row;
  // The page keys an open in flight by the location it opens.
  const openKey = recentProjectLocationKey(rp);
  const isRemote = rp.kind === "remote" && Boolean(rp.remote);
  const targetId = rp.remote?.targetId;
  const baseState = isRemote && targetId ? (ctx.connectionByTarget.get(targetId) ?? "idle") : null;
  const connectionState: RemoteRuntimeConnectionState | null = ctx.connectingKeys.has(openKey) ? "connecting" : baseState;
  const binding = ctx.projectBinding;
  // Open when the copy in front is any of the row's copies.
  const isOpen = group.locations.some((location) => {
    const summary = location.summary;
    if (summary.kind !== "remote" || !summary.remote) return ctx.openRootPath != null && ctx.openRootPath === summary.rootPath;
    return binding?.kind === "remote"
      && binding.targetId === summary.remote.targetId
      && binding.projectId === summary.remote.projectId;
  });
  const canMerge = !isRemote && Boolean(rp.worktreeOf) && rp.exists;
  const machine = webMachineFor(ctx, targetId);
  // The connect/open stages belong to the row that was clicked. Every other
  // row on the same machine sees the same machine-level "connecting", so it
  // has to be suppressed there explicitly — otherwise one click spins the
  // whole list.
  const isOpeningRow = ctx.openingRowKey === openKey;
  const web: WebRowChrome | null = machine
    ? {
        status: isOpeningRow
          ? "connecting"
          : machine.status === "connecting"
            ? "available"
            : machine.status,
        connectStage: isOpeningRow ? machine.connectStage ?? "Dialing relay…" : null,
        stale: machine.stale,
      }
    : null;
  return (
    <RecentProjectRow
      rp={rp}
      connectionState={connectionState}
      isOpen={isOpen}
      isForgetting={ctx.pendingForgetKeys.has(group.id)}
      busy={ctx.openingRowKey != null && !isOpeningRow}
      onOpen={() => ctx.onOpen(rp)}
      onTogglePin={group.recentKeys.length > 0 ? () => void ctx.onTogglePin(group) : undefined}
      onForget={() => (hiddenOnList ? ctx.onShowAgain(row) : ctx.onRemove(row))}
      restores={hiddenOnList}
      removeLabel={hiddenOnList
        ? `Show ${group.displayName} on this list`
        : row.kind === "account" ? `Remove ${group.displayName}…` : `Remove ${rp.displayName} from this list`}
      onMerge={canMerge ? () => ctx.onMerge(rp) : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        ctx.onRowMenu({ x: event.clientX, y: event.clientY, key, ...(closeDialog ? { closeDialog } : {}) });
      }}
      locations={group.locations}
      repository={row.repository}
      onlyOn={row.onlyOn}
      iconDataUrl={row.iconDataUrl}
      local={row.kind === "local"}
      lastActiveAt={group.lastOpenedAt}
      web={web}
    />
  );
});

type RowItem = { key: string; row: boolean; node: ReactNode };

/**
 * Rows the card renders inline. A card is never taller than this many rows,
 * and every rendered row costs style and layout on each pass over Home (the
 * add window's open is three such passes), so the rest live only in the
 * "N more" dialog.
 */
const INLINE_ROW_CAP = 40;

/** The first `cap` rows with their headings, and how many rows were left out. */
function capRowItems(items: readonly RowItem[], cap: number): { items: RowItem[]; unrendered: number } {
  const kept: RowItem[] = [];
  let rowsKept = 0;
  let unrendered = 0;
  for (const item of items) {
    if (item.row && rowsKept >= cap) {
      unrendered += 1;
      continue;
    }
    if (rowsKept >= cap) continue;
    kept.push(item);
    if (item.row) rowsKept += 1;
  }
  // A heading with no row after it goes too.
  while (kept.length > 0 && !kept[kept.length - 1]!.row) kept.pop();
  return { items: kept, unrendered };
}

/** The list's lines: hidden rows on request, then every listed project. */
function buildRowItems({
  rows,
  hiddenRows,
  revealHidden,
  ctx,
  closeDialog,
}: {
  rows: readonly HomeProjectRow[];
  hiddenRows: readonly HomeProjectRow[];
  revealHidden: boolean;
  ctx: RowContext;
  closeDialog?: () => void;
}): RowItem[] {
  const items: RowItem[] = [];
  const head = (key: string, label: string) => items.push({
    key,
    row: false,
    node: (
      <div key={key} className="kit-eyebrow ade-home-pr-divider ade-welcome-local-head" data-fit-head title={label}>
        {label}
      </div>
    ),
  });
  const rowItem = (row: HomeProjectRow, extra?: { hiddenOnList?: boolean }) => items.push({
    key: row.key,
    row: true,
    node: <ProjectsCardRowView key={row.key} row={row} ctx={ctx} closeDialog={closeDialog} {...extra} />,
  });
  // Hidden rows first, so the press on "N hidden" shows its result where the person looks.
  if (revealHidden && hiddenRows.length > 0) {
    head("hidden-head", "Hidden from this list");
    for (const row of hiddenRows) rowItem(row, { hiddenOnList: true });
    if (rows.length > 0) head("listed-head", "Listed");
  }
  for (const row of rows) rowItem(row);
  return items;
}

/** What a search looks in: the name, the subtitle, and every folder path (as shown and as stored). */
function searchText(row: HomeProjectRow): string {
  const paths = row.group.locations.flatMap((location) => {
    const path = location.summary.rootPath;
    return path ? [path, welcomeDisplayPath(path)] : [];
  });
  return [row.group.displayName, row.repository ?? "", row.onlyOn ? `Only on ${row.onlyOn}` : "", ...paths].join("\n").toLowerCase();
}

/**
 * Every project in one dialog, with a search over name, `owner/name` and
 * folder path, the ones hidden from this list included. The search box takes focus on open and on
 * any typing; Escape clears it, and a second Escape closes the dialog.
 */
function ProjectsDialog({
  rows,
  hiddenRows,
  revealHidden,
  ctx,
  onClose,
}: {
  rows: readonly HomeProjectRow[];
  hiddenRows: readonly HomeProjectRow[];
  revealHidden: boolean;
  ctx: RowContext;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  // The rows follow the typing a frame late, so each key paints at once.
  const deferredQuery = useDeferredValue(query);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // One lowercase text per row, built when the lists change, not per key.
  const texts = useMemo(() => {
    const map = new Map<HomeProjectRow, string>();
    for (const row of [...rows, ...hiddenRows]) map.set(row, searchText(row));
    return map;
  }, [hiddenRows, rows]);
  const words = useMemo(() => searchWords(deferredQuery), [deferredQuery]);
  const filtered = useMemo(() => {
    if (words.length === 0) return null;
    const matches = (row: HomeProjectRow) => matchesAllWords(texts.get(row) ?? "", words);
    return {
      rows: rows.filter(matches),
      hiddenRows: hiddenRows.filter(matches),
    };
  }, [hiddenRows, rows, texts, words]);
  const items = useMemo(() => buildRowItems({
    rows: filtered?.rows ?? rows,
    hiddenRows: filtered?.hiddenRows ?? hiddenRows,
    // A search finds hidden projects too; they keep their "show again" button.
    revealHidden: filtered ? true : revealHidden,
    ctx,
    closeDialog: onClose,
  }), [ctx, filtered, hiddenRows, onClose, revealHidden, rows]);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Projects"
      // From the top, so the box stays put while a search shortens the list.
      placement="top"
      width={560}
      maxHeight="78vh"
      initialFocusRef={inputRef}
      onEscapeKeyDown={(event) => {
        // The first Escape clears the search; the next one closes.
        if (!query) return;
        event.preventDefault();
        setQuery("");
      }}
      headerExtra={(
        <label className="ade-welcome-search">
          <MagnifyingGlass size={13} aria-hidden />
          <input
            ref={inputRef}
            className="kit-input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by name, repository or folder"
            aria-label="Search projects"
            spellCheck={false}
          />
        </label>
      )}
    >
      <div
        className="ade-fit-dialog"
        onKeyDown={(event) => {
          // Typing anywhere in the list goes to the search box.
          if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return;
          if ((event.target as HTMLElement).closest("input, textarea")) return;
          inputRef.current?.focus();
        }}
      >
        {items.length > 0 ? items.map((item) => item.node) : (
          <div className="ade-welcome-empty">
            <strong>Nothing matches “{query.trim()}”</strong>
            The search looks at project names, repositories and folder paths.
          </div>
        )}
      </div>
    </Dialog>
  );
}

/**
 * The home page's Projects widget: one list of every project, the ones that
 * fit, the rest behind "more". A gallery preview (`preview`) shows the same rows without the
 * dialog and without taking the page list's ref.
 */
export function ProjectsCard({
  preview,
  rows,
  hiddenRows,
  listRef,
  onListKeyDown,
  sharedRows,
  ...ctx
}: RowContext & {
  preview: boolean;
  /** Every listed project; the header counts them. */
  rows: readonly HomeProjectRow[];
  /** Projects hidden from this list; they show on request. */
  hiddenRows: readonly HomeProjectRow[];
  /** Lanes shared with this account and open invites (`useLaneShareHomeRows`). */
  sharedRows: readonly LaneShareReceivedEntry[];
  listRef: MutableRefObject<HTMLDivElement | null>;
  onListKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  const [showHidden, setShowHidden] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const closeDialog = useCallback(() => setDialogOpen(false), []);
  const revealHidden = showHidden && hiddenRows.length > 0;
  const hasProjects = rows.length > 0 || revealHidden;
  // The card shows what fits, at most INLINE_ROW_CAP rows; the dialog shows every row.
  const inlineItems = capRowItems(
    buildRowItems({ rows, hiddenRows, revealHidden, ctx }),
    INLINE_ROW_CAP,
  );
  const searchable = !preview && (hasProjects || hiddenRows.length > 0);
  return (
    <section className="kit-card ade-home-card ade-home-projects" aria-label="Projects">
      <WelcomeCardHead icon={FolderSimple} title="Projects" count={rows.length > 0 ? rows.length : null}>
        {/* "From this list" hides a project on this computer only; the
            account still has it. This shows them again. */}
        {hiddenRows.length > 0 && !preview ? (
          <button
            type="button"
            className="ade-welcome-hidden-toggle"
            aria-pressed={revealHidden}
            title={revealHidden ? "Stop showing the hidden projects" : "Show the projects hidden from this list"}
            onClick={() => setShowHidden((value) => !value)}
          >
            {hiddenRows.length} hidden
          </button>
        ) : null}
        {searchable ? (
          <button
            type="button"
            className="ade-welcome-icon-button ade-welcome-search-open"
            aria-label="Search projects"
            title="Search projects"
            onClick={() => setDialogOpen(true)}
          >
            <MagnifyingGlass size={13} weight="bold" />
          </button>
        ) : null}
      </WelcomeCardHead>
      {hasProjects ? (
        <div
          id="ade-welcome-project-list"
          ref={preview ? undefined : listRef}
          className="kit-card-body ade-welcome-list"
          data-flush="true"
          onKeyDown={onListKeyDown}
        >
          <FitList
            more={preview ? null : { onMore: () => setDialogOpen(true) }}
            unrendered={preview ? 0 : inlineItems.unrendered}
          >
            {inlineItems.items.map((item) => item.node)}
          </FitList>
        </div>
      ) : hiddenRows.length > 0 ? (
        // Every project is hidden from this list: say where they went.
        <div className="ade-welcome-empty">
          <strong>Every project is hidden from this list</strong>
          They stay on your account.
          {preview ? null : (
            <button type="button" className="ade-welcome-hidden-toggle" onClick={() => setShowHidden(true)}>
              Show hidden projects
            </button>
          )}
        </div>
      ) : sharedRows.length > 0 && !preview ? null : (
        <div className="ade-home-empty ade-home-empty-start">
          <FolderSimple size={22} aria-hidden />
          <strong>Your projects will show up here</strong>
          <span>Send a prompt and {BRAND.NAME} sets one up for you, or bring code you already have.</span>
          {preview ? null : (
            <button
              type="button"
              className="kit-btn"
              data-size="sm"
              onClick={() => requestAddProject(ctx.webMode ? "project-clone" : "project-add")}
            >
              {ctx.webMode ? "Open from GitHub" : "Add a project"}
            </button>
          )}
        </div>
      )}
      {preview ? null : <LaneShareHomeRows rows={sharedRows} />}
      {dialogOpen ? (
        <ProjectsDialog
          rows={rows}
          hiddenRows={hiddenRows}
          revealHidden={revealHidden}
          ctx={ctx}
          onClose={closeDialog}
        />
      ) : null}
    </section>
  );
}
