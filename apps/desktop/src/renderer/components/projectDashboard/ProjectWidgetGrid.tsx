import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MotionConfig, motion } from "motion/react";
import { ArrowsOutSimple, Check, EyeSlash, Minus, Plus, X } from "@phosphor-icons/react";
import { toLayoutPx } from "../../lib/webZoom";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { Z_LAYERS } from "../ui/zLayers";
import { GRID_GAP, itemSizeClass, shapeClasses, storedSizeFor, type HomeSizeClass } from "../home/homeGridPack";
import { dropLanding, type HomeDropTarget } from "../home/homeLayout";
import { SizeGlyph } from "../home/SizeGlyph";
import { asHomeItems, useProjectDashboardStore, type ProjectWidgetItem } from "./projectDashboardLayout";
import { packForBox, packProjectWidgets } from "./projectDashboardPack";
import { useProjectDashboardData } from "./projectDashboardData";
import { PROJECT_WIDGET_CATALOG, SIZE_LABEL } from "./projectWidgetCatalog";
import { ProjectWidgetRenderer } from "./projectWidgetRegistry";

const WIDGET_DRAG_MIME = "application/x-daex-project-widget";
const REFLOW = { type: "spring", stiffness: 460, damping: 38, mass: 0.9 } as const;

/** The widget's own content: inert while editing, so a drag never opens a pull request. */
function InertWhile({ editing, children }: { editing: boolean; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.inert = editing;
  }, [editing]);
  return (
    <div ref={ref} className="pd-cell-content">
      {children}
    </div>
  );
}

/** The labeled size menu a widget offers: Small, Medium, Large, each with its footprint. */
function SizeMenu({ item, onClose, anchorRef }: { item: ProjectWidgetItem; onClose: () => void; anchorRef: React.RefObject<HTMLButtonElement | null> }) {
  const resizeWidget = useProjectDashboardStore((s) => s.resizeWidget);
  const shape = PROJECT_WIDGET_CATALOG[item.type];
  const current = itemSizeClass(item, shape);
  return (
    <AnchoredMenu open anchorRef={anchorRef} onClose={onClose} placement="bottom-end" offset={6} zIndex={Z_LAYERS.popover} className="kit-popover pd-size-menu" role="menu" aria-label={`${shape.title} size`}>
      {shapeClasses(shape).map((cls: HomeSizeClass) => {
        const span = shape.classes[cls]!;
        return (
          <button
            key={cls}
            type="button"
            role="menuitemradio"
            aria-checked={cls === current}
            className="pd-menu-item"
            onClick={() => {
              resizeWidget(item.id, storedSizeFor(cls, shape));
              onClose();
            }}
          >
            <span>
              <SizeGlyph span={span} />
              {SIZE_LABEL[cls]}
            </span>
            {cls === current ? <Check size={13} weight="bold" aria-hidden /> : null}
          </button>
        );
      })}
    </AnchoredMenu>
  );
}

/** Edit mode's controls on one card: remove on the corner, Size on the other. The rest of the card drags. */
function EditControls({ item, title }: { item: ProjectWidgetItem; title: string }) {
  const removeWidget = useProjectDashboardStore((s) => s.removeWidget);
  const sizeRef = useRef<HTMLButtonElement | null>(null);
  const [sizeOpen, setSizeOpen] = useState(false);
  const canResize = shapeClasses(PROJECT_WIDGET_CATALOG[item.type]).length > 1;
  return (
    <>
      <button type="button" className="pd-remove-badge" aria-label={`Remove ${title}`} title={`Remove ${title}`} onClick={() => removeWidget(item.id)}>
        <Minus size={12} weight="bold" aria-hidden />
      </button>
      {canResize ? (
        <button ref={sizeRef} type="button" className="pd-size-btn" aria-haspopup="menu" aria-expanded={sizeOpen} onClick={() => setSizeOpen((open) => !open)}>
          <ArrowsOutSimple size={12} aria-hidden />
          Size
        </button>
      ) : null}
      {sizeOpen ? <SizeMenu item={item} anchorRef={sizeRef} onClose={() => setSizeOpen(false)} /> : null}
    </>
  );
}

