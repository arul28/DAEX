/**
 * `mcp_registry.*` on one runtime: an agent reads the person's MCP setup, and
 * proposes a server that the person approves in the agent's own chat.
 *
 * Runs on the machine that runs the chat. The registry list is the account
 * settings row every machine shares (`mcp.servers`), read and written through
 * this runtime's account settings store, the same store the desktop's
 * Settings › Integrations › MCP servers writes through. Secret values go to the account vault
 * through {@link createMcpRegistryService}'s own `setSecret` / `importServer`
 * / `pruneSecrets`, the calls behind that page's IPC handlers. Nothing here
 * returns, logs, or puts a secret value in a card or a transcript.
 */

import path from "node:path";
import { ACCOUNT_SCOPE_ALL } from "../../../shared/accountSettingsScope";
import { ADE_RESERVED_MCP_SERVER_NAMES } from "../../../shared/callerMcpServers";
import { isConnectProviderId, type ConnectProviderId, type IntegrationConnectRequestResult } from "../../../shared/integrationConnect";
import {
  matchMcpCatalogue,
  mcpCatalogueEntry,
  mcpCatalogueSecretValue,
  mcpCatalogueServer,
  type McpCatalogueEntry,
} from "../../../shared/mcpCatalogue";
import {
  MCP_OFF_SETTING_KEY,
  MCP_SECRET_VAULT_KIND,
  MCP_SERVERS_SETTING_KEY,
  MCP_REGISTRY_LABEL_MAX_LENGTH,
  nextUniqueMcpServerName,
  sameMcpServerTarget,
  findSameMcpServer,
  isValidMcpFieldName,
  isValidMcpRegistryName,
  mcpRegistryState,
  mcpServerAllowedOnMachine,
  mcpSecretVaultKey,
  normalizeMcpOffList,
  normalizeMcpRegistry,
  normalizeMcpRegistryServer,
  type McpRegistryServer,
  type McpSecretField,
} from "../../../shared/mcpRegistry";
import {
  MCP_SERVER_COMPUTER_QUESTION_ID,
  MCP_SERVER_PROJECT_QUESTION_ID,
  mcpCardChoices,
  type McpCardAccess,
  MCP_SERVER_APPROVE_QUESTION_ID,
  MCP_SERVER_APPROVE_VALUE,
  MCP_SERVER_DECLINE_VALUE,
  MCP_SERVER_REMOVE_METADATA_KEY,
  MCP_SERVER_REQUEST_METADATA_KEY,
  MCP_SERVER_REQUEST_REASON_MAX_CHARS,
  mcpServerRunsLabel,
  mcpServerRunsLine,
  mcpServerSecretQuestionId,
  type McpRegistryListing,
  type McpServerRequestCard,
  type McpServerRemoveResult,
  type McpServerRequestResult,
  type McpServerRequestSecret,
  type McpServerRequestSource,
} from "../../../shared/mcpServerRequest";
import { DAEX_CLOUD_WHERE_KEY, type WhereScope } from "../../../shared/whereScope";
import {
  DEFAULT_MCP_PROJECT_ACCESS, mcpAccessRow, mcpConnectionId, mcpProjectAccountId, mcpProjectAllowsConnection, mcpServiceKey, readMcpProjectAccess,
} from "../../../shared/mcpProjectAccess";
import { isPendingMcpRegistration, MCP_EDIT_CONFLICT, registerMcpConnection } from "../../../shared/mcpRegistration";
import type { AccountVaultItem, AccountVaultWriteOptions } from "../../../shared/types/accountVault";
import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  cardTimeoutMs,
  cardWasDeclined,
  firstAnswer,
  joinInFlight,
  readCardArgs,
  type CardRequestChatInput,
} from "../chat/chatCardRequest";
import type { McpConfigProvider } from "../../../shared/types/mcpRegistry";
import type { createMcpRegistryService, McpRegistryVault } from "./mcpRegistryService";
import type { ProviderMcpScan } from "./mcpProviderConfigScan";

/** What the agent is told once the server is out. */
const MCP_SERVER_REMOVED_NEXT = "Removed from the person's account. Idle chats drop its tools on the next message. Cursor Cloud requires a new chat.";

const MCP_SERVER_REMOVE_QUESTION_ID = "mcp_server_remove";
const MCP_SERVER_REMOVE_VALUE = "remove";
const MCP_SERVER_KEEP_VALUE = "keep";

/** What the agent is told once the server is in. */
const MCP_SERVER_ADDED_NEXT = "Added. Idle chats load the tools on the next message. Cursor Cloud requires a new chat. If the person needs them now, check mcp_registry.chatStatus.";

/** The account settings calls this module makes. A runtime's `accountSettingsStore` satisfies it. */
export type McpRegistrySettingsStore = {
  get(scope: string, key: string): unknown;
  set(scope: string, key: string, value: unknown, options?: { expectedValue?: unknown }): boolean;
  remove(scope: string, key: string, options?: { expectedValue?: unknown }): boolean;
  /** Pull the account's rows into the local cache. */
  sync?(): Promise<"ready" | "unavailable" | "failed">;
};

/** The account vault calls this module makes. A runtime's `accountVaultStore` satisfies it. */
export type McpRegistryVaultStore = {
  list(scope?: string): Array<{ scope: string; kind: string; key: string; updatedAt: string; refreshOwner: string | null; deleted?: boolean }>;
  get(scope: string, kind: string, key: string): string | null;
  set(scope: string, kind: string, key: string, value: string, options?: AccountVaultWriteOptions): boolean;
  remove(scope: string, kind: string, key: string): boolean;
};

