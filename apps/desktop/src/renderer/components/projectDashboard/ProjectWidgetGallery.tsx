import { useEffect, useMemo, useRef, useState } from "react";
import { Check, MagnifyingGlass, Plus, SquaresFour, X } from "@phosphor-icons/react";
import { Dialog } from "../ui/dialog";
import { useProjectDashboardStore, type ProjectWidgetItem, type ProjectWidgetType } from "./projectDashboardLayout";
import { PROJECT_GALLERY_ORDER, PROJECT_WIDGET_CATALOG, PROJECT_WIDGET_CATEGORIES, type ProjectWidgetCategory } from "./projectWidgetCatalog";
import { ProjectWidgetRenderer } from "./projectWidgetRegistry";
import { ProjectWidgetPreviewContext } from "./widgets/ProjectWidgetCard";

/**
 * The real widget, small, with this project's data: the page's own snapshot,
 * so opening the gallery asks for nothing new. It mounts once it scrolls into
 * view, and it is inert: no clicks, no saved settings, nothing started.
 */
function LivePreview({ type }: { type: ProjectWidgetType }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const item = useMemo<ProjectWidgetItem>(() => ({ id: `preview-${type}`, type, size: "s" }), [type]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    element.inert = true;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: "120px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={ref} className="pd-gallery-preview" aria-hidden>
      {visible ? (
        <ProjectWidgetPreviewContext.Provider value>
          <ProjectWidgetRenderer item={item} preview />
        </ProjectWidgetPreviewContext.Provider>
      ) : null}
    </div>
  );
}

/**
 * Add widget: the project's widgets by category, each shown as itself with
 * real data. "Add" puts it on the page at Small; the grid grows it into the
 * room, and its Size button changes it later.
 */
export function ProjectWidgetGallery({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const items = useProjectDashboardStore((s) => s.config.items);
  const projectName = useProjectDashboardStore((s) => s.projectName);
  const addWidget = useProjectDashboardStore((s) => s.addWidget);
  const [category, setCategory] = useState<ProjectWidgetCategory | "all">("all");
  const [query, setQuery] = useState("");

  const onPage = useMemo(() => new Set(items.map((item) => item.type)), [items]);
  const counts = useMemo(() => {
    const map = new Map<ProjectWidgetCategory, number>();
    for (const type of PROJECT_GALLERY_ORDER) {
      const cat = PROJECT_WIDGET_CATALOG[type].category;
      map.set(cat, (map.get(cat) ?? 0) + 1);
    }
    return map;
  }, []);

  const needle = query.trim().toLowerCase();
  const visible = PROJECT_GALLERY_ORDER.filter((type) => {
    const meta = PROJECT_WIDGET_CATALOG[type];
    if (category !== "all" && meta.category !== category) return false;
    return !needle || `${meta.title} ${meta.description}`.toLowerCase().includes(needle);
  });

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add widget"
      hideHeader
      width={980}
      height="min(740px, 88vh)"
      bodyPadding={false}
      scrollBody={false}
      panelClassName="pd-gallery-panel"
    >
      <div className="pd-gallery">
        <aside className="pd-gallery-rail">
          <label className="pd-gallery-search">
            <MagnifyingGlass size={14} aria-hidden />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search widgets" aria-label="Search widgets" />
          </label>
          <nav className="pd-gallery-cats" aria-label="Widget categories">
            <button type="button" aria-current={category === "all" ? "true" : undefined} onClick={() => setCategory("all")}>
              <SquaresFour size={14} aria-hidden />
              <span>All widgets</span>
              <span className="pd-gallery-cat-count kit-num">{PROJECT_GALLERY_ORDER.length}</span>
            </button>
            {PROJECT_WIDGET_CATEGORIES.map((cat) => (
              <button key={cat.id} type="button" aria-current={category === cat.id ? "true" : undefined} onClick={() => setCategory(cat.id)}>
                <span className="pd-cat-dot" data-cat={cat.id} aria-hidden />
                <span>{cat.label}</span>
                <span className="pd-gallery-cat-count kit-num">{counts.get(cat.id) ?? 0}</span>
              </button>
            ))}
          </nav>
          <div className="pd-gallery-rail-foot">
            <span className="pd-gallery-rail-label">{projectName}</span>
            <span>
              {items.length} {items.length === 1 ? "widget" : "widgets"} on the page
            </span>
          </div>
        </aside>
        <section className="pd-gallery-main">
          <header className="pd-gallery-main-head">
            <div className="pd-gallery-main-title">
              <h2>{category === "all" ? "Add widget" : PROJECT_WIDGET_CATEGORIES.find((c) => c.id === category)?.label}</h2>
              <span>Shown with {projectName}'s data</span>
            </div>
            <button type="button" className="pd-close-btn" aria-label="Close" onClick={() => onOpenChange(false)}>
              <X size={15} weight="bold" aria-hidden />
            </button>
          </header>
          <div className="pd-gallery-grid">
            {visible.map((type) => {
              const meta = PROJECT_WIDGET_CATALOG[type];
              const added = onPage.has(type);
              return (
                <article key={type} className="pd-gallery-card" data-added={added ? "true" : undefined}>
                  <LivePreview type={type} />
                  <div className="pd-gallery-card-foot">
                    <div className="pd-gallery-card-text">
                      <strong>{meta.title}</strong>
                      <span>{meta.description}</span>
                    </div>
                    {added ? (
                      <span className="pd-gallery-onpage">
                        <Check size={12} weight="bold" aria-hidden /> On the page
                      </span>
                    ) : (
                      <button type="button" className="pd-gallery-add" onClick={() => addWidget(type, "s")}>
                        <Plus size={12} weight="bold" aria-hidden /> Add
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      </div>
    </Dialog>
  );
}
