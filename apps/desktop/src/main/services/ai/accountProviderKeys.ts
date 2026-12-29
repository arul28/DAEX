import { randomUUID } from "node:crypto";
import { whereAllowsLocalMachine } from "../account/localMachineIdentity";
import { cloudSignInVaultKey } from "../../../shared/cloudSignIns";
import { isRecord } from "../../../shared/guards";
import { codedError } from "../../../shared/codedError";
import { DEFAULT_WHERE_SCOPE, MAX_MACHINES_IN_LIST, whereAllowsMachine, type WhereScope } from "../../../shared/whereScope";
import { ACCOUNT_VAULT_NO_REVISION, isAccountVaultItemUploaded } from "../../../shared/types/accountVault";
import {
  providerKeyMetadataKey as metadataKey, readProviderKeySettings, type AccountProviderKeySummary,
  type ApiCredentialRemoveResult, type NativeKeyProvider, type ProviderKeySettings, type ProviderKeyTestArgs,
} from "../../../shared/types/apiCredentials";
import {
  currentProviderKeyAccount, getApiCredentialKey, getApiCredentialSummary, getApiKeyProvenance,
  hydrateApiKeysFromVault, providerKeyAccount, removeApiCredential, updateLocalKeySettings, recordApiCredentialRemoved, warnProviderKeyFailure,
} from "./apiKeyStore";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";

const labels = {
  anthropic: "Claude Code",
  openai: "Codex",
  "antigravity-gemini": "Antigravity",
  copilot: "GitHub Copilot",
};

function isNative(provider: unknown): provider is NativeKeyProvider {
  return typeof provider === "string" && Object.hasOwn(labels, provider);
}

function checkedArgs(input: unknown): { provider: NativeKeyProvider; where: WhereScope; useWhenSignedOut?: boolean } {
  if (!isRecord(input) || !isNative(input.provider)
    || (input.credentialId !== undefined && input.credentialId !== "default")) {
    throw codedError("Choose a native provider's default key.", "invalid_provider");
  }
  const useWhenSignedOut = input.useWhenSignedOut;
  if (useWhenSignedOut !== undefined && typeof useWhenSignedOut !== "boolean") {
    throw codedError("Choose whether this key can be used automatically.", "invalid_argument");
  }
  const where = input.where;
  // Never normalize a malformed restriction to "everywhere".
  if (!isRecord(where) || (where.mode !== "only" && where.mode !== "except" && where.mode !== "everywhere")
    || !Array.isArray(where.machines)
    || where.machines.length > MAX_MACHINES_IN_LIST
    || (where.mode === "everywhere" && where.machines.length)
    || !where.machines.every(m => typeof m === "string" && m.trim() && m.trim() === m && m.length <= 128)) {
    throw codedError("Choose which computers can use this key.", "invalid_where");
  }
  return { provider: input.provider, useWhenSignedOut, where: { mode: where.mode, machines: [...new Set<string>(where.machines)] } };
}

type Account = ReturnType<typeof providerKeyAccount>;


async function refresh(account: Account) {
  const synced = await account.vault.sync();
  account.checkOwner();
  if (!synced.ok || synced.value !== "ready") throw codedError("Account keys could not sync.", "host_unavailable");
}

async function accountRows(account: Account) {
  account.checkOwner();
  const rows = await account.vault.list("all");
  account.checkOwner();
  if (!rows.ok) throw new Error(rows.message);
  return rows.value.filter(item => item.scope === "all");
}

