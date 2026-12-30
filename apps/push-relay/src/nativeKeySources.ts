import { connectionWhere } from "../../desktop/src/shared/apiConnections";
import {
  nativeKeyRefForVaultItem, sameNativeKey, type NativeKeyRef, type NativeKeySource,
} from "../../desktop/src/shared/nativeKeyLink";
import { providerKeyMetadataKey, readProviderKeySettings } from "../../desktop/src/shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY, DEFAULT_WHERE_SCOPE, intersectWhereScopes, type WhereScope } from "../../account-directory/src/whereScope";

/** Also used on vault sync. Scope-only edits keep this identity; even saving
 * the same plaintext again creates a new encrypted revision. */
export async function encryptedKeyRevision(ciphertext: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ciphertext));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

type SourceRow = {
  item_kind: string;
  item_key: string;
  ciphertext: string;
  updated_at: string;
  where_scope: string | null;
};

/** Management sees only the account-bound reference and scope. Never open
 * provider credentials to list, save or check a link. */
export async function readNativeKeySources(
  db: D1Database,
  userId: string,
  limit: number,
  readWhere: (raw: string | null) => WhereScope | null,
  openMetadata: (name: string, ciphertext: string) => Promise<string | null>,
): Promise<NativeKeySource[]> {
  const rows = await db.prepare(`
    select item_kind, item_key, ciphertext, updated_at, where_scope from account_vault_items
    where user_id = ? and scope_key = 'all' and deleted = 0 and (
      (item_kind = 'provider_api_key' and (item_key in (
        'openai', 'anthropic', 'antigravity-gemini', 'openrouter',
        'openai#ade-cloud', 'anthropic#ade-cloud', 'antigravity-gemini#ade-cloud'
      ) or item_key glob 'openrouter#*'))
      or (item_kind = 'integration' and (item_key in (
        'native-key-summary-openai', 'native-key-summary-anthropic', 'native-key-summary-antigravity-gemini', 'native-key-summary-openrouter'
      ) or item_key glob 'native-key-summary-openrouter#*'))
    ) order by item_key limit ?
  `).bind(userId, limit).all<SourceRow>();
  // Don't infer the absence of a separate Cloud key from a truncated list.
  if (rows.results.length >= limit) return [];
  const byName = new Map(rows.results.map(row => [row.item_key, row]));
  const sources: NativeKeySource[] = [];
  for (const row of rows.results) {
    if (row.item_kind !== "provider_api_key" || !row.ciphertext || row.item_key.endsWith("#ade-cloud")) continue;
    const keyRevision = await encryptedKeyRevision(row.ciphertext);
    const nativeKeyRef = await nativeKeyRefForVaultItem(userId, row.item_key, keyRevision);
    if (!nativeKeyRef) continue;
    const metadata = byName.get(providerKeyMetadataKey(row.item_key));
    if (metadata) {
      const value = await openMetadata(metadata.item_key, metadata.ciphertext);
      if (!value) continue;
      try {
        const settings = readProviderKeySettings(value, { keyRevision, updatedAt: row.updated_at }, { updatedAt: metadata.updated_at });
        if (settings.rejectedAt) continue;
      } catch { continue; }
    }
    let where = readWhere(row.where_scope) ?? DEFAULT_WHERE_SCOPE;
    if (byName.has(row.item_key + "#ade-cloud")) {
      where = intersectWhereScopes(where, { mode: "except", machines: [DAEX_CLOUD_WHERE_KEY] });
    }
    const scope = connectionWhere(where);
    if (scope) sources.push({ nativeKeyRef, where: scope });
  }
  return sources;
}

/** A stale link remains removable, but never offers a model on any target. */
export function linkedKeyScope(ref: NativeKeyRef, where: WhereScope, sources: NativeKeySource[]): WhereScope {
  const source = sources.find(row => sameNativeKey(ref, row.nativeKeyRef));
  return source ? intersectWhereScopes(where, source.where) : { mode: "only", machines: [] };
}

/** A link can narrow access only. An explicit 'only' list can also enable a
 * kept-separate computer, so never convert an implicit grant into that form. */
export function withinKeyScope(requested: WhereScope, grant: WhereScope): boolean {
  if (requested.mode === "only") {
    return requested.machines.length === 0 || (grant.mode === "only" && requested.machines.every(key => grant.machines.includes(key)));
  }
  return grant.mode === "everywhere" || (grant.mode === "except" && requested.mode === "except"
    && grant.machines.every(key => requested.machines.includes(key)));
}
