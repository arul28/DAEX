import type { OpenProjectBinding } from "../../../../shared/types";
import { browserIsOnline } from "../../../lib/browserOnline";
import { prefetchLinearDisplayPreferences } from "./linearDisplayPreferences";
import {
  activeLinearScope,
  browserCacheKey,
  buildIssueSearchArgs,
  cacheIsFresh,
  getBrowserCacheEntry,
  readSearchPage,
  safeLoadFilters,
  searchCacheKey,
} from "./linearIssueBrowserData";
import { linearScopeViewType } from "./linearScope";

/**
 * Reads what the Linear window shows first (its display settings and the first
 * page of its list) into the caches the window opens from. A click while the
 * read is in flight joins it. Nothing when a fresh page is already held.
 */
export async function prefetchLinearPane(projectRoot: string | null | undefined, pin: OpenProjectBinding): Promise<void> {
  if (!browserIsOnline() || !window.ade?.cto?.searchLinearIssues) return;
  const filters = safeLoadFilters(projectRoot);
  const scope = activeLinearScope(filters);
  const prefs = await prefetchLinearDisplayPreferences(
    pin,
    linearScopeViewType(scope, filters.statePreset),
    scope.kind === "view" ? scope.id : null,
  );
  const args = buildIssueSearchArgs(filters, null, {
    order: { ordering: prefs.ordering, direction: prefs.orderingDirection },
    showCompletedIssues: prefs.showCompletedIssues,
  });
  const entry = getBrowserCacheEntry(browserCacheKey(projectRoot, pin.key));
  if (cacheIsFresh(entry.searches.get(searchCacheKey(args))?.fetchedAt ?? 0)) return;
  readSearchPage(entry, args, pin).catch((error: unknown) => {
    // The window reads again when it opens, and shows the error then.
    console.debug("[linear] list prefetch failed", error);
  });
}
