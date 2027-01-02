/**
 * Pure helpers shared by ADE's agent-driveable surfaces (the built-in browser
 * and App Control). Everything here must stay dependency-free — no Electron,
 * no node built-ins — so both the Electron-hosted browser service and the
 * Electron-free App Control service (which also runs inside the headless
 * `ade` daemon) can import it.
 */

import type {
  AgentElementSnapshot,
  ComputerUseActionEffect,
} from "./types/agentObservation";

/** Every observation id starts with this prefix, which handles encode. */
export const AGENT_OBSERVATION_ID_PREFIX = "obs-";

/** Handles look like `obs-<timestamp>-<uuid>:e:<1-based index>`. */
const AGENT_ELEMENT_HANDLE_RE = /^(obs-[^:]+):e:(\d+)$/;

/**
 * Collapse a value into a filesystem-safe path segment. Observation ids and
 * session ids both flow into cache directory names, so this doubles as the
 * validator that keeps a handle from escaping its observation directory.
 */
export function sanitizeObservationPathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "unknown";
}

/** Stable element handle for an observation element index (1-based). */
export function formatObservationElementHandle(observationId: string, index: number): string {
  return `${observationId}:e:${index}`;
}

/**
 * Parse a stable element handle back into its observation id and element
 * index. Returns null for anything that is not a well-formed, path-safe handle.
 */
export function parseObservationElementHandle(
  handle: string,
): { observationId: string; index: number } | null {
  const match = AGENT_ELEMENT_HANDLE_RE.exec(handle.trim());
  if (!match) return null;
  const observationId = match[1] ?? "";
  if (sanitizeObservationPathSegment(observationId) !== observationId) return null;
  const index = Number.parseInt(match[2] ?? "", 10);
  if (!Number.isFinite(index) || index < 1) return null;
  return { observationId, index };
}

/** Clamp a caller-supplied integer into [min, max], falling back to `fallback`. */
export function clampObservationInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, raw));
}

const SHIFT_MODIFIER_BIT = 8;

const KEY_MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  opt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  super: 4,
  shift: SHIFT_MODIFIER_BIT,
};

type NamedKey = { key: string; code: string; windowsVirtualKeyCode: number; text?: string };

const NAMED_KEYS: Record<string, NamedKey> = {
  // Enter carries `text: "\r"`: Chromium turns a keyDown into the keypress
  // that submits a `<form>` only when the event has text. Without it, Enter
  // into a focused input did nothing.
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  insert: { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 },
  // A modifier pressed on its own (a page that reacts to a bare Shift press).
  shift: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
  control: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 },
  meta: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 },
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => {
      const name = `F${index + 1}`;
      return [name.toLowerCase(), { key: name, code: name, windowsVirtualKeyCode: 112 + index }];
    }),
  ),
};

/**
 * The CDP `Input.dispatchKeyEvent` payloads (down, then up) for a key name, a
 * single character, or a combination such as `Meta+n`, `Control+Shift+K` or
 * `Cmd+Enter`.
 *
 * Mirrors what a real key press sends, the way Puppeteer does: the down event
 * is `keyDown` with `text` when the key types a character (Enter types `"\r"`)
 * and `rawKeyDown` otherwise, and `modifiers` carries the held keys (Alt 1,
 * Control 2, Meta 4, Shift 8). A modifier other than Shift suppresses the
 * text, so `Meta+n` fires the page's shortcut handler instead of typing "n".
 * Shared by the built-in browser and App Control, so `press Enter` behaves the
 * same in an app as it does on a page.
 *
 * A key inside a native menu accelerator (an Electron `Menu` item's ⌘N) is
 * handled by the OS menu, not the page, and CDP key events do not reach it.
 *
 * Shift changes only a letter's case. For a shifted symbol, pass the symbol
 * itself (`"?"`, `"!"`), not `Shift+/` or `Shift+1`: the helper does not know
 * the keyboard layout. A multi-character name it does not know (for example
 * `PrintScreen`) throws rather than typing its first letter.
 */
export function keyEventsForAgentInput(input: string): {
  down: Record<string, unknown>;
  up: Record<string, unknown>;
} {
  // A single code point (an emoji is two UTF-16 units) is one key, as is.
  const raw = [...input].length === 1 ? input : input.trim();
  // `+` alone, or a trailing `+` ("Shift++"), names the plus key itself.
  const parts = raw.length > 1 ? raw.split(/\+(?!$)/) : [raw];
  let modifiers = 0;
  const keyPart = parts.length > 1 ? parts[parts.length - 1]! : raw;
  for (const part of parts.slice(0, -1)) {
    const bit = KEY_MODIFIER_BITS[part.trim().toLowerCase()];
    if (bit === undefined) throw new Error(`Unknown modifier "${part}" in key "${input}". Use Alt, Control, Meta or Shift.`);
    modifiers |= bit;
  }
  const shift = (modifiers & SHIFT_MODIFIER_BIT) !== 0;
  const typesText = (modifiers & ~SHIFT_MODIFIER_BIT) === 0;

  let base: NamedKey;
  const single = [...keyPart].length === 1;
  const named = keyPart === " " ? NAMED_KEYS.space : single ? undefined : NAMED_KEYS[keyPart.toLowerCase()];
  if (named) {
    base = named;
  } else if (!single) {
    throw new Error(`Unknown key "${keyPart}" in "${input}". Use a single character or a key name such as Enter, Tab, Escape, ArrowUp or F5.`);
  } else {
    const char = keyPart;
    const upper = char.toUpperCase();
    const typed = shift && /^[a-z]$/.test(char) ? upper : char;
    base = {
      key: typed,
      // A symbol's physical key depends on the layout, so it gets no `code`.
      code: /^[a-z]$/i.test(char) ? `Key${upper}` : /^[0-9]$/.test(char) ? `Digit${char}` : "",
      windowsVirtualKeyCode: upper.charCodeAt(0),
      text: typed,
    };
  }
  const common: Record<string, unknown> = {
    key: base.key,
    code: base.code,
    windowsVirtualKeyCode: base.windowsVirtualKeyCode,
    ...(modifiers ? { modifiers } : {}),
  };
  const editingCommands = macEditingCommandsForKey(base.key, modifiers);
  const text = typesText ? base.text : undefined;
  return {
    down: {
      type: text ? "keyDown" : "rawKeyDown",
      ...common,
      ...(text ? { text, unmodifiedText: text } : {}),
      ...(editingCommands ? { commands: editingCommands } : {}),
    },
    up: { type: "keyUp", ...common },
  };
}

/**
 * Chromium CDP on macOS requires explicit editing commands on `Input.dispatchKeyEvent`
 * for selection/navigation/clipboard chords (e.g. `Shift+ArrowLeft`, `Meta+a`) because
 * synthetic key events bypass AppKit's `NSStandardKeyBindingResponding` table.
 */
function macEditingCommandsForKey(key: string, modifiers: number): string[] | undefined {
  if (typeof process === "undefined" || process.platform !== "darwin") return undefined;
  const alt = (modifiers & 1) !== 0;
  const ctrl = (modifiers & 2) !== 0;
  const meta = (modifiers & 4) !== 0;
  const shift = (modifiers & 8) !== 0;
  if (shift && !ctrl && !meta && !alt) {
    switch (key) {
      case "ArrowLeft": return ["moveBackwardAndModifySelection"];
      case "ArrowRight": return ["moveForwardAndModifySelection"];
      case "ArrowUp": return ["moveUpAndModifySelection"];
      case "ArrowDown": return ["moveDownAndModifySelection"];
      case "Home": return ["moveToBeginningOfLineAndModifySelection"];
      case "End": return ["moveToEndOfLineAndModifySelection"];
      default: return undefined;
    }
  }
  if (shift && alt && !ctrl && !meta) {
    if (key === "ArrowLeft") return ["moveWordBackwardAndModifySelection"];
    if (key === "ArrowRight") return ["moveWordForwardAndModifySelection"];
    return undefined;
  }
  if (meta && !ctrl && !alt) {
    const lower = key.toLowerCase();
    if (!shift && lower === "a") return ["selectAll"];
    if (!shift && lower === "c") return ["copy"];
    if (!shift && lower === "x") return ["cut"];
    if (!shift && lower === "v") return ["paste"];
    if (!shift && lower === "z") return ["undo"];
    if (shift && lower === "z") return ["redo"];
    if (shift && key === "ArrowLeft") return ["moveToBeginningOfLineAndModifySelection"];
    if (shift && key === "ArrowRight") return ["moveToEndOfLineAndModifySelection"];
  }
  return undefined;
}

/**
 * True when a parsed key payload is a close-tab / close-window chord
 * (`Meta+w`, `Cmd+W`, `Control+w`, with or without Shift). Valid page
 * shortcuts like `Meta+k` or `Control+a` are unaffected.
 */
export function isWindowCloseKeyEvents(events: { down: Record<string, unknown> }): boolean {
  const code = events.down.code;
  if (code !== "KeyW") return false;
  const modifiers = typeof events.down.modifiers === "number" ? events.down.modifiers : 0;
  const hasPrimaryModifier = (modifiers & (2 | 4)) !== 0;
  const hasAlt = (modifiers & 1) !== 0;
  return hasPrimaryModifier && !hasAlt;
}

/** Fast initial poll cadence for browser and App Control wait loops. */
export function agentWaitPollIntervalMs(elapsedMs: number): number {
  if (elapsedMs < 350) return 40;
  if (elapsedMs < 800) return 100;
  if (elapsedMs < 2_000) return 250;
  return 1_000;
}

export type ObservedHandleBinding = {
  element: AgentElementSnapshot;
  url?: string | null;
  timeOrigin?: number | null;
};

