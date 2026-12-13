import type { LayerPublicKeySet } from "./types";

/**
 * Baked-in Ed25519 SPKI public signing keys for fast signed JS layers.
 *
 * Production keys (`active-2026-12` and `next-2026-12`) are baked into the
 * Wave 2 shell with `LAYER_BAKED_FLOOR = 0` so shipped shells are already able
 * to verify Wave 3's signed layers without requiring another full shell
 * release. Fast layers still remain 100% dormant/OFF in production during
 * Wave 2 because no CI job or Traffic Cop ring offers any layer yet.
 *
 * Unpackaged (dev/test) builds support `ADE_LAYER_TEST_PUBLIC_KEY` (and optional
 * `ADE_LAYER_TEST_KEY_ID`, `ADE_LAYER_TEST_NEXT_PUBLIC_KEY`,
 * `ADE_LAYER_TEST_NEXT_KEY_ID`, `ADE_LAYER_TEST_FLOOR`) for local verification.
 * Packaged builds NEVER read test env overrides.
 */
export const LAYER_SIGNING_KEYS: Readonly<LayerPublicKeySet> = Object.freeze({
  active: "MCowBQYDK2VwAyEA/Shugk3CMDxVq32kXCB+uD2qpn9uWnf3DAYTAtSXiP8=",
  activeKeyId: "active-2026-12",
  next: "MCowBQYDK2VwAyEAi0FqFZVwL9U4SbzPasNEyjoHSpp4aIO4wxETuqhh8D0=",
  nextKeyId: "next-2026-12",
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
