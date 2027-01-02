/**
 * The MCP registry as this computer last saved it, read off the account
 * settings cache: the one copy both a chat launch and Settings > Integrations > MCP servers
 * read, so the two can never disagree about which servers are on here.
 */

import path from "node:path";

import { ACCOUNT_SCOPE_ALL, accountDeviceSettingKey, accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { botSettingKey } from "../../../shared/botRegistry";
import {
  MCP_OFF_SETTING_KEY,
  MCP_SERVERS_SETTING_KEY,
  normalizeMcpOffList,
  normalizeMcpRegistry,
} from "../../../shared/mcpRegistry";
import { readMcpProjectAccess, type McpProjectAccess } from "../../../shared/mcpProjectAccess";
import { deriveProjectId } from "../projects/projectHome";
import { normalizeLocalProjectKey } from "../../../shared/whereScope";
import type { BotId } from "../../../shared/types/bots";
import type { McpRegistryContext } from "../../../shared/types/mcpRegistry";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { readAccountSettingsLookup } from "../account/accountSettingsCacheFile";
import { liveAccountProjectsOnThisComputer, repositoryKeysOnThisComputer } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import { readGitOriginUrl } from "../projects/recentProjectSummary";
import type { RepositoryKeys } from "../../../shared/repositoryAliases";
import { readMachineIdFile } from "../../../../../ade-cli/src/services/sync/machineIdFile";
import { readRelayMachineKey } from "../../../../../ade-cli/src/services/sync/syncCloudRelayStore";

/**
 * This computer's sync device id, or null when it has none yet.
 *
 * A read and nothing else: `getOrCreateLocalAccountMachineIdentity` would mint
 * an id for a computer that has none, which reading a list must never do.
 */
export function readLocalDeviceId(adeHome: string): string | null {
  return readMachineIdFile(path.join(adeHome, "secrets", "sync-device-id"));
}

/**
 * This computer's account directory machine key, read-only from its memoized
 * relay identity file (with `.bak` fallback, never mints a new identity).
 */
export function readLocalMachineKey(adeHome: string): string | null {
  return readRelayMachineKey(path.join(adeHome, "secrets"));
}

/**
 * The addresses of a project whose checkout is on another computer. That
 * computer proved them; this one has no checkout, so it never asked GitHub and
 * `repositoryKeysOnThisComputer` knows only the origin's own address. The
 * account's list names the current one, where that computer saves the list.
 */
function repositoryKeysOfRemoteCheckout(own: string, accountUserId: string | null): Pick<RepositoryKeys, "read" | "write" | "unproven"> {
  const keys = repositoryKeysOnThisComputer(own, accountUserId);
  if (keys.aliasesKnown) return keys;
  const project = liveAccountProjectsOnThisComputer(accountUserId)?.find((row) => row.aliases.includes(own));
  if (!project) return keys;
  const read = [...new Set([project.repoKey, own])];
  return { write: project.repoKey, read, unproven: project.aliases.filter((alias) => !read.includes(alias)) };
}

/**
 * Where this computer and this project file their "switched off here" lists,
 * and the servers and both lists as the settings cache holds them. `cached` is
 * null when there is no cache to read. `remoteOrigin` names a project whose
 * checkout is on another computer, for a page that shows it: no folder is read,
 * and a launch never passes it.
 */
export function readCachedMcpRegistry(
  adeHome: string,
  projectRoot: string | null,
  remoteOrigin: string | null = null,
  cache = readAccountSettingsLookup(adeHome),
): McpRegistryContext {
  const deviceOffKey = accountDeviceSettingKey(readLocalDeviceId(adeHome), MCP_OFF_SETTING_KEY);
  const machineKey = readLocalMachineKey(adeHome);
  const isCloud = isAdeCloudComputer();
  const own = accountRepoScopeKey(projectRoot ? readGitOriginUrl(projectRoot) : remoteOrigin);
  // The repository's keys: the list is saved to its current address and read
  // from every address this computer proved, the first holding one winning,
  // so a rename keeps the servers switched off here.
  const keysOf = projectRoot ? repositoryKeysOnThisComputer : repositoryKeysOfRemoteCheckout;
  const keys = own ? keysOf(own, cache?.accountUserId ?? null) : null;
  const localKey = !own && projectRoot ? normalizeLocalProjectKey(projectRoot) : null;
  // Match the directory's computer + checkout identity first. Older local
  // scopes stored only the path and still need to work on this computer.
  const checkoutKey = localKey && machineKey && projectRoot
    ? `local:${machineKey}:${deriveProjectId(projectRoot)}`.toLowerCase()
    : null;
  // Only proved repository addresses (`keys.read`) may grant access under a
  // project scope. Unproved aliases (`keys.unproven`) can belong to a former
  // owner of a renamed URL and are only used below for off-lists (which narrow
  // access, never grant it).
  const projectKeys = keys
    ? [...new Set(keys.read.map((k) => k.trim().toLowerCase()).filter(Boolean))]
    : own
      ? [own.trim().toLowerCase()]
      : localKey
        ? (checkoutKey ? [checkoutKey, localKey] : [localKey])
        : [];
  const projectOff = (): unknown => {
    // An off-list only switches servers off, so the project's addresses this
    // computer has not proved count too, after the proved ones.
    for (const scope of [...(keys?.read ?? []), ...(keys?.unproven ?? [])]) {
      const value = cache?.get(scope, MCP_OFF_SETTING_KEY);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  return {
    deviceOffKey,
    machineKey,
    isCloud,
    repoScope: keys?.write ?? own ?? null,
    projectKeys,
    unprovenProjectKeys: keys?.unproven?.slice(),
    projectAccess: cache ? readMcpProjectAccess(cache.get, projectKeys, keys?.unproven) : undefined,
    cached: cache ? {
      servers: normalizeMcpRegistry(cache.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY)),
      off: {
        machine: deviceOffKey ? normalizeMcpOffList(cache.get(ACCOUNT_SCOPE_ALL, deviceOffKey)) : [],
        project: keys ? normalizeMcpOffList(projectOff()) : [],
      },
    } : null,
  };
}

/**
 * The project side of a scout's MCP servers, from its account note: the scouts
 * space has no checkout to read it from. No project (or a local-only note with
 * no proved repository key): "Personal chats & Scouts", still honoring any
 * project off-list found under the note's addresses. Unproved `addresses` narrow
 * access via off-lists only and never enter `projectKeys`. Who may write a
 * scout's project note is intentionally not restricted because a scout may
 * already work across other projects of its person.
 */
export function readScoutProjectScope(
  adeHome: string,
  scoutBotId: BotId,
  cache = readAccountSettingsLookup(adeHome),
): {
  projectAccess?: McpProjectAccess;
  isPersonalChat: boolean;
  projectKeys: string[];
  projectOff: string[];
} {
  const raw = cache ? cache.get(ACCOUNT_SCOPE_ALL, botSettingKey("project", scoutBotId)) : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { isPersonalChat: true, projectKeys: [], projectOff: [] };
  }
  const project = raw as { origin?: unknown; addresses?: unknown };
  const origin = typeof project.origin === "string" && project.origin.trim() ? project.origin.trim() : null;
  const addresses = Array.isArray(project.addresses)
    ? project.addresses.filter((a): a is string => typeof a === "string" && a.trim().toLowerCase().startsWith("repo:")).map((a) => a.trim().toLowerCase())
    : [];
  const own = origin ? accountRepoScopeKey(origin) : null;
  const keys = own ? repositoryKeysOnThisComputer(own, cache?.accountUserId ?? null) : null;
  const projectKeys = [...new Set(
    (keys ? keys.read : own ? [own] : []).map((k) => k.trim().toLowerCase()).filter(Boolean),
  )];
  const offScopes = [...new Set([...(keys?.read ?? []), ...(keys?.unproven ?? []), ...(own ? [own] : []), ...addresses])];
  let projectOff: string[] = [];
  if (cache) {
    for (const scope of offScopes) {
      const value = cache.get(scope, MCP_OFF_SETTING_KEY);
      if (value !== undefined) {
        projectOff = normalizeMcpOffList(value);
        break;
      }
    }
  }
  if (projectKeys.length === 0) {
    return { isPersonalChat: true, projectKeys: [], projectOff };
  }
  const projectAccess = cache
    ? readMcpProjectAccess(cache.get, projectKeys, offScopes.filter((key) => !projectKeys.includes(key)))
    : undefined;
  return { isPersonalChat: false, projectKeys, projectOff, projectAccess };
}
