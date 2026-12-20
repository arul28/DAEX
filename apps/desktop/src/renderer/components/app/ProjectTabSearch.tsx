import { useEffect, useId, useRef, useState, type CSSProperties, type RefObject } from "react";
import * as Popover from "@radix-ui/react-popover";
import { AppWindow, CaretDown, Check, Folder, MagnifyingGlass } from "@phosphor-icons/react";
import { isImeComposing } from "../../lib/imeComposition";
import { cn } from "../ui/cn";
import { Z_LAYERS } from "../ui/zLayers";

type StripRef = RefObject<HTMLDivElement | null>;

type TabResult = {
  label: string;
  section: string;
} & (
  | { element: HTMLElement; current: boolean; icon?: string }
  | { target: { windowId: number; tabId: string | null } }
);

// As in useProjectTabShortcuts, activate the actual tab so switching, busy
// guards and remote reconnection all behave exactly like a press in the strip.
function stripTabs(strip: HTMLDivElement) {
  return Array.from(strip.querySelectorAll<HTMLElement>(':scope > [role="button"]'));
}

function activateTab(tab: HTMLElement) {
  // Selecting the current tab again doesn't change the strip's layout key.
  if (tab.dataset.state === "active") tab.scrollIntoView({ block: "nearest", inline: "center" });
  tab.click();
}

export function ProjectTabSearch({ stripRef }: { stripRef: StripRef }) {
  const [open, setOpen] = useState(false);
  useEffect(() => window.ade.app.onActivateProjectTab?.((id) => {
    const strip = stripRef.current;
    const tab = strip && stripTabs(strip).find((entry) => entry.dataset.repositoryTabId === id);
    if (tab) activateTab(tab);
  }), [stripRef]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="ade-tab-search ade-shell-control inline-flex h-5.5 w-5.5 shrink-0 items-center justify-center"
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
          className="flex w-80 max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-fg/10 bg-(color:--work-popover-bg) text-fg shadow-xl outline-none backdrop-blur-xl"
          style={{ zIndex: Z_LAYERS.sheet, maxHeight: "min(420px, var(--radix-popover-content-available-height))" }}
        >
          <TabResults stripRef={stripRef} close={() => setOpen(false)} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function TabResults({ stripRef, close }: { stripRef: StripRef; close: () => void }) {
  const listId = useId();
  const selectedRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [local, setLocal] = useState<TabResult[]>([]);
  const [others, setOthers] = useState<TabResult[]>([]);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const update = () => setLocal(stripTabs(strip).map((element) => ({
      label: element.getAttribute("aria-label") || element.title,
      section: "This window",
      element,
      current: element.dataset.state === "active",
      icon: element.querySelector("img")?.src,
    })));
    update();
    const observer = new MutationObserver(update);
    observer.observe(strip, { childList: true, subtree: true, attributeFilter: ["title", "aria-label", "data-state", "src"] });
    return () => observer.disconnect();
  }, [stripRef]);

  useEffect(() => {
    let cancelled = false;
    void window.ade.app.listOtherWindowTabs?.().then((windows) => {
      if (cancelled) return;
      setOthers(windows.flatMap(({ windowId, title, tabs }, i) => {
        const section = `Window ${i + 2}`;
        const entries = tabs.length ? tabs : [{ id: null, displayName: title }];
        return entries.map(({ id, displayName }) => ({
          label: displayName,
          section,
          target: { windowId, tabId: id },
        }));
      }));
    }).catch(() => {
      if (!cancelled) setNotice("Couldn’t load other windows.");
    });
    return () => { cancelled = true; };
  }, []);

  const needle = query.trim().toLowerCase();
  const results = [...local, ...others].filter((row) => row.label.toLowerCase().includes(needle));
  const selected = Math.min(index, results.length - 1);
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected, query]);

  async function choose(row: TabResult) {
    if ("element" in row) {
      if (row.element.isConnected) activateTab(row.element);
    } else if (!await window.ade.app.focusWindowTab?.(row.target).catch(() => false)) {
      setOthers((rows) => rows.filter((entry) => entry !== row));
      setNotice("That tab is no longer available.");
      return;
    }
    close();
  }

  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-fg/10 px-3">
        <MagnifyingGlass size={15} className="shrink-0 text-fg/60" />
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
            if (isImeComposing(event) || !results.length) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setIndex((selected + step + results.length) % results.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              void choose(results[selected]!);
            }
          }}
        />
      </div>
      <div role="listbox" id={listId} aria-label="Open tabs" className="min-h-0 overflow-y-auto overscroll-contain p-1">
        {results.map((row, i) => {
          const current = "element" in row && row.current;
          const icon = "element" in row && row.icon;
          const project = "element" in row ? row.element.dataset.repositoryTabId : row.target.tabId;
          return (
            <div key={i} role="presentation">
              {results[i - 1]?.section !== row.section && (
                <div className="truncate px-2.5 pb-1 pt-2 text-[11px] font-semibold text-fg/55">{row.section}</div>
              )}
              <div
                ref={selected === i ? selectedRef : undefined}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={selected === i}
                aria-current={current || undefined}
                aria-label={`${row.label}, ${row.section}`}
                title={row.label}
                className={cn("flex h-8 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-[13px]", selected === i && "bg-fg/[0.08]")}
                onPointerMove={() => setIndex(i)}
                onClick={() => void choose(row)}
              >
                {icon ? <img src={icon} className="size-4 shrink-0 rounded" alt="" />
                  : project ? <Folder size={16} className="shrink-0 text-fg/65" />
                  : <AppWindow size={16} className="shrink-0 text-fg/65" />}
                <span className="flex-1 truncate">{row.label}</span>
                {current && <Check size={14} weight="bold" className="shrink-0 text-accent" />}
              </div>
            </div>
          );
        })}
        {!results.length && !notice && <div className="p-4 text-center text-[13px] text-fg/60" role="status">No matching tabs</div>}
      </div>
      {notice && <div role="status" className="px-3 py-2 text-xs text-fg/65">{notice}</div>}
    </>
  );
}
