import { createContext, useContext, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import { ArrowRight, type Icon } from "@phosphor-icons/react";
import { FitList } from "../../home/HomeFitList";
import type { ProjectWidgetItem } from "../projectDashboardLayout";
import { useProjectDashboardStore } from "../projectDashboardLayout";

export type ProjectWidgetProps = {
  item: ProjectWidgetItem;
  /** The widget's full view, in a dialog: every row, and its filters. */
  expanded?: boolean;
};

/** True inside the widget gallery: a widget shows real data but opens nothing and saves nothing. */
export const ProjectWidgetPreviewContext = createContext(false);

export function useProjectWidgetPreview(): boolean {
  return useContext(ProjectWidgetPreviewContext);
}

/** Rows a list renders before "N more"; the card shows the ones that fit. */
export const LIST_RENDER_CAP = 14;

/**
 * A widget's filter, saved on the widget. Filters belong to the full view:
 * the card itself always shows the overview, so a filter set earlier never
 * hides rows without a visible control.
 */
export function useWidgetSetting<T>(item: ProjectWidgetItem, key: string, fallback: T, expanded?: boolean): [T, (next: T) => void] {
  const inPreview = useProjectWidgetPreview();
  const update = useProjectDashboardStore((s) => s.updateWidgetSettings);
  const raw = item.settings?.[key];
  const value = (expanded && raw !== undefined ? raw : fallback) as T;
  const setValue = (next: T) => {
    if (inPreview) return;
    update(item.id, { [key]: next });
  };
  return [value, setValue];
}

export function WidgetFilterPills<T extends string>({
  options,
  value,
  onChange,
  label,
}: {
  options: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  onChange: (next: T) => void;
  label: string;
}) {
  return (
    <div
      className="kit-seg pd-seg"
      data-case="sentence"
      role="radiogroup"
      aria-label={label}
      // A radio group: the checked option is the one Tab stop, arrows move and select.
      onKeyDown={(event) => {
        const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        const index = Math.max(0, options.findIndex((opt) => opt.id === value));
        const next = options[(index + step + options.length) % options.length]!;
        onChange(next.id);
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("button[role=radio]");
        buttons[options.indexOf(next)]?.focus();
      }}
    >
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          role="radio"
          aria-checked={value === opt.id}
          tabIndex={value === opt.id ? 0 : -1}
          onClick={(event) => {
            event.stopPropagation();
            onChange(opt.id);
          }}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A widget's list. On the card it shows the rows that fit and a "N more"
 * line that opens the full view (Home's `FitList`); in the full view it shows
 * every row.
 */
export function WidgetList({
  item,
  expanded,
  total,
  children,
}: {
  item: ProjectWidgetItem;
  expanded?: boolean;
  /** All the rows the widget has; the card renders at most `LIST_RENDER_CAP`. */
  total: number;
  children: ReactNode;
}) {
  const setExpandedWidgetId = useProjectDashboardStore((s) => s.setExpandedWidgetId);
  const inPreview = useProjectWidgetPreview();
  if (expanded) {
    return <div className="pd-list pd-list-full" role="list">{children}</div>;
  }
  return (
    <FitList
      className="pd-fit"
      listClassName="pd-list"
      unrendered={Math.max(0, total - LIST_RENDER_CAP)}
      more={inPreview ? null : { onMore: () => setExpandedWidgetId(item.id) }}
    >
      {children}
    </FitList>
  );
}

/**
 * A tile grid's "All N" line (Latest proof, Machine health): shown when the
 * card holds more than it shows, or its tiles do not fit; opens the full view.
 * `gridRef` is the tile grid, which hides its overflow.
 */
export function useTileOverflow(gridRef: RefObject<HTMLElement | null>, total: number, shown: number): boolean {
  const inPreview = useProjectWidgetPreview();
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const element = gridRef.current;
    if (!element) return undefined;
    // Whether the last tile ends past the grid's content box. Measured against
    // the content box (padding included in neither side), so the footer's own
    // padding never keeps the line showing once the tiles fit.
    const measure = () => {
      const last = element.lastElementChild;
      if (!last) {
        setClipped(false);
        return;
      }
      const box = element.getBoundingClientRect();
      const paddingBottom = Number.parseFloat(getComputedStyle(element).paddingBottom) || 0;
      setClipped(last.getBoundingClientRect().bottom > box.top + element.clientHeight - paddingBottom + 1);
    };
    measure();
    // Tiles can grow on their own (a machine coming online shows its gauges).
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [gridRef, shown]);
  return !inPreview && (clipped || total > shown);
}

export function WidgetMoreFooter({ item, total }: { item: ProjectWidgetItem; total: number }) {
  const setExpandedWidgetId = useProjectDashboardStore((s) => s.setExpandedWidgetId);
  if (useProjectWidgetPreview()) return null;
  return (
    <button type="button" className="ade-fit-more" onClick={() => setExpandedWidgetId(item.id)}>
      All {total}
      <ArrowRight size={11} aria-hidden />
    </button>
  );
}

/**
 * What a widget with a read of its own shows before it has rows: reading,
 * nothing there, or a failed read with Retry (the last good rows stay when
 * there are some, so this shows only with no rows).
 */
export function WidgetReadState({
  loaded,
  failed,
  retry,
  loading,
  empty,
}: {
  /** The read has answered (with rows or none). */
  loaded: boolean;
  failed: boolean;
  retry: () => void;
  loading: string;
  empty: string;
}) {
  const inPreview = useProjectWidgetPreview();
  if (failed) {
    return (
      <div className="pd-empty">
        <span>Could not load this. </span>
        {inPreview ? null : (
          <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" onClick={retry}>
            Retry
          </button>
        )}
      </div>
    );
  }
  return <div className="pd-empty">{loaded ? empty : loading}</div>;
}

/**
 * The widget shell: the Home page's own card (`kit-card`, a 40px head with
 * icon, title and count, then the body). It fills its grid cell. In the full
 * view (a dialog with its own title) it drops the card and shows the filters
 * above the rows.
 */
export function ProjectWidgetCard({
  icon: IconGlyph,
  title,
  count,
  scope,
  headerRight,
  expanded = false,
  className,
  children,
}: {
  icon: Icon;
  title: string;
  count?: number | string | null;
  /** A quiet note beside the title ("this week", the repo), like Home's "this machine". */
  scope?: ReactNode;
  /** Filters: shown only in the full view. */
  headerRight?: ReactNode;
  expanded?: boolean;
  className?: string;
  children: ReactNode;
}) {
  if (expanded) {
    return (
      <div className={`pd-full${className ? ` ${className}` : ""}`}>
        {headerRight ? <div className="pd-full-filters">{headerRight}</div> : null}
        <div className="pd-full-body">{children}</div>
      </div>
    );
  }
  return (
    <section className={`kit-card pd-card${className ? ` ${className}` : ""}`} aria-label={title}>
      <div className="kit-card-head pd-card-head">
        <IconGlyph size={14} weight="regular" aria-hidden />
        <span className="pd-card-title">{title}</span>
        {count != null ? <span className="kit-card-head-count">{count}</span> : null}
        {scope ? <span className="pd-scope-label">{scope}</span> : null}
      </div>
      <div className="kit-card-body pd-card-body" data-flush="true">{children}</div>
    </section>
  );
}