const VAULT_UNAVAILABLE = "This machine has no account vault (it is not signed in to DAEX, or sync is off), so it cannot hold MCP server values.";
const VAULT_REJECTED = "The account vault did not take the change.";

/** The registry service's vault, over a runtime's synchronous account vault store. */
export function mcpRegistryVaultFromStore(getStore: () => McpRegistryVaultStore | null | undefined): McpRegistryVault {
  const unavailable = () => ({ ok: false as const, unavailable: true as const, message: VAULT_UNAVAILABLE });
  const rejected = () => ({ ok: false as const, rejected: true as const, message: VAULT_REJECTED });
  return {
    async list(scope) {
      const store = getStore();
      if (!store) return unavailable();
      return {
        ok: true,
        value: store.list(scope ?? undefined).map((item): AccountVaultItem => ({
          scope: item.scope,
          kind: item.kind,
          key: item.key,
          value: null,
          updatedAt: item.updatedAt,
          refreshOwner: item.refreshOwner,
          ...(item.deleted === true ? { deleted: true } : {}),
        })),
      };
    },
    async get(scope, kind, key) {
      const store = getStore();
      return store ? { ok: true, value: store.get(scope, kind, key) } : unavailable();
    },
    async set(scope, kind, key, value, options) {
      const store = getStore();
      if (!store) return unavailable();
      return store.set(scope, kind, key, value, options) ? { ok: true, value: null } : rejected();
    },
    async remove(scope, kind, key) {
      const store = getStore();
      if (!store) return unavailable();
      return store.remove(scope, kind, key) ? { ok: true, value: null } : rejected();
    },
  };
}

type McpRegistryService = ReturnType<typeof createMcpRegistryService>;

export type McpServerRequestDeps = {
  /** Null on a runtime with no account (signed out, or sync off). */
  settings: McpRegistrySettingsStore | null;
  vault: McpRegistryVaultStore | null;
  registry: Pick<McpRegistryService, "context" | "setSecret" | "pruneSecrets" | "importServer">;
  /** The other tools' configs on this machine, values included (they never leave this process). */
  scanConfigs: (projectRoot: string | null) => ProviderMcpScan;
  projectRoot: string | null;
};

/** What an ask that raises a card in the chat needs. */
type McpCardDeps = McpServerRequestDeps & { requestChatInput: CardRequestChatInput };

/**
 * The registry, pulled fresh from the account, for a change about to be
 * written. The local cache can lag behind the account (a runtime that just
 * started): pull first, so the write keeps servers other machines added. With
 * no copy of the list at all, a pull that failed or could not reach the
 * account must not write one. `orElse` ends each error: where else to do it.
 */
async function readRegistryForWrite(deps: McpServerRequestDeps, orElse: string): Promise<{
  servers: McpRegistryServer[];
  off: { machine: string[]; project: string[] };
  settings: McpRegistrySettingsStore;
}> {
  const synced = await deps.settings?.sync?.().catch((error: unknown) => {
    captureError(error, { fingerprint: ["mcp_registry", "account_sync_before_write"] });
    return "failed" as const;
  });
  if ((synced === "failed" || synced === "unavailable") && deps.settings?.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY) === undefined) {
    throw new Error(`DAEX could not load your MCP servers from your account. Try again in a moment${orElse}.`);
  }
  const current = readRegistry(deps);
  if (!current.live || !deps.settings) throw new Error(`This machine lost its DAEX account connection. Try again${orElse}.`);
  return { servers: current.servers, off: current.off, settings: deps.settings };
}

/** The registry list and both off lists, as this machine's account store holds them now. */
function readRegistry(deps: McpServerRequestDeps): {
  servers: McpRegistryServer[];
  off: { machine: string[]; project: string[] };
  context: ReturnType<McpServerRequestDeps["registry"]["context"]>;
  live: boolean;
} {
  const context = deps.registry.context(deps.projectRoot);
  if (!deps.settings) {
    return {
      servers: context.cached?.servers ?? [],
      off: context.cached?.off ?? { machine: [], project: [] },
      context,
      live: false,
    };
  }
  const { settings } = deps;
  const projectOff = [...new Set([context.repoScope, ...context.projectKeys ?? [], ...context.unprovenProjectKeys ?? []])]
    .filter((key): key is string => !!key && key.startsWith("repo:"))
    .map((key) => settings.get(key, MCP_OFF_SETTING_KEY))
    .find((value) => value != null);
  return {
    servers: normalizeMcpRegistry(deps.settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY)),
    off: {
      machine: context.deviceOffKey ? normalizeMcpOffList(deps.settings.get(ACCOUNT_SCOPE_ALL, context.deviceOffKey)) : [],
      project: normalizeMcpOffList(projectOff),
    },
    context: {
      ...context,
      projectAccess: readMcpProjectAccess((scope, key) => settings.get(scope, key), context.projectKeys ?? [], context.unprovenProjectKeys),
    },
    live: true,
  };
}

function secretIsSet(deps: McpServerRequestDeps, server: McpRegistryServer, field: McpSecretField, name: string): boolean {
  const value = deps.vault?.get(ACCOUNT_SCOPE_ALL, MCP_SECRET_VAULT_KIND, mcpSecretVaultKey(server, field, name));
  return typeof value === "string" && value.length > 0;
}

