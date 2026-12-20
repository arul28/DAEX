import type { ScreenControlLook } from "../../../../shared/types/cuaScreenControl";

export type SemanticResolveSuccess = {
  ok: true;
  target: { ref: number } | { x: number; y: number };
  via: "ax" | "ocr";
  matchedLabel: string;
  role?: string;
  score: number;
  ms: number;
};

export type SemanticResolveFailure = {
  ok: false;
  reason:
    | "empty"
    | "multi_step"
    | "spatial_or_icon"
    | "too_vague"
    | "ambiguous"
    | "no_match";
  candidates?: number;
  ms: number;
};

export type SemanticResolveResult = SemanticResolveSuccess | SemanticResolveFailure;

const TEXT_ROLES = new Set(["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]);
const BUTTON_ROLES = new Set([
  "AXButton",
  "AXMenuButton",
  "AXPopUpButton",
  "AXLink",
  "AXCheckBox",
  "AXRadioButton",
  "AXTab",
  "AXMenuItem",
]);
const INTERACTIVE_ROLES = new Set([
  ...TEXT_ROLES,
  ...BUTTON_ROLES,
  "AXMenuBarItem",
  "AXDisclosureTriangle",
]);

const ROLE_HINTS: Record<string, Set<string>> = {
  button: new Set(["AXButton", "AXMenuButton", "AXPopUpButton", "AXRadioButton"]),
  btn: new Set(["AXButton", "AXMenuButton", "AXPopUpButton"]),
  link: new Set(["AXLink"]),
  tab: new Set(["AXTab", "AXRadioButton"]),
  checkbox: new Set(["AXCheckBox"]),
  radio: new Set(["AXRadioButton"]),
  menu: new Set(["AXMenuItem", "AXMenuButton", "AXPopUpButton", "AXMenuBarItem"]),
  field: TEXT_ROLES,
  input: TEXT_ROLES,
  textbox: TEXT_ROLES,
  searchbox: TEXT_ROLES,
  box: new Set([...TEXT_ROLES, "AXCheckBox"]),
  dropdown: new Set(["AXPopUpButton", "AXComboBox", "AXMenuButton"]),
};

const SPATIAL_OR_ICON_RE =
  /\b(?:bottom|top|left|right|middle|center|corner|above|below|under|beside|next\s+to|near|between|icon|avatar|thumbnail|photo|image|picture|logo|slider|knob|thumb|handle|canvas|circle|square|arrow|heart|gear|cog|hamburger|three\s+dots|ellipsis|autofill|password|first|second|third|fourth|fifth|1st|2nd|3rd|last|other|another)\b/i;

const MULTI_STEP_RE =
  /\b(?:and\s+then|then\s+|and\s+(?:click|tap|type|press|enter|hit|scroll|open|close|select|go|navigate|copy|paste|send|submit|drag|verify|wait|check)|after\s+that)\b|->/i;

const LEADING_CLICK_RE = /^(?:please\s+)?(?:click|tap|press|hit|focus)\s+/i;
const LEADING_PREP_RE = /^(?:(?:on|at)\s+|(?:in|to)\s+(?=(?:the|a|an)\s+))/i;
const LEADING_ARTICLE_RE = /^(?:the|a|an)\s+/i;
const LEADING_ACTION_VERB_RE = /^(?:open|select|choose)\s+/i;
const BARE_VAGUE_RE = /^(?:it|that|this|there|here|one|button|link|field|box|input|icon|thing|menu|tab|dropdown)$/;

function normalizeText(s: string): string {
  return s
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[“”"'`‘’]/g, "")
    .replace(/[^\p{L}\p{N}+#&/.]+/gu, " ")
    .trim();
}

function tokenize(s: string): string[] {
  const norm = normalizeText(s);
  return norm ? norm.split(/\s+/).filter(Boolean) : [];
}

function parseQuery(raw: string): {
  rawNorm: string;
  fullCore: string;
  fullTokens: string[];
  core: string;
  coreTokens: string[];
  verbCore: string;
  verbTokens: string[];
  roleHint: Set<string> | null;
} {
  let cleaned = raw.trim().replace(/[.!?]+$/, "").trim();
  const rawNorm = normalizeText(cleaned);

  // Strip outer click/tap/press/hit/focus verb (+ optional preposition/article),
  // preserving literal labels like "Open menu", "Select All", "In Progress", "To Do".
  const hadClickVerb = LEADING_CLICK_RE.test(cleaned);
  if (hadClickVerb) {
    cleaned = cleaned.replace(LEADING_CLICK_RE, "").trim();
    cleaned = cleaned.replace(LEADING_PREP_RE, "").trim();
  }
  cleaned = cleaned.replace(LEADING_ARTICLE_RE, "").trim();

  // Optional fallback when query starts with "open/select/choose <label>" (e.g. "Open History"),
  // ONLY when the remainder is not just a bare role word (so "Open menu" never becomes "menu"!).
  let verbCore = "";
  let verbTokens: string[] = [];
  if (!hadClickVerb && LEADING_ACTION_VERB_RE.test(cleaned)) {
    const rest = cleaned.replace(LEADING_ACTION_VERB_RE, "").replace(LEADING_ARTICLE_RE, "").trim();
    const restTokens = tokenize(rest);
    if (restTokens.length >= 1 && !(restTokens.length === 1 && (ROLE_HINTS[restTokens[0]!] || BARE_VAGUE_RE.test(restTokens[0]!)))) {
      verbTokens = restTokens;
      verbCore = restTokens.join(" ");
    }
  }

  const fullTokens = tokenize(cleaned);
  const fullCore = fullTokens.join(" ");
  let tokens = [...fullTokens];
  let roleHint: Set<string> | null = null;

  // Strip trailing role hint ONLY when at least one content token remains ("Save button" -> core="save", hint=button)
  if (tokens.length >= 2) {
    const tail = tokens[tokens.length - 1]!;
    if (ROLE_HINTS[tail]) {
      roleHint = ROLE_HINTS[tail]!;
      tokens = tokens.slice(0, -1);
    }
  }

  // Strip trailing filler words like "option" / "item" when safe
  if (tokens.length >= 2 && (tokens[tokens.length - 1] === "option" || tokens[tokens.length - 1] === "item")) {
    tokens = tokens.slice(0, -1);
  }

  return {
    rawNorm,
    fullCore,
    fullTokens,
    core: tokens.join(" "),
    coreTokens: tokens,
    verbCore,
    verbTokens,
    roleHint,
  };
}

function scoreLabel(
  core: string,
  coreTokens: string[],
  candidateLabel: string,
): number {
  const candNorm = normalizeText(candidateLabel);
  if (!candNorm || !core) return 0;

  // Exact normalized string match
  if (candNorm === core) return 1.0;

  // Exact match ignoring internal spaces (e.g. "Sign On" vs "SignOn" or "sign-on")
  const coreCompact = core.replace(/\s+/g, "");
  const candCompact = candNorm.replace(/\s+/g, "");
  if (coreCompact.length >= 3 && candCompact === coreCompact) return 0.98;

  const candTokens = candNorm.split(/\s+/).filter(Boolean);
  if (candTokens.length === 0) return 0;

  // All query tokens must appear as exact tokens in candidate label (strict: zero guessing!)
  const candSet = new Set(candTokens);
  const allMatch = coreTokens.every((t) => candSet.has(t));
  if (!allMatch) return 0;

  // Penalize long verbose labels matching a short query (e.g. "Save" matching "Save changes and exit dialog")
  const ratio = coreTokens.length / candTokens.length;
  if (ratio >= 0.75) return 0.93;
  if (ratio >= 0.5 && candTokens.length <= coreTokens.length + 2) return 0.86;
  return 0;
}

function sameLocation(a: { x: number; y: number }, b: { x: number; y: number }, thresholdPx = 44): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= thresholdPx;
}

/**
 * Zero-LLM local semantic resolver over a fresh `ScreenControlLook` (AX tree + Vision OCR).
 *
 * Design invariant: **0% false positives**. Whenever a target is spatial/icon-based,
 * ambiguous (2+ distinct matching controls on screen), vague, or multi-step, it returns
 * `ok: false` so the caller transparently escalates to visual `fastCuaLoop`.
 */
export function resolveSemanticTarget(rawTarget: string, look: ScreenControlLook): SemanticResolveResult {
  const t0 = performance.now();
  const trimmed = String(rawTarget || "").trim();
  if (!trimmed) return { ok: false, reason: "empty", ms: performance.now() - t0 };
  if (trimmed.length > 56 || MULTI_STEP_RE.test(trimmed)) {
    return { ok: false, reason: "multi_step", ms: performance.now() - t0 };
  }

  const parsed = parseQuery(trimmed);
  if (!parsed.core || parsed.coreTokens.length === 0) {
    return { ok: false, reason: "too_vague", ms: performance.now() - t0 };
  }
  if (/^(?:it|that|this|there|here|one|the|a|an|on|in|to|at|of|for|something|anything|button|link|field|box|input|icon|thing|dropdown|checkbox|textbox)$/.test(parsed.core)) {
    return { ok: false, reason: "too_vague", ms: performance.now() - t0 };
  }

  const hasSpatialOrIcon = SPATIAL_OR_ICON_RE.test(trimmed);

  // Track disabled and non-interactive AX element locations so OCR/merged-text copies never
  // click a disabled control or falsely mark an interactive button ambiguous against static text.
  const disabledAxLocs: Array<{ x: number; y: number }> = [];
  const nonInteractiveAxLocs: Array<{ x: number; y: number }> = [];
  for (const el of look.elements) {
    if (!Number.isFinite(el.x) || !Number.isFinite(el.y)) continue;
    if (el.enabled === false) {
      disabledAxLocs.push({ x: el.x, y: el.y });
    } else if (!INTERACTIVE_ROLES.has(el.role || "")) {
      nonInteractiveAxLocs.push({ x: el.x, y: el.y });
    }
  }

  // 1. Score enabled interactive AX elements first
  type AxHit = {
    ref: number;
    label: string;
    role: string;
    score: number;
    cx: number;
    cy: number;
    interactive: boolean;
    exactFull: boolean;
  };
  const axHits: AxHit[] = [];
  for (let i = 0; i < look.elements.length; i++) {
    const el = look.elements[i]!;
    if (el.enabled === false) continue;
    if (!Number.isFinite(el.x) || !Number.isFinite(el.y) || !(el.width >= 4) || !(el.height >= 4)) continue;
    const role = el.role || "";
    const interactive = INTERACTIVE_ROLES.has(role);
    // Skip non-interactive containers/static text unless exact match (and still rank below interactive)
    if (!interactive && role !== "AXStaticText" && role !== "AXRow" && role !== "AXCell") continue;

    const fullScore = scoreLabel(parsed.fullCore, parsed.fullTokens, el.label || "");
    const strippedScore = parsed.roleHint ? scoreLabel(parsed.core, parsed.coreTokens, el.label || "") : 0;
    const verbScore = parsed.verbCore ? scoreLabel(parsed.verbCore, parsed.verbTokens, el.label || "") * 0.96 : 0;
    let base = Math.max(fullScore, strippedScore, verbScore);
    if (base === 0) continue;

    // If query had spatial/icon words, ONLY allow an exact full label match on an interactive control
    // (e.g., an actual button literally labeled "Top" or "Left" with "Top"/"Click Top",
    // NEVER "Click the top button" or "bottom right share button" -> "Share")!
    if (hasSpatialOrIcon) {
      if (!interactive || normalizeText(el.label || "") !== parsed.fullCore) continue;
    }

    if (parsed.roleHint && strippedScore > fullScore && strippedScore >= verbScore) {
      if (parsed.roleHint.has(role)) base = Math.min(1.0, base + 0.04);
      else if (interactive) base -= 0.12;
      else base -= 0.25;
    } else if (!interactive) {
      base -= 0.14;
    }

    if (base >= 0.82) {
      axHits.push({
        ref: i,
        label: el.label,
        role,
        score: base,
        // ScreenControlLook elements use center coordinates (x, y) already!
        cx: el.x,
        cy: el.y,
        interactive,
        exactFull: fullScore >= 0.98,
      });
    }
  }

  if (axHits.length > 0) {
    // Prefer exact full-label matches ("Copy link") over stripped role-hint matches ("Copy") when present
    const hasExactFullAx = axHits.some((h) => h.exactFull && h.interactive);
    const rankedAx = hasExactFullAx ? axHits.filter((h) => h.exactFull) : axHits;
    rankedAx.sort((a, b) => b.score - a.score || (b.interactive ? 1 : 0) - (a.interactive ? 1 : 0));
    const best = rankedAx[0]!;
    // Check for any spatially distinct rival within 0.08 score of the winner
    const rivals = rankedAx
      .slice(1)
      .filter((h) => h.score >= best.score - 0.08 && !sameLocation({ x: h.cx, y: h.cy }, { x: best.cx, y: best.cy }));
    if (rivals.length > 0) {
      return { ok: false, reason: "ambiguous", candidates: rivals.length + 1, ms: performance.now() - t0 };
    }
    // Also cross-check OCR for an exact-match duplicate control in a totally different part of the screen
    // (e.g. PNC header "SIGN ON" in OCR + form "Sign On" in AX, or two identical buttons where AX only exposed one!)
    const ocrRivals = look.texts.filter((t) => {
      if (!Number.isFinite(t.x) || !Number.isFinite(t.y) || !(t.width >= 4) || !(t.height >= 4)) return false;
      if (sameLocation({ x: t.x, y: t.y }, { x: best.cx, y: best.cy }, 60)) return false;
      if (disabledAxLocs.some((d) => sameLocation(d, t, 44))) return false;
      if (best.interactive && nonInteractiveAxLocs.some((n) => sameLocation(n, t, 44))) return false;
      const fullS = scoreLabel(parsed.fullCore, parsed.fullTokens, t.text || "");
      const stripS = !hasExactFullAx && parsed.roleHint ? scoreLabel(parsed.core, parsed.coreTokens, t.text || "") : 0;
      const verbS = !hasExactFullAx && parsed.verbCore ? scoreLabel(parsed.verbCore, parsed.verbTokens, t.text || "") : 0;
      return Math.max(fullS, stripS, verbS) >= 0.98;
    });
    if (ocrRivals.length > 0) {
      return { ok: false, reason: "ambiguous", candidates: ocrRivals.length + 1, ms: performance.now() - t0 };
    }
    if (best.interactive || best.score >= 0.98) {
      return {
        ok: true,
        target: { ref: best.ref },
        via: "ax",
        matchedLabel: best.label,
        role: best.role,
        score: Number(best.score.toFixed(3)),
        ms: Number((performance.now() - t0).toFixed(2)),
      };
    }
  }

  // If spatial/icon words were present and no exact interactive AX label matched, bail immediately!
  if (hasSpatialOrIcon) {
    return { ok: false, reason: "spatial_or_icon", ms: performance.now() - t0 };
  }

  // 2. Fallback to Vision OCR (strict exact/high-precision unique hit ONLY — e.g. React <div> buttons in Safari)
  type OcrHit = { text: string; score: number; cx: number; cy: number; exactFull: boolean };
  const ocrHits: OcrHit[] = [];
  for (const t of look.texts) {
    if (!Number.isFinite(t.x) || !Number.isFinite(t.y) || !(t.width >= 4) || !(t.height >= 4)) continue;
    // Never click a disabled AX control via its OCR/merged-text copy!
    if (disabledAxLocs.some((d) => sameLocation(d, t, 44))) continue;
    const fullScore = scoreLabel(parsed.fullCore, parsed.fullTokens, t.text || "");
    const strippedScore = parsed.roleHint ? scoreLabel(parsed.core, parsed.coreTokens, t.text || "") : 0;
    const verbScore = parsed.verbCore ? scoreLabel(parsed.verbCore, parsed.verbTokens, t.text || "") * 0.96 : 0;
    const score = Math.max(fullScore, strippedScore, verbScore);
    if (score >= 0.92) {
      // ScreenControlLook texts use center coordinates (cx, cy) already!
      ocrHits.push({
        text: t.text,
        score,
        cx: Math.round(t.x),
        cy: Math.round(t.y),
        exactFull: fullScore >= 0.98,
      });
    }
  }

  if (ocrHits.length > 0) {
    const hasExactFullOcr = ocrHits.some((h) => h.exactFull);
    const rankedOcr = hasExactFullOcr ? ocrHits.filter((h) => h.exactFull) : ocrHits;
    rankedOcr.sort((a, b) => b.score - a.score);
    const best = rankedOcr[0]!;
    const rivals = rankedOcr
      .slice(1)
      .filter((h) => h.score >= best.score - 0.08 && !sameLocation({ x: h.cx, y: h.cy }, { x: best.cx, y: best.cy }, 50));
    if (rivals.length > 0) {
      return { ok: false, reason: "ambiguous", candidates: rivals.length + 1, ms: performance.now() - t0 };
    }
    return {
      ok: true,
      target: { x: best.cx, y: best.cy },
      via: "ocr",
      matchedLabel: best.text,
      score: Number(best.score.toFixed(3)),
      ms: Number((performance.now() - t0).toFixed(2)),
    };
  }

  return { ok: false, reason: "no_match", ms: Number((performance.now() - t0).toFixed(2)) };
}
