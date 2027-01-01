/**
 * The account vault items ADE Cloud keeps, and the part of the vault a brain
 * opens with no project (`accountVault.call`): desktop main's ADE Cloud code in
 * a window with no project on this computer (registerCloudIpc.ts). Any other
 * item still needs a project's `account_vault`, apart from MCP server
 * credentials, the Linear and Jira connections of a repository, which
 * Settings changes with no copy of the project here
 * (`integrations/accountProjectConnections.ts`), and the native provider keys
 * (`ai/accountProviderKeys.ts`).
 *
 * ADE Cloud items use scope `all` and kind `integration`.
 */
import { MCP_SECRET_VAULT_KIND, isValidMcpFieldName, isValidMcpRegistrationSlot } from "../../../shared/mcpRegistry";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { CLOUD_KEY_API_STORE_KIND, CLOUD_SIGN_INS, cloudSignInVaultKey } from "../../../shared/cloudSignIns";
import { isRecord } from "../../../shared/guards";
import { ACCOUNT_VAULT_PROVIDER_KEYS_LIST } from "../../../shared/types/accountVault";
import { providerKeyMetadataKey, type NativeKeyProvider } from "../../../shared/types/apiCredentials";
import { CLOUD_VAULT_KIND } from "./cloudAccess";
import { CLOUD_ALWAYS_ALLOW_VAULT_KEY } from "./cloudAlwaysAllow";
import { BRAND } from "../../../shared/brand";
import { isSharedRepositoryKey } from "../account/integrationCredentialStorage";
import { LINEAR_ACCOUNT_VAULT_KEY, LINEAR_ACCOUNT_VAULT_KIND } from "../cto/linearAccountSync";
import { JIRA_ACCOUNT_VAULT_KEY, JIRA_ACCOUNT_VAULT_KIND } from "../jira/jiraCredentialService";

/** What desktop main writes itself: the always-allow rules. */
const DESKTOP_ITEMS: ReadonlySet<string> = new Set([
  CLOUD_ALWAYS_ALLOW_VAULT_KEY,
]);

/** The sign-ins a new machine starts with: desktop main only reads them; the brain saves them. */
const SIGN_IN_ITEMS: ReadonlySet<string> = new Set(CLOUD_SIGN_INS.map((spec) => cloudSignInVaultKey(spec.id)));

function allows(action: string, [scope, kind, key]: unknown[]): boolean {
  if (scope !== ACCOUNT_SCOPE_ALL || kind !== CLOUD_VAULT_KIND || typeof key !== "string") return false;
  if (DESKTOP_ITEMS.has(key)) return action === "get" || action === "set" || action === "remove";
  return action === "get" && SIGN_IN_ITEMS.has(key);
}

function isMcpRegistryItem(scope: unknown, kind: unknown, key: unknown): boolean {
  if (scope !== ACCOUNT_SCOPE_ALL || kind !== MCP_SECRET_VAULT_KIND || typeof key !== "string") return false;
  const [prefix, server, field, name, extra] = key.split("/");
  return prefix === "mcp" && extra === undefined && isValidMcpRegistrationSlot(server ?? "")
    && ((field === "oauth" && (name === "token" || name === "required"))
      || ((field === "env" || field === "header") && isValidMcpFieldName(name ?? "")));
}

function isProjectConnection(scope: unknown, kind: unknown, key: unknown): boolean {
  return typeof scope === "string" && isSharedRepositoryKey(scope)
    && ((kind === LINEAR_ACCOUNT_VAULT_KIND && key === LINEAR_ACCOUNT_VAULT_KEY) || (kind === JIRA_ACCOUNT_VAULT_KIND && key === JIRA_ACCOUNT_VAULT_KEY));
}

/** The native provider keys Settings manages, their separate Cloud copies, and the description of each. */
const NATIVE_KEYS: readonly NativeKeyProvider[] = ["anthropic", "openai", "antigravity-gemini", "copilot", "xai"];
const PERSONAL_KEY_ITEMS: ReadonlySet<string> = new Set(NATIVE_KEYS);
const CLOUD_KEY_ITEMS: ReadonlySet<string> = new Set(NATIVE_KEYS.map((key) => `${key}#ade-cloud`));
const KEY_DESCRIPTION_ITEMS: ReadonlySet<string> = new Set([...PERSONAL_KEY_ITEMS, ...CLOUD_KEY_ITEMS].map(providerKeyMetadataKey));
/** The older Cloud copies of these keys: a key change removes them and never reads them. */
const OLD_CLOUD_KEY_ITEMS: ReadonlySet<string> = new Set((["codex", "antigravity", "copilot", "grok"] as const).map(cloudSignInVaultKey));

