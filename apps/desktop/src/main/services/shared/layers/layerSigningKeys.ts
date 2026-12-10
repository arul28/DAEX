import type { LayerPublicKeySet } from "./types";

/**
 * Baked-in Ed25519 signing key slots for fast signed JS layers.
 *
 * Wave 2 ships with empty slots (`active: null`, `next: null`) and `bakedFloor = 0`
 * so production packaged builds fail closed (100% dormant/OFF) until Wave 3
 * configures real release keys.
 *
 * Unpackaged (dev/test) builds support `ADE_LAYER_TEST_PUBLIC_KEY` (and optional
 * `ADE_LAYER_TEST_KEY_ID`, `ADE_LAYER_TEST_NEXT_PUBLIC_KEY`,
 * `ADE_LAYER_TEST_NEXT_KEY_ID`, `ADE_LAYER_TEST_FLOOR`) for local verification.
 * Packaged builds NEVER read test env overrides.
 */
export const LAYER_SIGNING_KEYS: Readonly<LayerPublicKeySet> = Object.freeze({
  active: null,
  activeKeyId: "active",
  next: null,
  nextKeyId: "next",
});

export const LAYER_BAKED_FLOOR = 0;

export type ResolvedLayerSigningConfig = {
  keySet: LayerPublicKeySet;
  bakedFloor: number;
};

export function resolveLayerSigningConfig(options: {
  isPackaged: boolean;
  env?: NodeJS.ProcessEnv;
  override?: Partial<ResolvedLayerSigningConfig> | null;
}): ResolvedLayerSigningConfig {
  if (options.override) {
    return {
      keySet: options.override.keySet ?? LAYER_SIGNING_KEYS,
      bakedFloor: options.override.bakedFloor ?? LAYER_BAKED_FLOOR,
    };
  }
  if (options.isPackaged) {
    return {
      keySet: LAYER_SIGNING_KEYS,
      bakedFloor: LAYER_BAKED_FLOOR,
    };
  }
  const env = options.env ?? process.env;
  const testActive = env.ADE_LAYER_TEST_PUBLIC_KEY?.trim() || null;
  const testNext = env.ADE_LAYER_TEST_NEXT_PUBLIC_KEY?.trim() || null;
  const parsedFloor = env.ADE_LAYER_TEST_FLOOR ? Number.parseInt(env.ADE_LAYER_TEST_FLOOR, 10) : Number.NaN;
  const bakedFloor = Number.isSafeInteger(parsedFloor) && parsedFloor >= 0
    ? Math.max(LAYER_BAKED_FLOOR, parsedFloor)
    : LAYER_BAKED_FLOOR;

  if (!testActive && !testNext) {
    return { keySet: LAYER_SIGNING_KEYS, bakedFloor };
  }
  return {
    keySet: {
      active: testActive,
      activeKeyId: env.ADE_LAYER_TEST_KEY_ID?.trim() || "active",
      next: testNext,
      nextKeyId: env.ADE_LAYER_TEST_NEXT_KEY_ID?.trim() || "next",
    },
    bakedFloor,
  };
}
