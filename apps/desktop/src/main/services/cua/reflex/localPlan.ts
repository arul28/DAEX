import type { ReflexAction, ReflexElement, ReflexStep } from "../../../../shared/types/cuaReflex";

export type LocalGoalClause =
  | { kind: "click"; target: string }
  | { kind: "fill"; field: string; value: string }
  | { kind: "select"; option: string; field?: string };

export type LocalClauseMatch = {
  action: ReflexAction;
  label: string;
};

const MAX_CHAINED_STEPS = 4;

const ARROW_PATH_SPLIT_RE = /\s*(?:->|→)\s*/u;
const LEADING_VERB_RE = /^(?:please\s+)?(?:click|tap|press|open|check|uncheck|toggle|fill|enter|type|write|set|put|select|pick|choose)\b/iu;

const FILL_WITH_RE = /^(?:please\s+)?(?:fill|enter|set|put)\s+(?:in\s+|the\s+)?(.+?)\s+(?:with|to|=)\s+(.+?)[.!]?$/iu;
const TYPE_INTO_RE = /^(?:please\s+)?(?:type|enter|write)\s+(.+?)\s+(?:into|in)\s+(?:the\s+)?(.+?)[.!]?$/iu;
const FILL_SHORTHAND_RE = /^(?:please\s+)?(?:fill|set)\s+(?:the\s+)?(["'“”][^"'“”]+["'“”]|[a-z0-9_-]+)\s+(.+?)[.!]?$/iu;
const SELECT_FROM_RE = /^(?:please\s+)?(?:select|pick|choose)\s+(.+?)\s+(?:from|in)\s+(?:the\s+)?(.+?)[.!]?$/iu;
const SELECT_BARE_RE = /^(?:please\s+)?(?:select|pick|choose)\s+(?:the\s+)?(.+?)[.!]?$/iu;
const CLICK_RE = /^(?:please\s+)?(?:click|tap|press|open|check|uncheck|toggle)\s+(?:(?:on\s+)?(?:the\s+)?)?(.+?)[.!]?$/iu;

const EDITABLE_ROLE_RE = /^(?:textbox|searchbox|combobox|spinbutton|textfield|textinput|edit|entry)$/i;
const NON_EDITABLE_ROLE_RE = /^(?:button|checkbox|radio|switch|tab|link|option|menuitem|menuitemcheckbox|menuitemradio)$/i;

export function normalizeLocalLabel(value: string): string {
  return value.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase().trim().replace(/\s+/g, " ");
}

