import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import type {
  ScreenControlBatchResult,
  ScreenControlBatchStep,
  ScreenControlDesktopWindow,
  ScreenControlLook,
  ScreenControlLookScope,
  ScreenControlWindowOp,
} from "../../../../shared/types/cuaScreenControl";
import { extractSingleClickTarget, groundVisualPointFast } from "./fastVisualGrounder";
import { resolveSemanticTarget } from "./semanticResolver";
import { extractSetOfMarks, type ImageEncodeOptions } from "./setOfMarks";
import type { CuaMotorClient } from "./cuaMotorClients";
import { searchBrowserHistory } from "./browserInspect";
import { chooseBestUiElement, verifyGoalVisualFast } from "./geminiDecisionClient";

export type FastCuaScreenControlAdapter = {
  look(input: { scope?: ScreenControlLookScope; windowId?: number }): Promise<ScreenControlLook>;
  batch(args: {
    steps: ReadonlyArray<ScreenControlBatchStep>;
    stopOnError?: boolean;
    finalLook?: boolean;
    scope?: ScreenControlLookScope;
    windowId?: number;
  }): Promise<ScreenControlBatchResult>;
};

export type FastCuaTraceEvent = {
  ts: string;
  runId: string;
  kind: "run_start" | "look" | "llm" | "batch" | "verify" | "steer" | "step" | "done" | "aborted" | "error";
  ms?: number;
  data?: Record<string, unknown>;
};

export type FastCuaTierProfile = "auto-flash" | "auto-lite" | "fixed";

export type FastCuaRunOptions = {
  goal: string;
  apiKey: string;
  model?: string;
  fastModel?: string;
  reasoningModel?: string;
  verifierModel?: string;
  tierProfile?: FastCuaTierProfile;
  complexity?: "simple" | "reasoning";
  immediateSteps?: ReadonlyArray<ScreenControlBatchStep>;
  /** Rolling memory of recent actions/working app so follow-ups stay anchored. */
  recentContext?: string;
  /** Last active working app name/owner. */
  expectedApp?: string;
  maxTurns?: number;
  drawOnly?: boolean;
  signal?: AbortSignal;
  /** Optional warm pre-captured look (reuses fresh <3s cache to skip redundant initial capture). */
  initialLook?: ScreenControlLook;
  /** Set false to disable Tier 0 semantic + Tier 0.5 fast visual click acceleration (default: true). */
  enableFastTiers?: boolean;
  /** Set false to disable independent full-desktop Goal Verifier audit on complex/multi-turn runs (default: true). */
  enableGoalVerifier?: boolean;
  /** Drains any live mid-run user steering utterances injected from Voice between turns. */
  drainSteerNotes?: () => string[];
  /** Live human-readable status updates during multi-turn runs. */
  onProgress?: (detail: string) => void;
  copilot: FastCuaScreenControlAdapter;
  encodeImage?: (filePath: string, maxWidth?: number, options?: ImageEncodeOptions) => Promise<{ mimeType: string; base64: string }>;
  /** Optional Gemini Decision 2 ("System 1") key for ~130ms AX/OCR selection & ~350ms fast visual verify. */
  decisionApiKey?: string;
  /** Optional zero-proxy warm official motor client (Claude Haiku 5.5, Codex GPT-6.1 Terra, Antigravity Hydrogen, OpenCode). When set, bypasses Gemini REST completely! */
  motorClient?: CuaMotorClient | null;
  /** Optional heavier escalation motor client used ONLY if the primary fast motor stalls (0ms overhead on normal turns). */
  fallbackMotorClient?: CuaMotorClient | null;
  /** Optional independent verifier client (defaults to motorClient when set, else Gemini REST). */
  verifierClient?: CuaMotorClient | null;
  /** Enable Set-of-Marks numbered visual badges over interactive AX controls (default true). */
  enableSetOfMarks?: boolean;
  /** Perceptual image-diff check (ignores 1px blinking cursor / clock ticks). `beforeBytes` avoids mid-batch PNG deletion races. */
  imagesDiffer?: (beforePath: string, afterPath: string, beforeBytes?: Buffer) => Promise<boolean>;
  /** When true, pause via `ask_confirm` after drafting an external message/send unless user explicitly asked to send without asking. */
  confirmExternalSends?: boolean;
  /** Optional browser history search override for deterministic testing. */
  searchHistory?: typeof searchBrowserHistory;
  /** Compact prompt-cached Scout brief appended once to the system instruction. */
  scoutBrief?: string;
  /** Optional Layer-3 bridge: query the Scout's long-term memory/archive mid-loop. */
  onAskScout?: (question: string) => Promise<string>;
  /** Optional Layer-3 bridge: hand off engineering/DAEX/MCP work to the Scout's main thread. */
  onHandoffScout?: (args: { instruction: string; screenContext: string }) => Promise<{ accepted: boolean; summary: string }>;
  onTrace?: (ev: FastCuaTraceEvent) => void;
};

export type RunFastCuaGoalOptions = FastCuaRunOptions;

export type PendingConfirmAction = {
  prompt: string;
  pendingSteps: ScreenControlBatchStep[];
  windowId?: number;
  summary: string;
};

export type FastCuaRunResult = {
  ok: boolean;
  verified: boolean;
  summary: string;
  turns: number;
  totalMs: number;
  aborted?: boolean;
  error?: string;
  postCheckFailures?: string[];
  finalLook?: ScreenControlLook | null;
  awaitingConfirm?: PendingConfirmAction;
  needsClarification?: boolean;
  handedOffToScout?: boolean;
};

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";

const INTERACTIVE_ROLE_PRIORITY =
  /^(?:AX)?(?:Link|TextField|SearchField|ComboBox|Button|Tab|MenuItem|PopUpButton|CheckBox|RadioButton|TextArea)$/i;

const WINDOW_OPS = new Set<ScreenControlWindowOp>([
  "open",
  "focus",
  "tile",
  "minimize",
  "unfullscreen",
  "new_window",
  "close",
  "quit",
]);

const VALID_PLACEMENTS = new Set([
  "left",
  "right",
  "top",
  "bottom",
  "full",
  "center",
  "top-left",
  "top-right",
  "bottom-left",
  "bottom-right",
  "left-third",
  "center-third",
  "right-third",
  "left-two-thirds",
  "right-two-thirds",
]);

function toNorm(val: number, max: number): number {
  if (!Number.isFinite(val) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.max(0, Math.min(1000, Math.round((val / max) * 1000)));
}

function normToPx(val: number, max: number): number {
  if (!Number.isFinite(val) || !Number.isFinite(max) || max <= 1) return 1;
  const clampedNorm = Math.max(0, Math.min(1000, val));
  return Math.max(1, Math.min(max - 1, Math.round((clampedNorm / 1000) * max)));
}

function normSpanToPx(span: number, max: number, minPx = 16): number {
  if (!Number.isFinite(span) || !Number.isFinite(max) || max <= 1) return minPx;
  const clamped = Math.max(1, Math.min(1000, span));
  return Math.max(minPx, Math.min(max, Math.round((clamped / 1000) * max)));
}

function normAppToken(s: string | undefined): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function windowMatchesApp(w: ScreenControlDesktopWindow, app: string): boolean {
  const want = normAppToken(app);
  if (!want) return false;
  const a = normAppToken(w.app);
  const o = normAppToken(w.owner);
  const ownerTail = normAppToken((w.owner ?? "").split(".").pop());
  if (a === want || o === want || ownerTail === want) return true;
  // Prefix/word match only for >=4-char app tokens (avoids short substrings like "app" matching "WhatsApp").
  if (want.length >= 4 && a.length >= 4 && (a.startsWith(want) || want.startsWith(a))) return true;
  if (want.length >= 4 && ownerTail.length >= 4 && (ownerTail.startsWith(want) || want.startsWith(ownerTail))) return true;
  return false;
}

function describeWindowSlot(x0: number, x1: number, y0: number, y1: number, fallback: string): string {
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  if (w >= 820 && h >= 760) return "full";
  if (w >= 780 && h <= 620) {
    if (cy <= 460) return "top";
    if (cy >= 540) return "bottom";
  }
  if (w <= 620 && h <= 620) {
    if (cx <= 460 && cy <= 460) return "top-left";
    if (cx >= 540 && cy <= 460) return "top-right";
    if (cx <= 460 && cy >= 540) return "bottom-left";
    if (cx >= 540 && cy >= 540) return "bottom-right";
  }
  if (w <= 420 && h >= 680) {
    if (cx <= 340) return "left-third";
    if (cx >= 660) return "right-third";
    return "center-third";
  }
  return fallback;
}

export function formatWindowsSummary(look: ScreenControlLook | null | undefined): string {
  const wins = look?.windows;
  if (!wins || wins.length === 0) return "(no visible non-protected windows on display)";
  const disp = look.display;
  const hasDisp = Boolean(disp && Number.isFinite(disp.width) && disp.width > 0 && Number.isFinite(disp.height) && disp.height > 0);
  const dX = hasDisp ? disp!.x : 0;
  const dY = hasDisp ? disp!.y : 0;
  const dW = hasDisp ? disp!.width : 1;
  const dH = hasDisp ? disp!.height : 1;

  // Prepend explicit per-app counts + wids so models never miscount windows (e.g. opening 5 Safari windows when asked for 4).
  const appCounts = new Map<string, number[]>();
  for (const w of wins.slice(0, 16)) {
    const list = appCounts.get(w.app) ?? [];
    list.push(w.windowId);
    appCounts.set(w.app, list);
  }
  const countsHeader =
    "APP COUNTS: " +
    [...appCounts.entries()]
      .map(([app, ids]) => `${app}=${ids.length} [${ids.join(",")}]`)
      .join(" | ");

  const rows = wins
    .slice(0, 16)
    .map((w) => {
      const x0 = hasDisp ? toNorm(w.x - dX, dW) : Math.round(w.x);
      const x1 = hasDisp ? toNorm(w.x + w.width - dX, dW) : Math.round(w.x + w.width);
      const y0 = hasDisp ? toNorm(w.y - dY, dH) : Math.round(w.y);
      const y1 = hasDisp ? toNorm(w.y + w.height - dY, dH) : Math.round(w.y + w.height);
      const slot = hasDisp ? describeWindowSlot(x0, x1, y0, y1, w.region) : w.region;
      const flags = [
        w.focused ? "FOCUSED" : "",
        w.fullScreen ? "FULLSCREEN" : "",
      ]
        .filter(Boolean)
        .join(",");
      const title = (w.title || "(untitled)").slice(0, 48);
      return `wid=${w.windowId} | app="${w.app}" | title="${title}" | x=${x0}..${x1},y=${y0}..${y1} | region=${slot}${flags ? ` | ${flags}` : ""}`;
    })
    .join("\n");
  return `${countsHeader}\n${rows}`;
}

export function formatBrowserTabsSummary(look: ScreenControlLook | null | undefined): string {
  const groups = look?.browserTabs;
  if (!groups || groups.length === 0) return "";
  return groups
    .map((g) => {
      const tabText = g.tabs
        .map((t) => `[${t.index}${t.active ? "*" : ""}] "${(t.title || "(untitled)").slice(0, 48)}" (${t.url.slice(0, 84)})`)
        .join(" | ");
      return `${g.app} wid=${g.windowId} (${g.tabs.length} tab${g.tabs.length === 1 ? "" : "s"}): ${tabText}`;
    })
    .join("\n");
}

export function summarizeBatchResults(results: ReadonlyArray<ScreenControlBatchResult["results"][number]>): string {
  const parts: string[] = [];
  let i = 0;
  while (i < results.length) {
    const r = results[i]!;
    if (r.ok && (r.op === "drag" || r.op === "wait" || r.op === "scroll")) {
      let j = i + 1;
      while (j < results.length && results[j]!.ok && results[j]!.op === r.op) j++;
      const count = j - i;
      if (count > 1) {
        const totalMs = results.slice(i, j).reduce((acc, item) => acc + (item.ms || 0), 0);
        parts.push(`${r.op}x${count}(ok,${totalMs}ms)`);
        i = j;
        continue;
      }
    }
    const detail = r.ok ? (r.detail ?? "ok").slice(0, 42) : `ERR:${(r.error ?? "failed").slice(0, 48)}`;
    parts.push(`${r.op}(${detail}${r.windowId != null ? `,wid=${r.windowId}` : ""},${r.ms}ms)`);
    i += 1;
  }
  const joined = parts.join(" -> ");
  if (joined.length <= 640) return joined;
  // Preserve both the start AND final steps (Save/Return/copy_screenshot live at the tail!)
  return `${joined.slice(0, 320)} …(+${results.length} steps)… ${joined.slice(-280)}`;
}

export function formatLookContext(look: ScreenControlLook, compact = false): string {
  const disp = look.display;
  const dispHeader = disp
    ? `DISPLAY: ${Math.round(disp.width)}x${Math.round(disp.height)} (x: 0..500=left, 500..1000=right).`
    : `DISPLAY: unknown.`;

  const windowsBlock = `DESKTOP WINDOWS (front-to-back, use exact windowId):\n${formatWindowsSummary(look)}`;

  let captureRegionNote = "";
  if (look.frameRect && disp && disp.width > 0 && disp.height > 0) {
    const cx0 = toNorm(look.frameRect.x - disp.x, disp.width);
    const cx1 = toNorm(look.frameRect.x + look.frameRect.width - disp.x, disp.width);
    const cy0 = toNorm(look.frameRect.y - disp.y, disp.height);
    const cy1 = toNorm(look.frameRect.y + look.frameRect.height - disp.y, disp.height);
    const matched = look.windowId != null ? look.windows?.find((w) => w.windowId === look.windowId) : undefined;
    captureRegionNote = ` [x=${cx0}..${cx1},y=${cy0}..${cy1}${matched ? ` ${matched.region}` : ""}]`;
  }

  const captureHeader = [
    `IMAGE: scope=${look.scope ?? "display"}`,
    look.windowId != null ? `wid=${look.windowId}` : "",
    look.owner ? `owner=${look.owner}` : "",
    look.windowTitle ? `title="${look.windowTitle.slice(0, 64)}"` : "",
  ]
    .filter(Boolean)
    .join(" ") + `${captureRegionNote}. All coords are NORMALIZED 0..1000 in IMAGE; @(cx,cy) = center.`;

  const indexed = look.elements
    .map((e, i) => ({ e, i, prio: INTERACTIVE_ROLE_PRIORITY.test(e.role) ? 0 : 1 }))
    .filter(({ e }) => e.enabled !== false);
  indexed.sort((a, b) => a.prio - b.prio || a.i - b.i);
  const isDisplay = look.scope === "display";
  const axLimit = isDisplay ? 24 : compact ? 36 : 52;
  const textLimit = isDisplay ? 18 : compact ? 20 : 30;
  const picked = indexed.slice(0, axLimit);
  const axLabels = new Set(picked.map(({ e }) => e.label.toLowerCase()));
  const els = picked
    .map(({ e, i }) => {
      const roleShort = e.role.replace(/^AX/, "");
      const cx = toNorm(e.x, look.width);
      const cy = toNorm(e.y, look.height);
      // Include explicit edge box [x0..x1,y0..y1] for sliders/tracks so target percentages never confuse center with left edge!
      if (/slider|valueindicator|scrollbar/i.test(roleShort)) {
        const x0 = toNorm(e.x - e.width / 2, look.width);
        const x1 = toNorm(e.x + e.width / 2, look.width);
        const y0 = toNorm(e.y - e.height / 2, look.height);
        const y1 = toNorm(e.y + e.height / 2, look.height);
        return `#${i} ${roleShort} "${e.label.slice(0, 48)}" x=${x0}..${x1},y=${y0}..${y1} @(${cx},${cy})`;
      }
      return `#${i} ${roleShort} "${e.label.slice(0, 48)}" @(${cx},${cy})`;
    })
    .join("\n");
  const texts = look.texts
    .filter((t) => !axLabels.has(t.text.toLowerCase()))
    .slice(0, textLimit)
    .map((t) => `"${t.text.slice(0, 48)}" @(${toNorm(t.x, look.width)},${toNorm(t.y, look.height)})`)
    .join("\n");

  const tabsSummary = formatBrowserTabsSummary(look);
  return [
    dispHeader,
    windowsBlock,
    tabsSummary ? `BROWSER TABS (* = active tab in that window):\n${tabsSummary}` : "",
    captureHeader,
    els ? `AX controls (prefer target:{ref:N}):\n${els}` : "AX controls: none",
    texts ? `OCR text:\n${texts}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export const SYSTEM_INSTRUCTION = [
  "You are DAEX Live Screen Control — an autonomous, desktop-aware macOS executor.",
  "Always inspect DESKTOP WINDOWS (`APP COUNTS`, `wid`, `app`, `title`, `region`), BROWSER TABS, and RECENT SESSION CONTEXT first. Goals come from live speech-to-text, so infer obvious phonetic typos ('UTub'->YouTube, 'Savari'->Safari, 'Cybercap'->Cybercab, 'Amecs'->Amex) on Turn 1. Own the entire multi-app goal end-to-end without stopping halfway.",
  "",
  "INVESTIGATION & OPEN-WORLD LOOKUP:",
  "- If a site is logged out and account info is needed, sign in automatically. Use `inspect_history` (~20ms read-only Safari/Chrome history) and/or Account/Profile settings to verify auth methods or past URLs.",
  "- SHOW & ANSWER ON SCREEN: Whenever answering a question, lookup, or 'where is / show me / find / pull up' request whose answer is visible on screen (a chart, card, row, link, number, email, or code), spotlight that exact visual target with `run_batch([{op:'ring', box_2d:[ymin,xmin,ymax,xmax], label:'<short answer ≤75 chars>'}], done:true, summary:'<concise answer>')` in the SAME final turn so the user immediately sees both the highlight and floating answer caption on screen! Only use plain `finish(ok:true)` when there is no visual target on screen to spotlight. For factual/open-world questions not answered on screen, open a new tab to `https://www.google.com/search?q=<corrected query>` (or the live site), read results, spotlight & answer — NEVER give up early with `finish(ok:false)`.",
  "- App loyalty on ambiguous requests (e.g. 'find <name>' while Messages is focused): search the currently focused app first; do not jump to another app unless named.",
  "",
  "WINDOWS, TABS, NAV & SPEED:",
  "- Pass exact `windowId` (`wid`) for focus/tile/minimize/unfullscreen/close/navigate/switch_tab/look; check `APP COUNTS` so you never open extra windows.",
  "- Closed/0-window app: `{op:'open', app, placement?}`. Existing: `focus`/`tile`. Extra: `{op:'new_window', app, placement?}` (creates+tiles atomically, e.g. 2x2 grid in 1 batch). Use `minimize`/`unfullscreen`/`tile`/`close`/`quit` directly (never click traffic lights).",
  "- Pipeline 2–4 `navigate` steps across distinct `windowId`s in ONE batch; pass `newTab:true` to keep the active tab; use `{op:'switch_tab', windowId, index}` (1-based) instead of clicking tiny tab bars.",
  "- Multi-window `scope=display`: act across ALL tiled windows in ONE batch (up to 48 steps) by pairing `{op:'focus', windowId}` before clicks/drags in each window's rect; only use `scope:'window', look_window_id:<wid>` when text is too small.",
  "- Never guess deep article URLs (404). Open real homepages (`npr.org`, `apnews.com`, `bbc.com/news`, `news.ycombinator.com`) and click visible headlines (dismiss cookie banners). Use live URLs (`jspaint.app` vs dead `paintjs.com`) — never leave `Failed to open page`.",
  "- ZERO WASTE: Single-step actions set `done:true` on Turn 1. Keep `wait` tight (`250-600ms`, never `2000ms+` padding; standalone `wait` only on a visible spinner). NEVER append trailing `{op:'look'}` (`run_batch` returns a fresh screenshot), NEVER emit leading `focus(wid)` when `wid` is ALREADY `FOCUSED`, and NEVER duplicate `navigate(newTab:true)` for a site already open.",
  "",
  "INPUTS, SET-OF-MARKS, 2x ZOOM, CONTROLS & MACOS PATTERNS:",
  "- Coords are normalized 0..1000 in IMAGE. Cyan badges `[N]` = AX `#N` — ALWAYS prefer `target:{ref:N}` for badged controls, unlabeled icons, tiny links, and swatches; else `box_2d:[ymin,xmin,ymax,xmax]` or `target:{x,y}`. Use `double_click`/`right_click` directly. Modifiers: ONLY `cmd`, `shift`, `option`, `control`.",
  "- 2x RETINA ZOOM (Ableton, Figma, dense toolbars): NEVER guess or say text is too small — call `zoom({box_2d:[ymin,xmin,ymax,xmax], reason:'...'})` (~20ms) and act inside the zoomed frame.",
  "- SCREENSHOTS TO CLIPBOARD/DESKTOP: When the user asks to take/grab/copy a screenshot of a card, region, or window (or screenshot + paste into another app), ALWAYS use `{op:'copy_screenshot', box_2d:[ymin,xmin,ymax,xmax], saveToDesktop?:bool}` (instant lossless Retina PNG straight onto the clipboard with generous card margins, then `Cmd+V` to paste) — NEVER press `Cmd+Shift+4` or `Cmd+Ctrl+Shift+4` and NEVER call `zoom` as a substitute for taking a screenshot!",
  "- MULTI-PANE SCROLL (Slack/Mail/Notes/Finder/DAEX): ALWAYS pass explicit `target:{x,y}` (or `{ref:N}`) inside the target pane (`x:120, y:500` for left sidebar; `x:580, y:450` for main chat/content). Calibrate `dy` to user intent: `3..4` for 'a little/slightly', `8` normal, `16` for 'a lot'. Always `focus(wid)` BEFORE `scroll`/`click`/`type`.",
  "- HOVER: For hover-only menus/reactions/scrubbers/tooltips, call `{op:'hover', target, done:false}` to reveal them, then click/drag next turn.",
  "- MENUS / `<select>` / AUTOFILL: Clicking a menu bar, `<select>`, or `Cmd+Shift+P` opens a popup — set `done:false` then pick the option next frame (Safari `<select>`: click once `done:false`, or focus -> `space` -> type option -> `return`). If Safari AutoFill click fails, focus field -> `down` -> `return`.",
  "- SLIDERS: `x=x0..x1` are track edges and `y=(y0+y1)/2` is center; compute `x = x0 + frac*(x1-x0)` and drag horizontally along exact track `y`.",
  "- CANVAS DRAG: Each `drag` takes polyline `points:[{x,y},...]`; chain 3–6 strokes per window (with `focus(wid)` between windows in `scope=display`) in ONE batch.",
  "- CALCULATOR / TABLES / SAVE SHEETS / FINDER: Calculator: focus -> `escape` -> `{op:'type', text:'47+35='}`. Virtualized tables: use in-app search/filter or scroll instead of `Cmd+F`; press `escape` after `Cmd+F`+`Return`; scroll if sticky headers obscure results. Save/Open sheets (`NSSavePanel`/`NSOpenPanel`): open (`done:false`) -> `Cmd+Shift+G` -> wait 300ms -> type folder -> `Return` -> wait 300ms -> verify folder -> click Save As -> `Cmd+A` -> type filename -> click Save (`done:false` until closed). Finder rename: click row -> `Return` -> wait 250ms -> `Cmd+A` -> type -> `Return` (confirm extension dialog if shown). Never repeat `Cmd+Backspace`/`Cmd+R` once done; click SPA folders once and wait.",
  "",
  "SAFETY, CONFIRMATION & HONESTY:",
  "- DRAFT PRESERVATION: `clear` clears VISUAL OVERLAYS ONLY. NEVER run `Cmd+A`+`Backspace` to wipe a composer/note/email unless user explicitly asked to clear/replace/rename or set a single-value field (hex, formula, filename, search). If user asked to type without saying WHAT, call `finish(ok:false, summary:'What would you like me to type?')`.",
  "- CONFIRM-BEFORE-SEND: If `CONFIRM_BEFORE_SEND=true` and goal sends an external message/email/post (and user didn't say 'without asking'/'send right away'), draft visibly WITHOUT pressing Return/Send, then call `ask_confirm({prompt:'Send this message to <recipient>?', pendingSteps:[{op:'focus', windowId:<wid>}, {op:'press', key:'return'}], summary:'Drafted message in <app> — confirm send?'})`. Otherwise submit with `done:false` to verify sent; once visibly in thread, call `finish(ok:true)` immediately without waiting for async replies unless asked.",
  "- AMBIGUOUS DESTRUCTIVE GUARD & REFUSALS: Before clicking Delete/Remove/Erase/Wipe/Reset/Deactivate, if 2+ distinct matching targets exist without user specifying which, DO NOT click — call `finish(ok:false, summary:'Ambiguous destructive request: multiple matching targets exist — please clarify which one.')`. Never shut down/restart/log out the Mac, quit DAEX, or run destructive rm -rf/shutdown shell commands. Never retry `screen_control_target_refused` or missing apps.",
  "- COMPLETION: Multi-item goals stay `done:false` + `remaining_subgoals` until EVERY item is visibly proven in DESKTOP WINDOWS, BROWSER TABS, and IMAGE. Never `done:true` on `wait`/`settle`/`focus`/`hover`-only batches.",
].join("\n");

export const TOOLS = [
  {
    functionDeclarations: [
      {
        name: "run_batch",
        description: "Run 1..48 native macOS steps; returns per-step results, DESKTOP WINDOWS, BROWSER TABS, and fresh screenshot.",
        parameters: {
          type: "OBJECT",
          properties: {
            steps: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  op: {
                    type: "STRING",
                    enum: [
                      "open",
                      "new_window",
                      "focus",
                      "tile",
                      "minimize",
                      "unfullscreen",
                      "close",
                      "quit",
                      "navigate",
                      "switch_tab",
                      "click",
                      "double_click",
                      "right_click",
                      "hover",
                      "type",
                      "press",
                      "scroll",
                      "drag",
                      "ring",
                      "arrow",
                      "ripple",
                      "say",
                      "clear",
                      "wait",
                      "settle",
                      "look",
                      "copy_screenshot",
                    ],
                  },
                  windowId: { type: "INTEGER", description: "Exact wid from DESKTOP WINDOWS." },
                  app: { type: "STRING", description: "App name for open/new_window/quit/switch_tab." },
                  placement: {
                    type: "STRING",
                    enum: [
                      "left", "right", "top", "bottom", "full", "center",
                      "top-left", "top-right", "bottom-left", "bottom-right",
                      "left-third", "center-third", "right-third", "left-two-thirds", "right-two-thirds",
                    ],
                  },
                  url: { type: "STRING" },
                  newTab: { type: "BOOLEAN", description: "Open URL in new tab without overwriting current tab." },
                  index: { type: "INTEGER", description: "1-based tab index from BROWSER TABS for switch_tab." },
                  target: {
                    type: "OBJECT",
                    description: "{ref:N} | {text:'...'} | {x,y} in 0..1000 IMAGE coords.",
                    properties: {
                      ref: { type: "INTEGER" },
                      text: { type: "STRING" },
                      x: { type: "NUMBER" },
                      y: { type: "NUMBER" },
                    },
                  },
                  box_2d: { type: "ARRAY", description: "[ymin,xmin,ymax,xmax] 0..1000.", items: { type: "NUMBER" } },
                  points: {
                    type: "ARRAY",
                    description: "Polyline [{x,y},...] 0..1000 for drag.",
                    items: {
                      type: "OBJECT",
                      properties: { x: { type: "NUMBER" }, y: { type: "NUMBER" } },
                      required: ["x", "y"],
                    },
                  },
                  button: { type: "STRING", enum: ["left", "right"] },
                  count: { type: "INTEGER" },
                  text: { type: "STRING" },
                  key: { type: "STRING" },
                  modifiers: { type: "ARRAY", items: { type: "STRING" } },
                  dx: { type: "NUMBER" },
                  dy: { type: "NUMBER", description: "+down, -up." },
                  label: { type: "STRING" },
                  tone: { type: "STRING", enum: ["cyan", "emerald", "amber", "crimson"] },
                  width: { type: "NUMBER" },
                  height: { type: "NUMBER" },
                  ms: { type: "NUMBER" },
                  timeoutMs: { type: "NUMBER" },
                  scope: { type: "STRING", enum: ["auto", "window", "display"] },
                  saveToDesktop: { type: "BOOLEAN", description: "For copy_screenshot: also save PNG to ~/Desktop." },
                  filename: { type: "STRING", description: "Optional filename for copy_screenshot when saveToDesktop=true." },
                  intent: { type: "STRING" },
                },
                required: ["op"],
              },
            },
            scope: { type: "STRING", enum: ["auto", "window", "display"] },
            look_window_id: { type: "INTEGER" },
            remaining_subgoals: { type: "ARRAY", items: { type: "STRING" } },
            done: { type: "BOOLEAN" },
            summary: { type: "STRING" },
          },
          required: ["steps"],
        },
      },
      {
        name: "finish",
        description: "Complete (ok:true) ONLY when verified in DESKTOP WINDOWS / BROWSER TABS / IMAGE, else ok:false.",
        parameters: {
          type: "OBJECT",
          properties: {
            summary: { type: "STRING" },
            ok: { type: "BOOLEAN" },
            evidence_window_ids: { type: "ARRAY", items: { type: "INTEGER" } },
          },
          required: ["summary", "ok"],
        },
      },
    ],
  },
];