/** A positional selector alone cannot distinguish two reordered, unnamed editors. */
export function canIgnoreEditorText(element: AgentElementSnapshot): boolean {
  return Boolean(element.editable && (element.label || element.context
    || (element.selector && !/:nth-(?:child|of-type)\(/.test(element.selector))));
}

/** Serializes an `ObservedHandleBinding` for atomic in-page pre-mutation verification inside `AGENT_DOM_COLLECTOR_FUNCTION`. */
export function observedTargetBindingForCollector(observed: ObservedHandleBinding | null) {
  if (!observed) return undefined;
  return {
    url: observed.url ?? null,
    timeOrigin: typeof observed.timeOrigin === "number" && Number.isFinite(observed.timeOrigin) ? observed.timeOrigin : null,
    editable: canIgnoreEditorText(observed.element),
    tagName: observed.element.tagName ?? null,
    role: observed.element.role ?? null,
    testId: observed.element.testId ?? null,
    href: observed.element.href ?? null,
    label: observed.element.label ?? null,
    text: observed.element.text ?? null,
    context: observed.element.context ?? null,
    framePath: observed.element.framePath ?? [],
    shadowPath: observed.element.shadowPath ?? [],
  };
}

/**
 * Shared target-identity and reachability guard for browser and App Control
 * actions. Enforces document binding (`url` + `timeOrigin`), element identity
 * (including row/container `context` so recycled rows are rejected), and
 * pointer reachability (including covered non-handle targets).
 */
export function verifyAgentElementTarget(
  observed: ObservedHandleBinding | null,
  current: AgentElementSnapshot,
  options: {
    pointer?: boolean;
    reachable?: unknown;
    blocker?: string | null;
    currentUrl?: string | null;
    currentTimeOrigin?: number | null;
  } = {},
): void {
  if (observed) {
    if (observed.url && options.currentUrl && observed.url !== options.currentUrl) {
      throw new Error("The observed page URL changed since this handle was captured. Observe again before acting.");
    }
    if (
      typeof observed.timeOrigin === "number"
      && Number.isFinite(observed.timeOrigin)
      && typeof options.currentTimeOrigin === "number"
      && Number.isFinite(options.currentTimeOrigin)
      && observed.timeOrigin !== options.currentTimeOrigin
    ) {
      throw new Error("The observed document reloaded since this handle was captured. Observe again before acting.");
    }
    if (options.pointer && options.reachable !== true) {
      const blocker = typeof options.blocker === "string" && options.blocker.trim() ? options.blocker.trim() : null;
      throw new Error(
        blocker
          ? `The observed control is covered by ${blocker}. Observe again before clicking.`
          : "The observed control is covered or out of view. Observe again before clicking.",
      );
    }
    const baseKeys = ["tagName", "role", "testId", "href", "label", "text"] as const;
    if (
      baseKeys.some((key) => {
        if (key === "text" && canIgnoreEditorText(observed.element) && current.editable) return false;
        return (observed.element[key] ?? null) !== (current[key] ?? null);
      })
      || JSON.stringify(observed.element.framePath ?? []) !== JSON.stringify(current.framePath ?? [])
      || JSON.stringify(observed.element.shadowPath ?? []) !== JSON.stringify(current.shadowPath ?? [])
    ) {
      throw new Error("The observed control changed. Observe again before acting.");
    }
    if ((observed.element.context ?? null) !== (current.context ?? null)) {
      throw new Error("The observed control's row or container context changed (recycled or reordered item). Observe again before acting.");
    }
    return;
  }
  if (options.pointer && options.reachable === false) {
    const blocker = typeof options.blocker === "string" && options.blocker.trim() ? options.blocker.trim() : null;
    throw new Error(
      blocker
        ? `Matching element is covered by ${blocker} and cannot be clicked. Dismiss the covering element or scroll before clicking.`
        : "Matching element is covered or out of view and cannot be clicked. Scroll or dismiss covering overlays before clicking.",
    );
  }
}

/**
 * Idempotent in-page `fetch`/`XMLHttpRequest` in-flight activity tracker.
 *
 * Stored under a global Symbol so it installs at most once per document and
 * never double-wraps `fetch` or `XMLHttpRequest.prototype.send`. Never captures
 * URLs, headers, or bodies — only request count and timestamps, with a 30s
 * orphan expiry so hung streams never wedge settle forever.
 */
export const INSTALL_IN_PAGE_NETWORK_TRACKER_SNIPPET = String.raw`(() => {
  const sym = Symbol.for("__adeCuaNetTrackerV1");
  const existing = window[sym];
  if (existing && typeof existing.pendingCount === "function") return existing;
  const active = new Map();
  let nextId = 1;
  let lastActivityAt = performance.now();
  const ORPHAN_MS = 30000;
  const prune = () => {
    const now = performance.now();
    for (const [id, started] of active) {
      if (now - started > ORPHAN_MS) active.delete(id);
    }
  };
  const listeners = new Set();
  const notify = () => {
    lastActivityAt = performance.now();
    for (const fn of listeners) {
      try { fn(); } catch {}
    }
  };
  const begin = () => {
    prune();
    const id = nextId++;
    active.set(id, performance.now());
    notify();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      active.delete(id);
      notify();
    };
  };
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    try {
      window.fetch = function(...args) {
        const end = begin();
        try {
          const promise = origFetch.apply(this, args);
          if (promise && typeof promise.then === "function") {
            promise.then(end, end);
          } else {
            end();
          }
          return promise;
        } catch (err) {
          end();
          throw err;
        }
      };
    } catch {}
  }
  if (typeof XMLHttpRequest === "function" && XMLHttpRequest.prototype && typeof XMLHttpRequest.prototype.send === "function") {
    const origSend = XMLHttpRequest.prototype.send;
    try {
      XMLHttpRequest.prototype.send = function(...args) {
        const end = begin();
        const finish = () => {
          this.removeEventListener("loadend", finish);
          this.removeEventListener("abort", finish);
          this.removeEventListener("error", finish);
          end();
        };
        this.addEventListener("loadend", finish, { once: true });
        this.addEventListener("abort", finish, { once: true });
        this.addEventListener("error", finish, { once: true });
        try {
          return origSend.apply(this, args);
        } catch (err) {
          finish();
          throw err;
        }
      };
    } catch {}
  }
  const tracker = {
    pendingCount: () => { prune(); return active.size; },
    lastActivityAt: () => lastActivityAt,
    subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
  try {
    Object.defineProperty(window, sym, { value: tracker, configurable: false, enumerable: false, writable: false });
  } catch {
    window[sym] = tracker;
  }
  return tracker;
})()`;

/**
 * In-page element collector. Evaluated through CDP `Runtime.evaluate` in the
 * target page (a browser tab, or an Electron renderer under App Control).
 *
 * It returns a bounded, stably ordered list of interactive elements with
 * `framePath` / `shadowPath` context so a caller can re-locate an element in a
 * later evaluation, plus an optional `locate` mode that resolves, scrolls into
 * view, focuses, selects, or clears a single target.
 */
export const AGENT_DOM_COLLECTOR_FUNCTION = String.raw`
function(inputArg) {
  const input = inputArg && typeof inputArg === "object" ? inputArg : {};
  const locate = input.locate && typeof input.locate === "object" ? input.locate : null;
  if (input.readyState === true && !locate) {
    return { readyState: document.readyState };
  }
  const maxElements = Math.max(1, Math.min(200, Number(input.maxElements) || 80));
  const shouldFocus = input.focus === true;
  const shouldSelect = input.select === true;
  const shouldClear = input.clear === true;
  const editableRequired = input.editableRequired === true;
  const allowAmbiguousText = input.allowAmbiguousText === true;
  const visibilityOnly = input.visibilityOnly === true;
  // The whole page, not only what the window shows (observe --full). A
  // handle from such a list is found again by its place in the same list.
  const wholePage = input.wholePage === true;
  const locateInWholePage = Boolean(locate && locate.wholePage === true);
  const requiresPointerEvents = input.pointer === true || shouldFocus;
  const inputProbeSalt = typeof input.inputProbeSalt === "string" && input.inputProbeSalt.length > 0
    ? input.inputProbeSalt
    : null;
  const includePageGuard = input.includePageGuard === true;
  // Arm the idempotent in-page fetch/XHR counter once per document so a
  // subsequent settle sees requests started by a click/fill from ms 0.
  try { ${INSTALL_IN_PAGE_NETWORK_TRACKER_SNIPPET}; } catch {}` + String.raw`
  const interactiveSelector = [
    "a[href]",
    "button",
    "input",
    "select",
    "textarea",
    "summary",
    "[contenteditable]:not([contenteditable='false'])",
    "[role='button']",
    "[role='link']",
    "[role='menuitem']",
    "[role='menuitemcheckbox']",
    "[role='menuitemradio']",
    "[role='option']",
    "[role='row']",
    "[role='treeitem']",
    "[role='gridcell']",
    "[role='textbox']",
    "[role='tab']",
    "[role='checkbox']",
    "[role='radio']",
    "[role='switch']",
    "[tabindex]:not([tabindex='-1'])",
    "[onclick]"
  ].join(",");
  const normalizeText = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const lowerText = (value) => normalizeText(value).toLowerCase();
  // Empty rendered text can mean all descendants are hidden. Only fall back
  // to textContent for elements without innerText (for example, SVG).
  const renderedText = (node) => node.innerText ?? node.textContent;
  const arrayEquals = (left, right) => {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((entry, index) => entry === right[index]);
  };
  const numberPath = (value) => Array.isArray(value)
    ? value.map((entry) => Number(entry)).filter((entry) => Number.isFinite(entry) && entry >= 0).map((entry) => Math.floor(entry))
    : null;
  const stringPath = (value) => Array.isArray(value)
    ? value.map((entry) => normalizeText(entry)).filter(Boolean)
    : null;
  const escapeIdent = (value) => {
    if (window.CSS && typeof window.CSS.escape === "function") return window.CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  };
  const quoteAttr = (value) => String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
  const selectorFor = (node) => {
    const root = node.getRootNode?.() || node.ownerDocument;
    const parts = [];
    const unique = () => {
      try {
        const matches = root.querySelectorAll(parts.join(" > "));
        return matches.length === 1 && matches[0] === node;
      } catch { return false; }
    };
    for (let current = node; current; current = current.parentElement) {
      parts.unshift(escapeIdent(current.localName || current.tagName.toLowerCase()));
      if (current.id) {
        parts[0] += "#" + escapeIdent(current.id);
        if (unique()) break;
      }
      let qualified = Boolean(current.id);
      for (const attr of ["data-testid", "data-test-id", "data-cy", "name", "type"]) {
        const value = current.getAttribute(attr);
        if (!value) continue;
        qualified = true;
        parts[0] += "[" + attr + "=\"" + escapeIdent(value) + "\"]";
        if (unique()) return parts.join(" > ");
      }
      if (!qualified && unique()) break;
      const parent = current.parentNode;
      if (parent && parent.children.length > 1) {
        parts[0] += ":nth-child(" + (Array.prototype.indexOf.call(parent.children, current) + 1) + ")";
        if (unique()) break;
      }
    }
    return parts.join(" > ");
  };
  let rectCache = new WeakMap();
  let styleCache = new WeakMap();
  const clearLayoutCaches = () => {
    rectCache = new WeakMap();
    styleCache = new WeakMap();
  };
  const computedStyleFor = (node, ctx) => {
    let style = styleCache.get(node);
    if (style === undefined) {
      style = (ctx.win || window).getComputedStyle(node) || null;
      styleCache.set(node, style);
    }
    return style;
  };
  const rectFor = (node, ctx) => {
    if (!node || typeof node.getBoundingClientRect !== "function") return null;
    let raw = rectCache.get(node);
    if (raw === undefined) {
      raw = node.getBoundingClientRect() || null;
      rectCache.set(node, raw);
    }
    if (!raw) return null;
    return {
      x: raw.x + ctx.offsetX,
      y: raw.y + ctx.offsetY,
      left: raw.left + ctx.offsetX,
      top: raw.top + ctx.offsetY,
      right: raw.right + ctx.offsetX,
      bottom: raw.bottom + ctx.offsetY,
      width: raw.width,
      height: raw.height
    };
  };
  const isFadingOut = (node, ctx) => {
    const win = ctx.win || window;
    for (let cur = node, depth = 0; cur && cur.nodeType === Node.ELEMENT_NODE && depth < 6; cur = cur.parentElement, depth += 1) {
      const style = computedStyleFor(cur, ctx);
      if (!style) continue;
      const opacity = Number(style.opacity || "1");
      let animDirection = 0;
      if (opacity < 0.99 && typeof cur.getAnimations === "function") {
        try {
          for (const anim of cur.getAnimations()) {
            if (anim.playState !== "running") continue;
            const effect = anim.effect;
            if (!effect || typeof effect.getKeyframes !== "function") continue;
            const frames = effect.getKeyframes();
            const timing = typeof effect.getTiming === "function" ? effect.getTiming() : null;
            const dir = timing && typeof timing.direction === "string" ? timing.direction : "normal";
            const reversed = (dir === "reverse" || dir === "alternate-reverse") !== (typeof anim.playbackRate === "number" && anim.playbackRate < 0);
            const targetFrame = frames.length ? (reversed ? frames[0] : frames[frames.length - 1]) : null;
            if (targetFrame && targetFrame.opacity !== undefined) {
              const targetOpacity = Number(targetFrame.opacity);
              if (targetOpacity <= 0.05) { animDirection = -1; break; }
              if (targetOpacity >= 0.5) animDirection = 1;
            }
          }
        } catch {}
      }
      if (animDirection === -1) return true;
      if (animDirection === 1) continue;
      if (opacity <= 0.08) return true;
      const doc = win && win.document ? win.document : document;
      if (doc && (cur === doc.body || cur === doc.documentElement)) break;
    }
    return false;
  };
  const hidesText = (node, ctx) => {
    const style = computedStyleFor(node, ctx);
    return !style || style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") <= 0.01;
  };
  const clipsText = (node, ctx) => {
    const style = computedStyleFor(node, ctx);
    if (style.clip === "rect(0px, 0px, 0px, 0px)") return true;
    if (typeof style.clipPath === "string" && /inset\(\s*50%/i.test(style.clipPath)) return true;
    if (style.overflow !== "hidden") return false;
    const rect = rectFor(node, ctx);
    return rect && rect.width <= 1.5 && rect.height <= 1.5;
  };
  // A zero-size ancestor can still have visible children, but a clipped
  // ancestor hides them even when they have their own full-size boxes.
  const inHiddenSubtree = (node, ctx, allowClipped = false) => {
    for (let el = node; el; el = el.parentElement) {
      if (el.hasAttribute("inert") || hidesText(el, ctx) || (!allowClipped && clipsText(el, ctx))) return true;
    }
    return false;
  };
  const isVisuallyHiddenNode = (node, ctx) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    if (hidesText(node, ctx)) return true;
    const style = computedStyleFor(node, ctx);
    // Neither display:contents nor a line break needs a box to affect text.
    if (style.display === "contents" || node.tagName === "BR") return false;
    const rect = rectFor(node, ctx);
    return !rect || rect.width <= 0 || rect.height <= 0 || clipsText(node, ctx);
  };
  const pseudoContentFor = (node, ctx) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return "";
    const win = ctx.win || window;
    const parts = [];
    for (const pseudo of ["::before", "::after"]) {
      try {
        const raw = win.getComputedStyle(node, pseudo)?.content;
        if (!raw || raw === "none" || raw === "normal" || raw === '""' || raw === "''") continue;
        const unquoted = raw.replace(/^["']|["']$/g, "").replace(/\\"/g, '"').trim();
        if (unquoted) parts.push(unquoted);
      } catch {}
    }
    return normalizeText(parts.join(" "));
  };
  const walkVisibleText = (node, opts) => {
    const doc = node.ownerDocument || document;
    const { ctx, exclude, isHidden } = opts;
    const view = ctx ? null : (doc && doc.defaultView ? doc.defaultView : window);
    const parts = [];
    const visit = (current, depth) => {
      if (!current || depth > 24 || current === exclude) return;
      if (current.nodeType === Node.TEXT_NODE) {
        parts.push(current.textContent || "");
        return;
      }
      if (current.nodeType !== Node.ELEMENT_NODE) return;
      if (depth > 0) {
        if (current.hasAttribute("inert")) return;
        if (isHidden?.(current, ctx)) return;
      }
      if (current.tagName === "BR") {
        parts.push(" ");
        return;
      }
      let isBlock = false;
      if (depth > 0) {
        const st = ctx ? computedStyleFor(current, ctx) : view.getComputedStyle(current);
        isBlock = Boolean(st && !String(st.display || "inline").startsWith("inline"));
        if (isBlock) parts.push(" ");
      }
      for (let child = current.firstChild; child; child = child.nextSibling) {
        visit(child, depth + 1);
      }
      if (isBlock) parts.push(" ");
    };
    visit(node, 0);
    return parts.join("");
  };
  const visibleOwnText = (node, ctx) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return "";
    const text = normalizeText(walkVisibleText(node, { ctx, isHidden: isVisuallyHiddenNode }));
    if (text) return text;
    return pseudoContentFor(node, ctx);
  };
  const isVisuallyVisible = (node, ctx) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE || typeof node.getBoundingClientRect !== "function") return false;
    const rect = rectFor(node, ctx);
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    // Inert content takes no input: a click aimed at it lands on whatever is
    // drawn over it (a panel kept mounted behind the one on screen).
    if (typeof node.closest === "function" && node.closest("[inert]")) return false;
    const style = computedStyleFor(node, ctx);
    if (!style || style.display === "none" || style.visibility === "hidden") return false;
    if (Number(style.opacity || "1") <= 0.01) return false;
    if (isFadingOut(node, ctx)) return false;
    return true;
  };
  const isDisplayed = (node, ctx) => {
    if (!isVisuallyVisible(node, ctx)) return false;
    const style = computedStyleFor(node, ctx);
    return Boolean(style && style.pointerEvents !== "none");
  };
  const isLocateMatchVisible = (node, ctx) => {
    if (visibilityOnly) return isVisuallyVisible(node, ctx);
    if (requiresPointerEvents) return isDisplayed(node, ctx);
    if (typeof node.matches === "function" && node.matches(interactiveSelector)) {
      return isDisplayed(node, ctx);
    }
    return isVisuallyVisible(node, ctx);
  };
  const describeHiddenReason = (node, ctx) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return "not-element";
    if (typeof node.closest === "function" && node.closest("[inert]")) return "inert";
    const style = computedStyleFor(node, ctx);
    if (style) {
      if (style.display === "none") return "display:none";
      if (style.visibility === "hidden") return "visibility:hidden";
      if (Number(style.opacity || "1") <= 0.01) return "opacity:0";
    }
    const rect = rectFor(node, ctx);
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      for (let cur = node.parentElement; cur; cur = cur.parentElement) {
        const parentStyle = computedStyleFor(cur, ctx);
        if (parentStyle && parentStyle.display === "none") return "display:none";
        if (parentStyle && parentStyle.visibility === "hidden") return "visibility:hidden";
      }
      return "zero-size";
    }
    if (style && style.pointerEvents === "none") return "pointer-events:none";
    return "hidden";
  };
  const formatHiddenSummary = (hiddenReasons) => {
    const counts = new Map();
    for (const reason of hiddenReasons) {
      counts.set(reason, (counts.get(reason) || 0) + 1);
    }
    const parts = Array.from(counts.entries())
      .slice(0, 3)
      .map(([reason, count]) => {
        const label = reason === "pointer-events:none" ? "matched element has pointer-events: none" : reason;
        return count > 1 ? count + " " + label : label;
      });
    const n = hiddenReasons.length;
    return "No matching element was found (" + n + " hidden " + (n === 1 ? "match" : "matches")
      + (parts.length ? ": " + parts.join(", ") : "")
      + "). Scope the selector to the visible section or observe + --handle.";
  };
  const rectInView = (rect) =>
    rect.right >= 0 && rect.bottom >= 0 && rect.left <= window.innerWidth && rect.top <= window.innerHeight;
  const intersectsViewport = (node, ctx) => {
    const rect = rectFor(node, ctx);
    return Boolean(rect) && rectInView(rect);
  };
  // Whether an element belongs in the list: in view, or in a whole-page read,
  // brought into view by scrolling up or down. A closed drawer or toast fixed
  // off screen, and a skip link parked at -9999px, never are.
  const isListed = (node, rect, ctx, whole) => {
    if (rectInView(rect)) return true;
    if (!whole || rect.right < 0 || rect.left > window.innerWidth) return false;
    let scrollable = rect.top > window.innerHeight || window.scrollY > 0;
    for (let el = node; el && el.nodeType === Node.ELEMENT_NODE; el = el.parentElement) {
      const style = computedStyleFor(el, ctx);
      if (style && style.position === "fixed") return false;
      if (el !== node && el.scrollTop > 0) scrollable = true;
    }
    return scrollable;
  };
  // Whether input sent at the element's center lands on it: the center is in
  // the window, and the topmost element there is this one or inside it. An
  // element can intersect the window and still miss this: only its edge shows,
  // or a scrolling list clips it, or something covers it. A click at its
  // center then hits whatever is there instead.
  const targetReachability = (node, ctx) => {
    const rect = rectFor(node, ctx);
    if (!rect || rect.width <= 0 || rect.height <= 0) return { reachable: false, blocker: "zero-size target" };
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    if (cx < 0 || cy < 0 || cx > window.innerWidth || cy > window.innerHeight) {
      return { reachable: false, blocker: "outside the viewport" };
    }
    const local = node.getBoundingClientRect();
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    const hitter = root && typeof root.elementFromPoint === "function" ? root : node.ownerDocument;
    if (!hitter || typeof hitter.elementFromPoint !== "function") return { reachable: true, blocker: null };
    const hit = hitter.elementFromPoint(local.x + local.width / 2, local.y + local.height / 2);
    if (!hit) return { reachable: false, blocker: "no hit target at center" };
    if (hit === node || node.contains(hit)) return { reachable: true, blocker: null };
    const tag = hit.tagName ? hit.tagName.toLowerCase() : "element";
    const role = typeof hit.getAttribute === "function" ? hit.getAttribute("role") : null;
    const label = labelFor(hit);
    const sel = selectorFor(hit);
    const parts = [role || tag, label ? JSON.stringify(label.slice(0, 60)) : null, sel ? "(" + sel + ")" : null].filter(Boolean);
    return { reachable: false, blocker: parts.join(" ").replace(/\s+/g, " ").trim() || tag, blockerFading: isFadingOut(hit, ctx) };
  };
  const centerReachable = (node, ctx) => targetReachability(node, ctx).reachable;
  const findByIdInRoot = (node, id) => {
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (root) {
      if (typeof root.getElementById === "function") {
        const found = root.getElementById(id);
        if (found) return found;
      } else if (typeof root.querySelector === "function") {
        try {
          const found = root.querySelector("#" + escapeIdent(id));
          if (found) return found;
        } catch {}
      }
    }
    const doc = node.ownerDocument || document;
    return doc && typeof doc.getElementById === "function" ? doc.getElementById(id) : null;
  };
  const findLabelForId = (node, id) => {
    const selector = "label[for=\"" + quoteAttr(id) + "\"]";
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
    if (root && typeof root.querySelector === "function") {
      try {
        const found = root.querySelector(selector);
        if (found) return found;
      } catch {}
    }
    const doc = node.ownerDocument || document;
    return doc && typeof doc.querySelector === "function" ? doc.querySelector(selector) : null;
  };
  const labelledByText = (node) => {
    const ids = normalizeText(node.getAttribute("aria-labelledby"));
    if (!ids) return "";
    return ids
      .split(/\s+/)
      .map((id) => normalizeText(findByIdInRoot(node, id)?.textContent))
      .filter(Boolean)
      .join(" ");
  };
  const labelContext = (node) => ({ win: node.ownerDocument?.defaultView || window, offsetX: 0, offsetY: 0 });
  // Native labels can contain a hidden status or an editor's current value.
  // An explicit aria-labelledby reference is a separate accessible name.
  const nativeLabelText = (label, exclude = null) => {
    if (!label) return "";
    const ctx = labelContext(label);
    // A clipped screen-reader label still names its field.
    if (inHiddenSubtree(label, ctx, true)) return "";
    return normalizeText(walkVisibleText(label, { ctx, exclude, isHidden: hidesText }));
  };
  const wordsDisjoint = (a, b) => {
    const wa = new Set(lowerText(a).match(/[a-z0-9]{2,}/g) || []);
    const wb = lowerText(b).match(/[a-z0-9]{2,}/g) || [];
    if (!wa.size || !wb.length) return false;
    return !wb.some((w) => wa.has(w));
  };
  const labelFor = (node, { ctx, precomputedOwnText, inferFromSiblings = true } = {}) => {
    const id = node.getAttribute("id");
    const explicitLabel = id ? nativeLabelText(findLabelForId(node, id)) : "";
    const label = node.closest("label");
    const textEditor = node.localName === "textarea" || isContentEditableNode(node);
    const implicitLabel = nativeLabelText(label, textEditor ? node : null);
    const ariaLabel = normalizeText(node.getAttribute("aria-label"));
    const tag = node.tagName ? node.tagName.toLowerCase() : "";
    const role = String(node.getAttribute("role") || "").toLowerCase();
    const isTextControl = !textEditor && (
      tag === "button" || tag === "a" || role === "button" || role === "link"
      || role === "option" || role === "tab" || role === "menuitem"
    );
    const visibleText = ctx && !textEditor
      ? (precomputedOwnText !== undefined ? precomputedOwnText : visibleOwnText(node, ctx))
      : "";
    // When a button/link has non-empty rendered visible text and a completely
    // contradictory aria-label (lying/stale accessibility label), visible text is truth.
    if (isTextControl && visibleText && ariaLabel && wordsDisjoint(ariaLabel, visibleText)) {
      return visibleText.slice(0, 300);
    }
    // For form fields in a compact 2-child wrapper (e.g. <div><span>Amount</span><input .../></div>),
    // prefer the visible sibling label over a contradictory lying aria-label/placeholder
    // (or when the bare input has no accessible name at all).
    const labelledBy = labelledByText(node);
    const isFieldControl = tag === "input" || tag === "textarea" || tag === "select";
    const fieldCtx = ctx || (isFieldControl ? labelContext(node) : null);
    const isVisibleSibling = (el) => Boolean(
      el
      && el.nodeType === Node.ELEMENT_NODE
      && !el.hasAttribute("inert")
      && !isVisuallyHiddenNode(el, fieldCtx),
    );
    if (inferFromSiblings && isFieldControl && !explicitLabel && !implicitLabel && !labelledBy && node.parentElement) {
      const parent = node.parentElement;
      if (parent.children && parent.children.length === 2) {
        const sibling = parent.children[0] === node ? parent.children[1] : parent.children[0];
        if (isVisibleSibling(sibling) && !/^(input|textarea|select|button)$/i.test(sibling.tagName || "")) {
          const sibText = visibleOwnText(sibling, fieldCtx);
          const candidateAttr = ariaLabel || normalizeText(node.getAttribute("placeholder"));
          if (sibText && sibText.length <= 60 && (!candidateAttr || wordsDisjoint(candidateAttr, sibText))) {
            return sibText.slice(0, 300);
          }
        }
      }
      // Bare-div forms stacked inside a shared parent (e.g. <div>Full name</div><input/>):
      // when the input has no accessible name at all, read a short preceding label element.
      const prev = node.previousElementSibling;
      if (
        isVisibleSibling(prev) && !ariaLabel && !node.getAttribute("placeholder")
        && !/^(input|textarea|select|button|a|form|table|ul|ol)$/i.test(prev.tagName || "")
        && (prev.childElementCount ?? 0) <= 1
      ) {
        const prevText = visibleOwnText(prev, fieldCtx);
        if (prevText && prevText.length <= 60) {
          return prevText.slice(0, 300);
        }
      }
    }
    return normalizeText(
      ariaLabel
      || labelledBy
      || explicitLabel
      || implicitLabel
      || node.getAttribute("placeholder")
      || node.getAttribute("title")
      || node.getAttribute("alt")
      || node.getAttribute("name")
      || (textEditor ? "" : visibleText || renderedText(node))
    ).slice(0, 300) || null;
  };
  const testIdFor = (node) => node.getAttribute("data-testid")
    || node.getAttribute("data-test-id")
    || node.getAttribute("data-cy")
    || null;
  const valueFor = (node) => {
    const tag = node && node.tagName ? node.tagName.toLowerCase() : "";
    if (tag !== "input" && tag !== "textarea" && tag !== "select") return null;
    if (tag === "input" && String(node.type || "").toLowerCase() === "password") return null;
    // Never a value ADE filled from Passwords (even once a "show password"
    // toggle makes it a text field), a one-time code or a card number.
    if (node.hasAttribute && node.hasAttribute("data-ade-vault-filled")) return null;
    const autocomplete = String(node.getAttribute && node.getAttribute("autocomplete") || "").toLowerCase();
    if (/(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc)(\s|$)/.test(autocomplete)) return null;
    return String(node.value || "").slice(0, 300) || null;
  };
  const disabledFor = (node) => "disabled" in node ? Boolean(node.disabled) : null;
  // The text a node shows, without what sits in an inert subtree inside it.
  // innerText and textContent both include inert text, so a container holding
  // a hidden panel would otherwise "contain" that panel's labels.
  const hasInertInside = (node) => typeof node.querySelector === "function" && Boolean(node.querySelector("[inert]"));
  const textOutsideInert = (node, exclude) => walkVisibleText(node, { ctx: null, exclude });
  const PRIMARY_CONTEXT_SELECTOR = "[role='row'],tr,li,[role='listitem'],[role='dialog'],[role='alertdialog'],dialog";
  const FALLBACK_CONTEXT_SELECTOR = "article,section";
  const extractContainerContext = (container, isSectionLike, editor) => {
    if (!container || container.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = container.tagName ? container.tagName.toLowerCase() : "";
    const role = typeof container.getAttribute === "function" ? String(container.getAttribute("role") || "").toLowerCase() : "";
    const isDialog = tag === "dialog" || role === "dialog" || role === "alertdialog";
    if (isDialog || isSectionLike) {
      const aria = normalizeText(
        (typeof container.getAttribute === "function" ? container.getAttribute("aria-label") : "")
        || labelledByText(container)
      );
      if (aria) return aria.slice(0, 140);
      if (typeof container.querySelector === "function") {
        const heading = container.querySelector("h1,h2,h3,h4,h5,h6,[role='heading']");
        const headingText = heading ? normalizeText(renderedText(heading)) : "";
        if (headingText) return headingText.slice(0, 140);
      }
    }
    const raw = editor || hasInertInside(container)
      ? textOutsideInert(container, editor) : renderedText(container);
    return normalizeText(raw).slice(0, 140);
  };
  const contextFor = (node, label, text, ctx) => {
    if (!node || !node.parentElement || typeof node.parentElement.closest !== "function") return null;
    const editor = node.localName === "textarea" || isContentEditableNode(node) ? node : null;
    const selfLower = lowerText(label || (!editor && text) || "");
    const trySelector = (selector, isSectionLike) => {
      let current = node.parentElement;
      for (let hops = 0; current && hops < 4; hops += 1) {
        const container = typeof current.closest === "function" ? current.closest(selector) : null;
        if (!container) return null;
        const candidate = extractContainerContext(container, isSectionLike, editor);
        if (candidate && lowerText(candidate) !== selfLower) return candidate;
        current = container.parentElement;
      }
      return null;
    };
    const primary = trySelector(PRIMARY_CONTEXT_SELECTOR, false) || trySelector(FALLBACK_CONTEXT_SELECTOR, true);
    if (primary) return primary;
    // Compact label+control field row (e.g. <div><span>Amount</span><input .../></div>):
    // surface the visible sibling label as context so swapped aria-labels/placeholders can be disambiguated.
    const parent = node.parentElement;
    if (parent && parent.children && parent.children.length >= 2 && parent.children.length <= 3) {
      const siblingTexts = [];
      for (const child of Array.from(parent.children)) {
        if (child === node || child.contains(node)) continue;
        if (child.hasAttribute("inert") || (ctx && isVisuallyHiddenNode(child, ctx))) continue;
        const t = ctx ? visibleOwnText(child, ctx) : normalizeText(renderedText(child));
        if (t && t.length <= 80) siblingTexts.push(t);
      }
      const joined = normalizeText(siblingTexts.join(" ")).slice(0, 140);
      if (joined && lowerText(joined) !== selfLower) return joined;
    }
    return null;
  };
  const describe = (node, index, ctx) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
    const rect = rectFor(node, ctx);
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const ownText = visibleOwnText(node, ctx);
    const text = (ownText || normalizeText(renderedText(node))).slice(0, 300) || null;
    const label = labelFor(node, { ctx, precomputedOwnText: ownText });
    const context = contextFor(node, label, text, ctx);
    const tagName = node.tagName ? node.tagName.toLowerCase() : null;
    const ariaChecked = node.getAttribute("aria-checked");
    const mixed = ariaChecked === "mixed" || (node.type === "checkbox" && node.indeterminate);
    const editableNode = resolveEditableNode(node);
    const editable = Boolean(editableNode && editableNode === node && tagName !== "select");
    const reach = targetReachability(node, ctx);
    const covered = !reach.reachable && reach.blocker && reach.blocker !== "outside the viewport";
    const fadingOut = isFadingOut(node, ctx);
    let options;
    if (tagName === "select" && node.options && typeof node.options.length === "number") {
      options = [];
      for (let i = 0; i < node.options.length && options.length < 24; i += 1) {
        const opt = node.options[i];
        if (!opt || opt.disabled) continue;
        const optValue = normalizeText(opt.value).slice(0, 80);
        const optLabel = normalizeText(opt.label || opt.textContent).slice(0, 80);
        if (optValue || optLabel) options.push({ value: optValue, label: optLabel || optValue });
      }
      if (!options.length) options = undefined;
    }
    return {
      index,
      framePath: ctx.framePath.length ? ctx.framePath : undefined,
      shadowPath: ctx.shadowPath.length ? ctx.shadowPath : undefined,
      tagName,
      role: node.getAttribute("role"),
      label,
      text,
      ...(context ? { context } : {}),
      value: valueFor(node),
      placeholder: normalizeText(node.getAttribute("placeholder")).slice(0, 300) || null,
      selector: selectorFor(node),
      testId: testIdFor(node),
      href: tagName === "a" ? node.href : null,
      disabled: disabledFor(node) || node.getAttribute("aria-disabled") === "true",
      ...(covered ? { covered: true, coveredBy: reach.blocker } : {}),
      ...(wholePage ? { offscreen: !isInShownFrame(ctx) || !rectInView(rect) } : {}),
      ...(fadingOut ? { fadingOut: true } : {}),
      mixed: Boolean(mixed),
      checked: mixed ? null : ["true", "false"].includes(ariaChecked)
        ? ariaChecked === "true"
        : ["checkbox", "radio"].includes(node.type) ? node.checked : null,
      ...(editable ? { editable: true } : {}),
      ...(options ? { options } : {}),
      frame: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      center: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    };
  };
  const actionableElement = (node) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
    return node.matches(interactiveSelector) ? node : node.closest(interactiveSelector) || node;
  };
  // The deepest focused element, through open shadow roots and same-origin
  // frames. Shared by focusKeyNow and the private editable-input probe.
  const deepActiveElement = () => {
    let node = document.activeElement;
    for (let depth = 0; node && depth < 16; depth += 1) {
      if (node.shadowRoot && node.shadowRoot.activeElement) {
        node = node.shadowRoot.activeElement;
        continue;
      }
      const tag = node.tagName ? node.tagName.toLowerCase() : "";
      if (tag === "iframe" || tag === "frame") {
        let inner = null;
        try {
          inner = node.contentDocument ? node.contentDocument.activeElement : null;
        } catch {
          inner = null;
        }
        if (inner && (inner !== node.contentDocument.body || isContentEditableNode(inner))) {
          node = inner;
          continue;
        }
      }
      break;
    }
    return node && node.nodeType === Node.ELEMENT_NODE ? node : null;
  };
  const focusKeyForNode = (node) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
    const doc = node.ownerDocument || document;
    if (node === doc.body || node === doc.documentElement) return null;
    return [
      node.tagName.toLowerCase(),
      node.getAttribute("role") || "",
      node.getAttribute("name") || "",
      normalizeText(node.getAttribute("aria-label")).slice(0, 80),
      selectorFor(node)
    ].join("|");
  };
  const focusKeyNow = () => focusKeyForNode(deepActiveElement());
  const NON_VALUE_INPUT_TYPES = { button: 1, submit: 1, reset: 1, image: 1, hidden: 1 };
  const isContentEditableNode = (node) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    if (node.isContentEditable) return true;
    const attr = typeof node.getAttribute === "function" ? node.getAttribute("contenteditable") : null;
    return attr !== null && String(attr).toLowerCase() !== "false";
  };
  const resolveEditableNode = (node) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return null;
    if (isContentEditableNode(node)) {
      let current = node;
      for (let depth = 0; current.parentElement && isContentEditableNode(current.parentElement) && depth < 64; depth += 1) {
        current = current.parentElement;
      }
      return current;
    }
    const tag = node.tagName ? node.tagName.toLowerCase() : "";
    if (tag === "textarea" || tag === "select") return node;
    if (tag === "input") {
      const type = String(node.type || (typeof node.getAttribute === "function" && node.getAttribute("type")) || "text").toLowerCase();
      return NON_VALUE_INPUT_TYPES[type] ? null : node;
    }
    return null;
  };
  const inputElementIdentity = (node) => {
    const base = focusKeyForNode(node);
    if (!base) return null;
    const prefixes = [];
    let current = node;
    for (let depth = 0; current && depth < 16; depth += 1) {
      const rootNode = typeof current.getRootNode === "function" ? current.getRootNode() : null;
      if (rootNode && rootNode.host && rootNode.host.nodeType === Node.ELEMENT_NODE) {
        prefixes.unshift("shadow:" + selectorFor(rootNode.host));
        current = rootNode.host;
        continue;
      }
      const ownerDoc = current.ownerDocument || document;
      if (ownerDoc !== document) {
        let frameEl = null;
        try {
          frameEl = ownerDoc.defaultView ? ownerDoc.defaultView.frameElement : null;
        } catch {
          frameEl = null;
        }
        if (frameEl && frameEl.nodeType === Node.ELEMENT_NODE) {
          prefixes.unshift("frame:" + selectorFor(frameEl));
          current = frameEl;
          continue;
        }
      }
      break;
    }
    return prefixes.length ? prefixes.join(">>") + ">>" + base : base;
  };
  const privateEditableValue = (el) => {
    if (el.isContentEditable) return String(el.textContent || "");
    const tag = el.tagName ? el.tagName.toLowerCase() : "";
    if (tag === "select") {
      if (el.multiple && el.selectedOptions) {
        return Array.from(el.selectedOptions).map((opt) => String(opt.value || "")).join("\u001f");
      }
      return String(el.value || "");
    }
    if (tag === "input") {
      const type = String(el.type || "text").toLowerCase();
      if (type === "checkbox" || type === "radio") return el.checked ? "1" : "0";
    }
    return String(el.value || "");
  };
  // Per-action keyed 64-bit hash so before/after input equality can be checked
  // for redacted/password/isolated inputs without returning the value or its
  // length in plaintext. Streams every character directly without duplicating
  // large strings, so middle edits in huge inputs are detected too. The salt
  // is ephemeral per action and never persisted.
  const keyedInputHash = (salt, rawValue) => {
    const value = String(rawValue == null ? "" : rawValue);
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    let pos = 0;
    const feed = (str) => {
      for (let index = 0; index < str.length; index += 1) {
        const code = str.charCodeAt(index);
        h1 ^= code;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= (code + (pos & 0xff)) & 0xffff;
        h2 = Math.imul(h2, 0x85ebca6b);
        pos += 1;
      }
    };
    feed(salt);
    feed("\u0000" + value.length + "\u0000");
    feed(value);
    feed("\u0000");
    feed(salt);
    h2 ^= h2 >>> 13;
    h2 = Math.imul(h2, 0xc2b2ae35);
    h2 ^= h2 >>> 16;
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  };
  const privateInputStateFor = (node, salt) => {
    if (!salt) return undefined;
    const editable = resolveEditableNode(node);
    if (!editable) return null;
    const elementKey = inputElementIdentity(editable);
    if (!elementKey) return null;
    return {
      elementKey,
      valueDigest: keyedInputHash(salt, privateEditableValue(editable)),
    };
  };
  const contexts = [];
  let hasIframes = false;
  const pageGuardDialogs = [];
  const pageGuardShadowRoots = [];
  let pageGuardOverflow = false;
  const dialogSelector = includePageGuard
    ? ("dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]"
      + (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("selector(:popover-open)") ? ",:popover-open" : ""))
    : "";
  // host: the frame the root is in, null for the page itself. A frame out of
  // view clips what it holds, wherever its content would be drawn.
  const isInShownFrame = (ctx) => !ctx.host || ctx.host.inView;
  const collectContexts = (root, doc, win, offsetX, offsetY, framePath, shadowPath, depth, host) => {
    if (!root || typeof root.querySelectorAll !== "function" || depth > 8) return;
    const ctx = { root, doc, win, offsetX, offsetY, framePath, shadowPath, host };
    contexts.push(ctx);
    const isTopDocumentRoot = depth === 0 && root === document;
    for (const element of Array.from(root.querySelectorAll("*"))) {
      if (element.shadowRoot) {
        if (includePageGuard && isTopDocumentRoot) {
          pageGuardShadowRoots.push(element.shadowRoot);
        }
        // Inside a shadow root, parentElement can no longer reach the host.
        if (!inHiddenSubtree(element, ctx)) {
          collectContexts(element.shadowRoot, element.ownerDocument || doc, win, offsetX, offsetY, framePath, shadowPath.concat(selectorFor(element)), depth + 1, host);
        }
      }
      if (includePageGuard && isTopDocumentRoot && !pageGuardOverflow && element.matches(dialogSelector)) {
        if (element.getClientRects().length && (getComputedStyle(element).visibility !== "hidden")) {
          pageGuardDialogs.push([
            element.getAttribute("role") || element.tagName,
            String(element.id || "").slice(0, 80),
            (element.getAttribute("aria-label") || element.innerText || "").trim().slice(0, 160),
          ]);
          if (pageGuardDialogs.length > 16) pageGuardOverflow = true;
        }
      }
    }
    const frames = Array.from(root.querySelectorAll("iframe,frame,webview"));
    if (frames.length > 0) hasIframes = true;
    frames.forEach((frameElement, index) => {
      let childDocument = null;
      try {
        childDocument = frameElement.contentDocument;
      } catch {
        childDocument = null;
      }
      if (!childDocument || !childDocument.documentElement) return;
      const frameRect = rectFor(frameElement, ctx);
      if (!frameRect || !isDisplayed(frameElement, ctx) || !isListed(frameElement, frameRect, ctx, wholePage || locateInWholePage)) return;
      collectContexts(
        childDocument,
        childDocument,
        childDocument.defaultView || win,
        frameRect.x,
        frameRect.y,
        framePath.concat(index),
        shadowPath,
        depth + 1,
        { node: frameElement, ctx, inView: isInShownFrame(ctx) && rectInView(frameRect) }
      );
    });
  };
  collectContexts(document, document, window, 0, 0, [], [], 0, null);
  if (includePageGuard && !pageGuardOverflow && pageGuardShadowRoots.length > 0) {
    // Match standalone PAGE_GUARD breadth-first shadow-root order and unbounded shadow depth.
    for (const shadowRoot of pageGuardShadowRoots) {
      if (pageGuardOverflow) break;
      for (const node of shadowRoot.querySelectorAll("*")) {
        if (node.shadowRoot) pageGuardShadowRoots.push(node.shadowRoot);
        if (!node.matches(dialogSelector) || !node.getClientRects().length || getComputedStyle(node).visibility === "hidden") continue;
        pageGuardDialogs.push([
          node.getAttribute("role") || node.tagName,
          String(node.id || "").slice(0, 80),
          (node.getAttribute("aria-label") || node.innerText || "").trim().slice(0, 160),
        ]);
        if (pageGuardDialogs.length > 16) {
          pageGuardOverflow = true;
          break;
        }
      }
    }
  }
  const locateFramePath = locate ? numberPath(locate.framePath) : null;
  const locateShadowPath = locate ? stringPath(locate.shadowPath) : null;
  const contextMatches = (ctx) => {
    if (locateFramePath && !arrayEquals(ctx.framePath, locateFramePath)) return false;
    if (locateShadowPath && !arrayEquals(ctx.shadowPath, locateShadowPath)) return false;
    return true;
  };
  const hasReactClickHandler = (node) => {
    try {
      for (const key of Object.keys(node)) {
        if (key.startsWith("__reactProps")) {
          const props = node[key];
          if (props && (typeof props.onClick === "function" || typeof props.onPointerDown === "function" || typeof props.onMouseDown === "function")) {
            return true;
          }
        }
      }
    } catch {}
    return false;
  };
  // How full a list may be before bare clickable tiles are left out. Fixed per
  // list, not taken from the caller: a click numbers the same list again.
  const TILE_LIMIT_IN_VIEW = 120;
  const TILE_LIMIT_WHOLE_PAGE = 200;
  const stableElements = (whole) => {
    const tileLimit = whole ? TILE_LIMIT_WHOLE_PAGE : TILE_LIMIT_IN_VIEW;
    const seen = new Set();
    const elements = [];
    const pushIfVisible = (node, ctx) => {
      if (!node || seen.has(node) || !isDisplayed(node, ctx)) return false;
      const rect = rectFor(node, ctx);
      if (!rect || rect.width <= 0 || rect.height <= 0) return false;
      if (!isListed(node, rect, ctx, whole)) return false;
      seen.add(node);
      elements.push({ node, ctx, rect });
      return true;
    };
    for (const ctx of contexts) {
      if (!whole && !isInShownFrame(ctx)) continue;
      for (const raw of Array.from(ctx.root.querySelectorAll(interactiveSelector))) {
        const node = actionableElement(raw);
        pushIfVisible(node, ctx);
      }
      // Expose non-semantic interactive surfaces: canvases (>= 48x48), clickable
      // unnamed SVG icons, and bare clickable tiles (React onClick / cursor:pointer
      // / CSS ::before/::after labeled buttons) so adversarial UIs are observable.
      let extras = 0;
      for (const canvas of Array.from(ctx.root.querySelectorAll("canvas"))) {
        if (extras >= 12) break;
        const rect = rectFor(canvas, ctx);
        if (rect && rect.width >= 48 && rect.height >= 48 && pushIfVisible(canvas, ctx)) extras += 1;
      }
      for (const svg of Array.from(ctx.root.querySelectorAll("svg"))) {
        if (extras >= 40) break;
        if (svg.closest(interactiveSelector)) continue;
        const rect = rectFor(svg, ctx);
        if (!rect || rect.width < 12 || rect.height < 12) continue;
        const st = computedStyleFor(svg, ctx);
        const parent = svg.parentElement;
        const clickable = hasReactClickHandler(svg) || (parent && hasReactClickHandler(parent))
          || (st && st.cursor === "pointer")
          || (parent && computedStyleFor(parent, ctx)?.cursor === "pointer");
        if (clickable && pushIfVisible(svg, ctx)) extras += 1;
      }
      if (elements.length < tileLimit) {
        for (const el of Array.from(ctx.root.querySelectorAll("div,span,p,li"))) {
          if (extras >= 40) break;
          if (seen.has(el) || el.closest(interactiveSelector)) continue;
          const st = computedStyleFor(el, ctx);
          if (!st || st.display === "none" || st.visibility === "hidden") continue;
          const clickable = hasReactClickHandler(el) || (st.cursor === "pointer" && el.children.length <= 2);
          if (!clickable) continue;
          const rect = rectFor(el, ctx);
          if (!rect || rect.width < 16 || rect.height < 16 || rect.width > window.innerWidth * 0.95) continue;
          // Skip container divs whose own clickable children will be added instead.
          if (el.children.length > 0 && Array.from(el.children).some((c) => hasReactClickHandler(c))) continue;
          if (pushIfVisible(el, ctx)) extras += 1;
        }
      }
    }
    elements.sort((a, b) => {
      const ar = a.rect;
      const br = b.rect;
      if (!ar || !br) return 0;
      return ar.top - br.top || ar.left - br.left || ar.width * ar.height - br.width * br.height;
    });
    return elements;
  };
  // A whole-page list opens with the default one, unchanged: a number means the
  // same control in both, and a long page never cuts off what is on screen.
  const inView = stableElements(false);
  const wholeElements = () => {
    const listed = new Set(inView.map((entry) => entry.node));
    return inView.concat(stableElements(true).filter((entry) => !listed.has(entry.node)));
  };
  const stable = wholePage ? wholeElements() : inView;
  const numbered = locateInWholePage && !wholePage ? wholeElements() : stable;
  const elements = stable
    .slice(0, maxElements)
    .map((entry, index) => describe(entry.node, index + 1, entry.ctx))
    .filter(Boolean);
  // The page's visible text, hashed. The element list holds only interactive
  // elements, so a click that changes a heading or a status line ("Count: 1")
  // would otherwise read as no effect. Capped so a huge page stays cheap.
  const textKeyNow = () => {
    const body = document.body;
    const text = body ? String(body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 20000) : "";
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16) + ":" + text.length;
  };
  const timeOrigin = typeof performance !== "undefined" && Number.isFinite(performance.timeOrigin)
    ? performance.timeOrigin
    : null;
  const viewportMetrics = {
    width: window.innerWidth,
    devicePixelRatio: typeof window.devicePixelRatio === "number" && window.devicePixelRatio > 0 ? window.devicePixelRatio : null
  };
  const snapshot = {
    url: location.href,
    title: document.title,
    capturedAt: new Date().toISOString(),
    viewport: { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
    scroll: { x: window.scrollX, y: window.scrollY },
    visibilityState: typeof document.visibilityState === "string" ? document.visibilityState : null,
    readyState: typeof document.readyState === "string" ? document.readyState : null,
    elementCount: stable.length,
    elements,
    focusKey: focusKeyNow(),
    textKey: textKeyNow(),
    ...(timeOrigin != null ? { timeOrigin } : {})
  };

  const expectedTarget = input.expectedTarget && typeof input.expectedTarget === "object" ? input.expectedTarget : null;
  const normStr = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const sameControl = (candidate) => {
    const keys = ["tagName", "role", "testId", "href", "label", "text"];
    return keys.every((key) => (key === "text" && expectedTarget.editable && candidate.editable)
        || normStr(expectedTarget[key]) === normStr(candidate[key]))
      && arrayEquals(expectedTarget.framePath || [], candidate.framePath || [])
      && arrayEquals(expectedTarget.shadowPath || [], candidate.shadowPath || []);
  };
  const matchingNodes = (root, selector, within) => {
    const matches = root.querySelectorAll(selector);
    if (!within) return matches;
    return Array.from(matches).filter(node => within.some(scope => scope.node.contains(node)));
  };
  const findBySelector = (selector, within) => {
    const seen = new Set();
    let firstVisible = null;
    let firstAny = null;
    const hiddenReasons = [];
    let visibleMatch = null;
    let visibleAmbiguous = false;
    let hiddenMatch = null;
    let hiddenAmbiguous = false;
    const indexed = numbered[locate.matchIndex - 1];
    for (const ctx of contexts) {
      if (!contextMatches(ctx)) continue;
      let nodes;
      try {
        nodes = matchingNodes(ctx.root, selector, within);
      } catch {
        return { error: "Invalid element selector: " + String(selector) };
      }
      for (const raw of nodes) {
        const node = visibilityOnly ? raw : actionableElement(raw);
        if (!node || seen.has(node)) continue;
        seen.add(node);
        const entry = { node, ctx };
        const visible = isLocateMatchVisible(node, ctx);
        if (!firstAny) firstAny = entry;
        if (visible) {
          if (!firstVisible) firstVisible = entry;
        } else {
          hiddenReasons.push(describeHiddenReason(node, ctx));
        }
        if (!expectedTarget) {
          if (indexed && indexed.node === node) {
            return visible ? entry : { error: formatHiddenSummary([describeHiddenReason(node, ctx)]) };
          }
          if (visible && !indexed) return entry;
          continue;
        }
        const candidate = describe(node, 0, ctx);
        if (!candidate || !sameControl(candidate) || normStr(candidate.context) !== normStr(expectedTarget.context)) continue;
        if (indexed && indexed.node === node && visible) return entry;
        if (visible) {
          if (visibleMatch && visibleMatch.node !== node) visibleAmbiguous = true;
          visibleMatch = entry;
        } else {
          if (hiddenMatch && hiddenMatch.node !== node) hiddenAmbiguous = true;
          hiddenMatch = entry;
        }
      }
    }
    if (!expectedTarget) {
      if (firstVisible) return firstVisible;
      if (hiddenReasons.length > 0) return { error: formatHiddenSummary(hiddenReasons) };
      return null;
    }
    if (visibleAmbiguous) return { error: "Multiple controls match this handle. Observe again before acting." };
    if (visibleMatch) return visibleMatch;
    // Keep the first visible mismatch for the detailed page, identity and row guards below.
    if (firstVisible) return firstVisible;
    if (hiddenAmbiguous) return { error: "Multiple controls match this handle. Observe again before acting." };
    if (hiddenMatch || (firstAny && hiddenReasons.length > 0)) return { error: formatHiddenSummary(hiddenReasons) };
    return null;
  };
  const selectorForTestId = (testId) => {
    const quoted = quoteAttr(testId);
    return "[data-testid=\"" + quoted + "\"],[data-test-id=\"" + quoted + "\"],[data-cy=\"" + quoted + "\"]";
  };
  // What a control declares as its name, not the text of what it contains.
  const declaredText = (node) => {
    const id = node.getAttribute("id");
    return lowerText([
      node.getAttribute("aria-label"),
      labelledByText(node),
      id ? nativeLabelText(findLabelForId(node, id)) : null,
      nativeLabelText(node.closest("label"), node),
      node.getAttribute("placeholder"),
      node.getAttribute("title"),
      node.getAttribute("alt"),
      node.getAttribute("name"),
      valueFor(node)
    ].filter(Boolean).join(" "));
  };
  const searchableText = (node, label) => lowerText([
    label,
    node.getAttribute("placeholder"),
    node.getAttribute("title"),
    node.getAttribute("alt"),
    node.getAttribute("name"),
    renderedText(node),
    valueFor(node)
  ].filter(Boolean).join(" "));
  // Interactive controls plus the clickable roles a text match must reach when
  // the text sits inside a row rather than a form control. A listbox option is
  // clickable but is not in interactiveSelector (its tabindex is -1), so
  // without these a --text-match "lane name" resolved to the list container
  // whose combined text merely included the string, and the click landed on
  // whatever row sat under the container's center.
  const clickableSelector = interactiveSelector;
  const ownText = (node) => lowerText(renderedText(node));
  // Native selects paint their options without ordinary child boxes. Keep
  // their field labels and option text searchable like other form controls.
  const needsVisibleTextWalk = (node) => node.childElementCount > 0 && node.localName !== "select";
  const ownTextShown = (node, ctx) => {
    const shown = needsVisibleTextWalk(node) ? visibleOwnText(node, ctx) : renderedText(node);
    if (!node.shadowRoot) return lowerText(shown);
    // Bare text in a shadow root has no child element to locate. Its host
    // supplies the box. Elements inside the root have their own context.
    const direct = Array.from(node.shadowRoot.childNodes)
      .filter(child => child.nodeType === Node.TEXT_NODE)
      .map(child => child.textContent);
    return lowerText([shown, ...direct].join(" "));
  };
  const elementDepth = (node) => {
    let depth = 0;
    let current = node;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      depth += 1;
      current = current.parentElement;
    }
    return depth;
  };
  const elementArea = (node, ctx) => {
    const rect = rectFor(node, ctx);
    return rect ? Math.max(1, rect.width * rect.height) : Number.MAX_SAFE_INTEGER;
  };
  // The closest ancestor a pointer could actually click: an interactive control
  // or clickable role, else the outermost element the app styles as a pointer
  // target. Cursor is inherited, so every span inside a clickable row reports
  // pointer; the outermost such ancestor is the row that set it, and the
  // semantic selector is preferred over it.
  const closestClickable = (node, ctx) => {
    let current = node;
    let cursorMatch = null;
    while (current && current.nodeType === Node.ELEMENT_NODE) {
      if (current.matches(clickableSelector)) return current;
      const style = (ctx.win || window).getComputedStyle(current);
      if (style && style.cursor === "pointer") cursorMatch = current;
      if (current === ctx.root || current === ctx.doc.body || current === ctx.doc.documentElement) break;
      current = current.parentElement;
    }
    return cursorMatch;
  };
  // Exact match wins; then visible shown text over aria-label/declared-only
  // controls; then the smaller matched text (a row beats the list holding it);
  // then the smaller box; then the deeper element.
  const betterTextMatch = (candidate, incumbent) => {
    if (candidate.exact !== incumbent.exact) return candidate.exact;
    if (candidate.hasShownText !== incumbent.hasShownText) return candidate.hasShownText;
    if (candidate.length !== incumbent.length) return candidate.length < incumbent.length;
    if (candidate.area !== incumbent.area) return candidate.area < incumbent.area;
    return candidate.depth > incumbent.depth;
  };
  // Every element a selector matches, as the scope a text match searches
  // inside (a selector and a text given together).
  const findScopes = (selector, within) => {
    const scopes = [];
    let invalidSelector = false;
    for (const ctx of contexts) {
      if (!contextMatches(ctx)) continue;
      // Contexts are collected parent first. A selector includes open shadow
      // roots under its matches, without reaching a sibling component.
      const host = ctx.root.nodeType === Node.DOCUMENT_FRAGMENT_NODE ? ctx.root.host : null;
      if (host && scopes.some(scope => scope.node.contains(host))) {
        scopes.push({ node: ctx.root, ctx });
        continue;
      }
      try {
        for (const node of matchingNodes(ctx.root, selector, within)) scopes.push({ node, ctx });
      } catch (error) {
        invalidSelector = true;
      }
    }
    return invalidSelector && !scopes.length ? { error: "Invalid element selector: " + String(selector) } : scopes;
  };
  // scopes: only inside these elements (a selector's matches); null for the whole page.
  const findByText = (text, scopes) => {
    const needle = lowerText(text);
    if (!needle) return null;
    const scopeRoots = scopes && new Set(scopes.map(scope => scope.node));
    const canMatchText = (node, ctx) => isLocateMatchVisible(node, ctx) && !inHiddenSubtree(node, ctx);
    const candidates = [];
    const seen = new Set();
    const addCandidate = (raw, ctx) => {
      if (!raw || seen.has(raw)) return;
      seen.add(raw);
      candidates.push({ node: raw, ctx });
    };
    if (scopes) {
      for (const scope of scopes) {
        if (scope.node.matches?.(clickableSelector)) addCandidate(scope.node, scope.ctx);
        for (const raw of Array.from(scope.node.querySelectorAll(clickableSelector))) addCandidate(raw, scope.ctx);
      }
    } else {
      for (const ctx of contexts) {
        if (!contextMatches(ctx)) continue;
        for (const raw of Array.from(ctx.root.querySelectorAll(clickableSelector))) addCandidate(raw, ctx);
      }
    }
    // One pass over the controls: exact matches win (rejecting ambiguous
    // sibling ties unless allowAmbiguousText is set), and the smallest control
    // whose combined text merely includes the needle is the bound for the text
    // search below.
    const describeAmbiguous = (matches) => {
      const items = matches.slice(0, 4).map((m, idx) => {
        const tag = m.node.tagName ? m.node.tagName.toLowerCase() : "element";
        const role = typeof m.node.getAttribute === "function" ? m.node.getAttribute("role") : null;
        const shown = ownTextShown(m.node, m.ctx);
        const lbl = labelFor(m.node) || shown;
        const ctxText = contextFor(m.node, lbl, shown);
        const sel = selectorFor(m.node);
        return (idx + 1) + ") " + (role || tag)
          + (lbl ? " " + JSON.stringify(lbl.slice(0, 40)) : "")
          + (ctxText ? " in [" + ctxText.slice(0, 60) + "]" : "")
          + (sel ? " (" + sel + ")" : "");
      });
      const extra = matches.length > 4 ? " (and " + (matches.length - 4) + " more)" : "";
      return "Ambiguous text match for " + JSON.stringify(text) + ": " + matches.length
        + " visible controls match: " + items.join("; ") + extra
        + ". Use observe + --handle, or narrow with --selector.";
    };
    const innermostEntries = (list) => list.filter((entry) => !list.some(
      (other) => other.node !== entry.node && typeof entry.node.contains === "function" && entry.node.contains(other.node)
    ));
    let exactBest = null;
    const exactMatches = [];
    let includesBest = null;
    for (const entry of candidates) {
      // A field's sibling is outside that field's own scope. Keep explicit
      // labels and values, and still infer field names inside a wider form.
      const label = labelFor(entry.node, { inferFromSiblings: !scopeRoots?.has(entry.node) });
      const hay = searchableText(entry.node, label);
      if (!hay.includes(needle) || !canMatchText(entry.node, entry.ctx)) continue;
      const shown = ownTextShown(entry.node, entry.ctx);
      const declared = declaredText(entry.node);
      if (needsVisibleTextWalk(entry.node) && !shown.includes(needle) && !declared.includes(needle)) continue;
      const exactLabel = lowerText(label) === needle;
      const exactOwn = shown === needle;
      const exactDeclared = declared === needle;
      const isExact = hay === needle || exactLabel || exactOwn || exactDeclared;
      const hasShownText = shown.length > 0 && shown.includes(needle);
      const rawOwnLength = ownText(entry.node).length;
      const effectiveLength = hasShownText
        ? (rawOwnLength > 0 ? rawOwnLength : shown.length)
        : (declared.length || hay.length || Number.MAX_SAFE_INTEGER);
      const score = {
        exact: isExact,
        hasShownText,
        length: effectiveLength,
        depth: elementDepth(entry.node),
        area: elementArea(entry.node, entry.ctx),
      };
      if (score.exact) {
        exactMatches.push(entry);
        if (!exactBest || betterTextMatch(score, exactBest.score)) exactBest = { entry, score };
      } else if (!includesBest || betterTextMatch(score, includesBest.score)) {
        includesBest = { entry, score };
      }
    }
    if (exactMatches.length > 0) {
      const leafExact = innermostEntries(exactMatches);
      if (leafExact.length > 1 && !allowAmbiguousText) {
        return { error: describeAmbiguous(leafExact) };
      }
      return leafExact[0] || exactBest.entry;
    }
    // The smallest visible element whose own text carries the needle, then the
    // closest clickable ancestor of that text. When a control already includes
    // the needle, scan only that control's subtree: a wait loop polls this
    // every 250 ms and must not re-walk the whole document each time. The row
    // case lands here -- the lane name sits in a span inside a clickable
    // role=option row within the list container.
    const smallestShownText = (roots) => {
      let best = null;
      let exactTies = [];
      for (const root of roots) {
        // An iframe's nodes have their own Document and Element constructors.
        const scoped = root.node.nodeType === Node.DOCUMENT_NODE
          ? root.node.querySelectorAll("body *")
          : root.node.querySelectorAll("*");
        const nodes = [root.node, ...Array.from(scoped)];
        for (const node of nodes) {
          if (node.nodeType !== Node.ELEMENT_NODE || (!node.shadowRoot && !ownText(node).includes(needle))) continue;
          if (!canMatchText(node, root.ctx)) continue;
          const value = ownTextShown(node, root.ctx);
          if (!value.includes(needle)) continue;
          const depth = elementDepth(node);
          if (value === needle) exactTies.push({ node, ctx: root.ctx });
          if (!best || value.length < best.length || (value.length === best.length && depth > best.depth)) {
            best = { node, ctx: root.ctx, length: value.length, depth };
          }
        }
      }
      return best ? { ...best, exactTies } : null;
    };
    const wholePage = () => scopes || contexts.map((ctx) => ({ node: ctx.root, ctx }));
    // Search all visible text in scope so a partial aria-label or wider control
    // never short-circuits past real visible text elsewhere on the page.
    const textBest = smallestShownText(wholePage());
    if (textBest) {
      if (!allowAmbiguousText && textBest.exactTies && textBest.exactTies.length > 1) {
        const tieClickables = [];
        const seenClickable = new Set();
        for (const tie of textBest.exactTies) {
          const clickable = visibilityOnly ? tie.node : (closestClickable(tie.node, tie.ctx) || tie.node);
          if (!seenClickable.has(clickable)) {
            seenClickable.add(clickable);
            tieClickables.push({ node: clickable, ctx: tie.ctx });
          }
        }
        const distinctTies = innermostEntries(tieClickables);
        if (distinctTies.length > 1) return { error: describeAmbiguous(distinctTies) };
      }
      if (visibilityOnly) {
        return { node: textBest.node, ctx: textBest.ctx };
      }
      const clickable = closestClickable(textBest.node, textBest.ctx);
      if (clickable) return { node: clickable, ctx: textBest.ctx };
      // Visible text has no clickable ancestor: an exact visible match still
      // beats a partial aria-label-only control, while a real visible-text
      // control beats a non-clickable partial match.
      if (includesBest && includesBest.score.hasShownText) return includesBest.entry;
      if (textBest.length === needle.length) return { node: textBest.node, ctx: textBest.ctx };
      if (includesBest && declaredText(includesBest.entry.node).includes(needle)) return includesBest.entry;
      return { node: textBest.node, ctx: textBest.ctx };
    }
    if (includesBest && declaredText(includesBest.entry.node).includes(needle)) {
      return includesBest.entry;
    }
    return null;
  };
  const targetFromLocate = () => {
    if (!locate) return null;
    const testId = normStr(locate.testId);
    const css = normStr(locate.selector);
    const selector = testId ? selectorForTestId(testId) : css;
    const within = testId && css ? findScopes(css) : null;
    if (within && !Array.isArray(within)) return within;
    const text = normStr(locate.text);
    // A selector or test ID scopes the text match. Its mere presence cannot satisfy a wait.
    if (selector && text) {
      const scopes = findScopes(selector, within);
      if (!Array.isArray(scopes)) return scopes;
      return scopes.length ? findByText(text, scopes) : null;
    }
    if (selector) return findBySelector(selector, within);
    if (text) return findByText(text);
    if (Number.isFinite(Number(locate.elementIndex))) {
      const index = Math.max(1, Math.floor(Number(locate.elementIndex)));
      const entry = numbered[index - 1];
      if (!entry) return { error: "No element exists at index " + index + " in view. Use its handle if it is off screen." };
      return entry;
    }
    return null;
  };
  const rawTarget = targetFromLocate();
  if (rawTarget && rawTarget.error) return { snapshot, target: null, error: rawTarget.error };
  let target = rawTarget && rawTarget.node && rawTarget.node.nodeType === Node.ELEMENT_NODE ? rawTarget.node : null;
  const targetContext = rawTarget && rawTarget.ctx ? rawTarget.ctx : contexts[0];
  let scrolledIntoView = false;
  // Focus and pointer actions also scroll a target whose center the agent
  // cannot reach. A wait or an assert only reads, so only a target fully out
  // of the window moves for it, as before. "instant", because a smooth-scroll
  // container would still be moving when the point is read below.
  if (
    target
    && typeof target.scrollIntoView === "function"
    && (!isInShownFrame(targetContext) || !intersectsViewport(target, targetContext) || ((shouldFocus || input.pointer === true) && !centerReachable(target, targetContext)))
  ) {
    target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    scrolledIntoView = true;
    clearLayoutCaches();
    // The scroll can move the frames too. An outer one is always listed first.
    for (const ctx of contexts) {
      const frameRect = ctx.host ? rectFor(ctx.host.node, ctx.host.ctx) : null;
      if (!frameRect) continue;
      ctx.offsetX = frameRect.x;
      ctx.offsetY = frameRect.y;
      ctx.host.inView = isInShownFrame(ctx.host.ctx) && rectInView(frameRect);
    }
  }
  let postScrollHiddenReason = null;
  if (target && !isLocateMatchVisible(target, targetContext)) {
    postScrollHiddenReason = describeHiddenReason(target, targetContext);
    target = null;
  }
  // Capture the private pre-action input digest BEFORE focus/clear mutates the
  // element, so fill and clear compare the true before-action value against
  // the post-action value. Never placed on snapshot (disk/agent-visible).
  const inputState = inputProbeSalt
    ? privateInputStateFor(resolveEditableNode(target) || deepActiveElement(), inputProbeSalt)
    : undefined;
  const preDescribedTarget = target ? describe(target, 0, targetContext) : null;
  if (preDescribedTarget && expectedTarget) {
    if (expectedTarget.url && snapshot.url && expectedTarget.url !== snapshot.url) {
      return { snapshot, target: preDescribedTarget, error: "The observed page URL changed since this handle was captured. Observe again before acting." };
    }
    if (
      typeof expectedTarget.timeOrigin === "number"
      && Number.isFinite(expectedTarget.timeOrigin)
      && typeof snapshot.timeOrigin === "number"
      && Number.isFinite(snapshot.timeOrigin)
      && expectedTarget.timeOrigin !== snapshot.timeOrigin
    ) {
      return { snapshot, target: preDescribedTarget, error: "The observed document reloaded since this handle was captured. Observe again before acting." };
    }
    if (!sameControl(preDescribedTarget)) {
      return { snapshot, target: preDescribedTarget, error: "The observed control changed. Observe again before acting." };
    }
    if (normStr(expectedTarget.context) !== normStr(preDescribedTarget.context)) {
      return { snapshot, target: preDescribedTarget, error: "The observed control's row or container context changed (recycled or reordered item). Observe again before acting." };
    }
  }
  let deleteSelection = false;
  if (target && shouldFocus) {
    const editableNode = resolveEditableNode(target);
    const editable = Boolean(editableNode);
    const readOnly = "readOnly" in target ? Boolean(target.readOnly) : false;
    const disabled = ("disabled" in target ? Boolean(target.disabled) : false)
      || (typeof target.getAttribute === "function" && target.getAttribute("aria-disabled") === "true");
    if (editableRequired && (!editable || readOnly || disabled)) {
      return { snapshot, target: null, error: "Matching element is not editable." };
    }
    if (typeof target.focus === "function") target.focus({ preventScroll: true });
    if (shouldSelect && typeof target.select === "function") {
      try {
        target.select();
      } catch {}
    }
    if (shouldClear) {
      const view = target.ownerDocument.defaultView;
      if (isContentEditableNode(target)) {
        const editor = editableNode;
        editor.focus({ preventScroll: true });
        if (deepActiveElement() !== editor) return { snapshot, target: null, error: "The editor lost focus before clearing." };
        const selection = view.getSelection();
        selection.selectAllChildren(editor);
        // The browser completes the edit through CDP, so the editor owns
        // beforeinput, undo and its model. Other collector users edit here.
        if (input.cdpDelete) deleteSelection = !selection.isCollapsed;
        else editor.ownerDocument.execCommand("delete");
      } else {
        const prototype = target.localName === "textarea" ? view.HTMLTextAreaElement.prototype
          : target.localName === "select" ? view.HTMLSelectElement.prototype : view.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value").set.call(target, "");
        target.dispatchEvent(new view.InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
        if (input.commitClear) target.dispatchEvent(new view.Event("change", { bubbles: true }));
        // A controlled field can synchronously restore the previous value.
        if (shouldSelect && target.value && typeof target.select === "function") target.select();
      }
    }
  }
  const describedTarget = target ? (shouldFocus && shouldClear ? describe(target, 0, targetContext) : (preDescribedTarget || describe(target, 0, targetContext))) : null;
  const reachability = describedTarget ? targetReachability(target, targetContext) : null;
  const pageGuardValue = includePageGuard
    ? (pageGuardOverflow ? null : JSON.stringify([performance.timeOrigin, location.href, pageGuardDialogs]))
    : undefined;
  return {
    readyState: document.readyState,
    snapshot,
    viewportMetrics,
    hasIframes,
    ...(includePageGuard ? { pageGuard: pageGuardValue } : {}),
    target: describedTarget,
    ...(deleteSelection ? { deleteSelection } : {}),
    ...(shouldClear && preDescribedTarget ? { preClearTarget: preDescribedTarget } : {}),
    // What the locate itself did before any input was sent: it may have
    // focused the target and scrolled it into view. The action-effect check
    // reads these so neither counts as the action's effect.
    focusKeyAfterLocate: locate ? focusKeyNow() : undefined,
    scrolledIntoView,
    // After any scroll: false when input at the target's center would still
    // miss it, so a click there cannot be called a hit.
    targetReachable: reachability ? reachability.reachable : undefined,
    targetBlocker: reachability ? reachability.blocker : undefined,
    targetBlockerFading: reachability ? Boolean(reachability.blockerFading) : undefined,
    ...(inputProbeSalt ? { inputState } : {}),
    error: locate && !describedTarget
      ? (postScrollHiddenReason ? formatHiddenSummary([postScrollHiddenReason]) : "No matching element was found.")
      : null
  };
}
`;

/**
 * Numbered element-map overlay. Painted just before a screenshot so an agent
 * can point at "element 12" instead of guessing coordinates, then removed
 * again with `{ clear: true }`.
 */
export const AGENT_ELEMENT_MAP_OVERLAY_FUNCTION = String.raw`
function(inputArg) {
  const input = inputArg && typeof inputArg === "object" ? inputArg : {};
  const overlayId = "__ade_agent_element_map_overlay__";
  const existing = document.getElementById(overlayId);
  if (existing) existing.remove();
  if (input.clear === true) return { ok: true, cleared: true };
  const elements = Array.isArray(input.elements) ? input.elements : [];
  if (!elements.length || !document.body) return { ok: true, count: 0 };
  const root = document.createElement("div");
  root.id = overlayId;
  root.setAttribute("aria-hidden", "true");
  Object.assign(root.style, {
    position: "fixed",
    inset: "0",
    zIndex: "2147483647",
    pointerEvents: "none",
    font: "12px/1.2 -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
    color: "#f8fafc",
  });
  const viewportWidth = Math.max(1, window.innerWidth || document.documentElement.clientWidth || 1);
  const viewportHeight = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 1);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
  let count = 0;
  for (const element of elements) {
    if (!element || typeof element !== "object") continue;
    const frame = element.frame && typeof element.frame === "object" ? element.frame : {};
    const x = clamp(number(frame.x), 0, viewportWidth);
    const y = clamp(number(frame.y), 0, viewportHeight);
    const right = clamp(number(frame.x) + number(frame.width), 0, viewportWidth);
    const bottom = clamp(number(frame.y) + number(frame.height), 0, viewportHeight);
    const width = Math.max(1, right - x);
    const height = Math.max(1, bottom - y);
    if (width <= 1 || height <= 1) continue;
    const index = String(element.index || count + 1);
    const box = document.createElement("div");
    Object.assign(box.style, {
      position: "fixed",
      left: x + "px",
      top: y + "px",
      width: width + "px",
      height: height + "px",
      zIndex: "1",
      boxSizing: "border-box",
      border: "2px solid #0ea5e9",
      background: "rgba(14, 165, 233, 0.12)",
      boxShadow: "0 0 0 1px rgba(15, 23, 42, 0.88), 0 0 0 4px rgba(14, 165, 233, 0.18)",
      borderRadius: "4px",
    });
    const label = document.createElement("div");
    label.textContent = index;
    Object.assign(label.style, {
      position: "fixed",
      left: clamp(x, 0, viewportWidth - 28) + "px",
      top: clamp(y - 18, 0, viewportHeight - 18) + "px",
      zIndex: "2",
      minWidth: "18px",
      height: "18px",
      padding: "0 5px",
      boxSizing: "border-box",
      borderRadius: "9px",
      background: "#0284c7",
      color: "white",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      fontWeight: "700",
      letterSpacing: "0",
      boxShadow: "0 1px 5px rgba(15, 23, 42, 0.5)",
    });
    root.appendChild(box);
    root.appendChild(label);
    count += 1;
  }
  document.body.appendChild(root);
  return { ok: true, count };
}
`;

/* ── Action effect ─────────────────────────────────────────────────────── */

/**
 * One side of an action, reduced to what "did anything change" needs.
 *
 * Built from state a surface already holds — a DOM snapshot, an accessibility
 * observation, a frame hash — so taking one costs a string join, never a
 * screenshot. A field left `undefined` means "this surface cannot see it", and
 * the comparison skips it instead of calling a missing value a change.
 */
export type AgentEffectFingerprint = {
  url?: string | null;
  title?: string | null;
  /** The window list as one string, e.g. "12:Notes — Draft|14:Safari". */
  windows?: string | null;
  focus?: string | null;
  scroll?: string | null;
  /** A hash of the page's visible text (DOM surfaces). */
  text?: string | null;
  /** Elements found before any cap trimmed the list. */
  elementCount?: number | null;
  /** One key per listed element, in walk order. */
  elements?: AgentEffectElementKey[] | null;
  /** True when `elements` is only the start of a longer list. */
  truncated?: boolean;
  /** Pixel-only surfaces: a hash of the frame bytes. */
  frameHash?: string | null;
};

/**
 * What an element says (`content`) and where it sits (`layout`), each hashed,
 * plus a short readable `name` (role and label) that the effect reason quotes.
 */
export type AgentEffectElementKey = { content: string; layout: string; name?: string };

/** Frames compare on a 4-point grid: sub-pixel layout jitter is not a change. */
const EFFECT_FRAME_GRID = 4;

/**
 * Roles whose value moves on its own (a spinner, a progress bar, a clock).
 * Their value is left out of the key so a busy indicator does not read as the
 * action's effect.
 */
const VOLATILE_VALUE_ROLES = new Set([
  "progressbar",
  "meter",
  "timer",
  "marquee",
  "axprogressindicator",
  "axbusyindicator",
  "axlevelindicator",
]);

/** FNV-1a, 32-bit, as hex. Deterministic and dependency-free; not a security hash. */
export function hashEffectString(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const effectText = (value: string | null | undefined): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 300) : "";

const onEffectGrid = (value: number): number =>
  Number.isFinite(value) ? Math.round(value / EFFECT_FRAME_GRID) * EFFECT_FRAME_GRID : 0;

/** The stable key for one element: role, label, value, text, and a rounded frame. */
export function agentEffectElementKey(element: {
  role?: string | null;
  label?: string | null;
  value?: string | null;
  text?: string | null;
  disabled?: boolean | null;
  checked?: boolean | null;
  mixed?: boolean;
  frame?: { x: number; y: number; width: number; height: number } | null;
}): AgentEffectElementKey {
  const role = effectText(element.role);
  const value = VOLATILE_VALUE_ROLES.has(role.toLowerCase()) ? "" : effectText(element.value);
  const frame = element.frame;
  const label = effectText(element.label) || effectText(element.text).slice(0, 40);
  return {
    name: label ? `${role} "${label.slice(0, 40)}"` : role,
    content: hashEffectString(
      [role, effectText(element.label), value, effectText(element.text), element.mixed ? "mixed" : element.checked ?? "", element.disabled === true ? "d" : ""].join("\u0000"),
    ),
    layout: frame
      ? hashEffectString([frame.x, frame.y, frame.width, frame.height].map(onEffectGrid).join(","))
      : "",
  };
}

/**
 * Which elements differ between two lists, as a multiset: a list that only
 * reordered is unchanged, and one that swapped an element counts it once.
 * When either list was capped, only the shared prefix is compared; the totals
 * are compared separately through `elementCount`.
 */
function diffEffectElements(
  before: AgentEffectFingerprint,
  after: AgentEffectFingerprint,
  ignoreLayout: boolean,
): { added: AgentEffectElementKey[]; removed: AgentEffectElementKey[] } {
  if (!before.elements || !after.elements) return { added: [], removed: [] };
  const capped = before.truncated === true || after.truncated === true;
  const length = Math.min(before.elements.length, after.elements.length);
  const left = capped ? before.elements.slice(0, length) : before.elements;
  const right = capped ? after.elements.slice(0, length) : after.elements;
  const keyOf = (entry: AgentEffectElementKey): string =>
    ignoreLayout ? entry.content : `${entry.content}@${entry.layout}`;
  const remaining = new Map<string, AgentEffectElementKey[]>();
  for (const entry of left) {
    const key = keyOf(entry);
    remaining.set(key, [...(remaining.get(key) ?? []), entry]);
  }
  const added: AgentEffectElementKey[] = [];
  for (const entry of right) {
    const key = keyOf(entry);
    const pool = remaining.get(key);
    if (pool && pool.length > 0) pool.pop();
    else added.push(entry);
  }
  const removed = [...remaining.values()].flat();
  return { added, removed };
}

/** Up to three quoted names, then "and N more". */
function nameSome(names: string[]): string {
  const unique = [...new Set(names.filter(Boolean))];
  const shown = unique.slice(0, 3).join(", ");
  return unique.length > 3 ? `${shown} and ${unique.length - 3} more` : shown;
}

/**
 * One readable sentence for an element diff. An element whose name is on both
 * sides changed in place (its value, state or position); the rest appeared or
 * went away. The sentence names them, so an agent can tell a menu that opened
 * from the text it typed.
 */
function describeElementDiff(added: AgentEffectElementKey[], removed: AgentEffectElementKey[]): string {
  const removedNames = removed.map((entry) => entry.name ?? "");
  const changed: string[] = [];
  const appeared: string[] = [];
  for (const entry of added) {
    const name = entry.name ?? "";
    const match = name ? removedNames.indexOf(name) : -1;
    if (match >= 0) {
      changed.push(name);
      removedNames.splice(match, 1);
    } else {
      appeared.push(name);
    }
  }
  const gone = removedNames;
  const parts: string[] = [];
  const count = (list: string[], one: string, many: string): string =>
    list.length === 1 ? one : `${list.length} ${many}`;
  if (changed.length) parts.push(`${count(changed, "1 element", "elements")} changed (${nameSome(changed)})`);
  if (appeared.length) parts.push(`${count(appeared, "1 element", "elements")} appeared (${nameSome(appeared)})`);
  if (gone.length) parts.push(`${count(gone, "1 element", "elements")} went away (${nameSome(gone)})`);
  return parts.join("; ").replace(/ \(\)/g, "");
}

/**
 * Compare the state before an action with the state after it.
 *
 * Returns the first difference in a fixed order — URL, title, windows, scroll,
 * elements, element count, page text, private input-value transition, focus,
 * frame — as one plain sentence, so the answer is deterministic for the same
 * pair. `ignoreLayout` drops scroll and frames: set it when ADE itself scrolled
 * the target into view before acting. `inputChanged` is a boolean transition
 * flag computed privately in the observation layer for redacted/password/
 * isolated inputs whose values are intentionally omitted from DOM snapshots.
 */
export function compareAgentEffectFingerprints(
  before: AgentEffectFingerprint | null | undefined,
  after: AgentEffectFingerprint | null | undefined,
  options: { ignoreLayout?: boolean; missingReason?: string; inputChanged?: boolean } = {},
): ComputerUseActionEffect {
  if (!before || !after) {
    return {
      status: "not_checked",
      reason: options.missingReason ?? "DAEX had no earlier state to compare with",
    };
  }
  const ignoreLayout = options.ignoreLayout === true;
  const differs = (left: unknown, right: unknown): boolean =>
    left !== undefined && right !== undefined && (left ?? null) !== (right ?? null);
  const observed = (reason: string): ComputerUseActionEffect => ({ status: "observed", reason });
  if (differs(before.url, after.url)) return observed("the URL changed");
  if (differs(before.title, after.title)) return observed("the title changed");
  if (differs(before.windows, after.windows)) return observed("a window opened, closed or changed title");
  if (!ignoreLayout && differs(before.scroll, after.scroll)) return observed("the view scrolled");
  const diff = diffEffectElements(before, after, ignoreLayout);
  if (diff.added.length > 0 || diff.removed.length > 0) {
    return observed(describeElementDiff(diff.added, diff.removed));
  }
  if (differs(before.elementCount, after.elementCount)) {
    return observed(`the element count changed from ${before.elementCount ?? 0} to ${after.elementCount ?? 0}`);
  }
  if (differs(before.text, after.text)) return observed("the page text changed");
  if (options.inputChanged === true) return observed("the input value changed");
  if (differs(before.focus, after.focus)) return observed("the focused element changed");
  if (differs(before.frameHash, after.frameHash)) return observed("the screen image changed");
  return { status: "unconfirmed", reason: "nothing on screen changed" };
}

/** The answer for an action that compared nothing, with the reason. */
export function notCheckedEffect(reason: string): ComputerUseActionEffect {
  return { status: "not_checked", reason };
}
