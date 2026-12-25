import type { WebContents } from "electron";
import { AGENT_DOM_COLLECTOR_FUNCTION } from "../../../shared/agentObservation";
import type {
  BuiltInBrowserDomSnapshot,
  BuiltInBrowserElementSnapshot,
} from "../../../shared/types";
import type { Logger } from "../logging/logger";
import {
  frameToParentPoint,
  frameToParentRect,
  frameTransformFromBox,
  type CdpBoxModelResponse,
} from "../shared/cdpFrameTransform";
import { normalizeDimension } from "./builtInBrowserConstants";
import {
  attachAllCrossSiteIframeTargets,
  attachCrossSiteIframeTarget,
  type SendDebuggerCommand,
} from "./builtInBrowserHitTest";

type CdpDomNode = {
  nodeId?: number;
  backendNodeId?: number;
  nodeType?: number;
  nodeName?: string;
  localName?: string;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: Array<CdpDomNode & { shadowRootType?: string }>;
  contentDocument?: CdpDomNode;
  frameId?: string;
  nodeValue?: string;
};

export type CdpQuadBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  center: { x: number; y: number };
};

/** Compute an axis-aligned viewport rect & center from a CDP 8-number quad. */
export function cdpQuadBounds(quad: readonly number[] | undefined | null): CdpQuadBounds | null {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  if (xs.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
  if (ys.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
  const x = Math.min(...(xs as number[]));
  const y = Math.min(...(ys as number[]));
  const right = Math.max(...(xs as number[]));
  const bottom = Math.max(...(ys as number[]));
  const width = right - x;
  const height = bottom - y;
  return {
    x,
    y,
    width,
    height,
    center: { x: x + width / 2, y: y + height / 2 },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * True only for same-site / inline `srcdoc` / `about:blank` / `data:` iframes.
 * Third-party cross-origin `https://...` frames (payment widgets, SSO/OAuth,
 * banking embeds, ads) MUST return false so CDP OOPIF attachment never scrapes
 * third-party authenticated origins.
 */
export function isAllowedSupplementalIframe(
  attrs: Record<string, string>,
  pageUrl: string | null | undefined,
): boolean {
  if ("srcdoc" in attrs) return true;
  const rawSrc = (attrs.src ?? "").trim();
  if (!rawSrc || rawSrc === "about:srcdoc" || rawSrc === "about:blank") return true;
  if (/^data:/i.test(rawSrc)) return true;
  if (!pageUrl) return false;
  try {
    const base = new URL(pageUrl);
    const resolved = new URL(rawSrc, base);
    return resolved.origin === base.origin;
  } catch {
    return false;
  }
}

/**
 * Where the center of a sandboxed frame's control is now. Its place was read
 * against the frame's, which moves when the page scrolls, so this scrolls the
 * control into the window and moves the point by as much as the frame moved.
 */
export async function cdpFrameTargetCenter(
  send: SendDebuggerCommand,
  wc: WebContents,
  element: BuiltInBrowserElementSnapshot,
): Promise<{ x: number; y: number }> {
  const listedAt = element.cdpFrameOrigin ?? null;
  await send(wc, "DOM.enable").catch(() => {});
  const owner = await send<{ backendNodeId?: number }>(wc, "DOM.getFrameOwner", {
    frameId: element.cdpFrameId!,
  }).catch(() => null);
  const backendNodeId = owner?.backendNodeId;
  let box: CdpQuadBounds | null = null;
  if (typeof backendNodeId === "number") {
    if (listedAt) {
      await send(wc, "DOM.scrollIntoViewIfNeeded", {
        backendNodeId,
        rect: { ...element.frame, x: element.frame.x - listedAt.x, y: element.frame.y - listedAt.y },
      }).catch(() => {});
    }
    const measured = await send<{ model?: { content?: number[] } }>(wc, "DOM.getBoxModel", { backendNodeId }).catch(() => null);
    box = cdpQuadBounds(measured?.model?.content);
  }
  if (box && (box.width <= 0 || box.height <= 0)) {
    throw new Error("Observed iframe element is no longer visible. Observe again before acting.");
  }
  const moved = box && listedAt ? { x: box.x - listedAt.x, y: box.y - listedAt.y } : { x: 0, y: 0 };
  return {
    x: normalizeDimension(element.center.x + moved.x),
    y: normalizeDimension(element.center.y + moved.y),
  };
}

export type CollectCdpSupplementalDeps = {
  sendDebuggerCommand: SendDebuggerCommand;
  ensurePageEnabled: (wc: WebContents) => Promise<void>;
  normalizeDomWithContext: (value: unknown) => BuiltInBrowserDomSnapshot | null;
  logger: () => Logger | null | undefined;
  preserveAutoAttach?: boolean;
};

const CLOSED_INTERACTIVE_TAGS = new Set(["input", "button", "textarea", "select", "a"]);

/**
 * How many controls open a list that starts with what is on screen. Not every
 * one in view: the page lists more plain tiles in a whole-page read, and the
 * added ones come among what is off screen.
 */
export function leadingInViewCount(elements: readonly BuiltInBrowserElementSnapshot[]): number {
  const first = elements.findIndex((element) => element.offscreen === true);
  return first < 0 ? elements.length : first;
}

/**
 * Supplements the in-page JS DOM snapshot with elements that JS alone cannot
 * cross: (1) sandboxed same-site `about:srcdoc` child iframes whose opaque
 * origin blocks `frameElement.contentDocument`, and (2) closed shadow roots
 * whose `host.shadowRoot` is `null`. Cross-origin third-party iframes stay
 * excluded by design.
 */
export async function collectCdpSupplementalElements(
  deps: CollectCdpSupplementalDeps,
  wc: WebContents,
  baseSnapshot: BuiltInBrowserDomSnapshot,
  maxElements: number,
  wholePage = false,
): Promise<BuiltInBrowserElementSnapshot[]> {
  const { sendDebuggerCommand, ensurePageEnabled, normalizeDomWithContext, logger, preserveAutoAttach } = deps;
  const extras: BuiltInBrowserElementSnapshot[] = [];
  // Only what is on screen counts against the list: the rest of a whole-page
  // read comes after it, and must not take the room of a control in view.
  const inViewCount = leadingInViewCount(baseSnapshot.elements);
  const offscreenExtras: BuiltInBrowserElementSnapshot[] = [];
  const remaining = () => Math.max(0, maxElements - inViewCount - extras.length);
  const addExtra = (element: Omit<BuiltInBrowserElementSnapshot, "index">): void => {
    if (!element.offscreen) extras.push({ ...element, index: inViewCount + extras.length + 1 });
    else if (offscreenExtras.length < maxElements) offscreenExtras.push({ ...element, index: 0 });
  };
  if (remaining() <= 0) return extras;
  const viewportW = baseSnapshot.viewport.width || 1280;
  const viewportH = baseSnapshot.viewport.height || 800;

  /**
   * Same rule as the in-page list: in view, or in a whole-page read, scrolled to vertically.
   * A frame lists only what its own box shows: scrolling the page reaches no further into it.
   */
  const placeInPage = (frame: { x: number; y: number; width: number; height: number }): { offscreen?: boolean } | null => {
    if (frame.x + frame.width < 0 || frame.x > viewportW) return null;
    const offscreen = frame.y + frame.height < 0 || frame.y > viewportH;
    if (offscreen && !wholePage) return null;
    return wholePage ? { offscreen } : {};
  };
  const collectorInput = () => JSON.stringify({ maxElements: remaining() });

  const isNearDuplicate = (tagName: string | null, center: { x: number; y: number }): boolean => {
    const matches = (b: BuiltInBrowserElementSnapshot) =>
      b.tagName === tagName
      && Math.abs(b.center.x - center.x) < 4
      && Math.abs(b.center.y - center.y) < 4;
    return baseSnapshot.elements.some(matches) || extras.some(matches) || offscreenExtras.some(matches);
  };

  // 1. Sandboxed `about:srcdoc` child frames (same renderer, opaque origin).
  try {
    await ensurePageEnabled(wc);
    const treeRes = await sendDebuggerCommand<{
      frameTree?: {
        frame?: { id?: string; url?: string };
        childFrames?: Array<{ frame?: { id?: string; url?: string; name?: string } }>;
      };
    }>(wc, "Page.getFrameTree");
    const childFrames = treeRes.frameTree?.childFrames ?? [];
    const srcdocFrames = childFrames.filter(
      (c) => c.frame?.id && (c.frame.url === "about:srcdoc" || !c.frame.url || c.frame.url.startsWith("data:")),
    );
    if (srcdocFrames.length > 0) {
      await sendDebuggerCommand(wc, "DOM.enable").catch(() => {});
      await sendDebuggerCommand(wc, "DOM.getDocument", { depth: 0 }).catch(() => {});
      for (const child of srcdocFrames) {
        if (remaining() <= 0) break;
        const frameId = child.frame!.id!;
        try {
          const owner = await sendDebuggerCommand<{ backendNodeId?: number }>(wc, "DOM.getFrameOwner", { frameId });
          if (typeof owner.backendNodeId !== "number") continue;
          const box = await sendDebuggerCommand<{ model?: { content?: number[] } }>(wc, "DOM.getBoxModel", {
            backendNodeId: owner.backendNodeId,
          });
          const quad = box.model?.content;
          if (!Array.isArray(quad) || quad.length < 8) continue;
          const offsetX = quad[0]!;
          const offsetY = quad[1]!;
          const world = await sendDebuggerCommand<{ executionContextId?: number }>(wc, "Page.createIsolatedWorld", {
            frameId,
            worldName: "__daex_srcdoc_observe__",
          });
          if (typeof world.executionContextId !== "number") continue;
          const evalRes = await sendDebuggerCommand<{ result?: { value?: unknown } }>(wc, "Runtime.evaluate", {
            contextId: world.executionContextId,
            expression: `(${AGENT_DOM_COLLECTOR_FUNCTION})(${collectorInput()})`,
            returnByValue: true,
            silent: true,
          });
          const rec = isRecord(evalRes.result?.value) ? evalRes.result.value : null;
          const snap = rec ? normalizeDomWithContext(rec.snapshot) : null;
          if (!snap) continue;
          for (const el of snap.elements) {
            if (remaining() <= 0) break;
            const fx = el.frame.x + offsetX;
            const fy = el.frame.y + offsetY;
            const place = placeInPage({ x: fx, y: fy, width: el.frame.width, height: el.frame.height });
            if (!place) continue;
            const center = { x: el.center.x + offsetX, y: el.center.y + offsetY };
            if (isNearDuplicate(el.tagName, center)) continue;
            addExtra({
              ...el,
              ...place,
              cdpFrameId: frameId,
              cdpFrameOrigin: { x: offsetX, y: offsetY },
              frame: { x: fx, y: fy, width: el.frame.width, height: el.frame.height },
              center,
            });
          }
        } catch (err) {
          logger()?.debug("built_in_browser.srcdoc_frame_observe_failed", {
            frameId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  } catch (err) {
    logger()?.debug("built_in_browser.frame_tree_probe_failed", {
      err: err instanceof Error ? err.message : String(err),
    });
  }

  // 2. Closed shadow roots + sandboxed same-site / srcdoc OOPIFs via
  //    `DOM.getDocument({ depth: -1, pierce: true })`.
  if (remaining() > 0) {
    try {
      await sendDebuggerCommand(wc, "DOM.enable").catch(() => {});
      const docRes = await sendDebuggerCommand<{ root?: CdpDomNode }>(wc, "DOM.getDocument", {
        depth: -1,
        pierce: true,
      });
      const attrMap = (attrs?: string[]): Record<string, string> => {
        const out: Record<string, string> = {};
        if (!Array.isArray(attrs)) return out;
        for (let i = 0; i + 1 < attrs.length; i += 2) {
          out[attrs[i]!.toLowerCase()] = attrs[i + 1]!;
        }
        return out;
      };
      const subtreeText = (n: CdpDomNode): string => {
        if (n.nodeType === 3) return n.nodeValue || "";
        return (n.children ?? []).map(subtreeText).join(" ").replace(/\s+/g, " ").trim();
      };
      const closedNodes: Array<{
        node: CdpDomNode;
        attrs: Record<string, string>;
        text: string;
        labelFromFor?: string;
        frameTitle?: string;
      }> = [];
      const oopifFrames: Array<{ backendNodeId: number; frameId: string }> = [];
      const seenOopifIds = new Set<string>();
      const collectLabelsById = (rootNode: CdpDomNode): Map<string, string> => {
        const map = new Map<string, string>();
        const scan = (n: CdpDomNode | undefined, d: number) => {
          if (!n || d > 16) return;
          const t = (n.localName || n.nodeName || "").toLowerCase();
          if (t === "label") {
            const a = attrMap(n.attributes);
            const forId = a.for?.trim();
            const txt = subtreeText(n);
            if (forId && txt) map.set(forId, txt);
          }
          for (const c of n.children ?? []) scan(c, d + 1);
        };
        scan(rootNode, 0);
        return map;
      };
      const walk = (
        node: CdpDomNode | undefined,
        inPiercedContext: boolean,
        depth: number,
        labelsById?: Map<string, string>,
        frameTitle?: string,
      ) => {
        if (!node || depth > 24 || (closedNodes.length >= 40 && oopifFrames.length >= 12)) return;
        const tag = (node.localName || node.nodeName || "").toLowerCase();
        const attrs = node.nodeType === 1 ? attrMap(node.attributes) : {};
        if ((tag === "iframe" || tag === "frame") && typeof node.backendNodeId === "number") {
          const isSandboxedOrSrcdoc = "sandbox" in attrs || "srcdoc" in attrs;
          const allowedFrame = isAllowedSupplementalIframe(attrs, baseSnapshot.url);
          if (
            allowedFrame
            && isSandboxedOrSrcdoc
            && node.frameId
            && !node.contentDocument
            && !seenOopifIds.has(node.frameId)
            && oopifFrames.length < 12
          ) {
            seenOopifIds.add(node.frameId);
            oopifFrames.push({ backendNodeId: node.backendNodeId, frameId: node.frameId });
          } else if (allowedFrame && node.contentDocument && isSandboxedOrSrcdoc) {
            const docLabels = collectLabelsById(node.contentDocument);
            walk(node.contentDocument, true, depth + 1, docLabels, attrs.title || frameTitle);
          }
        }
        if (inPiercedContext && node.nodeType === 1 && typeof node.backendNodeId === "number" && closedNodes.length < 40) {
          const role = (attrs.role || "").toLowerCase();
          if (CLOSED_INTERACTIVE_TAGS.has(tag) || role === "button" || role === "textbox" || role === "link") {
            const labelFromFor = attrs.id && labelsById ? labelsById.get(attrs.id) : undefined;
            closedNodes.push({
              node,
              attrs,
              text: subtreeText(node),
              ...(labelFromFor ? { labelFromFor } : {}),
              ...(frameTitle ? { frameTitle } : {}),
            });
          }
        }
        for (const sr of node.shadowRoots ?? []) {
          const srLabels = sr.shadowRootType === "closed" ? collectLabelsById(sr) : labelsById;
          walk(sr, inPiercedContext || sr.shadowRootType === "closed", depth + 1, srLabels, frameTitle);
        }
        for (const child of node.children ?? []) {
          walk(child, inPiercedContext, depth + 1, labelsById, frameTitle);
        }
      };
      walk(docRes.root, false, 0);

      // Probe sandboxed same-site / `srcdoc` opaque-origin OOPIF child targets.
      // Chromium `DOM.getBoxModel` returns viewport pixels directly.
      if (oopifFrames.length > 0 && remaining() > 0) {
        const autoAttached = await attachAllCrossSiteIframeTargets(sendDebuggerCommand, wc, undefined, {
          preserveAutoAttach,
          logger: logger(),
        });
        const extraReleases: Array<() => Promise<void>> = [];
        try {
          for (const frameInfo of oopifFrames) {
            if (remaining() <= 0) break;
            try {
              const box = await sendDebuggerCommand<CdpBoxModelResponse>(wc, "DOM.getBoxModel", {
                backendNodeId: frameInfo.backendNodeId,
              });
              const viewportTransform = frameTransformFromBox(box);
              const frameBox = cdpQuadBounds(box.model?.content);
              let childSessionId = autoAttached.sessions.get(frameInfo.frameId);
              if (!childSessionId) {
                const direct = await attachCrossSiteIframeTarget(sendDebuggerCommand, wc, frameInfo.frameId, undefined, {
                  preserveAutoAttach,
                  logger: logger(),
                });
                if (direct) {
                  childSessionId = direct.sessionId;
                  extraReleases.push(direct.release);
                }
              }
              if (!childSessionId) continue;
              const evalRes = await sendDebuggerCommand<{ result?: { value?: unknown } }>(
                wc,
                "Runtime.evaluate",
                {
                  expression: `(${AGENT_DOM_COLLECTOR_FUNCTION})(${collectorInput()})`,
                  returnByValue: true,
                  silent: true,
                },
                childSessionId,
              );
              const rec = isRecord(evalRes.result?.value) ? evalRes.result.value : null;
              const snap = rec ? normalizeDomWithContext(rec.snapshot) : null;
              if (!snap) continue;
              for (const el of snap.elements) {
                if (remaining() <= 0) break;
                const mappedFrame = frameToParentRect(el.frame, viewportTransform);
                const mappedCenter = frameToParentPoint(el.center, viewportTransform);
                const place = placeInPage(mappedFrame);
                if (!place) continue;
                if (isNearDuplicate(el.tagName, mappedCenter)) continue;
                addExtra({
                  ...el,
                  ...place,
                  cdpFrameId: frameInfo.frameId,
                  ...(frameBox ? { cdpFrameOrigin: { x: frameBox.x, y: frameBox.y } } : {}),
                  frame: mappedFrame,
                  center: mappedCenter,
                });
              }
            } catch (err) {
              logger()?.debug("built_in_browser.oopif_observe_failed", {
                frameId: frameInfo.frameId,
                err: err instanceof Error ? err.message : String(err),
              });
            }
          }
        } finally {
          for (const release of extraReleases) await release();
          await autoAttached.release();
        }
      }

      for (const item of closedNodes) {
        if (remaining() <= 0) break;
        const backendNodeId = item.node.backendNodeId!;
        try {
          const box = await sendDebuggerCommand<{ model?: { border?: number[] } }>(wc, "DOM.getBoxModel", {
            backendNodeId,
          });
          const bounds = cdpQuadBounds(box.model?.border);
          if (!bounds) continue;
          const { x, y, width, height, center } = bounds;
          const place = width > 0 && height > 0 ? placeInPage(bounds) : null;
          if (!place) continue;
          const tagName = (item.node.localName || item.node.nodeName || "").toLowerCase();
          if (isNearDuplicate(tagName, center)) continue;
          const label =
            item.attrs["aria-label"]
            || item.labelFromFor
            || item.attrs.placeholder
            || item.attrs.title
            || item.frameTitle
            || item.attrs.name
            || item.text
            || null;
          const editable = tagName === "input" || tagName === "textarea";
          addExtra({
            tagName,
            role: item.attrs.role || null,
            label: label ? label.slice(0, 300) : null,
            text: item.text ? item.text.slice(0, 300) : null,
            value: null,
            placeholder: item.attrs.placeholder ? item.attrs.placeholder.slice(0, 300) : null,
            selector: item.attrs.id ? `${tagName}#${item.attrs.id}` : tagName,
            testId: item.attrs["data-testid"] || item.attrs["data-test-id"] || null,
            href: tagName === "a" ? (item.attrs.href || null) : null,
            disabled: "disabled" in item.attrs || item.attrs["aria-disabled"] === "true",
            ...(editable ? { editable: true } : {}),
            cdpBackendNodeId: backendNodeId,
            ...place,
            frame: { x, y, width, height },
            center,
          });
        } catch {
          // Skip unlaid-out / invisible closed shadow nodes.
        }
      }
    } catch (err) {
      logger()?.debug("built_in_browser.pierced_dom_probe_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return [...extras, ...offscreenExtras];
}