const REDACTED = "<hidden>";
/** A flag that names a credential: `--api-key`, `--token`, `--client-secret`, `--password`. */
const SECRET_FLAG = /^--?[\w-]*(key|token|secret|password|passwd|credential|auth)[\w-]*$/i;
/** A value shaped like a credential: a known key prefix, a JWT, or a long random run of letters and digits. */
const SECRET_VALUE = /^(sk-|sk_|pk_|rk_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abpr]-|AKIA|eyJ)[\w.-]{8,}$|^(?:crsr|grok)_[A-Za-z0-9]{24,}$|^(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}$/;
/** A name that holds a credential: `API_KEY=…` (`docker run -e`), `Authorization: …`, `X-Api-Token: …`. */
const SECRET_NAME = /(key|token|secret|password|passwd|credential|auth|cookie)/i;
/** `Name: value`, as `--header` takes it. */
const HEADER_ARG = /^([\w-]+)\s*:\s*\S/;

/**
 * A server's arguments for an agent to read: values after a credential flag,
 * assigned to a credential name, in a credential header, or shaped like a key,
 * are hidden. People often put a key on the command line; the person's own
 * card still shows the whole line before they approve.
 */
function argsForAgent(args: readonly string[]): string[] {
  return args.map((arg, index) => {
    const eq = arg.indexOf("=");
    if (eq > 0 && SECRET_NAME.test(arg.slice(0, eq))) return `${arg.slice(0, eq)}=${REDACTED}`;
    const header = HEADER_ARG.exec(arg);
    if (header && SECRET_NAME.test(header[1]!)) return `${header[1]}: ${REDACTED}`;
    const previous = index > 0 ? args[index - 1]! : "";
    if (!arg.startsWith("-") && SECRET_FLAG.test(previous) && !previous.includes("=")) return REDACTED;
    return SECRET_VALUE.test(arg) ? REDACTED : arg;
  });
}

/** A server's URL for an agent to read: sign-in parts, query values, and key-shaped path parts hidden. */
function urlForAgent(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = REDACTED;
      url.password = "";
    }
    for (const name of [...new Set(url.searchParams.keys())]) url.searchParams.set(name, REDACTED);
    url.hash = "";
    url.pathname = url.pathname.split("/").map((part) => (SECRET_VALUE.test(part) ? REDACTED : part)).join("/");
    return url.toString().replaceAll(encodeURIComponent(REDACTED), REDACTED);
  } catch {
    // Not a URL ADE can parse: drop the query and any sign-in part.
    return raw.split(/[?#]/)[0]!.replace(/\/\/[^/]*@/, `//${REDACTED}@`);
  }
}

function serverForAgent<T extends Pick<McpRegistryServer, "transport" | "command" | "args" | "url">>(server: T): T {
  return {
    ...server,
    ...(server.args?.length ? { args: argsForAgent(server.args) } : {}),
    ...(server.url ? { url: urlForAgent(server.url) } : {}),
  };
}

/**
 * `mcp_registry.list`: every registry server with where it is on, and
 * whether each of its values is set here; plus the servers other tools'
 * configs on this machine have that the registry does not. Never a value:
 * env and header values are not read, and a key written into the arguments
 * or the URL is hidden.
 */
export function listMcpRegistry(deps: McpServerRequestDeps): McpRegistryListing {
  const { servers, off, context, live } = readRegistry(deps);
  const scan = deps.scanConfigs(deps.projectRoot);
  const scope = {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    projectKeys: context.projectKeys ?? [],
    projectAccess: context.projectAccess,
  };
  return {
    servers: servers.filter((server) => !isPendingMcpRegistration(server)).map((server) => {
      // Only redact the display fields. Scope and identity use the original target.
      const display = serverForAgent(server);
      const offOnThisMachine = off.machine.includes(server.name) || !mcpServerAllowedOnMachine(server, scope);
      const offInThisProject = off.project.includes(server.name) || !mcpProjectAllowsConnection(server, scope.projectKeys, scope.projectAccess);
      return {
        name: server.name,
        ...(server.label ? { label: server.label } : {}),
        transport: server.transport,
        ...(display.command ? { command: display.command } : {}),
        ...(display.args?.length ? { args: [...display.args] } : {}),
        ...(display.url ? { url: display.url } : {}),
        runs: mcpServerRunsLine(display),
        enabled: server.enabled,
        offOnThisMachine,
        offInThisProject,
        state: !server.enabled ? "off-account" : offOnThisMachine ? "off-machine" : offInThisProject ? "off-project" : "on",
        secrets: [
          ...server.envNames.map((name) => ({ field: "env" as const, name, set: secretIsSet(deps, server, "env", name) })),
          ...server.headerNames.map((name) => ({ field: "header" as const, name, set: secretIsSet(deps, server, "header", name) })),
        ],
      };
    }),
    found: scan.servers
      .map(serverForAgent)
      .map((server) => ({
        name: server.name,
        transport: server.transport,
        ...(server.command ? { command: server.command } : {}),
        ...(server.args?.length ? { args: [...server.args] } : {}),
        ...(server.url ? { url: server.url } : {}),
        envNames: Object.keys(server.env),
        headerNames: Object.keys(server.headers),
        providers: [...server.providers],
      })),
    skipped: [...scan.skipped],
    notice: live
      ? null
      : "This machine is not signed in to a DAEX account, or its sync is off: this is the last list it saved, and it cannot be changed from here.",
  };
}

/** One proposal, checked: what the card shows and what the save writes. */
type Proposal = {
  source: McpServerRequestSource;
  server: McpRegistryServer;
  providers: McpConfigProvider[];
  secrets: McpServerRequestSecret[];
  catalogueId?: string;
};

/** `integration_connect.request`, for a catalogue name that is an ADE integration. */
export type ConnectIntegration = (args: Record<string, unknown>) => Promise<IntegrationConnectRequestResult>;

function stringList(value: unknown, label: string): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${label} must be a list of strings.`);
  }
  return value as string[];
}

function fieldNameList(value: unknown, label: string): string[] {
  const names = stringList(value, label).map((name) => name.trim()).filter(Boolean);
  const bad = names.find((name) => !isValidMcpFieldName(name));
  if (bad) throw new Error(`"${bad}" is not a name DAEX can store a value under (letters, digits, _ and - only).`);
  return [...new Set(names)];
}

function secretsFor(server: McpRegistryServer, copied: (field: McpSecretField, name: string) => boolean): McpServerRequestSecret[] {
  return [
    ...server.envNames.map((name) => ({ field: "env" as const, name })),
    ...server.headerNames.map((name) => ({ field: "header" as const, name })),
  ].map((entry) => ({ ...entry, questionId: mcpServerSecretQuestionId(entry.field, entry.name), copied: copied(entry.field, entry.name) }));
}

function proposeCatalogue(entry: McpCatalogueEntry): Proposal {
  const server = mcpCatalogueServer(entry);
  return { source: "catalog", server, providers: [], secrets: secretsFor(server, () => false), catalogueId: entry.id };
}

async function connectNative(
  deps: McpServerRequestDeps & { connectIntegration?: ConnectIntegration },
  args: Record<string, unknown>,
  name: string,
  provider: ConnectProviderId,
): Promise<McpServerRequestResult> {
  if (!deps.connectIntegration) {
    throw new Error(`${provider} is built into DAEX. Run \`daex integrations connect ${provider} --reason "…"\` instead.`);
  }
  const result = await deps.connectIntegration({
    chatSessionId: args.chatSessionId,
    provider,
    reason: args.reason,
    ...(typeof args.timeoutMs === "number" ? { timeoutMs: args.timeoutMs } : {}),
  });
  return result.connected
    ? { name, added: false, integration: provider, connected: true, next: `${provider} is built into DAEX, so it is connected as an integration, not an MCP server. ${result.next}` }
    : { name, added: false, integration: provider, connected: false, next: `The user declined to connect ${provider}.` };
}

