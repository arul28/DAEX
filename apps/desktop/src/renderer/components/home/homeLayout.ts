import { create } from "zustand";
import { parseDraftConnection, type DraftConnection } from "../../lib/connectionLaunch";
import { renumberAttachmentTokens } from "../../../shared/attachmentLabels";
import { mergeAttachments, type AgentChatFileRef } from "../../../shared/types";
import { captureHomeWidgetAdded } from "./homeAnalytics";
import { markFoundHere } from "../../onboarding/foundFeatures";
import { HOME_PROMPT_HANDOFF_EVENT, homePromptKeptByHandoff, subscribeHomePromptHandoffExpired } from "../../lib/homePromptHandoff";
import { showToast } from "../app/toast/toastStore";
import { onAccountScope } from "../../state/accountScopedStorage";
import { isWebClientMode } from "../../lib/webClientMode";
import type { OpenProjectBinding } from "../../../shared/types";
import { captureError } from "../../../shared/sentry/capture";
import type { HomeMachineChoice } from "./homeCloudTarget";
import type { HomePickerProjectItem, HomePickerSelection } from "./homeProjectPickerModel";
import { attachmentMachinesOf, rememberAttachmentMachines } from "../chat/draftAttachmentSources";
import { heldAttachmentsToCarry, restoreCarriedHeldAttachments, type CarriedHeldAttachment } from "../chat/heldChatAttachments";

/**
 * The home page's widget layout: which widgets, in what order, at what size,
 * plus the page's card look. Per computer, like Appearance: it describes one
 * screen, so it lives in this machine's localStorage (the same durable store
 * the app's other screen-shaped preferences use) and never syncs.
 *
 * The default preset is the stack the page ships with: Pull requests with
 * Contributions under it, Projects with Working now under it, and the clock
 * and weather beside them.
 *
 * Saved layouts: the page keeps named presets ("Default" first) and shows the
 * active one; every edit lands in the active preset. Version 2 storage holds
 * the presets; the active one is mirrored to version 1
 * (`ade.home.layout.v1`), which older builds read and this one falls back to
 * when version 2 is missing or unusable.
 *
 * A new shipped stack reaches everybody once: `defaultStack` records the
 * version this store has seen, and an older one (or none) puts the new stack
 * in as "Default" on the next launch and shows it. Presets the user saved
 * themselves stay in the switcher, and everything is editable again from
 * there.
 */

/** Version 1: one layout. Kept in step with the active preset so an older build keeps opening the page the user last saw. */
export const HOME_LAYOUT_STORAGE_KEY = "ade.home.layout.v1";
/** Version 2: named presets and which one is showing. */
export const HOME_LAYOUTS_STORAGE_KEY = "ade.home.layouts.v2";

/**
 * The shipped default stack's version. Bump it when `defaultHomeLayout`
 * changes in a way every user should see: the next launch puts the new stack
 * in as "Default" and shows it, once (see the file header).
 */
export const HOME_DEFAULT_STACK_VERSION = 3;

/** Cycles saved layouts while the home page shows; rebindable in keybindings. */
export const HOME_LAYOUT_KEYBINDING = { id: "home.layout.next", fallback: "Mod+Shift+L" } as const;

export type HomeWidgetType =
  | "projects"
  | "running"
  | "activity"
  | "limits"
  | "prs"
  | "clock"
  | "pomodoro"
  | "clipboard"
  | "machine"
  | "heatmap"
  | "shipped"
  | "feed"
  | "nowPlaying"
  | "tips";

/**
 * The stored size: S is Compact, M and W are Regular (stored as the shape the
 * widget's Regular class has, tall or wide, which is what older builds read),
 * L is Large. The layout engine reads it as a size class (`homeGridPack.ts`).
 */
export type HomeWidgetSize = "s" | "m" | "l" | "w";

export const HOME_WIDGET_SIZES: readonly HomeWidgetSize[] = ["s", "m", "l", "w"];

export type HomeLayoutItem = {
  id: string;
  type: HomeWidgetType;
  /** Its size class (see HomeWidgetSize). */
  size: HomeWidgetSize;
  /** Shares the previous widget's cell, below it (Working now under Projects). */
  stacked?: boolean;
  /** Half a column narrower than its class, giving the room to its neighbours (`homeGridPack.ts`). */
  narrow?: boolean;
  /** Widget-owned options (a weather place, a timer length). */
  settings?: Record<string, unknown>;
};

export type HomeAppearance = {
  /** Card fill strength, 0–100 (% of the theme background). Null follows the theme. */
  cardOpacity: number | null;
  /** Backdrop blur in px, 0–40. Null follows the theme (none on a gradient, 20 over a picture). */
  cardBlur: number | null;
};

/** The app buttons beside the hero actions; each can be taken off the page and put back. */
export type HomeApp = "appleMusic" | "spotify";

export const HOME_APPS: readonly HomeApp[] = ["appleMusic", "spotify"];

export type HomeMode = "chat" | "hybrid" | "dashboard";
export type HomeChatMode = "chat" | "hybrid";

export const HOME_MODES: readonly HomeMode[] = ["chat", "hybrid", "dashboard"];

export type HomeLayout = {
  /** Which home experience shows: Chat Focus, Prompt + Widgets, or Dashboard. */
  mode: HomeMode;
  items: HomeLayoutItem[];
  columns: 3 | 4;
  appearance: HomeAppearance;
  /** App buttons taken off this layout. Both show by default. */
  hiddenApps: HomeApp[];
};

const WIDGET_TYPES = new Set<HomeWidgetType>([
  "projects", "running", "activity", "limits", "prs", "clock", "pomodoro", "clipboard", "machine", "heatmap", "shipped", "feed", "nowPlaying", "tips",
]);

function normalizeHomeMode(value: unknown, fallback: HomeMode): HomeMode {
  return HOME_MODES.includes(value as HomeMode) ? (value as HomeMode) : fallback;
}

