import { isWebClientMode } from "../lib/webClientMode";
import { findBundledScene } from "./sceneLibrary";

/**
 * What fills the window behind the top bar, the welcome screen and the new
 * chat page.
 *  - `gradient`: the theme's animated mesh.
 *  - `plain`: the theme's flat background, no picture and no motion.
 *  - `image`: one picture, bundled (`ade:<id>`) or the user's own (`user:<id>`).
 *  - `shuffle`: a picture from the library, changed on `shuffleEvery`
 *    (by default a new one each time the computer wakes). Shuffle is opt-in.
 * Desktop and the web client both start with `ade:twilight-sky`.
 * With `showImage` off a picture only lends its colours to the mesh.
 */
export type SceneMode = "gradient" | "plain" | "image" | "shuffle";
export type SceneTexture = "none" | "dots" | "grain";
/** When shuffle picks a new picture. `wake` also covers launch. */
export type SceneShuffleEvery = "launch" | "wake" | "hour" | "day";
export type ScenePreferences = {
  mode: SceneMode;
  imageId: string | null;
  showImage: boolean;
  texture: SceneTexture;
  /** 0 to `maxSceneDim()`: how much the theme background veils the picture. */
  dim: number;
  /** The picture also sets the app's accent colours (and a hint of its hue in the surfaces). */
  matchTheme: boolean;
  shuffleEvery: SceneShuffleEvery;
  /**
   * Pictures left out of the shuffle. By default the shuffle holds every
   * picture that fits the screen (`sceneFitsScreen`) and the user's own;
   * this takes some out.
   */
  shuffleExclude: string[];
  /** Pictures the user put in the shuffle although they are not sized for this screen. */
  shuffleInclude: string[];
  /** The user picked a scene (`useSetScene`), so these are not the untouched shipped default. */
  choiceMade: boolean;
  /** Which shipped default these preferences descend from; see `SCENE_DEFAULTS_REVISION`. */
  defaultsRevision: number;
};

/**
 * Bump to put every user back on the shipped default once, whatever they had
 * chosen. Preferences carrying an older revision (or none) are replaced by
 * this client's default on the next read; after that the user's choices
 * stand until the next bump.
 *
 * 1 — pictures ship: shuffle, a new picture on each wake, every picture in.
 * 2 — sharp pictures sized per screen: everyone starts again on the shuffle
 *     of the pictures that fit their screen (plain on the web client, which
 *     `isUntouchedWebDefault` later moved to the twilight sky without a bump).
 */
export const SCENE_DEFAULTS_REVISION = 2;

/**
 * Bundled pictures the shipped default leaves out of the shuffle. A first
 * launch should open on a calm landscape, not a film-styled starship; the
 * picture stays in the library and Settings puts it back in.
 */
export const DEFAULT_SHUFFLE_EXCLUDE: readonly string[] = ["ade:star-destroyer"];

/**
 * The default bundled wallpaper for a brand-new desktop install: DAEX's
 * twilight sky (clouds and stars), sized per screen through `sceneLibrary`.
 */
export const DEFAULT_SCENE_IMAGE_ID = "ade:twilight-sky" as const;

/**
 * The desktop default: DAEX's twilight sky on first launch, crisp at every
 * display size through `sceneSrcForScreen`. Users can switch to any bundled
 * scene or turn on shuffle in Settings.
 */
export const DEFAULT_SCENE_PREFERENCES: ScenePreferences = {
  mode: "image",
  imageId: DEFAULT_SCENE_IMAGE_ID,
  showImage: true,
  texture: "none",
  dim: 24,
  matchTheme: true,
  shuffleEvery: "wake",
  shuffleExclude: [...DEFAULT_SHUFFLE_EXCLUDE],
  shuffleInclude: [],
  choiceMade: false,
  defaultsRevision: SCENE_DEFAULTS_REVISION,
};

/**
 * The hosted web client's default: the same picture, loaded after the page is
 * up (`webDefaultScene.ts`). It keeps the theme's own colours, so the picture
 * costs no palette sample and the accent does not change when it fades in.
 * Chosen at read time and never written under its own revision, so the stored
 * revision stays `SCENE_DEFAULTS_REVISION` on both clients.
 */