function proposeImported(deps: McpServerRequestDeps, name: string): Proposal {
  const candidates = deps.scanConfigs(deps.projectRoot).servers.filter((server) => server.name === name);
  if (candidates.length > 1) {
    throw new Error("Several tools have this name. Choose the source in Settings at ade://settings/mcp.found.");
  }
  const found = candidates[0];
  if (!found) {
    throw new Error(`No other tool on this machine has an MCP server named "${name}". Run \`daex mcp servers\` to see the ones it found, or describe the server yourself (--command or --url).`);
  }
  const server = normalizeMcpRegistryServer({
    ...found,
    envNames: Object.keys(found.env),
    headerNames: Object.keys(found.headers),
    enabled: true,
  });
  if (!server) throw new Error(`DAEX cannot hold the server "${name}" as the other tool defines it.`);
  return {
    source: "imported",
    server,
    providers: [...found.providers],
    secrets: secretsFor(server, (field, fieldName) => (field === "env" ? found.env[fieldName] : found.headers[fieldName])?.length ? true : false),
  };
}

/**
 * A host a remote server can live at: a domain with a dot, localhost, an IP,
 * or a one-word name with a port (a tailnet or Docker name, `studio:3000`).
 * `https://blurb/mcp` is an agent's guess at an address, not one.
 */
function isRealHost(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.startsWith("[")) return true; // IPv6
  const labels = host.split(".");
  if (labels.length === 1) return Boolean(host) && Boolean(parsed.port);
  return labels.every(Boolean);
}