function isPersonalKey(scope: unknown, kind: unknown, key: unknown): boolean {
  return scope === ACCOUNT_SCOPE_ALL && kind === CLOUD_KEY_API_STORE_KIND && typeof key === "string" && PERSONAL_KEY_ITEMS.has(key);
}

function isProviderKeyItem(scope: unknown, kind: unknown, key: unknown): boolean {
  if (scope !== ACCOUNT_SCOPE_ALL || typeof key !== "string") return false;
  if (kind === CLOUD_KEY_API_STORE_KIND) return PERSONAL_KEY_ITEMS.has(key) || CLOUD_KEY_ITEMS.has(key);
  return kind === CLOUD_VAULT_KIND && (KEY_DESCRIPTION_ITEMS.has(key) || OLD_CLOUD_KEY_ITEMS.has(key));
}

function allowsProviderKey(action: "get" | "set" | "remove", args: unknown[]): boolean {
  const [scope, kind, key] = args;
  if (!isProviderKeyItem(scope, kind, key)) return false;
  const old = kind === CLOUD_VAULT_KIND && OLD_CLOUD_KEY_ITEMS.has(key as string);
  // A separate Cloud key is written here, never read back.
  if (action === "get") return !old && (kind !== CLOUD_KEY_API_STORE_KIND || isPersonalKey(scope, kind, key));
  if (action === "set" && old) return false;
  return namesAccount(args[action === "set" ? 4 : 3]);
}

/** A provider key change must name the account it is for: the brain refuses another one. */
function namesAccount(options: unknown): boolean {
  return isRecord(options) && typeof options.expectedAccountUserId === "string" && options.expectedAccountUserId.trim() !== "";
}

/** The projectless desktop vault, limited to the settings surfaces that use it. */
export function desktopMachineVaultService(service: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!service) return null;
  const only = (action: "get" | "set" | "remove") => (...args: unknown[]): unknown => {
    if (!allows(action, args) && !isMcpRegistryItem(args[0], args[1], args[2]) && !isProjectConnection(args[0], args[1], args[2])
      && !allowsProviderKey(action, args)) {
      throw new Error(`With no project, account_vault.${action} reaches only the ${BRAND.CLOUD_NAME} items Settings uses, MCP server credentials, native provider keys, and a repository's Linear and Jira connections.`);
    }
    return (service[action] as (...callArgs: unknown[]) => unknown)(...args);
  };
  return {
    get: only("get"),
    set: only("set"),
    remove: only("remove"),
    // MCP renewal confirms the refresh owner against a fresh vault. Sync
    // returns only its status and keeps the read and write filters below.
    sync: service.sync,
    setWhere: (items: unknown, change: unknown, options?: unknown) => {
      if (!Array.isArray(items) || !items.length) {
        throw new Error("Choose at least one MCP server credential or provider key.");
      }
      for (const item of items) {
        const record = item && typeof item === "object" ? item as Record<string, unknown> : null;
        if (!record || (!isMcpRegistryItem(record.scope, record.kind, record.key) && !isPersonalKey(record.scope, record.kind, record.key))) {
          throw new Error("With no project, account_vault.setWhere reaches only MCP server credentials and native provider keys.");
        }
        if (isPersonalKey(record.scope, record.kind, record.key) && !namesAccount(options)) {
          throw new Error("A provider key change must name its account.");
        }
      }
      return (service.setWhere as (...callArgs: unknown[]) => unknown)(items, change, options);
    },
    list: (scope?: unknown) => {
      const list = service.list as (scope: string) => Array<{ scope: string; kind: string; key: string }>;
      if (scope === ACCOUNT_VAULT_PROVIDER_KEYS_LIST) {
        return list(ACCOUNT_SCOPE_ALL).filter((item) => isProviderKeyItem(item.scope, item.kind, item.key));
      }
      if (typeof scope !== "string" || (scope !== ACCOUNT_SCOPE_ALL && !isSharedRepositoryKey(scope))) {
        throw new Error("Choose the account scope to list MCP server credentials, or a repository to list its connections.");
      }
      return list(scope).filter((item) => isMcpRegistryItem(item.scope, item.kind, item.key) || isProjectConnection(item.scope, item.kind, item.key));
    },
  };
}