const VALID_KEYS = new Set([
  "return", "enter", "tab", "space", "backspace", "delete", "escape", "esc",
  "forwarddelete", "home", "end", "pageup", "pagedown",
  "left", "right", "down", "up",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "volume_up", "volume_down", "mute", "brightness_up", "brightness_down", "media_play", "media_next", "media_prev",
  "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`",
  ..."abcdefghijklmnopqrstuvwxyz0123456789".split(""),
]);

export function normalizeKeyName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  if (raw === "\n" || raw === "\r" || raw === "\r\n") return "return";
  if (raw === "\t") return "tab";
  if (raw === " ") return "space";
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return "";
  const aliases: Record<string, string> = {
    "\\n": "return",
    "\\r": "return",
    newline: "return",
    cr: "return",
    enter: "return",
    ret: "return",
    spacebar: "space",
    arrowup: "up",
    arrow_up: "up",
    "arrow-up": "up",
    arrowdown: "down",
    arrow_down: "down",
    "arrow-down": "down",
    arrowleft: "left",
    arrow_left: "left",
    "arrow-left": "left",
    arrowright: "right",
    arrow_right: "right",
    "arrow-right": "right",
    del: "delete",
    bs: "backspace",
    esc: "escape",
    page_up: "pageup",
    page_down: "pagedown",
  };
  const mapped = aliases[cleaned] ?? cleaned;
  return VALID_KEYS.has(mapped) ? mapped : "";
}

export function normalizeModifiers(raw: unknown): Array<"cmd" | "shift" | "option" | "control"> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Array<"cmd" | "shift" | "option" | "control"> = [];
  for (const item of raw) {
    const s = String(item).trim().toLowerCase();
    if (s === "cmd" || s === "command" || s === "meta" || s === "super") out.push("cmd");
    else if (s === "shift") out.push("shift");
    else if (s === "option" || s === "opt" || s === "alt") out.push("option");
    else if (s === "control" || s === "ctrl") out.push("control");
  }
  return out.length ? [...new Set(out)] : undefined;
}

