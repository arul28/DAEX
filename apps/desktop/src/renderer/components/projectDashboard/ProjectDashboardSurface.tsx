import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ErrorInfo, type ReactNode, type RefObject } from "react";
import { captureError } from "../../../shared/sentry/capture";
import { useNavigate } from "react-router-dom";
import { GitBranch, SlidersHorizontal, X, XCircle } from "@phosphor-icons/react";
import type { LaneSummary } from "../../../shared/types";
import { useAppStore } from "../../state/appStore";
import { useProjectLogo } from "./useProjectLogo";
import { useActiveDashboardScope } from "./useActiveDashboardScope";
import { subscribeComposerTypingActivity } from "../../lib/composerTypingActivity";
import { openLaneInLanesTabPath, openLaneOnMachinePath } from "../../lib/laneNavigation";
import { openExternalUrl } from "../../lib/openExternal";
import { findBundledScene, readScreenPixels, sceneSrcForScreen } from "../../scene/sceneLibrary";
import { Dialog } from "../ui/dialog";
import type { AgentChatPaneComposerHandle } from "../chat/AgentChatPane";
import {
  PROJECT_WIDGET_TYPES,
  projectDashboardScopeKey,
  readProjectDashboardConfig,
  useProjectDashboardStore,
  type DraftContextAttachment,
  type ProjectWidgetItem,
} from "./projectDashboardLayout";
import {
  ProjectDashboardDataScope,
  useProjectDashboardData,
  type DashboardPr,
  type ProjectDashboardActions,
  type ProjectDashboardSnapshot,
  type ProjectHomeIssue,
} from "./projectDashboardData";
import { PROJECT_WIDGET_CATALOG } from "./projectWidgetCatalog";
import "./projectDashboard.css";

// Focus (the default) loads none of these until widgets are on or edit mode opens.
const ProjectWidgetGrid = lazy(() => import("./ProjectWidgetGrid").then((m) => ({ default: m.ProjectWidgetGrid })));
const ProjectEditBar = lazy(() => import("./ProjectEditBar").then((m) => ({ default: m.ProjectEditBar })));
const ProjectWidgetGallery = lazy(() => import("./ProjectWidgetGallery").then((m) => ({ default: m.ProjectWidgetGallery })));
const ProjectWidgetRenderer = lazy(() => import("./projectWidgetRegistry").then((m) => ({ default: m.ProjectWidgetRenderer })));

const TYPING_QUIET_RELEASE_MS = 1_650;
/** Every widget once, so the gallery's previews have their data. */
const GALLERY_ITEMS: ProjectWidgetItem[] = PROJECT_WIDGET_TYPES.map((type) => ({ id: `gallery-${type}`, type, size: "s" }));

function buildProjectStatusLine(snapshot: ProjectDashboardSnapshot | null): string | null {
  if (!snapshot) return null;
  const parts: string[] = [];
  const running = snapshot.chats.filter((c) => c.state === "running").length;
  const waiting = snapshot.chats.filter((c) => c.state === "needs_you").length;
  if (running > 0) parts.push(`${running} ${running === 1 ? "chat is" : "chats are"} working`);
  if (waiting > 0) parts.push(`${waiting} ${waiting === 1 ? "waits" : "wait"} on you`);
  const failing = snapshot.prs.open.filter((pr) => pr.checksStatus === "failing").length;
  if (failing > 0) parts.push(`${failing} ${failing === 1 ? "pull request has" : "pull requests have"} failing checks`);
  if (parts.length === 0) return null;
  const sentence = parts.join(", ");
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
}

/**
 * If the page's data fails (a bug in a widget's data), the page keeps
 * working: it renders without the data scope, so the prompt box stays and
 * widgets show their empty states. Reported once per mount.
 */
class DataScopeBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    captureError(error, {
      tags: { surface: "project-dashboard" },
      fingerprint: ["project-dashboard", "data-scope-crashed"],
      extra: { componentStack: info.componentStack },
      handled: true,
    });
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** The header's one-line summary; reads the page data, so only it re-renders when the data changes. */
function ProjectStatusLine() {
  const { snapshot } = useProjectDashboardData();
  const line = useMemo(() => buildProjectStatusLine(snapshot), [snapshot]);
  return line ? <p className="pd-line">{line}</p> : null;
}

