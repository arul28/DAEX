import { readFile } from "node:fs/promises";
import type { ScreenControlLook } from "../../../../shared/types/cuaScreenControl";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const DEFAULT_GROUNDER_MODEL = "gemini-3.5-flash-lite";

const GROUNDER_PROMPT =
  'Locate the requested UI element in this screenshot. Return ONLY JSON: {"found": true, "x": integer 0..1000, "y": integer 0..1000} pointing to its exact clickable center (0=top/left, 1000=bottom/right), or {"found": false} if it is NOT visible in this screenshot.';

export type FastGroundResult = {
  x: number;
  y: number;
  normX: number;
  normY: number;
  ms: number;
  model: string;
  hedged?: boolean;
};

async function fetchGroundOnce(
  url: string,
  bodyJson: string,
  signal: AbortSignal,
): Promise<{ found: boolean; x: number; y: number } | null> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: bodyJson,
    signal,
  });
  if (!res.ok) return null;
  const json = (await res.json()) as Record<string, unknown>;
  const cand = Array.isArray(json.candidates) ? (json.candidates[0] as Record<string, unknown>) : null;
  const parts = (cand?.content as { parts?: Array<Record<string, unknown>> } | undefined)?.parts ?? [];
  const raw = parts.map((p) => (typeof p.text === "string" ? p.text : "")).join("").trim();
  if (!raw) return null;
  const cleaned = raw.replace(/^```json\s*|\s*```$/gi, "").trim();
  const parsed = JSON.parse(cleaned) as { found?: unknown; x?: unknown; y?: unknown };
  if (parsed.found === false) return { found: false, x: -1, y: -1 };
  const x = Number(parsed.x);
  const y = Number(parsed.y);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1000 || y < 0 || y > 1000) return null;
  return { found: true, x, y };
}

/**
 * Tier 0.5 ultra-fast single-point visual icon/control grounder (`gemini-3.5-flash-lite` at 768px, ~850ms p50).
 * Uses speculative hedging at 1.8s so tail latency never stalls, and returns `null` whenever uncertain so
 * callers cleanly fall back to full multi-window `fastCuaLoop`.
 */
export async function groundVisualPointFast(opts: {
  target: string;
  look: ScreenControlLook;
  apiKey: string;
  model?: string;
  encodeImage?: (filePath: string, maxWidth?: number) => Promise<{ mimeType: string; base64: string }>;
  signal?: AbortSignal;
}): Promise<FastGroundResult | null> {
  const model = opts.model || DEFAULT_GROUNDER_MODEL;
  const t0 = Date.now();
  const img = opts.encodeImage
    ? await opts.encodeImage(opts.look.screenshotPath, 768)
    : { mimeType: "image/png", base64: (await readFile(opts.look.screenshotPath)).toString("base64") };

  const url = `${GEMINI_API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`;
  const bodyJson = JSON.stringify({
    contents: [
      {
        role: "user",
        parts: [
          { text: `${GROUNDER_PROMPT}\nTarget: ${opts.target}` },
          { inlineData: { mimeType: img.mimeType, data: img.base64 } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
    },
  });

  const out = await new Promise<{ found: boolean; x: number; y: number; hedged?: boolean } | null>((resolve) => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    let settled = false;
    let active = 1;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    const hardTimeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      c1.abort();
      c2.abort();
      resolve(null);
    }, 4_500);

    const onOuterAbort = () => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      clearTimeout(hardTimeout);
      c1.abort();
      c2.abort();
      resolve(null);
    };
    if (opts.signal?.aborted) {
      onOuterAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

    const done = (val: { found: boolean; x: number; y: number; hedged?: boolean } | null) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      clearTimeout(hardTimeout);
      opts.signal?.removeEventListener("abort", onOuterAbort);
      resolve(val);
    };

    const run = (ctrl: AbortController, isHedge: boolean) => {
      fetchGroundOnce(url, bodyJson, ctrl.signal)
        .then((r) => {
          if (r) {
            (isHedge ? c1 : c2).abort();
            done({ ...r, ...(isHedge ? { hedged: true } : {}) });
          } else {
            active -= 1;
            if (active <= 0) done(null);
          }
        })
        .catch(() => {
          active -= 1;
          if (active <= 0) done(null);
        });
    };

    run(c1, false);
    hedgeTimer = setTimeout(() => {
      if (settled) return;
      active += 1;
      run(c2, true);
    }, 1_800);
  });

  if (!out || !out.found) return null;
  const pxX = Math.max(1, Math.min(opts.look.width - 1, Math.round((out.x / 1000) * opts.look.width)));
  const pxY = Math.max(1, Math.min(opts.look.height - 1, Math.round((out.y / 1000) * opts.look.height)));
  return {
    x: pxX,
    y: pxY,
    normX: Math.round(out.x),
    normY: Math.round(out.y),
    ms: Date.now() - t0,
    model,
    ...(out.hedged ? { hedged: true } : {}),
  };
}