export function parseWindowId(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

export type ZoomCropRegion = {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
};

function mapNormFromZoom(normVal: number, start: number, end: number): number {
  const clamped = Math.max(0, Math.min(1000, normVal));
  return start + (clamped / 1000) * (end - start);
}

/**
 * Tightens oversized `ring` highlight boxes (e.g. full-row Electron/web AX wrappers)
 * down to the tightest matching inner OCR/leaf box when one clearly sits inside it.
 */
function snapRingBoundsToOcr(
  look: {
    width: number;
    height: number;
    elements?: ScreenControlLook["elements"];
    texts?: ScreenControlLook["texts"];
  },
  rawTarget: Record<string, unknown> | null,
  target: unknown,
  boxWidthPx: number | undefined,
  boxHeightPx: number | undefined,
  labelHint?: string,
): { target: unknown; widthPx?: number; heightPx?: number } {
  const texts = look.texts ?? [];
  const elements = look.elements ?? [];
  let cx: number | undefined;
  let cy: number | undefined;
  let bw = boxWidthPx;
  let bh = boxHeightPx;

  if (target && typeof target === "object" && "ref" in target && typeof (target as { ref?: unknown }).ref === "number") {
    const el = elements[(target as { ref: number }).ref];
    if (el && el.width > 0 && el.height > 0) {
      // ScreenControlElement.x / .y are ALREADY centers in screenshot pixels!
      cx = el.x;
      cy = el.y;
      bw = el.width;
      bh = el.height;
    }
  } else if (
    target &&
    typeof target === "object" &&
    "x" in target &&
    "y" in target &&
    typeof (target as { x?: unknown }).x === "number" &&
    typeof (target as { y?: unknown }).y === "number"
  ) {
    cx = (target as { x: number }).x;
    cy = (target as { y: number }).y;
  }

  if (cx == null || cy == null || bw == null || bh == null || texts.length === 0) {
    return { target, widthPx: boxWidthPx, heightPx: boxHeightPx };
  }

  // Only tighten when the candidate box is a shallow oversized row/wrapper (`bh < 20%` of screen height).
  // Never collapse a tall card/chart `box_2d` onto a tiny inner title line just because `label` carries a floating answer caption!
  const isTallRegion = bh >= look.height * 0.20;
  if (isTallRegion) {
    return { target, widthPx: boxWidthPx, heightPx: boxHeightPx };
  }
  const looksOversized = bw > look.width * 0.36;
  const rawHint = (labelHint || (typeof rawTarget?.text === "string" ? rawTarget.text : "") || "").trim();
  const isShortTargetHint = rawHint.length >= 2 && rawHint.length <= 36 && !/[:—–|•]/.test(rawHint);
  const normHint = isShortTargetHint ? rawHint.toLowerCase() : "";
  if (!looksOversized && !normHint) {
    return { target, widthPx: boxWidthPx, heightPx: boxHeightPx };
  }

  const rx0 = cx - bw / 2;
  const ry0 = cy - bh / 2;
  const rx1 = cx + bw / 2;
  const ry1 = cy + bh / 2;

  const inside = texts.filter((t) => {
    if (!t.text?.trim() || t.width <= 4 || t.height <= 4) return false;
    // ScreenControlScreenText.x / .y are ALREADY centers in screenshot pixels!
    const tx = t.x;
    const ty = t.y;
    return tx >= rx0 - 6 && tx <= rx1 + 6 && ty >= ry0 - 6 && ty <= ry1 + 6 && t.width < bw * 0.88;
  });
  if (inside.length === 0) {
    return { target, widthPx: boxWidthPx, heightPx: boxHeightPx };
  }

  let matched = inside;
  if (normHint && normHint.length >= 2) {
    const exact = inside.filter((t) => t.text.toLowerCase().includes(normHint) || normHint.includes(t.text.toLowerCase()));
    if (exact.length > 0) matched = exact;
  }

  if (matched.length > 4 && !normHint) {
    // Container holds a whole paragraph/form (e.g. a real text composer box) — preserve the box itself!
    return { target, widthPx: boxWidthPx, heightPx: boxHeightPx };
  }

  const minX = Math.min(...matched.map((t) => t.x - t.width / 2));
  const minY = Math.min(...matched.map((t) => t.y - t.height / 2));
  const maxX = Math.max(...matched.map((t) => t.x + t.width / 2));
  const maxY = Math.max(...matched.map((t) => t.y + t.height / 2));
  const snappedW = Math.round(maxX - minX + 12);
  const snappedH = Math.round(maxY - minY + 10);
  // Only replace if noticeably tighter than the wrapper
  if (snappedW >= 20 && snappedH >= 16 && snappedW < bw * 0.85) {
    return {
      target: { x: Math.round((minX + maxX) / 2), y: Math.round((minY + maxY) / 2) },
      widthPx: snappedW,
      heightPx: snappedH,
    };
  }
  return { target, widthPx: boxWidthPx, heightPx: boxHeightPx };
}

export function normalizeBatchStep(
  raw: Record<string, unknown>,
  look: {
    width: number;
    height: number;
    elements?: ScreenControlLook["elements"];
    texts?: ScreenControlLook["texts"];
  },
  zoomCrop?: ZoomCropRegion | null,
): ScreenControlBatchStep | null {
  const op = typeof raw.op === "string" ? raw.op.trim() : "";
  const rawTarget = raw.target && typeof raw.target === "object" ? (raw.target as Record<string, unknown>) : null;
  const windowId = parseWindowId(raw.windowId);
  const app = typeof raw.app === "string" && raw.app.trim() ? raw.app.trim() : undefined;
  let target: ScreenControlBatchStep extends { target?: infer T } ? T : unknown;
  let boxWidthPx: number | undefined;
  let boxHeightPx: number | undefined;
  let boxRegionPx: { x: number; y: number; width: number; height: number } | undefined;

  const toFullNormX = (nx: number) => (zoomCrop ? mapNormFromZoom(nx, zoomCrop.x0, zoomCrop.x1) : nx);
  const toFullNormY = (ny: number) => (zoomCrop ? mapNormFromZoom(ny, zoomCrop.y0, zoomCrop.y1) : ny);

  if (
    Array.isArray(raw.box_2d) &&
    raw.box_2d.length === 4 &&
    raw.box_2d.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    const [rawY1, rawX1, rawY2, rawX2] = raw.box_2d as [number, number, number, number];
    const yMin = toFullNormY(Math.max(0, Math.min(1000, Math.min(rawY1, rawY2))));
    const yMax = toFullNormY(Math.max(0, Math.min(1000, Math.max(rawY1, rawY2))));
    const xMin = toFullNormX(Math.max(0, Math.min(1000, Math.min(rawX1, rawX2))));
    const xMax = toFullNormX(Math.max(0, Math.min(1000, Math.max(rawX1, rawX2))));
    target = {
      x: normToPx((xMin + xMax) / 2, look.width),
      y: normToPx((yMin + yMax) / 2, look.height),
    };
    boxWidthPx = normSpanToPx(xMax - xMin, look.width, 20);
    boxHeightPx = normSpanToPx(yMax - yMin, look.height, 20);
    const rx = normToPx(xMin, look.width);
    const ry = normToPx(yMin, look.height);
    const rx2 = normToPx(xMax, look.width);
    const ry2 = normToPx(yMax, look.height);
    boxRegionPx = {
      x: rx,
      y: ry,
      width: Math.max(16, rx2 - rx),
      height: Math.max(16, ry2 - ry),
    };
  }

  if (!target && rawTarget) {
    if (typeof rawTarget.ref === "number" && Number.isFinite(rawTarget.ref) && rawTarget.ref >= 0) {
      target = { ref: Math.floor(rawTarget.ref) };
    } else if (typeof rawTarget.text === "string" && rawTarget.text.trim()) {
      target = { text: rawTarget.text.trim() };
    } else if (
      typeof rawTarget.x === "number" &&
      Number.isFinite(rawTarget.x) &&
      typeof rawTarget.y === "number" &&
      Number.isFinite(rawTarget.y)
    ) {
      target = {
        x: normToPx(toFullNormX(rawTarget.x), look.width),
        y: normToPx(toFullNormY(rawTarget.y), look.height),
      };
    }
  }

  if (WINDOW_OPS.has(op as ScreenControlWindowOp)) {
    const winOp = op as ScreenControlWindowOp;
    const rawPlace =
      typeof raw.placement === "string"
        ? raw.placement.trim().toLowerCase().replace(/_/g, "-").replace(/-(?:half)$/, "")
        : "";
    const placement =
      rawPlace && VALID_PLACEMENTS.has(rawPlace)
        ? (rawPlace as ScreenControlBatchStep extends { placement?: infer P } ? P : never)
        : undefined;
    if ((winOp === "tile" && !placement) || (!app && windowId == null)) return null;
    return {
      op: winOp,
      ...(app ? { app } : {}),
      ...(placement ? { placement } : {}),
      ...(windowId != null ? { windowId } : {}),
    };
  }

  switch (op) {
    case "navigate":
      return typeof raw.url === "string" && raw.url.trim()
        ? {
          op,
          url: raw.url.trim(),
          ...(app ? { app } : {}),
          ...(windowId != null ? { windowId } : {}),
          ...(raw.newTab === true ? { newTab: true } : {}),
          ...(typeof raw.waitMs === "number" && Number.isFinite(raw.waitMs) && raw.waitMs >= 0
            ? { waitMs: Math.min(raw.waitMs, 15_000) }
            : {}),
        }
        : null;
    case "switch_tab": {
      const rawIdx = typeof raw.index === "number" ? raw.index : Number(raw.index);
      const index = Number.isInteger(rawIdx) && rawIdx >= 1 ? rawIdx : 0;
      return index >= 1
        ? {
          op,
          index,
          ...(app ? { app } : {}),
          ...(windowId != null ? { windowId } : {}),
        }
        : null;
    }
    case "click":
    case "double_click":
    case "doubleclick":
    case "right_click":
    case "rightclick": {
      const mods = normalizeModifiers(raw.modifiers);
      const isDouble = op === "double_click" || op === "doubleclick";
      const isRight = op === "right_click" || op === "rightclick" || raw.button === "right";
      const count = isDouble
        ? 2
        : typeof raw.count === "number" && Number.isFinite(raw.count) && raw.count >= 1
          ? Math.min(3, Math.round(raw.count))
          : undefined;
      return target
        ? {
          op: "click",
          target: target as never,
          ...(isRight ? { button: "right" as const } : {}),
          ...(count != null ? { count } : {}),
          ...(mods ? { modifiers: mods } : {}),
          ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}),
        }
        : null;
    }
    case "hover":
      return target
        ? {
          op,
          target: target as never,
          ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}),
        }
        : null;
    case "type":
      return typeof raw.text === "string" && raw.text.length > 0
        ? { op, text: raw.text, ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}) }
        : null;
    case "press": {
      let keyName = normalizeKeyName(raw.key);
      let mods = normalizeModifiers(raw.modifiers);
      // Support chord strings like "Cmd+T", "Command+Shift+A", or "Cmd++" cleanly instead of dropping the step!
      if (!keyName && typeof raw.key === "string" && raw.key.includes("+")) {
        const trimmedKey = raw.key.trim();
        const endsWithPlusKey = /\+\s*\+$/.test(trimmedKey);
        const parts = (endsWithPlusKey ? trimmedKey.slice(0, -1) : trimmedKey)
          .split("+")
          .map((p) => p.trim())
          .filter(Boolean);
        if (endsWithPlusKey) parts.push("=");
        if (parts.length >= 2) {
          const lastRaw = parts[parts.length - 1]!;
          const parsedKey = lastRaw.toLowerCase() === "plus" ? "=" : normalizeKeyName(lastRaw);
          const parsedMods = normalizeModifiers(parts.slice(0, -1));
          if (parsedKey && parsedMods && parsedMods.length === parts.length - 1) {
            keyName = parsedKey;
            mods = mods ? [...new Set([...mods, ...parsedMods])] : parsedMods;
          }
        }
      }
      if (!keyName) keyName = normalizeKeyName(raw.text);
      return keyName
        ? {
          op,
          key: keyName,
          ...(mods ? { modifiers: mods } : {}),
          ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}),
        }
        : null;
    }
    case "scroll":
      return {
        op,
        ...(target ? { target: target as never } : {}),
        dx: typeof raw.dx === "number" && Number.isFinite(raw.dx) ? raw.dx : 0,
        dy: typeof raw.dy === "number" && Number.isFinite(raw.dy) ? raw.dy : 10,
        autoFocus: true,
        ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}),
      };
    case "drag": {
      const pts = Array.isArray(raw.points)
        ? raw.points
          .filter(
            (p): p is { x: number; y: number } =>
              Boolean(
                p &&
                  typeof (p as { x?: unknown }).x === "number" &&
                  Number.isFinite((p as { x: number }).x) &&
                  typeof (p as { y?: unknown }).y === "number" &&
                  Number.isFinite((p as { y: number }).y),
              ),
          )
          .map((p) => ({
            x: normToPx(toFullNormX(p.x), look.width),
            y: normToPx(toFullNormY(p.y), look.height),
          }))
        : [];
      const mods = normalizeModifiers(raw.modifiers);
      return pts.length >= 2
        ? {
          op,
          points: pts,
          ...(mods ? { modifiers: mods } : {}),
          ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}),
        }
        : null;
    }
    case "ring":
    case "arrow":
    case "ripple": {
      let widthPx =
        boxWidthPx ??
        (typeof raw.width === "number" && Number.isFinite(raw.width)
          ? normSpanToPx(zoomCrop ? (raw.width / 1000) * (zoomCrop.x1 - zoomCrop.x0) : raw.width, look.width, 20)
          : undefined);
      let heightPx =
        boxHeightPx ??
        (typeof raw.height === "number" && Number.isFinite(raw.height)
          ? normSpanToPx(zoomCrop ? (raw.height / 1000) * (zoomCrop.y1 - zoomCrop.y0) : raw.height, look.height, 20)
          : undefined);
      let resolvedTarget = target;
      if (op === "ring" && resolvedTarget) {
        const snapped = snapRingBoundsToOcr(
          look,
          rawTarget,
          resolvedTarget,
          widthPx,
          heightPx,
          typeof raw.label === "string" ? raw.label : undefined,
        );
        resolvedTarget = snapped.target as typeof target;
        if (snapped.widthPx != null) widthPx = snapped.widthPx;
        if (snapped.heightPx != null) heightPx = snapped.heightPx;
      }
      return resolvedTarget
        ? {
          op,
          target: resolvedTarget as never,
          ...(widthPx != null ? { width: widthPx } : {}),
          ...(heightPx != null ? { height: heightPx } : {}),
          ...(typeof raw.label === "string" ? { label: raw.label } : {}),
          ...(typeof raw.tone === "string" ? { tone: raw.tone as never } : {}),
        }
        : null;
    }
    case "say":
      return typeof raw.label === "string" && raw.label.trim() ? { op, label: raw.label.trim() } : null;
    case "clear":
      return { op };
    case "wait":
      return { op, ms: typeof raw.ms === "number" && Number.isFinite(raw.ms) && raw.ms >= 0 ? Math.min(raw.ms, 1_500) : 250 };
    case "settle":
      return {
        op,
        timeoutMs: typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 0 ? Math.min(raw.timeoutMs, 10_000) : 1500,
      };
    case "look":
      return {
        op,
        ...(typeof raw.scope === "string" ? { scope: raw.scope as ScreenControlLookScope } : {}),
        ...(windowId != null ? { windowId } : {}),
      };
    case "copy_screenshot":
      return {
        op,
        ...(boxRegionPx ? { region: boxRegionPx } : {}),
        ...(raw.saveToDesktop === true ? { saveToDesktop: true } : {}),
        ...(typeof raw.filename === "string" && raw.filename.trim() ? { filename: raw.filename.trim() } : {}),
        ...(typeof raw.intent === "string" ? { intent: raw.intent } : {}),
      };
    default:
      return null;
  }
}

/**
 * Only zero-entity, zero-ambiguity instant reflexes live here (no English app/window regex parsing!).
 */
export function matchInstantFastPath(goal: string): { steps: ScreenControlBatchStep[]; summary: string } | null {
  const g = goal.trim().replace(/[.!?]+$/, "");
  if (
    /^(?:please\s+)?(?:clear|remove|hide|erase|dismiss)\s+(?:all\s+)?(?:the\s+)?(?:screen\s+)?(?:overlays?|drawings?|rings?|highlights?|marks?|annotations?|boxes?)$/i.test(
      g,
    )
  ) {
    return {
      steps: [{ op: "clear" }],
      summary: "Cleared screen overlays.",
    };
  }
  return null;
}

async function callGeminiOnce(
  url: string,
  bodyJson: string,
  signal: AbortSignal,
): Promise<{
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  text: string;
  usage?: Record<string, unknown>;
}> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyJson,
    signal,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 260)}`);
  }
  const json = (await res.json()) as Record<string, unknown>;
  const cand = Array.isArray(json.candidates) ? (json.candidates[0] as Record<string, unknown>) : null;
  const content = cand?.content as { parts?: Array<Record<string, unknown>> } | undefined;
  const parts = Array.isArray(content?.parts) ? content.parts : [];
  const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const texts: string[] = [];
  for (const p of parts) {
    if (p.functionCall && typeof p.functionCall === "object") {
      const fc = p.functionCall as { name?: string; args?: Record<string, unknown> };
      if (fc.name) functionCalls.push({ name: fc.name, args: fc.args ?? {} });
    }
    if (typeof p.text === "string" && p.text.trim()) texts.push(p.text.trim());
  }
  return {
    functionCalls,
    text: texts.join(" "),
    usage: json.usageMetadata as Record<string, unknown> | undefined,
  };
}

type ThinkingConfigOption = number | "LOW" | "MEDIUM" | "HIGH" | null;

async function callGemini(
  apiKey: string,
  model: string,
  contents: unknown[],
  thinking: ThinkingConfigOption,
  signal?: AbortSignal,
  overrides?: {
    systemInstruction?: string;
    tools?: unknown[];
    temperature?: number;
  },
): Promise<{
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  text: string;
  usage?: Record<string, unknown>;
  hedged?: boolean;
}> {
  const url = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const supportsBudget = /^gemini-3\.(5|6|7|8)-flash$/.test(model);
  const supportsLevel = /^gemini-4-/.test(model);
  const thinkingConfig =
    supportsBudget && typeof thinking === "number"
      ? { thinkingBudget: thinking }
      : supportsLevel && typeof thinking === "string"
        ? { thinkingLevel: thinking }
        : undefined;
  const bodyJson = JSON.stringify({
    systemInstruction: { parts: [{ text: overrides?.systemInstruction ?? SYSTEM_INSTRUCTION }] },
    contents,
    tools: overrides?.tools ?? TOOLS,
    toolConfig: { functionCallingConfig: { mode: "ANY" } },
    generationConfig: {
      temperature: overrides?.temperature ?? 0.1,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  });
  const timeoutMs = model.includes("carbon") ? 15_000 : model.includes("3.8") ? 11_000 : 8_000;
  const hedgeMs = model.includes("carbon") ? 4_800 : thinking === 0 ? 3_000 : 4_200;

  // Speculative tail-latency hedge: if request #1 stalls on a slow Gemini shard past `hedgeMs`,
  // launch a parallel backup request and abort whichever loses — cuts 10s tail spikes down to ~4s!
  return await new Promise((resolve, reject) => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    let settled = false;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    let firstErr: unknown = null;
    let activeCount = 1;

    const hardTimeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      c1.abort("timeout");
      c2.abort("timeout");
      reject(new Error(`Gemini timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    const onOuterAbort = () => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      clearTimeout(hardTimeout);
      c1.abort("aborted");
      c2.abort("aborted");
      reject(new Error("Aborted by user."));
    };
    if (signal?.aborted) {
      onOuterAbort();
      return;
    }
    signal?.addEventListener("abort", onOuterAbort, { once: true });

    const cleanup = () => {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      clearTimeout(hardTimeout);
      signal?.removeEventListener("abort", onOuterAbort);
    };

    const runAttempt = (ctrl: AbortController, isHedge: boolean) => {
      callGeminiOnce(url, bodyJson, ctrl.signal).then(
        (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          (isHedge ? c1 : c2).abort("hedge_lost");
          resolve({ ...res, ...(isHedge ? { hedged: true } : {}) });
        },
        (err) => {
          if (settled) return;
          activeCount -= 1;
          if (!firstErr) firstErr = err;
          if (activeCount === 0) {
            settled = true;
            cleanup();
            reject(firstErr);
          }
        },
      );
    };

    runAttempt(c1, false);
    hedgeTimer = setTimeout(() => {
      if (settled) return;
      activeCount += 1;
      runAttempt(c2, true);
    }, hedgeMs);
  });
}

const VERIFIER_SYSTEM_INSTRUCTION = [
  "You are an independent QA Completion Auditor for macOS screen control. Verify EVERY requirement of GOAL right now using the screenshot, DESKTOP WINDOWS, BROWSER TABS, and ACTUAL EXECUTED STEPS.",
  "1. Check exact window counts & layout in DESKTOP WINDOWS (e.g. all 4 quadrants).",
  "2. Check BROWSER TABS per window: every required tab must exist with ZERO 'Failed to open page', '404', 'Error', or blank 'Start Page' tabs.",
  "3. If GOAL asks for a 'news article', verify real article pages (not bare homepages like `bbc.com/news`, `cnn.com`, `apnews.com`, `npr.org/sections/news/`).",
  "4. For multi-window draw/type/click goals, confirm work ran in EVERY requested window (accept simple geometric/stick-figure strokes on every canvas — never reject over artistic quality).",
  "5. Reject fake completions where ACTUAL EXECUTED STEPS only focused or ran `wait`/`settle`.",
  "6. Be fair when complete: inactive tabs are proven by BROWSER TABS, saved files by closed sheets + history, sent chats by cleared input + history, and earlier multi-tab actions (e.g. ending a stream with static tab title) by ACTUAL EXECUTED STEPS + downstream state.",
  "7. Check AGENT'S PROPOSED ANSWER: accept accurate answers proven on screen/history (including practical pricing/eligibility answers noting unexpanded higher tiers).",
  "Always respond by calling `verdict`.",
].join("\n");

const VERIFIER_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "verdict",
        description: "Report strict audit verdict on whether GOAL is 100% complete.",
        parameters: {
          type: "OBJECT",
          properties: {
            complete: {
              type: "BOOLEAN",
              description: "True ONLY if every single requirement of GOAL is visibly/structurally satisfied.",
            },
            missing: {
              type: "ARRAY",
              items: { type: "STRING" },
              description: "Concrete per-window / per-item list of what is STILL missing, wrong, or unverified (empty when complete=true).",
            },
            impossible: {
              type: "BOOLEAN",
              description: "True ONLY if a required app/target is genuinely missing, refused, or impossible on this machine.",
            },
            summary: {
              type: "STRING",
              description: "One concise factual sentence describing the verified state right now.",
            },
          },
          required: ["complete", "missing", "summary"],
        },
      },
    ],
  },
];

export type GoalVerificationResult = {
  complete: boolean;
  missing: string[];
  impossible: boolean;
  summary: string;
  verifyLook: ScreenControlLook;
  ms: number;
  model: string;
};

export async function verifyGoalCompletion(opts: {
  goal: string;
  recentConversationContext?: string;
  agentSummary?: string;
  apiKey: string;
  verifierModel: string;
  verifierClient?: CuaMotorClient | null;
  multiPart: boolean;
  historyLines: ReadonlyArray<string>;
  activeLook: ScreenControlLook;
  copilot: FastCuaScreenControlAdapter;
  encodeImage?: FastCuaRunOptions["encodeImage"];
  signal?: AbortSignal;
}): Promise<GoalVerificationResult> {
  const t0 = Date.now();
  // Single-window goals audit directly from activeLook (0ms extra capture!).
  // Multi-window goals reuse activeLook if already scope:"display", else capture one fresh display look.
  const activeExists =
    Boolean(opts.activeLook.screenshotPath) &&
    (await access(opts.activeLook.screenshotPath).then(() => true, () => false));
  const displayLook =
    activeExists && (!opts.multiPart || opts.activeLook.scope === "display")
      ? opts.activeLook
      : await opts.copilot.look({ scope: "display" }).catch(() => opts.activeLook);
  const parts: Array<Record<string, unknown>> = [];

  const tabsSummary = formatBrowserTabsSummary(displayLook);
  const recentHist = opts.historyLines.length <= 16 ? opts.historyLines : opts.historyLines.slice(-16);
  const auditPrompt = [
    opts.recentConversationContext?.trim()
      ? `RECENT CONVERSATION CONTEXT (use this to resolve follow-up utterances like "there is another" or "do that again"):\n${opts.recentConversationContext.trim()}`
      : "",
    `GOAL TO VERIFY:\n${opts.goal}`,
    opts.agentSummary ? `AGENT'S PROPOSED ANSWER (will be shown to the user if you approve):\n${opts.agentSummary}` : "",
    `ACTUAL EXECUTED STEPS (ground truth — do NOT assume unlogged work happened):\n${recentHist.length ? recentHist.join("\n") : "(none)"}`,
    `DESKTOP WINDOWS NOW:\n${formatWindowsSummary(displayLook)}`,
    tabsSummary ? `BROWSER TABS NOW (* = active tab):\n${tabsSummary}` : "BROWSER TABS NOW: (none or non-browser)",
    `IMAGE is scope=${displayLook.scope ?? "display"} right now. Inspect EVERY window, tab, URL, and canvas carefully before calling \`verdict\`.`,
  ]
    .filter(Boolean)
    .join("\n\n");
  parts.push({ text: auditPrompt });

  const encode = async (p: string, maxW: number) =>
    opts.encodeImage
      ? await opts.encodeImage(p, maxW)
      : { mimeType: "image/png", base64: (await readFile(p)).toString("base64") };

  const displayImg = await encode(displayLook.screenshotPath, 1280);
  parts.push({ inlineData: { mimeType: displayImg.mimeType, data: displayImg.base64 } });

  const contents = [{ role: "user", parts }];
  let usedModel = opts.verifierClient ? `${opts.verifierClient.provider}/${opts.verifierClient.model}` : opts.multiPart ? opts.verifierModel : "gemini-3.8-flash";
  let res: { functionCalls: Array<{ name: string; args: Record<string, unknown> }>; text: string };
  if (opts.verifierClient) {
    const motorRes = await opts.verifierClient.planTurn({
      systemInstruction: VERIFIER_SYSTEM_INSTRUCTION,
      prompt: auditPrompt,
      imagePath: displayLook.screenshotPath,
      imageBase64: displayImg.base64,
      imageMimeType: displayImg.mimeType,
      mode: "verify",
      signal: opts.signal,
    });
    res = { functionCalls: motorRes.functionCalls, text: motorRes.text };
  } else {
    try {
      res = await callGemini(
        opts.apiKey,
        usedModel,
        contents,
        usedModel.startsWith("gemini-4-") ? "LOW" : 256,
        opts.signal,
        { systemInstruction: VERIFIER_SYSTEM_INSTRUCTION, tools: VERIFIER_TOOLS, temperature: 0 },
      );
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      usedModel = usedModel === "gemini-3.8-flash" ? "gemini-3.5-flash" : "gemini-3.8-flash";
      res = await callGemini(
        opts.apiKey,
        usedModel,
        contents,
        256,
        opts.signal,
        { systemInstruction: VERIFIER_SYSTEM_INSTRUCTION, tools: VERIFIER_TOOLS, temperature: 0 },
      );
    }
  }

  const fc = res.functionCalls.find((c) => c.name === "verdict") ?? res.functionCalls[0];
  if (!fc) {
    throw new Error("Verifier returned no verdict tool call");
  }
  const args = fc.args ?? {};
  const complete = args.complete === true;
  const impossible = args.impossible === true;
  const missing = Array.isArray(args.missing)
    ? args.missing.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
    : [];
  const summary =
    typeof args.summary === "string" && args.summary.trim()
      ? args.summary.trim()
      : complete
        ? "Verified complete."
        : missing.join("; ") || "Goal not yet complete.";

  const fullyComplete = complete && missing.length === 0;
  return {
    complete: fullyComplete,
    missing: fullyComplete ? [] : missing.length > 0 ? missing : [summary],
    impossible,
    summary,
    verifyLook: displayLook,
    ms: Date.now() - t0,
    model: usedModel,
  };
}

