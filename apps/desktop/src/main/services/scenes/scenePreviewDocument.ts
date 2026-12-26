/**
 * Pure shared document & asset helpers for `daex scene preview`.
 *
 * Used by both Electron's in-process `scenePreviewRenderer.ts` and the
 * headless Chromium CDP fallback `headlessScenePreviewRenderer.ts`, keeping
 * the rendered host page, CSP, fonts, Three.js injection, and problem
 * deduplication identical across both engines.
 */

import fs from "node:fs";
import path from "node:path";
import { escapeForScript } from "../../../shared/chatSceneDocument";
import { SCENE_CONTENT_SECURITY_POLICY, sceneFrameMessage } from "../../../shared/chatScene";
import type { ScenePreviewProblem } from "../../../shared/scenePreview";
import { isWoff2, SCENE_FONT_FACES, sceneFontFaceRule } from "../../../shared/sceneFontFaces";
import { SCENE_THREE_ASSET } from "../../../shared/chatSceneThree";
import type { Logger } from "../logging/logger";

export const PREVIEW_DEADLINE_MS = 20_000;
/**
 * The hard stop for one render. The settle deadline above is checked between
 * awaits, and a scene stuck in `while (true) {}` holds the renderer so no await
 * ever returns; past this the renderer is terminated.
 */
export const PREVIEW_HARD_DEADLINE_MS = 25_000;
/** After settle (or the deadline for one), wait this long for late errors. */
export const LATE_ERROR_GRACE_MS = 300;
export const MAX_CAPTURE_HEIGHT = 4_000;
export const MAX_PROBLEMS = 40;

export type PreviewState = {
  readyMs: number | null;
  settledMs: number | null;
  height: number;
  errors: string[];
};

let fontFaceCssCache: string | null = null;

/**
 * ADE's two variable fonts as `@font-face` data URLs, for parity with the
 * chat's frames. Packaged: the hashed copies in the renderer's assets. Dev: the
 * package files. Empty when neither is found; the scene then draws in the
 * system fallbacks.
 */
export function resolveFontFaceCss(roots: { appPath: string; rendererDir: string }): string {
  if (fontFaceCssCache !== null) return fontFaceCssCache;
  const assetsDir = path.join(roots.rendererDir, "assets");
  let assets: string[] = [];
  try { assets = fs.readdirSync(assetsDir); } catch { assets = []; }
  const rules: string[] = [];
  for (const face of SCENE_FONT_FACES) {
    const asset = assets.find((name) => face.assetPattern.test(name));
    const file = asset ? path.join(assetsDir, asset) : path.join(roots.appPath, "node_modules", face.packageFile);
    try {
      const bytes = fs.readFileSync(file);
      if (isWoff2(bytes)) rules.push(sceneFontFaceRule(face.family, bytes.toString("base64")));
    } catch {
      // Not shipped here; the system fallback stands in.
    }
  }
  fontFaceCssCache = rules.join("\n");
  return fontFaceCssCache;
}

let threeSourceCache: string | null = null;

/**
 * three.js for a 3D scene, the same file the chat inlines. Packaged: the
 * renderer's assets. Dev: the Vite server, which bundles it on first request.
 * Empty when neither answers; the preview then reports the scene's own error.
 */
export async function resolveThreeSource(roots: { rendererDir: string; logger?: Logger | null }): Promise<string> {
  if (threeSourceCache) return threeSourceCache;
  try {
    threeSourceCache = fs.readFileSync(path.join(roots.rendererDir, SCENE_THREE_ASSET), "utf8");
    return threeSourceCache;
  } catch {
    // Not built here; a dev run serves it.
  }
  const devServer = process.env.VITE_DEV_SERVER_URL;
  if (!devServer) {
    roots.logger?.warn("scene_preview.three_source_missing", { rendererDir: roots.rendererDir, devServer: null });
    return "";
  }
  try {
    const response = await fetch(new URL(`/${SCENE_THREE_ASSET}`, devServer));
    if (response.ok) threeSourceCache = await response.text();
  } catch {
    // The dev server is not up; no 3D in this preview.
  }
  if (!threeSourceCache) {
    // The scene will report "THREE is not defined"; this line says why.
    roots.logger?.warn("scene_preview.three_source_missing", { rendererDir: roots.rendererDir, devServer });
  }
  return threeSourceCache ?? "";
}

/** The page that hosts the scene frame and records what it reports. Ours, not the agent's. */
export function hostPage(
  sceneDocument: string,
  width: number,
  background: string,
  nonce: string,
  data: unknown,
): string {
  // The live-data message the chat would post after ready, built here with the
  // protocol's own envelope so the page posts it as-is.
  const dataMessage = escapeForScript(data == null ? null : sceneFrameMessage({ type: "data", payload: data }));
  // The scene's own policy, on the host too: a srcdoc frame inherits its
  // parent's policy, so the host must allow exactly what a scene may do.
  const hostPolicy = SCENE_CONTENT_SECURITY_POLICY.split("; ").filter((rule) => !rule.startsWith("frame-src")).join("; ");
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${hostPolicy}">
<style>html,body{margin:0;padding:0;background:${background};}iframe{display:block;border:0;width:${width}px;height:120px;background:transparent;}</style>
</head><body><script>
(function(){
  var state = { readyMs: null, settledMs: null, height: 120, errors: [] };
  var DATA_MESSAGE = ${dataMessage};
  window.__scenePreview = state;
  var t0 = 0;
  var frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  window.addEventListener("message", function (event) {
    if (event.source !== frame.contentWindow) return;
    var m = event.data;
    if (!m || m.__adeScene !== 1 || m.nonce !== ${JSON.stringify(nonce)}) return;
    var p = m.payload || {};
    if (typeof p.height === "number" && isFinite(p.height)) {
      state.height = Math.max(1, Math.min(${MAX_CAPTURE_HEIGHT}, Math.round(p.height)));
      frame.style.height = state.height + "px";
    }
    if (m.type === "ready" && state.readyMs === null) {
      state.readyMs = Math.round(performance.now() - t0);
      // As the chat does: the live-data snapshot follows ready.
      if (DATA_MESSAGE !== null) frame.contentWindow.postMessage(DATA_MESSAGE, "*");
    }
    if (m.type === "settled" && state.settledMs === null) state.settledMs = Math.round(performance.now() - t0);
    if (m.type === "error" && state.errors.length < ${MAX_PROBLEMS}) state.errors.push(String(p.message || "scene error"));
  });
  t0 = performance.now();
  frame.srcdoc = ${escapeForScript(sceneDocument)};
  document.body.appendChild(frame);
})();
</script></body></html>`;
}

export function dedupeProblems(problems: ScenePreviewProblem[]): ScenePreviewProblem[] {
  const seen = new Set<string>();
  const out: ScenePreviewProblem[] = [];
  for (const problem of problems) {
    const key = `${problem.kind}:${problem.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(problem);
  }
  return out;
}