function proposeAgent(args: Record<string, unknown>, name: string): Proposal {
  const command = typeof args.command === "string" ? args.command.trim() : "";
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (command && url) throw new Error("Give either a command (a local server) or a URL (a remote one), not both.");
  const transportArg = typeof args.transport === "string" ? args.transport.trim().toLowerCase() : "";
  const transport = transportArg || (url ? "http" : "stdio");
  if (transport !== "stdio" && transport !== "http" && transport !== "sse") {
    throw new Error(`Unknown transport "${transportArg}". Use stdio (a command), http, or sse.`);
  }
  const envNames = fieldNameList(args.envNames, "envNames");
  const headerNames = fieldNameList(args.headerNames, "headerNames");
  if (transport === "stdio") {
    if (!command) throw new Error("A local (stdio) server needs the command to run (--command, or the command line after --).");
    if (headerNames.length) throw new Error("Headers belong to an http or sse server. A local server reads env variables (--env).");
  } else {
    if (!/^https?:\/\//i.test(url)) throw new Error("A remote server needs its URL, starting with https:// (--url).");
    if (!isRealHost(url)) {
      throw new Error(`"${url}" has no real host. Never guess a server's address: ask the person for the link from its docs, or offer to search for it.`);
    }
    if (envNames.length) throw new Error("Env variables belong to a local server. A remote server sends headers (--header).");
  }
  const server = normalizeMcpRegistryServer({
    name,
    transport,
    ...(transport === "stdio" ? { command, args: stringList(args.args, "args") } : { url }),
    envNames,
    headerNames,
    enabled: true,
  });
  if (!server) throw new Error("DAEX cannot save that server. Check its name, and its command or URL.");
  return { source: "agent", server, providers: [], secrets: secretsFor(server, () => false) };
}

function already(match: NonNullable<ReturnType<typeof findSameMcpServer>>, name: string, active = true): McpServerRequestResult {
  const how = match.by === "name" ? "under that name" : match.by === "url" ? "at that URL" : "with that command";
  return {
    name,
    added: false,
    already: true,
    existing: match.server.name,
    matchedBy: match.by,
    next: !active
      ? `${match.server.name} is saved but off for this project, computer or account. Review access in Settings. To request a separate sign-in, use --another <label>.`
      : match.server.name === name
      ? `The person already has ${name} in DAEX. No card was raised.`
      : `The person already has this server in DAEX ${how}, as ${match.server.name}. No card was raised.`,
  };
}

/** Asks still waiting on the person, by chat and server name: a second ask joins the open card. */
const inFlight = new Map<string, Promise<McpServerRequestResult>>();

/**
 * `mcp_registry.request` — propose adding one MCP server; the person approves
 * it in this chat. Returns at once with `already` when the registry has the
 * same name, URL, or command line. Otherwise blocks until the person adds it,
 * declines, or the wait runs out.
 */
export async function requestMcpServer(
  deps: McpCardDeps & { connectIntegration?: ConnectIntegration },
  rawArgs: unknown,
): Promise<McpServerRequestResult> {
  const args = readCardArgs(rawArgs);
  const chatSessionId = typeof args.chatSessionId === "string" ? args.chatSessionId.trim() : "";
  if (!chatSessionId) {
    throw new Error("Adding an MCP server needs a chat to ask in. Run `daex mcp servers add` from inside a DAEX chat.");
  }
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!isValidMcpRegistryName(name)) {
    throw new Error("Name the server: letters, digits, _ and -, starting with a letter or digit, up to 64 characters.");
  }
  if (ADE_RESERVED_MCP_SERVER_NAMES.includes(name)) throw new Error(`"${name}" is one of DAEX's own servers. Pick another name.`);
  const reason = (typeof args.reason === "string" ? args.reason.trim() : "").slice(0, MCP_SERVER_REQUEST_REASON_MAX_CHARS);
  if (!reason) throw new Error("Say why you want the server (--reason). The person decides from that one line.");
  const sourceArg = typeof args.source === "string" ? args.source.trim().toLowerCase() : "";
  if (sourceArg && sourceArg !== "imported" && sourceArg !== "agent" && sourceArg !== "catalog") {
    throw new Error(`Unknown source "${sourceArg}". Use catalog, imported or agent.`);
  }
  const describes = ["command", "url", "transport"].some((key) => typeof args[key] === "string" && (args[key] as string).trim());
  // A bare name is ADE's catalogue entry when there is one, else another
  // tool's server; --import always means the other tool's.
  const entry = mcpCatalogueEntry(name);
  const source: McpServerRequestSource = sourceArg
    ? sourceArg as McpServerRequestSource
    : describes ? "agent" : entry ? "catalog" : "imported";
  if (source === "catalog" && !entry) {
    throw new Error(`DAEX's catalogue has no server named "${name}". Run \`daex mcp servers --help\` for its names, or describe the server yourself (--command or --url).`);
  }
  const proposal = source === "catalog" ? proposeCatalogue(entry!)
    : source === "imported" ? proposeImported(deps, name)
      : proposeAgent(args, name);
  // GitHub, Linear and Jira are ADE integrations: one connection covers
  // `ade github`/`ade linear`/`ade jira` and every agent, so the connect card
  // runs instead of adding a second connection as an MCP server.
  const native = (source === "catalog" ? entry : matchMcpCatalogue(proposal.server))?.native;
  if (native) return await connectNative(deps, args, name, native);
  // The connect card above stores on the device; an MCP server lives in the account.
  if (!deps.settings || !deps.vault) {
    throw new Error("This machine is not signed in to a DAEX account, or its sync is off, so it cannot add MCP servers. The person can add one at ade://settings/mcp.servers.");
  }
  const another = typeof args.another === "string" ? args.another.trim() : "";
  if (args.another !== undefined && (!another || another.length > MCP_REGISTRY_LABEL_MAX_LENGTH || /[\r\n]/.test(another))) {
    throw new Error(`Give the additional account a name of 1–${MCP_REGISTRY_LABEL_MAX_LENGTH} characters.`);
  }
  const snapshot = readRegistry(deps);
  const { servers, context, off } = snapshot;
  const target = servers.find((s) => sameMcpServerTarget(s, proposal.server));
  // Never group two arbitrary servers just because an agent chose the same name.
  if (target && !matchMcpCatalogue(proposal.server)) proposal.server.groupId = target.groupId ?? target.name;
  const service = mcpServiceKey(proposal.server);
  const accounts = servers.filter((s) => mcpServiceKey(s) === service && !isPendingMcpRegistration(s));
  const match = findSameMcpServer(servers, proposal.server);
  if (match?.by === "name" && !sameMcpServerTarget(match.server, proposal.server) && !target) {
    throw new Error(`The name ${name} is already in use for a different server. Choose a different name.`);
  }
  if (match && !another) {
    const active = servers.filter((s) => sameMcpServerTarget(s, proposal.server) && mcpRegistryState(s, off, context) === "on");
    const available = findSameMcpServer(active, proposal.server);
    if (available) return already(available, name);
    return already(match, name, false);
  }
  const additional = Boolean(another || accounts.length);
  if (additional) {
    const label = another || nextUniqueMcpServerName(name, "", servers.map((s) => s.name));
    if (accounts.some((s) => (s.label || s.name).toLowerCase() === label.toLowerCase())) {
      throw new Error("Choose another account name. That one is already in use.");
    }
    proposal.server = {
      ...proposal.server, label,
      name: nextUniqueMcpServerName(name, another, servers.map((s) => s.name)),
    };
  }
  proposal.server.connectionId = crypto.randomUUID();
  return await joinInFlight(inFlight, `${chatSessionId}\u0000${name}\u0000${another}`, () =>
    askToAdd(deps, args, chatSessionId, reason, proposal, snapshot, additional, name));
}

