import {
  MAX_THREAD_COMMENT_EXCERPT_CHARS,
  THREAD_COMMENT_CONTEXT_CHARS,
  collapseWhitespace,
  threadMediaSourceKey,
  type ChatThreadCommentAnchor,
  type ThreadMediaKind,
} from "../../../shared/threadComments";

/** The element a thread comment hangs off: one finished agent reply. */
export const THREAD_COMMENT_MESSAGE_SELECTOR = "[data-thread-comment-key]";

/** An image or video in a reply that can take a comment or go into the next message. */
export const THREAD_MEDIA_SELECTOR = "[data-thread-media]";

/**
 * The attributes that mark one image or video in a reply. `source` is what
 * the reply names it by (a markdown path, `ade-proof://<id>`); `attachPath`
 * is where the chat's machine finds the file, or an http(s) URL. With no
 * `attachPath` the media can take comments but cannot be attached.
 */
export function threadMediaAttributes(media: {
  kind: ThreadMediaKind;
  source: string;
  label: string;
  attachPath?: string | null;
}): Record<string, string> {
  return {
    "data-thread-media": media.kind,
    "data-thread-media-source": media.source,
    "data-thread-media-label": media.label,
    ...(media.attachPath ? { "data-thread-media-attach": media.attachPath } : {}),
  };
}

export type ThreadMediaInfo = {
  kind: ThreadMediaKind;
  source: string;
  label: string;
  attachPath: string | null;
};

export function readThreadMedia(element: HTMLElement): ThreadMediaInfo | null {
  const kind = element.dataset.threadMedia;
  const source = element.dataset.threadMediaSource;
  if ((kind !== "image" && kind !== "video") || !source) return null;
  return {
    kind,
    source,
    label: element.dataset.threadMediaLabel ?? "",
    attachPath: element.dataset.threadMediaAttach ?? null,
  };
}

/**
 * The visible picture or player inside a marked media element: what a ring
 * is drawn around and what the hover buttons sit on. The marked element also
 * holds the caption, so it is wider and taller than the media.
 */
export function threadMediaBox(element: HTMLElement): HTMLElement {
  const media = element.querySelector<HTMLElement>("img, video:not([hidden])");
  if (media) return (media.closest("button") as HTMLElement | null) ?? media;
  return (element.firstElementChild as HTMLElement | null) ?? element;
}

/** A range over one whole node: how a media comment marks its picture. */
export function rangeAroundNode(node: Node): Range {
  const range = document.createRange();
  range.selectNode(node);
  return range;
}

function mediaElementsOf(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(THREAD_MEDIA_SELECTOR));
}

/** The anchor for one image or video inside a reply. */
export function captureMediaAnchor(root: HTMLElement, element: HTMLElement): ChatThreadCommentAnchor | null {
  const info = readThreadMedia(element);
  const mediaIndex = mediaElementsOf(root).indexOf(element);
  if (!info || mediaIndex < 0) return null;
  return { kind: "media", mediaKind: info.kind, source: info.source, label: info.label, mediaIndex };
}

