// ---------------------------------------------------------------------------
// Pi-Inspired System-1 CUA Tool Harness (`cuaSystem1Harness.ts`)
//
// A small, transparent, gear-shifting computer-use tool loop built on top of
// DAEX's existing `FastCuaScreenControlAdapter` + `Gemini Decision 2`:
//   - Gear 1 (`s1_text`):   ~180-320ms text + AX + browser tabs + installed apps
//   - Gear 2 (`s1_vision`): ~400-700ms same Decision 2 call + compact 768px JPEG
//                           (engaged adaptively on low confidence, cycles,
//                            ambiguous completion, or visual-only state changes)
//   - Gear 3 (`system2`):   seamless handoff to caller's BYOS vision motor
//                           with exact fresh look + structured step ledger
//
// 8 Clean Orthogonal Tool Families (zero hardcoded site/app/keyword lists!):
//   1. `app_or_window`:      open_app, focus_window, new_window, close, minimize,
//                            unfullscreen, quit (guarded), tile (all 15 placements)
//   2. `browser`:            switch_tab (up to 40 tabs), navigate_url (explicit URLs),
//                            web_search (active/running/default browser, blank-tab reuse),
//                            new_tab, close_tab, reopen_tab, next_tab, prev_tab,
//                            go_back, go_forward, reload
//   3. `interact_element`:   click, double_click, right_click, hover, ring
//   4. `scroll`:             pane-aware (center/left_pane/right_pane) + 2D (up/down/left/right/top/bottom)
//   5. `shortcut_or_system`: copy, paste, cut, select_all, undo, redo, escape, enter,
//                            play_pause, zoom, volume/brightness/media keys, clear_highlights
//   6. `drag_element`:       element-to-element drag (source AX/OCR -> dest AX/OCR)
//   7. `wait_load`:          wait 1.2s + fresh look when loading/spinning
//   8. `handoff_to_system2`: freeform typing/drafting, canvas drawing, Q&A, visual reasoning
// ---------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ScreenControlBatchStep, ScreenControlLook, ScreenControlWindowArgs } from "../../../../shared/types/cuaScreenControl";
import type { FastCuaScreenControlAdapter } from "./fastCuaLoop";
import type { ImageEncodeOptions, SetOfMarkBadge } from "./setOfMarks";
import {
  buildSystem1VisualMarks,
  extractLookLabelSet,
  planNextSystem1ChainStep,
  type DecisionBrowserAction,
  type DecisionChainSiteCandidate,
  type DecisionChainStepKind,
  type DecisionChainStepPlan,
  type DecisionChainWindowOp,
  type DecisionElementAction,
  type DecisionRecentTurn,
  type DecisionScrollAction,
  type DecisionScrollPane,
  type DecisionShortcutOp,
} from "./geminiDecisionClient";
import { extractSpokenSitesFromGoal, resolveScrollMagnitude } from "./voiceFastTools";

export type System1VisionMode = "off" | "adaptive" | "always";

export type System1HarnessGear = "s1_text" | "s1_vision";

export type System1HarnessEvent = {
  event_type: string;
  ms?: number;
  data: Record<string, unknown>;
};

export type System1HarnessOutcome =
  | {
      outcome: "completed";
      summary: string;
      stepsTaken: string[];
      finalLook: ScreenControlLook;
      visionTicks: number;
      textTicks: number;
      errorRecoveries: number;
    }
  | {
      outcome: "aborted";
      stepsTaken: string[];
      finalLook: ScreenControlLook | null;
      visionTicks: number;
      textTicks: number;
      errorRecoveries: number;
    }
  | {
      outcome: "handoff";
      reason: string;
      stepsTaken: string[];
      errorsEncountered: string[];
      finalLook: ScreenControlLook | null;
      visionTicks: number;
      textTicks: number;
      errorRecoveries: number;
    };

export type System1HarnessOptions = {
  goal: string;
  apiKey: string;
  copilot: FastCuaScreenControlAdapter;
  initialLook: ScreenControlLook | null;
  recentTurns: ReadonlyArray<DecisionRecentTurn>;
  installedApps?: ReadonlyArray<string>;
  visionMode?: System1VisionMode;
  maxSteps?: number;
  maxVisionTicks?: number;
  signal: AbortSignal;
  isHalted: () => boolean;
  hasSteering?: () => boolean;
  encodeImage?: (
    filePath: string,
    maxSide?: number,
    options?: ImageEncodeOptions,
  ) => Promise<{ base64: string; mimeType: string } | null>;
  imagesDiffer?: (beforePath: string, afterPath: string, beforeBytes?: Buffer) => Promise<boolean>;
  computeStateSig: (look: ScreenControlLook | null | undefined) => string;
  planStepImpl?: typeof planNextSystem1ChainStep;
  onLookUpdated?: (look: ScreenControlLook) => void;
  onPhase?: (phase: string) => void;
  onEvent?: (ev: System1HarnessEvent) => void;
};

export type ShortcutSpec = {
  key: string;
  modifiers?: Array<"cmd" | "shift" | "option" | "control">;
  label: string;
  repeatable?: boolean;
  destructive?: boolean;
  globalOsKey?: boolean;
  skipProgressCheck?: boolean;
};

export const BROWSER_SHORTCUT_MAP: Partial<Record<DecisionBrowserAction, ShortcutSpec>> = {
  new_tab: { key: "t", modifiers: ["cmd"], label: "Opened new tab (Cmd+T)", repeatable: true },
  close_tab: { key: "w", modifiers: ["cmd"], label: "Closed tab (Cmd+W)", repeatable: true, destructive: true },
  reopen_tab: { key: "t", modifiers: ["cmd", "shift"], label: "Reopened closed tab (Cmd+Shift+T)", repeatable: true },
  next_tab: { key: "tab", modifiers: ["control"], label: "Switched to next tab (Ctrl+Tab)", repeatable: true },
  prev_tab: { key: "tab", modifiers: ["control", "shift"], label: "Switched to previous tab (Ctrl+Shift+Tab)", repeatable: true },
  go_back: { key: "[", modifiers: ["cmd"], label: "Went back (Cmd+[)", repeatable: true },
  go_forward: { key: "]", modifiers: ["cmd"], label: "Went forward (Cmd+])", repeatable: true },
  reload: { key: "r", modifiers: ["cmd"], label: "Reloaded page (Cmd+R)", skipProgressCheck: true },
};

const SYSTEM_SHORTCUT_MAP: Partial<Record<DecisionShortcutOp, ShortcutSpec>> = {
  copy: { key: "c", modifiers: ["cmd"], label: "Copied selection (Cmd+C)", skipProgressCheck: true },
  paste: { key: "v", modifiers: ["cmd"], label: "Pasted clipboard (Cmd+V)", repeatable: true, skipProgressCheck: true },
  cut: { key: "x", modifiers: ["cmd"], label: "Cut selection (Cmd+X)", skipProgressCheck: true },
  select_all: { key: "a", modifiers: ["cmd"], label: "Selected all (Cmd+A)", skipProgressCheck: true },
  save: { key: "s", modifiers: ["cmd"], label: "Saved document (Cmd+S)", skipProgressCheck: true },
  find: { key: "f", modifiers: ["cmd"], label: "Opened Find bar (Cmd+F)", skipProgressCheck: true },
  address_bar: { key: "l", modifiers: ["cmd"], label: "Focused address bar (Cmd+L)", skipProgressCheck: true },
  new_doc: { key: "n", modifiers: ["cmd"], label: "Created new document (Cmd+N)", repeatable: true },
  print: { key: "p", modifiers: ["cmd"], label: "Opened Print dialog (Cmd+P)" },
  undo: { key: "z", modifiers: ["cmd"], label: "Undid last action (Cmd+Z)", repeatable: true, skipProgressCheck: true },
  redo: { key: "z", modifiers: ["cmd", "shift"], label: "Redid action (Cmd+Shift+Z)", repeatable: true, skipProgressCheck: true },
  escape: { key: "escape", label: "Pressed Escape", repeatable: true, skipProgressCheck: true },
  enter: { key: "return", label: "Pressed Return", repeatable: true },
  play_pause: { key: "media_play", label: "Toggled media play/pause", globalOsKey: true, skipProgressCheck: true },
  zoom_in: { key: "=", modifiers: ["cmd"], label: "Zoomed in (Cmd+=)", repeatable: true, skipProgressCheck: true },
  zoom_out: { key: "-", modifiers: ["cmd"], label: "Zoomed out (Cmd+-)", repeatable: true, skipProgressCheck: true },
  zoom_reset: { key: "0", modifiers: ["cmd"], label: "Reset zoom (Cmd+0)", skipProgressCheck: true },
  volume_up: { key: "volume_up", label: "Increased system volume", repeatable: true, globalOsKey: true, skipProgressCheck: true },
  volume_down: { key: "volume_down", label: "Decreased system volume", repeatable: true, globalOsKey: true, skipProgressCheck: true },
  mute: { key: "mute", label: "Toggled mute", globalOsKey: true, skipProgressCheck: true },
  brightness_up: { key: "brightness_up", label: "Increased brightness", repeatable: true, globalOsKey: true, skipProgressCheck: true },
  brightness_down: { key: "brightness_down", label: "Decreased brightness", repeatable: true, globalOsKey: true, skipProgressCheck: true },
  media_next: { key: "media_next", label: "Skipped to next track", repeatable: true, globalOsKey: true, skipProgressCheck: true },
  media_prev: { key: "media_prev", label: "Went to previous track", repeatable: true, globalOsKey: true, skipProgressCheck: true },
};