function normalizeHomeChatMode(value: unknown): HomeChatMode {
  return value === "hybrid" ? "hybrid" : "chat";
}

/** The mode itself when it is a chat mode ("chat" or "hybrid"); undefined for the dashboard. */
function chatModeOf(mode: HomeMode): HomeChatMode | undefined {
  return mode === "chat" || mode === "hybrid" ? mode : undefined;
}

/** The chat mode the Chat | Dashboard switch returns to: the active one, else the one stored. */
function resolveLastChatMode(active: HomeLayout, stored: unknown): HomeChatMode {
  return chatModeOf(active.mode) ?? normalizeHomeChatMode(stored);
}

/** The Projects card is always kept on Home so the person can always open a project. */
export function isRequiredHomeWidget(type: HomeWidgetType): boolean {
  return type === "projects";
}

/** True when removing `id` will not drop the last required widget from `items`. */
export function canRemoveHomeWidget(items: readonly HomeLayoutItem[], id: string): boolean {
  const target = items.find((item) => item.id === id);
  if (!target || !isRequiredHomeWidget(target.type)) return true;
  return items.filter((item) => item.type === target.type).length > 1;
}

export function defaultHomeLayout(mode: HomeMode = "chat"): HomeLayout {
  const items: HomeLayoutItem[] = mode === "chat"
    ? [
        { id: "projects", type: "projects", size: "s" },
        { id: "heatmap", type: "heatmap", size: "s" },
      ]
    : [
        { id: "projects", type: "projects", size: "m" },
        { id: "running", type: "running", size: "s", stacked: true },
        { id: "prs", type: "prs", size: "s" },
        { id: "heatmap", type: "heatmap", size: "w" },
        { id: "clock", type: "clock", size: "s" },
      ];
  return {
    mode,
    items,
    columns: 3,
    appearance: { cardOpacity: null, cardBlur: null },
    hiddenApps: [],
  };
}

function clampOrNull(value: unknown, min: number, max: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(Math.min(max, Math.max(min, value)));
}

export function normalizeHomeLayout(value: unknown, fallbackMode: HomeMode = "dashboard"): HomeLayout {
  const fallback = defaultHomeLayout(fallbackMode);
  if (!value || typeof value !== "object") return fallback;
  const raw = value as Record<string, unknown>;
  const seen = new Set<string>();
  const items: HomeLayoutItem[] = [];
  for (const entry of Array.isArray(raw.items) ? raw.items : []) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const type = item.type as HomeWidgetType;
    const id = typeof item.id === "string" && item.id ? item.id.slice(0, 64) : null;
    if (!id || !WIDGET_TYPES.has(type) || seen.has(id)) continue;
    seen.add(id);
    let size = HOME_WIDGET_SIZES.includes(item.size as HomeWidgetSize) ? (item.size as HomeWidgetSize) : "s";
    // A build with free resizing stored cells; they read as the class of that area.
    const cells = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 6 ? value : null);
    const w = cells(item.w);
    const h = cells(item.h);
    if (w != null && h != null) size = w * h <= 1 ? "s" : w * h >= 4 ? "l" : w >= 2 ? "w" : "m";
    items.push({
      id,
      type,
      size,
      ...(item.stacked === true && items.length > 0 ? { stacked: true } : {}),
      ...(item.narrow === true ? { narrow: true } : {}),
      ...(item.settings && typeof item.settings === "object" ? { settings: item.settings as Record<string, unknown> } : {}),
    });
  }
  const appearance = (raw.appearance && typeof raw.appearance === "object" ? raw.appearance : {}) as Record<string, unknown>;
  const resolvedMode = normalizeHomeMode(raw.mode, fallbackMode);
  const resolvedItems = Array.isArray(raw.items) ? items : fallback.items;
  const ensuredItems = resolvedItems.some((item) => item.type === "projects")
    ? resolvedItems
    : [{ id: seen.has("projects") ? newItemId("projects") : "projects", type: "projects" as const, size: resolvedMode === "chat" ? "s" as const : "m" as const }, ...resolvedItems];
  return {
    mode: resolvedMode,
    items: ensuredItems,
    columns: raw.columns === 4 ? 4 : 3,
    appearance: {
      cardOpacity: clampOrNull(appearance.cardOpacity, 0, 100),
      cardBlur: clampOrNull(appearance.cardBlur, 0, 40),
    },
    hiddenApps: HOME_APPS.filter((app) => Array.isArray(raw.hiddenApps) && raw.hiddenApps.includes(app)),
  };
}

export type HomeLayoutPreset = { id: string; name: string; layout: HomeLayout };

export type HomeLayouts = {
  version: 2;
  /** The shipped default stack this store has already taken (see HOME_DEFAULT_STACK_VERSION). */
  defaultStack: number;
  activeId: string;
  /** The chat-side mode the header's "Chat | Dashboard" switch returns to. */
  lastChatMode?: HomeChatMode;
  presets: HomeLayoutPreset[];
};

export const DEFAULT_PRESET_ID = "default";
const PRESET_NAME_MAX = 40;
/**
 * Saved layouts the page lets the user keep; "Save as…" is off at the limit.
 * A stored store holds one more than that: the shipped "Default" preset, so
 * putting it in never drops a layout the user saved.
 */
export const HOME_LAYOUT_PRESETS_MAX = 12;
/** What a stored store may hold: the user's layouts, plus the shipped "Default". */
export const HOME_LAYOUT_PRESETS_STORED_MAX = HOME_LAYOUT_PRESETS_MAX + 1;

function defaultLayouts(mode: HomeMode = "chat"): HomeLayouts {
  return {
    version: 2,
    defaultStack: HOME_DEFAULT_STACK_VERSION,
    activeId: DEFAULT_PRESET_ID,
    lastChatMode: normalizeHomeChatMode(mode),
    presets: [{ id: DEFAULT_PRESET_ID, name: "Default", layout: defaultHomeLayout(mode) }],
  };
}