export const WEB_DEFAULT_SCENE_PREFERENCES: ScenePreferences = {
  ...DEFAULT_SCENE_PREFERENCES,
  matchTheme: false,
};

/** The strongest veil the slider gives. The web client's reaches its default's veil in a light theme. */
export function maxSceneDim(): number {
  return isWebClientMode() ? 80 : 60;
}

/** Whether the web client shows its own default, not a scene the person picked. */
export function isWebDefaultScene(prefs: Pick<ScenePreferences, "choiceMade" | "mode" | "imageId">): boolean {
  return isWebClientMode() && !prefs.choiceMade && prefs.mode === "image" && prefs.imageId === DEFAULT_SCENE_IMAGE_ID;
}

/**
 * A stored web record that is only the shipped default. The web default was
 * `plain` before the twilight sky, so a `plain` nobody picked moves to it. Any
 * other mode was a pick, also in a record older than `choiceMade`.
 */
function isUntouchedWebDefault(raw: Record<string, unknown>): boolean {
  if (!isWebClientMode() || raw.choiceMade === true) return false;
  return raw.mode === "plain" || (raw.mode === "image" && raw.imageId === DEFAULT_SCENE_IMAGE_ID);
}

/** This client's default. */
export function defaultScenePreferences(): ScenePreferences {
  const defaults = isWebClientMode() ? WEB_DEFAULT_SCENE_PREFERENCES : DEFAULT_SCENE_PREFERENCES;
  return { ...defaults, shuffleExclude: [...DEFAULT_SHUFFLE_EXCLUDE], shuffleInclude: [] };
}

const MAX_LISTED = 200;

function idList(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 120))].slice(0, MAX_LISTED)
    : [];
}

export function normalizeScenePreferences(value: unknown): ScenePreferences {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const stale = raw.defaultsRevision !== SCENE_DEFAULTS_REVISION;
  if (stale || isUntouchedWebDefault(raw)) return defaultScenePreferences();
  const mode: SceneMode = raw.mode === "image" || raw.mode === "shuffle" || raw.mode === "gradient" || raw.mode === "plain"
    ? raw.mode
    : DEFAULT_SCENE_PREFERENCES.mode;
  const storedId = typeof raw.imageId === "string" && raw.imageId.trim() ? raw.imageId.trim().slice(0, 120) : null;
  // A bundled picture ADE no longer ships reads as no pick, so its user
  // shuffles instead of landing on the gradient.
  const imageId = storedId && storedId.startsWith("ade:") && !findBundledScene(storedId) ? null : storedId;
  const texture: SceneTexture = raw.texture === "none" || raw.texture === "grain" || raw.texture === "dots"
    ? raw.texture
    : DEFAULT_SCENE_PREFERENCES.texture;
  const dimRaw = typeof raw.dim === "number" && Number.isFinite(raw.dim) ? raw.dim : DEFAULT_SCENE_PREFERENCES.dim;
  const shuffleEvery: SceneShuffleEvery =
    raw.shuffleEvery === "launch" || raw.shuffleEvery === "hour" || raw.shuffleEvery === "day" ? raw.shuffleEvery : "wake";
  const shuffleInclude = idList(raw.shuffleInclude);
  const choiceMade = raw.choiceMade === true;
  // Someone still on the untouched default (stored before the default left
  // pictures out) gets the same leave-outs; a picked pool stands as picked.
  const storedExclude = idList(raw.shuffleExclude);
  const shuffleExclude = choiceMade
    ? storedExclude
    : [...new Set([...storedExclude, ...DEFAULT_SHUFFLE_EXCLUDE.filter((id) => !shuffleInclude.includes(id))])];
  return {
    mode: mode === "image" && !imageId ? "shuffle" : mode,
    imageId,
    showImage: raw.showImage !== false,
    texture,
    dim: Math.round(Math.min(maxSceneDim(), Math.max(0, dimRaw))),
    matchTheme: raw.matchTheme !== false,
    shuffleEvery,
    shuffleExclude,
    shuffleInclude,
    choiceMade,
    defaultsRevision: SCENE_DEFAULTS_REVISION,
  };
}