/** Single source of truth for OS + browser keyboard shortcuts shared across Pass-1 triage and the System-1 harness. */
export const SHARED_SYSTEM1_SHORTCUTS: Record<string, ShortcutSpec> = {
  ...(BROWSER_SHORTCUT_MAP as Record<string, ShortcutSpec>),
  ...(SYSTEM_SHORTCUT_MAP as Record<string, ShortcutSpec>),
  fullscreen: { key: "f", modifiers: ["cmd", "control"], label: "Toggled fullscreen" },
};

export const WINDOW_OP_PLACEMENTS: Partial<Record<DecisionChainWindowOp, NonNullable<ScreenControlWindowArgs["placement"]>>> = {
  tile_left: "left",
  tile_right: "right",
  tile_top: "top",
  tile_bottom: "bottom",
  tile_full: "full",
  tile_center: "center",
  tile_top_left: "top-left",
  tile_top_right: "top-right",
  tile_bottom_left: "bottom-left",
  tile_bottom_right: "bottom-right",
  tile_left_third: "left-third",
  tile_center_third: "center-third",
  tile_right_third: "right-third",
  tile_left_two_thirds: "left-two-thirds",
  tile_right_two_thirds: "right-two-thirds",
};

const BROWSER_OWNER_RE = /safari|chrome|chromium|brave|edgemac|edge|firefox|arc|zen|orion|vivaldi|opera/i;

const BUNDLE_TO_BROWSER_APP: Record<string, string> = {
  "com.apple.safari": "Safari",
  "com.google.chrome": "Google Chrome",
  "com.brave.browser": "Brave Browser",
  "com.microsoft.edgemac": "Microsoft Edge",
  "company.thebrowser.browser": "Arc",
  "org.mozilla.firefox": "Firefox",
  "app.zen-browser.zen": "Zen",
  "com.kagi.kagimacOS": "Orion",
  "com.vivaldi.vivaldi": "Vivaldi",
  "com.operasoftware.opera": "Opera",
};

let cachedInstalledApps: { apps: string[]; at: number } | null = null;
let cachedDefaultBrowser: { app: string; at: number } | null = null;

/**
 * Discovers installed macOS apps dynamically (cached 5 min, ~3ms) from standard Apple + user application roots,
 * sorted purely by OS location & recency (`mtimeMs`) — zero hardcoded app name priority lists!
 */
export function discoverInstalledMacApps(maxApps = 64): string[] {
  if (process.platform !== "darwin") return [];
  if (cachedInstalledApps && Date.now() - cachedInstalledApps.at < 300_000) {
    return cachedInstalledApps.apps.slice(0, maxApps);
  }
  const roots: Array<{ dir: string; tier: number }> = [
    { dir: "/System/Cryptexes/App/System/Applications", tier: 0 },
    { dir: "/System/Applications", tier: 1 },
    { dir: "/Applications", tier: 1 },
    { dir: path.join(os.homedir(), "Applications"), tier: 2 },
    { dir: "/System/Applications/Utilities", tier: 3 },
  ];
  const foundByLower = new Map<string, { name: string; tier: number; mtimeMs: number }>();
  foundByLower.set("finder", { name: "Finder", tier: 0, mtimeMs: Date.now() });

  for (const { dir, tier } of roots) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(".") || !entry.toLowerCase().endsWith(".app")) continue;
      const name = entry.slice(0, -4).trim();
      if (!name || name.length > 48) continue;
      const low = name.toLowerCase();
      if (foundByLower.has(low)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(path.join(dir, entry)).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      foundByLower.set(low, { name, tier, mtimeMs });
    }
  }

  const ordered = [...foundByLower.values()]
    .sort((a, b) => a.tier - b.tier || b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    .map((item) => item.name)
    .slice(0, 96);

  cachedInstalledApps = { apps: ordered, at: Date.now() };
  return ordered.slice(0, maxApps);
}

/**
 * Detects the user's real macOS default HTTPS browser via LaunchServices (cached 5 min),
 * falling back cleanly to Safari only if the preference cannot be read.
 */
export function detectDefaultMacBrowser(): string {
  if (process.platform !== "darwin") return "Safari";
  if (cachedDefaultBrowser && Date.now() - cachedDefaultBrowser.at < 300_000) {
    return cachedDefaultBrowser.app;
  }
  let resolved = "Safari";
  try {
    const plistPath = path.join(
      os.homedir(),
      "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
    );
    const jsonText = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
      encoding: "utf8",
      timeout: 800,
      windowsHide: true,
    });
    const parsed = JSON.parse(jsonText) as { LSHandlers?: Array<{ LSHandlerURLScheme?: string; LSHandlerRoleAll?: string }> };
    const handler = parsed.LSHandlers?.find(
      (h) => (h.LSHandlerURLScheme || "").toLowerCase() === "https" && typeof h.LSHandlerRoleAll === "string",
    );
    const bundle = (handler?.LSHandlerRoleAll || "").toLowerCase();
    if (bundle && BUNDLE_TO_BROWSER_APP[bundle]) {
      resolved = BUNDLE_TO_BROWSER_APP[bundle]!;
    }
  } catch {
    resolved = "Safari";
  }
  cachedDefaultBrowser = { app: resolved, at: Date.now() };
  return resolved;
}

/**
 * Resolves the user's active or open browser (frontmost browser -> frontmost open browser window -> system default browser),
 * plus whether its currently active tab is a blank Start Page / New Tab that can be reused directly.
 */
export function resolveBrowserTarget(
  lk: ScreenControlLook | null | undefined,
  preferredWindowId?: number | null,
): {
  app: string;
  windowId?: number;
  activeTabIsBlank: boolean;
} {
  const wins = lk?.windows ?? [];
  const preferredBrowser =
    preferredWindowId != null
      ? wins.find((w) => w.windowId === preferredWindowId && BROWSER_OWNER_RE.test(`${w.app || ""} ${w.owner || ""}`))
      : undefined;
  const frontBrowser = wins.find((w) => w.focused && BROWSER_OWNER_RE.test(`${w.app || ""} ${w.owner || ""}`));
  const anyBrowser = preferredBrowser ?? frontBrowser ?? wins.find((w) => BROWSER_OWNER_RE.test(`${w.app || ""} ${w.owner || ""}`));
  if (anyBrowser) {
    const bw = (lk?.browserTabs ?? []).find((b) => b.windowId === anyBrowser.windowId);
    const activeTab = bw?.tabs?.find((t) => t.active);
    const url = (activeTab?.url || "").trim();
    const title = (activeTab?.title || anyBrowser.title || "").trim();
    const activeTabIsBlank =
      (!url && (!title || /^(?:start page|new tab|favorites|untitled|safari|google chrome|brave|arc)/i.test(title))) ||
      /^(?:about:blank|favorites:|chrome:\/\/newtab|edge:\/\/newtab|brave:\/\/newtab|arc:\/\/newtab|safari-resource:)/i.test(
        url,
      );
    return {
      app: anyBrowser.app || "Safari",
      windowId: anyBrowser.windowId,
      activeTabIsBlank,
    };
  }
  return {
    app: detectDefaultMacBrowser(),
    activeTabIsBlank: true,
  };
}

const WEB_SEARCH_IMPERATIVE_RE =
  /\b(?:search(?:\s+(?:google|the\s+web|online))?|google|look\s+up|find(?:\s+me)?|open(?:\s+up)?|go\s+to|navigate\s+to|pull\s+up|bring\s+up|(?:in|on|into|to)\s+(?:a\s+|this\s+|the\s+)?(?:new|separate|fresh)\s+tab)\b/i;

/**
 * Isolates the actual search/navigation clause (stripping preceding room banter, tab-routing phrases
 * anywhere in the clause, fillers, and outer verbs) to form a clean Google Search query — zero hardcoded sites!
 * Returns `""` when the utterance is multi-sentence chatter with no clear search/navigation imperative.
 */