function unquote(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (
      (first === '"' && last === '"')
      || (first === "'" && last === "'")
      || (first === "“" && last === "”")
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/**
 * Split a chained imperative goal into segments on `, and `, ` and then `,
 * ` then `, ` and `, `, `, or `; ` while respecting quoted substrings.
 */
function splitChainedClauses(goal: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  const text = goal.trim();
  const delimiters = [", and then ", ", and ", " and then ", " then ", " and ", "; ", ", "];

  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (quote) {
      current += ch;
      if ((quote === "“" && ch === "”") || ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "“") {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }
    const lowerRest = text.slice(i).toLowerCase();
    let matchedDelim: string | null = null;
    for (const delim of delimiters) {
      if (lowerRest.startsWith(delim)) {
        const after = text.slice(i + delim.length).trimStart();
        if (LEADING_VERB_RE.test(after)) {
          matchedDelim = delim;
          break;
        }
      }
    }
    if (matchedDelim) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += matchedDelim.length;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function parseClause(segment: string): LocalGoalClause | null {
  const trimmed = segment.trim().replace(/[.!]+$/, "").trim();
  if (!trimmed) return null;

  const fillWith = FILL_WITH_RE.exec(trimmed);
  if (fillWith) {
    const field = unquote(fillWith[1]!);
    const value = unquote(fillWith[2]!);
    if (field && value) return { kind: "fill", field, value };
  }

  const typeInto = TYPE_INTO_RE.exec(trimmed);
  if (typeInto) {
    const value = unquote(typeInto[1]!);
    const field = unquote(typeInto[2]!);
    if (field && value) return { kind: "fill", field, value };
  }

  const fillShort = FILL_SHORTHAND_RE.exec(trimmed);
  if (fillShort) {
    const field = unquote(fillShort[1]!);
    const value = unquote(fillShort[2]!);
    const firstValWord = value.split(/\s+/)[0]?.toLowerCase() ?? "";
    if (field && value && !["in", "with", "to", "into", "the"].includes(firstValWord)) {
      return { kind: "fill", field, value };
    }
  }

  const selectFrom = SELECT_FROM_RE.exec(trimmed);
  if (selectFrom) {
    const option = unquote(selectFrom[1]!);
    const field = unquote(selectFrom[2]!);
    if (option && field) return { kind: "select", option, field };
  }

  const selectBare = SELECT_BARE_RE.exec(trimmed);
  if (selectBare) {
    const option = unquote(selectBare[1]!);
    if (option) return { kind: "select", option };
  }

  const click = CLICK_RE.exec(trimmed);
  if (click) {
    const target = unquote(click[1]!);
    if (target) return { kind: "click", target };
  }

  return null;
}

/**
 * Parse an explicit arrow path (`A -> B`) or a deterministic 1-4 step
 * imperative goal (`fill Email with ada@test.com and click Submit`,
 * `pick alerts, fill date 2026-12-25, and click Save`) into local clauses.
 *
 * Returns `null` for free-form goals or anything whose clauses are not
 * unambiguously imperative (so they fall through to Jev / OCR / Vision).
 */
export function parseLocalGoalPlan(goal: string): { kind: "path" | "imperative"; clauses: LocalGoalClause[] } | null {
  const trimmed = goal.trim();
  if (!trimmed) return null;

  const arrowParts = trimmed.split(ARROW_PATH_SPLIT_RE);
  if (arrowParts.length >= 2) {
    if (arrowParts.some((part) => !part.trim())) return null;
    return {
      kind: "path",
      clauses: arrowParts.map((part) => ({ kind: "click", target: unquote(part) })),
    };
  }

  const segments = splitChainedClauses(trimmed);
  if (segments.length === 0 || segments.length > MAX_CHAINED_STEPS) return null;
  if (segments.length > 1 && segments.some((seg) => !LEADING_VERB_RE.test(seg))) return null;

  const clauses: LocalGoalClause[] = [];
  for (const seg of segments) {
    const parsed = parseClause(seg);
    if (!parsed) return null;
    clauses.push(parsed);
  }
  return { kind: "imperative", clauses };
}

function isEditableElement(el: ReflexElement): boolean {
  if (el.disabled) return false;
  if (el.editable === true) return true;
  const tag = (el.tagName ?? "").toLowerCase();
  const role = (el.role ?? "").toLowerCase();
  if (tag === "select" || el.checked != null || NON_EDITABLE_ROLE_RE.test(role)) return false;
  if (tag === "textarea" || tag === "input") return true;
  return EDITABLE_ROLE_RE.test(role);
}

function isSelectElement(el: ReflexElement): boolean {
  if (el.disabled) return false;
  const tag = (el.tagName ?? "").toLowerCase();
  const role = (el.role ?? "").toLowerCase();
  return tag === "select" || role === "combobox" || role === "listbox";
}

function fieldNamesOf(el: ReflexElement): string[] {
  const names: string[] = [];
  if (el.label.trim()) names.push(normalizeLocalLabel(el.label));
  if (el.placeholder?.trim()) names.push(normalizeLocalLabel(el.placeholder));
  return names;
}

function matchSelectOption(
  el: ReflexElement,
  wantedOption: string,
): { value: string; label: string } | null {
  const needle = normalizeLocalLabel(wantedOption);
  if (!needle) return null;
  const options = el.options;
  if (!options || options.length === 0) return null;
  const matches = options.filter(
    (opt) => normalizeLocalLabel(opt.value) === needle || normalizeLocalLabel(opt.label) === needle,
  );
  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Resolve one deterministic local clause against the live observation tree.
 * Returns `null` unless the clause matches a single unambiguous enabled control.
 */
export function resolveLocalClause(step: ReflexStep, clause: LocalGoalClause): LocalClauseMatch | null {
  const elements = step.observation.elements;

  if (clause.kind === "click") {
    const needle = normalizeLocalLabel(clause.target);
    if (!needle) return null;
    const matches = elements.filter((el) => !el.disabled && el.label.trim() && normalizeLocalLabel(el.label) === needle);
    if (matches.length !== 1) return null;
    const el = matches[0]!;
    return { action: { kind: "click", ref: el.ref }, label: el.label };
  }

  if (clause.kind === "fill") {
    const needle = normalizeLocalLabel(clause.field);
    if (!needle) return null;
    const matches = elements.filter((el) => isEditableElement(el) && fieldNamesOf(el).includes(needle));
    if (matches.length !== 1) return null;
    const el = matches[0]!;
    return {
      action: { kind: "fill", ref: el.ref, value: clause.value },
      label: el.label || el.placeholder || clause.field,
    };
  }

  // clause.kind === "select"
  if (clause.field) {
    const fieldNeedle = normalizeLocalLabel(clause.field);
    if (!fieldNeedle) return null;
    const selects = elements.filter((el) => isSelectElement(el) && fieldNamesOf(el).includes(fieldNeedle));
    if (selects.length !== 1) return null;
    const selectEl = selects[0]!;
    if (selectEl.options && selectEl.options.length > 0) {
      const matchedOpt = matchSelectOption(selectEl, clause.option);
      if (!matchedOpt) return null;
      return {
        action: { kind: "select", ref: selectEl.ref, option: matchedOpt.label, optionValue: matchedOpt.value },
        label: selectEl.label || clause.field,
      };
    }
    return {
      action: { kind: "select", ref: selectEl.ref, option: clause.option },
      label: selectEl.label || clause.field,
    };
  }

  // Bare `pick <option>` / `select <option>`: match uniquely against either a
  // `<select>` option OR a directly labeled control (radio, checkbox, option, button).
  const optionNeedle = normalizeLocalLabel(clause.option);
  if (!optionNeedle) return null;
  const candidates: LocalClauseMatch[] = [];
  for (const el of elements) {
    if (el.disabled) continue;
    if (isSelectElement(el) && el.options && el.options.length > 0) {
      const matchedOpt = matchSelectOption(el, clause.option);
      if (matchedOpt) {
        candidates.push({
          action: { kind: "select", ref: el.ref, option: matchedOpt.label, optionValue: matchedOpt.value },
          label: el.label || matchedOpt.label,
        });
      }
      continue;
    }
    if (el.label.trim() && normalizeLocalLabel(el.label) === optionNeedle) {
      candidates.push({
        action: { kind: "click", ref: el.ref },
        label: el.label,
      });
    }
  }
  return candidates.length === 1 ? candidates[0]! : null;
}
