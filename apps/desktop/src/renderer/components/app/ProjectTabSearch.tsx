import { reportSearchFailure } from "../../../shared/searchDiagnostics";
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Browsers, CaretDown, Check, MagnifyingGlass } from "@phosphor-icons/react";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { isImeComposing } from "../../lib/imeComposition";
import { isMac } from "../../lib/platform";
import { cn } from "../ui/cn";
import { Z_LAYERS } from "../ui/zLayers";
import { TabSearchIcon } from "./TabSearchIcon";
import { activateOpenTab } from "./openTabModel";
import { canOpenTabInNewWindow, openTabSearchTerms, useOpenTabSearch, type OpenTabRow } from "./useOpenTabSearch";

const NEW_WINDOW_KEYS = isMac ? "⌘↵" : "Ctrl+↵";
const wantsNewWindow = (event: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? event.metaKey : event.ctrlKey);

/**
 * Tab search: the strip's overflow menu. It shows while tabs are clipped or
 * another window has tabs, and answers main's "activate this tab" for the
 * window.
 */
export function ProjectTabSearch() {
  // A slow switch from a dismissed picker must not close a later one.
  const [session, setSession] = useState<symbol | null>(null);
  const [otherWindowTabs, setOtherWindowTabs] = useState(false);

  useEffect(() => {
    const listen = window.ade.app.onActivateProjectTab;
    if (!isAdeAvailable(listen)) return;
    return listen(({ tabId, waitForBinding }, onRetire) => {
      const controller = new AbortController();
      onRetire(() => controller.abort());
      return activateOpenTab(tabId, { waitForBinding, signal: controller.signal });
    });
  }, []);

  useEffect(() => {
    if (!isAdeAvailable(window.ade.app.listOtherWindowTabs)) return;
    let live = true;
    const refresh = () => {
      void window.ade.app.listOtherWindowTabs?.()
        .then((windows) => {
          if (live) setOtherWindowTabs(windows.some((entry) => entry.tabs.length > 0));
        })
        .catch(() => { if (live) reportSearchFailure("list_windows"); });
    };
    refresh();
    // Another window's tabs change while that window has focus.
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      window.removeEventListener("focus", refresh);
    };
  }, []);

  return (
    <Popover.Root open={session !== null} onOpenChange={(open) => setSession(open ? Symbol() : null)}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="ade-tab-search ade-shell-control inline-flex h-5.5 w-5.5 shrink-0 items-center justify-center"
          data-variant="ghost"
          data-other-windows={otherWindowTabs || undefined}
          title="Search open tabs"
          aria-label="Search open tabs"
          style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
        >
          <CaretDown size={13} weight="bold" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={8}
          collisionPadding={8}
          aria-label="Search open tabs"
          className="flex w-72 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-fg/10 bg-(color:--work-popover-bg) text-fg shadow-xl outline-none backdrop-blur-xl"
          style={{ zIndex: Z_LAYERS.sheet, maxHeight: "min(400px, var(--radix-popover-content-available-height))" }}
        >
          <TabResults close={() => setSession((current) => current === session ? null : current)} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** Rows split into runs of one window each, keeping each row's list index. */
function sections(rows: readonly OpenTabRow[]) {
  const out: { windowId: number | null; first: number; rows: OpenTabRow[] }[] = [];
  rows.forEach((row, index) => {
    const last = out[out.length - 1];
    if (last?.windowId === row.windowId) last.rows.push(row);
    else out.push({ windowId: row.windowId, first: index, rows: [row] });
  });
  return out;
}

function Highlighted({ text, terms }: { text: string; terms: string[] }) {
  if (!terms.length) return <>{text}</>;
  const pattern = [...terms]
    .sort((a, b) => b.length - a.length)
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  // Split on a capture group: matches land at the odd indexes.
  return (
    <>
      {text.split(new RegExp(`(${pattern})`, "gi")).map((part, i) => (i % 2
        ? <mark key={i} className="rounded-[2px] bg-accent/20 text-inherit">{part}</mark>
        : part))}
    </>
  );
}

function TabResults({ close }: { close: () => void }) {
  const listId = useId();
  const selectedRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const { rows, activate, notice } = useOpenTabSearch(true, query);
  const terms = openTabSearchTerms(query);
  const selected = Math.min(index, rows.length - 1);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected, rows]);

  async function choose(row: OpenTabRow, newWindow: boolean) {
    if (await activate(row, newWindow)) close();
  }

  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-fg/10 px-3">
        <MagnifyingGlass size={15} className="shrink-0 text-fg/55" aria-hidden />
        <input
          role="combobox"
          aria-label="Search open tabs"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
          placeholder="Search open tabs…"
          className="ade-palette-search min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-fg/58"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event) || !rows.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setIndex((selected + step + rows.length) % rows.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (!event.repeat) void choose(rows[selected]!, wantsNewWindow(event));
            }
          }}
        />
      </div>
      <div role="listbox" id={listId} aria-label="Open tabs" className="min-h-0 overflow-y-auto overscroll-contain p-1">
        {sections(rows).map((section) => (
          <div
            key={section.windowId ?? "local"}
            role="group"
            aria-label={section.windowId == null ? "This window" : "Another window"}
            className={section.first > 0 ? "mt-1 border-t border-fg/10 pt-1" : undefined}
          >
            {section.rows.map((row, offset) => {
              const i = section.first + offset;
              return (
                <div
                  key={row.key}
                  ref={selected === i ? selectedRef : undefined}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={selected === i}
                  aria-current={row.current ? "true" : undefined}
                  title={row.windowId == null ? row.label : `${row.label} · Switch to another window`}
                  className={cn(
                    "flex h-8 cursor-pointer items-center gap-2.5 rounded-md px-2 text-[13px] text-fg/80",
                    selected === i && "bg-fg/[0.06] text-fg",
                  )}
                  onPointerMove={() => setIndex(i)}
                  onClick={(event) => void choose(row, wantsNewWindow(event))}
                >
                  <TabSearchIcon row={row} />
                  <span className={cn("min-w-0 flex-1 truncate", row.current && "font-semibold text-fg")}>
                    <Highlighted text={row.label} terms={terms} />
                  </span>
                  {row.windowId != null && <Browsers size={14} className="shrink-0 text-fg/55" aria-hidden />}
                  {row.current ? <Check size={13} weight="bold" className="shrink-0 text-accent" aria-hidden /> : null}
                </div>
              );
            })}
          </div>
        ))}
        {!rows.length ? (
          <div className="px-3 py-5 text-center text-[12px] text-fg/55">
            {query.trim() ? "No matching tabs" : "No open tabs"}
          </div>
        ) : null}
      </div>
      <div role="status" className="flex h-7 shrink-0 items-center gap-3 border-t border-fg/10 px-3 text-[11px] text-fg/50">
        {notice || (
          <>
            <span>↑↓ Move</span>
            <span>↵ Switch</span>
            {canOpenTabInNewWindow(rows[selected]) && <span>{NEW_WINDOW_KEYS} New window</span>}
          </>
        )}
      </div>
    </>
  );
}
