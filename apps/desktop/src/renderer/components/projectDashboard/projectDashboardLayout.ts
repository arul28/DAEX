import { create } from "zustand";
import { moveCell as moveHomeCell, nudgeCell as nudgeHomeCell, type HomeLayoutItem } from "../home/homeLayout";

/**
 * The Work tab's new-chat page, per machine and per project. Stored in this
 * computer's localStorage (a screen-shaped preference, never synced).
 *
 * The default is Focus with no widgets: today's new-chat page, at no extra
 * cost. "Widgets" puts a grid of project widgets on the page, with the prompt
 * box at the top or the bottom.
 */

export const PROJECT_DASHBOARD_STORAGE_PREFIX = "ade.projectDashboard.v1";
export const PROJECT_DASHBOARD_INDEX_KEY = "ade.projectDashboard.index.v1";

export type ProjectDashboardStyle = "focus" | "widgets";
/** Where the prompt box sits when widgets are on. */
export type PromptPlacement = "top" | "bottom";
/** Where the Chat | CLI | CTO switch sits: at the top of the page, just above the prompt box, or nowhere. */
export type SwitchPlacement = "page" | "prompt" | "hidden";

export type ProjectDashboardLook = {
  /** A bundled scene id; null keeps the app's own background. */
  wallpaperId: string | null;
  /** Darkens the wallpaper, 0–80 %. */
  wallpaperDim: number;
  /** This project's accent color (#rrggbb); null follows the theme. */
  accentColor: string | null;
};

export type ProjectWidgetType =
  | "working-now"
  | "pull-requests"
  | "activity-usage"
  | "shipped-week"
  | "feed"
  | "machine-health"
  | "contributions"
  | "lanes"
  | "issues"
  | "needs-review"
  | "ci-health"
  | "scouts"
  | "running-here"
  | "latest-proof";

export type DraftContextAttachment = {
  kind: "ci" | "chat" | "pr";
  label: string;
  branch?: string;
  source?: string;
  url?: string;
};

/** The Home page's stored sizes: S is Small, M (tall) and W (wide) are Medium, L is Large. */
export type ProjectWidgetSize = "s" | "m" | "w" | "l";
export const PROJECT_WIDGET_SIZES: readonly ProjectWidgetSize[] = ["s", "m", "w", "l"];

export type ProjectWidgetItem = {
  id: string;
  type: ProjectWidgetType;
  size: ProjectWidgetSize;
  /** Widget-owned options, such as a filter in its full view. */
  settings?: Record<string, unknown>;
};

export type ProjectDashboardConfig = {
  version: 2;
  style: ProjectDashboardStyle;
  promptPlacement: PromptPlacement;
  switchPlacement: SwitchPlacement;
  /** The project name and a one-line status at the top of the page. Off by default. */
  showTitle: boolean;
  items: ProjectWidgetItem[];
  look: ProjectDashboardLook;
};

export type SavedProjectDashboardEntry = {
  scopeKey: string;
  projectKey: string;
  machineId: string;
  projectName: string;
  style: ProjectDashboardStyle;
  widgetCount: number;
  accentColor: string | null;
  updatedAt: number;
};

export const PROJECT_ACCENT_SWATCHES: ReadonlyArray<{ id: string; label: string; hex: string }> = [
  { id: "cobalt", label: "Cobalt", hex: "#3B82F6" },
  { id: "emerald", label: "Emerald", hex: "#10B981" },
  { id: "amber", label: "Amber", hex: "#F59E0B" },
  { id: "rose", label: "Rose", hex: "#F43F5E" },
  { id: "violet", label: "Violet", hex: "#8B5CF6" },
  { id: "cyan", label: "Cyan", hex: "#06B6D4" },
];

const VALID_WIDGET_TYPES = new Set<ProjectWidgetType>([
  "working-now",
  "pull-requests",
  "activity-usage",
  "shipped-week",
  "feed",
  "machine-health",
  "contributions",
  "lanes",
  "issues",
  "needs-review",
  "ci-health",
  "scouts",
  "running-here",
  "latest-proof",
]);