async function summaries(account: Account): Promise<AccountProviderKeySummary[]> {
  const { vault } = account;
  const result: AccountProviderKeySummary[] = [];
  const rows = await accountRows(account);
  for (const item of rows) {
    if (item.deleted || item.kind !== "provider_api_key" || !isNative(item.key)) continue;
    const provider = item.key;
    const where = item.where ?? DEFAULT_WHERE_SCOPE;
    const availableHere = whereAllowsLocalMachine(where) && !item.withheld && item.readable !== false && isAccountVaultItemUploaded(item);
    // A separate non-secret description keeps the original raw key compatible
    // with older hosts. Never open a withheld key to infer its last digits.
    const description = rows.find(row => row.kind === "integration" && row.key === metadataKey(provider) && !row.deleted);
    let settings: ProviderKeySettings;
    let raw: string | null;
    try {
      const meta = await vault.get("all", "integration", metadataKey(provider));
      if (!meta.ok) throw new Error("Unreadable key settings");
      raw = meta.value ?? null;
      settings = readProviderKeySettings(raw, item, description);
      if (settings.keyVersion === "vault:" + (item.keyRevision ?? item.updatedAt)) raw = null;
    } catch (error) {
      account.checkOwner();
      warnProviderKeyFailure("metadata_unreadable", error);
      continue;
    }
    account.checkOwner();
    let label: string = labels[provider];
    let maskedTail: string | null = null;
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed) && typeof parsed.label === "string" && typeof parsed.maskedTail === "string"
          && /^••••\S{4}$/.test(parsed.maskedTail)) {
          label = parsed.label;
          maskedTail = parsed.maskedTail;
        }
      } catch { /* Older keys may have no usable description. */ }
    }
    let localKeyHint: string | null | undefined;
    if (availableHere) {
      const local = getApiKeyProvenance(provider).source === "device" ? getApiCredentialSummary(provider) : null;
      if (!maskedTail || local?.source === "store") {
        const fetched = item.value ? null : await vault.get("all", "provider_api_key", provider);
        account.checkOwner();
        const shared = (item.value ?? (fetched?.ok ? fetched.value : null))?.trim();
        if (shared) {
          maskedTail = shared.length > 4 ? "••••" + shared.slice(-4) : null;
          // Tails may collide. Compare the full keys only on an authorized machine.
          const device = local?.source === "store" ? getApiCredentialKey(provider) : null;
          if (device && device !== shared) localKeyHint = device.length > 4 ? "••••" + device.slice(-4) : null;
          else if (device && local && !raw) label = local.label;
        }
      }
    }
    result.push({ ...settings, provider, credentialId: "default", label, maskedTail, where, availableHere,
      ...(localKeyHint !== undefined ? { localDiffers: true, localKeyHint } : {}),
      availableOnCloud: whereAllowsMachine(where, null, true) });
  }
  return result;
}

export async function listAccountProviderApiKeys(): Promise<AccountProviderKeySummary[]> {
  const account = providerKeyAccount();
  await refresh(account);
  return summaries(account);
}

async function changed(account: Account, provider: NativeKeyProvider, where: WhereScope, replace: boolean) {
  await refresh(account);
  if (replace) await removeRows(account, provider, false);
  await hydrateApiKeysFromVault(replace ? { replacing: provider } : {});
  const summary = (await summaries(account)).find(row => row.provider === provider);
  if (!summary || summary.where.mode !== where.mode || summary.where.machines.length !== where.machines.length
    || !where.machines.every(machine => summary.where.machines.includes(machine))) {
    throw codedError("Update DAEX or refresh account keys to confirm the change.", "unsupported_action");
  }
  const { noteProviderLoginChanged } = await import("./providerLoginChanged");
  account.checkOwner();
  noteProviderLoginChanged(
    provider === "anthropic" ? "claude"
      : provider === "openai" ? "codex"
        : provider === "copilot" ? "copilot"
          : "antigravity",
    { refreshModels: false, restart: false },
  );
  notifyProviderLoginsChanged();
  return summary;
}

/** Dedicated Cloud rows take precedence over the shared default at launch.
 * Also retire the older integration row so migration cannot recreate them. */
