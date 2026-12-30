// Every DAEX project on a machine shares OpenCode's native credential store.
// A new login activates itself. Merely looking at accounts must never connect,
// switch or remove a login, even if an older machine synced a cloud profile.
import type { OpenCodeClient } from "@opencode/client";
import { BRAND } from "../../../shared/brand";
import { isOpenCodeHouseProvider } from "../../../shared/opencodeProviders";
import { scrubString } from "../../../shared/sentry/scrub";
import type {
  OpenCodeAccount,
  OpenCodeAccountActionResult,
  OpenCodeAccountKind,
  OpenCodeAccountsResult,
  OpenCodeCloudConnectResult,
} from "../../../shared/types/config";
import { listStoredProviders, peekDefaultApiCredentialPresent } from "../ai/apiKeyStore";
import { openCodeAccountBlockers, reserveOpenCodeAccountChange } from "./openCodeAccountGuard";
import { isHiddenGoogleAddonOAuth, mapOpenCodeIntegrationAuthMethods, openCodeMethodFormAnswer } from "./openCodeAuthMethods";
import { acquireAuthLease, credentialsChanged, hasProjectProviderKey, type OpenCodeAuthDeps } from "./openCodeAuthService";
import { openCodeCloudReadiness } from "./openCodeCloudReadiness";
import {
  bumpOpenCodeCredentialsGeneration,
  readOpenCodeCredentials,
  removeOpenCodeCredentialHere,
  type OpenCodeCredentialSummary,
} from "./openCodeCredentials";
import { lastOpenCodeDiscoveredLocalModels, probeOpenCodeProviderInventory } from "./openCodeInventory";
import { waitForOpenCodeCatalog } from "./openCodeServer";

const MAX_LABEL_LENGTH = 80;

function probeInventoryInBackground(deps: OpenCodeAuthDeps, providerId: string): void {
  void probeOpenCodeProviderInventory({
    projectRoot: deps.projectRoot,
    projectConfig: deps.projectConfig,
    logger: deps.logger,
    force: true,
    discoveredLocalModels: lastOpenCodeDiscoveredLocalModels(),
  }).catch(() => {
    deps.logger.warn("opencode.accounts_post_change_probe_failed", { providerId });
  });
}

function accountKind(type: OpenCodeCredentialSummary["type"]): OpenCodeAccountKind {
  if (type === "oauth") return "subscription";
  if (type === "key") return "api_key";
  if (type === "external") return "cloud";
  return "unknown";
}

function isLegacyConsoleLogin(row: OpenCodeCredentialSummary): boolean {
  return row.type === "oauth" && isOpenCodeHouseProvider(row.integrationId.toLowerCase());
}

function canSelect(row: OpenCodeCredentialSummary): boolean {
  if (!row.type || row.methodId === "daex-removed") return false;
  if (isOpenCodeHouseProvider(row.integrationId.toLowerCase())) return false;
  return !isHiddenGoogleAddonOAuth(row.integrationId, { type: row.type, id: row.methodId });
}

function toAccount(credential: OpenCodeCredentialSummary, active: boolean): OpenCodeAccount {
  const account: OpenCodeAccount = {
    id: credential.id,
    providerId: credential.integrationId,
    label: scrubString(credential.label),
    kind: accountKind(credential.type),
    active,
    updatedAt: credential.updatedAt,
  };
  if (credential.type === "external" && credential.methodId) {
    // An external integration can supply arbitrary metadata. Only send public
    // machine-login selectors across IPC, never the entire plugin record.
    const details: Record<string, string> = {};
    for (const key of ["project", "location", "profile", "region", "subscription", "tenant"]) {
      const value = credential.externalDetails[key];
      if (value) details[key] = scrubString(value);
    }
    account.cloud = {
      methodId: credential.methodId,
      details,
      readiness: openCodeCloudReadiness(credential.methodId, details),
      synced: false,
    };
  }
  return account;
}

