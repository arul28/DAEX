import type { McpLaunchScope } from "../../../shared/mcpRegistry";
import type { BotId } from "../../../shared/types/bots";
import { readAccountSettingsLookup } from "../account/accountSettingsCacheFile";
import { readCachedMcpRegistry, readScoutProjectScope } from "./mcpRegistryCache";

/** Resolve the same project, alias and machine choices for launch, OAuth and
 * reloading bridges. A hosted Scout's working folder is not its project. */
export function readScopedMcpRegistry(args: {
  adeHome: string;
  projectRoot: string | null;
  isPersonalChat?: boolean;
  scoutBotId?: BotId | null;
}) {
  const cache = readAccountSettingsLookup(args.adeHome);
  const scoutScope = args.scoutBotId ? readScoutProjectScope(args.adeHome, args.scoutBotId, cache) : null;
  const context = readCachedMcpRegistry(args.adeHome, scoutScope ? null : args.projectRoot, null, cache);
  const { cached } = context;
  const launchScope: McpLaunchScope = {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    keptSeparate: context.keptSeparate,
    projectAccess: scoutScope ? scoutScope.projectAccess : context.projectAccess,
    projectKeys: scoutScope ? scoutScope.projectKeys : (context.projectKeys ?? []),
    isPersonalChat: scoutScope ? scoutScope.isPersonalChat : args.isPersonalChat === true,
  };
  const off = cached
    ? (scoutScope ? { machine: cached.off.machine, project: scoutScope.projectOff } : cached.off)
    : null;
  return { cached, launchScope, off, accountUserId: cache?.accountUserId ?? null };
}