export function defaultProjectDashboardConfig(): ProjectDashboardConfig {
  return {
    version: 2,
    style: "focus",
    promptPlacement: "top",
    switchPlacement: "prompt",
    showTitle: false,
    items: [],
    look: { wallpaperId: null, wallpaperDim: 25, accentColor: null },
  };
}

/** The widgets a project starts with when widgets are turned on. Small sizes: the grid grows them into the room. */
export function starterWidgets(): ProjectWidgetItem[] {
  // A mix of forms, so the page never starts as four lists side by side.
  return [
    { id: "pw-working", type: "working-now", size: "s" },
    { id: "pw-prs", type: "pull-requests", size: "s" },
    { id: "pw-ci", type: "ci-health", size: "s" },
    { id: "pw-proof", type: "latest-proof", size: "s" },
    { id: "pw-lanes", type: "lanes", size: "s" },
  ];
}

/** True for the untouched default: the shipped new-chat page with no widgets and no look. */
export function isStockFocusConfig(config: ProjectDashboardConfig): boolean {
  return (
    config.style === "focus"
    && config.look.wallpaperId == null
    && config.look.accentColor == null
    && config.switchPlacement === "prompt"
    && !config.showTitle
  );
}

export function projectDashboardScopeKey(machineId: string | null | undefined, projectKey: string | null | undefined): string {
  const machine = (machineId || "this-mac").trim() || "this-mac";
  const project = (projectKey || "default").trim() || "default";
  return `${machine}::${project}`;
}

function storageKeyForScope(scopeKey: string): string {
  return `${PROJECT_DASHBOARD_STORAGE_PREFIX}::${scopeKey}`;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

/** Reads a stored page, including the first preview's shape (four styles, prompt settings). */
export function normalizeProjectDashboardConfig(raw: unknown): ProjectDashboardConfig {
  const fallback = defaultProjectDashboardConfig();
  if (!raw || typeof raw !== "object") return fallback;
  const obj = raw as Record<string, unknown>;
  const oldPrompt = (obj.prompt && typeof obj.prompt === "object" ? obj.prompt : {}) as Record<string, unknown>;

  const style: ProjectDashboardStyle = obj.style === "focus" || obj.style == null ? "focus" : "widgets";
  const promptPlacement: PromptPlacement =
    obj.promptPlacement === "top" || obj.promptPlacement === "bottom"
      ? obj.promptPlacement
      : obj.style === "dashboard" || oldPrompt.position === "bottom" ? "bottom" : "top";
  const rawSwitch = obj.switchPlacement ?? oldPrompt.switchPlacement;
  const switchPlacement: SwitchPlacement =
    rawSwitch === "page" || rawSwitch === "prompt" || rawSwitch === "hidden" ? rawSwitch : "prompt";

  const seen = new Set<string>();
  const items: ProjectWidgetItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      const type = item.type as ProjectWidgetType;
      const id = typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 64) : null;
      if (!id || !VALID_WIDGET_TYPES.has(type) || seen.has(id)) continue;
      seen.add(id);
      const size: ProjectWidgetSize = item.size === "t"
        ? "m"
        : PROJECT_WIDGET_SIZES.includes(item.size as ProjectWidgetSize) ? (item.size as ProjectWidgetSize) : "s";
      items.push({
        id,
        type,
        size,
        ...(item.settings && typeof item.settings === "object" ? { settings: item.settings as Record<string, unknown> } : {}),
      });
    }
  }

  const rawLook = (obj.look && typeof obj.look === "object" ? obj.look : {}) as Record<string, unknown>;
  const look: ProjectDashboardLook = {
    wallpaperId: typeof rawLook.wallpaperId === "string" && rawLook.wallpaperId.trim() && rawLook.wallpaperId !== "plain"
      ? rawLook.wallpaperId.trim()
      : null,
    wallpaperDim: clamp(rawLook.wallpaperDim, 0, 80, 25),
    accentColor: typeof rawLook.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(rawLook.accentColor.trim())
      ? rawLook.accentColor.trim()
      : null,
  };

  return {
    version: 2,
    style,
    promptPlacement,
    switchPlacement,
    showTitle: obj.showTitle === true,
    items,
    look,
  };
}

