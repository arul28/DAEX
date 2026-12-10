import type { DaexBootHandle } from "../shared/layers/bootShim";

function readBootHandle(): DaexBootHandle | null {
  return globalThis.__daexBoot ?? null;
}

/**
 * Returns the effective running app version: the active verified JS layer's
 * version when running on a layer, otherwise the immutable built-in shell
 * version (`shellVersion`).
 */
export function effectiveAppVersion(shellVersion: string): string {
  const effective = readBootHandle()?.effectiveVersion?.trim();
  return effective || shellVersion;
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
