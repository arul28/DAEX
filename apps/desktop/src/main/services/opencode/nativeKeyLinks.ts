import { apiConnectionPrefix, connectionWhere, type StoredApiConnection } from "../../../shared/apiConnections";
import { nativeKeyRefForVaultItem, nativeKeyStorageKey, sameNativeKey, type NativeKeyRef } from "../../../shared/nativeKeyLink";
import { isAccountVaultItemUploaded, type AccountVaultItem } from "../../../shared/types/accountVault";
import { providerKeyMetadataKey, readProviderKeySettings } from "../../../shared/types/apiCredentials";
import { DEFAULT_WHERE_SCOPE, whereAllowsMachine, type WhereScope } from "../../../shared/whereScope";
import type { AccountVaultBridge } from "../account/accountVaultBridge";

export type NativeKeyTarget = { machineKey: string | null; isCloud: boolean; keptSeparate: boolean };
type Candidate = { parsed: StoredApiConnection; revision: string | null; itemWhere?: WhereScope };
type Slot = { key: AccountVaultItem; metadata?: AccountVaultItem; where: WhereScope };

function readable(item: AccountVaultItem | undefined): item is AccountVaultItem {
  return !!item && !item.deleted && !item.withheld && item.readable === true
    && !!item.revision && isAccountVaultItemUploaded(item);
}

function allowed(where: WhereScope, target: NativeKeyTarget): boolean {
  return whereAllowsMachine(where, target.machineKey, target.isCloud, target.keptSeparate);
}

function liveRows(rows: AccountVaultItem[]) {
  const index = new Map(rows.filter(row => row.scope === "all" && !row.deleted).map(row => [row.kind + "/" + row.key, row]));
  return {
    connection: (id: string) => index.get("integration/" + apiConnectionPrefix + id),
    slot(ref: NativeKeyRef, target: NativeKeyTarget): Slot | null {
      const name = nativeKeyStorageKey(ref);
      const key = index.get("provider_api_key/" + name);
      if (!readable(key) || !key.keyRevision) return null;
      // A separate Cloud default shadows the personal slot. Neither key can
      // stand in for the other, even if the two happen to have the same tail.
      if (target.isCloud && ref.credentialId === "default" && index.has("provider_api_key/" + name + "#ade-cloud")) return null;
      const where = key.where == null ? DEFAULT_WHERE_SCOPE : connectionWhere(key.where, true);
      if (!where || !allowed(where, target)) return null;
      const metadata = index.get("integration/" + providerKeyMetadataKey(name));
      if (metadata && !readable(metadata)) return null;
      return { key, metadata, where };
    },
  };
}

/** No local default, environment variable, or dedicated Cloud key can satisfy a
 * link. Only open the approved slot after checking the account and scope. */
async function readSlot(vault: AccountVaultBridge, owner: string, ref: NativeKeyRef, slot: Slot, shouldStop: () => boolean) {
  const { key, metadata } = slot;
  const expected = await nativeKeyRefForVaultItem(owner, key.key, key.keyRevision);
  if (!expected || !sameNativeKey(ref, expected) || shouldStop()) return null;
  if (metadata) {
    const result = await vault.get("all", "integration", metadata.key);
    if (!result.ok || !result.value || shouldStop() || readProviderKeySettings(result.value, key, metadata).rejectedAt) return null;
  }
  const result = await vault.get("all", "provider_api_key", key.key);
  if (!result.ok || !result.value || !/^[\x21-\x7e]{1,8192}$/.test(result.value)) return null;
  return result.value;
}

/** Only kept in memory alongside a parsed connection, never part of its
 * serialized value. Both scopes still apply on a warm launch. */
export type ResolvedNativeKey = { key: string; where: WhereScope; target: NativeKeyTarget };

/** Re-resolve even when the connection revision hasn't changed. A scope edit,
 * rejection or key rotation can arrive independently of the link itself. */
export async function resolveNativeKeyLinks(
  vault: AccountVaultBridge,
  owner: string,
  rows: AccountVaultItem[],
  candidates: ReadonlyMap<string, Candidate>,
  target: NativeKeyTarget,
  shouldStop: () => boolean,
): Promise<Map<string, ResolvedNativeKey>> {
  const resolved = new Map<string, ResolvedNativeKey>();
  const before = liveRows(rows);
  const reads = new Map<string, { slot: Slot; value: string | null }>();
  for (const { parsed, revision, itemWhere } of candidates.values()) {
    const ref = parsed.nativeKeyRef;
    if (!ref || !revision || !isAccountVaultItemUploaded({ revision }) || !parsed.harnesses?.length
      || !allowed(parsed.where, target) || !itemWhere || !allowed(itemWhere, target) || reads.has(ref.revision)) continue;
    const slot = before.slot(ref, target);
    if (!slot) continue;
    // Failure to verify one key must not publish a previous key or disable
    // unrelated connections. Raw vault errors can contain credentials.
    const value = await readSlot(vault, owner, ref, slot, shouldStop).catch(() => null);
    if (shouldStop()) return resolved;
    reads.set(ref.revision, { slot, value });
  }
  if (!reads.size) return resolved;
  const confirmed = await vault.list("all").catch(() => null);
  if (!confirmed?.ok) return resolved;
  const after = liveRows(confirmed.value);
  for (const [id, { parsed, revision }] of candidates) {
    const ref = parsed.nativeKeyRef;
    if (!ref || !parsed.harnesses?.length || !allowed(parsed.where, target)) continue;
    const link = after.connection(id);
    const current = after.slot(ref, target);
    const read = reads.get(ref.revision);
    if (!read?.value || !current || current.key.key !== read.slot.key.key
      || !readable(link) || link.revision !== revision || !link.where || !allowed(link.where, target)
      || current.key.revision !== read.slot.key.revision || current.key.keyRevision !== read.slot.key.keyRevision
      || current.metadata?.revision !== read.slot.metadata?.revision) continue;
    resolved.set(id, { key: read.value, where: current.where, target });
  }
  return resolved;
}
