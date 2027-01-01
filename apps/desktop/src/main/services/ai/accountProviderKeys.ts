import { createHash, randomUUID } from "node:crypto";
import { isCloudKeyVersion } from "../../../../../account-directory/src/cloud/contract";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { whereAllowsLocalMachine } from "../account/localMachineIdentity";
import { classicCopilotTokenProblem, cloudSignInVaultKey } from "../../../shared/cloudSignIns";
import { isRecord } from "../../../shared/guards";
import { codedError } from "../../../shared/codedError";
import { markVaultSyncFailure } from "../../sentry/vaultSyncOutcome";
import { markExpected } from "../../../shared/expectedError";
import { withDeadline } from "../shared/withTimeout";
import { DAEX_CLOUD_WHERE_KEY, DEFAULT_WHERE_SCOPE, MAX_MACHINES_IN_LIST, whereAllowsMachine, type WhereScope } from "../../../shared/whereScope";
import { ACCOUNT_VAULT_NO_REVISION, isAccountVaultItemUploaded } from "../../../shared/types/accountVault";
import {
  providerKeyMetadataKey as metadataKey, readProviderKeySettings, type AccountProviderKeySummary,
  type ApiCredentialRemoveResult, type NativeKeyProvider, type ProviderKeySettings, type ProviderKeyTestArgs,
} from "../../../shared/types/apiCredentials";
import {
  cloudNativeKeySlot, currentProviderKeyAccount, getApiCredentialKey, getApiCredentialSummary, getApiKeyProvenance,
  hydrateApiKeysFromVault, providerKeyAccount, removeApiCredential, updateLocalKeySettings, recordApiCredentialRemoved, warnProviderKeyFailure,
} from "./apiKeyStore";
import { notifyProviderLoginsChanged } from "../providerLogins/providerLoginHooks";

const labels = {
  anthropic: "Claude Code",
  openai: "Codex",
  "antigravity-gemini": "Antigravity",
  copilot: "GitHub Copilot",
  xai: "Grok Build",
};

function isNative(provider: unknown): provider is NativeKeyProvider {
  return typeof provider === "string" && Object.hasOwn(labels, provider);
}

