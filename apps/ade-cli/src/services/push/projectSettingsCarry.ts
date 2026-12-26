import type { RepositoryKeys } from "../../../../desktop/src/shared/repositoryAliases";
import type { AttentionPreferenceScope, AttentionPreferences, AttentionScopePatch } from "../../../../desktop/src/shared/types/attention";
import { repositorySettingsKey } from "./projectSettingsKey";
import { PushRelayRequestError } from "./pushRelayClient";

/** A project's saved choice; `carried` once it was copied to the repository's current address. */
type ProjectScope = Partial<AttentionPreferenceScope> & { carried?: boolean };

type Logger = {
  info?: (event: string, data?: Record<string, unknown>) => void;
  warn?: (event: string, data?: Record<string, unknown>) => void;
};

/** How long a failed copy waits before it is tried again. */
const RETRY_MS = 10 * 60_000;

/**
 * Keeps a person's notification choice for a project (muted, its own events)
 * when the repository's address changes.
 *
 * The choice is saved on the account under a hash of the repository's address
 * (`repositorySettingsKey`). A Publish to GitHub or a rename changes that
 * address, so the relay looked under a key that holds nothing and a muted
 * project notified again. A computer on the current address copies the choice
 * there, once, from the repository's other addresses.
 *
 * - Only addresses this computer proved count (`repositoryKeys`), so a new
 *   repository that took an old name gives and gets nothing.
 * - A choice already saved at the current address is never replaced.
 * - The old one stays, for a computer or an older app still on that address,
 *   and is marked `carried`: a choice the person clears later does not come
 *   back from it. The relay and older apps ignore the mark.
 */
export function createProjectSettingsCarry(deps: {
  relayClient: {
    getAttentionPreferences?: (accountUserId: string) => Promise<AttentionPreferences | null>;
    putAttentionProjectPreferences?: (accountUserId: string, projectId: string, patch: AttentionScopePatch) => Promise<unknown>;
  };
  repositoryKeys: (own: string, accountUserId: string) => RepositoryKeys;
  now: () => number;
  logger: Logger;
}) {
  const done = new Set<string>();
  let running = false;
  let retryAt = 0;

  return async (accountUserId: string, identities: Iterable<string | null>): Promise<void> => {
    const { getAttentionPreferences: read, putAttentionProjectPreferences: patch } = deps.relayClient;
    if (!read || !patch || running || deps.now() < retryAt) return;
    const waiting = new Map<string, { to: string; from: string[] }>();
    for (const identity of new Set(identities)) {
      const to = repositorySettingsKey(identity);
      if (!to) continue;
      const own = `repo:${identity}`;
      const keys = deps.repositoryKeys(own, accountUserId);
      if (keys.write !== own) continue;
      const from = keys.read.filter((key) => key !== own).map((key) => repositorySettingsKey(key.slice("repo:".length))!);
      const id = JSON.stringify([accountUserId, to, from]);
      if (from.length > 0 && !done.has(id)) waiting.set(id, { to, from });
    }
    if (waiting.size === 0) return;
    running = true;
    try {
      const preferences = await read(accountUserId);
      if (!preferences) return;
      const projects: Record<string, ProjectScope> = preferences.projects ?? {};
      for (const [id, { to, from }] of waiting) {
        const saved = from.filter((key) => projects[key] && !projects[key].carried);
        try {
          if (saved.length > 0 && !projects[to]) {
            await patch(accountUserId, to, projects[saved[0]!] as AttentionScopePatch);
            deps.logger.info?.("attention.project_settings_carried", { addresses: from.length });
          }
          for (const key of saved) await patch(accountUserId, key, { carried: true } as AttentionScopePatch);
        } catch (error) {
          // A copy refused for what it says would be refused again: leave it.
          if (!(error instanceof PushRelayRequestError) || ![400, 404, 413].includes(error.status)) throw error;
          deps.logger.warn?.("attention.project_settings_carry_refused", { status: error.status });
        }
        done.add(id);
      }
    } catch (error) {
      retryAt = deps.now() + RETRY_MS;
      deps.logger.warn?.("attention.project_settings_carry_failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
    }
  };
}