export type ProjectDashboardSurfaceProps = {
  pageActive: boolean;
  lanes: readonly LaneSummary[];
  draftBoxRef: RefObject<AgentChatPaneComposerHandle | null>;
  backdrop: ReactNode;
  startSwitch: ReactNode;
  /** `inline`: the composer sits in the page's flow, sized to its content (the widgets layouts). */
  renderStartSurface: (opts: { aboveComposer?: ReactNode; inline?: boolean }) => ReactNode;
  onSelectSessionId?: (sessionId: string) => void;
  onSelectLaneId?: (laneId: string) => void;
};

/**
 * The Work tab's new-chat page for one project. Focus (the default) is the
 * shipped page with a quiet "Edit page" that shows on hover. With widgets on,
 * the Home grid fills the page under or over the prompt box.
 *
 * Edit mode opens from that hover button, the page's right-click menu
 * (WorkViewArea), the command palette, and Settings › Appearance.
 */
export function ProjectDashboardSurface({
  pageActive,
  lanes,
  draftBoxRef,
  backdrop,
  startSwitch,
  renderStartSurface,
  onSelectSessionId,
  onSelectLaneId,
}: ProjectDashboardSurfaceProps) {
  const navigate = useNavigate();
  const { machineId, projectKey, projectName, defaultBranch, rootPath } = useActiveDashboardScope();
  const projectBinding = useAppStore((s) => s.projectBinding);

  const activateScope = useProjectDashboardStore((s) => s.activateScope);
  const consumeEditRequest = useProjectDashboardStore((s) => s.consumeEditRequest);
  const editRequested = useProjectDashboardStore((s) => s.editRequested);
  // The store holds the page in view. A page for another project tab (parked,
  // or not yet in view) reads its own saved layout, so it never shows, or
  // loads data for, another project's widgets.
  const myScope = projectDashboardScopeKey(machineId, projectKey);
  const owns = useProjectDashboardStore((s) => s.scopeKey === myScope);
  const storeConfig = useProjectDashboardStore((s) => s.config);
  const savedConfig = useMemo(() => (owns ? null : readProjectDashboardConfig(myScope)), [owns, myScope]);
  const config = savedConfig ?? storeConfig;
  const storeEditing = useProjectDashboardStore((s) => s.editing);
  const editing = owns && storeEditing;
  const setEditing = useProjectDashboardStore((s) => s.setEditing);
  const expandedWidgetId = useProjectDashboardStore((s) => s.expandedWidgetId);
  const setExpandedWidgetId = useProjectDashboardStore((s) => s.setExpandedWidgetId);
  const draftContext = useProjectDashboardStore((s) => s.draftContext);
  const setDraftContext = useProjectDashboardStore((s) => s.setDraftContext);

  useEffect(() => {
    if (!pageActive) return;
    activateScope(machineId, projectKey, projectName);
    consumeEditRequest();
  }, [pageActive, activateScope, consumeEditRequest, editRequested, machineId, projectKey, projectName]);

  const [galleryOpen, setGalleryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const quietTimerRef = useRef<number | null>(null);

  const widgetsOn = config.style === "widgets";
  // Data stays loaded while widgets are on; live updates run only while the page is in view.
  const dataEnabled = widgetsOn || galleryOpen;

  // The attached check belongs to this draft: when this page leaves view (the
  // draft was sent, or another chat opened), it goes with it.
  const wasActiveRef = useRef(pageActive);
  useEffect(() => {
    if (wasActiveRef.current && !pageActive && owns) setDraftContext(null);
    wasActiveRef.current = pageActive;
  }, [pageActive, owns, setDraftContext]);

  useEffect(() => {
    if (!editing) {
      setSettingsOpen(false);
      setGalleryOpen(false);
    }
  }, [editing]);

  const clearTypingQuiet = useCallback(() => {
    if (quietTimerRef.current != null) {
      window.clearTimeout(quietTimerRef.current);
      quietTimerRef.current = null;
    }
    if (surfaceRef.current) delete surfaceRef.current.dataset.typingQuiet;
  }, []);

  // While you type, the widgets step back: a data attribute on the page, no React render per key.
  useEffect(() => {
    if (!pageActive || !widgetsOn || editing) {
      clearTypingQuiet();
      return undefined;
    }
    const unsubscribe = subscribeComposerTypingActivity(() => {
      if (!surfaceRef.current) return;
      surfaceRef.current.dataset.typingQuiet = "true";
      if (quietTimerRef.current != null) window.clearTimeout(quietTimerRef.current);
      quietTimerRef.current = window.setTimeout(clearTypingQuiet, TYPING_QUIET_RELEASE_MS);
    });
    return () => {
      unsubscribe();
      clearTypingQuiet();
    };
  }, [pageActive, widgetsOn, editing, clearTypingQuiet]);

  const fillPrompt = useCallback(
    (text: string, context?: DraftContextAttachment | null) => {
      if (context !== undefined) setDraftContext(context);
      draftBoxRef.current?.setDraft(text);
    },
    [draftBoxRef, setDraftContext],
  );

  const actions = useMemo<ProjectDashboardActions>(
    () => ({
      // Opens that pull request in the PRs tab: by DAEX's id when a lane tracks
      // it, else by its number in this project's repository.
      openPr: (pr: DashboardPr) => {
        navigate(pr.tracked ? `/prs?prId=${encodeURIComponent(pr.tracked.id)}` : `/prs?pr=${pr.number}`);
      },
      // A lane on another machine opens on that machine's slot; the Work page's
      // handler opens a lane here; with neither, the Lanes tab itself.
      openLane: (laneId: string, machineId?: string | null) => {
        if (machineId) navigate(openLaneOnMachinePath(laneId, machineId));
        else if (onSelectLaneId) onSelectLaneId(laneId);
        else navigate(openLaneInLanesTabPath(laneId));
      },
      openChat: (sessionId: string) => {
        if (onSelectSessionId) onSelectSessionId(sessionId);
        else navigate("/work");
      },
      openIssue: (issue: ProjectHomeIssue) => {
        if (issue.url) openExternalUrl(issue.url);
        else fillPrompt(`Work on ${issue.label}: ${issue.title}`);
      },
      openRoute: (route: string) => navigate(route),
      openUrl: (url: string) => openExternalUrl(url),
      fillPrompt,
    }),
    [navigate, onSelectLaneId, onSelectSessionId, fillPrompt],
  );

  const projectLogo = useProjectLogo(rootPath, projectBinding, pageActive && config.showTitle);
  const dataArgs = useMemo(
    () => ({
      enabled: dataEnabled,
      active: pageActive,
      projectKey,
      projectName,
      projectRoot: rootPath,
      defaultBranch,
      thisMachineName: "This computer",
      lanes,
      widgets: galleryOpen ? GALLERY_ITEMS : config.items,
    }),
    [dataEnabled, pageActive, projectKey, projectName, rootPath, defaultBranch, lanes, galleryOpen, config.items],
  );

  const customWallpaper = useMemo(() => {
    const id = config.look.wallpaperId;
    if (!id) return null;
    const bundled = findBundledScene(id);
    if (!bundled) return null;
    return (
      <div className="pd-wallpaper" aria-hidden>
        <img src={sceneSrcForScreen(bundled, readScreenPixels())} alt="" style={{ objectPosition: bundled.position }} />
        <div className="pd-wallpaper-veil" style={{ opacity: config.look.wallpaperDim / 100 }} />
      </div>
    );
  }, [config.look.wallpaperId, config.look.wallpaperDim]);

  const accentStyle = useMemo<CSSProperties | undefined>(
    () => (config.look.accentColor ? ({ "--color-accent": config.look.accentColor } as CSSProperties) : undefined),
    [config.look.accentColor],
  );

  const editHint = (
    <button type="button" className="pd-edit-hint" onClick={() => setEditing(true)} aria-label="Edit page" title="Edit page">
      <SlidersHorizontal size={14} aria-hidden />
    </button>
  );

  const draftContextNode = draftContext && owns ? (
    <div className="pd-context">
      <span className="pd-context-chip">
        <XCircle size={12} weight="fill" className="pd-tone-danger" aria-hidden />
        <span>{draftContext.label}</span>
        {draftContext.branch ? (
          <span className="pd-context-branch">
            <GitBranch size={11} aria-hidden />
            {draftContext.branch}
          </span>
        ) : null}
        <button type="button" aria-label="Remove the attached check" onClick={() => setDraftContext(null)}>
          <X size={10} weight="bold" aria-hidden />
        </button>
      </span>
    </div>
  ) : null;

  const switchNode = (
    <div className="pd-switch" data-draft-depart="rise">
      {startSwitch}
    </div>
  );
  const switchAtPage = config.switchPlacement === "page";
  const switchAtPrompt = config.switchPlacement === "prompt";

  const grid = (
    <div className="pd-widgets">
      <Suspense fallback={null}>
        <ProjectWidgetGrid items={config.items} editing={editing} onRequestGallery={() => setGalleryOpen(true)} />
      </Suspense>
    </div>
  );

  const showHead = config.showTitle || editing;
  const layout: "focus" | "top" | "bottom" = widgetsOn ? config.promptPlacement : "focus";
  // Work keeps more than one new-chat page mounted; only the one in view opens the full view.
  const expandedItem = pageActive && expandedWidgetId ? config.items.find((item) => item.id === expandedWidgetId) ?? null : null;

  const page = (
    <div
      ref={surfaceRef}
      className="pd-surface"
      data-style={config.style}
      data-editing={editing ? "true" : undefined}
      style={accentStyle}
    >
      {customWallpaper ?? backdrop}

      {showHead ? (
        <header className="pd-head">
          {config.showTitle ? (
            <div className="pd-head-id">
              {projectLogo ? <img className="pd-logo" src={projectLogo} alt="" draggable={false} /> : null}
              <div className="pd-head-text">
                <h1 className="pd-title">
                  {config.look.accentColor && !projectLogo ? <span className="pd-title-mark" aria-hidden /> : null}
                  {projectName}
                </h1>
                {widgetsOn ? <ProjectStatusLine /> : null}
              </div>
            </div>
          ) : (
            <span />
          )}
          {editing ? (
            <Suspense fallback={null}>
              <ProjectEditBar
                settingsOpen={settingsOpen}
                onSettingsOpenChange={setSettingsOpen}
                onOpenGallery={() => {
                  setSettingsOpen(false);
                  setGalleryOpen(true);
                }}
              />
            </Suspense>
          ) : null}
        </header>
      ) : null}
      {editing ? null : editHint}

      {/* One tree for every layout: the prompt box keeps its place (the
          middle child of .pd-layout), so changing the layout or opening
          edit mode never remounts the composer or loses its draft setup. */}
      <div className="pd-body">
        {switchAtPage || (!widgetsOn && switchAtPrompt) ? <div className="pd-switch-row">{switchNode}</div> : null}
        <div className="pd-layout" data-layout={layout}>
          {layout === "bottom" ? grid : null}
          <div className="pd-prompt" data-project-dashboard-prompt="" onBlurCapture={clearTypingQuiet}>
            {widgetsOn && switchAtPrompt ? switchNode : null}
            <div className="pd-prompt-box" data-start-content="">
              {renderStartSurface({ aboveComposer: draftContextNode ?? undefined, inline: widgetsOn })}
            </div>
          </div>
          {layout === "top" ? grid : null}
        </div>
      </div>

      {galleryOpen ? (
        <Suspense fallback={null}>
          <ProjectWidgetGallery open={galleryOpen} onOpenChange={setGalleryOpen} />
        </Suspense>
      ) : null}

      {expandedItem ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setExpandedWidgetId(null);
          }}
          title={PROJECT_WIDGET_CATALOG[expandedItem.type].title}
          width={760}
        >
          <Suspense fallback={null}>
            <ProjectWidgetRenderer item={expandedItem} expanded />
          </Suspense>
        </Dialog>
      ) : null}
    </div>
  );

  return (
    <DataScopeBoundary fallback={page}>
      <ProjectDashboardDataScope args={dataArgs} actions={actions}>
        {page}
      </ProjectDashboardDataScope>
    </DataScopeBoundary>
  );
}