/**
 * The project page's widget grid: the Home engine's packing (even rows, no
 * gaps, cards fill their cells, no scrolling), drawn in the box the page
 * gives it.
 *
 * Edit mode follows the phone home screen: drag a card to move it, the round
 * minus on its corner removes it, and "Size" picks Small, Medium or Large.
 * A focused card moves with the arrow keys.
 */
export function ProjectWidgetGrid({
  items,
  editing,
  onRequestGallery,
}: {
  items: readonly ProjectWidgetItem[];
  editing: boolean;
  onRequestGallery: () => void;
}) {
  const { failed: dataFailed, retry: retryData } = useProjectDashboardData();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState<{ width: number; height: number } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<HomeDropTarget | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const landingKey = useRef("");
  const moveWidget = useProjectDashboardStore((s) => s.moveWidget);
  const nudgeWidget = useProjectDashboardStore((s) => s.nudgeWidget);
  const removeWidget = useProjectDashboardStore((s) => s.removeWidget);
  const setEditing = useProjectDashboardStore((s) => s.setEditing);

  useLayoutEffect(() => {
    const element = hostRef.current;
    if (!element) return undefined;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      const width = toLayoutPx(rect.width);
      const height = toLayoutPx(rect.height);
      setBox((current) => (current && Math.abs(current.width - width) < 1 && Math.abs(current.height - height) < 1 ? current : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const packedBox = useMemo(() => (box && box.width >= 1 && box.height >= 1 ? packForBox(items, box.width, box.height) : null), [items, box]);
  const packed = packedBox?.result ?? null;
  // The metrics the result was packed at, for drop landings during a drag.
  const metrics = packedBox?.metrics ?? null;

  useEffect(() => {
    if (!editing) {
      setDragId(null);
      setDropTarget(null);
    }
  }, [editing]);

  const endDrag = useCallback(() => {
    setDragId(null);
    setDropTarget(null);
    landingKey.current = "";
  }, []);

  const titleOf = (item: ProjectWidgetItem) => PROJECT_WIDGET_CATALOG[item.type].title;

  const nudge = (item: ProjectWidgetItem, delta: -1 | 1) => {
    const index = items.findIndex((entry) => entry.id === item.id);
    const next = index + delta;
    if (index < 0 || next < 0 || next >= items.length) return;
    nudgeWidget(item.id, delta);
    setAnnouncement(`${titleOf(item)} moved to position ${next + 1} of ${items.length}.`);
  };

  // The same MotionConfig > div shape as the grid below, so React keeps the
  // measured host (and its ResizeObserver) when the last widget goes or the first comes.
  if (items.length === 0 || dataFailed) {
    return (
      <MotionConfig reducedMotion="user">
        <div ref={hostRef} className="pd-grid-host">
          {dataFailed ? (
            // The page's data failed: no widget pretends it has nothing to show.
            <div className="pd-grid-empty">
              <span>The widgets could not load.</span>
              <button type="button" className="pd-action" onClick={retryData}>
                <span>Retry</span>
              </button>
            </div>
          ) : (
            <div className="pd-grid-empty">
              <span>No widgets on this page yet.</span>
              <button type="button" className="pd-action" onClick={onRequestGallery}>
                <Plus size={14} aria-hidden />
                <span>Add widget</span>
              </button>
            </div>
          )}
        </div>
      </MotionConfig>
    );
  }

  const columns = packed?.columns ?? 3;
  const rows = packed?.rows ?? 2;
  const rowPx = packed?.rowPx ?? 220;
  const byId = new Map(items.map((item) => [item.id, item]));
  const hidden = packed?.hidden ?? [];

  return (
    <MotionConfig reducedMotion="user">
      <div ref={hostRef} className="pd-grid-host" data-editing={editing ? "true" : undefined}>
        <div className="pd-sr-only" role="status" aria-live="polite">{announcement}</div>
        <div
          className="pd-grid"
          data-dragging={dragId ? "true" : undefined}
          style={{
            width: packed ? `${packed.width}px` : undefined,
            gridTemplateColumns: `repeat(${columns * 2}, minmax(0, 1fr))`,
            gridTemplateRows: `repeat(${rows}, ${Math.floor(rowPx)}px)`,
            gap: `${GRID_GAP}px`,
            visibility: packed ? undefined : "hidden",
          }}
        >
          {(packed?.placed ?? []).map(({ cell, x, y, w, h }) => {
            const item = byId.get(cell.host.id);
            if (!item) return null;
            const title = titleOf(item);
            const marker = dropTarget?.id === item.id && dragId !== item.id ? dropTarget.side : undefined;
            return (
              <motion.div
                key={item.id}
                layout="position"
                transition={REFLOW}
                className="pd-cell"
                data-drop={marker}
                data-dragged={dragId === item.id ? "true" : undefined}
                style={{ gridColumn: `${x * 2 + 1} / span ${w * 2}`, gridRow: `${y + 1} / span ${h}` }}
              >
              <div
                className="pd-cell-inner"
                draggable={editing}
                tabIndex={editing ? 0 : undefined}
                aria-label={editing ? `${title}. Drag, or use the arrow keys, to move it.` : undefined}
                onKeyDown={editing ? (event) => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                    event.preventDefault();
                    nudge(item, -1);
                  } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                    event.preventDefault();
                    nudge(item, 1);
                  } else if (event.key === "Delete" || event.key === "Backspace") {
                    event.preventDefault();
                    removeWidget(item.id);
                  }
                } : undefined}
                onDragStart={editing ? (event) => {
                  event.dataTransfer.setData(WIDGET_DRAG_MIME, item.id);
                  event.dataTransfer.effectAllowed = "move";
                  landingKey.current = "";
                  setDragId(item.id);
                } : undefined}
                onDragEnd={editing ? endDrag : undefined}
                onDragOver={editing ? (event) => {
                  if (!dragId || !metrics) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  if (dragId === item.id) {
                    landingKey.current = "";
                    if (dropTarget) setDropTarget(null);
                    return;
                  }
                  const rect = event.currentTarget.getBoundingClientRect();
                  const fx = Math.min(0.999, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
                  const fy = Math.min(0.999, Math.max(0, (event.clientY - rect.top) / Math.max(1, rect.height)));
                  const side = fx < 0.5 ? "before" : "after";
                  const spot = { x: x + fx * w, y: y + fy * h };
                  const key = `${item.id}:${side}:${Math.floor(spot.x * 2)}:${Math.floor(spot.y)}`;
                  if (landingKey.current === key) return;
                  landingKey.current = key;
                  const homeItems = asHomeItems(items);
                  setDropTarget(dropLanding(homeItems, dragId, { id: item.id, side }, spot, (next) => {
                    const order = new Map(next.map((entry, index) => [entry.host.id, index]));
                    return packProjectWidgets([...items].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)), metrics);
                  }));
                } : undefined}
                onDrop={editing ? (event) => {
                  event.preventDefault();
                  if (dragId && dropTarget && dropTarget.id !== dragId) {
                    moveWidget(dragId, dropTarget.id, dropTarget.side);
                    setAnnouncement(`${titleOf(byId.get(dragId) ?? item)} moved.`);
                  }
                  endDrag();
                } : undefined}
              >
                <InertWhile editing={editing}>
                  <ProjectWidgetRenderer item={item} />
                </InertWhile>
                {editing ? <EditControls item={item} title={title} /> : null}
              </div>
              </motion.div>
            );
          })}
        </div>
        {hidden.length > 0 ? (
          editing ? (
            <div className="pd-hidden-note" role="group" aria-label="Hidden widgets">
              <EyeSlash size={12} aria-hidden />
              <span>No room for:</span>
              {hidden.map((cell) => {
                const item = byId.get(cell.host.id);
                if (!item) return null;
                return (
                  <span key={item.id} className="pd-hidden-chip">
                    {titleOf(item)}
                    <button type="button" aria-label={`Remove ${titleOf(item)}`} onClick={() => removeWidget(item.id)}>
                      <X size={10} weight="bold" aria-hidden />
                    </button>
                  </span>
                );
              })}
            </div>
          ) : (
            <button type="button" className="pd-hidden-note" onClick={() => setEditing(true)}>
              <EyeSlash size={12} aria-hidden />
              <span>
                {hidden.length} hidden, no room · <u>Edit page</u>
              </span>
            </button>
          )
        ) : null}
      </div>
    </MotionConfig>
  );
}