export function buildWebSearchQuery(goal: string): string {
  let target = String(goal || "").trim();
  if (!target) return "";
  const clauses = target
    .split(/(?<=[.!?])\s+/)
    .map((c) => c.trim())
    .filter(Boolean);
  if (clauses.length > 1) {
    const imperativeClause = [...clauses].reverse().find((c) => WEB_SEARCH_IMPERATIVE_RE.test(c));
    if (!imperativeClause) return "";
    target = imperativeClause;
  }
  const commaParts = target.split(
    /,\s+(?=(?:(?:please|can\s+you|could\s+you|go\s+ahead\s+and|just)\s+)?(?:search(?:\s+(?:google|the\s+web|online))?|google|look\s+up|find(?:\s+me)?|open(?:\s+up)?|go\s+to|navigate\s+to|pull\s+up|bring\s+up|(?:in|at|on|into|to)\s+(?:a\s+|this\s+|the\s+)?(?:new|separate|fresh)\s+tab)\b)/i,
  );
  if (commaParts.length > 1) {
    target = commaParts[commaParts.length - 1]!.trim();
  }
  // Split compound sequential clauses ("go to Safari and then go to BBC" -> "go to BBC") ONLY when the
  // trailing clause itself starts with a search/navigation imperative.
  const seqParts = target.split(/\s+(?:and\s+then|then)\s+/i).map((c) => c.trim()).filter(Boolean);
  if (seqParts.length > 1 && WEB_SEARCH_IMPERATIVE_RE.test(seqParts[seqParts.length - 1]!)) {
    target = seqParts[seqParts.length - 1]!;
  }
  const cleaned = target
    .replace(/^(?:(?:hey\s+daex|oh|um+|uh+|so|well|now|alright|ok(?:ay)?|please|can\s+you|could\s+you|go\s+ahead\s+and|just)[,\s]+)+/i, "")
    .replace(/^open(?:\s+up)?\s+(?:a\s+|this\s+|the\s+)?(?:new|separate|fresh)\s+tab(?:\s+(?:and|then|to)\b|[,\s]+)+/i, "")
    .replace(/(?:^|[\s,]+)(?:in|at|on|into|to)\s+(?:a\s+|this\s+|the\s+)?(?:new|separate|fresh)\s+tab\b[,\s]*/gi, " ")
    .replace(/[.?!]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:(?:hey\s+daex|oh|um+|uh+|so|well|now|alright|ok(?:ay)?|please|can\s+you|could\s+you|go\s+ahead\s+and|just)[,\s]+)+/i, "")
    .replace(
      /^(?:open(?:\s+up)?|go\s+to|navigate\s+to|pull\s+up|bring\s+up|search(?:\s+(?:google|the\s+web|online))?(?:\s+for)?|google|look\s+up|find(?:\s+me)?)\s+/i,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || /[.!?]\s+\S/.test(cleaned)) return "";
  return cleaned.slice(0, 180);
}

function findActiveTab(lk: ScreenControlLook | null | undefined) {
  for (const bw of lk?.browserTabs ?? []) {
    if (lk?.windowId != null && bw.windowId !== lk.windowId) continue;
    const active = (bw.tabs ?? []).find((t) => t.active);
    if (active) return active;
  }
  return null;
}

function describeActiveScreen(lk: ScreenControlLook): string {
  const active = findActiveTab(lk);
  if (active) return `${lk.owner || "browser"} "${active.title || lk.windowTitle || ""}" (${active.url || ""})`;
  return `${lk.owner || "app"} "${lk.windowTitle || ""}"`;
}

function hostMatchesUrl(aRaw: string, bRaw: string): boolean {
  try {
    const a = new URL(aRaw).hostname.replace(/^www\./, "").toLowerCase();
    const b = new URL(bRaw).hostname.replace(/^www\./, "").toLowerCase();
    if (!a || !b) return false;
    return a === b || (a === "x.com" && b === "twitter.com") || (a === "twitter.com" && b === "x.com");
  } catch {
    return false;
  }
}

function getActiveTabUrl(lk: ScreenControlLook | null | undefined): string {
  return findActiveTab(lk)?.url || "";
}

function activeTabSignature(lk: ScreenControlLook | null | undefined): string {
  const active = findActiveTab(lk);
  if (active) return `${active.url || ""}|${active.title || ""}`;
  return lk ? `${lk.owner || ""}|${lk.windowTitle || ""}` : "";
}

function buildFocusPrefix(
  lk: ScreenControlLook | null | undefined,
  wid: number | undefined,
  confirmedFocusWid: number | null,
  waitMs = 45,
): ScreenControlBatchStep[] {
  if (wid == null || confirmedFocusWid === wid || lk?.windows?.find((w) => w.windowId === wid)?.focused) return [];
  return waitMs > 0 ? [{ op: "focus", windowId: wid }, { op: "wait", ms: waitMs }] : [{ op: "focus", windowId: wid }];
}

const TARGET_CONFIDENCE_BY_FAMILY: Partial<Record<DecisionChainStepKind, (p: DecisionChainStepPlan) => number>> = {
  app_or_window: (p) => {
    const wop = p.targetWindowOp;
    if (!wop || wop === "none") return 0;
    const opConf = p.targetWindowOpConfidence ?? 0;
    if (wop === "open_app") return Math.min(opConf, p.targetAppConfidence ?? 0);
    if (wop === "focus_window") return Math.min(opConf, p.targetWindowConfidence ?? 0);
    if (wop === "new_window") {
      const appOrWinConf = Math.max(p.targetAppConfidence ?? 0, p.targetWindowConfidence ?? 0);
      return p.targetApp || p.targetWindowId != null ? Math.min(opConf, Math.max(appOrWinConf, 0.75)) : opConf;
    }
    return opConf;
  },
  browser: (p) => {
    const ba = p.browserAction;
    if (!ba || ba === "none") return 0;
    const baConf = p.browserActionConfidence ?? 0;
    if (ba === "switch_tab") return Math.min(baConf, p.targetTabConfidence ?? 0);
    if (ba === "navigate_url") return Math.min(baConf, p.targetSite?.confidence ?? 0);
    return baConf;
  },
  interact_element: (p) => p.targetElement?.confidence ?? 0,
  drag_element: (p) => Math.min(p.targetElement?.confidence ?? 0, p.dragDestElement?.confidence ?? 0),
  scroll: (p) => (p.scrollAction && p.scrollAction !== "none" ? (p.scrollActionConfidence ?? 0) : 0),
  shortcut_or_system: (p) => (p.targetShortcut && p.targetShortcut !== "none" ? (p.targetShortcutConfidence ?? 0) : 0),
  wait_load: () => 1,
};

function targetConfidenceForFamily(p: DecisionChainStepPlan, kind: DecisionChainStepKind): number {
  return TARGET_CONFIDENCE_BY_FAMILY[kind]?.(p) ?? 0;
}

function isDestructiveFamily(p: DecisionChainStepPlan, kind: DecisionChainStepKind): boolean {
  return (
    (kind === "browser" && p.browserAction === "close_tab") ||
    (kind === "app_or_window" && (p.targetWindowOp === "close" || p.targetWindowOp === "quit"))
  );
}

const LEGACY_STEP_KIND_ADAPTERS: Partial<Record<DecisionChainStepKind, (r: DecisionChainStepPlan) => DecisionChainStepPlan>> = {
  focus_window: (r) => ({ ...r, stepKind: "app_or_window", targetWindowOp: "focus_window", targetWindowOpConfidence: r.targetWindowConfidence ?? r.stepKindConfidence }),
  open_app: (r) => ({ ...r, stepKind: "app_or_window", targetWindowOp: "open_app", targetWindowOpConfidence: r.targetAppConfidence ?? r.stepKindConfidence }),
  window_op: (r) => ({ ...r, stepKind: "app_or_window" }),
  switch_tab: (r) => ({ ...r, stepKind: "browser", browserAction: "switch_tab", browserActionConfidence: r.targetTabConfidence ?? r.stepKindConfidence }),
  navigate_site: (r) => ({ ...r, stepKind: "browser", browserAction: "navigate_url", browserActionConfidence: r.targetSite?.confidence ?? r.stepKindConfidence }),
  click_element: (r) => ({ ...r, stepKind: "interact_element", elementAction: r.elementAction ?? "click", elementActionConfidence: r.elementActionConfidence ?? 1 }),
  scroll_down: (r) => ({ ...r, stepKind: "scroll", scrollAction: "down", scrollActionConfidence: r.stepKindConfidence, scrollPane: r.scrollPane ?? "center" }),
  scroll_up: (r) => ({ ...r, stepKind: "scroll", scrollAction: "up", scrollActionConfidence: r.stepKindConfidence, scrollPane: r.scrollPane ?? "center" }),
  shortcut: (r) =>
    r.targetShortcut && r.targetShortcut in BROWSER_SHORTCUT_MAP
      ? { ...r, stepKind: "browser", browserAction: r.targetShortcut as DecisionBrowserAction, browserActionConfidence: r.targetShortcutConfidence ?? r.stepKindConfidence }
      : { ...r, stepKind: "shortcut_or_system" },
};

const WINDOW_LIFECYCLE_SPECS: Record<"close" | "minimize" | "unfullscreen", { verb: string; waitMs: number; destructive?: boolean }> = {
  close: { verb: "Closed window", waitMs: 160, destructive: true },
  minimize: { verb: "Minimized window", waitMs: 140 },
  unfullscreen: { verb: "Exited fullscreen on", waitMs: 260 },
};

/**
 * Normalizes legacy mock `stepKind` names AND applies one unified probabilistic consistency rule across
 * parallel Decision 2 questions (replacing per-case threshold patches): when the top-voted family has no
 * strong target (`<0.65`) or is a weak `scroll` (`<0.72`) while a concrete non-destructive candidate in the
 * same forward pass has overwhelming target confidence (`>=0.84` / `>=0.88`), promote the higher-joint-score action.
 */