function readStoredConfig(scopeKey: string): ProjectDashboardConfig {
  if (typeof window === "undefined") return defaultProjectDashboardConfig();
  try {
    const raw = window.localStorage.getItem(storageKeyForScope(scopeKey));
    if (!raw) return defaultProjectDashboardConfig();
    return normalizeProjectDashboardConfig(JSON.parse(raw));
  } catch {
    return defaultProjectDashboardConfig();
  }
}

function readSavedIndex(): SavedProjectDashboardEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PROJECT_DASHBOARD_INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedProjectDashboardEntry[]) : [];
  } catch {
    return [];
  }
}

function writeStoredConfig(
  scopeKey: string,
  meta: { machineId: string; projectKey: string; projectName: string },
  config: ProjectDashboardConfig,
): SavedProjectDashboardEntry[] {
  if (typeof window === "undefined") return [];
  try {
    window.localStorage.setItem(storageKeyForScope(scopeKey), JSON.stringify(config));
    const current = readSavedIndex().filter((entry) => entry.scopeKey !== scopeKey);
    const nextEntry: SavedProjectDashboardEntry = {
      scopeKey,
      projectKey: meta.projectKey,
      machineId: meta.machineId,
      projectName: meta.projectName,
      style: config.style,
      widgetCount: config.items.length,
      accentColor: config.look.accentColor,
      updatedAt: Date.now(),
    };
    const next = [nextEntry, ...current].slice(0, 40);
    window.localStorage.setItem(PROJECT_DASHBOARD_INDEX_KEY, JSON.stringify(next));
    return next;
  } catch {
    // localStorage can be full or unavailable; the page still works this session.
    return readSavedIndex();
  }
}

/** The Home layout's items for the same widgets, so the Home grid's move and drop rules apply. */
export function asHomeItems(items: readonly ProjectWidgetItem[]): HomeLayoutItem[] {
  return items.map((item) => ({ id: item.id, type: item.type as unknown as HomeLayoutItem["type"], size: item.size }));
}

function fromHomeItems(order: readonly HomeLayoutItem[], items: readonly ProjectWidgetItem[]): ProjectWidgetItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  return order.map((entry) => byId.get(entry.id)).filter((item): item is ProjectWidgetItem => Boolean(item));
}

let widgetIdSeq = 0;
function nextWidgetId(type: ProjectWidgetType): string {
  widgetIdSeq += 1;
  return `pw-${type}-${Date.now().toString(36)}-${widgetIdSeq}`;
}

export type ProjectDashboardStore = {
  scopeKey: string;
  machineId: string;
  projectKey: string;
  projectName: string;
  config: ProjectDashboardConfig;
  savedProjects: SavedProjectDashboardEntry[];
  editing: boolean;
  /** Set by "Customize" in Settings › Appearance: the next new-chat page opens in edit mode. */
  editRequested: boolean;
  /** The widget whose full view (every row, its filters) is open in a dialog. */
  expandedWidgetId: string | null;
  /** A check or chat attached to the new-chat draft ("Draft fix"). */
  draftContext: DraftContextAttachment | null;

  activateScope: (machineId: string, projectKey: string, projectName: string) => void;
  setEditing: (editing: boolean) => void;
  requestEdit: () => void;
  consumeEditRequest: () => boolean;
  setExpandedWidgetId: (id: string | null) => void;
  setDraftContext: (ctx: DraftContextAttachment | null) => void;
  setStyle: (style: ProjectDashboardStyle) => void;
  setPromptPlacement: (placement: PromptPlacement) => void;
  setSwitchPlacement: (placement: SwitchPlacement) => void;
  setShowTitle: (show: boolean) => void;
  setLook: (patch: Partial<ProjectDashboardLook>) => void;
  addWidget: (type: ProjectWidgetType, size: ProjectWidgetSize) => string;
  removeWidget: (id: string) => void;
  resizeWidget: (id: string, size: ProjectWidgetSize) => void;
  moveWidget: (fromId: string, toId: string, side: "before" | "after") => void;
  nudgeWidget: (id: string, delta: -1 | 1) => void;
  updateWidgetSettings: (id: string, patch: Record<string, unknown>) => void;
  copyLayoutFromScope: (sourceScopeKey: string) => boolean;
  replaceConfig: (next: ProjectDashboardConfig) => void;
  reset: () => void;
};