/** Finds a media anchor's element again: same source, nearest to its old place. Null when it is gone. */
export function resolveThreadMediaElement(root: HTMLElement, anchor: ChatThreadCommentAnchor): HTMLElement | null {
  if (anchor.kind !== "media") return null;
  const all = mediaElementsOf(root);
  let best: HTMLElement | null = null;
  let bestDistance = Infinity;
  for (let index = 0; index < all.length; index += 1) {
    const element = all[index]!;
    // The stored source is trimmed and capped; compare in the same form.
    if (threadMediaSourceKey(element.dataset.threadMediaSource ?? "") !== anchor.source) continue;
    const distance = Math.abs(index - anchor.mediaIndex);
    if (distance < bestDistance) {
      best = element;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * The reply's visible text as one whitespace-collapsed string, with the DOM
 * position of every character in it. Anchors are stored in collapsed form so a
 * re-render that changes line breaks or indentation still finds them.
 */
export type CollapsedText = {
  text: string;
  /** Parallel arrays for each char of `text`: its text node and offset (avoids per-char object churn). */
  nodes: Text[];
  offsets: number[];
  /** Per-text-node slice `[start, end)` in `nodes`/`offsets` for O(log k) selection lookup. */
  nodeRanges: Map<Text, { start: number; end: number }>;
};

const EMPTY_COLLAPSED_TEXT: CollapsedText = {
  text: "",
  nodes: [],
  offsets: [],
  nodeRanges: new Map(),
};

const BLOCK_BOUNDARY_TAGS = new Set([
  "TD", "TH", "LI", "P", "DIV", "PRE", "CODE",
  "H1", "H2", "H3", "H4", "H5", "H6",
]);

function isWhitespaceChar(str: string, index: number): boolean {
  const code = str.charCodeAt(index);
  if (code <= 0x20) return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
  return code > 0x7f && /\s/.test(str[index]!);
}

export function collapsedTextOf(root: HTMLElement): CollapsedText {
  if (root.closest("[data-thread-comment-ignore]")) return EMPTY_COLLAPSED_TEXT;
  // Prune ignored subtrees at the element boundary instead of calling `closest`
  // on every text node in the reply.
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          return (node as Element).hasAttribute("data-thread-comment-ignore")
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  const chunks: string[] = [];
  const nodes: Text[] = [];
  const offsets: number[] = [];
  const nodeRanges = new Map<Text, { start: number; end: number }>();
  let lastWasSpace = true;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const raw = node.data;
    const len = raw.length;
    if (len === 0) continue;
    const rangeStart = nodes.length;
    let runStart = -1;
    for (let index = 0; index < len; index += 1) {
      if (isWhitespaceChar(raw, index)) {
        if (runStart >= 0) {
          chunks.push(raw.slice(runStart, index));
          runStart = -1;
        }
        if (lastWasSpace) continue;
        chunks.push(" ");
        nodes.push(node);
        offsets.push(index);
        lastWasSpace = true;
      } else {
        if (runStart < 0) runStart = index;
        nodes.push(node);
        offsets.push(index);
        lastWasSpace = false;
      }
    }
    if (runStart >= 0) chunks.push(raw.slice(runStart));
    // Block boundaries (cells, list items) often carry no whitespace text
    // node between them; treat each text node edge as a soft space so
    // "row1" + "row2" does not read as "row1row2".
    if (!lastWasSpace && node.parentElement && BLOCK_BOUNDARY_TAGS.has(node.parentElement.tagName)) {
      const lastIndex = nodes.length - 1;
      if (lastIndex >= 0) {
        const lastNode = nodes[lastIndex]!;
        chunks.push(" ");
        nodes.push(lastNode);
        offsets.push(lastNode.data.length);
        lastWasSpace = true;
      }
    }
    if (nodes.length > rangeStart) {
      nodeRanges.set(node, { start: rangeStart, end: nodes.length });
    }
  }
  return { text: chunks.join(""), nodes, offsets, nodeRanges };
}

function collapsedIndexOf(collapsed: CollapsedText, node: Node, offset: number): number {
  const total = collapsed.nodes.length;
  if (total === 0) return 0;
  // Fast path: selection boundary sits directly inside a Text node (99% of selections).
  if (node.nodeType === Node.TEXT_NODE) {
    const span = collapsed.nodeRanges.get(node as Text);
    if (span) {
      let lo = span.start;
      let hi = span.end;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (collapsed.offsets[mid]! < offset) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }
  }
  // Fallback for Element boundaries or collapsed-whitespace-only Text nodes:
  // `collapsed.nodes`/`offsets` are monotonic in document order, so binary
  // search finds the first collapsed char at or after `(node, offset)` in O(log N).
  const probe = document.createRange();
  let lo = 0;
  let hi = total;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midNode = collapsed.nodes[mid]!;
    probe.setStart(midNode, Math.min(collapsed.offsets[mid]!, midNode.data.length));
    if (probe.comparePoint(node, offset) <= 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Captures a text anchor for the current selection inside one reply. */
export function captureTextAnchor(root: HTMLElement, range: Range): ChatThreadCommentAnchor | null {
  const collapsed = collapsedTextOf(root);
  let start = collapsedIndexOf(collapsed, range.startContainer, range.startOffset);
  let end = collapsedIndexOf(collapsed, range.endContainer, range.endOffset);
  // Trim the selection itself, so the stored context sits right against the
  // quote and still tells repeated quotes apart.
  while (start < end && collapsed.text[start] === " ") start += 1;
  while (end > start && collapsed.text[end - 1] === " ") end -= 1;
  if (end <= start) return null;
  const quote = collapsed.text.slice(start, end);
  return {
    kind: "text",
    quote,
    prefix: collapsed.text.slice(Math.max(0, start - THREAD_COMMENT_CONTEXT_CHARS), start),
    suffix: collapsed.text.slice(end, end + THREAD_COMMENT_CONTEXT_CHARS),
  };
}

function commonSuffixLengthAt(haystack: string, endIndex: number, target: string): number {
  let count = 0;
  const max = Math.min(endIndex, target.length);
  while (count < max && haystack.charCodeAt(endIndex - 1 - count) === target.charCodeAt(target.length - 1 - count)) {
    count += 1;
  }
  return count;
}

function commonPrefixLengthAt(haystack: string, startIndex: number, target: string): number {
  let count = 0;
  const max = Math.min(haystack.length - startIndex, target.length);
  while (count < max && haystack.charCodeAt(startIndex + count) === target.charCodeAt(count)) {
    count += 1;
  }
  return count;
}

/** Finds a stored anchor in a reply again. Null when the text is gone. */
export function resolveThreadCommentRange(
  root: HTMLElement,
  anchor: ChatThreadCommentAnchor,
  collapsedCache?: Map<HTMLElement, CollapsedText>,
): Range | null {
  if (anchor.kind === "media") {
    const element = resolveThreadMediaElement(root, anchor);
    return element ? rangeAroundNode(threadMediaBox(element)) : null;
  }
  if (anchor.kind === "table_row") {
    const row = tableRowFor(root, anchor.tableIndex, anchor.rowIndex);
    if (!row) return null;
    const range = document.createRange();
    range.selectNodeContents(row);
    return range;
  }
  let collapsed = collapsedCache?.get(root);
  if (!collapsed) {
    collapsed = collapsedTextOf(root);
    collapsedCache?.set(root, collapsed);
  }
  const quote = collapseWhitespace(anchor.quote);
  if (!quote) return null;
  let best = -1;
  let bestScore = -1;
  for (let at = collapsed.text.indexOf(quote); at >= 0; at = collapsed.text.indexOf(quote, at + 1)) {
    const score = commonSuffixLengthAt(collapsed.text, at, anchor.prefix)
      + commonPrefixLengthAt(collapsed.text, at + quote.length, anchor.suffix);
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
  }
  if (best < 0) return null;
  const firstNode = collapsed.nodes[best];
  const lastIndex = best + quote.length - 1;
  const lastNode = collapsed.nodes[lastIndex];
  if (!firstNode || !lastNode) return null;
  const range = document.createRange();
  range.setStart(firstNode, collapsed.offsets[best]!);
  range.setEnd(lastNode, Math.min(collapsed.offsets[lastIndex]! + 1, lastNode.data.length));
  return range;
}

function tableRowFor(root: HTMLElement, tableIndex: number, rowIndex: number): HTMLTableRowElement | null {
  const table = root.querySelectorAll("table")[tableIndex];
  if (!table) return null;
  const body = table.tBodies[0];
  const rows = body ? Array.from(body.rows) : Array.from(table.rows).slice(1);
  return rows[rowIndex] ?? null;
}

/** The anchor for a table body row: its place in the reply plus its header/value pairs. */
export function captureTableRowAnchor(root: HTMLElement, row: HTMLTableRowElement): ChatThreadCommentAnchor | null {
  const table = row.closest("table");
  if (!table || !root.contains(table) || row.parentElement?.tagName !== "TBODY") return null;
  const tableIndex = Array.from(root.querySelectorAll("table")).indexOf(table);
  const rowIndex = Array.from(table.tBodies[0]?.rows ?? []).indexOf(row);
  if (tableIndex < 0 || rowIndex < 0) return null;
  const headerRow = table.tHead?.rows[0];
  const headers = headerRow ? Array.from(headerRow.cells).map((cell) => collapseWhitespace(cell.textContent ?? "")) : [];
  const cells = Array.from(row.cells).map((cell) => collapseWhitespace(cell.textContent ?? ""));
  if (!cells.some(Boolean)) return null;
  return { kind: "table_row", tableIndex, rowIndex, headers, cells };
}

/** The first words of a reply, for the agent-facing source label. */
export function messageExcerptOf(root: HTMLElement): string {
  return collapseWhitespace(root.textContent ?? "").slice(0, MAX_THREAD_COMMENT_EXCERPT_CHARS);
}
