import fs from "node:fs";
import path from "node:path";
import { loginContentHash } from "./providerLoginPayload";
import type { SyncShared } from "./providerLoginSyncShared";

/**
 * Older clients recorded extra Codex copies in state.json, outside the
 * applied.json list. Only remove a copy whose bytes still match that mark.
 * Paths come from the local registry. Leave account cards and history alone.
 */
export function retireCodexCopies(s: SyncShared, accountUserId: string): void {
  const state = s.loadState(accountUserId);
  if (!state.codexAccounts || !s.deps.codexAccounts) return;
  let changed = false;
  for (const { id, configHome } of s.deps.codexAccounts.list()) {
    const mark = state.codexAccounts[id];
    if (!mark) continue;
    if (mark.copy && mark.localContent && id !== "codex") {
      const file = path.join(configHome, "auth.json");
      try {
        const data = fs.readFileSync(file, "utf8");
        const hash = loginContentHash({ files: [{ root: "codexHome", rel: "auth.json", enc: "utf8", data }] });
        if (hash === mark.localContent) {
          fs.unlinkSync(file);
          changed = true;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          s.deps.logger.warn("provider_login.remove_failed", { provider: "codex", code });
          continue;
        }
      }
    }
    delete state.codexAccounts[id];
  }
  if (!Object.keys(state.codexAccounts).length) delete state.codexAccounts;
  s.saveState(state);
  if (changed) s.deps.codexAccounts.changed?.();
}