async function removeRows(account: Account, provider: NativeKeyProvider, includeDefault: boolean): Promise<boolean> {
  const cloudId = provider === "openai" ? "codex"
    : provider === "antigravity-gemini" ? "antigravity"
      : provider === "copilot" ? "copilot"
        : null;
  const legacyKey = cloudId ? cloudSignInVaultKey(cloudId) : null;
  const targets = (await accountRows(account)).filter(row => {
    if (row.deleted) return false;
    if (row.kind === "provider_api_key") return row.key === provider + "#ade-cloud" || (includeDefault && row.key === provider);
    return row.kind === "integration" && (row.key === legacyKey
      || row.key === metadataKey(provider + "#ade-cloud")
      || (includeDefault && row.key === metadataKey(provider)));
  });
  if (!targets.length) return false;
  for (const row of targets) {
    account.checkOwner();
    const removed = await account.vault.remove("all", row.kind, row.key, {
      expectedAccountUserId: account.userId,
      // A withheld item has no readable base for a checked write.
      ...(!row.withheld && row.revision ? { expectedRevision: row.revision } : {}),
    });
    account.checkOwner();
    if (!removed.ok) throw new Error(removed.message);
  }
  await refresh(account);
  const remaining = await accountRows(account);
  if (targets.some(row => remaining.some(item => item.kind === row.kind && item.key === row.key
    && (!item.deleted || !isAccountVaultItemUploaded(item))))) {
    throw new Error("Account key removal was not confirmed.");
  }
  return targets.some(row => row.kind === "provider_api_key" || row.key === legacyKey);
}

export async function removeProviderApiKey(provider: string, credentialId = "default", accountOnly?: boolean): Promise<ApiCredentialRemoveResult> {
  provider = provider.trim().toLowerCase();
  credentialId = credentialId.trim();
  const native = credentialId === "default" && isNative(provider) ? provider : null;
  let removed = false;
  try {
    if (native) {
      const account = currentProviderKeyAccount();
      if (account) {
        await refresh(account);
        removed = await removeRows(account, native, true);
        account.checkOwner();
      }
    }
    // A synced copy belongs to the account. Never infer consent to remove
    // a device-owned key from an account removal, even on an excluded host.
    const scoped = accountOnly === true || (removed && accountOnly !== false);
    const preserveLocal = scoped && (!removed || !native || getApiKeyProvenance(provider).source !== "account");
    const local = !preserveLocal && removeApiCredential(provider, credentialId, { notifyVault: !native });
    if (removed && !local) recordApiCredentialRemoved(provider);
    removed ||= local;
  } catch (error) {
    warnProviderKeyFailure("remove_failed", error);
    if (native) notifyProviderLoginsChanged();
    throw codedError("Could not confirm key removal everywhere. Refresh and retry.", "account_change_failed");
  }
  if (native && removed) notifyProviderLoginsChanged();
  return { removed, credentialId };
}

export async function saveAccountProviderApiKey(input: unknown): Promise<AccountProviderKeySummary> {
  const { provider, where, useWhenSignedOut } = checkedArgs(input);
  const key = isRecord(input) && typeof input.key === "string" ? input.key.trim() : "";
  const label = isRecord(input) && typeof input.label === "string" ? input.label.trim() || labels[provider] : labels[provider];
  if (key.length <= 4 || key.length > 8192 || /\s/.test(key) || label.includes(key) || label.length > 128) {
    throw codedError("Enter a valid API key and label.", "invalid_argument");
  }
  const account = providerKeyAccount();
  const options = { expectedAccountUserId: account.userId };
  const saved = await account.vault.set("all", "provider_api_key", provider, key, { ...options, where });
  if (!saved.ok) throw new Error(saved.message);
  account.checkOwner();
  await refresh(account);
  const savedRow = (await accountRows(account)).find(row => row.kind === "provider_api_key" && row.key === provider && !row.deleted);
  const meta = await account.vault.set("all", "integration", metadataKey(provider),
    JSON.stringify({ label, maskedTail: "••••" + key.slice(-4), keyVersion: randomUUID(),
      keyUpdatedAt: savedRow?.updatedAt, keyRevision: savedRow?.keyRevision,
      useWhenSignedOut: useWhenSignedOut ?? true, rejectedAt: null, rejectedReason: null }), options);
  if (!meta.ok) throw new Error(meta.message);
  account.checkOwner();
  return changed(account, provider, where, true);
}

