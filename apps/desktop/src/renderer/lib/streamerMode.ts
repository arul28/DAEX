import { useSyncExternalStore } from "react";
import { captureProblem } from "../../shared/sentry/capture";

// A recording belongs to this desktop or browser. Never sync its switch to
// another computer, a remote project, or the account's shared appearance.
const KEY = "ade:streamer-mode";
const listeners = new Set<() => void>();
let memoryOnly: boolean | undefined;
let storageProblemReported = false;

function reportStorageProblem() {
  if (storageProblemReported) return;
  storageProblemReported = true;
  captureProblem("Streamer mode could not access local preferences", { fingerprint: ["streamer-mode", "storage"] });
}

function storedMode(): boolean | undefined {
  try { return window.localStorage.getItem(KEY) === "1"; } catch { return undefined; }
}

export function isStreamerModeEnabled() {
  return memoryOnly ?? storedMode() ?? false;
}

function onStorage(event: StorageEvent) {
  if (event.key !== KEY && event.key !== null) return;
  if (storedMode() === undefined) return;
  if (event.storageArea && event.storageArea !== window.localStorage) return;
  memoryOnly = undefined;
  listeners.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  if (!listeners.size) {
    window.addEventListener("storage", onStorage);
    if (storedMode() === undefined) reportStorageProblem();
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

export function useStreamerMode() {
  return useSyncExternalStore(subscribe, isStreamerModeEnabled, () => false);
}

export function useStreamerModeWindowOnly() {
  return useSyncExternalStore(subscribe, () => memoryOnly !== undefined || storedMode() === undefined, () => false);
}

export function setStreamerMode(value: boolean) {
  try {
    if (value) window.localStorage.setItem(KEY, "1");
    else window.localStorage.removeItem(KEY);
    memoryOnly = undefined;
  } catch {
    memoryOnly = value;
    reportStorageProblem();
  }
  listeners.forEach((notify) => notify());
}

// Limit automatic detection to emails and the identifying part of a home
// directory. Names, codes and QR images are marked at their source.
// Start an address only once per word, even in long, unbroken strings.
const emailChar = /[\p{L}\p{M}\p{N}.!#$%&'*+=?^_`{|}~-]/u.source;
const domain = /(?:[\p{L}\p{M}\p{N}_-]+\.)+[\p{L}\p{M}\p{N}-]{2,}/u.source;
const home = /(?:[a-z]:[\\/]Users[\\/]|\/(?:Users|home)\/)[^\\/\r\n]+/.source;
const personal = new RegExp(`(?<!${emailChar})${emailChar}+@${domain}|${home}`, "giu");
const exempt = ".monaco-editor, .xterm, [contenteditable=true], script, style";

export function streamerTitle(title: string, active: boolean) {
  return active ? title.replace(personal, "••••") : title;
}

/** Paint masks, never edit message text, field values, links or copy targets. */
export function installStreamerMasks() {
  const root = document.documentElement;
  root.setAttribute("data-streamer", "");
  const highlight = typeof Highlight === "function" && typeof StaticRange === "function" && globalThis.CSS?.highlights
    ? new Highlight() : null;
  if (highlight) CSS.highlights.set("ade-private", highlight);
  const titles = new Map<Element, string>();

  // A match may cross an inline boundary, e.g. a search hit wrapped in
  // <mark>. Rescan the changed run once, leaving unrelated rows alone.
  const inline = "a,b,bdi,bdo,code,del,em,i,ins,kbd,mark,s,samp,small,span,strong,sub,sup,time,u,var";
  const dirty = new Set<Element>();
  const masks = new WeakMap<Element, { ranges: StaticRange[]; parents: Set<Element> }>();
  function queue(element: Element | null) {
    if (!element || element.closest(exempt)) return;
    while (element.parentElement && element.matches(inline)) element = element.parentElement;
    dirty.add(element);
  }
  function clearRow(row: Element) {
    const old = masks.get(row);
    if (!old) return;
    for (const range of old.ranges) highlight?.delete(range);
    for (const parent of old.parents) {
      parent.removeAttribute("data-streamer-highlight");
      parent.removeAttribute("data-streamer-mask");
    }
    masks.delete(row);
  }
  function maskRow(row: Element) {
    clearRow(row);
    if (!row.isConnected) return;
    const ranges: StaticRange[] = [];
    const parents = new Set<Element>();
    const pieces: Text[] = [];
    function flush() {
      if (!pieces.length) return;
      const text = pieces.length === 1 ? pieces[0]!.data : pieces.map((node) => node.data).join("");
      if (text.includes("@") || text.includes("/") || text.includes("\\")) {
        let i = 0;
        let offset = 0;
        for (const match of text.matchAll(personal)) {
          const end = match.index + match[0].length;
          while (i < pieces.length && offset < end) {
            const node = pieces[i]!;
            const next = offset + node.length;
            if (node.length && next > match.index) {
              if (node.parentElement) parents.add(node.parentElement);
              if (highlight) {
                const range = new StaticRange({
                  startContainer: node, startOffset: Math.max(0, match.index - offset),
                  endContainer: node, endOffset: Math.min(end, next) - offset,
                });
                ranges.push(range);
                highlight.add(range);
              }
            }
            if (next > end) break;
            offset = next;
            i++;
          }
        }
      }
      pieces.length = 0;
    }
    function collect(element: Element) {
      for (const child of element.childNodes) {
        if (child instanceof Text) pieces.push(child);
        else if (child instanceof Element && child.matches(inline) && !child.matches(exempt)) collect(child);
        else flush();
      }
    }
    collect(row);
    flush();
    if (!parents.size) return;
    masks.set(row, { ranges, parents });
    for (const parent of parents) parent.setAttribute(highlight ? "data-streamer-highlight" : "data-streamer-mask", "");
  }
  function repaint() {
    dirty.forEach(maskRow);
    dirty.clear();
  }

  function markElement(element: Element, removed: boolean) {
    // Native title popups live outside the page's CSS.
    const title = element.getAttribute("title");
    const original = titles.get(element);
    if (removed) {
      clearRow(element);
      if (original && title === "Hidden in streamer mode") element.setAttribute("title", original);
      titles.delete(element);
      return;
    }
    if (title && title.search(personal) !== -1) {
      titles.set(element, title);
      element.setAttribute("title", "Hidden in streamer mode");
    } else if (title !== "Hidden in streamer mode") titles.delete(element);
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      element.toggleAttribute("data-streamer-mask", element.value.search(personal) !== -1);
    }
  }

  function visit(node: Node, removed = false) {
    if (node.nodeType === Node.TEXT_NODE) return queue(node.parentElement);
    if (!(node instanceof Element) || node.closest(exempt)) return;
    markElement(node, removed);
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (child) => child instanceof Element && child.matches(exempt) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    while (walker.nextNode()) {
      const child = walker.currentNode;
      if (child instanceof Element) markElement(child, removed);
      else if (!removed) queue(child.parentElement);
    }
  }
  visit(document.body);
  repaint();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes") markElement(record.target as Element, !record.target.isConnected);
      else if (record.type === "characterData") queue(record.target.parentElement);
      else {
        if (record.target instanceof Element) queue(record.target);
        record.removedNodes.forEach((node) => visit(node, true));
        record.addedNodes.forEach((node) => { if (node.isConnected) visit(node); });
      }
    }
    repaint();
  });
  observer.observe(document.body, {
    subtree: true, childList: true, characterData: true, attributeFilter: ["title", "value"],
  });
  const onInput = (event: Event) => {
    if (event.target instanceof Element) markElement(event.target, false);
  };
  document.addEventListener("input", onInput, true);
  return () => {
    observer.disconnect();
    document.removeEventListener("input", onInput, true);
    root.removeAttribute("data-streamer");
    if (highlight) CSS.highlights.delete("ade-private");
    titles.forEach((_, element) => markElement(element, true));
    document.querySelectorAll("[data-streamer-mask], [data-streamer-highlight]").forEach((element) => {
      element.removeAttribute("data-streamer-mask");
      element.removeAttribute("data-streamer-highlight");
    });
  };
}