export const useProjectDashboardStore = create<ProjectDashboardStore>((set, get) => {
  const commit = (config: ProjectDashboardConfig) => {
    const { scopeKey, machineId, projectKey, projectName } = get();
    const savedProjects = writeStoredConfig(scopeKey, { machineId, projectKey, projectName }, config);
    set({ config, savedProjects });
  };
  const patch = (next: Partial<ProjectDashboardConfig>) => commit({ ...get().config, ...next });

  return {
    scopeKey: projectDashboardScopeKey("this-mac", "default"),
    machineId: "this-mac",
    projectKey: "default",
    projectName: "Project",
    config: defaultProjectDashboardConfig(),
    savedProjects: readSavedIndex(),
    editing: false,
    editRequested: false,
    expandedWidgetId: null,
    draftContext: null,

    activateScope: (machineId, projectKey, projectName) => {
      const nextScope = projectDashboardScopeKey(machineId, projectKey);
      const state = get();
      if (state.scopeKey === nextScope && state.projectName === projectName) return;
      set({
        scopeKey: nextScope,
        machineId,
        projectKey,
        projectName,
        config: readStoredConfig(nextScope),
        savedProjects: readSavedIndex(),
        editing: false,
        expandedWidgetId: null,
        draftContext: null,
      });
    },

    setEditing: (editing) => set({ editing, expandedWidgetId: null }),
    requestEdit: () => set({ editRequested: true }),
    consumeEditRequest: () => {
      if (!get().editRequested) return false;
      set({ editRequested: false, editing: true, expandedWidgetId: null });
      return true;
    },
    setExpandedWidgetId: (expandedWidgetId) => set({ expandedWidgetId }),
    setDraftContext: (draftContext) => set({ draftContext }),

    setStyle: (style) => {
      const current = get().config;
      patch({ style, items: style === "widgets" && current.items.length === 0 ? starterWidgets() : current.items });
    },
    setPromptPlacement: (promptPlacement) => patch({ promptPlacement }),
    setSwitchPlacement: (switchPlacement) => patch({ switchPlacement }),
    setShowTitle: (showTitle) => patch({ showTitle }),
    setLook: (lookPatch) => patch({ look: { ...get().config.look, ...lookPatch } }),

    addWidget: (type, size) => {
      const current = get().config;
      const id = nextWidgetId(type);
      patch({ style: "widgets", items: [...current.items, { id, type, size }] });
      return id;
    },
    removeWidget: (id) => patch({ items: get().config.items.filter((item) => item.id !== id) }),
    resizeWidget: (id, size) => patch({ items: get().config.items.map((item) => (item.id === id ? { ...item, size } : item)) }),
    moveWidget: (fromId, toId, side) => {
      const { items } = get().config;
      patch({ items: fromHomeItems(moveHomeCell(asHomeItems(items), fromId, toId, side), items) });
    },
    nudgeWidget: (id, delta) => {
      const { items } = get().config;
      patch({ items: fromHomeItems(nudgeHomeCell(asHomeItems(items), id, delta), items) });
    },
    updateWidgetSettings: (id, settingsPatch) =>
      patch({
        items: get().config.items.map((item) => (item.id === id ? { ...item, settings: { ...item.settings, ...settingsPatch } } : item)),
      }),

    copyLayoutFromScope: (sourceScopeKey) => {
      const source = readStoredConfig(sourceScopeKey);
      if (source.items.length === 0) return false;
      // The layout only: each project keeps its own accent and wallpaper.
      commit({ ...source, look: get().config.look });
      return true;
    },
    replaceConfig: (next) => commit(normalizeProjectDashboardConfig(next)),
    reset: () => commit(defaultProjectDashboardConfig()),
  };
});