function normAppId(s: string | undefined): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function capturedAppMatches(mentioned: string, look: ScreenControlLook): boolean {
  const capturedWin =
    (look.windowId != null ? look.windows?.find((w) => w.windowId === look.windowId) : undefined) ??
    look.windows?.find((w) => w.focused);
  const appTok = normAppId(capturedWin?.app);
  const ownerRaw = (look.owner ?? "").trim();
  const ownerTok = normAppId(ownerRaw);
  const ownerTail = normAppId(ownerRaw.split(".").pop());
  if (!appTok && !ownerTok) return true;
  if ((mentioned === "daex" || mentioned === "ade") && ownerRaw.toLowerCase() === "com.ade.desktop") return true;
  if (mentioned === appTok || mentioned === ownerTok || mentioned === ownerTail) return true;
  if (mentioned.length >= 4) {
    if (appTok && (appTok.includes(mentioned) || mentioned.startsWith(appTok))) return true;
    if (ownerTail.length >= 4 && (ownerTail.startsWith(mentioned) || mentioned.startsWith(ownerTail))) return true;
  }
  return false;
}

/**
 * Extracts a clean single-click target phrase ONLY when the goal is strictly a single click
 * inside the ALREADY-captured window (never window ops, navigation, drags, sliders, typing,
 * multi-step goals, highlights, keyboard presses, or autofill/password popups!).
 */
