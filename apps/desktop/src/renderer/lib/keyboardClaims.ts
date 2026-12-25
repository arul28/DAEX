/**
 * Who owns a keystroke right now.
 *
 * Every page-level shortcut has to ask the same two questions before it acts,
 * and surfaces that answer them differently steal keys from each other. One
 * module answers both:
 *
 * - `keyChordIsClaimed` — a modal layer is in front and answers its own keys.
 * - `caretChordIsClaimed` — the caret is in a field or a terminal's input,
 *   where unmodified keys are typing and the caret chords belong to the
 *   platform.
 */

/**
 * Anything that owns keys more strongly than the page behind it.
 *
 * A superset of `WorkSidebar`'s pane-level `MODAL_LAYER_SELECTOR` (that one
 * additionally treats a non-empty field and its `data-ade-escape-scope`
 * opt-out as claims, which is pane-Escape policy rather than page policy), so a
 * page chord that lands inside a popover, a sheet or a listbox stays with it.
 *
 * A Radix popper counts because it portals to `document.body`, outside the
 * subtree that opened it.
 */
export const MODAL_LAYER_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  "[data-radix-popper-content-wrapper]",
].join(", ");

/** What counts as "the person is typing". */
const CARET_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='true']",
  "[contenteditable='']",
  "[role='textbox']",
].join(", ");

function asElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

export function keyChordIsClaimed(target: EventTarget | null): boolean {
  return asElement(target)?.closest(MODAL_LAYER_SELECTOR) != null;
}

export function caretChordIsClaimed(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) return false;
  if (element.closest(".xterm")) return true;
  return element.closest(CARET_SELECTOR) != null;
}

/**
 * A shortcut recorder is listening (Settings › Keyboard).
 *
 * The recorder listens at window capture and stops the key there, but the
 * few handlers registered at the same stage before it (Quick slots, the find
 * bridge) run first; they check this and stand aside, so pressing ⌥⌘3 to
 * record it does not also run Quick slot 3.
 */
export interface KeyCaptureOptions {
  /** Called if another shortcut recorder starts while this one is active. */
  onCancel?: () => void;
  /** Ask Electron to stop intercepting menu shortcuts (Cmd+W, Cmd+Q, etc.) while recording. */
  ignoreMenuShortcuts?: boolean;
}

let keyCaptureDepth = 0;
let ignoreMenuDepth = 0;
let activeCaptureOwner: { cancel?: () => void } | null = null;

function setIgnoreMenuShortcuts(ignore: boolean): void {
  const menu = typeof window !== "undefined" ? window.ade?.app?.setIgnoreMenuShortcuts : undefined;
  void menu?.(ignore)?.catch?.(() => {});
}

export function beginKeyCapture(options: KeyCaptureOptions = {}): () => void {
  const previous = activeCaptureOwner;
  const owner: { cancel?: () => void } = { cancel: options.onCancel };
  activeCaptureOwner = owner;
  keyCaptureDepth += 1;
  const ignoreMenu = options.ignoreMenuShortcuts === true;
  if (ignoreMenu) {
    ignoreMenuDepth += 1;
    if (ignoreMenuDepth === 1) setIgnoreMenuShortcuts(true);
  }
  // Cancel any earlier recorder after raising depths so native menu shortcuts
  // stay ignored across the handoff without a false->true flicker.
  if (previous && previous !== owner) {
    previous.cancel?.();
  }
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (activeCaptureOwner === owner) activeCaptureOwner = null;
    keyCaptureDepth = Math.max(0, keyCaptureDepth - 1);
    if (ignoreMenu) {
      ignoreMenuDepth = Math.max(0, ignoreMenuDepth - 1);
      if (ignoreMenuDepth === 0) setIgnoreMenuShortcuts(false);
    }
  };
}

export function keyCaptureActive(): boolean {
  return keyCaptureDepth > 0;
}
