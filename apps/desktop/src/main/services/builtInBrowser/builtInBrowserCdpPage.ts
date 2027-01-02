import { isRecord, optionalFiniteNumber, stringOrNull } from "../../../shared/agentObservationNormalizers";
import type { BuiltInBrowserNetworkLogEntry } from "../../../shared/types";
import { normalizeBuiltInBrowserHeaders, redactBuiltInBrowserUrl, type BuiltInBrowserNetworkLogStore } from "./builtInBrowserCapabilities";
import { MAX_NETWORK_LOG_PENDING, setBoundedMapEntry, type DiagnosticFloodGate } from "./builtInBrowserDiagnosticsGuard";

/**
 * Runs in the page. A region counts as the main content only when it holds a
 * real share of the text; a stub `<main>` around a cookie banner does not.
 */
export const readTextSource = (selector: string | null): string => `(() => {
  const selector = ${JSON.stringify(selector)};
  const clean = (value) => String(value || "").replace(/[ \\t]+\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
  const shadowVisibleText = (root, win) => {
    const parts = [];
    const visit = (node, depth) => {
      if (!node || depth > 24) return;
      if (node.nodeType === 3) { parts.push(node.textContent || ""); return; }
      if (node.nodeType === 1) {
        const tag = (node.tagName || "").toUpperCase();
        if (tag === "STYLE" || tag === "SCRIPT" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
        try {
          const st = (win || window).getComputedStyle(node);
          if (st && (st.display === "none" || st.visibility === "hidden")) return;
        } catch {}
        if (tag === "BR") { parts.push("\\n"); return; }
      }
      for (let c = node.firstChild; c; c = c.nextSibling) visit(c, depth + 1);
    };
    visit(root, 0);
    return clean(parts.join(" "));
  };
  const collectSupplementalText = (root, win, depth) => {
    if (!root || depth > 5 || typeof root.querySelectorAll !== "function") return [];
    const chunks = [];
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.shadowRoot) {
        const srText = shadowVisibleText(el.shadowRoot, win);
        if (srText) chunks.push(srText);
        chunks.push(...collectSupplementalText(el.shadowRoot, win, depth + 1));
      }
      const tag = el.tagName;
      if (tag === "IFRAME" || tag === "FRAME") {
        try {
          const doc = el.contentDocument;
          const body = doc && (doc.body || doc.documentElement);
          if (body) {
            const frameText = clean(body.innerText ?? body.textContent);
            if (frameText) chunks.push(frameText);
            chunks.push(...collectSupplementalText(doc, doc.defaultView || win, depth + 1));
          }
        } catch {}
      } else if (!el.childElementCount && !String(el.textContent || "").trim()) {
        try {
          for (const pseudo of ["::before", "::after"]) {
            const raw = (win || window).getComputedStyle(el, pseudo)?.content;
            if (!raw || raw === "none" || raw === "normal" || raw === '""' || raw === "''") continue;
            const text = raw.replace(/^["']|["']$/g, "").trim();
            if (text) chunks.push(text);
          }
        } catch {}
      }
    }
    return chunks;
  };
  const findSelectorDeep = (root, depth) => {
    if (!root || depth > 5 || typeof root.querySelector !== "function") return null;
    try {
      const direct = root.querySelector(selector);
      if (direct) return direct;
    } catch { return null; }
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.shadowRoot) {
        const found = findSelectorDeep(el.shadowRoot, depth + 1);
        if (found) return found;
      }
      if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
        try {
          if (el.contentDocument) {
            const found = findSelectorDeep(el.contentDocument, depth + 1);
            if (found) return found;
          }
        } catch {}
      }
    }
    return null;
  };
  const readNodeText = (node, win) => {
    const base = clean(node && (node.innerText ?? node.textContent));
    const extra = collectSupplementalText(node, win, 0);
    return clean([base, ...extra.filter((c) => !base.includes(c))].join("\\n"));
  };
  if (selector) {
    const node = findSelectorDeep(document, 0);
    if (!node) return { error: "No element matches " + selector + "." };
    return { source: "selector", text: readNodeText(node, node.ownerDocument?.defaultView || window) };
  }
  const isDialogVisible = (node, win) => {
    if (!node || node.nodeType !== 1) return false;
    if (String(node.tagName || "").toUpperCase() === "DIALOG" && !node.open) return false;
    let cur = node;
    while (cur && cur.nodeType === 1) {
      if (cur.hidden || cur.getAttribute("aria-hidden") === "true") return false;
      try {
        const st = (win || window).getComputedStyle(cur);
        if (st) {
          const opacity = parseFloat(st.opacity);
          if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || (Number.isFinite(opacity) && opacity === 0)) {
            return false;
          }
        }
      } catch {}
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    return true;
  };
  const collectVisibleDialogTexts = (mainNode, mainText) => {
    const dialogs = [];
    const seen = new Set();
    const visit = (root, win, depth) => {
      if (!root || depth > 5 || typeof root.querySelectorAll !== "function") return;
      for (const el of Array.from(root.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]'))) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (mainNode && mainNode.contains(el)) continue;
        if (!isDialogVisible(el, win)) continue;
        dialogs.push({ el, win });
      }
      for (const el of Array.from(root.querySelectorAll("*"))) {
        if (el.shadowRoot) visit(el.shadowRoot, win, depth + 1);
      }
    };
    visit(document, window, 0);
    // Drop nested dialog elements already contained inside an outer visible dialog.
    const topDialogs = dialogs.filter((entry) => !dialogs.some(
      (other) => other.el !== entry.el && typeof other.el.contains === "function" && other.el.contains(entry.el)
    ));
    const chunks = [];
    for (const { el, win } of topDialogs) {
      const text = readNodeText(el, win);
      if (text && !mainText.includes(text) && !chunks.includes(text)) chunks.push(text);
    }
    return chunks;
  };
  const body = document.body || document.documentElement;
  const bodyText = readNodeText(body, window);
  const main = document.querySelector("main, [role=main], article");
  const mainText = main ? readNodeText(main, window) : "";
  if (mainText.length >= 500 || (mainText && mainText.length >= bodyText.length * 0.5)) {
    const dialogTexts = collectVisibleDialogTexts(main, mainText);
    const text = dialogTexts.length ? clean([mainText, ...dialogTexts].join("\\n\\n")) : mainText;
    return { source: "main", text };
  }
  return { source: "body", text: bodyText };
})()`;