function resolveJointActionPlan(
  raw: DecisionChainStepPlan,
  goal?: string,
  allowWebSearch = false,
  stepsTakenCount = 0,
): DecisionChainStepPlan {
  let plan = LEGACY_STEP_KIND_ADAPTERS[raw.stepKind]?.(raw) ?? raw;

  // Step-1 zero-step completion guard: when nothing has been executed yet (`stepsTakenCount === 0`) and
  // Decision 2 scores `goal_complete` (e.g. user literally said "Done." to click a "Done ->" button!),
  // promote a high-confidence visible UI control (>=0.88) instead of dropping out to System 2!
  if (
    stepsTakenCount === 0 &&
    plan.status === "goal_complete" &&
    (plan.targetElement?.confidence ?? 0) >= 0.88
  ) {
    return {
      ...plan,
      status: "continue_next_step",
      statusConfidence: Math.max(plan.statusConfidence, 0.88),
      stepKind: "interact_element",
      stepKindConfidence: Math.max(plan.stepKindProbabilities?.interact_element ?? 0, 0.88),
      elementAction: plan.elementAction ?? "click",
      elementActionConfidence: plan.elementActionConfidence ?? 1,
    };
  }

  // When Decision 2 hesitates between typing a URL vs `web_search` on Step 1 (e.g. "Go to Twitter.")
  // and votes borderline `handoff_to_system2 (<0.85)` while simultaneously voting high-confidence
  // `browser` (>=0.80) + `web_search` (>=0.88), run `web_search` directly in System 1!
  if (
    allowWebSearch &&
    plan.status === "handoff_to_system2" &&
    plan.statusConfidence < 0.85 &&
    plan.stepKind === "browser" &&
    plan.stepKindConfidence >= 0.80 &&
    plan.browserAction === "web_search" &&
    (plan.browserActionConfidence ?? 0) >= 0.88 &&
    goal &&
    buildWebSearchQuery(goal).length > 0 &&
    !/\b(?:type|write|draft|compose|reply|send|email|message|post|draw|sketch|calculate|compare|explain|summarize)\b/i.test(goal)
  ) {
    plan = {
      ...plan,
      status: "continue_next_step",
      statusConfidence: Math.max(plan.stepKindConfidence, 0.86),
    };
  }

  if (plan.status !== "continue_next_step") return plan;

  // Never let `shortcut_or_system: enter` (Press Return) hijack an explicit click/tap command (e.g. "Click on it."
  // right after highlighting a YouTube thumbnail): promote to visible target element or hand off cleanly!
  const goalExplicitlyClickNotEnter = Boolean(
    goal &&
      /\b(?:click|tap)\b/i.test(goal) &&
      !/\b(?:press\s+(?:enter|return)|hit\s+(?:enter|return))\b/i.test(goal),
  );
  if (plan.stepKind === "shortcut_or_system" && plan.targetShortcut === "enter" && goalExplicitlyClickNotEnter) {
    if ((plan.targetElement?.confidence ?? 0) >= 0.70) {
      return {
        ...plan,
        stepKind: "interact_element",
        stepKindConfidence: Math.max(plan.stepKindProbabilities?.interact_element ?? 0, 0.88),
        elementAction: plan.elementAction ?? "click",
        elementActionConfidence: plan.elementActionConfidence ?? 1,
      };
    }
    return {
      ...plan,
      status: "handoff_to_system2",
      statusConfidence: 0.90,
      stepKind: "none",
      stepKindConfidence: 0.90,
    };
  }

  // Horizontal wheel scrolling in macOS (natural scroll) pans viewports opposite to card/app swipes ("go right"
  // in Avec swipes LEFT!). Only allow horizontal `scroll` when the user explicitly asked to "scroll"; otherwise
  // click a high-confidence directional button (e.g. "Done ->") or hand off cleanly to System 2!
  const isHorizontalScroll =
    plan.stepKind === "scroll" && (plan.scrollAction === "left" || plan.scrollAction === "right");
  if (isHorizontalScroll && !(goal && /\bscroll\b/i.test(goal))) {
    if ((plan.targetElement?.confidence ?? 0) >= 0.78) {
      return {
        ...plan,
        stepKind: "interact_element",
        stepKindConfidence: Math.max(plan.stepKindProbabilities?.interact_element ?? 0, 0.88),
        elementAction: plan.elementAction ?? "click",
        elementActionConfidence: plan.elementActionConfidence ?? 1,
      };
    }
    return {
      ...plan,
      status: "handoff_to_system2",
      statusConfidence: 0.90,
      stepKind: "none",
      stepKindConfidence: 0.90,
    };
  }

  // If the user didn't ask to scroll and a concrete UI element is ALREADY visible on screen with >=0.90 confidence
  // (e.g. YouTube Like button at 1.00), click it instead of letting a moderate scroll (<0.90) scroll it off-screen!
  const goalWantsScroll = Boolean(goal && /\b(?:scroll|swipe|page\s+(?:up|down)|top|bottom)\b/i.test(goal));
  if (
    plan.stepKind === "scroll" &&
    !goalWantsScroll &&
    plan.stepKindConfidence < 0.90 &&
    (plan.targetElement?.confidence ?? 0) >= 0.90
  ) {
    return {
      ...plan,
      stepKind: "interact_element",
      stepKindConfidence: Math.max(plan.stepKindProbabilities?.interact_element ?? 0, 0.90),
      elementAction: plan.elementAction ?? "click",
      elementActionConfidence: plan.elementActionConfidence ?? 1,
    };
  }

  const chosenTarget = targetConfidenceForFamily(plan, plan.stepKind);
  const chosenWeak =
    plan.stepKind === "none" ||
    chosenTarget < 0.65 ||
    (plan.stepKind === "scroll" && plan.stepKindConfidence < 0.72);
  if (!chosenWeak) return plan;

  // Score all concrete non-destructive families from this same single Decision 2 forward pass.
  const candidates: DecisionChainStepKind[] = [
    "interact_element",
    "app_or_window",
    "browser",
    "shortcut_or_system",
  ];
  let bestKind: DecisionChainStepKind | null = null;
  let bestScore =
    plan.stepKind === "none"
      ? 0
      : plan.stepKind === "scroll"
        ? plan.stepKindConfidence * 0.75
        : plan.stepKindConfidence * chosenTarget;
  for (const kind of candidates) {
    if (kind === plan.stepKind || isDestructiveFamily(plan, kind)) continue;
    const tConf = targetConfidenceForFamily(plan, kind);
    const minNeeded = plan.stepKind === "none" ? 0.90 : chosenTarget < 0.65 ? 0.84 : 0.88;
    if (tConf < minNeeded) continue;
    const famProb = plan.stepKindProbabilities?.[kind] ?? 0.40;
    const score = tConf * (0.5 + 0.5 * famProb);
    if (score > bestScore) {
      bestScore = score;
      bestKind = kind;
    }
  }
  if (!bestKind) return plan;
  return {
    ...plan,
    stepKind: bestKind,
    stepKindConfidence: Math.max(plan.stepKindProbabilities?.[bestKind] ?? 0, 0.86),
    ...(bestKind === "interact_element"
      ? { elementAction: plan.elementAction ?? "click", elementActionConfidence: plan.elementActionConfidence ?? 1 }
      : {}),
  };
}

