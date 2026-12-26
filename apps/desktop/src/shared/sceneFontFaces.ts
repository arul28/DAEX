/**
 * ADE's own fonts inside scene frames, as one definition for all loaders:
 * Electron's static `ade-scene://font/<slug>` handler (`main/.../sceneDocumentStore.ts`),
 * the web/blob fallback (`renderer/.../sceneFonts.ts`, from the renderer bundle),
 * and `ade scene preview`'s (`main/.../scenePreviewDocument.ts`). A preview or
 * fallback that loaded different faces would not look like the chat it checks.
 */

export type SceneFontFace = {
  family: string;
  /** Stable allowlisted URL slug served under `ade-scene://font/<slug>`. */
  slug: string;
  /** Path under `node_modules` (dev runs and the renderer's `?url` import). */
  packageFile: string;
  /** The hashed copy's name in the packaged renderer's `assets/`. */
  assetPattern: RegExp;
};

export const SCENE_FONT_FACES: readonly SceneFontFace[] = [
  {
    family: "Geist",
    slug: "geist.woff2",
    packageFile: "geist/dist/fonts/geist-sans/Geist-Variable.woff2",
    assetPattern: /^Geist-Variable.*\.woff2$/,
  },
  {
    family: "JetBrains Mono",
    slug: "jetbrains-mono.woff2",
    packageFile: "@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2",
    assetPattern: /^jetbrains-mono-latin-wght-normal.*\.woff2$/,
  },
];

export const SCENE_FONT_PROTOCOL_PREFIX = "ade-scene://font/";

/** The woff2 magic (`wOF2`). Anything else is not a font ADE bundled. */
export function isWoff2(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32;
}

/** One `@font-face` rule for a bundled variable woff2 face at `url`. */
export function sceneFontFaceUrlRule(family: string, url: string): string {
  return `@font-face { font-family: "${family}"; src: url(${url}) format("woff2"); font-weight: 100 900; font-style: normal; font-display: block; }`;
}

/** One `@font-face` rule with the face inlined as a data URL. Variable fonts: the full weight axis. */
export function sceneFontFaceRule(family: string, base64: string): string {
  return sceneFontFaceUrlRule(family, `data:font/woff2;base64,${base64}`);
}

const PROTOCOL_FONT_FACE_CSS = SCENE_FONT_FACES
  .map((face) => sceneFontFaceUrlRule(face.family, `${SCENE_FONT_PROTOCOL_PREFIX}${face.slug}`))
  .join("\n");

/**
 * Synchronous `@font-face` CSS backed by Electron's static `ade-scene://font/*`
 * handler: ~360 bytes instead of ~150-210 KB of inlined base64 per scene, with
 * zero first-render fetch wait and immutable HTTP caching in Chromium.
 */
export function sceneProtocolFontFaceCss(): string {
  return PROTOCOL_FONT_FACE_CSS;
}
