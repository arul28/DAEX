import { Browsers, Check } from "@phosphor-icons/react";
import { TabSearchIcon } from "./TabSearchIcon";
import type { OpenTabRow } from "./useOpenTabSearch";
import { usePaletteRowSelected, type PaletteSelection } from "./CommandPaletteRows";
import { highlightTitle } from "./commandPaletteSearch";
import { PaletteIconTile } from "./commandPaletteMarks";
import { cn } from "../ui/cn";

export function PaletteTabRow({ row, query, selection, index, onActivate }: {
  row: OpenTabRow;
  query: string;
  selection: PaletteSelection;
  index: number;
  onActivate: (row: OpenTabRow, newWindow?: boolean) => void;
}) {
  const selected = usePaletteRowSelected(selection, index);
  return (
    <li>
      <button
        type="button"
        data-cmd-item
        aria-current={row.current || undefined}
        className={cn(
          "mx-2 flex w-[calc(100%-1rem)] items-center gap-2.5 rounded-lg border border-transparent px-2.5 py-1.5 text-left text-sm",
          selected ? "bg-fg/[0.08]" : "hover:bg-fg/[0.04]",
        )}
        onPointerMove={() => selection.pick(index)}
        onClick={(event) => onActivate(row, event.metaKey || event.ctrlKey)}
      >
        <PaletteIconTile color="var(--color-muted-fg)">
          <TabSearchIcon row={row} />
        </PaletteIconTile>
        <span className="min-w-0 flex-1 truncate">{highlightTitle(row.label, query)}</span>
        <span className="max-w-[40%] truncate text-xs text-muted-fg">{row.current ? "Current tab" : row.windowId == null ? "This window" : "Other window"}</span>
        {row.current ? <Check weight="bold" className="text-accent" /> : row.windowId != null ? <Browsers size={14} className="text-muted-fg" aria-hidden /> : null}
      </button>
    </li>
  );
}