export async function listOpenCodeAccounts(
  deps: OpenCodeAuthDeps,
  args: { providerId?: string | null } = {},
): Promise<OpenCodeAccountsResult> {
  const providerId = args.providerId?.trim() || undefined;
  const accounts: OpenCodeAccount[] = [];
  const legacy = new Set<string>();
  const inUse = new Set<string>();
  for (const row of readOpenCodeCredentials()) {
    if (providerId && row.integrationId !== providerId) continue;
    if (isOpenCodeHouseProvider(row.integrationId.toLowerCase())) {
      if (row.type === "oauth") legacy.add(row.integrationId);
      continue;
    }
    // OpenCode orders marked-active first, then newest (including old stores
    // with no marker). Hiding an unusable login must not promote its backup.
    if (canSelect(row)) accounts.push(toAccount(row, !inUse.has(row.integrationId)));
    inUse.add(row.integrationId);
  }
  const blockers = openCodeAccountBlockers(deps, providerId);
  return {
    accounts,
    ...(blockers.length ? { blockers } : {}),
    ...(legacy.size ? { legacyHouseOAuthProviderIds: [...legacy] } : {}),
  };
}

function providerCredentials(providerId: string): OpenCodeCredentialSummary[] {
  return readOpenCodeCredentials().filter((row) => row.integrationId === providerId);
}

async function withCredentialClient(
  deps: OpenCodeAuthDeps,
  providerId: string,
  affectsPayer: boolean,
  run: (client: OpenCodeClient, recheck: () => OpenCodeAccountActionResult | null) => Promise<OpenCodeCloudConnectResult>,
): Promise<OpenCodeCloudConnectResult> {
  const reservation = reserveOpenCodeAccountChange(deps, providerId, affectsPayer);
  if (!reservation.ok) return reservation;
  try {
    const lease = await acquireAuthLease(deps);
    try {
      return await run(lease.client, reservation.recheck);
    } finally {
      lease.release();
    }
  } catch {
    return { ok: false, error: "OpenCode could not update this account. Check the account list and try again." };
  } finally {
    reservation.release();
  }
}

type AccountChange = { action: "activate" | "remove" } | { action: "rename"; label: string };

async function changeAccount(
  deps: OpenCodeAuthDeps,
  id: string,
  change: AccountChange,
): Promise<OpenCodeAccountActionResult> {
  const rows = readOpenCodeCredentials();
  const credential = rows.find((row) => row.id === id);
  if (!credential) return change.action === "remove"
    ? { ok: true }
    : { ok: false, error: "That account is no longer on this computer." };
  if (!canSelect(credential) && change.action !== "remove") {
    return { ok: false, error: isLegacyConsoleLogin(credential)
      ? "Add an OpenCode Console key to use this provider."
      : `This sign-in cannot be used in ${BRAND.NAME}.` };
  }
  const providerId = credential.integrationId;
  const legacy = isLegacyConsoleLogin(credential);
  const active = legacy ? undefined : rows.find((row) => row.integrationId === providerId);
  if (change.action === "activate" && credential.active && active?.id === id) return { ok: true };
  if (change.action === "rename" && credential.label === change.label) return { ok: true };
  const affectsPayer = change.action === "activate"
    || (change.action === "remove" && active?.id === id);

  return await withCredentialClient(deps, providerId, affectsPayer, async (client, recheck) => {
    const blocked = recheck();
    if (blocked) return blocked;
    const current = providerCredentials(providerId);
    if ((!legacy && current[0]?.id !== active?.id) || !current.some((row) => row.id === id && isLegacyConsoleLogin(row) === legacy)) {
      return { ok: false, error: "OpenCode accounts changed. Refresh the account list and try again." };
    }
    if (change.action === "rename") {
      // On older stores, renaming a backup would make it the newest row.
      if (active && !active.active && active.id !== id) {
        return { ok: false, error: "Choose the account to use before renaming another login." };
      }
      await client.credential.update({ credentialID: id, label: change.label });
      bumpOpenCodeCredentialsGeneration();
      return { ok: true };
    }
    if (change.action === "activate") {
      await client.credential.activate({ credentialID: id });
    } else {
      if (affectsPayer && current.length > 1) {
        return { ok: false, error: "Choose another account to use before removing the active one." };
      }
      if (affectsPayer && hasProjectProviderKey(deps, providerId)) {
        return { ok: false, error: "Removing this login would switch billing to the project’s API key. Remove that key first." };
      }
      if (affectsPayer) {
        let hasDefault = peekDefaultApiCredentialPresent(providerId);
        if (hasDefault === null) {
          // An explicit removal can load the same store as the server config.
          // A locked store can also return an empty list, so check again.
          listStoredProviders();
          hasDefault = peekDefaultApiCredentialPresent(providerId);
        }
        if (hasDefault === null) {
          return { ok: false, error: "Could not check for a stored API key. Unlock the key store and try again." };
        }
        if (hasDefault) {
          return { ok: false, error: "Removing this login would switch billing to a stored key. Disconnect the provider to remove both." };
        }
      }
      await removeOpenCodeCredentialHere(client, id);
    }
    if (affectsPayer) credentialsChanged(providerId);
    else bumpOpenCodeCredentialsGeneration();
    probeInventoryInBackground(deps, providerId);
    return { ok: true };
  });
}