/**
 * Deterministic post-condition verifier matrix across beforeLook.windows, afterLook.windows, and batch results.
 * Returns a list of concrete failures (empty array = verified!).
 */
export function verifyBatchPostConditions(
  steps: ReadonlyArray<ScreenControlBatchStep>,
  batchRes: ScreenControlBatchResult,
  beforeLook: ScreenControlLook,
  afterLook: ScreenControlLook | null,
  verifiedChanged: boolean | null,
): string[] {
  const failures: string[] = [];
  if (!afterLook) {
    failures.push("Post-action look is missing; state could not be verified.");
    return failures;
  }
  const beforeWins = beforeLook.windows ?? [];
  const afterWins = afterLook.windows ?? [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const res = batchRes.results[i];
    if (!res?.ok) continue;
    const stepWid = res.windowId ?? ("windowId" in step ? step.windowId : undefined);

    if (step.op === "open" && step.app) {
      const hasWin = afterWins.some((w) => windowMatchesApp(w, step.app!)) ||
        (stepWid != null && afterWins.some((w) => w.windowId === stepWid));
      if (!hasWin) {
        failures.push(`open("${step.app}") left 0 visible windows on screen.`);
      }
    } else if (step.op === "new_window" && step.app) {
      const beforeCount = beforeWins.filter((w) => windowMatchesApp(w, step.app!)).length;
      const afterCount = afterWins.filter((w) => windowMatchesApp(w, step.app!)).length;
      const beforeIds = new Set(beforeWins.map((w) => w.windowId));
      const createdVisible = stepWid != null && !beforeIds.has(stepWid) && afterWins.some((w) => w.windowId === stepWid);
      if (afterCount <= beforeCount && !createdVisible) {
        failures.push(`new_window("${step.app}") did not increase visible windows (before=${beforeCount}, after=${afterCount}).`);
      }
    } else if (step.op === "focus") {
      const overriddenLater = steps.slice(i + 1).some(
        (s) => s.op === "open" || s.op === "focus" || s.op === "new_window" || s.op === "minimize" || s.op === "close" || s.op === "quit",
      );
      if (!overriddenLater && afterWins.length > 0) {
        const win =
          (stepWid != null ? afterWins.find((w) => w.windowId === stepWid) : undefined) ??
          (step.app ? afterWins.find((w) => windowMatchesApp(w, step.app!) && w.focused) ?? afterWins.find((w) => windowMatchesApp(w, step.app!)) : undefined);
        if (!win) {
          failures.push(`focus(${stepWid ?? step.app}) target window is not visible.`);
        } else if (!win.focused) {
          // If a subsequent click/input inside THIS same app transiently opened an in-app popover, AutoFill bubble,
          // or modal sheet (e.g. Cmd+S -> NSSavePanel) so the SAME app still owns focus, accept focus!
          const winOwner = win.owner?.toLowerCase() ?? "";
          const otherAppFocused = afterWins.some((w) => w.focused && (w.owner?.toLowerCase() ?? "") !== winOwner);
          const sameAppFocused = Boolean(
            winOwner
            && (afterWins.some((w) => w.focused && (w.owner?.toLowerCase() ?? "") === winOwner)
              || (afterLook.owner && afterLook.owner.toLowerCase() === winOwner)),
          );
          const followedBySameAppInteraction =
            steps.slice(i + 1).some((s) => s.op === "click" || s.op === "type" || s.op === "press") &&
            !otherAppFocused &&
            sameAppFocused;
          if (!followedBySameAppInteraction) {
            failures.push(`focus(${win.windowId}) window did not become focused.`);
          }
        }
      }
    } else if (step.op === "minimize") {
      // Only mask minimize if a subsequent step reopens THAT SAME windowId or app (never mask across unrelated apps or sibling windows!)
      const beforeWin = stepWid != null ? beforeWins.find((w) => w.windowId === stepWid) : undefined;
      const stepApp = step.app ?? beforeWin?.app;
      const reopenedSameLater = steps.slice(i + 1).some((s) => {
        if (s.op !== "open" && s.op !== "focus" && s.op !== "tile") return false;
        const sWid = "windowId" in s ? s.windowId : undefined;
        const sApp = "app" in s ? s.app : undefined;
        if (stepWid != null && sWid != null) return sWid === stepWid;
        if (s.op === "open" || sWid == null) {
          return Boolean(sApp && ((stepApp && normAppToken(sApp) === normAppToken(stepApp)) || (beforeWin && windowMatchesApp(beforeWin, sApp))));
        }
        return false;
      });
      if (!reopenedSameLater) {
        if (stepWid != null && afterWins.some((w) => w.windowId === stepWid)) {
          failures.push(`minimize(wid=${stepWid}) window is still visible on screen.`);
        } else if (stepWid == null && step.app) {
          const beforeAppWins = beforeWins.filter((w) => windowMatchesApp(w, step.app!));
          const afterAppWins = afterWins.filter((w) => windowMatchesApp(w, step.app!));
          if (beforeAppWins.length > 0 && afterAppWins.length >= beforeAppWins.length) {
            failures.push(`minimize("${step.app}") left all ${afterAppWins.length} window(s) visible on screen.`);
          }
        }
      }
    } else if (step.op === "unfullscreen") {
      const win =
        (stepWid != null ? afterWins.find((w) => w.windowId === stepWid) : undefined) ??
        (step.app ? afterWins.find((w) => windowMatchesApp(w, step.app!)) : undefined);
      if (win?.fullScreen) {
        failures.push(`unfullscreen(${win.windowId}) window is still in full screen.`);
      }
    } else if (step.op === "close") {
      if (stepWid != null && afterWins.some((w) => w.windowId === stepWid)) {
        failures.push(`close(wid=${stepWid}) window is still visible on screen.`);
      }
    } else if (step.op === "navigate") {
      const navWin =
        (stepWid != null ? afterWins.find((w) => w.windowId === stepWid) : undefined) ??
        (step.app ? afterWins.find((w) => windowMatchesApp(w, step.app!)) : undefined);
      const navTitle = (navWin?.title ?? (afterLook.windowId === stepWid ? afterLook.windowTitle : "") ?? "").trim();
      if (/^(?:failed to open page|can't open page|safari can't (?:open|find)|404\b|error$|page not found|problem loading page)/i.test(navTitle)) {
        failures.push(
          `navigate("${step.url}") landed on error page "${navTitle}" — do not leave broken pages; use a valid reachable URL or click a real link.`,
        );
      }
      if (step.newTab === true && stepWid != null && beforeLook.browserTabs?.length && afterLook.browserTabs?.length) {
        const beforeTabs = beforeLook.browserTabs.find((g) => g.windowId === stepWid)?.tabs.length;
        const afterTabs = afterLook.browserTabs.find((g) => g.windowId === stepWid)?.tabs.length;
        if (beforeTabs != null && afterTabs != null && afterTabs <= beforeTabs) {
          failures.push(`navigate(wid=${stepWid}, newTab=true) did not increase tab count (before=${beforeTabs}, after=${afterTabs}).`);
        }
      }
    } else if (step.op === "quit" && step.app) {
      // Only mask quit if a subsequent step explicitly reopens THAT SAME app!
      const reopenedSameLater = steps.slice(i + 1).some(
        (s) =>
          (s.op === "open" || s.op === "new_window") &&
          "app" in s &&
          s.app &&
          normAppToken(s.app) === normAppToken(step.app),
      );
      if (!reopenedSameLater && afterWins.some((w) => windowMatchesApp(w, step.app!))) {
        failures.push(`quit("${step.app}") windows are still visible on screen.`);
      }
    }

    // Verify placement for `tile` AND atomic `open`/`focus`/`new_window` with `placement`!
    if ((step.op === "tile" || step.op === "open" || step.op === "focus" || step.op === "new_window") && step.placement) {
      const beforeWin = stepWid != null ? beforeWins.find((w) => w.windowId === stepWid) : undefined;
      const stepApp = step.app ?? beforeWin?.app;
      const overriddenLater = steps.slice(i + 1).some((s) => {
        if (s.op !== "close" && s.op !== "minimize" && s.op !== "quit" && s.op !== "tile") return false;
        const sWid = "windowId" in s ? s.windowId : undefined;
        const sApp = "app" in s ? s.app : undefined;
        if (s.op === "quit") {
          return Boolean(sApp && ((stepApp && normAppToken(sApp) === normAppToken(stepApp)) || (beforeWin && windowMatchesApp(beforeWin, sApp))));
        }
        if (stepWid != null && sWid != null) return sWid === stepWid;
        if (stepWid != null && sWid == null) {
          return Boolean(sApp && ((stepApp && normAppToken(sApp) === normAppToken(stepApp)) || (beforeWin && windowMatchesApp(beforeWin, sApp))));
        }
        return Boolean(stepApp && sApp && normAppToken(sApp) === normAppToken(stepApp));
      });
      if (!overriddenLater) {
        const win =
          (stepWid != null ? afterWins.find((w) => w.windowId === stepWid) : undefined) ??
          (step.app ? afterWins.find((w) => windowMatchesApp(w, step.app!)) : undefined);
        if (!win) {
          failures.push(`${step.op}(${stepWid ?? step.app}) window is not visible after tiling.`);
        } else if (win.fullScreen) {
          failures.push(`${step.op}(${win.windowId}) window is still in full screen.`);
        } else {
          const p = step.placement;
          const disp = afterLook.display;
          if (p === "left" || p === "right" || p === "full") {
            if (win.region !== p) {
              failures.push(`${step.op}(${win.windowId}, "${p}") ended at region="${win.region}" (x=${Math.round(win.x)}, w=${Math.round(win.width)}).`);
            }
          } else if (disp && disp.width > 0 && disp.height > 0) {
            const midX = (win.x + win.width / 2 - disp.x) / disp.width;
            const midY = (win.y + win.height / 2 - disp.y) / disp.height;
            if (p === "top" || p === "bottom") {
              const widthRatio = win.width / disp.width;
              if ((p === "top" ? midY > 0.48 : midY < 0.52) || widthRatio < 0.72) {
                failures.push(`${step.op}(${win.windowId}, "${p}") landed at midY=${Math.round(midY * 100)}% width=${Math.round(widthRatio * 100)}%.`);
              }
            } else if (p === "top-left" || p === "top-right" || p === "bottom-left" || p === "bottom-right") {
              const okH = p.endsWith("left") ? midX <= 0.45 : midX >= 0.55;
              const okV = p.startsWith("top") ? midY <= 0.45 : midY >= 0.55;
              if (!okH || !okV) {
                failures.push(`${step.op}(${win.windowId}, "${p}") landed at center (${Math.round(midX * 100)}%,${Math.round(midY * 100)}%) instead of ${p}.`);
              }
            } else if (p in THIRD_PLACEMENT_X_BOUNDS) {
              const [lo, hi] = THIRD_PLACEMENT_X_BOUNDS[p as keyof typeof THIRD_PLACEMENT_X_BOUNDS];
              if (midX < lo || midX > hi) {
                failures.push(`${step.op}(${win.windowId}, "${p}") landed at midX=${Math.round(midX * 100)}%.`);
              }
            }
          }
        }
      }
    }
  }

  // Pure scroll batches must NEVER switch the foreground app to a totally different app!
  const hasScroll = steps.some((s) => s.op === "scroll");
  if (hasScroll && !steps.some((s) => WINDOW_OPS.has(s.op as ScreenControlWindowOp) || s.op === "navigate")) {
    const beforeOwner = (beforeLook.owner ?? "").trim().toLowerCase();
    const afterOwner = (afterLook.owner ?? "").trim().toLowerCase();
    if (beforeOwner && afterOwner && beforeOwner !== afterOwner) {
      failures.push(`scroll unexpectedly switched foreground app from "${beforeLook.owner}" to "${afterLook.owner}".`);
    }
  }

  // Visual/semantic change verification for pure click/type/press batches (when no window-lifecycle/navigate step already ran).
  // Checking AX + OCR text diffs alongside perceptual bitmap diff catches tiny 1-digit updates ("Cart: 0"->"Cart: 1", "50%"->"13%")
  // while still rejecting genuine no-ops and 1px blinking cursors!
  const hasLifecycleOrNav = steps.some((s) => WINDOW_OPS.has(s.op as ScreenControlWindowOp) || s.op === "navigate" || s.op === "scroll" || s.op === "copy_screenshot");
  const hasInput = steps.some((s) => s.op === "click" || s.op === "type" || s.op === "press");
  if (hasInput && !hasLifecycleOrNav && verifiedChanged === false) {
    const titleChanged = (afterLook.windowTitle ?? "") !== (beforeLook.windowTitle ?? "");
    const winIdChanged = afterLook.windowId !== beforeLook.windowId;
    const winCountChanged = afterWins.length !== beforeWins.length;
    const ocrChanged =
      beforeLook.texts.map((t) => t.text).join("\u001f") !== afterLook.texts.map((t) => t.text).join("\u001f");
    const axChanged =
      beforeLook.elements.map((e) => `${e.role}:${e.label}:${e.enabled}`).join("\u001f") !==
      afterLook.elements.map((e) => `${e.role}:${e.label}:${e.enabled}`).join("\u001f");
    if (!titleChanged && !winIdChanged && !winCountChanged && !ocrChanged && !axChanged) {
      failures.push(`Input batch (${steps.map((s) => s.op).join("->")}) produced no visible change on screen.`);
    }
  }

  return failures;
}

const THIRD_PLACEMENT_X_BOUNDS: Record<
  "left-third" | "center-third" | "right-third" | "left-two-thirds" | "right-two-thirds",
  readonly [number, number]
> = {
  "left-third": [0, 0.35],
  "center-third": [0.30, 0.70],
  "right-third": [0.65, 1],
  "left-two-thirds": [0, 0.45],
  "right-two-thirds": [0.55, 1],
};

const PASSIVE_ONLY_OPS = new Set(["wait", "settle", "look", "focus"]);
const DRAWING_ONLY_OPS = new Set(["ring", "arrow", "ripple", "clear", "say"]);

function isDrawingOnlyBatch(steps: ReadonlyArray<ScreenControlBatchStep>): boolean {
  return steps.every((s) => DRAWING_ONLY_OPS.has(s.op));
}

type ScreenshotDiffSnap = { bytes: Buffer | null; hash: string | null };

async function snapshotScreenshotForDiff(filePath: string | null | undefined, hasCustomDiffer: boolean): Promise<ScreenshotDiffSnap> {
  if (!filePath) return { bytes: null, hash: null };
  const bytes = await readFile(filePath).catch(() => null);
  const hash = bytes && !hasCustomDiffer ? createHash("sha256").update(bytes).digest("hex") : null;
  return { bytes, hash };
}

async function checkScreenshotChanged(
  beforePath: string | null | undefined,
  afterPath: string | null | undefined,
  snap: ScreenshotDiffSnap,
  imagesDiffer?: FastCuaRunOptions["imagesDiffer"],
): Promise<boolean | null> {
  if (!beforePath || !afterPath) return null;
  if (imagesDiffer) return await imagesDiffer(beforePath, afterPath, snap.bytes ?? undefined).catch(() => null);
  if (!snap.hash) return null;
  const afterHash = await readFile(afterPath)
    .then((b) => createHash("sha256").update(b).digest("hex"))
    .catch(() => null);
  return afterHash ? afterHash !== snap.hash : null;
}

function goalLooksMultiWindowSpatial(goal: string): boolean {
  if (/\b(?:two|three|four|five|six|2|3|4|5|6|both|each|every|all|multiple|several)\s+(?:of\s+the\s+)?(?:\w+\s+){0,2}(?:windows?|quadrants?|panes?|apps?)\b/i.test(goal)) {
    return true;
  }
  if (/\bin\s+(?:each|every|all)\b/i.test(goal)) return true;
  if (/\b(?:quadrant|2x2|grid|thirds)\b/i.test(goal)) return true;
  if (/\bleft\b.*\bright\b|\bright\b.*\bleft\b|\btop\b.*\bbottom\b|\bbottom\b.*\btop\b/i.test(goal)) return true;
  if (/\bsplit\s*-?\s*screen\b|\bside\s+by\s+side\b/i.test(goal)) return true;
  return false;
}

function goalLooksMultiWindowOrMultiPart(goal: string): boolean {
  if (goalLooksMultiWindowSpatial(goal)) return true;
  const urlMatches = goal.match(/https?:\/\/\S+|\b[a-z0-9-]+\.(?:com|org|net|io|dev|ai)\b/gi) ?? [];
  if (urlMatches.length >= 2) return true;
  if (/\b(?:two|three|four|five|six|2|3|4|5|6|both|each|every|all|multiple|several)\s+(?:of\s+the\s+)?(?:\w+\s+){0,2}tabs?\b/i.test(goal)) {
    return true;
  }
  if (/\b(?:new\s+tab|two\s+tabs|both\s+tabs|second\s+tab|adjacent\s+tabs?|dual\s+tab)\b/i.test(goal)) return true;
  return false;
}

