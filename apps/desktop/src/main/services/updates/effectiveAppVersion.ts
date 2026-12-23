import type { DaexBootHandle } from "../shared/layers/bootShim";

function readBootHandle(): DaexBootHandle | null {
  return globalThis.__daexBoot ?? null;
}

/** The renderer-only layer swapped in since boot; the boot handle keeps the version it booted. */
let inPlaceLayerVersion: string | null = null;

/** Records a renderer-only layer that now runs without a relaunch. */
export function noteInPlaceLayerVersion(version: string): void {
  inPlaceLayerVersion = version.trim() || null;
}

/**
 * Returns the effective running app version: the active verified JS layer's
 * version when running on a layer, otherwise the immutable built-in shell
 * version (`shellVersion`).
 */
export function effectiveAppVersion(shellVersion: string): string {
  return inPlaceLayerVersion || readBootHandle()?.effectiveVersion?.trim() || shellVersion;
}

/**
 * Returns the immutable built-in shell version (always `app.getVersion()`).
 */
export function shellAppVersion(fallbackShellVersion: string): string {
  const shell = readBootHandle()?.shellVersion?.trim();
  return shell || fallbackShellVersion;
}

/** True when Desktop main is executing a signed JS layer instead of the built-in bundle. */
export function isLayerApplied(): boolean {
  const handle = readBootHandle();
  return Boolean(handle && !handle.isBuiltin);
}

/** Active verified JS layer identifier, or null when running the built-in bundle. */
export function activeDesktopLayerId(): string | null {
  return readBootHandle()?.layerId ?? null;
}