async function askToAdd(
  deps: McpCardDeps,
  args: Record<string, unknown>,
  chatSessionId: string,
  reason: string,
  proposal: Proposal,
  snapshot: ReturnType<typeof readRegistry>,
  additional: boolean,
  sourceName: string,
): Promise<McpServerRequestResult> {
  const { server } = proposal;
  const timeoutMs = cardTimeoutMs(args);
  const runs = mcpServerRunsLine(server);
  const { context, off } = snapshot;
  const keys = context.projectKeys ?? [];
  const projectKey = keys.find((key) => mcpAccessRow(key));
  const previous = context.projectAccess ?? DEFAULT_MCP_PROJECT_ACCESS;
  const service = mcpServiceKey(server);
  const sameService = (item: McpRegistryServer) => mcpServiceKey(item) === service;
  const existing = snapshot.servers.filter((s) => sameService(s) && !isPendingMcpRegistration(s)
    && mcpProjectAllowsConnection(s, keys, previous) && !off.project.includes(s.name));
  const access: McpCardAccess = {
    project: projectKey ? projectKey.startsWith("repo:") ? projectKey.slice(5) : path.basename(deps.projectRoot ?? "") || "this project" : null,
    machine: context.isCloud ? "cloud" : context.machineKey ? "local" : null,
    additional,
    existing: existing.map((s) => s.label || s.name),
    restricted: !mcpProjectAllowsConnection(server, keys, previous),
  };
  const choices = mcpCardChoices(access);
  const card: McpServerRequestCard = {
    access,
    source: proposal.source,
    reason,
    server,
    runs,
    providers: proposal.providers,
    secrets: proposal.secrets,
    ...(proposal.catalogueId ? { catalogueId: proposal.catalogueId } : {}),
  };
  const catalogue = mcpCatalogueEntry(proposal.catalogueId);
  const browserSignIn = (catalogue ?? matchMcpCatalogue(server))?.auth === "oauth" && !server.headerNames.length;
  const asked = proposal.secrets.filter((secret) => !secret.copied);

  // A client that draws the native card reads the metadata; any other client
  // (an older desktop, the phone) still gets working questions: add or not,
  // with what runs, then each value as a password question.
  const questions = [
    {
      id: MCP_SERVER_APPROVE_QUESTION_ID,
      header: server.name,
      question: `Add ${server.label ? `${server.label} (${server.name})` : server.name} to your account? ${mcpServerRunsLabel(server)}: ${runs}`,
      allowsFreeform: false,
      options: [
        { label: "Add server", value: MCP_SERVER_APPROVE_VALUE, description: "Choose project and computer access below.", recommended: true },
        { label: "Not now", value: MCP_SERVER_DECLINE_VALUE },
      ],
    },
    {
      id: MCP_SERVER_PROJECT_QUESTION_ID,
      header: "Project access",
      question: access.restricted
        ? "Which projects? This project restricts shared accounts. Select it explicitly to use this account here."
        : "Which projects can use this connection? All projects includes new projects and respects individual project choices.",
      allowsFreeform: false,
      options: choices.projects.map((option, i) => ({ ...option, recommended: i === 0 })),
    },
    {
      id: MCP_SERVER_COMPUTER_QUESTION_ID,
      header: "Computer access",
      question: "Which computers can use this connection and receive its credentials? All computers includes future computers.",
      allowsFreeform: false,
      options: choices.computers.map((option, i) => ({ ...option, recommended: i === 0 })),
    },
    ...asked.map((secret) => ({
      id: secret.questionId,
      header: server.name,
      question: `${secret.name} (${secret.field === "env" ? "env variable" : "header"}). Leave empty to add it later in Settings.`,
      allowsFreeform: true,
      isSecret: true,
    })),
  ];

  let outcome: McpServerRequestResult | null = null;
  // The save runs while the answer is accepted, before the card resolves: a
  // value the vault refuses keeps the card open with the reason instead of an
  // "added" receipt for a server that was not.
  const beforeAccept = async (answers: Record<string, string[]>): Promise<void> => {
    if (firstAnswer(answers, MCP_SERVER_APPROVE_QUESTION_ID) !== MCP_SERVER_APPROVE_VALUE) {
      outcome = { name: server.name, added: false, declined: true };
      return;
    }
    const current = await readRegistryForWrite(deps, ", or add the server at ade://settings/mcp.servers");
    const projectAnswer = firstAnswer(answers, MCP_SERVER_PROJECT_QUESTION_ID);
    const computerAnswer = firstAnswer(answers, MCP_SERVER_COMPUTER_QUESTION_ID);
    // A legacy client may only have drawn the original account-wide approval.
    // Never take silence to mean approval to add a second account.
    const projects = projectAnswer || (!additional ? "all" : "");
    const computers = computerAnswer || (!additional ? "everywhere" : "");
    if (!choices.projects.some((c) => c.value === projects) || !choices.computers.some((c) => c.value === computers)
      || (answers[MCP_SERVER_PROJECT_QUESTION_ID]?.length ?? 0) > 1
      || (answers[MCP_SERVER_COMPUTER_QUESTION_ID]?.length ?? 0) > 1) {
      throw new Error("Choose project and computer access before adding this connection.");
    }
    const here = projects !== "all" && projectKey;
    const actual = deps.registry.context(deps.projectRoot);
    if ((here && !actual.projectKeys?.includes(here))
      || (computers === "machine" && (context.machineKey !== actual.machineKey || actual.isCloud))) {
      throw new Error("The project or computer changed. Request this connection again.");
    }
    const raced = findSameMcpServer(current.servers, server);
    if (raced && !additional) {
      outcome = already(raced, server.name, mcpRegistryState(raced.server, current.off, context) === "on");
      return;
    }
    if (current.servers.some((s) => s.name === server.name)
      || JSON.stringify(snapshot.servers.filter(sameService)) !== JSON.stringify(current.servers.filter(sameService))) {
      throw new Error(MCP_EDIT_CONFLICT);
    }
    const where: WhereScope | undefined = computers === "everywhere" ? undefined : {
      mode: computers === "no-cloud" ? "except" : "only",
      machines: [computers === "machine" ? context.machineKey! : DAEX_CLOUD_WHERE_KEY],
    };
    const scoped: McpRegistryServer = {
      ...server, ...(where ? { where } : {}),
      ...(here ? { projects: { mode: "only" as const, projects: [here], personalChats: false } } : {}),
    };
    const typed = new Set<string>();
    const saved = await registerMcpConnection({
      store: {
        get: async (row) => current.settings.get(row.scope, row.key),
        remove: async (row, expectedValue) => {
          if (!current.settings.remove(row.scope, row.key, { expectedValue })) throw new Error(MCP_EDIT_CONFLICT);
        },
        set: async (row, value, expectedValue) => {
          if (!current.settings.set(row.scope, row.key, value, { expectedValue })) throw new Error(MCP_EDIT_CONFLICT);
        },
      },
      server: scoped,
      reviewedServers: snapshot.servers,
      reservationId: server.connectionId,
      choice: here && (additional || access.restricted) ? {
        projectKey: here, aliases: keys.filter((key) => key !== here), unproven: context.unprovenProjectKeys,
        previous, keep: projects === "both" ? existing.map(mcpProjectAccountId) : [],
      } : undefined,
      prepare: proposal.source === "imported" || asked.length ? async (reserved) => {
        if (proposal.source === "imported") {
          const imported = await deps.registry.importServer(sourceName, deps.projectRoot, {
            where, projects: reserved.projects, expected: reserved, provider: proposal.providers[0],
          });
          if (!imported.ok) throw new Error(imported.message);
        }
        for (const secret of asked) {
          const value = firstAnswer(answers, secret.questionId);
          if (!value.length) continue;
          const stored = await deps.registry.setSecret(
            { server: reserved.name, connectionId: reserved.connectionId, field: secret.field, name: secret.name },
            mcpCatalogueSecretValue(catalogue, secret.name, value), { where: where ?? null },
          );
          if (!stored.ok) throw new Error(stored.message);
          typed.add(secret.questionId);
        }
      } : undefined,
      discard: async (reserved) => {
        const pruned = await deps.registry.pruneSecrets(reserved.name, null, reserved.connectionId);
        if (!pruned.ok) throw new Error(pruned.message);
      },
    });
    // A desktop answering a remote card pulls before opening OAuth. Publish
    // the exact approved registration before acknowledging the answer instead
    // of leaving it on the host's delayed write timer. A failed sync leaves
    // the saved row queued and the desktop still checks the connection ID.
    if (browserSignIn) {
      await current.settings.sync?.().catch((error: unknown) => {
        captureError(error, { fingerprint: ["mcp_registry", "account_sync_before_sign_in"] });
      });
    }
    outcome = {
      name: saved.name,
      added: true,
      missing: proposal.secrets
        .filter((secret) => !secret.copied && !typed.has(secret.questionId))
        .map((secret) => secret.name),
      next: mcpRegistryState(saved, current.off, {
        ...context, projectAccess: readMcpProjectAccess((scope, key) => current.settings.get(scope, key), keys, context.unprovenProjectKeys),
      }) !== "on" ? "Saved to the account. This project or computer has no access to this connection."
        : browserSignIn ? "Saved. The person must finish signing in before refreshing this chat." : MCP_SERVER_ADDED_NEXT,
    };
  };

  const response = await deps.requestChatInput({
    beforeAccept,
    chatSessionId,
    title: `Add MCP server ${server.name}`,
    body: reason,
    timeoutMs,
    allowsFreeform: false,
    eventDescription: `Add MCP server ${server.name}`,
    providerMetadata: { [MCP_SERVER_REQUEST_METADATA_KEY]: card },
    questions,
  });

  const settled = outcome as McpServerRequestResult | null;
  // The save may finish while the card is being closed (a timeout, the turn
  // ending): a server that went in is added whatever the card says.
  if (settled && "added" in settled && settled.added) return settled;
  if (response.timedOut) {
    throw new AdeExpectedError(`Nobody answered the request to add ${server.name} in time. Ask again when the person is around.`, "user");
  }
  if (cardWasDeclined(response) || !settled) return { name: server.name, added: false, declined: true };
  return settled;
}

