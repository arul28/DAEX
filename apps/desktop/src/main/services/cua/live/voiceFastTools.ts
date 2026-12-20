import { access, readFile } from "node:fs/promises";
import type {
  ScreenControlBatchStep,
  ScreenControlLook,
  ScreenControlWindowArgs,
  ScreenControlWindowOp,
} from "../../../../shared/types/cuaScreenControl";

type WindowPlacement = NonNullable<ScreenControlWindowArgs["placement"]>;
import {
  formatBrowserTabsSummary,
  formatWindowsSummary,
  normalizeKeyName,
  normalizeModifiers,
  parseWindowId,
  verifyBatchPostConditions,
  type FastCuaScreenControlAdapter,
} from "./fastCuaLoop";
import { resolveSemanticTarget } from "./semanticResolver";

export const VOICE_FAST_SYSTEM_PROMPT = [
  "You are DAEX Live, a brief, fast macOS voice router with direct native tools and a full visual/multi-step executor (`do_on_screen`).",
  "Pick the fastest SAFE tool for the user's request:",
  "- `window_action`: ONLY for a single straightforward app/window op (open, focus, tile, minimize, unfullscreen, new_window, close, quit). Pass the exact `windowId` from WINDOWS_NOW when disambiguating multiple windows (e.g. left vs right Safari).",
  "- `navigate_window`: ONLY for navigating a single browser window to a specific website/URL (pass `windowId` when the user names left/right/a specific window, and `newTab: true` when the user asks for a new tab).",
  "- `quick_act`: ONLY for a single obvious labeled UI click (`op='click', target='exact visible label'` — NEVER coordinates, NEVER unlabeled icons or spatial positions), typing into the focused field (`op='type'`), a single key/shortcut (`op='press'`), or scrolling (`op='scroll'`).",
  "- `do_on_screen`: MUST use for ANY unlabeled icon or spatial description ('share button in the bottom right', 'gear icon', 'third thumbnail'), ANY drag/slider/canvas/drawing, ANY multi-step or multi-window or multi-tab compound request ('open four Safari windows...', 'in each window open a new tab...', 'open Mail and click Compose', 'type X in chat and send it'), ANY highlight/circle (`drawOnly=true`), or ANY correction/retry/mid-task adjustment. NEVER call `window_action`, `navigate_window`, or `quick_act` as step 1 of a multi-step request — hand the entire multi-step request to `do_on_screen` in ONE single call!",
  "- `clear_overlays`: remove drawn rings/boxes/arrows. `stop_screen`: immediately abort active screen control. `look_at_screen`: inspect the screen to answer a purely visual question without acting.",
  "CRITICAL DISCIPLINE:",
  "- Unclear / 1-word ambient noise (e.g. 'fire', 'uh', garbled fragment): NEVER guess or open a random app! Ask briefly what they meant WITHOUT calling any tool.",
  "- Shock, frustration, or stop cues ('no!', 'why did you do that?', 'what the fuck', 'stop', 'hold on', 'cancel'): NEVER fire `do_on_screen`! Call `stop_screen` if an action is running, apologize briefly, and WAIT for the user to tell you what to do next.",
  "- Call `do_on_screen` AT MOST ONCE per user request; never emit a second rephrased `do_on_screen` or auto-retry loops on `ok=false` native/app errors — report the failure honestly in one sentence and wait for the user to ask you to retry.",
  "- While a background task runs, say at most two words ('On it.') or stay silent, and NEVER claim it is done before `[SCREEN_TASK_RESULT]` arrives.",
  "- You CANNOT steer, adjust, or fix anything by talking alone! When the user explicitly asks to correct/adjust an action ('put it in a new tab', 'keep the articles open', 'try again'), call `do_on_screen` ONCE with the corrected goal — NEVER promise to fix something without calling the tool.",
  "- When `[SCREEN_TASK_RESULT]` arrives, cross-check `ok`, `verified`, `WINDOWS_NOW`, `BROWSER_TABS_NOW`, `postCheckFailures`, AND the attached screenshot against the user's goal. Never claim success when `ok=false`, `verified=false`, or when your own eyes see something missing. Never speak internal reasoning or tool names aloud.",
].join("\n");

