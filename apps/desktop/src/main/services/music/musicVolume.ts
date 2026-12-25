/**
 * Where the Apple Music player's volume slider was left.
 *
 * The value is a 0–1 fraction on the slider's own percent steps. It lives in
 * the settings file (`musicProviderRouter` owns that write) and in memory, so
 * the position can be applied the moment the player starts.
 */

export type MusicVolumeMemory = {
  /** The stored volume, or null when the slider was never set on this computer. */
  get: () => number | null;
  /** Keeps a slider position; the one it has already costs nothing. A write that fails is the store's business. */
  set: (value: number) => void;
};

/** 0–1, on the slider's percent steps, or null when it is not a number. */
export function clampVolume(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(Math.max(0, Math.min(1, value)) * 100) / 100
    : null;
}
