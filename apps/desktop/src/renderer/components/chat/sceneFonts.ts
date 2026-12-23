import geistVariableUrl from "../../../../node_modules/geist/dist/fonts/geist-sans/Geist-Variable.woff2?url";
import jetbrainsMonoUrl from "../../../../node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2?url";

import {
  isWoff2,
  SCENE_FONT_FACES,
  sceneFontFaceRule,
  sceneProtocolFontFaceCss,
} from "../../../shared/sceneFontFaces";

/**
 * ADE's own fonts, for scene frames.
 *
 * On desktop Electron, frames load the two bundled variable faces (Geist for
 * text, JetBrains Mono for code) directly from the static `ade-scene://font/*`
 * protocol (`sceneProtocolFontFaceCss()`): synchronous on render #1, ~360 B
 * instead of ~150-210 KB of base64 in every scene HTML payload, and cached
 * immutably by Chromium across every scene frame.
 *
 * On the hosted web client and standalone browser previews (where no
 * `ade-scene:` protocol exists), `loadSceneFontFaceCss()` fetches the faces
 * once from the renderer bundle and inlines them as `data:` URLs. A host where
 * the fetch fails gets the empty string and falls back to system fonts.
 */

export { sceneProtocolFontFaceCss };

const FONT_LOAD_TIMEOUT_MS = 1_500;

// The `?url` import of each face in SCENE_FONT_FACES; Vite needs the literal
// specifiers above to bundle them.
const URL_BY_FAMILY: Record<string, string> = {
  Geist: geistVariableUrl,
  "JetBrains Mono": jetbrainsMonoUrl,
};
const FACES = SCENE_FONT_FACES.flatMap((face) => (URL_BY_FAMILY[face.family] ? [{ family: face.family, url: URL_BY_FAMILY[face.family]! }] : []));

let loaded: string | null = null;
let pending: Promise<string> | null = null;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

async function faceCss(face: { family: string; url: string }): Promise<string> {
  const response = await fetch(face.url);
  if (!response.ok) return "";
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!isWoff2(bytes)) return "";
  return sceneFontFaceRule(face.family, toBase64(bytes));
}

/** The `@font-face` CSS, once it is known. Null until the first load finishes. */
export function sceneFontFaceCssNow(): string | null {
  return loaded;
}

/** Load the faces once; resolves "" when they cannot be had. Never rejects. */
export function loadSceneFontFaceCss(): Promise<string> {
  if (loaded !== null) return Promise.resolve(loaded);
  if (pending) return pending;
  const work = Promise.all(FACES.map((face) => faceCss(face).catch(() => "")))
    .then((rules) => rules.filter(Boolean).join("\n"));
  // A slow load that loses the race still lands for every scene after it.
  void work.then((css) => { if (css) loaded = css; });
  const timeout = new Promise<string>((resolve) => setTimeout(() => resolve(""), FONT_LOAD_TIMEOUT_MS));
  pending = Promise.race([work, timeout]).then((css) => {
    loaded = css;
    return css;
  });
  return pending;
}
