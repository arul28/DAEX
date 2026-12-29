import { useLayoutEffect, useRef, type ReactNode } from "react";

/** The prompt box's height limit, in CSS pixels. Unset: the box's own limit. */
export const COMPOSER_EDITOR_CAP_VAR = "--composer-editor-cap";

/** The box's own limit (`AgentChatComposer`): past it the text scrolls. */
const EDITOR_CAP_PX = 200;
/** The lowest limit the logo may push the box to: about two lines. */
const EDITOR_CAP_WITH_MARK_PX = 64;
/** The box's one-line height, its CSS minimum. */
const EDITOR_CAP_FLOOR_PX = 42;
/** The logo at its shortest, and the row gap under it. */
const MARK_ROW_PX = 56 + 12;
const BOTTOM_MARGIN_PX = 8;

/**
 * The frame around a new chat's logo, prompt box and launch shelf. It keeps
 * the box's toolbar and the shelf on screen at any window height.
 *
 * Every row but the logo is rigid and the frame clips. A long prompt with
 * pictures pushed the toolbar out of a short window, most of all in a browser,
 * where the browser's own bars and the page zoom take height too. So the text
 * gives way: its limit is what the other rows leave, and past it the text
 * scrolls. When that is under two lines the logo goes, and when even one line
 * doesn't fit the frame scrolls (`data-draft-fit`, `scene.css`).
 *
 * All sizes are layout pixels (`offset*`, `client*`), which the page zoom does
 * not scale. The limit does not depend on the text's height, so a new line
 * changes nothing here and there is no loop.
 */
export function DraftComposerFit({ active, className, children }: {
  active: boolean;
  className: string;
  children: ReactNode;
}) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRef = useRef<readonly Element[]>([]);

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!active || !frame || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => fit(frame));
    observerRef.current = observer;
    observedRef.current = [];
    // The scene hides or shows the logo with no commit here, and a hidden logo may not change any size.
    const scene = new MutationObserver(() => fit(frame));
    scene.observe(document.documentElement, { attributeFilter: ["data-scene", "data-scene-pending"] });
    return () => {
      scene.disconnect();
      observer.disconnect();
      observerRef.current = null;
      observedRef.current = [];
      frame.style.removeProperty(COMPOSER_EDITOR_CAP_VAR);
      delete frame.dataset.draftFit;
    };
  }, [active]);

  // Each commit: a row (the shelf, a notice) can come or go. It measures only then.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const observer = observerRef.current;
    if (!frame || !observer) return;
    // The logo too: a scene picture hides it with no commit here.
    const mark = frame.querySelector(".ade-draft-wordmark");
    const targets = [frame, ...(mark ? [mark] : []), ...essentialRows(frame)];
    const observed = observedRef.current;
    if (targets.length === observed.length && targets.every((target, index) => target === observed[index])) return;
    observer.disconnect();
    for (const target of targets) observer.observe(target);
    observedRef.current = targets;
    fit(frame);
  });

  return <div ref={frameRef} className={className}>{children}</div>;
}

/** The composer and every row down to the launch shelf (just the composer when there is no shelf). */
function essentialRows(frame: HTMLElement): HTMLElement[] {
  const rows = [...(frame.firstElementChild?.children ?? [])] as HTMLElement[];
  const first = rows.findIndex((row) => row.hasAttribute("data-chat-composer-wrapper"));
  if (first < 0) return [];
  const last = rows.findIndex((row) => row.classList.contains("ade-chat-launch-shelf"));
  return rows.slice(first, Math.max(first, last) + 1);
}

/** A scene picture hides the logo by itself, also while the picture is on its way (`scene.css`). */
function sceneHidesMark(): boolean {
  const root = document.documentElement;
  return root.dataset.scene === "image" || root.hasAttribute("data-scene-pending");
}

function fit(frame: HTMLElement): void {
  const rows = essentialRows(frame);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const editor = first?.querySelector<HTMLElement>("[data-chat-composer-text]") ?? first?.querySelector("textarea");
  if (!first || !last || !editor || frame.clientHeight === 0) return;
  const rest = last.offsetTop + last.offsetHeight - first.offsetTop - editor.offsetHeight + BOTTOM_MARGIN_PX;
  const room = frame.clientHeight - rest;
  const markRow = sceneHidesMark() ? 0 : MARK_ROW_PX;
  const markFits = room - markRow >= EDITOR_CAP_WITH_MARK_PX;
  const cap = Math.max(EDITOR_CAP_FLOOR_PX, Math.min(EDITOR_CAP_PX, Math.floor(markFits ? room - markRow : room)));
  const state = markFits ? "" : room >= EDITOR_CAP_FLOOR_PX ? "compact" : "scroll";
  if ((frame.dataset.draftFit ?? "") !== state) {
    if (state) frame.dataset.draftFit = state;
    else delete frame.dataset.draftFit;
  }
  const next = cap < EDITOR_CAP_PX ? `${cap}px` : "";
  if (frame.style.getPropertyValue(COMPOSER_EDITOR_CAP_VAR) !== next) {
    if (next) frame.style.setProperty(COMPOSER_EDITOR_CAP_VAR, next);
    else frame.style.removeProperty(COMPOSER_EDITOR_CAP_VAR);
  }
}
