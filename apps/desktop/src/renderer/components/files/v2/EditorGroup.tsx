import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowSquareOut, CaretRight, CircleNotch, Clipboard, Copy, CopySimple, DownloadSimple, FloppyDisk, PushPin, SplitHorizontal, X, XCircle } from "@phosphor-icons/react";
import type { LaneSummary } from "../../../../shared/types";
import { modifierKeyLabel, revealLabel } from "../../../lib/platform";
import { getLaneAccent } from "../../lanes/laneColorPalette";
import { COLORS } from "../../lanes/laneDesignTokens";
import { getFileIcon, useFileIconColor } from "../filePresentation";
import type { MonacoModelRegistry } from "../monacoModelRegistry";
import type { EditorGroup as EditorGroupModel, EditorTab } from "./editorGroupsStore";
import type { TabWorkspaceContext } from "./EditorGroups";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import type { FilesTabScope } from "./filesTabScope";
import { filterTabsForScope, isLaneGroupBoundary, orderTabsByLane } from "./tabDisplayOrder";
import { useEditorSave } from "./EditorSaveProvider";
import { viewerIsEditable } from "./viewerRegistry";
import { ViewerHost } from "./ViewerHost";
import type { PinnedFilesApi } from "./pinnedFilesApi";
import { DiffViewer } from "./viewers/DiffViewer";
import type { EditorApi, EditorThemeMode } from "./viewers/types";
import { joinDisplayPath } from "./pathDisplay";
import { plainErrorText } from "../../../lib/plainError";
import { BRAND } from "../../../../shared/brand";
import { openCopyToResourceDialog } from "./copyToResourceStore";
import {
  basenameOfPath,
  canCopyFile,
  formatTransferSourceLabel,
  runFileCopy,
  runWorkspaceDownload,
} from "./fileTransfer";

export type EditorGroupProps = {
  /** Files API bound to the machine that owns these tabs. */
  files: PinnedFilesApi;
  group: EditorGroupModel;
  isActiveGroup: boolean;
  explorerWorkspaceId: string;
  explorerLaneId: string | null;
  lanes: LaneSummary[];
  tabScope: FilesTabScope;
  checkingFolders: boolean;
  resolveTabContext: (tab: EditorTab) => TabWorkspaceContext | null;
  theme: EditorThemeMode;
  registry: MonacoModelRegistry;
  dirtyTabIds: ReadonlySet<string>;
  reloadTokensByTabId: Readonly<Record<string, number>>;
  onActivateTab: (groupId: string, tabId: string) => void;
  onCloseTab: (groupId: string, tabId: string) => void;
  onCloseOthers: (groupId: string, tabId: string) => void;
  onPinTab: (groupId: string, tabId: string) => void;
  onSplitTab: (groupId: string, tabId: string) => void;
  onPromoteTab: (groupId: string, tabId: string) => void;
  onFocusGroup: (groupId: string) => void;
  onSplit: (groupId: string) => void;
  onDirtyChange: (tabId: string, dirty: boolean) => void;
  onError: (message: string) => void;
  onTabDragStart: (groupId: string, tabId: string) => void;
  onTabDragEnd: () => void;
  onTabDrop: (groupId: string) => void;
  isTabDragging: boolean;
  onBodyDrop: (targetGroupId: string, side: "left" | "right" | "center") => void;
  /** Pinned to the right end of the tab row, outside the scrolling tabs. */
  tabRowTrailing?: React.ReactNode;
};

type DropZone = "left" | "right" | "center";

function laneAccentForTab(tab: EditorTab, lanes: readonly LaneSummary[]): string {
  const lane = tab.laneId ? lanes.find((entry) => entry.id === tab.laneId) : null;
  const fallbackIndex = tab.laneId ? lanes.findIndex((entry) => entry.id === tab.laneId) : 0;
  return getLaneAccent(lane, fallbackIndex >= 0 ? fallbackIndex : 0);
}

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true'], [role='textbox']"));
}