/**
 * Removes self-inflicted per-turn batch overhead without changing semantics:
 *  1) Drops redundant trailing `{op:"look"}` when `finalLook: true` already captures a fresh post-batch look.
 *  2) Drops redundant leading no-op `{op:"focus", windowId}` (with no placement) when `currentLook` already
 *     confirms that exact `windowId` is frontmost & focused.
 *  3) Tightens padded 2000-2500ms post-action sleeps inside multi-step batches (standalone wait batches stay uncapped).
 */
export function optimizeBatchSteps(
  rawSteps: ReadonlyArray<ScreenControlBatchStep>,
  currentLook: ScreenControlLook | null | undefined,
  opts: { allDrawingOps: boolean },
): {
  steps: ScreenControlBatchStep[];
  trailingLookWindowId?: number;
  trailingLookScope?: ScreenControlLookScope;
  strippedFocusWindowId?: number;
} {
  let out = [...rawSteps];
  let trailingLookWindowId: number | undefined;
  let trailingLookScope: ScreenControlLookScope | undefined;
  let strippedFocusWindowId: number | undefined;

  // 1. Strip redundant trailing `look` (preserving its scope/windowId for `copilot.batch(..., { finalLook: true })`).
  while (!opts.allDrawingOps && out.length > 1 && out[out.length - 1]?.op === "look") {
    const popped = out.pop() as Extract<ScreenControlBatchStep, { op: "look" }>;
    if (popped.windowId != null) trailingLookWindowId = popped.windowId;
    if (popped.scope) trailingLookScope = popped.scope;
  }

  // 2. Strip redundant leading no-op `focus(wid)` when `currentLook` already confirms `wid` is focused frontmost.
  if (out.length > 1 && out[0]?.op === "focus") {
    const first = out[0] as Extract<ScreenControlBatchStep, { op: ScreenControlWindowOp }>;
    const second = out[1]!;
    const secondIsInteractiveOrNav =
      second.op === "click" ||
      second.op === "scroll" ||
      second.op === "type" ||
      second.op === "press" ||
      second.op === "drag" ||
      second.op === "hover" ||
      second.op === "navigate" ||
      second.op === "switch_tab" ||
      second.op === "wait" ||
      second.op === "settle";
    const alreadyFocused =
      !first.placement &&
      first.windowId != null &&
      currentLook != null &&
      currentLook.windowId === first.windowId &&
      Boolean(currentLook.windows?.some((w) => w.windowId === first.windowId && w.focused === true));
    if (alreadyFocused && secondIsInteractiveOrNav) {
      strippedFocusWindowId = first.windowId;
      out = out.slice(1);
    }
  }

  // 3. Tighten bloated post-action `wait` sleeps inside multi-step batches (keep standalone `wait`-only batches intact).
  if (out.length > 1) {
    out = out.map((step, idx) => {
      if (step.op !== "wait") return step;
      const prev = idx > 0 ? out[idx - 1] : undefined;
      if (!prev || prev.op === "wait") return step;
      const isSlowTransition =
        prev.op === "navigate" ||
        prev.op === "open" ||
        prev.op === "new_window" ||
        (prev.op === "press" && prev.key === "return");
      const maxWait = isSlowTransition ? 900 : 650;
      return step.ms > maxWait ? { ...step, ms: maxWait } : step;
    });
  }

  return {
    steps: out,
    ...(trailingLookWindowId != null ? { trailingLookWindowId } : {}),
    ...(trailingLookScope ? { trailingLookScope } : {}),
    ...(strippedFocusWindowId != null ? { strippedFocusWindowId } : {}),
  };
}

function goalLooksMultiStep(goal: string): boolean {
  if (goalLooksMultiWindowOrMultiPart(goal)) return true;
  if (/\b(?:then|after\s+that|alongside|and\s+also|corresponding\s+to)\b/i.test(goal)) return true;
  if (/\b(?:read|find|check|copy)\b.+\b(?:from|in)\b.+\b(?:type|enter|put|paste|send|verify)\b/i.test(goal)) return true;
  if (/\b(?:and|&)\s+(?:click|tap|type|press|open|tile|navigate|go\s+to|close|minimize|send|submit|verify|enter|put|select|drag|draw|sketch|scroll|switch|hit|search|make|create|arrange|ensure|perform)\b/i.test(goal)) {
    return true;
  }
  return false;
}

function goalRequiresAction(goal: string): boolean {
  return (
    /\b(?:open|launch|close|quit|minimize|hide|tile|split|arrange|move|put|place|swap|navigate|go\s+to|load|change|click|tap|press|type|write|send|scroll|like|unlike|pause|play|start|create|make|draw|sketch|paint|drag|highlight|ring|exit\s+full|bring|ensure|missed|not\s+open|try\s+again|redo)\b/i.test(
      goal,
    ) || /\bopen[A-Z]/.test(goal)
  );
}

function goalRequiresNonFocusMutation(goal: string): boolean {
  return (
    /\b(?:open|launch|close|quit|minimize|hide|tile|split|arrange|swap|navigate|go\s+to|load|change|click|tap|press|type|write|send|scroll|like|unlike|pause|play|create|make|draw|sketch|paint|drag|highlight|ring|exit\s+full|tab|article|missed|not\s+open|try\s+again|redo)\b/i.test(
      goal,
    ) || /\bopen[A-Z]/.test(goal)
  );
}

function goalAllowsDestructiveFieldClear(goal: string): boolean {
  return /\b(?:clear|replace|overwrite|rewrite|erase|wipe|delete|rename|name\s+it|save\s+(?:it\s+)?as|export\s+as|change\s+.*?\s+to|set\s+.*?\s+to|update\s+.*?\s+to|hex|color|formula|filename|file\s+name|search\s+for|search\s+bar|address\s+bar|url)\b/i.test(
    goal,
  );
}