/**
 * `mcp_registry.remove` — propose removing one MCP server from the person's
 * account; they approve it in this chat, in every permission mode. On yes the
 * server leaves the list, both off lists, and the vault (its values and
 * sign-in), the way Settings › Integrations › MCP servers removes one.
 * GitHub, Linear and Jira are ADE integrations, not servers: the agent links
 * their settings page instead.
 */
export async function requestMcpServerRemoval(
  deps: McpCardDeps,
  rawArgs: unknown,
): Promise<McpServerRemoveResult> {
  const args = readCardArgs(rawArgs);
  const chatSessionId = typeof args.chatSessionId === "string" ? args.chatSessionId.trim() : "";
  if (!chatSessionId) {
    throw new Error("Removing an MCP server needs a chat to ask in. Run `daex mcp servers remove` from inside a DAEX chat.");
  }
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!isValidMcpRegistryName(name)) throw new Error("Name the server to remove, as `daex mcp servers` lists it.");
  if (!deps.settings || !deps.vault) {
    throw new Error("This machine is not signed in to a DAEX account, or its sync is off, so it cannot change MCP servers. Send the person ade://settings/mcp.servers.");
  }
  const server = (await readRegistryForWrite(deps, "")).servers.find((entry) => entry.name === name);
  if (!server) {
    // `atlassian` is the catalogue's name for Jira; `jira` is the integration's.
    const native = mcpCatalogueEntry(name)?.native ?? (isConnectProviderId(name) ? name : undefined);
    if (native) {
      throw new Error(`${name} is a DAEX integration, not an MCP server. To disconnect it, send the person ade://settings/integrations.${native} and let them press Disconnect there.`);
    }
    throw new Error(`The person has no MCP server named "${name}" in DAEX. Run \`daex mcp servers\` for the names. A server only another tool's config has is removed in that tool.`);
  }
  const reason = (typeof args.reason === "string" ? args.reason.trim() : "").slice(0, MCP_SERVER_REQUEST_REASON_MAX_CHARS);
  const label = mcpCatalogueEntry(matchMcpCatalogue(server)?.id)?.name ?? name;
  return await joinInFlight(removeInFlight, `${chatSessionId}\u0000${name}`, () => askToRemove(deps, args, chatSessionId, server, label, reason));
}