export async function activateOpenCodeAccount(
  deps: OpenCodeAuthDeps,
  args: { id: string },
): Promise<OpenCodeAccountActionResult> {
  return await changeAccount(deps, args.id, { action: "activate" });
}

export async function renameOpenCodeAccount(
  deps: OpenCodeAuthDeps,
  args: { id: string; label: string },
): Promise<OpenCodeAccountActionResult> {
  const label = args.label.trim().slice(0, MAX_LABEL_LENGTH);
  if (!label) return { ok: false, error: "Give the account a name." };
  return await changeAccount(deps, args.id, { action: "rename", label });
}

export async function removeOpenCodeAccount(
  deps: OpenCodeAuthDeps,
  args: { id: string },
): Promise<OpenCodeAccountActionResult> {
  return await changeAccount(deps, args.id, { action: "remove" });
}

/** Choose an existing machine login (e.g. gcloud, AWS or Claude Agent) here only. */
export async function connectOpenCodeCloudLogin(
  deps: OpenCodeAuthDeps,
  args: { providerId: string; methodIndex: number; inputs?: Record<string, string>; label?: string },
): Promise<OpenCodeCloudConnectResult> {
  const providerId = args.providerId.trim();
  if (!providerId) return { ok: false, error: "Provider ID is required." };
  if (isOpenCodeHouseProvider(providerId.toLowerCase().replace(/^daex-retired-/, ""))) {
    return { ok: false, error: "Add an OpenCode Console key to use this provider." };
  }
  const label = args.label?.trim().slice(0, MAX_LABEL_LENGTH);
  return await withCredentialClient(deps, providerId, true, async (client, recheck) => {
    const location = { directory: deps.projectRoot };
    await waitForOpenCodeCatalog(client, location);
    const listed = await client.integration.list({ location });
    const integration = listed.data.find((entry) => entry.id === providerId);
    const selected = integration && mapOpenCodeIntegrationAuthMethods(integration)[args.methodIndex];
    if (!selected || selected.source.type !== "external" || selected.method.type !== "cloud") {
      return { ok: false, error: "That sign-in method is no longer offered by OpenCode. Reopen the provider and try again." };
    }
    const answer = openCodeMethodFormAnswer(selected.source, args.inputs);
    const blocked = recheck();
    if (blocked) return blocked;
    await client.integration.connect.external({
      integrationID: providerId,
      methodID: selected.source.id,
      location,
      ...(answer ? { answer } : {}),
      ...(label ? { label } : {}),
    });
    credentialsChanged(providerId);
    probeInventoryInBackground(deps, providerId);
    const created = providerCredentials(providerId)[0];
    return { ok: true, ...(created?.methodId === selected.source.id ? { accountId: created.id } : {}) };
  });
}
