import { ASC_TOOL } from "../../../../desktop/src/main/services/appStoreConnect/ascProcess";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { ensureTools, type EnsureToolsOptions } from "../tools/install";
import { trackPinnedToolFetch } from "../tools/onDemand";
import { resolveCurrentPinnedTool, resolvePinnedTool } from "../tools/pinnedTool";

/**
 * DAEX's `asc` for `daex asc`, in a CLI process (where background tool
 * fetches are off). Try the current pin first. A previous install is an
 * offline fallback, so it must not prevent the upgrade.
 */
export async function ensureManagedAsc(
  options: { onProgress?: EnsureToolsOptions["onProgress"] } = {},
): Promise<string> {
  const have = resolveCurrentPinnedTool(ASC_TOOL);
  if (have) return have.entryPath;
  // Joins a download already running in this process, so two checks fetch once.
  const failure = await trackPinnedToolFetch(
    ASC_TOOL,
    () => ensureTools([ASC_TOOL], options.onProgress ? { onProgress: options.onProgress } : {}),
  );
  const after = resolvePinnedTool(ASC_TOOL);
  if (after) return after.entryPath;
  if (failure) {
    throw new Error(`${BRAND.NAME} could not download its App Store Connect tool (asc): ${failure.message}`);
  }
  throw new Error(`${BRAND.NAME} downloaded asc, but cannot find it. Run \`daex tools ensure asc\` and try again.`);
}