export async function runSystem1CuaHarness(opts: System1HarnessOptions): Promise<System1HarnessOutcome> {
  const maxSteps = Math.max(2, Math.min(10, opts.maxSteps ?? 8));
  const visionMode: System1VisionMode = opts.visionMode ?? "adaptive";
  const maxVisionTicks = visionMode === "off" ? 0 : visionMode === "always" ? maxSteps + 1 : (opts.maxVisionTicks ?? 2);
  const planStepFn = opts.planStepImpl ?? planNextSystem1ChainStep;
  const candidateSites: DecisionChainSiteCandidate[] = extractSpokenSitesFromGoal(opts.goal);
  const installedApps = opts.installedApps ?? discoverInstalledMacApps(64);

  const stepsTaken: string[] = [];
  const errorsEncountered: string[] = [];
  const triedNoHelp: string[] = [];
  const visitedKeys = new Set<string>();
  const deadWindowIds = new Set<number>();
  const repeatCounts = new Map<string, number>();
  const persistentlyExcluded = new Set<string>();
  const clickedCounts = new Map<string, number>();
  let previousLabels: ReadonlySet<string> | null = null;
  let zeroProgressRetries = 0;
  let consecutiveWeakTicks = 0;
  let errorRecoveries = 0;
  let scrollCount = 0;
  let waitLoadCount = 0;
  let visionTicks = 0;
  let textTicks = 0;
  let didWebSearch = false;
  let didDestructiveRepeat = false;
  let confirmedFocusWid: number | null = null;
  let currentLook = opts.initialLook;

  const emit = (event_type: string, data: Record<string, unknown>, ms?: number) => {
    opts.onEvent?.({ event_type, data, ...(ms != null ? { ms } : {}) });
  };

  const completedOut = (): System1HarnessOutcome => ({
    outcome: "completed",
    summary: `Completed in ${stepsTaken.length} fast step${stepsTaken.length === 1 ? "" : "s"} (${describeActiveScreen(currentLook!)}).`,
    stepsTaken,
    finalLook: currentLook!,
    visionTicks,
    textTicks,
    errorRecoveries,
  });

  const abortedOut = (): System1HarnessOutcome => ({
    outcome: "aborted",
    stepsTaken,
    finalLook: currentLook,
    visionTicks,
    textTicks,
    errorRecoveries,
  });

  const handoffOut = (reason: string, step: number): System1HarnessOutcome => {
    emit("s1_chain_handoff", { step, reason, stepsTaken, errorsEncountered, visionTicks, textTicks });
    return {
      outcome: "handoff",
      reason,
      stepsTaken,
      errorsEncountered,
      finalLook: currentLook,
      visionTicks,
      textTicks,
      errorRecoveries,
    };
  };

  // Fail-fast escalation: once System 1 has completed >=1 step, bail to System 2 after 2 consecutive
  // weak/no-progress ticks instead of burning extra ticks on controls System 1 cannot finish (e.g. continuous sliders).
  const checkFailFastAfterWeakTick = (reason: string, step: number): System1HarnessOutcome | null => {
    consecutiveWeakTicks += 1;
    return stepsTaken.length >= 1 && consecutiveWeakTicks >= 2
      ? handoffOut(`fail_fast_weak_progress:${reason}`, step)
      : null;
  };

  const loadCompactScreenshot = async (
    lk: ScreenControlLook | null,
    marks?: SetOfMarkBadge[],
  ): Promise<{ base64: string; mimeType: string } | null> => {
    if (!lk?.screenshotPath || !opts.encodeImage) return null;
    const exists = await access(lk.screenshotPath).then(() => true, () => false);
    if (!exists) return null;
    const encodeOpts: ImageEncodeOptions | undefined = marks && marks.length > 0 ? { marks } : undefined;
    // 1024px keeps numbered cyan Set-of-Marks `[#N]` badges razor sharp on dense YouTube/Mail/X pages (~500ms)
    return await opts.encodeImage(lk.screenshotPath, marks?.length ? 1024 : 768, encodeOpts).catch(() => null);
  };

  if (opts.isHalted()) return abortedOut();
  if (!currentLook) {
    try {
      currentLook = await opts.copilot.look({ scope: "auto" });
      opts.onLookUpdated?.(currentLook);
    } catch (err) {
      return handoffOut(`init_look_error:${err instanceof Error ? err.message : String(err)}`, 0);
    }
  }
  if (opts.isHalted()) return abortedOut();

  const visitedNavHosts = new Set<string>();
  const planWithGear = async (
    stepIdx: number,
    gear: System1HarnessGear,
    excludedOverride?: ReadonlySet<string> | null,
  ): Promise<DecisionChainStepPlan | null> => {
    const excluded = new Set<string>(persistentlyExcluded);
    if (excludedOverride) {
      for (const l of excludedOverride) excluded.add(l);
    }
    let img: { base64: string; mimeType: string } | null = null;
    if (gear === "s1_vision") {
      const somMarks = buildSystem1VisualMarks(currentLook, {
        maxTotal: 128,
        previousLabels,
        excludedLabels: excluded.size > 0 ? excluded : null,
        clickedCounts: clickedCounts.size > 0 ? clickedCounts : null,
      });
      img = await loadCompactScreenshot(currentLook, somMarks);
      if (img) visionTicks += 1;
      else textTicks += 1;
    } else {
      textTicks += 1;
    }
    const activeUrl = getActiveTabUrl(currentLook);
    const allOpenTabUrls = (currentLook?.browserTabs ?? []).flatMap((bw) => (bw.tabs ?? []).map((t) => t.url || ""));
    const remainingSites = candidateSites.filter((s) => {
      const key = s.url.replace(/\/+$/, "").toLowerCase();
      // Only treat a visited host as done if an open tab STILL holds that host (never if overwritten in the wrong window!).
      if (visitedNavHosts.has(key) && (allOpenTabUrls.length === 0 || allOpenTabUrls.some((u) => hostMatchesUrl(u, s.url)))) {
        return false;
      }
      if (stepsTaken.length >= 1 && activeUrl && hostMatchesUrl(activeUrl, s.url)) return false;
      return true;
    });
    const rawPlan = await planStepFn({
      apiKey: opts.apiKey,
      goal: opts.goal,
      recentTurns: opts.recentTurns,
      stepsTaken,
      triedNoHelp,
      previousLabels,
      excludedLabels: excluded.size > 0 ? excluded : null,
      clickedCounts: clickedCounts.size > 0 ? clickedCounts : null,
      candidateSites: remainingSites,
      installedApps,
      allowWebSearch: !didWebSearch,
      allowWaitLoad: waitLoadCount < 2,
      ...(img ? { imageBase64: img.base64, imageMimeType: img.mimeType } : {}),
      look: currentLook!,
      stepIndex: Math.min(stepIdx, maxSteps),
      maxSteps,
      signal: opts.signal,
    });
    return rawPlan
      ? resolveJointActionPlan(rawPlan, opts.goal, !didWebSearch && stepsTaken.length === 0, stepsTaken.length)
      : null;
  };

  const emitPlan = (stepIdx: number, plan: DecisionChainStepPlan) => {
    emit(
      "s1_chain_plan",
      {
        step: stepIdx,
        gear: plan.usedVision ? "s1_vision" : "s1_text",
        status: plan.status,
        statusConf: Number(plan.statusConfidence.toFixed(3)),
        stepKind: plan.stepKind,
        stepKindConf: Number(plan.stepKindConfidence.toFixed(3)),
        targetWindowId: plan.targetWindowId,
        targetApp: plan.targetApp ? `${plan.targetApp}:${(plan.targetAppConfidence ?? 0).toFixed(2)}` : undefined,
        windowAction: plan.targetWindowOp ? `${plan.targetWindowOp}:${(plan.targetWindowOpConfidence ?? 0).toFixed(2)}` : undefined,
        browserAction: plan.browserAction ? `${plan.browserAction}:${(plan.browserActionConfidence ?? 0).toFixed(2)}` : undefined,
        targetTabIndex: plan.targetTabIndex,
        targetSite: plan.targetSite
          ? `${plan.targetSite.url}${plan.targetSite.newTab ? " [newTab]" : ""}:${plan.targetSite.confidence.toFixed(2)}`
          : undefined,
        elementAction: plan.elementAction,
        targetElement: plan.targetElement ? `${plan.targetElement.label}:${plan.targetElement.confidence.toFixed(2)}` : undefined,
        dragDest: plan.dragDestElement ? `${plan.dragDestElement.label}:${plan.dragDestElement.confidence.toFixed(2)}` : undefined,
        scroll: plan.scrollAction ? `${plan.scrollAction}@${plan.scrollPane || "center"}:${(plan.scrollActionConfidence ?? 0).toFixed(2)}` : undefined,
        systemAction: plan.targetShortcut ? `${plan.targetShortcut}:${(plan.targetShortcutConfidence ?? 0).toFixed(2)}` : undefined,
        tokens: plan.inputTokens,
      },
      plan.ms,
    );
  };

  const isDestructivePlan = (p: DecisionChainStepPlan): boolean => isDestructiveFamily(p, p.stepKind);
  const getSelectedTargetConf = (p: DecisionChainStepPlan): number => targetConfidenceForFamily(p, p.stepKind);

  const canExecutePlan = (p: DecisionChainStepPlan): boolean => {
    if (p.stepKind === "none") return false;
    const destructive = isDestructivePlan(p);
    const targetConf = getSelectedTargetConf(p);
    if (destructive) {
      return (
        p.status === "continue_next_step" &&
        p.statusConfidence >= 0.80 &&
        p.stepKindConfidence >= 0.76 &&
        targetConf >= 0.78
      );
    }
    // Single clean non-destructive gate using Decision 2's probability mass:
    const clearAction = (p.stepKindNonNoneProb ?? 0) >= 0.88 && p.statusConfidence >= 0.85;
    const highFamily =
      p.status === "continue_next_step" &&
      ((p.statusConfidence >= 0.88 && (p.stepKindConfidence >= 0.85 || clearAction)) ||
        (p.statusConfidence >= 0.72 && p.stepKindConfidence >= 0.94));
    const minTarget = highFamily ? 0.65 : p.usedVision ? 0.70 : 0.74;
    if (targetConf < minTarget) return false;
    if (p.status === "continue_next_step") {
      const minKind = p.statusConfidence >= 0.84 && (targetConf >= 0.82 || clearAction) ? 0.55 : p.usedVision ? 0.70 : 0.74;
      return p.stepKindConfidence >= minKind;
    }
    const handoffProb = p.statusProbabilities?.handoff_to_system2 ?? p.statusConfidence;
    return p.status === "handoff_to_system2" && handoffProb < 0.65 && p.stepKindConfidence >= 0.72 && targetConf >= 0.82;
  };

  let forceVisionNextTick = visionMode === "always";
  let lastVisionShiftReason = "";

  for (let stepIdx = 1; stepIdx <= maxSteps + 1; stepIdx++) {
    if (opts.isHalted()) return abortedOut();

    if (opts.hasSteering?.() && stepsTaken.length > 0) {
      return handoffOut("mid_chain_user_steer", stepIdx);
    }

    opts.onPhase?.(`System-1 step ${stepIdx}/${maxSteps}${forceVisionNextTick ? " (vision)" : ""}`);
    const canUseVision = visionMode !== "off" && visionTicks < maxVisionTicks;
    const initialGear: System1HarnessGear =
      (visionMode === "always" || forceVisionNextTick) && canUseVision ? "s1_vision" : "s1_text";
    if (initialGear === "s1_vision" && lastVisionShiftReason) {
      emit("s1_gear_shift", { step: stepIdx, from: "s1_text", to: "s1_vision", reason: lastVisionShiftReason });
      lastVisionShiftReason = "";
    }
    forceVisionNextTick = visionMode === "always";

    let plan = await planWithGear(stepIdx, initialGear);
    if (opts.isHalted()) return abortedOut();
    if (!plan) return handoffOut("planner_null", stepIdx);
    emitPlan(stepIdx, plan);

    const textExecutable = canExecutePlan(plan);
    const needsVisualCompletionCheck =
      plan.status === "goal_complete" &&
      stepsTaken.length >= 1 &&
      plan.statusConfidence >= 0.48 &&
      plan.statusConfidence < 0.80;
    const needsVisualStepRescue =
      !textExecutable &&
      plan.status === "continue_next_step" &&
      !isDestructivePlan(plan) &&
      ((plan.stepKind !== "none" && plan.stepKindConfidence >= 0.45 && plan.stepKindConfidence < 0.78) ||
        (plan.stepKind === "interact_element" &&
          plan.targetElement != null &&
          plan.targetElement.confidence >= (plan.stepKindConfidence >= 0.85 ? 0.30 : 0.45) &&
          plan.targetElement.confidence < 0.78));
    const needsVisualHandoffDoubleCheck =
      !textExecutable &&
      plan.status === "handoff_to_system2" &&
      plan.statusConfidence < 0.88 &&
      stepsTaken.length >= 1 &&
      stepIdx <= maxSteps;

    if (
      !plan.usedVision &&
      visionMode === "adaptive" &&
      visionTicks < maxVisionTicks &&
      (needsVisualCompletionCheck || needsVisualStepRescue || needsVisualHandoffDoubleCheck)
    ) {
      const shiftReason = needsVisualCompletionCheck
        ? "ambiguous_completion"
        : needsVisualStepRescue
          ? "low_confidence"
          : "handoff_visual_check";
      emit("s1_gear_shift", { step: stepIdx, from: "s1_text", to: "s1_vision", reason: shiftReason });
      const visionPlan = await planWithGear(stepIdx, "s1_vision");
      if (opts.isHalted()) return abortedOut();
      if (visionPlan) {
        emitPlan(stepIdx, visionPlan);
        if (!textExecutable || canExecutePlan(visionPlan) || visionPlan.status === "goal_complete") {
          plan = visionPlan;
        }
      }
    }

    const completeAccepted =
      plan.status === "goal_complete" &&
      stepsTaken.length >= 1 &&
      (plan.statusConfidence >= 0.80 ||
        (plan.usedVision && plan.statusConfidence >= 0.68) ||
        (plan.stepKind === "none" && plan.statusConfidence >= 0.72) ||
        (plan.stepKind === "none" && didDestructiveRepeat && plan.statusConfidence >= 0.55));

    if (completeAccepted) return completedOut();

    if (stepIdx > maxSteps) return handoffOut("max_steps_reached", stepIdx);

    const destructiveStepNow = isDestructivePlan(plan);
    if (!canExecutePlan(plan)) {
      if (destructiveStepNow && didDestructiveRepeat && stepsTaken.length >= 1 && plan.statusConfidence < 0.80) {
        return completedOut();
      }
      return handoffOut(`handoff_${plan.status}_${plan.stepKind}_${plan.stepKindConfidence.toFixed(2)}`, stepIdx);
    }

    // Translate tool family + sub-action into concrete `ScreenControlBatchStep[]` (`beforeToolCall` stage)
    let stepKey = "";
    let stepDesc = "";
    let clickedLabelLower: string | null = null;
    let isBrowserNavClick = false;
    let isWindowMutating = false;
    let useVisualDiffProgress = false;
    let skipProgressCheck = false;
    let targetFocusWid: number | undefined;
    let stepWindowId: number | undefined;
    let batchSteps: ScreenControlBatchStep[] = [];
    const clearNonNoneActionNow = !destructiveStepNow && (plan.stepKindNonNoneProb ?? 0) >= 0.88 && plan.statusConfidence >= 0.85;
    const minTargetConf =
      !destructiveStepNow &&
      plan.status === "continue_next_step" &&
      ((plan.statusConfidence >= 0.88 && (plan.stepKindConfidence >= 0.85 || clearNonNoneActionNow)) ||
        (plan.statusConfidence >= 0.72 && plan.stepKindConfidence >= 0.94))
        ? 0.65
        : plan.usedVision
          ? 0.70
          : 0.74;

    const resolveLiveWindowId = (): number | undefined => {
      const wins = currentLook!.windows ?? [];
      const liveWindowIds = new Set(wins.map((w) => w.windowId));
      const pickedLiveWid =
        plan.targetWindowId != null &&
        !deadWindowIds.has(plan.targetWindowId) &&
        (liveWindowIds.size === 0 || liveWindowIds.has(plan.targetWindowId))
          ? plan.targetWindowId
          : undefined;
      const fallbackWid =
        currentLook!.windowId != null && !deadWindowIds.has(currentLook!.windowId)
          ? currentLook!.windowId
          : undefined;
      if (pickedLiveWid != null) {
        const pickedWin = wins.find((w) => w.windowId === pickedLiveWid);
        const matchesPickedApp = Boolean(
          plan.targetApp &&
            (plan.targetAppConfidence ?? 0) >= 0.40 &&
            pickedWin &&
            (pickedWin.app || "").toLowerCase() === plan.targetApp.toLowerCase(),
        );
        // Honor a live picked window even when probability splits across 2 sibling windows of the SAME app
        // (e.g. two Notes/Safari windows splitting 0.48/0.46 -> NEVER silently substitute an unrelated fallbackWid!).
        if ((plan.targetWindowConfidence ?? 0) >= 0.35 || matchesPickedApp || fallbackWid == null) {
          return pickedLiveWid;
        }
      }
      if (plan.targetApp && (plan.targetAppConfidence ?? 0) >= 0.45) {
        const appWin = wins.find(
          (w) => !deadWindowIds.has(w.windowId) && (w.app || "").toLowerCase() === plan.targetApp!.toLowerCase(),
        );
        if (appWin) return appWin.windowId;
      }
      return fallbackWid;
    };

    const applyShortcutSpec = (
      sc: ShortcutSpec,
      ns: string,
      opName: string,
      wid: number | undefined,
    ): System1HarnessOutcome | null => {
      const cnt = (repeatCounts.get(`${ns}:${opName}`) ?? 0) + 1;
      if (sc.repeatable && cnt > 6) return handoffOut(`max_repeats:${opName}`, stepIdx);
      repeatCounts.set(`${ns}:${opName}`, cnt);
      if (sc.destructive) didDestructiveRepeat = true;
      if (sc.skipProgressCheck) skipProgressCheck = true;
      stepKey = sc.repeatable ? `${ns}:${opName}:${cnt}` : `${ns}:${opName}`;
      stepDesc = sc.label;
      targetFocusWid = wid;
      batchSteps = [
        ...(!sc.globalOsKey ? buildFocusPrefix(currentLook, wid, confirmedFocusWid, 45) : []),
        { op: "press", key: sc.key, ...(sc.modifiers ? { modifiers: sc.modifiers } : {}) },
      ];
      return null;
    };

    if (plan.stepKind === "app_or_window" && plan.targetWindowOp && plan.targetWindowOp !== "none") {
      const wop = plan.targetWindowOp;
      isWindowMutating = true;
      if (wop === "open_app" && plan.targetApp && (plan.targetAppConfidence ?? 0) >= minTargetConf) {
        stepKey = `open_app:${plan.targetApp.toLowerCase()}`;
        stepDesc = `Opened ${plan.targetApp}`;
        // Give newly launched native/Electron apps (e.g. Avec, Slack) time to surface their window before Step 2 looks
        batchSteps = [{ op: "open", app: plan.targetApp }, { op: "wait", ms: 550 }];
      } else if (wop === "focus_window" && plan.targetWindowId != null && (plan.targetWindowConfidence ?? 0) >= minTargetConf) {
        stepKey = `focus:${plan.targetWindowId}`;
        stepDesc = `Focused window wid=${plan.targetWindowId}`;
        targetFocusWid = plan.targetWindowId;
        stepWindowId = plan.targetWindowId;
        batchSteps = [{ op: "focus", windowId: plan.targetWindowId }, { op: "wait", ms: 120 }];
      } else if (wop === "new_window") {
        const winApp =
          (plan.targetApp && (plan.targetAppConfidence ?? 0) >= 0.55 ? plan.targetApp : undefined) ??
          currentLook!.windows?.find((w) => w.windowId === resolveLiveWindowId())?.app;
        if (!winApp) return handoffOut("missing_app_for_new_window", stepIdx);
        const cnt = (repeatCounts.get(`new_window:${winApp.toLowerCase()}`) ?? 0) + 1;
        if (cnt > 4) return handoffOut("max_new_windows", stepIdx);
        repeatCounts.set(`new_window:${winApp.toLowerCase()}`, cnt);
        stepKey = `new_window:${winApp.toLowerCase()}:${cnt}`;
        stepDesc = `Opened new ${winApp} window`;
        batchSteps = [{ op: "new_window", app: winApp }, { op: "wait", ms: 260 }];
      } else {
        const wid = resolveLiveWindowId();
        if (wid == null) return handoffOut(`missing_window_for_${wop}`, stepIdx);
        stepWindowId = wid;
        stepKey = `winop:${wop}:${wid}`;
        if (wop === "quit") {
          didDestructiveRepeat = true;
          const quitApp = currentLook!.windows?.find((w) => w.windowId === wid)?.app || plan.targetApp;
          stepDesc = `Quit ${quitApp || `wid=${wid}`}`;
          batchSteps = [{ op: "quit", ...(quitApp ? { app: quitApp } : { windowId: wid }) }, { op: "wait", ms: 220 }];
        } else if (wop in WINDOW_LIFECYCLE_SPECS) {
          const spec = WINDOW_LIFECYCLE_SPECS[wop as keyof typeof WINDOW_LIFECYCLE_SPECS];
          if (spec.destructive) didDestructiveRepeat = true;
          stepDesc = `${spec.verb} wid=${wid}`;
          batchSteps = [{ op: wop as "close" | "minimize" | "unfullscreen", windowId: wid }, { op: "wait", ms: spec.waitMs }];
        } else {
          const placement = WINDOW_OP_PLACEMENTS[wop];
          if (!placement) return handoffOut(`unknown_winop_${wop}`, stepIdx);
          stepDesc = `Tiled window wid=${wid} (${placement})`;
          skipProgressCheck = true;
          batchSteps = [{ op: "tile", windowId: wid, placement }, { op: "wait", ms: 140 }];
        }
      }
    } else if (plan.stepKind === "browser" && plan.browserAction && plan.browserAction !== "none") {
      const ba = plan.browserAction;
      const preferredBrowserWid =
        plan.targetWindowId != null && (plan.targetWindowConfidence ?? 0) >= 0.55 ? plan.targetWindowId : undefined;
      if (ba === "switch_tab" && plan.targetTabIndex != null && (plan.targetTabConfidence ?? 0) >= minTargetConf) {
        const tabWid = plan.targetTabWindowId ?? preferredBrowserWid ?? currentLook!.windowId;
        stepKey = `tab:${tabWid ?? 0}:${plan.targetTabIndex}`;
        stepDesc = `Switched to tab #${plan.targetTabIndex}`;
        targetFocusWid = tabWid;
        batchSteps = [
          ...buildFocusPrefix(currentLook, tabWid, confirmedFocusWid, 0),
          { op: "switch_tab", index: plan.targetTabIndex, ...(tabWid != null ? { windowId: tabWid } : {}) },
          { op: "wait", ms: 140 },
        ];
      } else if (ba === "navigate_url" && plan.targetSite && plan.targetSite.confidence >= minTargetConf) {
        const site = plan.targetSite;
        const browser = resolveBrowserTarget(currentLook, preferredBrowserWid);
        const openNew = site.newTab && !browser.activeTabIsBlank;
        stepKey = `nav:${browser.windowId ?? 0}:${site.url.toLowerCase()}:${openNew ? "new" : "cur"}`;
        visitedNavHosts.add(site.url.replace(/\/+$/, "").toLowerCase());
        stepDesc = `Navigated ${browser.app} to ${site.url}${openNew ? " (new tab)" : ""}`;
        targetFocusWid = browser.windowId ?? currentLook!.windowId;
        batchSteps = [
          {
            op: "navigate",
            url: site.url,
            app: browser.app,
            ...(browser.windowId != null ? { windowId: browser.windowId } : {}),
            ...(openNew ? { newTab: true } : {}),
            waitMs: 1100,
          },
          { op: "wait", ms: 380 },
        ];
      } else if (ba === "web_search" && !didWebSearch) {
        const query = buildWebSearchQuery(opts.goal);
        if (!query) return handoffOut("empty_web_search_query", stepIdx);
        const browser = resolveBrowserTarget(currentLook, preferredBrowserWid);
        const openNew = !browser.activeTabIsBlank || Boolean(plan.openInNewTab);
        didWebSearch = true;
        const isGoogleHome = query.trim().toLowerCase() === "google";
        stepKey = isGoogleHome ? "navigate:google.com" : `web_search:${query.toLowerCase()}`;
        stepDesc = isGoogleHome
          ? `Opened Google in ${browser.app}${openNew ? " (new tab)" : ""}`
          : `Searched Google in ${browser.app} for "${query}"${openNew ? " (new tab)" : ""}`;
        targetFocusWid = browser.windowId ?? currentLook!.windowId;
        batchSteps = [
          {
            op: "navigate",
            url: isGoogleHome ? "https://www.google.com/" : `https://www.google.com/search?q=${encodeURIComponent(query)}`,
            app: browser.app,
            ...(browser.windowId != null ? { windowId: browser.windowId } : {}),
            ...(openNew ? { newTab: true } : {}),
            waitMs: 1400,
          },
          { op: "wait", ms: 420 },
        ];
      } else if (BROWSER_SHORTCUT_MAP[ba]) {
        const browser = resolveBrowserTarget(currentLook, preferredBrowserWid);
        const capped = applyShortcutSpec(BROWSER_SHORTCUT_MAP[ba]!, "browser", ba, browser.windowId ?? currentLook!.windowId);
        if (capped) return capped;
      } else {
        return handoffOut(`unhandled_browser_${ba}`, stepIdx);
      }
    } else if (plan.stepKind === "interact_element" && plan.targetElement && plan.targetElement.confidence >= minTargetConf) {
      const el = plan.targetElement;
      const elAct: DecisionElementAction = plan.elementAction ?? "click";
      clickedLabelLower = el.label.toLowerCase();
      const priorElClicks = clickedCounts.get(clickedLabelLower) ?? 0;
      stepKey = elAct === "click" && priorElClicks === 1 ? `click:${clickedLabelLower}:2` : `${elAct}:${clickedLabelLower}`;
      targetFocusWid = currentLook!.windowId;
      const target = el.ref != null ? { ref: el.ref } : { x: el.x!, y: el.y! };
      if (elAct === "ring") {
        stepDesc = `Highlighted "${el.label}"`;
        skipProgressCheck = true;
        batchSteps = [{ op: "ring", target, label: el.label, tone: "cyan" }];
      } else if (elAct === "hover") {
        stepDesc = `Hovered over "${el.label}"`;
        useVisualDiffProgress = true;
        batchSteps = [{ op: "hover", target, intent: `System-1 hover: ${el.label}` }, { op: "wait", ms: 260 }];
      } else {
        isBrowserNavClick = elAct === "click" && BROWSER_OWNER_RE.test(currentLook!.owner || "");
        useVisualDiffProgress = true;
        const clickMeta =
          elAct === "right_click"
            ? { verb: "Right-clicked", button: "right" as const, waitMs: 220 }
            : elAct === "double_click"
              ? { verb: "Double-clicked", count: 2, waitMs: 280 }
              : { verb: "Clicked", waitMs: isBrowserNavClick ? 320 : 180 };
        stepDesc = `${clickMeta.verb} "${el.label}"`;
        batchSteps = [
          {
            op: "click",
            target,
            ...(clickMeta.button ? { button: clickMeta.button } : {}),
            ...(clickMeta.count ? { count: clickMeta.count } : {}),
            intent: `System-1 ${elAct}: ${el.label}`,
          },
          { op: "wait", ms: clickMeta.waitMs },
        ];
      }
    } else if (
      plan.stepKind === "drag_element" &&
      plan.targetElement &&
      plan.dragDestElement &&
      plan.targetElement.confidence >= minTargetConf &&
      plan.dragDestElement.confidence >= minTargetConf &&
      plan.targetElement.x != null &&
      plan.targetElement.y != null &&
      plan.dragDestElement.x != null &&
      plan.dragDestElement.y != null
    ) {
      const src = plan.targetElement;
      const dst = plan.dragDestElement;
      stepKey = `drag:${src.label.toLowerCase()}->${dst.label.toLowerCase()}`;
      stepDesc = `Dragged "${src.label}" onto "${dst.label}"`;
      useVisualDiffProgress = true;
      targetFocusWid = currentLook!.windowId;
      batchSteps = [
        {
          op: "drag",
          points: [
            { x: src.x!, y: src.y! },
            { x: dst.x!, y: dst.y! },
          ],
          intent: `System-1 drag "${src.label}" -> "${dst.label}"`,
        },
        { op: "wait", ms: 260 },
      ];
    } else if (plan.stepKind === "scroll" && plan.scrollAction && plan.scrollAction !== "none") {
      if (scrollCount >= 4) return handoffOut("max_scrolls_in_chain", stepIdx);
      scrollCount += 1;
      const sa: DecisionScrollAction = plan.scrollAction;
      const pane: DecisionScrollPane = plan.scrollPane ?? "center";
      stepKey = `scroll:${sa}:${pane}:${scrollCount}`;
      useVisualDiffProgress = true;
      const xFrac = pane === "left_pane" ? 0.14 : pane === "right_pane" ? 0.84 : 0.5;
      const scrollPt = {
        x: Math.round(Math.max(200, currentLook!.width) * xFrac),
        y: Math.round(Math.max(200, currentLook!.height) * 0.5),
      };
      if (sa === "top" || sa === "bottom") {
        const extremeDy = sa === "top" ? -100 : 100;
        stepDesc = `Scrolled to ${sa} (${pane})`;
        batchSteps = [
          { op: "scroll", target: scrollPt, dx: 0, dy: extremeDy, autoFocus: true },
          { op: "scroll", target: scrollPt, dx: 0, dy: extremeDy, autoFocus: false },
          { op: "scroll", target: scrollPt, dx: 0, dy: extremeDy, autoFocus: false },
          { op: "wait", ms: 160 },
        ];
      } else {
        const mag = resolveScrollMagnitude(opts.goal);
        stepDesc = `Scrolled ${sa} (${pane})`;
        batchSteps = [
          {
            op: "scroll",
            target: scrollPt,
            dx: sa === "left" ? -mag : sa === "right" ? mag : 0,
            dy: sa === "up" ? -mag : sa === "down" ? mag : 0,
            autoFocus: true,
          },
          { op: "wait", ms: 220 },
        ];
      }
    } else if (plan.stepKind === "shortcut_or_system" && plan.targetShortcut && plan.targetShortcut !== "none") {
      const sym = plan.targetShortcut;
      if (sym === "clear_highlights") {
        stepKey = "system:clear_highlights";
        stepDesc = "Cleared screen highlights";
        skipProgressCheck = true;
        batchSteps = [{ op: "clear" }];
      } else if (SYSTEM_SHORTCUT_MAP[sym]) {
        const capped = applyShortcutSpec(SYSTEM_SHORTCUT_MAP[sym]!, "sys", sym, currentLook!.windowId);
        if (capped) return capped;
      } else {
        return handoffOut(`unknown_sys_${sym}`, stepIdx);
      }
    } else if (plan.stepKind === "wait_load") {
      if (waitLoadCount >= 2) return handoffOut("max_waits_in_chain", stepIdx);
      waitLoadCount += 1;
      stepKey = `wait_load:${waitLoadCount}`;
      stepDesc = "Waited for page/app to finish loading";
      skipProgressCheck = true;
      batchSteps = [{ op: "wait", ms: 1200 }];
    } else {
      return handoffOut(`low_target_conf_${plan.stepKind}`, stepIdx);
    }

    // Cycle detection -> 1 in-loop recovery with masking + Gear-2 Vision instead of insta-bailing!
    if (visitedKeys.has(stepKey)) {
      if (clickedLabelLower) persistentlyExcluded.add(clickedLabelLower);
      const failFast = checkFailFastAfterWeakTick(`cycle:${stepKey}`, stepIdx);
      if (failFast) return failFast;
      if (zeroProgressRetries < 1 && stepIdx < maxSteps) {
        zeroProgressRetries += 1;
        triedNoHelp.push(`${stepDesc} (already performed — choose a DIFFERENT next step or finish!)`);
        if (visionMode === "adaptive" && visionTicks < maxVisionTicks) {
          forceVisionNextTick = true;
          lastVisionShiftReason = "cycle_recovery";
        }
        emit("s1_chain_retry_after_noop", { step: stepIdx, tried: stepDesc, reason: "cycle_avoided" });
        continue;
      }
      return handoffOut(`cycle_detected:${stepKey}`, stepIdx);
    }
    visitedKeys.add(stepKey);

    const beforeSig = opts.computeStateSig(currentLook);
    const beforeTabSig = activeTabSignature(currentLook);
    const beforeLabels = extractLookLabelSet(currentLook);
    const beforeScreenshotPath = currentLook!.screenshotPath || "";
    const beforeScreenshotBytes =
      beforeScreenshotPath && opts.imagesDiffer && useVisualDiffProgress
        ? await readFile(beforeScreenshotPath).catch(() => undefined)
        : undefined;
    const tExec = Date.now();
    let batchRes;
    let execErrMsg: string | null = null;
    try {
      batchRes = await opts.copilot.batch({
        steps: batchSteps,
        stopOnError: true,
        finalLook: true,
        scope: "auto",
      });
    } catch (err) {
      execErrMsg = err instanceof Error ? err.message : String(err);
    }
    const execMs = Date.now() - tExec;
    let afterLook = batchRes?.look ?? null;

    // Pi-style In-Loop Error Recovery (`isError: true`)
    if (execErrMsg || !batchRes?.ok || !afterLook) {
      const errText = execErrMsg ?? batchRes?.results.find((r) => !r.ok)?.error ?? "no_post_look";
      const isStaleWindowErr = !execErrMsg && /not open any more|window_missing|screen_control_target_changed/i.test(errText);
      if (isStaleWindowErr && stepWindowId != null) deadWindowIds.add(stepWindowId);
      if (!execErrMsg) {
        if (afterLook && !isStaleWindowErr) {
          currentLook = afterLook;
          opts.onLookUpdated?.(afterLook);
        } else if (!opts.isHalted()) {
          const refreshed = await opts.copilot.look({ scope: "display" }).catch(() => null);
          const nextLook = refreshed ?? afterLook;
          if (nextLook) {
            currentLook = nextLook;
            opts.onLookUpdated?.(nextLook);
          }
        }
      }
      errorsEncountered.push(`${stepDesc}: ${errText.slice(0, 100)}`);
      const failFast = checkFailFastAfterWeakTick(`error:${errText.slice(0, 48)}`, stepIdx);
      if (failFast) return failFast;
      if (errorRecoveries < 2 && stepIdx < maxSteps) {
        errorRecoveries += 1;
        if (clickedLabelLower) persistentlyExcluded.add(clickedLabelLower);
        const recoveryHint =
          isStaleWindowErr && stepWindowId != null
            ? `window wid=${stepWindowId} closed/replaced — use the active live window from WINDOWS, or try Escape`
            : "do NOT retry this click; try Escape or another control";
        triedNoHelp.push(`${stepDesc} FAILED (${errText.slice(0, 95)} — ${recoveryHint})`);
        emit("s1_chain_error_recovery", { step: stepIdx, failed: stepDesc, error: errText.slice(0, 120), ms: execMs });
        continue;
      }
      return handoffOut(`${execErrMsg ? "batch_error" : "step_failed"}:${errText}`, stepIdx);
    }

    // Navigation-Aware Settle (`afterToolCall` hook)
    if (!opts.isHalted()) {
      const itemCount = (afterLook.elements?.length ?? 0) + (afterLook.texts?.length ?? 0);
      const afterTabSig = activeTabSignature(afterLook);
      const needNavSettle =
        plan.stepKind === "browser" &&
        (plan.browserAction === "navigate_url" || plan.browserAction === "web_search") &&
        itemCount < 95;
      const needBrowserClickSettle =
        plan.stepKind === "interact_element" &&
        (plan.elementAction ?? "click") === "click" &&
        isBrowserNavClick &&
        (afterTabSig === beforeTabSig || itemCount < 85);

      if (needNavSettle || needBrowserClickSettle) {
        await new Promise((r) => setTimeout(r, needNavSettle ? 650 : 520));
        if (!opts.isHalted()) {
          const settledLook = await opts.copilot.look({ scope: "auto" }).catch(() => null);
          if (settledLook) {
            const settledCount = (settledLook.elements?.length ?? 0) + (settledLook.texts?.length ?? 0);
            const settledTabSig = activeTabSignature(settledLook);
            const improved = needNavSettle
              ? settledCount > itemCount
              : settledTabSig !== afterTabSig || settledCount > itemCount;
            if (improved) afterLook = settledLook;
          }
        }
      }
    }

    currentLook = afterLook;
    opts.onLookUpdated?.(afterLook);
    if (isWindowMutating) {
      confirmedFocusWid = afterLook.windowId ?? null;
    } else if (targetFocusWid != null && afterLook.windowId === targetFocusWid) {
      confirmedFocusWid = targetFocusWid;
    }

    // Structural + pixel-diff progress verification (skip only for invisible OS ops like Copy/Volume/Ring/Wait)
    const afterSig = opts.computeStateSig(afterLook);
    const structuralChanged = afterSig !== beforeSig;
    if (!skipProgressCheck && !structuralChanged) {
      let visuallyChanged = false;
      if (useVisualDiffProgress && opts.imagesDiffer && beforeScreenshotPath && afterLook.screenshotPath) {
        visuallyChanged = await opts
          .imagesDiffer(beforeScreenshotPath, afterLook.screenshotPath, beforeScreenshotBytes)
          .catch(() => false);
      }
      if (!visuallyChanged) {
        const failFast = checkFailFastAfterWeakTick(`noop:${stepDesc}`, stepIdx);
        if (failFast) return failFast;
        if (zeroProgressRetries < 1 && stepIdx < maxSteps) {
          zeroProgressRetries += 1;
          if (clickedLabelLower) persistentlyExcluded.add(clickedLabelLower);
          triedNoHelp.push(`${stepDesc} (no AX/URL change detected — check if visual state changed or try a different control)`);
          if (visionMode === "adaptive" && visionTicks < maxVisionTicks) {
            forceVisionNextTick = true;
            lastVisionShiftReason = "zero_progress_visual_check";
          }
          emit("s1_chain_retry_after_noop", { step: stepIdx, tried: stepDesc, ms: execMs });
          continue;
        }
        return handoffOut(`zero_structural_progress:${stepDesc}`, stepIdx);
      }
    }

    zeroProgressRetries = 0;
    const stayedOnSamePage = activeTabSignature(afterLook) === beforeTabSig;
    if (!stayedOnSamePage) {
      persistentlyExcluded.clear();
      clickedCounts.clear();
    } else if (clickedLabelLower) {
      clickedCounts.set(clickedLabelLower, (clickedCounts.get(clickedLabelLower) ?? 0) + 1);
    }
    previousLabels = beforeLabels;
    stepsTaken.push(`${stepIdx}. ${stepDesc} -> now on ${describeActiveScreen(afterLook)}`);

    // Track weak / non-structural ticks (e.g. continuous slider pixel twitch, wait_load, or low-confidence step)
    // and fail-fast to System 2 after 2 consecutive weak ticks once System 1 has already made progress!
    const selectedTargetConf = getSelectedTargetConf(plan);
    const isWeakTick =
      plan.stepKind === "wait_load" ||
      (!skipProgressCheck && !structuralChanged) ||
      plan.stepKindConfidence < 0.76 ||
      selectedTargetConf < 0.76;
    if (isWeakTick) {
      const failFast = checkFailFastAfterWeakTick(`weak_${plan.stepKind}:${stepDesc}`, stepIdx);
      if (failFast) return failFast;
    } else {
      consecutiveWeakTicks = 0;
    }
  }

  return handoffOut("chain_exhausted", maxSteps + 1);
}