function checkedArgs(input: unknown): { provider: NativeKeyProvider; where: WhereScope; useWhenSignedOut?: boolean; useForCloudChats?: boolean } {
  if (!isRecord(input) || !isNative(input.provider)
    || (input.credentialId !== undefined && input.credentialId !== "default")) {
    throw codedError("Choose a native provider's default key.", "invalid_provider");
  }
  const useForCloudChats = input.useForCloudChats;
  if (useForCloudChats !== undefined && typeof useForCloudChats !== "boolean") {
    throw codedError("Choose whether to use this key for new Cloud chats.", "invalid_argument");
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
  const scope: WhereScope = { mode: where.mode, machines: [...new Set<string>(where.machines)] };
  if (useForCloudChats && !whereAllowsMachine(scope, null, true)) {
    throw codedError("Make this key available on DAEX Cloud before choosing it for new Cloud chats.", "invalid_where");
  }
  return { provider: input.provider, useWhenSignedOut, useForCloudChats, where: scope };
}

type Account = ReturnType<typeof providerKeyAccount>;

function hostUnavailable(message: string) {
  return markExpected(codedError(message, "host_unavailable"), "environment");
}

function staleKey() {
  return codedError("The saved key changed or could not be checked. Reopen its settings and try again.", "account_change_failed");
}

async function refresh(account: Account) {
  const synced = await account.vault.sync();
  account.checkOwner();
  if (!synced.ok || synced.value !== "ready") {
    const error = hostUnavailable("Account keys could not sync.");
    markVaultSyncFailure(error, synced);
    throw error;
  }
}

async function accountRows(account: Account) {
  account.checkOwner();
  const rows = await account.vault.list("all");
  account.checkOwner();
  if (!rows.ok) throw hostUnavailable("Account keys could not be read.");
  return rows.value.filter(item => item.scope === "all");
}

type CloudSlot = NonNullable<ReturnType<typeof cloudNativeKeySlot>>;
const cloudAllowed = (row: CloudSlot["primary"]) => !row || whereAllowsMachine(row.where ?? DEFAULT_WHERE_SCOPE, null, true);
const slotAllowed = (slot: CloudSlot) => cloudAllowed(slot.dedicated) && cloudAllowed(slot.primary)
  && !(isAdeCloudComputer() && slot.blocked)
  && (!slot.primary || isAccountVaultItemUploaded(slot.primary));

function personalCloudAccess(account: Account, slot: CloudSlot) {
  const { primary, dedicated } = slot;
  if (!primary?.revision || !dedicated.revision || !account.vault.setWhere
    || !isAccountVaultItemUploaded(primary) || !isAccountVaultItemUploaded(dedicated)) return undefined;
  const id = createHash("sha256").update(JSON.stringify([account.userId, primary.key,
    primary.revision, primary.keyRevision, primary.where, dedicated.revision, dedicated.keyRevision, dedicated.where,
  ])).digest("hex");
  return { id, allowed: cloudAllowed(primary) };
}

/** Never send a vault value or an account id to the editor. A withheld slot
 * has no checked-write base here. Use a computer that holds it instead. */
function cloudReplacement(account: Account, rows: Awaited<ReturnType<typeof accountRows>>, provider: NativeKeyProvider) {
  const slot = cloudNativeKeySlot(rows, provider);
  if (!slot || provider === "anthropic") return null;
  const legacyName = cloudSignInVaultKey(provider === "openai" ? "codex" : provider === "copilot" ? "copilot" : provider === "xai" ? "grok" : "antigravity");
  const legacy = rows.find(row => row.kind === "integration" && row.key === legacyName);
  const meta = rows.find(row => row.kind === "integration" && row.key === slot.metadata);
  const revisions = [slot.dedicated, meta, legacy];
  if (revisions.some(row => row && (!row.revision || !isAccountVaultItemUploaded(row)
    || (!row.deleted && (row.withheld || row.readable === false))))) return null;
  if (!slotAllowed(slot)) return null;
  const id = createHash("sha256").update(JSON.stringify([
    account.userId, provider, slot.primary?.revision, slot.primary?.keyRevision, slot.primary?.where,
    slot.dedicated.where, ...revisions.map(row => [row?.revision, row?.keyRevision]),
  ])).digest("hex");
  return { ...slot, legacy, meta, id };
}

async function summaries(account: Account): Promise<AccountProviderKeySummary[]> {
  const { vault } = account;
  const rows = await accountRows(account);
  const providers = Object.keys(labels).filter(isNative);
  const entries = await Promise.all(providers.map(async (provider): Promise<AccountProviderKeySummary | null> => {
    const primary = rows.find(row => row.kind === "provider_api_key" && row.key === provider && !row.deleted);
    const separate = cloudNativeKeySlot(rows, provider);
    const separateSettings = separate ? {
      settingsIssue: "separate_cloud_key" as const,
      cloudReplacementId: cloudReplacement(account, rows, provider)?.id,
      personalCloudAccess: personalCloudAccess(account, separate),
      cloudSlotExcluded: !cloudAllowed(separate.dedicated),
    } : {};
    const slot = isAdeCloudComputer() ? separate : null;
    const item = slot?.dedicated ?? primary;
    if (!item) {
      // A personal host must not treat a dedicated Cloud key as its own
      // default, or omit it and let Add replace a key nobody has seen.
      if (separate) {
        return {
          provider, credentialId: "default", label: labels[provider], maskedTail: null,
          where: { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] }, availableHere: false, availableOnCloud: false,
          useWhenSignedOut: false, ...separateSettings,
        };
      }
      return null;
    }
    const companion = slot?.readMetadata ?? metadataKey(provider);
    const where = item.where ?? DEFAULT_WHERE_SCOPE;
    const availableHere = !slot?.blocked && whereAllowsLocalMachine(where) && !item.withheld && item.readable !== false && isAccountVaultItemUploaded(item);
    // A separate non-secret description keeps the original raw key compatible
    // with older hosts. Never open a withheld key to infer its last digits.
    const description = rows.find(row => row.kind === "integration" && row.key === companion && !row.deleted);
    // A project closing between list and get is a failed read, not proof
    // that the account lacks this key. Only isolate malformed descriptions.
    const meta = await vault.get("all", "integration", companion);
    account.checkOwner();
    if (!meta.ok) throw hostUnavailable("Account key settings could not be read.");
    let settings: ProviderKeySettings;
    let raw = meta.value ?? null;
    try {
      settings = readProviderKeySettings(raw, item, description);
      if (settings.keyVersion === "vault:" + (item.keyRevision ?? item.updatedAt)) raw = null;
    } catch (error) {
      warnProviderKeyFailure("metadata_unreadable", error);
      return {
        provider, credentialId: "default", label: labels[provider], maskedTail: null, where,
        availableHere: false, availableOnCloud: false, useWhenSignedOut: false, settingsIssue: "unreadable", ...separateSettings,
      };
    }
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
        const fetched = item.value ? null : await vault.get("all", "provider_api_key", item.key);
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
    return {
      ...settings, provider, credentialId: "default", label, maskedTail, where, availableHere,
      ...separateSettings,
      ...(localKeyHint !== undefined ? { localDiffers: true, localKeyHint } : {}),
      availableOnCloud: !slot?.blocked && (!separate || slotAllowed(separate)) && whereAllowsMachine(where, null, true),
    };
  }));
  account.checkOwner();
  return entries.filter((entry): entry is AccountProviderKeySummary => entry !== null);
}