export function extractSingleClickTarget(goal: string, look: ScreenControlLook): string | null {
  const g = goal.trim();
  if (!g || g.length > 140) return null;
  // Must be a pure click/tap/press-button request — never multi-step, window/nav, typing, dragging, sliders, or autofill!
  if (
    /\b(?:open|launch|close|quit|minimize|tile|split|fullscreen|unfullscreen|new\s+window|navigate|go\s+to|http|www\.|\.com|\.org|\.net|type|write|enter|send|submit|search|drag|drop|slide|slider|volume|draw|highlight|ring|circle|read|find|copy\s+code|autofill|then|after\s+that|scroll|and\s+(?:click|tap|hit|press|type|write|open|launch|tile|close|quit|minimize|send|submit|verify|enter|select|choose|drag|drop|scroll|copy|paste|navigate|go\s+to|search|check|read|find|wait|focus|switch|highlight|ring|draw))\b|->/i.test(
      g,
    )
  ) {
    return null;
  }
  // Reject multi-click chains like "Click History, click Bookmark".
  if (/\b(?:click|tap|hit|press)\b.*\b(?:click|tap|hit|press)\b/i.test(g)) {
    return null;
  }
  // Reject password field / password autofill / password manager targets, while still allowing
  // spatial landmarks like "Tap the blue Sign On button next to Password".
  if (
    /\bpassword\b/i.test(g) &&
    !/\b(?:next\s+to|beside|below|under|above|near|right\s+of|left\s+of)\s+(?:the\s+)?(?:enter\s+)?password\b/i.test(g)
  ) {
    return null;
  }
  // Reject keyboard shortcuts / key presses ("press Cmd+T", "press Escape", "hit Return").
  if (
    /\b(?:press|hit)\s+(?:the\s+)?(?:return|enter|escape|esc|tab|space|spacebar|backspace|delete|up|down|left|right|home|end|page\s*up|page\s*down|f\d{1,2}|(?:cmd|command|ctrl|control|opt|option|alt|shift)\s*\+)/i.test(
      g,
    )
  ) {
    return null;
  }
  if (!/\b(?:click|tap|hit|press)\b/i.test(g)) return null;

  // If the goal names a specific app ("In Mail, click Compose", "Inside DAEX, click Scouts", "Click Compose in Mail"),
  // verify that app is ALREADY captured (unless the phrase is actually a control label inside the captured look).
  const leadingAppRe =
    /^(?:[Pp]lease\s+)?(?:[Ii]n|[Ii]nside(?:\s+[Oo]f)?)\s+([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*){0,2})(?:\s+(?:window|app))?(?:,\s*|\s+(?=(?:[Pp]lease\s+)?(?:[Cc]lick|[Tt]ap|[Hh]it|[Pp]ress)\b))/;
  const trailingAppRe =
    /\s+(?:[Ii]n|[Ii]nside(?:\s+[Oo]f)?|[Oo]f|[Oo]n)\s+([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*){0,2})(?:\s+(?:window|app))?[.!?]*$/;
  const inlineAppRe =
    /\b(?:[Ii]n|[Ii]nside(?:\s+[Oo]f)?|[Oo]f|[Oo]n)\s+([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*){0,2})(?=\s+(?:window|app|on|at|to|near|next|under|above|below|for|from|with)\b)/;

  const leadingMatch = g.match(leadingAppRe);
  const trailingMatch = g.match(trailingAppRe);
  const inlineMatch = !leadingMatch && !trailingMatch ? g.match(inlineAppRe) : null;
  const skipNonApps = new Set([
    "theform",
    "thetop",
    "thebottom",
    "thepage",
    "thescreen",
    "theheader",
    "theleft",
    "theright",
    "thepopup",
    "themenu",
    "thesidebar",
  ]);

  let matchedCapturedTrailingApp = false;
  for (const [m, isTrailing] of [
    [leadingMatch, false],
    [trailingMatch, true],
    [inlineMatch, false],
  ] as const) {
    if (!m?.[1]) continue;
    const mentioned = normAppId(m[1]);
    if (!mentioned || skipNonApps.has(mentioned)) continue;
    if (capturedAppMatches(mentioned, look)) {
      if (isTrailing) matchedCapturedTrailingApp = true;
      continue;
    }
    // Check if a trailing capitalized phrase (like "Enroll In Online Banking") is actually a visible label in the captured window.
    if (isTrailing) {
      const candidateBody = g
        .replace(leadingAppRe, "")
        .replace(/^(?:please\s+)?(?:click|tap|hit|press)\s+(?:on\s+)?/i, "")
        .replace(/[.!?]+$/, "")
        .trim()
        .toLowerCase();
      const visibleInLook =
        look.elements.some((e) => e.enabled !== false && e.label.trim().toLowerCase() === candidateBody) ||
        look.texts.some((t) => t.text.trim().toLowerCase() === candidateBody);
      if (visibleInLook) continue;
    }
    // Mentioned a different app than what's captured — let full loop focus it first!
    return null;
  }

  // Strip leading "In <App>," / "In <App> " prefix, leading click verb, and trailing "in/of <CapturedApp>" ONLY!
  let cleaned = g
    .replace(leadingAppRe, "")
    .replace(/^(?:please\s+)?(?:click|tap|hit|press)\s+(?:on\s+)?/i, "");
  if (matchedCapturedTrailingApp) {
    cleaned = cleaned.replace(trailingAppRe, "");
  }
  cleaned = cleaned.replace(/[.!?]+$/, "").trim();
  return cleaned.length >= 2 ? cleaned : null;
}
