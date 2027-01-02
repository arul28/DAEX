import type { TerminalSessionSummary } from "./types/sessions";
import { isCloudClaudeAccountId } from "./cloudClaude";
import { isCloudKeyVersion } from "../../../account-directory/src/cloud/contract";
import { openCodeConsoleModelSource } from "./apiConnections";
import { isCopilotGithubUserId } from "./types/copilotAccounts";
import { parseOpenCodeSelection, type ConnectionSelection } from "./connectionPreferences";
import { decodeConnectionRoute, isConnectionRoute, isOpenCodeConnectionModel, savedOpenCodeConnection } from "./connectionRoute";

/** A saved CLI can name the account key, never the key itself or a device's private credential id. */
export type CliSessionRoute = {
  /** Keep an explicit Google or GitHub login through Cloud restore. */
  disableAutomaticApiKey?: true;
  /** GitHub account of a Copilot CLI. The ID is the same on every computer. */
  githubUserId?: number;
  openCodeSelection?: ConnectionSelection;
  connectionKeyVersion?: string;
  /** Raw direct model, or the full OpenCode registry ID including the provider. */
  model?: string;
  credentialId?: "default";
  /** Claude or Codex account key. Cloud reserves connectionKeyVersion for OpenCode. */
  nativeKeyVersion?: string;
  presetId?: string;
  /** An added Claude account (`cloudClaude.ts`): every Cloud computer has it under this id. */
  claudeAccount?: string;
  requiresLocalKey?: true;
  inheritedUnattended?: true;
};

/** Also used at the account boundary. An unrepresentable selection must not turn into a default login. */
export function readCliSessionRoute(value: unknown): CliSessionRoute {
  const route: CliSessionRoute = {};
  if (value == null) return route;
  if (typeof value !== "object" || Array.isArray(value)) return { requiresLocalKey: true };
  const record = value as Record<string, unknown>;
  if (record.inheritedUnattended === true) route.inheritedUnattended = true;
  if (record.githubUserId !== undefined) {
    if (!isCopilotGithubUserId(record.githubUserId) || record.requiresLocalKey || record.credentialId || record.presetId
      || record.instanceId || record.nativeKeyVersion !== undefined || record.connectionKeyVersion !== undefined
      || record.cloudKeyVersion !== undefined || record.openCodeSelection !== undefined) return { ...route, requiresLocalKey: true };
    return {
      ...route, githubUserId: record.githubUserId,
      ...(record.disableAutomaticApiKey === true ? { disableAutomaticApiKey: true } : {}),
    };
  }
  if (record.nativeKeyVersion !== undefined) {
    if (!isCloudKeyVersion(record.nativeKeyVersion) || record.credentialId !== "default"
      || record.requiresLocalKey || record.disableAutomaticApiKey || record.presetId != null || record.instanceId != null
      || record.openCodeSelection !== undefined || record.connectionKeyVersion !== undefined || record.cloudKeyVersion !== undefined
      || record.routeHomeId != null || record.presetSnapshot != null || record.keyVersion !== undefined
      || (typeof record.model === "string" && isOpenCodeConnectionModel(record.model))) return { ...route, requiresLocalKey: true };
    return { ...route, credentialId: "default", nativeKeyVersion: record.nativeKeyVersion };
  }
  if (record.disableAutomaticApiKey === true) {
    if (record.requiresLocalKey || record.credentialId || record.presetId || record.instanceId
      || record.connectionKeyVersion !== undefined || record.openCodeSelection !== undefined) {
      return { ...route, requiresLocalKey: true };
    }
    return { ...route, disableAutomaticApiKey: true };
  }
  if (record.openCodeSelection !== undefined) {
    const choice = parseOpenCodeSelection(record.openCodeSelection);
    if (!choice?.id.startsWith("api:") || !choice.keyVersion || choice.keyVersion !== record.connectionKeyVersion
      || record.requiresLocalKey || record.credentialId || record.presetId || record.instanceId || record.cloudKeyVersion
      || typeof record.model !== "string" || record.model.length > 300
      || openCodeConsoleModelSource(record.model) !== choice.source) return { ...route, requiresLocalKey: true };
    return { ...route, openCodeSelection: choice, connectionKeyVersion: choice.keyVersion, model: record.model };
  }
  if (typeof record.presetId === "string" && isConnectionRoute(record.presetId)) {
    const direct = decodeConnectionRoute(record.presetId);
    if (!direct || direct.harness === "copilot" || record.requiresLocalKey || record.credentialId || record.instanceId
      || record.connectionKeyVersion !== undefined || record.cloudKeyVersion !== undefined
      || (record.model != null && record.model !== direct.model)) return { ...route, requiresLocalKey: true };
    return { ...route, presetId: record.presetId, model: direct.model };
  }
  // OpenCode CLI has no Cloud conversation capsule. The screen copy must
  // retain the entire provider/model and revision for its fresh launch.
  const model = typeof record.model === "string" ? record.model : "";
  const version = record.connectionKeyVersion;
  if (version !== undefined || isOpenCodeConnectionModel(model)) {
    const pin = savedOpenCodeConnection(model, version);
    if (!pin || record.requiresLocalKey || record.credentialId || record.presetId || record.instanceId
      || record.cloudKeyVersion !== undefined) return { ...route, requiresLocalKey: true };
    return { ...route, model, connectionKeyVersion: pin.connectionKeyVersion };
  }
  if (record.requiresLocalKey || (record.presetId && record.credentialId)) route.requiresLocalKey = true;
  else if (record.credentialId === "default") route.credentialId = "default";
  else if (record.credentialId) route.requiresLocalKey = true;
  else if (record.presetId) {
    if (typeof record.presetId === "string" && record.presetId.length <= 1_024 && /^[^\s\p{C}]+$/u.test(record.presetId)) {
      route.presetId = record.presetId;
    } else route.requiresLocalKey = true;
  } else {
    const claudeAccount = record.claudeAccount ?? record.instanceId;
    if (isCloudClaudeAccountId(claudeAccount)) route.claudeAccount = claudeAccount;
  }
  return route;
}

