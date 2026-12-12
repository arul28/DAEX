import { ASC_TOOL } from "../../../../desktop/src/main/services/appStoreConnect/ascProcess";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { ensureTools, type EnsureToolsOptions } from "../tools/install";
import { trackPinnedToolFetch } from "../tools/onDemand";
import { resolvePinnedTool } from "../tools/pinnedTool";

/**
 * DAEX's `asc` for `daex asc`, in a CLI process (where background tool
 * fetches are off): the copy on disk, else an explicit download, as
 * `daex tools ensure asc` does. Never fetched at launch.
 */
export async function ensureManagedAsc(
  options: { onProgress?: EnsureToolsOptions["onProgress"] } = {},
): Promise<string> {
  const have = resolvePinnedTool(ASC_TOOL);
  if (have) return have.entryPath;
  // Joins a download already running in this process, so two checks fetch once.
  const failure = await trackPinnedToolFetch(
    ASC_TOOL,
    () => ensureTools([ASC_TOOL], options.onProgress ? { onProgress: options.onProgress } : {}),
  );
  if (failure) {
    throw new Error(`${BRAND.NAME} could not download its App Store Connect tool (asc): ${failure.message}`);
  }
  const after = resolvePinnedTool(ASC_TOOL);
  if (!after) throw new Error(`${BRAND.NAME} downloaded asc, but cannot find it. Run \`daex tools ensure asc\` and try again.`);
  return after.entryPath;
}