const LIST_ACCOUNT_PROVIDER_KEYS_DEADLINE_MS = 24_000;
let listInFlight: {
  userId: string;
  vault: Account["vault"];
  promise: Promise<AccountProviderKeySummary[]>;
} | null = null;

function invalidateListInFlight(): void {
  listInFlight = null;
}

export async function listAccountProviderApiKeys(): Promise<AccountProviderKeySummary[]> {
  const account = providerKeyAccount();
  if (listInFlight && listInFlight.userId === account.userId && listInFlight.vault === account.vault) {
    const result = await listInFlight.promise;
    account.checkOwner();
    return result;
  }
  const promise = withDeadline(
    (async () => {
      await refresh(account);
      return await summaries(account);
    })(),
    LIST_ACCOUNT_PROVIDER_KEYS_DEADLINE_MS,
    () => hostUnavailable("Account keys could not sync."),
  );
  const entry = { userId: account.userId, vault: account.vault, promise };
  listInFlight = entry;
  try {
    return await promise;
  } finally {
    if (listInFlight === entry) listInFlight = null;
  }
}

async function changed(account: Account, provider: NativeKeyProvider, where: WhereScope, replace: boolean) {
  await refresh(account);
  // A concurrent Cloud save owns its slot. Never clean it up as a side effect
  // of a shared-key write, even if the editor opened before it was created.
  if (replace && cloudNativeKeySlot(await accountRows(account), provider)) throw staleKey();
  await hydrateApiKeysFromVault(replace ? { replacing: provider } : { refreshing: provider });
  const summary = (await summaries(account)).find(row => row.provider === provider);
  if (!summary || (replace && summary.settingsIssue) || summary.where.mode !== where.mode || summary.where.machines.length !== where.machines.length
    || !where.machines.every(machine => summary.where.machines.includes(machine))) {
    throw codedError("Update DAEX or refresh account keys to confirm the change.", "unsupported_action");
  }
  const { noteProviderLoginChanged } = await import("./providerLoginChanged");
  account.checkOwner();
  noteProviderLoginChanged(
    provider === "anthropic" ? "claude"
      : provider === "openai" ? "codex"
        : provider === "copilot" ? "copilot"
          : provider === "xai" ? "grok"
          : "antigravity",
    { refreshModels: false, restart: false },
  );
  invalidateListInFlight();
  notifyProviderLoginsChanged();
  return summary;
}