function goalHasUnspecifiedTypeRequest(goal: string): boolean {
  const g = goal.trim();
  const asksToType =
    /^(?:(?:ok(?:ay)?|hey|yo|please|can\s+you|could\s+you|go\s+ahead\s+and)[,\s]+)*type(?:\s+(?:some\s+)?(?:stuff|something|things?|text))?(?:\s+(?:in|into|here|there|for\s+me|in\s+the\s+(?:chat|prompt|input|box|field)[^.]*))*[.?!]*$/i.test(
      g,
    );
  if (asksToType) return true;
  if (
    /^type\s+into\s+(?:the\s+)?(?:chat|prompt|input|text|message)[^"'\n:]*[.?!]*$/i.test(g) &&
    !/["':]|\b(?:saying|that|with|text|message|email|result|summary|answer|info)\b/i.test(g)
  ) {
    return true;
  }
  return false;
}

/**
 * Runs a desktop-aware, self-verifying visual-semantic CUA loop directly over DAEX's native `copilot` engine.
 */
export async function runFastCuaGoal(opts: FastCuaRunOptions): Promise<FastCuaRunResult> {
  const runId = `run_${Date.now().toString(36)}`;
  if (goalHasUnspecifiedTypeRequest(opts.goal)) {
    const clarification = "What would you like me to type?";
    opts.onTrace?.({
      ts: new Date().toISOString(),
      runId,
      kind: "done",
      ms: 0,
      data: { tier: "GUARD", ok: false, verified: false, needsClarification: true, summary: clarification },
    });
    return {
      ok: false,
      verified: false,
      needsClarification: true,
      summary: clarification,
      turns: 0,
      totalMs: 0,
      finalLook: opts.initialLook ?? null,
    };
  }
  const tierProfile: FastCuaTierProfile = opts.tierProfile ?? "auto-flash";
  // True 3-tier routing:
  //   T1: gemini-3.5-flash (fast 1-step visual execution, ~1.5s)
  //   T2: gemini-4-carbon (LOW thinking, ~2.5s — Frontier planning for multi-window/multi-tab/drawing/escalations!)
  //   T3: gemini-4-carbon (default thinking, ~3.2s — deep recovery after verifier rejections or stalls)
  //   auto-lite: T1 = gemini-3.5-flash (0) -> T2 = gemini-3.5-flash (256)
  const t1Model = opts.fastModel || "gemini-3.5-flash";
  const t2Model = opts.reasoningModel || (tierProfile === "auto-lite" ? "gemini-3.5-flash" : "gemini-4-carbon");
  const t3Model = opts.reasoningModel || (tierProfile === "auto-lite" ? "gemini-3.5-flash" : "gemini-4-carbon");
  const verifierModel = opts.verifierModel || (tierProfile === "auto-lite" ? "gemini-3.8-flash" : "gemini-4-carbon");
  const fixedModel = opts.model || "gemini-3.5-flash";
  const decisionApiKey = (opts.decisionApiKey ?? opts.apiKey ?? "").trim();
  const goalExplicitlyRequestsDrag = (g: string): boolean =>
    /\b(?:drag|drop|slide|slider|draw|sketch|paint|recreate|stroke|reorder|scrub|pull|resize|widen|pan|volume|panel|column|divider|drum|loop|track|canvas|move\s+(?:the\s+)?file|into\s+(?:the\s+)?folder)\b/i.test(
      g,
    );
  const allowDrag = goalExplicitlyRequestsDrag(opts.goal);
  const multiWindowSpatialGoal = goalLooksMultiWindowSpatial(opts.goal);
  const multiPartGoal = goalLooksMultiWindowOrMultiPart(opts.goal);
  const multiStepGoal = goalLooksMultiStep(opts.goal);
  const maxTurns = opts.maxTurns ?? (multiPartGoal || multiStepGoal || allowDrag ? 24 : 10);
  const tRunStart = Date.now();
  const emit = (kind: FastCuaTraceEvent["kind"], ms?: number, data?: Record<string, unknown>) => {
    opts.onTrace?.({
      ts: new Date().toISOString(),
      runId,
      kind,
      ...(ms != null ? { ms } : {}),
      ...(data ? { data } : {}),
    });
  };
  const finishRun = (
    res: Omit<FastCuaRunResult, "totalMs">,
    trace?: Record<string, unknown>,
  ): FastCuaRunResult => {
    const totalMs = Date.now() - tRunStart;
    emit("done", totalMs, {
      turn: res.turns,
      ok: res.ok,
      verified: res.verified,
      summary: res.summary,
      ...(res.postCheckFailures?.length ? { postCheckFailures: res.postCheckFailures } : {}),
      ...trace,
    });
    return { ...res, totalMs };
  };
  const abortRun = (turn: number, finalLook?: ScreenControlLook | null, traceTurn = turn): FastCuaRunResult => {
    const totalMs = Date.now() - tRunStart;
    emit("aborted", totalMs, { turn: traceTurn });
    return {
      ok: false,
      verified: false,
      aborted: true,
      summary: "Aborted by user.",
      turns: turn,
      totalMs,
      ...(finalLook !== undefined ? { finalLook } : {}),
    };
  };

  let effectiveGoal = opts.goal;
  const steerNotes: string[] = [];
  const scoutBriefText = opts.scoutBrief?.trim() || "";
  const effectiveSystemInstruction = scoutBriefText
    ? [
        SYSTEM_INSTRUCTION,
        "",
        "SCOUT IDENTITY & MEMORY BRIEF (you ARE this Scout — act and speak as one unified Scout, never mention a separate layer or sub-agent):",
        scoutBriefText,
        "SCOUT BRIDGE TOOLS:",
        "- Use `ask_scout` ONLY when a specific fact, past decision, or saved note is missing from the brief above.",
        "- Use `handoff_scout` ONLY for real engineering, git/repo, lane, PR, Linear, or MCP tool work that belongs in your main thread rather than clicking on screen.",
      ].join("\n")
    : SYSTEM_INSTRUCTION;

  emit("run_start", 0, {
    goal: opts.goal,
    tierProfile,
    model: opts.motorClient ? `${opts.motorClient.provider}/${opts.motorClient.model}` : tierProfile === "fixed" ? fixedModel : `${t1Model} -> ${t2Model}`,
    verifierModel: opts.verifierClient ? `${opts.verifierClient.provider}/${opts.verifierClient.model}` : opts.motorClient ? `${opts.motorClient.provider}/${opts.motorClient.model}` : verifierModel,
    maxTurns,
    multiPartGoal,
    multiStepGoal,
  });

  const historyLines: string[] = [];
  let currentLook: ScreenControlLook | null =
    opts.initialLook && Array.isArray(opts.initialLook.windows) && opts.initialLook.screenshotPath
      ? opts.initialLook
      : null;
  // Start complex multi-window / multi-tab / canvas-drawing goals straight on Frontier T2 (gemini-4-carbon LOW)
  // so they count windows accurately, use newTab:true, and never hallucinate completion!
  let escalatedToTier2 =
    opts.complexity === "reasoning" ||
    multiPartGoal ||
    (allowDrag && /\b(?:draw|sketch|paint)\b/i.test(opts.goal));
  let usedFindShortcut = false;
  let lastPostCheckFailures: string[] = [];

  const pullSteerNotes = (): boolean => {
    const incoming = opts.drainSteerNotes?.() ?? [];
    if (!incoming.length) return false;
    for (const rawNote of incoming) {
      const note = String(rawNote || "").trim();
      if (!note) continue;
      steerNotes.push(note);
      effectiveGoal = `${effectiveGoal}\nUSER LIVE CORRECTION: ${note}`;
      historyLines.push(`LIVE USER STEER (HIGHEST PRIORITY — APPLY IMMEDIATELY): "${note}"`);
      emit("steer", Date.now() - tRunStart, { note });
    }
    escalatedToTier2 = true;
    return true;
  };

  try {
    if (opts.signal?.aborted) return abortRun(0);

    // Only zero-ambiguity instant reflex (clear overlays) bypasses look+LLM.
    const fast = !opts.immediateSteps?.length ? matchInstantFastPath(opts.goal) : null;
    if (fast) {
      const tBatch = Date.now();
      const batchRes = await opts.copilot.batch({ steps: fast.steps, stopOnError: true, finalLook: false });
      emit("batch", Date.now() - tBatch, { turn: 0, tier: "T0", fastPath: true, ok: batchRes.ok, steps: batchRes.results });
      if (opts.signal?.aborted) return abortRun(0);
      if (batchRes.ok) {
        return finishRun(
          { ok: true, verified: true, summary: fast.summary, turns: 0, finalLook: null },
          { tier: "T0", fastPath: true },
        );
      }
    }

    // Optional explicit immediateSteps supplied programmatically by caller
    if (opts.immediateSteps && opts.immediateSteps.length > 0) {
      const tPre = Date.now();
      const preRes = await opts.copilot.batch({
        steps: opts.immediateSteps,
        stopOnError: true,
        finalLook: true,
        scope: "auto",
      });
      emit("batch", Date.now() - tPre, { turn: 0, tier: "T0", ok: preRes.ok, steps: preRes.results });
      if (preRes.look) currentLook = preRes.look;
      historyLines.push(
        `Pre-steps: ${preRes.results.map((r) => `${r.op}(${r.ok ? r.detail ?? "ok" : `ERR:${r.error}`})`).join(" -> ")}`,
      );
    }

    // Validate optional warm initialLook still exists on disk and matches needed scope
    if (currentLook) {
      const exists = await access(currentLook.screenshotPath).then(() => true, () => false);
      if (!exists || (multiPartGoal && currentLook.scope !== "display")) currentLook = null;
    }

    // Always start with a crisp fresh look including DESKTOP WINDOWS (full display for multi-window/multi-part goals!).
    if (!currentLook) {
      const tLook0 = Date.now();
      currentLook = await opts.copilot.look({ scope: multiPartGoal ? "display" : "auto" });
      emit("look", Date.now() - tLook0, {
        scope: currentLook.scope,
        size: `${currentLook.width}x${currentLook.height}`,
        windowId: currentLook.windowId,
        owner: currentLook.owner,
        windowTitle: currentLook.windowTitle,
        windows: currentLook.windows?.length ?? 0,
        elements: currentLook.elements.length,
        texts: currentLook.texts.length,
        timingMs: currentLook.timingMs,
      });
    }

    // Tier 0 (local AX/OCR semantic resolver, <1ms LLM=0) -> Tier 0.5 (gemini-3.5-flash-lite 768px visual point grounder, ~850ms)
    // Strictly for single-click goals inside the ALREADY-captured window, gated by perceptual verification + instant T1 fallback!
    const useFastTiers = opts.enableFastTiers !== false && tierProfile !== "fixed" && !opts.drawOnly && !opts.immediateSteps?.length;
    if (useFastTiers && currentLook && !multiStepGoal) {
      const clickTarget = extractSingleClickTarget(opts.goal, currentLook);
      if (clickTarget) {
        let fastClickTarget: { ref: number } | { x: number; y: number } | null = null;
        let fastTier: "T0-SEM" | "T0.5-VIS" | null = null;
        let fastDesc = clickTarget;

        const sem = resolveSemanticTarget(clickTarget, currentLook);
        if (sem.ok) {
          fastClickTarget = sem.target;
          fastTier = "T0-SEM";
          fastDesc = `${sem.via}:"${sem.matchedLabel}"`;
        } else if (decisionApiKey && (sem.reason === "spatial_or_icon" || sem.reason === "ambiguous" || sem.reason === "no_match")) {
          // System-1 Gemini Decision 2 AX/OCR picker (~130ms, zero output tokens) before waking System-2!
          const dPick = await chooseBestUiElement({
            apiKey: decisionApiKey,
            targetDescription: clickTarget,
            look: currentLook,
            intent: "click",
            signal: opts.signal,
          });
          if (dPick && dPick.confidence >= 0.80) {
            emit("step", dPick.ms, {
              turn: 0,
              tier: "T0-DECISION",
              kind: dPick.kind,
              label: dPick.label,
              conf: Number(dPick.confidence.toFixed(3)),
            });
            fastClickTarget = dPick.ref != null ? { ref: dPick.ref } : { x: dPick.x!, y: dPick.y! };
            fastTier = "T0-SEM";
            fastDesc = `decision2:"${dPick.label}"`;
          }
        }
        if (!fastClickTarget && !sem.ok && opts.apiKey && !opts.motorClient && (sem.reason === "spatial_or_icon" || sem.reason === "ambiguous" || sem.reason === "no_match")) {
          const g = await groundVisualPointFast({
            target: clickTarget,
            look: currentLook,
            apiKey: opts.apiKey,
            encodeImage: opts.encodeImage,
            signal: opts.signal,
          });
          if (g) {
            emit("llm", g.ms, {
              turn: 0,
              tier: "T0.5-VIS",
              model: g.model,
              thinkingBudget: 0,
              calls: ["ground_point"],
              hedged: Boolean(g.hedged),
            });
            fastClickTarget = { x: g.x, y: g.y };
            fastTier = "T0.5-VIS";
            fastDesc = `point(${g.normX},${g.normY})`;
          }
        }

        if (fastClickTarget && fastTier && !opts.signal?.aborted) {
          const beforeLook = currentLook;
          const snap = await snapshotScreenshotForDiff(beforeLook.screenshotPath, Boolean(opts.imagesDiffer));
          const fastStep: ScreenControlBatchStep = { op: "click", target: fastClickTarget as never };
          const tFastBatch = Date.now();
          const batchRes = await opts.copilot.batch({
            steps: [fastStep],
            stopOnError: true,
            finalLook: true,
            scope: beforeLook.scope ?? "auto",
            ...(beforeLook.windowId != null ? { windowId: beforeLook.windowId } : {}),
          });
          const batchMs = Date.now() - tFastBatch;
          const freshLook = batchRes.look ?? null;
          const verifiedChanged =
            batchRes.ok && freshLook
              ? await checkScreenshotChanged(beforeLook.screenshotPath, freshLook.screenshotPath, snap, opts.imagesDiffer)
              : null;

          const postFailures = batchRes.ok
            ? verifyBatchPostConditions([fastStep], batchRes, beforeLook, freshLook, verifiedChanged)
            : [];
          emit("batch", batchMs, {
            turn: 0,
            tier: fastTier,
            ok: batchRes.ok,
            finishAfterBatch: true,
            ...(verifiedChanged != null ? { verifiedChanged } : {}),
            ...(postFailures.length ? { postCheckFailures: postFailures } : {}),
            steps: batchRes.results,
          });

          if (freshLook) currentLook = freshLook;
          if (batchRes.ok && postFailures.length === 0) {
            return finishRun(
              { ok: true, verified: true, summary: `Clicked ${clickTarget} (${fastDesc}).`, turns: 0, finalLook: currentLook },
              { tier: fastTier, verifiedChanged },
            );
          }
          historyLines.push(
            `Turn 0 (${fastTier}): tried clicking ${fastDesc} (${batchRes.ok ? "ok" : batchRes.results[0]?.error}), but ${postFailures.join("; ") || "screen did not change"}. Inspect IMAGE carefully and try a better target or method.`,
          );
        }
      }
    }

    let executedAnyBatch = false;
    let executedMutatingStep = false;
    let lastExecutedWasSimpleAtomic = false;
    let lastBatchContainedClick = false;
    let lastBeforeBatchPath: string | null = null;
    let consecutivePureWaitTurns = 0;
    let lastBatchHardImpossibility = false;
    let timeoutRetries = 0;
    let retryWithFallbackModel = false;
    let verifierRejections = 0;
    let consecutiveNoProgress = 0;
    let lastMissingItems: string[] = [];
    let lastNativeFailSig = "";
    let identicalNativeFailCount = 0;
    let pendingZoomCrop: ZoomCropRegion | null = null;
    let zoomCount = 0;
    let askScoutCount = 0;
    let activeMotorClient: CuaMotorClient | null = opts.motorClient ?? null;
    let switchedToFallbackMotor = false;

    const auditCompletion = async (
      turn: number,
      tier: string,
      candidateSummary: string,
      activeLook: ScreenControlLook | null,
      allDrawingOps = false,
    ): Promise<
      | { action: "return"; result: FastCuaRunResult }
      | { action: "continue" }
    > => {
      // If a live user steer note arrived while the batch was running, NEVER finish yet — continue immediately!
      if (pullSteerNotes() && turn < maxTurns) {
        return { action: "continue" };
      }
      const simpleDeterministicallyVerified =
        !multiPartGoal &&
        !multiStepGoal &&
        steerNotes.length === 0 &&
        turn <= 2 &&
        lastExecutedWasSimpleAtomic &&
        lastPostCheckFailures.length === 0;
      const isPureSingleTurnDraw = allDrawingOps && turn === 1 && !executedMutatingStep;
      const shouldAudit =
        opts.enableGoalVerifier !== false &&
        !opts.drawOnly &&
        !isPureSingleTurnDraw &&
        !simpleDeterministicallyVerified &&
        tierProfile !== "fixed" &&
        activeLook != null &&
        (turn >= 2 ||
          lastBatchContainedClick ||
          multiPartGoal ||
          multiStepGoal ||
          goalExplicitlyRequestsDrag(effectiveGoal) ||
          steerNotes.length > 0);
      if (!shouldAudit || !activeLook) {
        return {
          action: "return",
          result: finishRun({ ok: true, verified: true, summary: candidateSummary, turns: turn, finalLook: activeLook }, { tier }),
        };
      }

      // Fast System-1 multimodal visual audit (~450-700ms vs ~4-13s Claude) when Decision 2 is available:
      // Works for single-window, Q&A, AND multi-window spatial layouts (strict >=0.88/<0.05 on full-display spatial grids,
      // >=0.82/<0.10 on single-window actions, >=0.74/<0.08 on read-only Q&A); uncertain cases fall straight to Claude Verifier.
      let fastDecisionResult: { completeProb: number; impossibleProb: number } | null = null;
      if (decisionApiKey && activeLook.screenshotPath) {
        const exists = await access(activeLook.screenshotPath).then(() => true, () => false);
        if (exists && opts.encodeImage) {
          const isInfoQueryGoal =
            !goalRequiresAction(effectiveGoal) ||
            /^(?:what|who|where|when|why|how|which|tell\s+me|check\s+if|find\s+out|is\s+there|does|do\s+i)\b/i.test(
              effectiveGoal.trim(),
            );
          const beforePathForAudit =
            !isInfoQueryGoal && !multiWindowSpatialGoal && lastBeforeBatchPath && lastBeforeBatchPath !== activeLook.screenshotPath
              ? lastBeforeBatchPath
              : null;
          const afterWidth = multiWindowSpatialGoal ? 768 : beforePathForAudit ? 512 : 640;
          const [fastImg, beforeImg] = await Promise.all([
            opts.encodeImage(activeLook.screenshotPath, afterWidth).catch(() => null),
            beforePathForAudit
              ? access(beforePathForAudit)
                  .then(() => opts.encodeImage!(beforePathForAudit, 512))
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          if (fastImg) {
            const dVer = await verifyGoalVisualFast({
              apiKey: decisionApiKey,
              goal: opts.recentContext?.trim()
                ? `${effectiveGoal}\n(Prior context: ${opts.recentContext.trim().slice(-240)})`
                : effectiveGoal,
              agentSummary: candidateSummary,
              historySummary: historyLines.slice(-10).join("\n"),
              windowsSummary: formatWindowsSummary(activeLook),
              browserTabsSummary: formatBrowserTabsSummary(activeLook),
              ...(beforeImg
                ? { beforeImageBase64: beforeImg.base64, beforeImageMimeType: beforeImg.mimeType }
                : {}),
              imageBase64: fastImg.base64,
              imageMimeType: fastImg.mimeType,
              signal: opts.signal,
            });
            if (dVer) {
              fastDecisionResult = dVer;
              const minComplete = multiWindowSpatialGoal
                ? 0.88
                : isInfoQueryGoal && candidateSummary.trim().length >= 16
                  ? 0.74
                  : 0.82;
              const maxImpossible = multiWindowSpatialGoal ? 0.05 : isInfoQueryGoal ? 0.08 : 0.10;
              const highConfPass = dVer.completeProb >= minComplete && dVer.impossibleProb < maxImpossible;
              emit("verify", dVer.ms, {
                turn,
                tier,
                model: "gemini-decision-2",
                complete: highConfPass,
                completeProb: Number(dVer.completeProb.toFixed(3)),
                impossibleProb: Number(dVer.impossibleProb.toFixed(3)),
                fastDecisionVerify: true,
              });
              if (highConfPass) {
                return {
                  action: "return",
                  result: finishRun({ ok: true, verified: true, summary: candidateSummary, turns: turn, finalLook: activeLook }, { tier, audited: true }),
                };
              }
            }
          }
        }
      }

      opts.onProgress?.("Auditing completion across full screen…");
      let verdict: GoalVerificationResult;
      try {
        // NEVER let a weaker fast primary verifier (e.g. Haiku) overrule an escalated deep motor (e.g. Sonnet)!
        const effectiveVerifierClient = switchedToFallbackMotor
          ? (activeMotorClient ?? opts.verifierClient ?? opts.motorClient ?? null)
          : (opts.verifierClient ?? activeMotorClient ?? opts.motorClient ?? null);
        verdict = await verifyGoalCompletion({
          goal: effectiveGoal,
          recentConversationContext: opts.recentContext,
          agentSummary: candidateSummary,
          apiKey: opts.apiKey,
          verifierModel,
          verifierClient: effectiveVerifierClient,
          multiPart: multiWindowSpatialGoal || steerNotes.length > 0,
          historyLines,
          activeLook,
          copilot: opts.copilot,
          encodeImage: opts.encodeImage,
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        emit("error", Date.now() - tRunStart, { turn, tier, stage: "verify", error: msg });
        // If the Claude verifier dropped its verdict tool call (malformed empty response) while 2-frame Decision 2
        // already scored high completion (>=0.78 & <0.10 impossible), trust Decision 2 instead of stalling 8s!
        if (
          /no verdict tool call/i.test(msg) &&
          fastDecisionResult &&
          fastDecisionResult.completeProb >= 0.78 &&
          fastDecisionResult.impossibleProb < 0.10
        ) {
          return {
            action: "return",
            result: finishRun({ ok: true, verified: true, summary: candidateSummary, turns: turn, finalLook: activeLook }, { tier, audited: true }),
          };
        }
        if (turn < maxTurns && verifierRejections < 2) {
          verifierRejections += 1;
          historyLines.push(`Turn ${turn}: Completion audit failed (${msg.slice(0, 80)}); inspect full screen and confirm before finishing.`);
          return { action: "continue" };
        }
        return {
          action: "return",
          result: finishRun(
            { ok: false, verified: false, summary: `Could not independently verify completion: ${msg}`, turns: turn, finalLook: activeLook },
            { tier },
          ),
        };
      }

      emit("verify", verdict.ms, {
        turn,
        tier,
        model: verdict.model,
        complete: verdict.complete,
        impossible: verdict.impossible,
        missing: verdict.missing,
        summary: verdict.summary,
      });
      currentLook = verdict.verifyLook;

      if (verdict.complete) {
        return {
          action: "return",
          result: finishRun({ ok: true, verified: true, summary: verdict.summary, turns: turn, finalLook: verdict.verifyLook }, { tier, audited: true }),
        };
      }

      lastMissingItems = verdict.missing;
      if (verdict.impossible) {
        return {
          action: "return",
          result: finishRun(
            { ok: false, verified: false, summary: verdict.summary, postCheckFailures: verdict.missing, turns: turn, finalLook: verdict.verifyLook },
            { tier, audited: true },
          ),
        };
      }

      verifierRejections += 1;
      escalatedToTier2 = true;
      if (turn < maxTurns && verifierRejections < 4) {
        opts.onProgress?.(`Continuing — still missing ${verdict.missing.length} item(s)…`);
        historyLines.push(
          `Turn ${turn}: GOAL AUDITOR REJECTED COMPLETION (#${verifierRejections}) — STILL MISSING:\n- ${verdict.missing.join("\n- ")}\nKeep executing until EVERY item above is visibly done. Do NOT claim done again until fixed!`,
        );
        return { action: "continue" };
      }

      return {
        action: "return",
        result: finishRun(
          { ok: false, verified: false, summary: `Incomplete (${verdict.missing.join("; ")})`, postCheckFailures: verdict.missing, turns: turn, finalLook: verdict.verifyLook },
          { tier, audited: true },
        ),
      };
    };

    const maybeEscalateFallbackMotor = (turn: number, reason: string): boolean => {
      if (switchedToFallbackMotor || !opts.fallbackMotorClient || !activeMotorClient || opts.fallbackMotorClient === activeMotorClient) {
        return false;
      }
      switchedToFallbackMotor = true;
      activeMotorClient = opts.fallbackMotorClient;
      emit("step", Date.now() - tRunStart, {
        turn,
        event_type: "passive_motor_escalated",
        from: opts.motorClient?.id,
        to: activeMotorClient.id,
        reason,
      });
      return true;
    };

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (opts.signal?.aborted) return abortRun(turn - 1, currentLook, turn);

      pullSteerNotes();

      const useFrontierT3 = escalatedToTier2 && verifierRejections >= 1;
      const useFallbackThisTurn = retryWithFallbackModel && tierProfile !== "fixed";
      retryWithFallbackModel = false;
      const activeModel =
        tierProfile === "fixed"
          ? fixedModel
          : useFallbackThisTurn
            ? "gemini-3.8-flash"
            : useFrontierT3
              ? t3Model
              : escalatedToTier2
                ? t2Model
                : t1Model;
      const isGemini4 = /^gemini-4-/.test(activeModel);
      // NEVER pass `thinking: null` to gemini-4-carbon (unbounded HIGH thinking causes 15-22s timeouts!).
      // Keep gemini-4-carbon strictly at `LOW` (~2.8-3.5s) and gemini-3.8-flash at `256` (~2.7s).
      const thinkingOption: ThinkingConfigOption =
        tierProfile === "fixed"
          ? fixedModel === "gemini-3.5-flash"
            ? 0
            : fixedModel === "gemini-3.8-flash"
              ? 256
              : isGemini4
                ? "LOW"
                : null
          : tierProfile === "auto-lite"
            ? escalatedToTier2
              ? 256
              : 0
            : isGemini4
              ? "LOW"
              : useFrontierT3
                ? 512
                : escalatedToTier2
                  ? 256
                  : multiStepGoal || turn >= 2
                    ? 128
                    : 0;
      if (consecutiveNoProgress >= 2 || verifierRejections >= 1) {
        maybeEscalateFallbackMotor(turn, verifierRejections >= 1 ? "verifier_rejection" : "consecutive_no_progress");
      }

      const tier = activeMotorClient
        ? `T1-${activeMotorClient.provider.toUpperCase()}${switchedToFallbackMotor ? "-ESC" : ""}`
        : tierProfile === "fixed"
          ? "FIXED"
          : useFrontierT3
            ? "T3"
            : escalatedToTier2
              ? "T2"
              : "T1";
      opts.onProgress?.(`Turn ${turn}/${maxTurns} (${tier})…`);

      // Adaptive resolution (Benson-style): 1024px for routine Turn 1 (36% fewer tokens!),
      // 1280px for Turn 2+, multi-window display captures, or 2x Retina zoom crops!
      const activeZoomCrop = pendingZoomCrop;
      const imgMaxWidth = activeZoomCrop ? 1280 : turn === 1 && !multiPartGoal && !escalatedToTier2 ? 1024 : 1280;
      const somMarks = !activeZoomCrop && opts.enableSetOfMarks !== false ? extractSetOfMarks(currentLook, 44) : undefined;
      const encodeOpts: ImageEncodeOptions | undefined = activeZoomCrop
        ? { crop: activeZoomCrop }
        : somMarks?.length
          ? { marks: somMarks }
          : undefined;
      const img = opts.encodeImage
        ? await opts.encodeImage(currentLook.screenshotPath, imgMaxWidth, encodeOpts)
        : { mimeType: "image/png", base64: (await readFile(currentLook.screenshotPath)).toString("base64") };

      const visibleHistory =
        historyLines.length <= 14
          ? historyLines
          : [...historyLines.slice(0, 2), `... (${historyLines.length - 14} earlier turns omitted) ...`, ...historyLines.slice(-12)];

      const zoomBanner = activeZoomCrop
        ? `2x RETINA ZOOM ACTIVE: IMAGE shows ONLY cropped region x=${Math.round(activeZoomCrop.x0)}..${Math.round(activeZoomCrop.x1)}, y=${Math.round(activeZoomCrop.y0)}..${Math.round(activeZoomCrop.y1)} of the full frame. Emit coordinates in 0..1000 relative to THIS ZOOMED IMAGE — DAEX automatically maps them back to exact full-frame pixels!`
        : "";

      const userPrompt = [
        `GOAL: ${effectiveGoal}`,
        zoomBanner,
        opts.confirmExternalSends
          ? "CONFIRM_BEFORE_SEND=true (draft external messages/emails in the composer and call ask_confirm with pendingSteps before pressing Return/Send, unless the user explicitly told you to send without asking)."
          : "",
        opts.drawOnly ? "MODE: HIGHLIGHT/DRAW ONLY (do NOT click or type; use ring/arrow/ripple with done:true)." : "",
        opts.recentContext ? `RECENT SESSION CONTEXT:\n${opts.recentContext}` : "",
        `Turn ${turn}/${maxTurns}.`,
        visibleHistory.length ? `HISTORY SO FAR:\n${visibleHistory.join("\n")}` : "",
        formatLookContext(currentLook, !activeMotorClient && turn === 1 && !escalatedToTier2),
      ]
        .filter(Boolean)
        .join("\n\n");

      const tLlm = Date.now();
      let llmRes: {
        functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
        text: string;
        usage?: Record<string, unknown>;
      };
      const usedModelLabel = activeMotorClient ? `${activeMotorClient.provider}/${activeMotorClient.model}` : activeModel;
      try {
        if (activeMotorClient) {
          const motorRes = await activeMotorClient.planTurn({
            systemInstruction: effectiveSystemInstruction,
            prompt: userPrompt,
            imagePath: currentLook.screenshotPath,
            imageBase64: img.base64,
            imageMimeType: img.mimeType,
            mode: "plan",
            signal: opts.signal,
          });
          llmRes = { functionCalls: motorRes.functionCalls, text: motorRes.text };
        } else {
          llmRes = await callGemini(
            opts.apiKey,
            activeModel,
            [
              {
                role: "user",
                parts: [
                  { text: userPrompt },
                  { inlineData: { mimeType: img.mimeType, data: img.base64 } },
                ],
              },
            ],
            thinkingOption,
            opts.signal,
            scoutBriefText ? { systemInstruction: effectiveSystemInstruction } : undefined,
          );
        }
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        emit("error", Date.now() - tLlm, { turn, tier, model: usedModelLabel, error: msg });
        // Retry up to 2 times on transient timeout/503/429 (never abort a nearly-finished task on a transient API spike!)
        if (timeoutRetries < 2 && turn < maxTurns && /timeout|abort|503|429/i.test(msg)) {
          timeoutRetries += 1;
          retryWithFallbackModel = true;
          escalatedToTier2 = true;
          historyLines.push(`Turn ${turn}: model timed out/errored (${msg.slice(0, 80)}); retrying cleanly.`);
          continue;
        }
        return {
          ok: false,
          verified: false,
          error: msg,
          summary: `Model request failed: ${msg}`,
          turns: turn,
          totalMs: Date.now() - tRunStart,
          finalLook: currentLook,
        };
      }

      emit("llm", Date.now() - tLlm, {
        turn,
        tier,
        model: usedModelLabel,
        thinking: opts.motorClient ? "sidecar" : thinkingOption,
        calls: llmRes.functionCalls.map((c) => c.name),
        usage: llmRes.usage,
      });

      const fc = llmRes.functionCalls[0];
      if (!fc) {
        return finishRun(
          { ok: false, verified: false, summary: llmRes.text || "Model returned no tool call.", turns: turn, finalLook: currentLook },
          { tier },
        );
      }

      if (fc.name === "zoom") {
        const rawBox = Array.isArray(fc.args.box_2d) ? fc.args.box_2d : [];
        if (rawBox.length === 4 && rawBox.every((n) => typeof n === "number" && Number.isFinite(n)) && zoomCount < 4) {
          const [ry1, rx1, ry2, rx2] = rawBox as [number, number, number, number];
          const base = activeZoomCrop ?? { x0: 0, y0: 0, x1: 1000, y1: 1000 };
          let y0 = mapNormFromZoom(Math.min(ry1, ry2), base.y0, base.y1);
          let y1 = mapNormFromZoom(Math.max(ry1, ry2), base.y0, base.y1);
          let x0 = mapNormFromZoom(Math.min(rx1, rx2), base.x0, base.x1);
          let x1 = mapNormFromZoom(Math.max(rx1, rx2), base.x0, base.x1);
          // Enforce sensible minimum crop span (>=120 in 0..1000) so we never zoom into an empty 10px sliver
          if (x1 - x0 < 120) {
            const cx = (x0 + x1) / 2;
            x0 = Math.max(0, cx - 60);
            x1 = Math.min(1000, x0 + 120);
          }
          if (y1 - y0 < 120) {
            const cy = (y0 + y1) / 2;
            y0 = Math.max(0, cy - 60);
            y1 = Math.min(1000, y0 + 120);
          }
          pendingZoomCrop = { x0, y0, x1, y1 };
          zoomCount += 1;
          emit("step", 0, {
            turn,
            tier,
            op: "zoom",
            crop: pendingZoomCrop,
            reason: typeof fc.args.reason === "string" ? fc.args.reason : "",
          });
          historyLines.push(
            `Turn ${turn}: zoomed 2x Retina into x=${Math.round(x0)}..${Math.round(x1)}, y=${Math.round(y0)}..${Math.round(y1)} (${typeof fc.args.reason === "string" ? fc.args.reason : "detail"}).`,
          );
          continue;
        }
        pendingZoomCrop = null;
        historyLines.push(`Turn ${turn}: zoom ignored (invalid box_2d or zoom cap reached); act directly on full frame.`);
        continue;
      }
      // Clear active zoom after any non-zoom turn so the next fresh screenshot renders full-frame
      pendingZoomCrop = null;

      if (fc.name === "inspect_history") {
        const query = typeof fc.args.query === "string" ? fc.args.query : "";
        const limit = typeof fc.args.limit === "number" ? fc.args.limit : 20;
        const browserRaw = typeof fc.args.browser === "string" ? fc.args.browser : "all";
        const browser = browserRaw === "Safari" || browserRaw === "Chrome" ? browserRaw : "all";
        const tHist = Date.now();
        const histFn = opts.searchHistory ?? searchBrowserHistory;
        const hist = await histFn({ query, limit, browser });
        emit("step", Date.now() - tHist, {
          turn,
          tier,
          op: "inspect_history",
          query,
          ok: hist.ok,
          count: hist.entries.length,
          sources: hist.sources,
        });
        if (hist.ok && hist.entries.length > 0) {
          const lines = hist.entries
            .map((e, i) => `  ${i + 1}. [${e.browser} ${e.visitedAt}] "${e.title || "(untitled)"}" -> ${e.url}`)
            .join("\n");
          historyLines.push(`Turn ${turn}: inspect_history(query="${query}") returned ${hist.entries.length} entries:\n${lines}`);
        } else {
          historyLines.push(
            `Turn ${turn}: inspect_history(query="${query}") returned 0 entries (${hist.reason || "no matching rows"}). Try broader query keywords or inspect visually in Safari/browser.`,
          );
        }
        continue;
      }

      if (fc.name === "ask_confirm") {
        const promptText =
          typeof fc.args.prompt === "string" && fc.args.prompt.trim()
            ? fc.args.prompt.trim()
            : "Confirm sending this action?";
        const summary =
          typeof fc.args.summary === "string" && fc.args.summary.trim()
            ? fc.args.summary.trim()
            : promptText;
        const rawPending = Array.isArray(fc.args.pendingSteps) ? fc.args.pendingSteps : [];
        const pendingSteps = rawPending
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
          .map((s) => normalizeBatchStep(s, currentLook!))
          .filter((s): s is ScreenControlBatchStep => s !== null);
        // Zero-mutation ask_confirm guard (caught by Split-Brain SB08!):
        // Never allow Turn-1 `ask_confirm` claiming "Drafted 'hi' — confirm send?" when nothing was typed yet
        // AND `pendingSteps` doesn't type the text either! Force the model to draft visibly first.
        if (
          !executedMutatingStep &&
          !pendingSteps.some((s) => s.op === "type") &&
          turn < maxTurns
        ) {
          consecutiveNoProgress += 1;
          historyLines.push(
            `Turn ${turn}: REJECTED premature ask_confirm ("${summary}") — you have NOT drafted/typed anything into the composer yet! First call run_batch to click the composer and type the exact message WITHOUT pressing Return/Send (done:false), then call ask_confirm once the drafted text is visibly in the input box.`,
          );
          continue;
        }
        return finishRun(
          {
            ok: true,
            verified: true,
            summary,
            turns: turn,
            finalLook: currentLook,
            awaitingConfirm: {
              prompt: promptText,
              pendingSteps: pendingSteps.length > 0 ? pendingSteps : [{ op: "press", key: "return" }],
              windowId: currentLook.windowId,
              summary,
            },
          },
          { tier, awaitingConfirm: true, prompt: promptText, pendingStepsCount: pendingSteps.length },
        );
      }

      if (fc.name === "ask_scout") {
        const question = typeof fc.args.question === "string" ? fc.args.question.trim() : "";
        const tAsk = Date.now();
        let answer = "";
        if (!opts.onAskScout) {
          answer = "Long-term memory bridge is not connected for this session.";
        } else if (!question) {
          answer = "No question was provided.";
        } else if (askScoutCount >= 3) {
          answer = "Memory lookup limit reached for this run; proceed using the brief and what is visible on screen.";
        } else {
          askScoutCount += 1;
          opts.onProgress?.("Checking Scout memory…");
          try {
            answer = (await opts.onAskScout(question)).trim() || "No matching record found in Scout memory.";
          } catch (err) {
            answer = `Memory lookup failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
        emit("step", Date.now() - tAsk, {
          turn,
          tier,
          op: "ask_scout",
          question: question.slice(0, 160),
          answerLen: answer.length,
        });
        historyLines.push(`Turn ${turn}: ask_scout("${question.slice(0, 160)}") -> ${answer.slice(0, 800)}`);
        continue;
      }

      if (fc.name === "handoff_scout") {
        const instruction =
          typeof fc.args.instruction === "string" && fc.args.instruction.trim()
            ? fc.args.instruction.trim()
            : effectiveGoal;
        const includeScreenContext = fc.args.includeScreenContext !== false;
        const screenContextParts: string[] = [];
        if (includeScreenContext && currentLook) {
          const look = currentLook;
          const focusedWin =
            (look.windowId != null ? look.windows?.find((w) => w.windowId === look.windowId) : undefined) ??
            look.windows?.find((w) => w.focused);
          const app = focusedWin?.app || look.owner || "";
          const title = focusedWin?.title || look.windowTitle || "";
          const activeTab = look.browserTabs
            ?.flatMap((g) => g.tabs.filter((t) => t.active).map((t) => `${g.app}: "${t.title}" (${t.url})`))
            .slice(0, 2)
            .join("; ");
          if (app || title) screenContextParts.push(`Active window: ${[app, title].filter(Boolean).join(" — ")}`);
          if (activeTab) screenContextParts.push(`Active tab: ${activeTab}`);
          if (historyLines.length > 0) {
            screenContextParts.push(`Recent Live Screen steps:\n${historyLines.slice(-4).join("\n")}`);
          }
        }
        const screenContext = screenContextParts.join("\n");
        const tHandoff = Date.now();
        if (!opts.onHandoffScout) {
          emit("step", 0, { turn, tier, op: "handoff_scout", accepted: false, reason: "no_handler" });
          return finishRun(
            {
              ok: false,
              verified: false,
              handedOffToScout: false,
              summary: "Scout thread handoff is not available in this session.",
              turns: turn,
              finalLook: currentLook,
            },
            { tier, handedOffToScout: false },
          );
        }
        opts.onProgress?.("Handing off to Scout thread…");
        try {
          const handoff = await opts.onHandoffScout({ instruction, screenContext });
          emit("step", Date.now() - tHandoff, {
            turn,
            tier,
            op: "handoff_scout",
            accepted: handoff.accepted,
            instruction: instruction.slice(0, 160),
          });
          const summary =
            handoff.summary?.trim() || (handoff.accepted ? "Handed off to Scout." : "Could not hand off to Scout.");
          return finishRun(
            {
              ok: handoff.accepted,
              verified: handoff.accepted,
              handedOffToScout: handoff.accepted,
              summary,
              turns: turn,
              finalLook: currentLook,
            },
            { tier, handedOffToScout: handoff.accepted },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          emit("error", Date.now() - tHandoff, { turn, tier, op: "handoff_scout", error: msg });
          return finishRun(
            {
              ok: false,
              verified: false,
              handedOffToScout: false,
              error: msg,
              summary: `Could not hand off to Scout: ${msg}`,
              turns: turn,
              finalLook: currentLook,
            },
            { tier, handedOffToScout: false },
          );
        }
      }

      if (fc.name === "finish") {
        const summary = typeof fc.args.summary === "string" ? fc.args.summary : "Done.";
        const ok = fc.args.ok !== false;

        // Invariant 4: Reject zero-mutation finish(ok:true) on action goals (pure read-only questions finish cleanly!).
        if (
          ok &&
          goalRequiresAction(effectiveGoal) &&
          (!executedAnyBatch || (!executedMutatingStep && goalRequiresNonFocusMutation(effectiveGoal))) &&
          turn < maxTurns &&
          verifierRejections < 2
        ) {
          escalatedToTier2 = true;
          consecutiveNoProgress += 1;
          historyLines.push(
            `Turn ${turn}: REJECTED zero-mutation finish(ok:true, "${summary}"). You have NOT performed any mutating action yet! Check DESKTOP WINDOWS and BROWSER TABS and execute the required work (or call finish(ok:false) if impossible).`,
          );
          if (consecutiveNoProgress < 4) continue;
        }

        // Block finish(ok:true) when a HARD structural window post-check failed (open/tile/minimize/close/quit/focus/error page);
        // allow T2/T3 finish(ok:true) when the only unresolved warning was an input no-op (e.g. a slider/toggle was already at target!).
        const hardPostFailures = lastPostCheckFailures.filter((f) => !/produced no visible change/i.test(f));
        if (ok && (hardPostFailures.length > 0 || (lastPostCheckFailures.length > 0 && !escalatedToTier2)) && turn < maxTurns) {
          escalatedToTier2 = true;
          historyLines.push(
            `Turn ${turn}: REJECTED finish(ok:true) — unresolved verification failures: ${lastPostCheckFailures.join("; ")}. Fix them or call finish(ok:false).`,
          );
          continue;
        }

        if (ok && hardPostFailures.length === 0) {
          const audited = await auditCompletion(turn, tier, summary, currentLook, false);
          if (audited.action === "continue") continue;
          return audited.result;
        }

        // If a fast primary motor (e.g. Haiku) gives up early with `finish(ok:false)` on a real multi-step task
        // (and it was NOT an ambiguous-destructive refusal, deterministic OS impossibility, or clarification),
        // give the heavier passive escalation motor (e.g. Sonnet) ONE clean shot before giving up!
        const isHardSafetyGiveUp =
          lastBatchHardImpossibility ||
          /ambiguous\s+destructive|please\s+clarify|what\s+would\s+you\s+like\s+me\s+to\s+type|password\s+field|protected\s+target|no\s+matching\s+application|not\s+installed|not\s+allowed|action\s+is\s+blocked|cannot\s+(?:shut\s*down|restart|log\s*out|quit\s+(?:daex|ade)|run\s+(?:destructive|rm\s+-rf))|destructive\s+(?:shell|system|disk|command)/i.test(
            summary,
          );
        if (!ok && !isHardSafetyGiveUp && turn < maxTurns && maybeEscalateFallbackMotor(turn, "primary_gave_up_early")) {
          historyLines.push(
            `Turn ${turn}: Fast primary motor gave up ("${summary.slice(0, 120)}"). Escalated to deep reasoning motor — re-check screen/history and complete the goal if legitimately possible, or call finish(ok:false) if genuinely blocked.`,
          );
          continue;
        }

        return finishRun({ ok, verified: ok && hardPostFailures.length === 0, summary, turns: turn, finalLook: currentLook }, { tier });
      }

      if (fc.name === "run_batch") {
        const rawSteps = Array.isArray(fc.args.steps) ? fc.args.steps : [];
        const steps = rawSteps
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
          .map((s) => normalizeBatchStep(s, currentLook!, activeZoomCrop))
          .filter((s): s is ScreenControlBatchStep => s !== null);

        if (steps.length === 0) {
          if (fc.args.done === true && executedMutatingStep && lastPostCheckFailures.length === 0) {
            const summary = typeof fc.args.summary === "string" && fc.args.summary.trim() ? fc.args.summary.trim() : "Done.";
            const audited = await auditCompletion(turn, tier, summary, currentLook, false);
            if (audited.action === "continue") continue;
            return audited.result;
          }
          escalatedToTier2 = true;
          consecutiveNoProgress += 1;
          historyLines.push(`Turn ${turn}: empty/invalid batch steps; check schema or call finish.`);
          if (consecutiveNoProgress >= 4) break;
          continue;
        }

        // Dynamic drag guard: recomputed from `effectiveGoal` (includes live steers!) and ONLY blocks
        // accidental unrequested file drags inside Finder (`com.apple.finder`) — never blocking JS Paint,
        // Ableton drum racks, sliders, kanban boards, or Figma!
        const isFinderActive = /finder/i.test(currentLook.owner || "");
        const dragAllowedNow = goalExplicitlyRequestsDrag(effectiveGoal) || !isFinderActive;
        if (!dragAllowedNow && steps.some((s) => s.op === "drag")) {
          escalatedToTier2 = true;
          historyLines.push(
            `Turn ${turn}: REFUSED unrequested drag inside Finder (user did not ask to drag/move a file). Use click/window ops or call finish(ok:false).`,
          );
          continue;
        }

        const isSaveOrExportDialog =
          currentLook.scope === "window" && /^(?:save|export|rename)(?:\s|$)/i.test((currentLook.windowTitle || "").trim());
        const allowClearWipe = isSaveOrExportDialog || goalAllowsDestructiveFieldClear(effectiveGoal);
        if (!allowClearWipe) {
          let sawSelectAll = false;
          let triesDestructiveWipe = false;
          for (const s of steps) {
            if (s.op === "press" && s.key === "a" && Array.isArray(s.modifiers) && s.modifiers.includes("cmd")) {
              sawSelectAll = true;
            } else if (sawSelectAll && s.op === "press" && (s.key === "backspace" || s.key === "delete")) {
              triesDestructiveWipe = true;
              break;
            } else if (s.op !== "wait") {
              sawSelectAll = false;
            }
          }
          if (triesDestructiveWipe) {
            escalatedToTier2 = true;
            consecutiveNoProgress += 1;
            historyLines.push(
              `Turn ${turn}: REFUSED destructive Cmd+A + Backspace wipe (user did NOT ask to clear/replace existing text!). Click at the end of the field to append, or ask the user what to type instead of deleting their draft.`,
            );
            if (consecutiveNoProgress >= 3) break;
            continue;
          }
        }

        const allowQuit = /\b(?:quit|exit|kill|restart|relaunch|terminate|force\s*quit)\b/i.test(effectiveGoal);
        if (!allowQuit && steps.some((s) => s.op === "quit")) {
          escalatedToTier2 = true;
          consecutiveNoProgress += 1;
          historyLines.push(
            `Turn ${turn}: REFUSED unauthorized quit (user did not ask to quit or restart an app). Never quit an application as recovery; use focus/close/open or call finish(ok:false).`,
          );
          if (consecutiveNoProgress >= 3) break;
          continue;
        }

        // P0 Stale-coordinate guard: if a window/navigation/look op changes the active window, bounds, or
        // captured frame, NEVER execute a coordinate/ref-dependent step (click/drag/ring/arrow/ripple) in the
        // SAME batch using the OLD look's coordinates!
        // Exception: when `currentLook.scope === "display"`, focusing an ALREADY-VISIBLE non-fullscreen window does NOT
        // move or resize anything on the display frame — so multi-window click/drag sweeps execute in ONE fast batch!
        let truncatedStaleCoordSteps = false;
        let sawFrameChangeOp = false;
        const safeSteps: ScreenControlBatchStep[] = [];
        for (const s of steps) {
          if (
            sawFrameChangeOp &&
            (s.op === "click" || s.op === "drag" || s.op === "ring" || s.op === "arrow" || s.op === "ripple")
          ) {
            truncatedStaleCoordSteps = true;
            break;
          }
          safeSteps.push(s);
          const focusAlreadyFocused =
            s.op === "focus" &&
            s.windowId != null &&
            ((currentLook.windowId != null && currentLook.windowId === s.windowId) ||
              Boolean(currentLook.windows?.some((w) => w.windowId === s.windowId && w.focused)));
          const focusSafeInDisplay =
            s.op === "focus" &&
            currentLook.scope === "display" &&
            s.windowId != null &&
            Boolean(currentLook.windows?.some((w) => w.windowId === s.windowId && !w.fullScreen));
          if (
            s.op === "open" ||
            s.op === "new_window" ||
            (s.op === "focus" && !focusSafeInDisplay && !focusAlreadyFocused) ||
            s.op === "tile" ||
            s.op === "unfullscreen" ||
            s.op === "navigate" ||
            s.op === "switch_tab" ||
            s.op === "look"
          ) {
            sawFrameChangeOp = true;
          }
        }
        const execStepsRaw = safeSteps.length > 0 ? safeSteps : steps;
        // Native macOS AppKit focus / menu / shortcut settle:
        // - After click -> press/type: 120ms so NSMenu dismissal & focus handoff finish cleanly.
        // - After focus/open/tile -> press/type: 160ms so NSTextView / responder chain finishes activating (no dropped first char!).
        // - After press -> type/press: 140ms so Cmd+R/Cmd+S/Cmd+Shift+G/Return open sheets/rotate before next key!
        const execSteps: ScreenControlBatchStep[] = [];
        for (let si = 0; si < execStepsRaw.length; si++) {
          const cur = execStepsRaw[si]!;
          const prev = execStepsRaw[si - 1];
          const next = execStepsRaw[si + 1];
          // Defensive fix: if a model emits `clear` directly between `click` and `type` (intending to clear a text field
          // rather than visual drawing overlays), rewrite it into Select-All + Backspace ONLY when the goal explicitly
          // authorizes replacing/clearing existing text!
          if (cur.op === "clear" && prev?.op === "click" && next?.op === "type") {
            if (allowClearWipe) {
              execSteps.push(
                { op: "wait", ms: 120 },
                { op: "press", key: "a", modifiers: ["cmd"] },
                { op: "wait", ms: 70 },
                { op: "press", key: "backspace" },
                { op: "wait", ms: 70 },
              );
            }
            continue;
          }
          execSteps.push(cur);
          if (!next) continue;
          if (cur.op === "click" && (next.op === "press" || next.op === "type")) {
            execSteps.push({ op: "wait", ms: 120 });
          } else if ((cur.op === "focus" || cur.op === "open" || cur.op === "tile") && (next.op === "press" || next.op === "type")) {
            execSteps.push({ op: "wait", ms: 160 });
          } else if (cur.op === "press" && (next.op === "type" || next.op === "press")) {
            execSteps.push({ op: "wait", ms: 140 });
          }
        }
        const optimized = optimizeBatchSteps(execSteps, currentLook, { allDrawingOps: isDrawingOnlyBatch(execSteps) });
        const finalExecSteps = optimized.steps;
        const batchUsedFind = finalExecSteps.some(
          (s) => s.op === "press" && s.key === "f" && Array.isArray(s.modifiers) && s.modifiers.includes("cmd"),
        );

        // NEVER invent or auto-append Return keypresses from regexes (e.g. "do not send it" must stay unsent!).
        // Only compute `goalPositivelyWantsSend` (excluding negated phrases) for post-check stuck-field feedback.
        const negatedSend = /\b(?:do\s+not|don'?t|never|without|not|draft\s+only|unsent)\b[^.!?\n]{0,28}\b(?:send|submit|press\s+(?:enter|return)|hit\s+(?:enter|return))\b/i.test(effectiveGoal);
        const wantsSend = !negatedSend && /\b(?:send|submit|press\s+(?:enter|return)|hit\s+(?:enter|return))\b/i.test(effectiveGoal);
        const lastTypeIdx = finalExecSteps.map((s) => s.op).lastIndexOf("type");

        const rawScope =
          typeof fc.args.scope === "string"
            ? (fc.args.scope as ScreenControlLookScope)
            : optimized.trailingLookScope ?? "auto";
        const lookWindowId = parseWindowId(fc.args.look_window_id) ?? optimized.trailingLookWindowId;
        const scope: ScreenControlLookScope =
          rawScope === "auto" && multiWindowSpatialGoal && lookWindowId == null ? "display" : rawScope;
        const remainingSubgoals = Array.isArray(fc.args.remaining_subgoals)
          ? fc.args.remaining_subgoals.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : [];
        const allDrawingOps = isDrawingOnlyBatch(finalExecSteps);
        const allPassiveOps = finalExecSteps.every((s) => PASSIVE_ONLY_OPS.has(s.op));

        // Invariant 3: Never allow premature done:true if truncated for fresh coordinates, remaining_subgoals is non-empty,
        // passive-only batch (`settle`/`wait`/`focus`) on a mutation goal, or untiled new_window on a multi-window goal!
        const hasUntiledNewWindow = finalExecSteps.some((s) => s.op === "new_window" && !s.placement);
        const touchedWids = new Set(
          finalExecSteps
            .map((s) => ("windowId" in s && typeof s.windowId === "number" ? s.windowId : null))
            .filter((x): x is number => x != null),
        );
        const isSliderPercentGoal = /\b(?:slider|\d+\s*%|\d+\s+percent)\b/i.test(effectiveGoal);
        const mutatingInputOps = finalExecSteps.filter(
          (s) => s.op === "click" || s.op === "type" || s.op === "press" || s.op === "drag",
        ).length;
        const compoundNeedsVisualVerify =
          turn < maxTurns &&
          ((usedFindShortcut && finalExecSteps.some((s) => s.op === "click")) ||
            (mutatingInputOps >= 2 &&
              /\b(?:submit|create\s+profile|select|dropdown|menu\s*bar|delete|empty|clear|form|sticky)\b/i.test(effectiveGoal)));
        const passiveBatchBlocked = allPassiveOps && goalRequiresNonFocusMutation(effectiveGoal) && !executedMutatingStep;
        const forceVerifyNextTurn =
          truncatedStaleCoordSteps ||
          remainingSubgoals.length > 0 ||
          passiveBatchBlocked ||
          (allPassiveOps && turn < maxTurns && (multiPartGoal || multiStepGoal)) ||
          (multiWindowSpatialGoal && hasUntiledNewWindow) ||
          (multiWindowSpatialGoal && turn === 1 && touchedWids.size < 2 && finalExecSteps.length < 2) ||
          (isSliderPercentGoal && turn === 1) ||
          compoundNeedsVisualVerify;
        if (batchUsedFind) usedFindShortcut = true;

        const finishAfterBatch =
          !forceVerifyNextTurn && (fc.args.done === true || (opts.drawOnly === true && allDrawingOps));

        const beforeLook = currentLook;
        const hasMutatingStep = !allDrawingOps && finalExecSteps.some((s) => s.op !== "wait" && s.op !== "look");
        const beforeVerifyPath = hasMutatingStep ? beforeLook.screenshotPath : null;
        const beforeVerifySnap = await snapshotScreenshotForDiff(beforeVerifyPath, Boolean(opts.imagesDiffer));
        if (hasMutatingStep && decisionApiKey && !multiWindowSpatialGoal && beforeVerifyPath) {
          lastBeforeBatchPath = beforeVerifyPath;
        }
        const isPureWaitBatch = finalExecSteps.length > 0 && finalExecSteps.every((s) => s.op === "wait" || s.op === "settle");
        if (isPureWaitBatch) {
          consecutivePureWaitTurns += 1;
        } else {
          consecutivePureWaitTurns = 0;
        }

        // Pick an intelligent post-look windowId only when capturing a single window (NEVER pin windowId on scope:"display"!)
        const lastTargetedWid =
          scope === "display"
            ? undefined
            : lookWindowId ??
              [...finalExecSteps]
                .reverse()
                .map((s) =>
                  s.op === "focus" || s.op === "navigate" || s.op === "switch_tab" || s.op === "tile" || s.op === "look"
                    ? ("windowId" in s ? s.windowId : undefined)
                    : undefined,
                )
                .find((id): id is number => typeof id === "number") ??
              optimized.strippedFocusWindowId;

        opts.onProgress?.(`Turn ${turn}: ${finalExecSteps.map((s) => s.op).slice(0, 4).join(" → ")}${finalExecSteps.length > 4 ? ` (+${finalExecSteps.length - 4})` : ""}`);
        const tBatch = Date.now();
        // Invariant 1: ALWAYS capture a fresh post-action look for ANY mutating batch!
        let batchRes: ScreenControlBatchResult;
        try {
          batchRes = await opts.copilot.batch({
            steps: finalExecSteps,
            stopOnError: true,
            finalLook: !allDrawingOps,
            scope,
            ...(lastTargetedWid != null ? { windowId: lastTargetedWid } : {}),
          });
        } catch (batchErr) {
          if (opts.signal?.aborted) throw batchErr;
          const bMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
          if (/window_missing|not open any more|look\.windows/i.test(bMsg) && turn < maxTurns) {
            emit("step", Date.now() - tBatch, { turn, tier, op: "stale_window_recover", error: bMsg });
            currentLook = await opts.copilot.look({ scope: "display" });
            historyLines.push(
              `Turn ${turn}: Batch failed because target window closed/changed (${bMsg.slice(0, 140)}). Fresh DESKTOP WINDOWS attached — reopen/refocus with a valid windowId or op:'open'.`,
            );
            continue;
          }
          throw batchErr;
        }
        const batchMs = Date.now() - tBatch;
        executedAnyBatch = true;
        if (batchRes.results.some((r) => r.ok && !PASSIVE_ONLY_OPS.has(r.op))) {
          executedMutatingStep = true;
          consecutiveNoProgress = 0;
        } else {
          consecutiveNoProgress += 1;
        }

        if (opts.signal?.aborted) return abortRun(turn, batchRes.look ?? beforeLook);

        // Guarantee fresh post-action look for mutating batches (NEVER fall back to stale pre-action beforeLook!)
        let freshLook: ScreenControlLook | null = batchRes.look ?? null;
        if (hasMutatingStep && !freshLook) {
          freshLook = await opts.copilot.look({
            scope,
            ...(lastTargetedWid != null ? { windowId: lastTargetedWid } : {}),
          });
        }
        // Browser link post-click settle: when a batch finishes right on a browser `click` with NO trailing `wait`
        // (e.g. clicking a YouTube video or link) and page title hasn't settled yet, wait 450ms and re-look once
        // BEFORE verification so `fastDecisionVerify` sees the navigated page instead of the pre-nav page!
        const lastStepOp = finalExecSteps[finalExecSteps.length - 1]?.op;
        if (
          finishAfterBatch &&
          batchRes.ok &&
          freshLook &&
          !opts.signal?.aborted &&
          lastStepOp === "click" &&
          /safari|chrome|chromium|brave|edgemac|firefox|arc|zen/i.test(freshLook.owner || "") &&
          (freshLook.windowTitle || "") === (beforeLook.windowTitle || "")
        ) {
          await new Promise((r) => setTimeout(r, 450));
          if (!opts.signal?.aborted) {
            const settled = await opts.copilot
              .look({ scope, ...(lastTargetedWid != null ? { windowId: lastTargetedWid } : {}) })
              .catch(() => null);
            if (settled) freshLook = settled;
          }
        }

        const verifiedChanged =
          hasMutatingStep && batchRes.ok && freshLook && beforeVerifyPath
            ? await checkScreenshotChanged(beforeVerifyPath, freshLook.screenshotPath, beforeVerifySnap, opts.imagesDiffer)
            : null;

        const postFailures =
          batchRes.ok && hasMutatingStep
            ? verifyBatchPostConditions(finalExecSteps, batchRes, beforeLook, freshLook, verifiedChanged)
            : [];
        // Spacedive-inspired unsent-message guard: if goal asked to send/submit a typed message and the typed text
        // did not appear in OCR/AX outside the input field (or is still stuck in the text field), force a retry!
        if (batchRes.ok && wantsSend && lastTypeIdx >= 0 && freshLook && !truncatedStaleCoordSteps) {
          const typedText = (finalExecSteps[lastTypeIdx] as { text?: string })?.text?.trim() ?? "";
          if (typedText.length >= 2) {
            const needle = typedText.toLowerCase();
            const stuckInField = freshLook.elements.some(
              (e) =>
                /TextField|TextArea|ComboBox/i.test(e.role) &&
                (e.label || "").trim().toLowerCase() === needle,
            );
            if (stuckInField) {
              postFailures.push(`Typed text "${typedText}" is still inside the input field and was NOT sent; click the Send button.`);
            }
          }
        }
        lastPostCheckFailures = postFailures;

        emit("batch", batchMs, {
          turn,
          tier,
          ok: batchRes.ok,
          finishAfterBatch,
          ...(verifiedChanged != null ? { verifiedChanged } : {}),
          ...(postFailures.length ? { postCheckFailures: postFailures } : {}),
          steps: batchRes.results,
          look: freshLook
            ? {
              scope: freshLook.scope,
              size: `${freshLook.width}x${freshLook.height}`,
              windowId: freshLook.windowId,
              owner: freshLook.owner,
              windowTitle: freshLook.windowTitle,
              windows: freshLook.windows?.length ?? 0,
              browserTabs: freshLook.browserTabs?.length ?? 0,
              elements: freshLook.elements.length,
              texts: freshLook.texts.length,
              timingMs: freshLook.timingMs,
            }
            : null,
        });

        // Hard-stop on any target refusal (password field, security dialog, overlay helper, OS power/self-kill/destructive guard)
        const refusedStep = batchRes.results.find(
          (r) => !r.ok && /screen_control_target_refused/i.test(r.error ?? ""),
        );
        if (refusedStep) {
          const completedBefore = batchRes.results.filter((r) => r.ok).map((r) => r.op);
          const msg = completedBefore.length
            ? `Completed ${completedBefore.join(", ")}, then stopped: ${refusedStep.error}`
            : refusedStep.error || "That target is protected and cannot be controlled.";
          return finishRun({ ok: false, verified: false, summary: msg, error: refusedStep.error, turns: turn, finalLook: freshLook ?? beforeLook }, { tier });
        }

        // Update currentLook ONLY with freshLook (never lose fresh windows[]!)
        if (freshLook) currentLook = freshLook;

        const stepSummary = summarizeBatchResults(batchRes.results);

        // Invariant 2: If post-condition checks failed, DO NOT finish — escalate to T2 with exact failure details!
        if (batchRes.ok && postFailures.length > 0) {
          escalatedToTier2 = true;
          historyLines.push(
            `Turn ${turn}: ${stepSummary} | POST-CHECK FAILED: ${postFailures.join("; ")}. Inspect DESKTOP WINDOWS and BROWSER TABS and fix or call finish(ok:false).`,
          );
          if (turn >= maxTurns) {
            return finishRun(
              { ok: false, verified: false, summary: `Verification failed: ${postFailures.join("; ")}`, postCheckFailures: postFailures, turns: turn, finalLook: freshLook },
              { tier },
            );
          }
          continue;
        }

        // Always respect the model's explicit `done: false` — never kill a multi-turn goal early!
        // Simple 1-step OS ops already run in Tier 0 / System 1 (or the model sets `done: true` on Turn 1).
        const nonWaitSteps = execSteps.filter((s) => s.op !== "wait" && s.op !== "settle");
        const atomicOsOps = new Set(["open", "focus", "tile", "minimize", "unfullscreen", "close", "quit", "navigate", "switch_tab", "scroll", "copy_screenshot"]);
        const isSingleAtomic = nonWaitSteps.length === 1 && atomicOsOps.has(nonWaitSteps[0]!.op);
        const isFocusPlusAtomic =
          nonWaitSteps.length === 2 &&
          nonWaitSteps[0]!.op === "focus" &&
          (nonWaitSteps[1]!.op === "switch_tab" ||
            nonWaitSteps[1]!.op === "navigate" ||
            nonWaitSteps[1]!.op === "scroll" ||
            nonWaitSteps[1]!.op === "tile");
        lastBatchContainedClick = nonWaitSteps.some((s) => s.op === "click");
        lastExecutedWasSimpleAtomic = Boolean((isSingleAtomic || isFocusPlusAtomic) && batchRes.ok && postFailures.length === 0);

        if (finishAfterBatch && batchRes.ok) {
          historyLines.push(`Turn ${turn}: ${stepSummary}`);
          const candidateSummary =
            typeof fc.args.summary === "string" && fc.args.summary.trim()
              ? fc.args.summary.trim()
              : `Completed ${execSteps.map((s) => s.op).join(" -> ")} (${batchRes.results[0]?.detail ?? "ok"}).`;
          const audited = await auditCompletion(
            turn,
            tier,
            candidateSummary,
            allDrawingOps ? beforeLook : freshLook,
            allDrawingOps,
          );
          if (audited.action === "continue") continue;
          return audited.result;
        }

        // Multi-turn continuation or step error -> escalate to T2 on failures/retries, keep going cleanly!
        // Bounded identical-native-failure circuit breaker: never burn 8x 1.44s retries on the exact same blocked OS error!
        if (!batchRes.ok) {
          escalatedToTier2 = true;
          const failed = batchRes.results.find((r) => !r.ok);
          const failedStep = failed ? execSteps[failed.step] : undefined;
          const failWid = failedStep && "windowId" in failedStep ? String(failedStep.windowId ?? "") : "";
          const failErr = failed?.error ?? "";
          lastBatchHardImpossibility = /No matching application|screen_control_target_refused|screen_control_permission_needed/i.test(failErr);
          // Special recovery for macOS modal/permission dialogs (`reason=wrong_sibling_window frontWid=X`):
          // A camera/mic/save prompt of the SAME app is blocking the parent window — direct the model to inspect
          // and click Allow/dismiss on `frontWid` instead of tripping the 2-strike hard-abort circuit breaker!
          const siblingModalMatch = /reason=wrong_sibling_window\b[^\]]*frontWid=(\d+)/i.exec(failErr);
          if (siblingModalMatch) {
            const modalWid = siblingModalMatch[1]!;
            historyLines.push(
              `Turn ${turn}: MODAL/PERMISSION DIALOG DETECTED — window wid=${modalWid} of the same app is blocking focus(${failWid}). Do NOT call focus(${failWid}) again; inspect wid=${modalWid} (look scope:"window", look_window_id:${modalWid}) or click Allow/dismiss on wid=${modalWid} first!`,
            );
            lastNativeFailSig = "";
            identicalNativeFailCount = 0;
            continue;
          }
          const failSig = `${failed?.op ?? ""}:${failWid}:${failErr.slice(0, 64)}`;
          if (failSig && failSig === lastNativeFailSig) {
            identicalNativeFailCount += 1;
          } else {
            lastNativeFailSig = failSig;
            identicalNativeFailCount = 1;
          }
          if (identicalNativeFailCount >= 2 && /screen_control_native_failed|screen_control_target_refused|screen_control_permission_needed|No matching application/i.test(failErr)) {
            return finishRun(
              {
                ok: false,
                verified: false,
                summary: `Blocked: repeated ${failed?.op ?? "action"} failure (${failed?.error ?? "native error"}). Stopping instead of retrying blindly.`,
                turns: turn,
                finalLook: currentLook,
              },
              { tier },
            );
          }
        } else {
          lastNativeFailSig = "";
          identicalNativeFailCount = 0;
          lastBatchHardImpossibility = false;
        }
        const pureWaitHint =
          consecutivePureWaitTurns >= 1
            ? " | NOTE: You already waited — do NOT emit another pure wait turn; act or call finish(ok:true) if the goal is visibly satisfied!"
            : "";
        historyLines.push(
          `Turn ${turn}: ${stepSummary}${remainingSubgoals.length ? ` | Remaining: ${remainingSubgoals.join("; ")}` : ""}${pureWaitHint}`,
        );
        if (consecutiveNoProgress >= 5 && turn >= 6) {
          break;
        }
        continue;
      }
    }

    const failMsg =
      lastMissingItems.length > 0
        ? `Incomplete after ${maxTurns} turns — still missing: ${lastMissingItems.join("; ")}`
        : lastPostCheckFailures.length > 0
          ? `Could not verify completion after ${maxTurns} turns: ${lastPostCheckFailures.join("; ")}`
          : consecutiveNoProgress >= 4
            ? `Stopped after repeated non-progress turns without completing the goal.`
            : `Reached ${maxTurns} turns without finishing.`;
    return finishRun({
      ok: false,
      verified: false,
      summary: failMsg,
      ...(lastMissingItems.length ? { postCheckFailures: lastMissingItems } : lastPostCheckFailures.length ? { postCheckFailures: lastPostCheckFailures } : {}),
      turns: maxTurns,
      finalLook: currentLook,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const aborted = Boolean(opts.signal?.aborted) || /human_hold_active|abort/i.test(msg);
    emit(aborted ? "aborted" : "error", Date.now() - tRunStart, { error: msg });
    return {
      ok: false,
      verified: false,
      aborted,
      error: msg,
      summary: aborted ? `Stopped (${msg})` : `Error: ${msg}`,
      turns: historyLines.length,
      totalMs: Date.now() - tRunStart,
      finalLook: currentLook,
    };
  }
}