export const VOICE_FAST_TOOLS = [
  {
    type: "function",
    name: "window_action",
    description:
      "Fast (<500ms) single macOS app/window action: open, focus, tile, minimize, unfullscreen, new_window, close, or quit. Pass exact `windowId` from WINDOWS_NOW when multiple windows exist.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["open", "focus", "tile", "minimize", "unfullscreen", "new_window", "close", "quit"],
        },
        app: { type: "string", description: "macOS app name (e.g. Safari, Mail, Notes, DAEX)." },
        windowId: { type: "integer", description: "Exact wid from WINDOWS_NOW when targeting a specific window." },
        placement: {
          type: "string",
          enum: [
            "left",
            "right",
            "top",
            "bottom",
            "full",
            "center",
            "top_left",
            "top_right",
            "bottom_left",
            "bottom_right",
            "left_third",
            "center_third",
            "right_third",
            "left_two_thirds",
            "right_two_thirds",
          ],
        },
      },
      required: ["action"],
    },
  },
  {
    type: "function",
    name: "navigate_window",
    description:
      "Fast direct browser navigation for a single window (pass `windowId` from WINDOWS_NOW when targeting left/right Safari).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Full URL or domain (e.g. https://news.ycombinator.com, https://www.pnc.com)." },
        app: { type: "string", description: "Optional browser app name (e.g. Safari)." },
        windowId: { type: "integer", description: "Optional exact wid from WINDOWS_NOW." },
        newTab: { type: "boolean", description: "Set true to open URL in a new tab without overwriting the current tab." },
      },
      required: ["url"],
    },
  },
  {
    type: "function",
    name: "quick_act",
    description:
      "Fast (<400ms) single local action on the active window: click an exact unique text label (NEVER icons or spatial descriptions), type into focused field, press a key/shortcut, or scroll.",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["click", "double_click", "type", "press", "scroll"] },
        target: { type: "string", description: "Exact visible text label ONLY (no coordinates, no spatial icon descriptions)." },
        text: { type: "string", description: "Text to type for op='type'." },
        pressEnter: { type: "boolean", description: "Press Return after typing." },
        key: { type: "string", description: "Key name for op='press' (e.g. return, escape, tab, down, z)." },
        modifiers: { type: "array", items: { type: "string" }, description: "Modifiers: cmd, shift, option, control." },
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        windowId: { type: "integer" },
      },
      required: ["op"],
    },
  },
  {
    type: "function",
    name: "do_on_screen",
    description:
      "Non-blocking (<10ms): delegate icons/spatial clicks, drags/sliders, multi-step/multi-window goals, highlights (`drawOnly:true`), and retries to DAEX's desktop-aware visual executor.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "Complete plain-English goal verbatim (include what failed if retrying).",
        },
        drawOnly: {
          type: "boolean",
          description: "True only if the user asked to highlight/circle something without clicking.",
        },
      },
      required: ["goal"],
    },
  },
  {
    type: "function",
    name: "clear_overlays",
    description: "Instantly remove all screen overlays, rings, boxes, arrows, and drawings.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "stop_screen",
    description: "Immediately abort any running screen-control action and release mouse/keyboard control.",
    parameters: { type: "object", properties: {} },
  },
  {
    type: "function",
    name: "look_at_screen",
    description: "Take one crisp snapshot of the user's screen so you can answer a purely visual question without clicking.",
    parameters: { type: "object", properties: {} },
  },
];

const VALID_VOICE_PLACEMENTS = new Set<WindowPlacement>([
  "left", "right", "top", "bottom", "full", "center",
  "top-left", "top-right", "bottom-left", "bottom-right",
  "left-third", "center-third", "right-third", "left-two-thirds", "right-two-thirds",
]);

function normalizeVoicePlacement(raw: unknown): WindowPlacement | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/-half$/, "")
    .replace(/^middle-third$/, "center-third")
    .replace(/^maximize$/, "full");
  return VALID_VOICE_PLACEMENTS.has(cleaned as WindowPlacement) ? (cleaned as WindowPlacement) : undefined;
}

function formatWindowsAndTabs(look: ScreenControlLook | null | undefined): string {
  const tabsSummary = formatBrowserTabsSummary(look);
  return tabsSummary ? `${formatWindowsSummary(look)}\nBROWSER_TABS_NOW:\n${tabsSummary}` : formatWindowsSummary(look);
}

export type SpokenSiteCandidate = {
  label: string;
  url: string;
  newTab: boolean;
};

const EXPLICIT_DOMAIN_RE =
  /\b(?:https?:\/\/[a-z0-9.-]+(?:\/[^\s,;!?"')]+)?|(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/[^\s,;!?"')]+)?|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|dev|org|io|net|ai|app|co|gg|tv|me|so|edu|gov)(?:\/[^\s,;!?"')]+)?)\b/gi;

/**
 * Extracts ONLY explicit spoken URLs or domains (e.g. `https://...`, `yoinklabs.dev`, `news.ycombinator.com`).
 * Zero hardcoded website lookup tables — non-explicit sites are resolved dynamically via open tabs or `web_search`.
 */
