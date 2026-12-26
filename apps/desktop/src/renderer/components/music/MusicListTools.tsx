import React from "react";
import { ArrowDown, ArrowUp, CaretDown, Check, CircleNotch, MagnifyingGlass, X } from "@phosphor-icons/react";

import { AnchoredMenu } from "../ui/AnchoredMenu";
import { cn } from "../ui/cn";
import { MENU_ITEM_CLASS, MENU_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { useMenuKeys } from "../ui/useMenuKeys";
import { SORT_WORDS, type MusicSort, type SortField } from "./musicSort";
import type { ListPages } from "./useMusicList";

/** While a list is read before it can be shown: how far that is. */
export function ReadingList({ pages: { items, total }, what }: { pages: ListPages; what: string }) {
  return (
    <div className="ade-music-more kit-num">
      <CircleNotch size={16} className="animate-spin" />
      {items.length && total ? `Reading ${items.length.toLocaleString()} of ${total.toLocaleString()} ${what}` : null}
    </div>
  );
}

/** Above a list: find in it, what it is sorted by, and which way. */
export function MusicListTools({
  what,
  fields,
  sort,
  onSort,
  filter,
  onFilter,
}: {
  /** What the list holds: "songs". */
  what: string;
  fields: SortField[];
  sort: MusicSort;
  onSort: (sort: MusicSort) => void;
  filter: string;
  onFilter: (filter: string) => void;
}) {
  const [open, setOpen] = React.useState(false);
  const anchorRef = React.useRef<HTMLButtonElement>(null);
  const menuKeys = useMenuKeys(open, anchorRef);
  const nameOf = (field: SortField) => SORT_WORDS[field].name;
  const { directions } = SORT_WORDS[sort.field];
  const [now, other] = sort.down ? [directions[1], directions[0]] : directions;
  return (
    <div className="ade-music-tools">
      <label className="ade-music-filter">
        <MagnifyingGlass size={13} />
        <input
          value={filter}
          onChange={(event) => onFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || !filter) return;
            event.stopPropagation();
            onFilter("");
          }}
          placeholder="Filter"
          aria-label={`Filter ${what}`}
          data-testid="music-filter"
        />
        {filter ? (
          <button type="button" className="kit-icon-btn" onClick={() => onFilter("")} aria-label="Clear the filter"><X size={11} /></button>
        ) : null}
      </label>
      <button
        ref={anchorRef}
        type="button"
        className="ade-music-pill is-small"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Sorted by ${nameOf(sort.field)}. Change the order`}
        onClick={() => setOpen((v) => !v)}
        data-testid="music-sort"
      >
        {nameOf(sort.field)}
        <CaretDown size={10} aria-hidden />
      </button>
      <button
        type="button"
        className="kit-icon-btn"
        onClick={() => onSort({ ...sort, down: !sort.down })}
        aria-label={`${now}. Change to ${other}`}
        title={`${now} (click for ${other})`}
        data-testid="music-sort-direction"
      >
        {sort.down ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
      </button>
      <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-end">
        <div className={cn(MENU_SURFACE_CLASS, "min-w-[170px] py-1")} role="menu" aria-label="Sort by" {...menuKeys}>
          {fields.map((field) => (
            <button
              key={field}
              type="button"
              role="menuitemradio"
              aria-checked={field === sort.field}
              className={cn(MENU_ITEM_CLASS, "w-full hover:bg-fg/[0.07] hover:text-fg focus-visible:bg-fg/[0.07] focus-visible:text-fg focus-visible:outline-none")}
              onClick={() => {
                setOpen(false);
                // Of dates the newest are what people look for.
                if (field !== sort.field) onSort({ field, down: field === "added" });
              }}
            >
              <span className="min-w-0 flex-1 truncate text-left">{nameOf(field)}</span>
              {field === sort.field ? <Check size={13} weight="bold" aria-hidden /> : null}
            </button>
          ))}
        </div>
      </AnchoredMenu>
    </div>
  );
}