export async function setProviderApiKeyWhere(input: unknown): Promise<AccountProviderKeySummary> {
  const { provider, where, useWhenSignedOut } = checkedArgs(input);
  const account = providerKeyAccount();
  if (!account.vault.setWhere) throw codedError("Update DAEX on this computer.", "unsupported_action");
  // Adopt a legacy local mirror before removing this computer's access.
  // The vault itself never supplies a key outside the current scope.
  await hydrateApiKeysFromVault({ managing: provider });
  account.checkOwner();
  const answer = await account.vault.setWhere([{ scope: "all", kind: "provider_api_key", key: provider }], { where });
  account.checkOwner();
  if (!answer.ok || answer.value !== "ok") {
    throw codedError("Could not update where this key is available.",
      answer.ok && answer.value === "unsupported" ? "unsupported_action" : "account_change_failed");
  }
  if (useWhenSignedOut !== undefined && !await editMetadata(account, provider, { useWhenSignedOut })) {
    throw codedError("Refresh this key before changing its settings.", "account_change_failed");
  }
  return changed(account, provider, where, false);
}

// Metadata writes are conditional on the vault revision as well as the key
// generation. A refresh or an account switch during a probe cannot retarget it.
async function editMetadata(account: Account, provider: NativeKeyProvider, patch: Partial<ProviderKeySettings>, expected?: string) {
  const rows = await accountRows(account);
  const item = rows.find(row => row.kind === "provider_api_key" && row.key === provider && !row.deleted);
  if (!item || !isAccountVaultItemUploaded(item)) return false;
  const name = metadataKey(provider);
  const meta = rows.find(row => row.kind === "integration" && row.key === name);
  const read = await account.vault.get("all", "integration", name);
  account.checkOwner();
  if (!read.ok) return false;
  const settings = readProviderKeySettings(read.value, item, meta);
  if (expected && getApiCredentialSummary(provider)?.keyVersion !== expected) return false;
  if (expected !== undefined && settings.keyVersion !== expected) return false;
  const next = { ...(read.value ? JSON.parse(read.value) : {}), ...settings, ...patch, keyUpdatedAt: item.updatedAt, keyRevision: item.keyRevision };
  const written = await account.vault.set("all", "integration", name, JSON.stringify(next), {
    expectedAccountUserId: account.userId, expectedRevision: meta?.revision ?? ACCOUNT_VAULT_NO_REVISION,
  });
  account.checkOwner();
  if (!written.ok) return false;
  await refresh(account);
  const confirmed = await account.vault.get("all", "integration", name);
  account.checkOwner();
  if (!confirmed.ok) return false;
  const current = readProviderKeySettings(confirmed.value);
  return current.keyVersion === next.keyVersion && Object.entries(patch).every(([k, v]) => current[k as keyof ProviderKeySettings] === v);
}

export type ProviderKeyGuard = ProviderKeyTestArgs & { expectedKeyVersion: string };

async function setRejection(args: ProviderKeyGuard, reason: string | null): Promise<boolean> {
  const { provider, credentialId = "default", expectedKeyVersion } = args;
  if (!isNative(provider) || !expectedKeyVersion) return false;
  const local = getApiCredentialSummary(provider, credentialId);
  if (local?.source !== "store" || local.keyVersion !== expectedKeyVersion) return false;
  const patch = { rejectedAt: reason ? new Date().toISOString() : null, rejectedReason: reason };
  if (credentialId === "default" && getApiKeyProvenance(provider).source === "account") {
    const account = providerKeyAccount();
    await refresh(account);
    if (!await editMetadata(account, provider, patch, expectedKeyVersion)) return false;
  }
  const current = getApiCredentialSummary(provider, credentialId);
  if (!updateLocalKeySettings(provider, credentialId, expectedKeyVersion, {
    useWhenSignedOut: current?.useWhenSignedOut !== false, ...patch,
  })) return false;
  notifyProviderLoginsChanged();
  return true;
}

export function markProviderApiKeyRejected(args: ProviderKeyGuard & { reason: string }): Promise<boolean> {
  // Never persist provider response bodies, which can echo part of a credential.
  const reason = ["invalid_api_key", "authentication_error", "API_KEY_INVALID"].includes(args.reason)
    ? args.reason : "The provider rejected this API key.";
  return setRejection(args, reason);
}

export function clearProviderApiKeyRejection(args: ProviderKeyGuard): Promise<boolean> {
  return setRejection(args, null);
}