/** A stale shared editor has no permission to remove a separate Cloud slot. */
async function removeRows(account: Account, provider: NativeKeyProvider): Promise<boolean> {
  const cloudId = provider === "openai" ? "codex"
    : provider === "antigravity-gemini" ? "antigravity"
      : provider === "copilot" ? "copilot"
        : provider === "xai" ? "grok" : null;
  const legacyKey = cloudId ? cloudSignInVaultKey(cloudId) : null;
  const rows = await accountRows(account);
  if (cloudNativeKeySlot(rows, provider)) throw staleKey();
  const targets = rows.filter(row => {
    if (row.deleted) return false;
    if (row.kind === "provider_api_key") return row.key === provider + "#ade-cloud" || row.key === provider;
    return row.kind === "integration" && (row.key === legacyKey
      || row.key === metadataKey(provider + "#ade-cloud")
      || row.key === metadataKey(provider));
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
  if (native) invalidateListInFlight();
  let removed = false;
  try {
    if (native) {
      const account = currentProviderKeyAccount();
      if (account) {
        await refresh(account);
        removed = await removeRows(account, native);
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
    if (native) {
      invalidateListInFlight();
      notifyProviderLoginsChanged();
    }
    throw codedError("Could not confirm key removal everywhere. Refresh and retry.", "account_change_failed");
  }
  if (native) {
    invalidateListInFlight();
    if (removed) notifyProviderLoginsChanged();
  }
  return { removed, credentialId };
}

/** A generic save or Cloud sign-in deletion can overwrite or uncover a
 * separate personal key. Rotate only the named Cloud row and its companion. */
async function replaceCloudKey(input: Record<string, unknown>): Promise<AccountProviderKeySummary> {
  const { provider, expectedCloudReplacementId } = input;
  const key = typeof input.key === "string" ? input.key.trim() : "";
  if (!isNative(provider) || !key || key.length <= 4 || key.length > 8192 || /\s/.test(key)
    || input.where !== undefined || input.useForCloudChats !== undefined || input.useWhenSignedOut !== undefined) {
    throw codedError("Enter a new Cloud API key.", "invalid_argument");
  }
  invalidateListInFlight();
  const account = providerKeyAccount();
  try {
    await refresh(account);
    const slot = cloudReplacement(account, await accountRows(account), provider);
    if (!slot || slot.id !== expectedCloudReplacementId) throw staleKey();
    const expectedAccountUserId = account.userId;
    const keyVersion = randomUUID();
    const where: WhereScope = { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] };
    const saved = await account.vault.set("all", "provider_api_key", slot.dedicated.key, key, {
      expectedAccountUserId, expectedRevision: slot.dedicated.revision, refreshOwner: keyVersion, where,
    });
    account.checkOwner();
    if (!saved.ok) throw staleKey();
    await refresh(account);
    const after = cloudNativeKeySlot(await accountRows(account), provider);
    if (!after || !slotAllowed(after)) throw staleKey();
    const current = after.dedicated;
    if (!isAccountVaultItemUploaded(current) || current.refreshOwner !== keyVersion
      || !isCloudKeyVersion("vault:" + current.keyRevision) || current.where?.mode !== "only"
      || current.where.machines.length !== 1 || current.where.machines[0] !== DAEX_CLOUD_WHERE_KEY) throw staleKey();
    const settings = { keyVersion, keyRevision: current.keyRevision, keyUpdatedAt: current.updatedAt,
      useForCloudChats: false, useWhenSignedOut: false, rejectedAt: null, rejectedReason: null };
    const written = await account.vault.set("all", "integration", slot.metadata, JSON.stringify(settings), {
      expectedAccountUserId, expectedRevision: slot.meta?.revision ?? ACCOUNT_VAULT_NO_REVISION,
    });
    account.checkOwner();
    if (!written.ok) throw staleKey();
    // Retire the pre-migration copy, never the shared key or its description.
    if (slot.legacy && !slot.legacy.deleted) {
      const removed = await account.vault.remove("all", "integration", slot.legacy.key, {
        expectedAccountUserId, expectedRevision: slot.legacy.revision,
      });
      account.checkOwner();
      if (!removed.ok) throw staleKey();
    }
    await refresh(account);
    const rows = await accountRows(account);
    const confirmed = cloudNativeKeySlot(rows, provider);
    const description = rows.find(row => row.kind === "integration" && row.key === slot.metadata && !row.deleted);
    const meta = await account.vault.get("all", "integration", slot.metadata);
    account.checkOwner();
    if (!confirmed || !slotAllowed(confirmed) || confirmed.dedicated.keyRevision !== current.keyRevision || !isAccountVaultItemUploaded(confirmed.dedicated)
      || confirmed.dedicated.where?.mode !== "only" || confirmed.dedicated.where.machines.length !== 1
      || !description || !isAccountVaultItemUploaded(description) || !meta.ok || meta.value !== JSON.stringify(settings)
      || rows.some(row => row.kind === "integration" && row.key === slot.legacy?.key && (!row.deleted || !isAccountVaultItemUploaded(row)))) throw staleKey();
    if (isAdeCloudComputer()) await hydrateApiKeysFromVault({ refreshing: current.key });
    account.checkOwner();
    invalidateListInFlight();
    notifyProviderLoginsChanged();
    return { provider, credentialId: "default", settingsIssue: "separate_cloud_key", label: labels[provider],
      maskedTail: null, where, availableHere: false, availableOnCloud: true,
      keyVersion, useWhenSignedOut: false, useForCloudChats: false };
  } finally {
    invalidateListInFlight();
  }
}

export async function saveAccountProviderApiKey(input: unknown): Promise<AccountProviderKeySummary> {
  if (isRecord(input) && typeof input.key === "string") {
    const problem = classicCopilotTokenProblem(input.provider, input.key);
    if (problem) throw codedError(problem, "invalid_argument");
  }
  if (isRecord(input) && input.credentialId === "cloud-only") return replaceCloudKey(input);
  const { provider, where, useWhenSignedOut, useForCloudChats } = checkedArgs(input);
  const key = isRecord(input) && typeof input.key === "string" ? input.key.trim() : "";
  const label = isRecord(input) && typeof input.label === "string" ? input.label.trim() || labels[provider] : labels[provider];
  if (key.length <= 4 || key.length > 8192 || /\s/.test(key) || label.includes(key) || label.length > 128) {
    throw codedError("Enter a valid API key and label.", "invalid_argument");
  }
  invalidateListInFlight();
  const account = providerKeyAccount();
  try {
    if (provider !== "anthropic") {
      await refresh(account);
      if (cloudNativeKeySlot(await accountRows(account), provider)) throw staleKey();
    }
    const options = { expectedAccountUserId: account.userId };
    const keyVersion = randomUUID();
    // Scope can withhold even the key just saved. Native API keys never
    // renew, so the vault's opaque owner stamp can identify this write
    // without fetching the secret or deriving an identifier from it.
    const saved = await account.vault.set("all", "provider_api_key", provider, key, {
      ...options, where, ...(useForCloudChats ? { refreshOwner: keyVersion } : {}),
    });
    if (!saved.ok) throw new Error(saved.message);
    account.checkOwner();
    await refresh(account);
    const rows = await accountRows(account);
    if (cloudNativeKeySlot(rows, provider)) throw staleKey();
    const savedRow = rows.find(row => row.kind === "provider_api_key" && row.key === provider && !row.deleted);
    if (useForCloudChats && (!savedRow || !isAccountVaultItemUploaded(savedRow)
      || savedRow.refreshOwner !== keyVersion || !isCloudKeyVersion("vault:" + savedRow.keyRevision))) throw staleKey();
    const companion = rows.find(row => row.kind === "integration" && row.key === metadataKey(provider));
    const meta = await account.vault.set("all", "integration", metadataKey(provider),
      JSON.stringify({ label, maskedTail: "••••" + key.slice(-4), keyVersion,
        keyUpdatedAt: savedRow?.updatedAt, keyRevision: savedRow?.keyRevision,
        useWhenSignedOut: useWhenSignedOut ?? true, useForCloudChats: useForCloudChats === true, rejectedAt: null, rejectedReason: null }), {
        ...options, ...(useForCloudChats ? { expectedRevision: companion?.revision ?? ACCOUNT_VAULT_NO_REVISION } : {}),
      });
    if (!meta.ok) throw new Error(meta.message);
    account.checkOwner();
    const result = await changed(account, provider, where, true);
    if (useForCloudChats && (result.keyVersion !== keyVersion || !result.useForCloudChats)) throw staleKey();
    return result;
  } finally {
    invalidateListInFlight();
  }
}

/** Change just Cloud access to the primary. The relay preserves all other
 * computers, including changes made elsewhere while this dialog was open. */
async function changePersonalCloudAccess(input: Record<string, unknown>) {
  const { provider, allowCloud, expectedAccessId } = input;
  if (!isNative(provider) || typeof allowCloud !== "boolean" || typeof expectedAccessId !== "string") throw staleKey();
  invalidateListInFlight();
  const account = providerKeyAccount();
  if (!account.vault.setWhere) throw staleKey();
  try {
    await refresh(account);
    const rows = await accountRows(account);
    const slot = cloudNativeKeySlot(rows, provider);
    const access = slot && personalCloudAccess(account, slot);
    if (!slot || !access || access.id !== expectedAccessId || allowCloud === access.allowed) throw staleKey();
    if (allowCloud) {
      if (!cloudAllowed(slot.dedicated)) throw staleKey();
      // Reinstating access must never silently reactivate automatic spend.
      const meta = rows.find(row => row.kind === "integration" && row.key === slot.metadata && !row.deleted);
      const read = await account.vault.get("all", "integration", slot.metadata);
      account.checkOwner();
      if (!read.ok || (meta && (!meta.revision || !isAccountVaultItemUploaded(meta) || !read.value))) throw staleKey();
      if (readProviderKeySettings(read.value, slot.dedicated, meta).useForCloudChats) {
        if (!meta?.revision || !read.value) throw staleKey();
        const off = JSON.stringify({ ...JSON.parse(read.value), useForCloudChats: false });
        const written = await account.vault.set("all", "integration", slot.metadata, off, {
          expectedAccountUserId: account.userId, expectedRevision: meta.revision,
        });
        account.checkOwner();
        if (!written.ok) throw staleKey();
        await refresh(account);
        const confirmed = await account.vault.get("all", "integration", slot.metadata);
        account.checkOwner();
        if (!confirmed.ok || confirmed.value !== off) throw staleKey();
      }
      const latest = cloudNativeKeySlot(await accountRows(account), provider);
      if (!latest || personalCloudAccess(account, latest)?.id !== expectedAccessId) throw staleKey();
    }
    const answer = await account.vault.setWhere([{ scope: "all", kind: "provider_api_key", key: provider }],
      { machine: DAEX_CLOUD_WHERE_KEY, on: allowCloud }, { expectedAccountUserId: account.userId });
    account.checkOwner();
    if (!answer.ok || answer.value !== "ok") throw staleKey();
    await refresh(account);
    const summary = (await summaries(account)).find(row => row.provider === provider);
    if (summary?.personalCloudAccess?.allowed !== allowCloud) throw staleKey();
    invalidateListInFlight();
    notifyProviderLoginsChanged();
    return summary;
  } finally {
    invalidateListInFlight();
  }
}

export async function setProviderApiKeyWhere(input: unknown): Promise<AccountProviderKeySummary> {
  if (isRecord(input) && input.credentialId === "personal-cloud-access") return changePersonalCloudAccess(input);
  const { provider, where, useWhenSignedOut, useForCloudChats } = checkedArgs(input);
  invalidateListInFlight();
  const account = providerKeyAccount();
  if (!account.vault.setWhere) throw codedError("Update DAEX on this computer.", "unsupported_action");
  const version = useForCloudChats && isRecord(input) && isCloudKeyVersion(input.expectedKeyVersion)
    ? input.expectedKeyVersion : undefined;
  try {
    // The form may have been open while another computer replaced the key.
    // Check before changing access and again after the scope write syncs.
    if (useForCloudChats) {
      if (!version) throw staleKey();
      await refresh(account);
      const rows = await accountRows(account);
      const item = rows.find(row => row.kind === "provider_api_key" && row.key === provider && !row.deleted);
      const meta = rows.find(row => row.kind === "integration" && row.key === metadataKey(provider) && !row.deleted);
      const read = await account.vault.get("all", "integration", metadataKey(provider));
      account.checkOwner();
      if (!read.ok || !item || !isAccountVaultItemUploaded(item)) throw staleKey();
      const settings = readProviderKeySettings(read.value, item, meta);
      if (settings.keyVersion !== version || settings.rejectedAt) throw staleKey();
    }
    // Adopt a legacy local mirror before removing this computer's access.
    // The vault itself never supplies a key outside the current scope.
    await hydrateApiKeysFromVault({ managing: provider });
    account.checkOwner();
    // Never edit a unified key on behalf of a different Cloud-only credential.
    const slot = cloudNativeKeySlot(await accountRows(account), provider);
    if (slot) {
      throw codedError("DAEX Cloud has a separate key. Reopen Providers to review personal key access.", "invalid_where");
    }
    const answer = await account.vault.setWhere([{ scope: "all", kind: "provider_api_key", key: provider }], { where },
      { expectedAccountUserId: account.userId });
    account.checkOwner();
    if (!answer.ok || answer.value !== "ok") {
      throw codedError("Could not update where this key is available.",
        answer.ok && answer.value === "unsupported" ? "unsupported_action" : "account_change_failed");
    }
    const cloudDefault = whereAllowsMachine(where, null, true) ? useForCloudChats : false;
    const patch = {
      ...(useWhenSignedOut !== undefined ? { useWhenSignedOut } : {}),
      ...(cloudDefault !== undefined ? { useForCloudChats: cloudDefault } : {}),
    };
    if (useForCloudChats) await refresh(account);
    if (Object.keys(patch).length && !await editMetadata(account, provider, patch, version)) {
      throw codedError("Refresh this key before changing its settings.", "account_change_failed");
    }
    const result = await changed(account, provider, where, false);
    if (useForCloudChats && (result.keyVersion !== version || !result.useForCloudChats)) throw staleKey();
    return result;
  } finally {
    invalidateListInFlight();
  }
}

// Metadata writes are conditional on the vault revision as well as the key
// generation. A refresh or an account switch during a probe cannot retarget it.
async function editMetadata(account: Account, provider: NativeKeyProvider, patch: Partial<ProviderKeySettings>, expected?: string) {
  const rows = await accountRows(account);
  // A scoped Cloud key need not be readable on this computer. Consent binds
  // to the account revision. A local test must also match the local key.
  const enabling = patch.useForCloudChats === true;
  if (enabling && (!expected || cloudNativeKeySlot(rows, provider))) return false;
  const slot = expected && isAdeCloudComputer() ? cloudNativeKeySlot(rows, provider) : null;
  if (slot?.blocked) return false;
  const item = slot?.dedicated ?? rows.find(row => row.kind === "provider_api_key" && row.key === provider && !row.deleted);
  if (!item || !isAccountVaultItemUploaded(item)) return false;
  const name = slot?.metadata ?? metadataKey(provider);
  const meta = rows.find(row => row.kind === "integration" && row.key === name);
  const read = await account.vault.get("all", "integration", slot?.readMetadata ?? name);
  account.checkOwner();
  if (!read.ok) return false;
  const settings = readProviderKeySettings(read.value, item, meta);
  if (enabling && settings.rejectedAt) return false;
  if (!enabling && expected && getApiCredentialSummary(provider)?.keyVersion !== expected) return false;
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
  invalidateListInFlight();
  try {
    const patch = { rejectedAt: reason ? new Date().toISOString() : null, rejectedReason: reason };
    if (credentialId === "default" && getApiKeyProvenance(provider).source === "account") {
      const account = providerKeyAccount();
      await refresh(account);
      if (!await editMetadata(account, provider, patch, expectedKeyVersion)) return false;
    }
    const current = getApiCredentialSummary(provider, credentialId);
    if (!updateLocalKeySettings(provider, credentialId, expectedKeyVersion, {
      useWhenSignedOut: current?.useWhenSignedOut !== false, useForCloudChats: current?.useForCloudChats === true, ...patch,
    })) return false;
    invalidateListInFlight();
    notifyProviderLoginsChanged();
    return true;
  } finally {
    invalidateListInFlight();
  }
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
