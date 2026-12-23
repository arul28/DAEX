/**
 * What a scrolled-up reader of the transcript is looking at. Plain DOM reads;
 * the message list decides when to take an anchor and when to move the view.
 */
import { toLayoutPx } from "../../lib/webZoom";
import { CHAT_ROW_SELECTOR, chatRowSelectorFor } from "./chatFindGeometry";

/**
 * An element at the top of the view (or the one the reader pressed), with its
 * offset in the content. Valid only for the rows it was taken over and near
 * where it was taken.
 */
export type ReaderAnchor = {
  /** Null when everything at the view's top is taller than the view. */
  el: Element | null;
  offset: number;
  scrollTop: number;
  /** Where the reader sees it, from the view's top. */
  viewTop: number;
  keys: readonly string[];
  /** Its row and how far down it, for when a redraw replaced the element. */
  rowKey: string;
  rowRatio: number;
};

export function readReaderAnchor({ pane, column, keys, pressed }: {
  pane: HTMLElement;
  column: HTMLElement | null;
  keys: readonly string[];
  /** The link or control under the pointer: a click on it can open the tools
   * pane, and the narrower column would push it out of view. */
  pressed?: Element | null;
}): ReaderAnchor | null {
  const box = pane.getBoundingClientRect();
  if (box.height <= 0) return null;
  const rowOf = (el: Element | null | undefined) => (
    el && pane.contains(el) ? el.closest<HTMLElement>(CHAT_ROW_SELECTOR) : null
  );
  // Rects are screen pixels under hosted-web zoom; scrollTop is layout pixels.
  const anchorAt = (el: Element | null, row: HTMLElement, screenTop: number): ReaderAnchor => {
    const rowRect = row.getBoundingClientRect();
    const viewTop = toLayoutPx(screenTop - box.top);
    return {
      el,
      offset: viewTop + pane.scrollTop,
      scrollTop: pane.scrollTop,
      viewTop,
      keys,
      rowKey: row.dataset.chatRowKey ?? "",
      rowRatio: rowRect.height > 0 ? (screenTop - rowRect.top) / rowRect.height : 0,
    };
  };
  /** Only an element smaller than the view: a block the reader is on, not the row or column that holds it. */
  const anchorOn = (el: Element | null | undefined): ReaderAnchor | null => {
    const row = rowOf(el);
    if (!el || !row) return null;
    const rect = el.getBoundingClientRect();
    return rect.height > 0 && rect.height < box.height ? anchorAt(el, row, rect.top) : null;
  };
  const pressedAnchor = anchorOn(pressed);
  if (pressedAnchor) return pressedAnchor;
  const { left, width } = (column ?? pane).getBoundingClientRect();
  let insideTallBlock: ReaderAnchor | null = null;
  for (const dy of [4, 40, 96, 180]) {
    const hit = document.elementFromPoint(left + width / 2, box.top + dy);
    const anchor = anchorOn(hit);
    if (anchor) return anchor;
    const row = rowOf(hit);
    if (row) insideTallBlock ??= anchorAt(null, row, box.top + dy);
  }
  return insideTallBlock;
}

/** The anchor's offset in the content now: its element's, else the same way down its row. */
export function readerAnchorOffset(anchor: ReaderAnchor, pane: HTMLElement): number | null {
  const paneTop = pane.getBoundingClientRect().top;
  if (anchor.el?.isConnected) return toLayoutPx(anchor.el.getBoundingClientRect().top - paneTop) + pane.scrollTop;
  const rect = pane.querySelector(chatRowSelectorFor(anchor.rowKey))?.getBoundingClientRect();
  return rect && rect.height > 0
    ? toLayoutPx(rect.top + rect.height * anchor.rowRatio - paneTop) + pane.scrollTop
    : null;
}