/** What a server reaches: its URL, or its command line. */
function sameServerTarget(server: McpRegistryServer): string {
  return JSON.stringify(server.transport === "stdio" ? [server.transport, server.command, server.args ?? []] : [server.transport, server.url]);
}

/** Removals still waiting on the person, by chat and server name. */
const removeInFlight = new Map<string, Promise<McpServerRemoveResult>>();

async function askToRemove(
  deps: McpCardDeps,
  args: Record<string, unknown>,
  chatSessionId: string,
  server: McpRegistryServer,
  label: string,
  reason: string,
): Promise<McpServerRemoveResult> {
  let outcome: McpServerRemoveResult | null = null;
  const beforeAccept = async (answers: Record<string, string[]>): Promise<void> => {
    if (firstAnswer(answers, MCP_SERVER_REMOVE_QUESTION_ID) !== MCP_SERVER_REMOVE_VALUE) {
      outcome = { name: server.name, removed: false, declined: true };
      return;
    }
    const current = await readRegistryForWrite(deps, "");
    const { settings } = current;
    // Another machine may have removed it while the card was open, or put a
    // different server under the name: that one was not what the person saw.
    const now = current.servers.find((entry) => entry.name === server.name);
    if (now && (mcpConnectionId(now) !== mcpConnectionId(server) || sameServerTarget(now) !== sameServerTarget(server))) {
      throw new Error(`${server.name} was changed on another machine while this card was open. Nothing was removed; ask again.`);
    }
    if (now) {
      const next = current.servers.filter((entry) => entry.name !== server.name);
      if (!settings.set(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY, next, {
        expectedValue: settings.get(ACCOUNT_SCOPE_ALL, MCP_SERVERS_SETTING_KEY),
      })) {
        throw new Error("Your DAEX account did not take the change. Try again in a moment.");
      }
    }
    // A later server of the same name must not start out switched off. A
    // name left on an off list is harmless until then: report it, do not fail.
    const context = deps.registry.context(deps.projectRoot);
    const offWrites: Array<[string | null | undefined, string, string[]]> = [
      [ACCOUNT_SCOPE_ALL, context.deviceOffKey ?? "", current.off.machine],
      [context.repoScope, MCP_OFF_SETTING_KEY, current.off.project],
    ];
    for (const [scope, key, list] of offWrites) {
      if (!scope || !key || !list.includes(server.name)) continue;
      if (!settings.set(scope, key, list.filter((entry) => entry !== server.name))) {
        captureProblem("mcp_registry_remove_off_list_not_saved", { fingerprint: ["mcp_registry", "remove_off_list"] });
      }
    }
    // The server is gone either way; values left behind are unused, but the
    // person was told they go with it, so say when they did not.
    const pruned = await deps.registry.pruneSecrets(server.name, null, server.connectionId).catch((error: unknown) => {
      captureError(error, { fingerprint: ["mcp_registry", "remove_prune_secrets"] });
      return { ok: false as const, message: error instanceof Error ? error.message : String(error) };
    });
    if (!pruned.ok) captureProblem("mcp_registry_remove_values_not_pruned", { fingerprint: ["mcp_registry", "remove_prune_refused"] });
    outcome = {
      name: server.name,
      removed: true,
      next: pruned.ok ? MCP_SERVER_REMOVED_NEXT : `${MCP_SERVER_REMOVED_NEXT} Its saved values were not removed (${pruned.message}); the person can clear them at ade://settings/mcp.servers.`,
    };
  };

  const response = await deps.requestChatInput({
    beforeAccept,
    chatSessionId,
    title: `Remove MCP server ${server.name}`,
    body: reason,
    timeoutMs: cardTimeoutMs(args),
    allowsFreeform: false,
    eventDescription: `Remove MCP server ${server.name}`,
    // Makes the card user-only: an agent cannot answer its own removal.
    providerMetadata: { [MCP_SERVER_REMOVE_METADATA_KEY]: { name: server.name } },
    questions: [{
      id: MCP_SERVER_REMOVE_QUESTION_ID,
      header: server.name,
      question: `Remove ${label} from your account? Every machine loses it, with its saved keys and sign-in.`,
      allowsFreeform: false,
      options: [
        { label: "Remove", value: MCP_SERVER_REMOVE_VALUE },
        { label: "Keep", value: MCP_SERVER_KEEP_VALUE },
      ],
    }],
  });

  const settled = outcome as McpServerRemoveResult | null;
  if (settled?.removed) return settled;
  if (response.timedOut) {
    throw new AdeExpectedError(`Nobody answered the request to remove ${server.name} in time. Ask again when the person is around.`, "user");
  }
  return { name: server.name, removed: false, declined: true };
}