export function cliSessionRoute(row: TerminalSessionSummary): CliSessionRoute {
  const metadata = row.resumeMetadata;
  const launch = metadata?.launch;
  if (metadata?.openCodeSelection !== undefined && (metadata.openCodeSelection === null
    || (launch?.openCodeSelection !== undefined && (launch.openCodeSelection?.id !== metadata.openCodeSelection.id
      || launch.openCodeSelection?.source !== metadata.openCodeSelection.source
      || launch.openCodeSelection?.keyVersion !== metadata.openCodeSelection.keyVersion)))) return { requiresLocalKey: true };
  if (launch?.connectionKeyVersion !== undefined && metadata?.connectionKeyVersion !== undefined
    && launch.connectionKeyVersion !== metadata.connectionKeyVersion) return { requiresLocalKey: true };
  const presets = [metadata?.presetId, launch?.presetId, row.presetId];
  const direct = presets.find(isConnectionRoute);
  if (direct && (presets.some(id => id && id !== direct)
    || (metadata?.provider && metadata.provider !== decodeConnectionRoute(direct)?.harness))) return { requiresLocalKey: true };
  const connectionKeyVersion = metadata?.connectionKeyVersion ?? launch?.connectionKeyVersion;
  if (connectionKeyVersion !== undefined && (metadata?.provider === "codex" || metadata?.provider === "claude" || metadata?.provider === "grok")) {
    // The screen and the capsule must describe the same original key. Do
    // not repair inconsistent mirrors from whichever field happens to win.
    if ((row.toolType !== metadata.provider && row.toolType !== `${metadata.provider}-orchestrated`)
      || [row, metadata, launch].some(part => part && (part.instanceId != null || part.presetId != null
        || (part.credentialId != null && part.credentialId !== "default") || "cloudKeyVersion" in part))
      || metadata.openCodeSelection !== undefined || launch?.openCodeSelection !== undefined
      || launch?.routeHomeId || (metadata.credentialId ?? launch?.credentialId) !== "default") return { requiresLocalKey: true };
    return readCliSessionRoute({
      credentialId: "default", nativeKeyVersion: connectionKeyVersion, model: launch?.model,
      inheritedUnattended: metadata.inheritedUnattended || row.inheritedUnattended,
    });
  }
  if ((metadata?.openCodeSelection || launch?.openCodeSelection || connectionKeyVersion !== undefined)
    && (metadata?.provider !== "opencode" || row.instanceId != null)) return { requiresLocalKey: true };
  return readCliSessionRoute({
    model: launch?.model,
    disableAutomaticApiKey: (metadata?.provider === "antigravity" || metadata?.provider === "copilot" || metadata?.provider === "grok") && launch?.disableAutomaticApiKey,
    // A preset stays the route. Its terminal can still run on a GitHub account.
    githubUserId: metadata?.provider === "copilot" && !presets.some(Boolean) ? launch?.githubUserId : undefined,
    instanceId: metadata?.instanceId ?? launch?.instanceId,
    openCodeSelection: metadata?.openCodeSelection ?? launch?.openCodeSelection,
    connectionKeyVersion,
    credentialId: metadata?.credentialId?.trim() || launch?.credentialId?.trim() || row.credentialId?.trim(),
    presetId: direct || metadata?.presetId?.trim() || launch?.presetId?.trim() || row.presetId?.trim(),
    requiresLocalKey: Boolean(launch?.routeHomeId),
    inheritedUnattended: metadata?.inheritedUnattended || row.inheritedUnattended,
  });
}