export function extractSpokenSitesFromGoal(goal: string): SpokenSiteCandidate[] {
  const clean = String(goal || "").trim();
  if (!clean) return [];
  const wantsNewTab =
    /\b(?:(?:in|at|on|into|to)\s+(?:a\s+|the\s+)?(?:new|separate|fresh)\s+tab|open\s+(?:a\s+)?new\s+tab)\b/i.test(clean);
  const out: SpokenSiteCandidate[] = [];
  const seenUrls = new Set<string>();
  const add = (label: string, url: string) => {
    const key = url.replace(/\/+$/, "").toLowerCase();
    if (seenUrls.has(key) || out.length >= 3) return;
    seenUrls.add(key);
    out.push({ label, url, newTab: wantsNewTab });
  };

  for (const m of clean.matchAll(EXPLICIT_DOMAIN_RE)) {
    const raw = m[0]!.replace(/[.,!?;:]+$/, "");
    const norm = normalizeDirectUrl(raw);
    if (norm) add(raw, norm);
  }
  return out;
}

function hostMatchesSite(tabUrl: string, targetUrl: string): boolean {
  try {
    const a = new URL(tabUrl).hostname.replace(/^www\./, "").toLowerCase();
    const b = new URL(targetUrl).hostname.replace(/^www\./, "").toLowerCase();
    if (!a || !b) return false;
    if (a === b) return true;
    if ((a === "x.com" && b === "twitter.com") || (a === "twitter.com" && b === "x.com")) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Shared scroll wheel magnitude (in macOS CGEvent scroll lines) calibrated for Electron/Safari panes:
 *   - "a little / slightly / bit / nudge" -> 4 lines (fine adjustment, never overshoots a chat)
 *   - normal                              -> 8 lines (clean half-pane scroll)
 *   - "a lot / far / way down / pages"    -> 16 lines (fast jump)
 */
export function resolveScrollMagnitude(goalOrText?: string): number {
  const s = String(goalOrText || "");
  if (/\b(?:little|bit|slightly|tiny|small|nudge|touch)\b/i.test(s)) return 4;
  if (/\b(?:lot|far|way\s+(?:down|up|left|right)|much\s+more|pages?)\b/i.test(s)) return 16;
  return 8;
}

export function normalizeDirectUrl(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (/^(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/\S*)?$/i.test(trimmed)) return `http://${trimmed}`;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?$/i.test(trimmed)) return `https://${trimmed}`;
  return null;
}

export type DirectToolResult =
  | {
      handled: true;
      ok: boolean;
      verified: boolean;
      tier: "T0-WIN" | "T0-NAV" | "T0-SEM" | "T0-INPUT";
      ms: number;
      summary: string;
      finalLook: ScreenControlLook | null;
      windowsSummary: string;
      postCheckFailures?: string[];
    }
  | {
      handled: false;
      escalateGoal: string;
      reason: string;
      finalLook: ScreenControlLook | null;
      ms: number;
    };

async function getWarmOrFreshLook(
  copilot: FastCuaScreenControlAdapter,
  warmLook: ScreenControlLook | null | undefined,
  windowId?: number,
): Promise<ScreenControlLook> {
  if (warmLook && Array.isArray(warmLook.windows) && warmLook.screenshotPath) {
    const widMatch = windowId == null || warmLook.windowId === windowId;
    if (widMatch) {
      const ok = await access(warmLook.screenshotPath).then(() => true, () => false);
      if (ok) return warmLook;
    }
  }
  return await copilot.look({ scope: "auto", ...(windowId != null ? { windowId } : {}) });
}

/**
 * Executes a direct structured Voice tool (`window_action`, `navigate_window`, `quick_act`) locally with 0 LLM calls.
 * Whenever resolution is ambiguous/spatial or post-condition verification fails, returns `{ handled: false, escalateGoal }`
 * so the caller transparently hands off to `fastCuaLoop` (Tier 0.5 -> Tier 1) with zero user-facing errors.
 */
export async function executeDirectVoiceTool(opts: {
  name: "window_action" | "navigate_window" | "quick_act";
  args: Record<string, unknown>;
  copilot: FastCuaScreenControlAdapter;
  warmLook?: ScreenControlLook | null;
  imagesDiffer?: (beforePath: string, afterPath: string, beforeBytes?: Buffer) => Promise<boolean>;
}): Promise<DirectToolResult> {
  const t0 = Date.now();
  const { name, args, copilot } = opts;

  if (name === "window_action") {
    const action = typeof args.action === "string" ? (args.action.trim() as ScreenControlWindowOp) : ("" as ScreenControlWindowOp);
    const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
    const windowId = parseWindowId(args.windowId);
    const placement = normalizeVoicePlacement(args.placement);
    const validActions = new Set<ScreenControlWindowOp>(["open", "focus", "tile", "minimize", "unfullscreen", "new_window", "close", "quit"]);
    if (!validActions.has(action) || (!app && windowId == null) || (action === "tile" && !placement)) {
      return {
        handled: false,
        escalateGoal: `${action || "manage"} ${app || `window ${windowId ?? ""}`} ${placement || ""}`.trim(),
        reason: "invalid_window_action_args",
        finalLook: opts.warmLook ?? null,
        ms: Date.now() - t0,
      };
    }

    const beforeLook = await getWarmOrFreshLook(copilot, opts.warmLook);
    const step: ScreenControlBatchStep = {
      op: action,
      ...(app ? { app } : {}),
      ...(windowId != null ? { windowId } : {}),
      ...(placement ? { placement } : {}),
    };
    const batchRes = await copilot.batch({
      steps: [step],
      stopOnError: true,
      finalLook: true,
      scope: "auto",
      ...(windowId != null && action !== "close" && action !== "minimize" && action !== "quit" ? { windowId } : {}),
    });
    const freshLook = batchRes.look ?? null;
    const postFailures = batchRes.ok
      ? verifyBatchPostConditions([step], batchRes, beforeLook, freshLook, true)
      : [batchRes.results[0]?.error || "window_action_failed"];

    if (batchRes.ok && postFailures.length === 0) {
      const targetDesc = app || `window ${windowId}`;
      const detail = batchRes.results[0]?.detail || `${action} ${targetDesc}${placement ? ` (${placement})` : ""}`;
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-WIN",
        ms: Date.now() - t0,
        summary: `${action[0]!.toUpperCase()}${action.slice(1).replace("_", " ")} ${targetDesc}${placement ? ` to ${placement}` : ""} (${detail}).`,
        finalLook: freshLook,
        windowsSummary: formatWindowsSummary(freshLook),
      };
    }

    // Hard refusal (password manager / security prompt) -> report honestly, do NOT escalate!
    const errText = batchRes.results[0]?.error ?? "";
    if (/screen_control_target_refused|password|security|reserved/i.test(errText)) {
      return {
        handled: true,
        ok: false,
        verified: false,
        tier: "T0-WIN",
        ms: Date.now() - t0,
        summary: errText,
        finalLook: freshLook ?? beforeLook,
        windowsSummary: formatWindowsSummary(freshLook ?? beforeLook),
        postCheckFailures: [errText],
      };
    }

    return {
      handled: false,
      escalateGoal: `${action.replace("_", " ")} ${app || `window ${windowId}`}${placement ? ` to ${placement}` : ""}`,
      reason: postFailures.join("; "),
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  if (name === "navigate_window") {
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    const url = normalizeDirectUrl(rawUrl);
    const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
    const windowId = parseWindowId(args.windowId);
    const newTab = args.newTab === true;
    if (!url) {
      return {
        handled: false,
        escalateGoal: `Navigate ${app || "the browser"} to ${rawUrl}${newTab ? " in a new tab" : ""}`.trim(),
        reason: "non_url_target",
        finalLook: opts.warmLook ?? null,
        ms: Date.now() - t0,
      };
    }

    const beforeLook = await getWarmOrFreshLook(copilot, opts.warmLook, windowId);
    // Exact-host tab reuse (Benson-style): when !newTab and the target URL is a bare site root (e.g. https://x.com)
    // that is ALREADY open in an existing browser tab, switch to that tab in ~150ms instead of reloading!
    const targetParsed = (() => {
      try {
        return new URL(url);
      } catch {
        return null;
      }
    })();
    const isBareRootNav = Boolean(targetParsed && (!targetParsed.pathname || targetParsed.pathname === "/") && !targetParsed.search);
    if (!newTab && isBareRootNav && Array.isArray(beforeLook.browserTabs) && beforeLook.browserTabs.length > 0) {
      let existingTab: { index: number; title: string; url: string; windowId: number; app: string } | null = null;
      for (const bw of beforeLook.browserTabs) {
        if (windowId != null && bw.windowId !== windowId) continue;
        const found = (bw.tabs ?? []).find((t) => typeof t.url === "string" && hostMatchesSite(t.url, url));
        if (found) {
          existingTab = { index: found.index, title: found.title, url: found.url, windowId: bw.windowId, app: bw.app };
          break;
        }
      }
      if (existingTab) {
        const targetWid = windowId ?? existingTab.windowId;
        const switchSteps: ScreenControlBatchStep[] = [];
        if (targetWid != null) switchSteps.push({ op: "focus", windowId: targetWid });
        switchSteps.push({
          op: "switch_tab",
          index: existingTab.index,
          ...(targetWid != null ? { windowId: targetWid } : app ? { app } : { app: existingTab.app }),
        });
        const switchRes = await copilot.batch({
          steps: switchSteps,
          stopOnError: true,
          finalLook: true,
          scope: "auto",
          ...(targetWid != null ? { windowId: targetWid } : {}),
        });
        if (switchRes.ok) {
          const freshLook = switchRes.look ?? beforeLook;
          return {
            handled: true,
            ok: true,
            verified: true,
            tier: "T0-NAV",
            ms: Date.now() - t0,
            summary: `Switched to existing tab #${existingTab.index} (${existingTab.title || url}).`,
            finalLook: freshLook,
            windowsSummary: formatWindowsAndTabs(freshLook),
          };
        }
      }
    }

    const step: ScreenControlBatchStep = {
      op: "navigate",
      url,
      ...(app ? { app } : {}),
      ...(windowId != null ? { windowId } : {}),
      ...(newTab ? { newTab: true } : {}),
    };
    const batchRes = await copilot.batch({
      steps: [step],
      stopOnError: true,
      finalLook: true,
      scope: "auto",
      ...(windowId != null ? { windowId } : {}),
    });
    const freshLook = batchRes.look ?? null;
    const postFailures = batchRes.ok
      ? verifyBatchPostConditions([step], batchRes, beforeLook, freshLook, true)
      : [batchRes.results[0]?.error || "navigate_failed"];
    if (batchRes.ok && postFailures.length === 0) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-NAV",
        ms: Date.now() - t0,
        summary: `Navigated${newTab ? " (new tab)" : ""} to ${url}${freshLook?.windowTitle ? ` ("${freshLook.windowTitle.slice(0, 48)}")` : ""}.`,
        finalLook: freshLook,
        windowsSummary: formatWindowsAndTabs(freshLook),
      };
    }
    return {
      handled: false,
      escalateGoal: `Navigate ${app || (windowId != null ? `window ${windowId}` : "the browser")} to ${url}${newTab ? " in a new tab" : ""} (previous attempt failed: ${postFailures.join("; ")})`,
      reason: postFailures.join("; "),
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  // quick_act: click / double_click / switch_tab / ring / type / press / scroll
  const op = typeof args.op === "string" ? args.op.trim() : "";
  const windowId = parseWindowId(args.windowId);
  const beforeLook = await getWarmOrFreshLook(copilot, opts.warmLook, windowId);

  if (op === "switch_tab") {
    const rawIdx = typeof args.index === "number" ? args.index : Number(args.index);
    const index = Number.isInteger(rawIdx) && rawIdx >= 1 ? rawIdx : 0;
    const app = typeof args.app === "string" && args.app.trim() ? args.app.trim() : undefined;
    if (index < 1) {
      return { handled: false, escalateGoal: "Switch browser tab", reason: "invalid_tab_index", finalLook: beforeLook, ms: Date.now() - t0 };
    }
    const steps: ScreenControlBatchStep[] = [];
    if (windowId != null) steps.push({ op: "focus", windowId });
    steps.push({ op: "switch_tab", index, ...(windowId != null ? { windowId } : app ? { app } : {}) });
    const batchRes = await copilot.batch({
      steps,
      stopOnError: true,
      finalLook: true,
      scope: "auto",
      ...(windowId != null ? { windowId } : {}),
    });
    const freshLook = batchRes.look ?? null;
    if (batchRes.ok) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-NAV",
        ms: Date.now() - t0,
        summary: `Switched to tab #${index}${freshLook?.windowTitle ? ` ("${freshLook.windowTitle.slice(0, 48)}")` : ""}.`,
        finalLook: freshLook,
        windowsSummary: formatWindowsAndTabs(freshLook),
      };
    }
    return {
      handled: false,
      escalateGoal: `Switch to browser tab #${index}`,
      reason: batchRes.results.find((r) => !r.ok)?.error || "switch_tab_failed",
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  if (op === "ring") {
    const refIdx = typeof args.ref === "number" && Number.isInteger(args.ref) && args.ref >= 0 ? args.ref : undefined;
    const px = typeof args.x === "number" && Number.isFinite(args.x) ? Math.round(args.x) : undefined;
    const py = typeof args.y === "number" && Number.isFinite(args.y) ? Math.round(args.y) : undefined;
    const pw = typeof args.width === "number" && Number.isFinite(args.width) ? Math.max(20, Math.round(args.width)) : undefined;
    const ph = typeof args.height === "number" && Number.isFinite(args.height) ? Math.max(20, Math.round(args.height)) : undefined;
    const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : undefined;
    const target = refIdx != null ? { ref: refIdx } : px != null && py != null ? { x: px, y: py } : null;
    if (!target) {
      return { handled: false, escalateGoal: `Highlight ${label || "target"}`, reason: "missing_ring_target", finalLook: beforeLook, ms: Date.now() - t0 };
    }
    const step: ScreenControlBatchStep = {
      op: "ring",
      target: target as never,
      ...(pw != null ? { width: pw } : {}),
      ...(ph != null ? { height: ph } : {}),
      ...(label ? { label } : {}),
    };
    const batchRes = await copilot.batch({
      steps: [step],
      stopOnError: true,
      finalLook: false,
      scope: beforeLook.scope ?? "auto",
      ...(beforeLook.windowId != null ? { windowId: beforeLook.windowId } : {}),
    });
    if (batchRes.ok) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-SEM",
        ms: Date.now() - t0,
        summary: `Highlighted ${label ? `"${label}"` : "target"}.`,
        finalLook: beforeLook,
        windowsSummary: formatWindowsSummary(beforeLook),
      };
    }
    return {
      handled: false,
      escalateGoal: `Put a highlight ring around ${label || "target"}`,
      reason: batchRes.results[0]?.error || "ring_failed",
      finalLook: beforeLook,
      ms: Date.now() - t0,
    };
  }

  if (op === "click" || op === "double_click") {
    const refIdx = typeof args.ref === "number" && Number.isInteger(args.ref) && args.ref >= 0 ? args.ref : undefined;
    const px = typeof args.x === "number" && Number.isFinite(args.x) ? Math.round(args.x) : undefined;
    const py = typeof args.y === "number" && Number.isFinite(args.y) ? Math.round(args.y) : undefined;
    const targetText = typeof args.target === "string" ? args.target.trim() : "";
    let clickTarget: { ref: number } | { x: number; y: number } | null = null;
    let matchedLabel = targetText;
    let via = "system1";
    if (refIdx != null) {
      clickTarget = { ref: refIdx };
      matchedLabel = matchedLabel || beforeLook.elements[refIdx]?.label || `ref#${refIdx}`;
    } else if (px != null && py != null) {
      clickTarget = { x: px, y: py };
      matchedLabel = matchedLabel || `(${px},${py})`;
    } else {
      if (!targetText) {
        return { handled: false, escalateGoal: "Click target", reason: "missing_target", finalLook: beforeLook, ms: Date.now() - t0 };
      }
      const sem = resolveSemanticTarget(targetText, beforeLook);
      if (!sem.ok) {
        return {
          handled: false,
          escalateGoal: `${op === "double_click" ? "Double-click" : "Click"} ${targetText}`,
          reason: sem.reason,
          finalLook: beforeLook,
          ms: Date.now() - t0,
        };
      }
      clickTarget = sem.target;
      matchedLabel = sem.matchedLabel;
      via = sem.via;
    }
    const beforeBytes = await readFile(beforeLook.screenshotPath).catch(() => null);
    const step: ScreenControlBatchStep = {
      op: "click",
      target: clickTarget as never,
      ...(op === "double_click" ? { count: 2 } : {}),
    };
    const batchRes = await copilot.batch({
      steps: [step],
      stopOnError: true,
      finalLook: true,
      scope: beforeLook.scope ?? "auto",
      ...(beforeLook.windowId != null ? { windowId: beforeLook.windowId } : {}),
    });
    const freshLook = batchRes.look ?? null;
    let verifiedChanged: boolean | null = null;
    if (batchRes.ok && freshLook && opts.imagesDiffer) {
      verifiedChanged = await opts.imagesDiffer(beforeLook.screenshotPath, freshLook.screenshotPath, beforeBytes ?? undefined).catch(() => null);
    }
    const postFailures = batchRes.ok
      ? verifyBatchPostConditions([step], batchRes, beforeLook, freshLook, verifiedChanged)
      : [batchRes.results[0]?.error || "click_failed"];
    // Guard against live-video false positives (e.g. Restream Studio webcam changing pixels while a button click missed):
    // When clicking via System-1 pixel/OCR coordinates on a browser page, require at least ONE structural/text signal
    // (windowTitle, active tab URL, element count delta, or OCR text delta) to move — otherwise escalate to System-2!
    let liveVideoUnchanged = false;
    if (batchRes.ok && postFailures.length === 0 && via === "system1" && freshLook && beforeLook) {
      const sameTitle = (beforeLook.windowTitle || "") === (freshLook.windowTitle || "");
      const sameOwner = (beforeLook.owner || "") === (freshLook.owner || "");
      const beforeTexts = new Set(beforeLook.texts.map((t) => t.text.trim()).filter(Boolean));
      const afterTexts = new Set(freshLook.texts.map((t) => t.text.trim()).filter(Boolean));
      let addedOrRemoved = 0;
      for (const s of afterTexts) if (!beforeTexts.has(s)) addedOrRemoved += 1;
      for (const s of beforeTexts) if (!afterTexts.has(s)) addedOrRemoved += 1;
      const beforeElSig = beforeLook.elements.slice(0, 40).map((e) => `${e.role}:${e.label}`).join("|");
      const afterElSig = freshLook.elements.slice(0, 40).map((e) => `${e.role}:${e.label}`).join("|");
      const isLiveStreamingOrMediaPage = /restream|studio|stream|youtube|twitch|zoom|meet/i.test(
        `${beforeLook.windowTitle || ""} ${(beforeLook.browserTabs ?? []).flatMap((b) => b.tabs).map((t) => t.url).join(" ")}`,
      );
      if (isLiveStreamingOrMediaPage && sameTitle && sameOwner && addedOrRemoved === 0 && beforeElSig === afterElSig) {
        liveVideoUnchanged = true;
      }
    }
    if (batchRes.ok && postFailures.length === 0 && !liveVideoUnchanged) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-SEM",
        ms: Date.now() - t0,
        summary: `Clicked "${matchedLabel}" (${via}).`,
        finalLook: freshLook,
        windowsSummary: formatWindowsSummary(freshLook),
      };
    }
    return {
      handled: false,
      escalateGoal: `${op === "double_click" ? "Double-click" : "Click"} ${targetText || matchedLabel} (${liveVideoUnchanged ? "fast click produced no UI/text change on live video page" : `fast ${via} click did not visibly change the screen`})`,
      reason: liveVideoUnchanged ? "ui_state_unchanged_on_video_page" : postFailures.join("; ") || "no_visible_change",
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  if (op === "type") {
    const text = typeof args.text === "string" ? args.text : "";
    const pressEnter = args.pressEnter === true;
    const targetText = typeof args.target === "string" && args.target.trim() ? args.target.trim() : "";
    if (!text) {
      return { handled: false, escalateGoal: "Type text", reason: "empty_text", finalLook: beforeLook, ms: Date.now() - t0 };
    }
    const steps: ScreenControlBatchStep[] = [];
    if (targetText) {
      const sem = resolveSemanticTarget(targetText, beforeLook);
      if (!sem.ok) {
        return {
          handled: false,
          escalateGoal: `Click ${targetText}, type "${text}"${pressEnter ? " and press Enter" : ""}`,
          reason: sem.reason,
          finalLook: beforeLook,
          ms: Date.now() - t0,
        };
      }
      steps.push({ op: "click", target: sem.target as never });
    }
    steps.push({ op: "type", text });
    if (pressEnter) steps.push({ op: "wait", ms: 80 }, { op: "press", key: "return" });

    const beforeBytes = await readFile(beforeLook.screenshotPath).catch(() => null);
    const batchRes = await copilot.batch({
      steps,
      stopOnError: true,
      finalLook: true,
      scope: beforeLook.scope ?? "auto",
      ...(beforeLook.windowId != null ? { windowId: beforeLook.windowId } : {}),
    });
    const freshLook = batchRes.look ?? null;
    let verifiedChanged: boolean | null = null;
    if (batchRes.ok && freshLook && opts.imagesDiffer) {
      verifiedChanged = await opts.imagesDiffer(beforeLook.screenshotPath, freshLook.screenshotPath, beforeBytes ?? undefined).catch(() => null);
    }
    const stuckInField =
      pressEnter &&
      freshLook?.elements.some(
        (e) => /TextField|TextArea|ComboBox/i.test(e.role) && (e.label || "").trim().toLowerCase() === text.trim().toLowerCase(),
      );
    if (batchRes.ok && verifiedChanged !== false && !stuckInField) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-INPUT",
        ms: Date.now() - t0,
        summary: `Typed "${text.slice(0, 48)}"${pressEnter ? " and pressed Return" : ""}.`,
        finalLook: freshLook,
        windowsSummary: formatWindowsSummary(freshLook),
      };
    }
    const firstErr = batchRes.results.find((r) => !r.ok)?.error || "";
    if (!batchRes.ok && /screen_control_target_changed|screen_control_target_refused|focus_mismatch/i.test(firstErr)) {
      return {
        handled: true,
        ok: false,
        verified: false,
        tier: "T0-INPUT",
        ms: Date.now() - t0,
        summary: `Stopped typing because target focus changed: ${firstErr}`,
        finalLook: freshLook ?? beforeLook,
        windowsSummary: formatWindowsSummary(freshLook ?? beforeLook),
      };
    }
    return {
      handled: false,
      escalateGoal: stuckInField
        ? `The text "${text}" is still inside the input box and was NOT sent yet — click the Send button to send it.`
        : `Type "${text}"${targetText ? ` into ${targetText}` : ""}${pressEnter ? " and send/press Enter" : ""}`,
      reason: stuckInField ? "typed_text_still_in_field" : firstErr || "type_no_change",
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  if (op === "press") {
    let keyName = normalizeKeyName(args.key);
    let mods = normalizeModifiers(args.modifiers);
    if (!keyName && typeof args.key === "string" && args.key.includes("+")) {
      const parts = args.key.split("+").map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        keyName = normalizeKeyName(parts[parts.length - 1]);
        mods = normalizeModifiers(parts.slice(0, -1));
      }
    }
    if (!keyName) {
      return { handled: false, escalateGoal: `Press ${String(args.key || "")}`, reason: "unknown_key", finalLook: beforeLook, ms: Date.now() - t0 };
    }
    const isGlobalMediaKey = /^(?:volume_up|volume_down|mute|brightness_up|brightness_down|media_play|media_next|media_prev)$/.test(keyName);
    const targetWid = isGlobalMediaKey ? undefined : (windowId ?? beforeLook.windowId);
    const steps: ScreenControlBatchStep[] = [];
    if (targetWid != null) {
      steps.push({ op: "focus", windowId: targetWid }, { op: "wait", ms: 45 });
    }
    steps.push({ op: "press", key: keyName, ...(mods ? { modifiers: mods } : {}) });
    const batchRes = await copilot.batch({
      steps,
      stopOnError: true,
      finalLook: true,
      scope: beforeLook.scope ?? "auto",
      ...(targetWid != null ? { windowId: targetWid } : {}),
    });
    const freshLook = batchRes.look ?? null;
    if (batchRes.ok) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-INPUT",
        ms: Date.now() - t0,
        summary: `Pressed ${mods ? `${mods.join("+")}+` : ""}${keyName}.`,
        finalLook: freshLook,
        windowsSummary: formatWindowsSummary(freshLook),
      };
    }
    return {
      handled: false,
      escalateGoal: `Press ${mods ? `${mods.join("+")}+` : ""}${keyName}`,
      reason: batchRes.results[0]?.error || "press_failed",
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  if (op === "scroll") {
    const dir = typeof args.direction === "string" ? args.direction.trim().toLowerCase() : "down";
    const isExtreme = dir === "top" || dir === "bottom";
    const mag = resolveScrollMagnitude(typeof args.goal === "string" ? args.goal : undefined);
    const dx = dir === "left" ? -mag : dir === "right" ? mag : 0;
    const dy = dir === "top" ? -100 : dir === "bottom" ? 100 : dir === "up" ? -mag : dir === "down" ? mag : 0;
    const pane = typeof args.pane === "string" ? args.pane.trim().toLowerCase() : "";
    const targetText = typeof args.target === "string" ? args.target.trim() : "";
    let scrollTarget: { x: number; y: number } | undefined;
    if (targetText) {
      const sem = resolveSemanticTarget(targetText, beforeLook);
      if (sem.ok && typeof sem.target === "object" && "x" in sem.target && "y" in sem.target) {
        scrollTarget = { x: sem.target.x, y: sem.target.y };
      }
    }
    if (!scrollTarget && beforeLook.width > 0 && beforeLook.height > 0) {
      if (pane === "left_sidebar" || pane === "left" || pane === "sidebar") {
        scrollTarget = { x: Math.round(beforeLook.width * 0.14), y: Math.round(beforeLook.height * 0.5) };
      } else if (pane === "right_pane" || pane === "right") {
        scrollTarget = { x: Math.round(beforeLook.width * 0.78), y: Math.round(beforeLook.height * 0.5) };
      } else {
        // Default safely inside main content area (right of sidebars, above bottom composers in Slack/Grok/DAEX)
        scrollTarget = { x: Math.round(beforeLook.width * 0.58), y: Math.round(beforeLook.height * 0.45) };
      }
    }
    const step: ScreenControlBatchStep = {
      op: "scroll",
      ...(scrollTarget ? { target: scrollTarget } : {}),
      dx,
      dy,
      autoFocus: true,
    };
    const steps: ScreenControlBatchStep[] = isExtreme ? [step, { ...step, autoFocus: false }, { ...step, autoFocus: false }] : [step];
    const beforeBytes = !isExtreme && opts.imagesDiffer ? await readFile(beforeLook.screenshotPath).catch(() => null) : null;
    const batchRes = await copilot.batch({
      steps,
      stopOnError: true,
      finalLook: true,
      scope: beforeLook.scope ?? "auto",
      ...(beforeLook.windowId != null ? { windowId: beforeLook.windowId } : {}),
    });
    const freshLook = batchRes.look ?? null;
    let verifiedChanged: boolean | null = null;
    if (!isExtreme && batchRes.ok && freshLook && opts.imagesDiffer) {
      verifiedChanged = await opts.imagesDiffer(beforeLook.screenshotPath, freshLook.screenshotPath, beforeBytes ?? undefined).catch(() => null);
    }
    if (batchRes.ok && verifiedChanged !== false) {
      return {
        handled: true,
        ok: true,
        verified: true,
        tier: "T0-INPUT",
        ms: Date.now() - t0,
        summary: `Scrolled ${dir}${pane ? ` in ${pane.replace("_", " ")}` : ""}.`,
        finalLook: freshLook,
        windowsSummary: formatWindowsSummary(freshLook),
      };
    }
    return {
      handled: false,
      escalateGoal: `Scroll ${dir}${pane ? ` in the ${pane.replace("_", " ")}` : ""}`,
      reason: verifiedChanged === false ? "scroll_no_change" : batchRes.results[0]?.error || "scroll_failed",
      finalLook: freshLook ?? beforeLook,
      ms: Date.now() - t0,
    };
  }

  return {
    handled: false,
    escalateGoal: JSON.stringify(args),
    reason: `unsupported_quick_act_op:${op}`,
    finalLook: beforeLook,
    ms: Date.now() - t0,
  };
}
