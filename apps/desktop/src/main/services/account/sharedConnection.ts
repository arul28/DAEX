/**
 * Which connection of a project is newer: the one made on this computer, or
 * what the account says now? Linear and Jira use the same rule.
 *
 * After the account has this computer's connection, the newest change wins,
 * also a disconnect. "The account has it" needs a proof, because the vault
 * answers a write before the upload, and a sign-out deletes what still waits
 * for its upload. An old item of the account would then look like a change.
 * So one record says how far the connection came:
 *
 * - `waiting`: made here for this account, which did not take it yet.
 * - `sent`: the vault on this computer took it for upload.
 * - `saved`: a sync saw it in the account. `at` is then the account's time, so
 *   the rule compares two times of one clock. Before that, `at` is the time
 *   of the sign-in on this computer's clock.
 *
 * The record names the account and the addresses of the repository, because
 * another account and another repository have their own connection. It never
 * holds a part of the connection.
 */
import { isAccountVaultItemUploaded, type AccountVaultItem } from "../../../shared/types/accountVault";
import type { AccountVaultBridge } from "./accountVaultBridge";

export type SharedConnection = {
  userId: string;
  scopes: readonly string[];
  at: number;
  state: "waiting" | "sent" | "saved";
};

/** The parts of a stored record that do not name the account. A record without them is from an older DAEX, which kept only a waiting sign-in. */
export function decodeSharedConnectionState({ scopes, state }: Record<string, unknown>): Pick<SharedConnection, "scopes" | "state"> {
  return {
    scopes: Array.isArray(scopes) ? scopes.filter((scope): scope is string => typeof scope === "string") : [],
    state: state === "sent" || state === "saved" ? state : "waiting",
  };
}

/** The record after a sync saw this computer's connection in the account, or null while its upload still waits. */
export function savedConnection(userId: string, scopes: readonly string[], item: AccountVaultItem | null): SharedConnection | null {
  return item && isAccountVaultItemUploaded(item) ? { userId, scopes, at: Date.parse(item.updatedAt), state: "saved" } : null;
}

/**
 * Asks the account at once, after a connect or a disconnect that a person made
 * here, and then runs the service's own sync (`hydrate`). That one sees the
 * change in the account and notes it: a connection becomes `saved`, and a
 * removal is no longer owed. Before that note, a time of this computer's clock
 * decides which change is newer, and that clock can be hours wrong. Not for a
 * try that a sync itself makes, because that would start the next sync.
 */
export async function syncOwnChange(vault: Pick<AccountVaultBridge, "sync"> | null, hydrate: () => Promise<void>): Promise<void> {
  const synced = await vault?.sync({ maxAgeMs: 0 });
  if (synced?.ok && synced.value === "ready") await hydrate();
}

/**
 * `account`: the newest item is a later change, so it replaces or removes the
 * connection here. `here`: the connection here is newer, and the account must
 * get it. `unknown`: the account never had this connection, or the item is for
 * another account or repository. The connection then stays on this computer.
 */
export function newerConnection(
  shared: SharedConnection | null,
  account: { userId: string; scopes: readonly string[]; changedAt: number },
): "account" | "here" | "unknown" {
  if (!shared || shared.userId !== account.userId || !shared.scopes.some((scope) => account.scopes.includes(scope))) return "unknown";
  if (account.changedAt > shared.at) return shared.state === "waiting" ? "unknown" : "account";
  // An item that is older than the one a sync saw is an incomplete list, not a change.
  return shared.state === "saved" ? "unknown" : "here";
}