/**
 * The shipped stack takes over the "Default" preset and shows, once per
 * version. Everything the user saved themselves (other presets) stays where it
 * was, in the switcher, and none of it is dropped for lack of room:
 * `HOME_LAYOUT_PRESETS_STORED_MAX` reserves the shipped preset's slot: the read
 * bound counts it, and every store this build writes has the "Default" among
 * its presets.
 */
function withShippedDefaultStack(layouts: HomeLayouts, mode: HomeMode = "dashboard"): HomeLayouts {
  const others = layouts.presets.filter((preset) => preset.id !== DEFAULT_PRESET_ID);
  const shipped: HomeLayoutPreset = { id: DEFAULT_PRESET_ID, name: uniqueName("Default", others), layout: defaultHomeLayout(mode) };
  return {
    version: 2,
    defaultStack: HOME_DEFAULT_STACK_VERSION,
    activeId: DEFAULT_PRESET_ID,
    lastChatMode: layouts.lastChatMode ?? normalizeHomeChatMode(mode),
    presets: [shipped, ...others],
  };
}

/** The layouts the user saved themselves: every preset but the shipped "Default" one. */
export function savedPresetCount(presets: readonly HomeLayoutPreset[]): number {
  return presets.filter((preset) => preset.id !== DEFAULT_PRESET_ID).length;
}

export function cleanPresetName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/g, " ").trim().slice(0, PRESET_NAME_MAX);
  return name || null;
}

/** The shipped stack a stored layout has already taken: its marker, or 0 when it has none or cannot be read. */
function storedDefaultStack(stored: unknown): number {
  const marker = stored && typeof stored === "object" ? (stored as { defaultStack?: unknown }).defaultStack : null;
  return typeof marker === "number" && Number.isFinite(marker) ? Math.max(0, Math.floor(marker)) : 0;
}

/**
 * Reads stored layouts: version 2 when present and usable, else the version 1
 * layout beside the shipped default, else the shipped default. Bad entries are
 * dropped one by one; there is always at least one preset and the active id
 * always names one of them.
 *
 * A store that has not seen the current shipped stack (a `defaultStack` below
 * HOME_DEFAULT_STACK_VERSION, or none at all) comes back showing it; the
 * caller persists that, so it happens once. A store from before the presets
 * (version 1) gets it too — the stack everyone opens the page to is the point
 * — with the layout it held kept as a preset of its own, so opening on the new
 * stack costs nobody their arrangement.
 */
export function normalizeHomeLayouts(stored: unknown, legacy?: unknown): HomeLayouts {
  if (stored && typeof stored === "object" && Array.isArray((stored as { presets?: unknown }).presets)) {
    const raw = stored as { activeId?: unknown; lastChatMode?: unknown; presets: unknown[] };
    const seen = new Set<string>();
    const presets: HomeLayoutPreset[] = [];
    for (const entry of raw.presets) {
      if (!entry || typeof entry !== "object" || presets.length >= HOME_LAYOUT_PRESETS_STORED_MAX) continue;
      const preset = entry as Record<string, unknown>;
      const id = typeof preset.id === "string" && preset.id ? preset.id.slice(0, 64) : null;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      // Existing saved presets without an explicit `mode` stay on Dashboard (zero disruption).
      presets.push({ id, name: cleanPresetName(preset.name) ?? "Untitled", layout: normalizeHomeLayout(preset.layout, "dashboard") });
    }
    if (presets.length > 0) {
      const activeId = typeof raw.activeId === "string" && seen.has(raw.activeId) ? raw.activeId : presets[0]!.id;
      const stack = storedDefaultStack(stored);
      const active = presets.find((preset) => preset.id === activeId)?.layout ?? presets[0]!.layout;
      const lastChatMode = resolveLastChatMode(active, raw.lastChatMode);
      const layouts: HomeLayouts = { version: 2, defaultStack: Math.max(1, stack), activeId, lastChatMode, presets };
      return stack >= HOME_DEFAULT_STACK_VERSION ? layouts : withShippedDefaultStack(layouts, active.mode);
    }
  }
  // Nothing usable in version 2. The version 1 layout is this computer's own
  // arrangement: it becomes a preset, and the shipped stack opens on Dashboard
  // so existing users never lose their widget home unexpectedly.
  if (legacy != null) {
    return withShippedDefaultStack({
      version: 2,
      defaultStack: 1,
      activeId: DEFAULT_PRESET_ID,
      lastChatMode: "chat",
      presets: [{ id: "previous", name: "Previous layout", layout: normalizeHomeLayout(legacy, "dashboard") }],
    }, "dashboard");
  }
  // Brand-new users (no prior Home layout saved) default to Chat Focus.
  return defaultLayouts("chat");
}

function parseStored(key: string): unknown {
  const raw = window.localStorage.getItem(key);
  return raw ? JSON.parse(raw) : null;
}

function readStoredLayouts(): HomeLayouts {
  let stored: unknown = null;
  let legacy: unknown = null;
  try {
    stored = parseStored(HOME_LAYOUTS_STORAGE_KEY);
  } catch {
    // Unreadable version 2: the version 1 layout below.
  }
  try {
    legacy = parseStored(HOME_LAYOUT_STORAGE_KEY);
  } catch {
    // Unreadable too: the shipped default.
  }
  const layouts = normalizeHomeLayouts(stored, legacy);
  // The shipped stack landed here: write it down now, so the migration runs
  // once and an edit made this session is not undone by the next launch.
  if (storedDefaultStack(stored) < HOME_DEFAULT_STACK_VERSION) writeStoredLayouts(layouts);
  return layouts;
}