export function EditorGroup(props: EditorGroupProps) {
  const { group, dirtyTabIds, onError, registry, resolveTabContext } = props;
  const saveEditor = useEditorSave();
  const groupRef = useRef<HTMLDivElement | null>(null);
  const editorApis = useRef<Map<string, EditorApi>>(new Map());
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: string } | null>(null);
  const [diffTabIds, setDiffTabIds] = useState<Set<string>>(new Set());
  const [downloadingTabId, setDownloadingTabId] = useState<string | null>(null);
  // Tabs whose loaded content cannot be saved as text (not UTF-8, partial,
  // binary): no Save button, and Cmd+S does nothing.
  const [readOnlyTabIds, setReadOnlyTabIds] = useState<ReadonlySet<string>>(() => new Set());
  const setTabEditable = useCallback((tabId: string, editable: boolean) => {
    setReadOnlyTabIds((prev) => {
      if (prev.has(tabId) !== editable) return prev;
      const next = new Set(prev);
      if (editable) next.delete(tabId);
      else next.add(tabId);
      return next;
    });
  }, []);

  const displayTabs = useMemo(() => {
    const filtered = filterTabsForScope(group.tabs, props.tabScope, props.explorerLaneId, props.explorerWorkspaceId);
    return props.tabScope === "all" ? orderTabsByLane(filtered, props.lanes) : filtered;
  }, [group.tabs, props.explorerLaneId, props.explorerWorkspaceId, props.lanes, props.tabScope]);

  const activeTab = useMemo(() => {
    const fromGroup = group.tabs.find((t) => t.id === group.activeTabId) ?? null;
    if (props.tabScope === "all") return fromGroup;
    if (!fromGroup) return null;
    if (displayTabs.some((tab) => tab.id === fromGroup.id)) return fromGroup;
    return displayTabs[displayTabs.length - 1] ?? null;
  }, [displayTabs, group.activeTabId, group.tabs, props.tabScope]);
  const activeContext = activeTab ? resolveTabContext(activeTab) : null;
  const activeCanSave = activeTab != null && viewerIsEditable(activeTab.viewerKind) && !readOnlyTabIds.has(activeTab.id);
  const diffAvailable = !!activeContext?.laneId && activeTab?.viewerKind === "code";
  const activeInDiff = !!activeTab && diffAvailable && diffTabIds.has(activeTab.id);
  const toggleDiff = (tabId: string) =>
    setDiffTabIds((prev) => {
      const next = new Set(prev);
      if (next.has(tabId)) next.delete(tabId);
      else next.add(tabId);
      return next;
    });

  const downloadTab = useCallback(
    async (tab: EditorTab, ctx: TabWorkspaceContext) => {
      if (downloadingTabId) return;
      setDownloadingTabId(tab.id);
      try {
        await runWorkspaceDownload({
          files: props.files,
          workspaceId: ctx.workspaceId,
          path: tab.path,
          fileName: basenameOfPath(tab.path, tab.title),
        });
      } finally {
        setDownloadingTabId((current) => (current === tab.id ? null : current));
      }
    },
    [downloadingTabId, props.files],
  );

  const copyFile = (tab: EditorTab, ctx: TabWorkspaceContext) =>
    void runFileCopy({ files: props.files, workspaceId: ctx.workspaceId, path: tab.path });

  const openCopyForTab = useCallback(
    (tab: EditorTab, ctx: TabWorkspaceContext) => {
      openCopyToResourceDialog({
        sourcePin: props.files.pin,
        sourceWorkspaceId: ctx.workspaceId,
        sourcePath: tab.path,
        isDirectory: false,
        sourceLabel: formatTransferSourceLabel(props.files.pin),
      });
    },
    [props.files.pin],
  );

  const tabMenuItems = (tabId: string): ContextMenuItem[] => {
    const tab = group.tabs.find((t) => t.id === tabId);
    if (!tab) return [];
    const ctx = resolveTabContext(tab);
    if (!ctx) return [{ type: "item", label: "Close", icon: <X size={13} />, onClick: () => props.onCloseTab(group.id, tabId) }];
    const pinned = tab.pinned;
    const name = tab.path.split("/").filter(Boolean).pop() ?? tab.path;
    return [
      { type: "item", label: "Close", icon: <X size={13} />, onClick: () => props.onCloseTab(group.id, tabId) },
      { type: "item", label: "Close others", icon: <XCircle size={13} />, onClick: () => props.onCloseOthers(group.id, tabId), disabled: group.tabs.length <= 1 },
      { type: "separator" },
      { type: "item", label: pinned ? "Pinned" : "Pin", icon: <PushPin size={13} weight={pinned ? "fill" : "regular"} />, onClick: () => props.onPinTab(group.id, tabId), disabled: pinned },
      { type: "item", label: "Split right", icon: <SplitHorizontal size={13} />, onClick: () => props.onSplitTab(group.id, tabId), disabled: group.tabs.length <= 1 },
      { type: "separator" },
      { type: "item", label: "Download…", icon: <DownloadSimple size={13} />, onClick: () => void downloadTab(tab, ctx), disabled: downloadingTabId !== null },
      ...(canCopyFile() ? [{ type: "item" as const, label: "Copy file", icon: <Clipboard size={13} />, onClick: () => copyFile(tab, ctx) }] : []),
      { type: "item", label: "Copy to…", icon: <CopySimple size={13} />, onClick: () => openCopyForTab(tab, ctx) },
      { type: "separator" },
      { type: "item", label: "Copy path", icon: <Copy size={13} />, onClick: () => void window.ade.app.writeClipboardText?.(joinDisplayPath(ctx.rootPath, tab.path)) },
      { type: "item", label: "Copy relative path", icon: <Copy size={13} />, onClick: () => void window.ade.app.writeClipboardText?.(tab.path) },
      { type: "item", label: "Copy name", icon: <Copy size={13} />, onClick: () => void window.ade.app.writeClipboardText?.(name) },
      {
        type: "item",
        label: revealLabel,
        icon: <ArrowSquareOut size={13} />,
        onClick: () => void window.ade.app.openPathInEditor?.({ rootPath: ctx.rootPath, relativePath: tab.path, target: "finder" }, ctx.pathPin).catch(() => {}),
        disabled: !ctx.canRevealInFinder,
      },
    ];
  };

  const registerApi = (tabId: string, api: EditorApi | null) => {
    if (api) editorApis.current.set(tabId, api);
    else editorApis.current.delete(tabId);
  };

  const saveActive = useCallback(() => {
    if (!activeTab || !activeContext || !activeCanSave) return;
    const api = editorApis.current.get(activeTab.id);
    if (api) {
      void api.save().catch((err) => {
        onError(plainErrorText(err, `${BRAND.NAME} couldn't save the file.`));
      });
      return;
    }
    // Without a mounted editor API this fallback only has the retained Monaco
    // model to save. A clean model may be stale (external edits reload the tab
    // content, not the parked model), so only unsaved edits are written —
    // saving a clean tab must never revert an external change.
    if (!registry.isDirty(activeTab.id)) return;
    void saveEditor({ tabId: activeTab.id, workspaceId: activeContext.workspaceId, path: activeTab.path });
  }, [activeCanSave, activeContext, activeTab, onError, registry, saveEditor]);

  useEffect(() => {
    // Installed for every text kind, read-only or not: Cmd+S is the app's even
    // when it saves nothing, never the browser's "Save Page As" (web client).
    if (!props.isActiveGroup || !activeTab || !viewerIsEditable(activeTab.viewerKind)) return;
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.shiftKey || event.altKey || (event.key !== "s" && event.key !== "S")) return;
      const target = event.target;
      if (!(target instanceof Node) || !groupRef.current?.contains(target)) return;
      if (isTextInputTarget(target)) return;
      if (target instanceof Element && target.closest("[data-testid='files-v2-code-editor']")) return;
      event.preventDefault();
      saveActive();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeTab, props.isActiveGroup, saveActive]);

  return (
    <div
      ref={groupRef}
      className="flex h-full min-h-0 min-w-0 flex-col"
      onMouseDown={() => props.onFocusGroup(group.id)}
      style={{ outline: props.isActiveGroup ? `1px solid ${COLORS.accentBorder}` : "none", outlineOffset: -1 }}
    >
      <div
        className="flex shrink-0 items-stretch border-b"
        style={{ borderColor: COLORS.border, background: COLORS.recessedBg }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={() => props.onTabDrop(group.id)}
      >
        <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto">
          {displayTabs.length === 0 ? (
            <div className="px-3 py-1.5 text-xs" style={{ color: COLORS.textDim }}>No open files</div>
          ) : (
            displayTabs.map((tab, index) => (
              <TabButton
                key={tab.id}
                tab={tab}
                active={tab.id === activeTab?.id}
                dirty={dirtyTabIds.has(tab.id)}
                laneAccent={props.tabScope === "all" ? laneAccentForTab(tab, props.lanes) : undefined}
                showLaneDivider={props.tabScope === "all" && isLaneGroupBoundary(displayTabs, index)}
                onActivate={() => props.onActivateTab(group.id, tab.id)}
                onClose={() => props.onCloseTab(group.id, tab.id)}
                onPromote={() => props.onPromoteTab(group.id, tab.id)}
                onDragStart={() => props.onTabDragStart(group.id, tab.id)}
                onDragEnd={props.onTabDragEnd}
                onContextMenu={(x, y) => setTabMenu({ x, y, tabId: tab.id })}
              />
            ))
          )}
        </div>
        {props.tabRowTrailing ? <div className="flex shrink-0 items-center px-1.5">{props.tabRowTrailing}</div> : null}
      </div>

      {activeTab && activeContext ? (
        <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1 text-xs" style={{ borderColor: COLORS.border }}>
          <Breadcrumb path={activeTab.path} />
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {diffAvailable ? (
              <div className="mr-1 inline-flex items-center overflow-hidden rounded" style={{ border: `1px solid ${COLORS.border}` }}>
                {(["edit", "diff"] as const).map((m) => {
                  const isOn = m === "diff" ? activeInDiff : !activeInDiff;
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => toggleDiff(activeTab.id)}
                      className="px-2 py-0.5 text-[11px] font-medium"
                      style={{ color: isOn ? "var(--color-accent-fg)" : COLORS.textMuted, background: isOn ? COLORS.accent : "transparent" }}
                    >
                      {m === "edit" ? "Edit" : "Diff"}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {activeCanSave ? (
              <button type="button" onClick={saveActive} title={`Save (${modifierKeyLabel}+S)`} className="rounded p-1 hover:bg-fg/5" style={{ color: COLORS.textMuted }}>
                <FloppyDisk size={14} />
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void downloadTab(activeTab, activeContext)}
              disabled={downloadingTabId !== null}
              title="Download…"
              aria-label="Download file"
              data-testid="files-editor-download"
              className="rounded p-1 hover:bg-fg/5 disabled:opacity-45"
              style={{ color: COLORS.textMuted }}
            >
              {downloadingTabId === activeTab.id ? (
                <CircleNotch size={14} className="animate-spin" />
              ) : (
                <DownloadSimple size={14} />
              )}
            </button>
            {canCopyFile() && (
              <button
                type="button"
                onClick={() => copyFile(activeTab, activeContext)}
                title="Copy saved file to clipboard"
                aria-label="Copy file"
                className="rounded p-1 hover:bg-fg/5"
                style={{ color: COLORS.textMuted }}
              >
                <Clipboard size={14} />
              </button>
            )}
            <button
              type="button"
              onClick={() => openCopyForTab(activeTab, activeContext)}
              title="Copy to another computer or lane…"
              aria-label="Copy to another computer or lane"
              data-testid="files-editor-copy-to"
              className="rounded p-1 hover:bg-fg/5"
              style={{ color: COLORS.textMuted }}
            >
              <CopySimple size={14} />
            </button>
            <button type="button" onClick={() => props.onSplit(group.id)} title="Split editor" className="rounded p-1 hover:bg-fg/5" style={{ color: COLORS.textMuted }}>
              <SplitHorizontal size={14} />
            </button>
          </div>
        </div>
      ) : null}

      <div className="relative min-h-0 min-w-0 flex-1">
        {activeTab && !activeContext ? (
          <div className="flex h-full flex-col gap-2 p-3 text-sm">
            <p role="status">{props.checkingFolders ? "Checking local folder…" : "Reopen this folder from your computer to access its files."}</p>
            {registry.isDirty(activeTab.id) && (
              <textarea readOnly aria-label="Unsaved changes" className="min-h-0 flex-1 bg-transparent font-mono" value={registry.getValue(activeTab.id) ?? ""} />
            )}
          </div>
        ) : activeTab && activeContext && activeInDiff && activeContext.laneId ? (
          <DiffViewer laneId={activeContext.laneId} path={activeTab.path} theme={props.theme} pin={props.files.pin} />
        ) : activeTab && activeContext ? (
          <ViewerHost
            workspaceId={activeContext.workspaceId}
            files={props.files}
            rootPath={activeContext.rootPath}
            pathPin={activeContext.pathPin}
            tab={activeTab}
            theme={props.theme}
            registry={props.registry}
            reloadToken={props.reloadTokensByTabId[activeTab.id] ?? 0}
            onDirtyChange={props.onDirtyChange}
            onEdit={(tabId) => props.onPromoteTab(group.id, tabId)}
            onRegisterEditorApi={registerApi}
            onEditableChange={setTabEditable}
            onError={props.onError}
          />
        ) : (
          <div className="flex h-full items-center justify-center text-sm" style={{ color: COLORS.textDim }}>
            Select a file
          </div>
        )}

        {props.isTabDragging ? (
          <div
            className="absolute inset-0 z-10"
            onDragOver={(e) => {
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              const x = (e.clientX - r.left) / r.width;
              setDropZone(x < 0.28 ? "left" : x > 0.72 ? "right" : "center");
            }}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) setDropZone(null);
            }}
            onDrop={() => {
              if (dropZone) props.onBodyDrop(group.id, dropZone);
              setDropZone(null);
            }}
          >
            {dropZone ? (
              <div
                className="absolute transition-all"
                style={{
                  top: 0,
                  bottom: 0,
                  left: dropZone === "right" ? "50%" : 0,
                  right: dropZone === "left" ? "50%" : 0,
                  background: "color-mix(in srgb, var(--color-accent) 18%, transparent)",
                  border: `2px solid ${COLORS.accent}`,
                  borderRadius: 8,
                  pointerEvents: "none",
                }}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      {tabMenu ? (
        <ContextMenu x={tabMenu.x} y={tabMenu.y} items={tabMenuItems(tabMenu.tabId)} onClose={() => setTabMenu(null)} />
      ) : null}
    </div>
  );
}

function TabButton({
  tab,
  active,
  dirty,
  laneAccent,
  showLaneDivider,
  onActivate,
  onClose,
  onPromote,
  onDragStart,
  onDragEnd,
  onContextMenu,
}: {
  tab: EditorTab;
  active: boolean;
  dirty: boolean;
  laneAccent?: string;
  showLaneDivider?: boolean;
  onActivate: () => void;
  onClose: () => void;
  onPromote: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onContextMenu: (x: number, y: number) => void;
}) {
  const fileIconColorFor = useFileIconColor();
  const { icon: Icon, color } = getFileIcon(tab.title);
  return (
    <div
      role="tab"
      aria-selected={active}
      draggable
      onDragStart={(e) => {
        try { e.dataTransfer.setData("text/plain", tab.id); e.dataTransfer.effectAllowed = "move"; } catch { /* ignore */ }
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e.clientX, e.clientY);
      }}
      onClick={onActivate}
      onDoubleClick={onPromote}
      onAuxClick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          onClose();
        }
      }}
      className="group flex shrink-0 cursor-pointer items-center gap-1.5 border-r px-2.5 py-1.5 text-xs"
      style={{
        borderColor: COLORS.border,
        borderLeft: laneAccent ? `2px solid ${laneAccent}` : showLaneDivider ? `2px solid ${COLORS.border}` : undefined,
        marginLeft: showLaneDivider ? 4 : undefined,
        background: active ? COLORS.cardBg : "transparent",
        color: active ? COLORS.textPrimary : COLORS.textMuted,
        fontStyle: tab.preview ? "italic" : "normal",
        maxWidth: 200,
      }}
      title={tab.path}
    >
      <Icon size={13} color={fileIconColorFor(color)} weight="regular" />
      <span className="truncate">{tab.title}</span>
      {dirty ? (
        <span className="ml-0.5 inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: COLORS.textMuted }} />
      ) : null}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="ml-0.5 rounded p-0.5 opacity-0 hover:bg-fg/10 group-hover:opacity-100"
        style={{ color: COLORS.textMuted }}
        aria-label={`Close ${tab.title}`}
      >
        <X size={11} />
      </button>
    </div>
  );
}

function Breadcrumb({ path }: { path: string }) {
  const segments = path.split("/").filter(Boolean);
  return (
    <div className="flex min-w-0 items-center gap-0.5 truncate" style={{ color: COLORS.textDim }}>
      {segments.map((seg, i) => (
        <React.Fragment key={i}>
          {i > 0 ? <CaretRight size={10} /> : null}
          <span className={i === segments.length - 1 ? "" : "truncate"} style={{ color: i === segments.length - 1 ? COLORS.textMuted : COLORS.textDim }}>
            {seg}
          </span>
        </React.Fragment>
      ))}
    </div>
  );
}