/** The same bounded, redacted CDP log for Electron and runtime-owned Chromium. */
export function recordBrowserNetworkEvent(
  tab: {
    networkLoggingEnabled: boolean;
    networkLog: BuiltInBrowserNetworkLogStore;
    networkLogPending: Map<string, BuiltInBrowserNetworkLogEntry>;
    cdpNetworkFloodGate: DiagnosticFloodGate;
  },
  method: string,
  params: unknown,
  onFlood?: (suppressedTotal: number) => void,
): void {
  if (!tab.networkLoggingEnabled || !isRecord(params)) return;
  const requestId = stringOrNull(params.requestId);
  if (!requestId) return;
  const isTerminalEvent = method === "Network.loadingFinished" || method === "Network.loadingFailed";
  if (
    method !== "Network.requestWillBeSent"
    && method !== "Network.responseReceived"
    && !isTerminalEvent
  ) {
    return;
  }
  const nowMs = Date.now();
  if (method === "Network.requestWillBeSent") {
    // Rate-limit per request (not per lifecycle event) so a normal asset-heavy
    // page load keeps every admitted request's response + finish events intact,
    // while a request storm is dropped O(1) at request start.
    const admission = tab.cdpNetworkFloodGate.admit(nowMs);
    if (!admission.allowed) {
      tab.networkLog.recordDropped(1);
      if (admission.shouldLog) {
        onFlood?.(admission.suppressedTotal);
      }
      return;
    }
    const request = isRecord(params.request) ? params.request : {};
    const entry: BuiltInBrowserNetworkLogEntry = {
      id: requestId,
      method: stringOrNull(request.method),
      // Redacted at the point of capture, not at read time: the log is read
      // back through `getNetworkLog`, `exportHar`, and any observation the
      // proof drawer promotes, and a miss on one of those leaks the token.
      url: redactBuiltInBrowserUrl(stringOrNull(request.url) ?? "about:blank"),
      status: null,
      statusText: null,
      mimeType: null,
      resourceType: stringOrNull(params.type),
      protocol: null,
      fromCache: false,
      requestHeaders: normalizeBuiltInBrowserHeaders(request.headers),
      responseHeaders: [],
      requestBodySize: typeof request.postData === "string" ? request.postData.length : null,
      responseBodySize: null,
      responseHeaderSize: null,
      timings: {
        startedAt: new Date(nowMs).toISOString(),
        endedAt: null,
        durationMs: null,
        waitMs: null,
        receiveMs: null,
      },
      error: null,
    };
    setBoundedMapEntry(tab.networkLogPending, requestId, entry, MAX_NETWORK_LOG_PENDING);
    tab.networkLog.upsert(entry);
    return;
  }
  // Follow-up events for dropped requests miss both O(1) maps and return with zero allocations.
  const existing = tab.networkLogPending.get(requestId) ?? tab.networkLog.find(requestId);
  if (!existing) return;
  if (method === "Network.responseReceived") {
    const response = isRecord(params.response) ? params.response : {};
    const startedAtMs = Date.parse(existing.timings.startedAt);
    const next: BuiltInBrowserNetworkLogEntry = {
      ...existing,
      status: optionalFiniteNumber(response.status),
      statusText: stringOrNull(response.statusText),
      mimeType: stringOrNull(response.mimeType),
      protocol: stringOrNull(response.protocol),
      fromCache: response.fromDiskCache === true || response.fromPrefetchCache === true,
      responseHeaders: normalizeBuiltInBrowserHeaders(response.headers),
      responseHeaderSize: optionalFiniteNumber(response.encodedDataLength),
      resourceType: stringOrNull(params.type) ?? existing.resourceType,
      timings: {
        ...existing.timings,
        waitMs: Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : null,
      },
    };
    setBoundedMapEntry(tab.networkLogPending, requestId, next, MAX_NETWORK_LOG_PENDING);
    tab.networkLog.upsert(next);
    return;
  }
  if (isTerminalEvent) {
    const startedAtMs = Date.parse(existing.timings.startedAt);
    const durationMs = Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : null;
    const waitMs = existing.timings.waitMs;
    const next: BuiltInBrowserNetworkLogEntry = {
      ...existing,
      responseBodySize: method === "Network.loadingFinished"
        ? optionalFiniteNumber(params.encodedDataLength) ?? existing.responseBodySize
        : existing.responseBodySize,
      error: method === "Network.loadingFailed"
        ? stringOrNull(params.errorText) ?? "request failed"
        : existing.error,
      timings: {
        ...existing.timings,
        endedAt: new Date(nowMs).toISOString(),
        durationMs,
        receiveMs: durationMs != null && waitMs != null ? Math.max(0, durationMs - waitMs) : null,
      },
    };
    tab.networkLogPending.delete(requestId);
    tab.networkLog.upsert(next);
  }
}