function writeStoredLayouts(layouts: HomeLayouts) {
  try {
    window.localStorage.setItem(HOME_LAYOUTS_STORAGE_KEY, JSON.stringify(layouts));
    const active = layouts.presets.find((preset) => preset.id === layouts.activeId);
    if (active) window.localStorage.setItem(HOME_LAYOUT_STORAGE_KEY, JSON.stringify(active.layout));
  } catch {
    // localStorage can be full or unavailable; the layout still works this session.
  }
}

function activeLayout(layouts: HomeLayouts): HomeLayout {
  return (layouts.presets.find((preset) => preset.id === layouts.activeId) ?? layouts.presets[0]!).layout;
}

/** A cell: one widget, plus whatever is stacked under it. */
export type HomeLayoutCell = { host: HomeLayoutItem; stacked: HomeLayoutItem[] };

export function layoutCells(items: readonly HomeLayoutItem[]): HomeLayoutCell[] {
  const cells: HomeLayoutCell[] = [];
  for (const item of items) {
    const last = cells.at(-1);
    if (item.stacked && last) last.stacked.push(item);
    else cells.push({ host: item, stacked: [] });
  }
  return cells;
}

function flatten(cells: readonly HomeLayoutCell[]): HomeLayoutItem[] {
  const out: HomeLayoutItem[] = [];
  for (const cell of cells) {
    const { stacked: _host, ...host } = cell.host;
    out.push(host);
    for (const item of cell.stacked) out.push({ ...item, stacked: true });
  }
  return out;
}

/**
 * Moves a whole cell (a widget and its stack) before or after another cell.
 * A widget stacked under another moves alone, into a cell of its own.
 */
export function moveCell(items: readonly HomeLayoutItem[], fromId: string, toId: string, side: "before" | "after"): HomeLayoutItem[] {
  if (fromId === toId) return [...items];
  const cells = layoutCells(items);
  let moving: HomeLayoutCell | undefined;
  const from = cells.findIndex((cell) => cell.host.id === fromId);
  if (from >= 0) {
    [moving] = cells.splice(from, 1);
  } else {
    const owner = cells.find((cell) => cell.stacked.some((item) => item.id === fromId));
    const item = owner?.stacked.find((entry) => entry.id === fromId);
    if (!owner || !item) return [...items];
    owner.stacked = owner.stacked.filter((entry) => entry.id !== fromId);
    const { stacked: _stacked, ...host } = item;
    moving = { host, stacked: [] };
  }
  const to = cells.findIndex((cell) => cell.host.id === toId);
  if (to < 0 || !moving) return [...items];
  cells.splice(side === "before" ? to : to + 1, 0, moving);
  return flatten(cells);
}

export type HomeDropTarget = { id: string; side: "before" | "after" };

/**
 * Where a dragged widget goes when it is dropped with the pointer at `spot`
 * (grid columns and rows, fractional) over the card `hovered`. The page packs
 * widgets in order, so "before the card under the pointer" can land a widget
 * somewhere else entirely (a wide card ahead of it moves on to the next row).
 * Every place in the order is tried: the one the packer puts the widget on
 * the spot wins, else the one nearest it, with the hovered card's side
 * breaking ties. Null when the widget is already where it would land.
 */
export function dropLanding(
  items: readonly HomeLayoutItem[],
  fromId: string,
  hovered: HomeDropTarget,
  spot: { x: number; y: number },
  pack: (cells: HomeLayoutCell[]) => { placed: ReadonlyArray<{ cell: HomeLayoutCell; x: number; y: number; w: number; h: number }>; hidden: readonly HomeLayoutCell[] },
): HomeDropTarget | null {
  const naive = hovered.id === fromId ? null : hovered;
  const candidates: Array<HomeDropTarget | null> = [];
  // Staying put is a candidate for a widget with its own cell; a stacked one
  // being dragged out always leaves its stack.
  if (layoutCells(items).some((cell) => cell.host.id === fromId)) candidates.push(null);
  for (const cell of layoutCells(items)) {
    if (cell.host.id === fromId) continue;
    candidates.push({ id: cell.host.id, side: "before" }, { id: cell.host.id, side: "after" });
  }
  const seen = new Set<string>();
  let best: { target: HomeDropTarget | null; score: number[] } | null = null;
  for (const target of candidates) {
    const next = target ? moveCell(items, fromId, target.id, target.side) : [...items];
    const key = next.map((item) => `${item.id}${item.stacked ? "+" : ""}`).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    const result = pack(layoutCells(next));
    const at = result.placed.find((placement) => placement.cell.host.id === fromId);
    const dx = at ? Math.max(at.x - spot.x, 0, spot.x - (at.x + at.w)) : Number.POSITIVE_INFINITY;
    const dy = at ? Math.max(at.y - spot.y, 0, spot.y - (at.y + at.h)) : Number.POSITIVE_INFINITY;
    const isNaive = naive != null && target != null && target.id === naive.id && target.side === naive.side;
    const score = [result.hidden.length, at ? Math.hypot(dx, dy) : Number.POSITIVE_INFINITY, isNaive ? 0 : 1];
    const index = best ? score.findIndex((value, i) => value !== best!.score[i]) : -1;
    if (!best || (index >= 0 && score[index]! < best.score[index]!)) best = { target, score };
  }
  return best ? best.target : naive;
}

/** Moves a cell one step earlier or later (keyboard reorder). */
export function nudgeCell(items: readonly HomeLayoutItem[], id: string, delta: -1 | 1): HomeLayoutItem[] {
  const cells = layoutCells(items);
  const index = cells.findIndex((cell) => cell.host.id === id);
  const target = index + delta;
  if (index < 0 || target < 0 || target >= cells.length) return [...items];
  const [moving] = cells.splice(index, 1);
  cells.splice(target, 0, moving!);
  return flatten(cells);
}

let idCounter = 0;
function newItemId(type: HomeWidgetType): string {
  idCounter += 1;
  return `${type}-${Date.now().toString(36)}${idCounter}`;
}

