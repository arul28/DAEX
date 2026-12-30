import fs from "node:fs";
import path from "node:path";
import { loginContentHash } from "./providerLoginPayload";
import { clearProviderLoginState, readSavedLoginState, type ProviderLoginStateFile } from "./providerLoginState";
import type { SyncShared } from "./providerLoginSyncShared";

/**
 * Older clients recorded extra Codex copies in state.json, outside the
 * applied.json list. Only remove a copy whose bytes still match that mark.
 * Paths come from the local registry. Leave account cards and history alone.
 */
export function retireCodexCopies(s: SyncShared, forgetting = false): ProviderLoginStateFile["codexAccounts"] {
  // On account switch the new user's id no longer names the marks on disk.
  const state = s.stateCache ?? readSavedLoginState(s.deps.adeDir);
  if (!state?.codexAccounts || !s.deps.codexAccounts) return state?.codexAccounts;
  const removed = retireMarkedCodexCopies(state, s.deps.codexAccounts.list(), s.deps.logger);
  if (!forgetting) {
    if (state.accountUserId) s.saveState(state);
    else clearProviderLoginState(s.deps.adeDir, state.codexAccounts);
  }
  if (removed) s.deps.codexAccounts.changed?.();
  return state.codexAccounts;
}

export function retireMarkedCodexCopies(
  state: ProviderLoginStateFile,
  homes: Array<{ id: string; configHome: string }>,
  logger?: { warn?: (event: string, meta: Record<string, unknown>) => void },
): boolean {
  if (!state.codexAccounts) return false;
  let removed = false;
  for (const { id, configHome } of homes) {
    const mark = state.codexAccounts[id];
    if (!mark) continue;
    if (mark.copy && mark.localContent && id !== "codex") {
      const file = path.join(configHome, "auth.json");
      try {
        const data = fs.readFileSync(file, "utf8");
        const hash = loginContentHash({ files: [{ root: "codexHome", rel: "auth.json", enc: "utf8", data }] });
        if (hash === mark.localContent) {
          fs.unlinkSync(file);
          removed = true;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          logger?.warn?.("provider_login.remove_failed", { provider: "codex", code });
          continue;
        }
      }
    }
    delete state.codexAccounts[id];
  }
  if (!Object.keys(state.codexAccounts).length) delete state.codexAccounts;
  return removed;
}