function newPresetId(): string {
  idCounter += 1;
  return `layout-${Date.now().toString(36)}${idCounter}`;
}

function uniqueName(name: string, presets: readonly HomeLayoutPreset[], exceptId?: string): string {
  const taken = new Set(presets.filter((preset) => preset.id !== exceptId).map((preset) => preset.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let n = 2; ; n += 1) {
    const candidate = `${name} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export type HomeAddOptions = {
  replaceId?: string;
  /** Other widgets to set to a smaller size in the same commit (the gallery's "make room"). */
  shrink?: ReadonlyArray<{ id: string; size: HomeWidgetSize }>;
};

type HomeLayoutStore = {
  /** The active preset's layout: what the page shows. */
  layout: HomeLayout;
  presets: HomeLayoutPreset[];
  activeId: string;
  /** The last chat-oriented mode ("chat" or "hybrid") for the header's Chat | Dashboard switch. */
  lastChatMode: HomeChatMode;
  editing: boolean;
  setEditing: (editing: boolean) => void;
  setMode: (mode: HomeMode) => void;
  switchChatDashboard: (tab: "chat" | "dashboard") => void;
  moveCell: (fromId: string, toId: string, side: "before" | "after") => void;
  nudgeCell: (id: string, delta: -1 | 1) => void;
  resize: (id: string, size: HomeWidgetSize) => void;
  remove: (id: string) => void;
  /**
   * Adds a widget at the end, or in place of `replaceId`. `shrink` resizes
   * other widgets first (the gallery's "make room"), in the same commit.
   */
  add: (type: HomeWidgetType, size: HomeWidgetSize, options?: HomeAddOptions) => string;
  setStacked: (id: string, stacked: boolean) => void;
  /** Half a column narrower than its class, or back to full width. */
  setNarrow: (id: string, narrow: boolean) => void;
  updateSettings: (id: string, patch: Record<string, unknown>) => void;
  setAppearance: (patch: Partial<HomeAppearance>) => void;
  setColumns: (columns: 3 | 4) => void;
  /** Shows or hides one app button on this layout. */
  setAppShown: (app: HomeApp, shown: boolean) => void;
  /** Puts the active preset back to the shipped default. */
  reset: () => void;
  switchPreset: (id: string) => void;
  /** Next (or previous) preset, wrapping; returns the one now showing. */
  cyclePreset: (delta: 1 | -1) => HomeLayoutPreset | null;
  /** Saves the current layout as a new preset and shows it; null at the preset limit. */
  savePresetAs: (name: string) => HomeLayoutPreset | null;
  renamePreset: (id: string, name: string) => void;
  /** The last preset cannot be deleted. Deleting the active one shows the first left. */
  deletePreset: (id: string) => void;
};

export const useHomeLayoutStore = create<HomeLayoutStore>((set, get) => {
  const save = (presets: HomeLayoutPreset[], activeId: string, nextLastChatMode?: HomeChatMode) => {
    const active = (presets.find((preset) => preset.id === activeId) ?? presets[0]!).layout;
    const lastChatMode: HomeChatMode = nextLastChatMode ?? chatModeOf(active.mode) ?? get().lastChatMode;
    const layouts: HomeLayouts = { version: 2, defaultStack: HOME_DEFAULT_STACK_VERSION, activeId, lastChatMode, presets };
    writeStoredLayouts(layouts);
    set({ presets, activeId, layout: active, lastChatMode });
  };
  const commit = (layout: HomeLayout, nextLastChatMode?: HomeChatMode) => {
    const { presets, activeId } = get();
    save(presets.map((preset) => (preset.id === activeId ? { ...preset, layout } : preset)), activeId, nextLastChatMode);
  };
  const withItems = (items: HomeLayoutItem[]) => commit({ ...get().layout, items });
  const initial = typeof window === "undefined" ? defaultLayouts("chat") : readStoredLayouts();
  const initialActive = activeLayout(initial);
  const initialLastChatMode = resolveLastChatMode(initialActive, initial.lastChatMode);
  return {
    layout: initialActive,
    presets: initial.presets,
    activeId: initial.activeId,
    lastChatMode: initialLastChatMode,
    editing: false,
    setEditing: (editing) => set({ editing }),
    setMode: (mode) => commit({ ...get().layout, mode }, chatModeOf(mode)),
    switchChatDashboard: (tab) => {
      const target: HomeMode = tab === "dashboard" ? "dashboard" : get().lastChatMode;
      commit({ ...get().layout, mode: target }, chatModeOf(target));
    },
    moveCell: (fromId, toId, side) => withItems(moveCell(get().layout.items, fromId, toId, side)),
    nudgeCell: (id, delta) => withItems(nudgeCell(get().layout.items, id, delta)),
    resize: (id, size) => withItems(get().layout.items.map((item) => (item.id === id ? { ...item, size } : item))),
    remove: (id) => {
      const items = get().layout.items;
      if (!canRemoveHomeWidget(items, id)) return;
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return;
      const removed = items[index]!;
      const next = items.filter((item) => item.id !== id);
      // A host's stack outlives it: the first stacked widget takes the cell.
      if (!removed.stacked && next[index]?.stacked) {
        next[index] = { ...next[index]!, size: removed.size };
        delete next[index]!.stacked;
      }
      withItems(next);
    },
    add: (type, size, options) => {
      const id = newItemId(type);
      const added: HomeLayoutItem = { id, type, size };
      let items = get().layout.items.map((item) => {
        const shrink = options?.shrink?.find((entry) => entry.id === item.id);
        return shrink ? { ...item, size: shrink.size } : item;
      });
      const replaceAt = options?.replaceId ? items.findIndex((item) => item.id === options.replaceId) : -1;
      if (replaceAt >= 0 && canRemoveHomeWidget(items, items[replaceAt]!.id)) {
        const replaced = items[replaceAt]!;
        items = items.filter((item) => item.id !== replaced.id);
        // The new widget takes the replaced one's place; its stack stays under it.
        items.splice(replaceAt, 0, replaced.stacked ? { ...added, stacked: true } : added);
      } else {
        items = [...items, added];
      }
      withItems(items);
      captureHomeWidgetAdded(type);
      markFoundHere("home-widgets");
      return id;
    },
    setStacked: (id, stacked) => {
      const items = get().layout.items;
      const index = items.findIndex((item) => item.id === id);
      if (index <= 0 && stacked) return;
      withItems(items.map((item, i) => {
        if (i !== index) return item;
        if (stacked) return { ...item, stacked: true };
        const { stacked: _drop, ...rest } = item;
        return rest;
      }));
    },
    setNarrow: (id, narrow) =>
      withItems(get().layout.items.map((item) => {
        if (item.id !== id) return item;
        if (narrow) return { ...item, narrow: true };
        const { narrow: _drop, ...rest } = item;
        return rest;
      })),
    updateSettings: (id, patch) =>
      withItems(get().layout.items.map((item) => (item.id === id ? { ...item, settings: { ...item.settings, ...patch } } : item))),
    setAppearance: (patch) => commit({ ...get().layout, appearance: { ...get().layout.appearance, ...patch } }),
    setColumns: (columns) => commit({ ...get().layout, columns }),
    setAppShown: (app, shown) => {
      const hidden = get().layout.hiddenApps.filter((entry) => entry !== app);
      commit({ ...get().layout, hiddenApps: shown ? hidden : [...hidden, app] });
    },
    reset: () => commit(defaultHomeLayout(get().layout.mode)),
    switchPreset: (id) => {
      const { presets, activeId } = get();
      if (id !== activeId && presets.some((preset) => preset.id === id)) save(presets, id);
    },
    cyclePreset: (delta) => {
      const { presets, activeId } = get();
      if (presets.length === 0) return null;
      const index = presets.findIndex((preset) => preset.id === activeId);
      const next = presets[(index + delta + presets.length) % presets.length]!;
      if (next.id !== activeId) save(presets, next.id);
      return next;
    },
    savePresetAs: (rawName) => {
      const { presets, layout } = get();
      const name = cleanPresetName(rawName);
      if (!name || savedPresetCount(presets) >= HOME_LAYOUT_PRESETS_MAX) return null;
      const preset: HomeLayoutPreset = { id: newPresetId(), name: uniqueName(name, presets), layout: structuredClone(layout) };
      save([...presets, preset], preset.id);
      return preset;
    },
    renamePreset: (id, rawName) => {
      const { presets, activeId } = get();
      const name = cleanPresetName(rawName);
      if (!name) return;
      save(presets.map((preset) => (preset.id === id ? { ...preset, name: uniqueName(name, presets, id) } : preset)), activeId);
    },
    deletePreset: (id) => {
      const { presets, activeId } = get();
      if (presets.length <= 1 || !presets.some((preset) => preset.id === id)) return;
      const next = presets.filter((preset) => preset.id !== id);
      save(next, id === activeId ? next[0]!.id : activeId);
    },
  };
});

/** Another window saved layouts: show what it saved (edit mode stays as it is here). */
export function reloadHomeLayoutsFromStorage(): void {
  const layouts = readStoredLayouts();
  const active = activeLayout(layouts);
  useHomeLayoutStore.setState({
    presets: layouts.presets,
    activeId: layouts.activeId,
    layout: active,
    lastChatMode: resolveLastChatMode(active, layouts.lastChatMode),
  });
}

/**
 * Where a kept Home draft was going. A project by its id only: the list fills
 * in the rest, and a project that left the list is picked again by the person.
 */
export type HomeDraftDestination = {
  target: { kind: "project"; id: string } | Exclude<HomePickerSelection, HomePickerProjectItem>;
  machine: HomeMachineChoice | null;
};

type HomeComposerDraftStore = {
  ownerUserId: string | null;
  draft: string;
  /** Files the composer already saved, as the refs a Work draft holds. */
  attachments: AgentChatFileRef[];
  /** A model requested by Settings › Providers, until sent or manually changed. */
  requestedModelId: string | null;
  /** "local", a specific account machine key, or null for DAEX Cloud. */
  requestedMachine: string | null;
  /** Invalid saved choices require a new pick. Never turn them into an implicit default. */
  requestedPayer: DraftConnection | "invalid" | null;
  /** Where Home's box sends now, kept with the draft. */
  destination: HomeDraftDestination | null;
  /** The destination a kept draft came back with, until the person picks another. */
  restoredDestination: HomeDraftDestination | null;
  noteDestination: (next: HomeDraftDestination) => void;
  dropRestoredDestination: () => void;
  setDraft: (next: string) => void;
  requestModel: (modelId: string | null, machine?: string | null, payer?: DraftConnection | null) => void;
  setAttachments: (updater: AgentChatFileRef[] | ((current: AgentChatFileRef[]) => AgentChatFileRef[])) => void;
  syncOwner: (userId: string | null) => void;
};

/** The Home draft kept across a same-tab redirect (the web's GitHub connect): this tab only, minutes only, its account only. */
const REDIRECT_DRAFT_KEY = "ade.home.composerDraft.redirect.v1";
const REDIRECT_DRAFT_TTL_MS = 20 * 60_000;
/** Base64 characters of held files the redirect carries: well under a tab's session storage. */
const REDIRECT_HELD_MAX_CHARS = 3_000_000;

/**
 * The Home draft kept for a page that goes away with no redirect: the browser
 * discards an idle tab, or a new version reloads it. This tab only, its
 * account only. Apart from the redirect's copy, which a failed connect drops.
 */
const RELOAD_DRAFT_KEY = "ade.home.composerDraft.reload.v1";
/** Under the held files' own limit (`heldChatAttachments.ts`), so a kept draft still has its files. */
const RELOAD_DRAFT_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * `held`: the bytes of files kept on this device, for a browser with no stored
 * copy of them. `machines`: where the other files were saved, by path.
 */
type RedirectDraft = { machines?: Record<string, OpenProjectBinding>; userId: string; draft: string; attachments: AgentChatFileRef[]; held: CarriedHeldAttachment[]; requestedModelId?: string | null; requestedMachine?: string | null; requestedPayer?: HomeComposerDraftStore["requestedPayer"]; destination?: HomeDraftDestination | null; at: number };

/**
 * Takes the draft a redirect kept for `userId` (once), or null. Another
 * account's live draft stays for that account; an unreadable or expired one
 * is dropped.
 */
function takeKeptDraft(key: string, ttlMs: number, userId: string | null): RedirectDraft | null {
  if (!userId) return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const kept = liveRedirectDraft(raw, ttlMs);
    if (kept && kept.userId !== userId) return null;
    window.sessionStorage.removeItem(key);
    return kept;
  } catch {
    return null;
  }
}

/** The redirect's copy, else the reload's. Both go: the other one is the same draft. */
function takeRedirectDraft(userId: string | null): RedirectDraft | null {
  const redirect = takeKeptDraft(REDIRECT_DRAFT_KEY, REDIRECT_DRAFT_TTL_MS, userId);
  const reload = takeKeptDraft(RELOAD_DRAFT_KEY, RELOAD_DRAFT_TTL_MS, userId);
  return redirect ?? reload;
}

/** The stored redirect draft if it reads and hasn't run out, else null. */
function liveRedirectDraft(raw: string, ttlMs: number): RedirectDraft | null {
  let parsed: Partial<RedirectDraft> | null;
  try {
    parsed = JSON.parse(raw) as Partial<RedirectDraft> | null;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.userId !== "string" || typeof parsed.draft !== "string" || typeof parsed.at !== "number") return null;
  if (Date.now() - parsed.at > ttlMs) return null;
  return {
    userId: parsed.userId,
    draft: parsed.draft,
    attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
    held: Array.isArray(parsed.held) ? parsed.held : [],
    machines: parsed.machines && typeof parsed.machines === "object" ? parsed.machines : {},
    requestedModelId: typeof parsed.requestedModelId === "string" && parsed.requestedModelId ? parsed.requestedModelId : null,
    requestedMachine: typeof parsed.requestedMachine === "string" && parsed.requestedMachine ? parsed.requestedMachine : null,
    requestedPayer: parsed.requestedPayer == null ? null : parseDraftConnection(parsed.requestedPayer) ?? "invalid",
    destination: parsed.destination?.target ? parsed.destination : null,
    at: parsed.at,
  };
}

/**
 * Keeps an unsent Home prompt and attached files alive if Home temporarily
 * unmounts (e.g., creating or cloning a project via the picker), while still
 * clearing automatically when the signed-in account changes or signs out.
 * A same-tab redirect (the web's GitHub connect) keeps it through the reload
 * (`keepHomeComposerDraftForRedirect`); the first owner read after the reload
 * takes it back for the same account only.
 */
export const useHomeComposerDraftStore = create<HomeComposerDraftStore>((set) => ({
  ownerUserId: null,
  draft: "",
  attachments: [],
  requestedModelId: null,
  requestedMachine: null,
  requestedPayer: null,
  destination: null,
  restoredDestination: null,
  noteDestination: (destination) => set({ destination }),
  dropRestoredDestination: () => set((state) => (state.restoredDestination ? { restoredDestination: null } : state)),
  setDraft: (draft) => set({ draft }),
  requestModel: (requestedModelId, requestedMachine = null, payer = null) => set({
    requestedModelId, requestedMachine, requestedPayer: requestedModelId && payer ? parseDraftConnection(payer) ?? "invalid" : null,
  }),
  setAttachments: (updater) => set((state) => ({
    attachments: typeof updater === "function" ? updater(state.attachments) : updater,
  })),
  syncOwner: (userId) => set((state) => {
    if (state.ownerUserId === userId) return state;
    if (state.ownerUserId === null) {
      const kept = state.draft || state.attachments.length || state.requestedModelId ? null : takeRedirectDraft(userId);
      if (!kept) return { ownerUserId: userId };
      restoreCarriedHeldAttachments(kept.held);
      rememberAttachmentMachines(kept.machines);
      const destination = kept.destination ?? null;
      return {
        ownerUserId: userId,
        draft: kept.draft,
        attachments: kept.attachments,
        requestedModelId: kept.requestedModelId ?? null,
        requestedMachine: kept.requestedMachine ?? null,
        requestedPayer: kept.requestedPayer ?? null,
        ...(destination ? { destination, restoredDestination: destination } : {}),
      };
    }
    return { ownerUserId: userId, draft: "", attachments: [], requestedModelId: null, requestedMachine: null, requestedPayer: null, destination: null, restoredDestination: null };
  }),
}));

/**
 * `ComposerDraftStore`-compatible view of `useHomeComposerDraftStore.draft` so
 * `HomeComposer` can render `LiveDraftComposer` without re-rendering
 * `ProjectWelcomePage`, `HomeComposer`, or `AgentChatComposerImpl` per keystroke.
 */
export const homeComposerDraftStore = {
  get: (): string => useHomeComposerDraftStore.getState().draft,
  subscribe: (listener: () => void): (() => void) =>
    useHomeComposerDraftStore.subscribe((state, prevState) => {
      if (state.draft !== prevState.draft) listener();
    }),
};

// A Home prompt no pane took goes back on Home, always: into an empty box, or
// under what was typed since, its file references renumbered for the merged
// list. Nothing waits on a toast the person might miss.
subscribeHomePromptHandoffExpired((handoff) => {
  const store = useHomeComposerDraftStore.getState();
  const merged = mergeAttachments(store.attachments, [...handoff.attachments]);
  const restoredText = renumberAttachmentTokens(handoff.text, handoff.attachments, merged);
  // Home keeps the sent words until their chat has them: still there, they must not come back twice.
  const kept = store.draft.trim() === restoredText.trim();
  const typed = !kept && (store.draft.trim().length > 0 || store.attachments.length > 0);
  const destination = handoff.homeDestination;
  if (!typed && destination) useHomeComposerDraftStore.setState({ destination, restoredDestination: destination });
  if (handoff.launch.connection && !handoff.launch.connectionDefaultModelId && handoff.modelId && !store.requestedModelId) {
    const { connection, presetId, connectionMachineKey: machineKey } = handoff.launch;
    store.requestModel(handoff.modelId, handoff.launch.executionDestination === "cloud" ? null
      : handoff.launch.pick?.kind === "local" ? "local" : machineKey, {
      connection, machineKey: machineKey ?? null, by: "person", ...(presetId ? { presetId } : {}),
    });
  } else if (!typed && !handoff.launch.connection && handoff.launch.executionDestination === "cloud" && handoff.modelId && !store.requestedModelId) {
    store.requestModel(handoff.modelId);
  }
  store.setAttachments(merged);
  store.setDraft(typed && store.draft.trim() ? `${store.draft}\n\n${restoredText}` : restoredText);
  showToast({
    tone: "warning",
    title: "Your prompt didn't send",
    message: typed ? "It's back on Home, under what you typed." : "It's back on Home.",
  });
});

// A sign-out or another account drops the kept draft and its file bytes. The
// first account read after the reload (from unknown, or from signed out) keeps
// it for that account to take back.
onAccountScope((next, previous) => {
  if (previous) {
    dropHomeComposerDraftForRedirect();
    dropHomeComposerDraftForReload();
    useHomeComposerDraftStore.getState().requestModel(null);
    // Home may not be on screen to do it: a page that hides after the sign-out must not keep the draft again.
    useHomeComposerDraftStore.getState().syncOwner(next ?? null);
  }
});

/** The redirect didn't happen after all: nothing to bring back. */
export function dropHomeComposerDraftForRedirect(): void {
  try {
    window.sessionStorage.removeItem(REDIRECT_DRAFT_KEY);
  } catch {
    // Nothing kept.
  }
}

function nothingToKeep(state: Pick<HomeComposerDraftStore, "draft" | "attachments" | "requestedModelId">): boolean {
  return !state.draft.trim() && state.attachments.length === 0 && !state.requestedModelId;
}

/** The Home draft as it is kept, or null when there is nothing to keep or no account to keep it for. */
function homeDraftToKeep(): RedirectDraft | null {
  const { ownerUserId, draft, attachments, requestedModelId, requestedMachine, requestedPayer, destination } = useHomeComposerDraftStore.getState();
  if (!ownerUserId || nothingToKeep({ draft, attachments, requestedModelId })) return null;
  return { userId: ownerUserId, draft, attachments, held: [], machines: attachmentMachinesOf(attachments), ...(requestedModelId ? { requestedModelId, requestedMachine, requestedPayer } : {}), destination, at: Date.now() };
}

/** Before a same-tab redirect: keeps the Home draft for this account until the page comes back. */
export function keepHomeComposerDraftForRedirect(): void {
  const kept = homeDraftToKeep();
  if (!kept) return;
  const held = heldAttachmentsToCarry(kept.attachments.map((attachment) => attachment.path), REDIRECT_HELD_MAX_CHARS);
  try {
    window.sessionStorage.setItem(REDIRECT_DRAFT_KEY, JSON.stringify({ ...kept, held }));
    return;
  } catch {
    // Too big with the files' bytes: keep the rest, and those files say to attach them again.
  }
  try {
    if (held.length > 0) window.sessionStorage.setItem(REDIRECT_DRAFT_KEY, JSON.stringify(kept));
  } catch {
    // No session storage: the draft can't outlive the redirect.
  }
}

function dropHomeComposerDraftForReload(): void {
  try {
    window.sessionStorage.removeItem(RELOAD_DRAFT_KEY);
  } catch {
    // Nothing kept.
  }
}

/** A hidden page tries again at each change, and one report says it all. */
let reloadCopyFailureReported = false;

/** Held files keep their own stored copy, so only their paths go here. */
function keepHomeComposerDraftForReload(): void {
  // A prompt on its way to its chat is kept by the handoff. A second copy here would come back after it was sent.
  if (homePromptKeptByHandoff()) {
    dropHomeComposerDraftForReload();
    return;
  }
  const kept = homeDraftToKeep();
  // Before the account is known the last copy still waits to be taken.
  if (!kept) return;
  try {
    window.sessionStorage.setItem(RELOAD_DRAFT_KEY, JSON.stringify(kept));
  } catch (error) {
    // No room for it: an older copy must not come back in its place.
    dropHomeComposerDraftForReload();
    if (reloadCopyFailureReported) return;
    reloadCopyFailureReported = true;
    captureError(error, { level: "warning", handled: true, fingerprint: ["home-draft", "keep-for-reload"] });
  }
}

if (isWebClientMode()) {
  window.addEventListener("pagehide", keepHomeComposerDraftForReload);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") keepHomeComposerDraftForReload();
  });
  // A send that waited for its project while the page was hidden: the handoff keeps the prompt from here.
  window.addEventListener(HOME_PROMPT_HANDOFF_EVENT, () => {
    if (homePromptKeptByHandoff()) dropHomeComposerDraftForReload();
  });
  useHomeComposerDraftStore.subscribe((state, previous) => {
    // A sent or cleared draft never comes back.
    if (nothingToKeep(state)) {
      if (!nothingToKeep(previous)) dropHomeComposerDraftForReload();
      return;
    }
    // An upload can end after the page hid, and a discarded page hides only once.
    if (document.visibilityState === "hidden") keepHomeComposerDraftForReload();
  });
}
