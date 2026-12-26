/**
 * Reading and writing the MCP registry from the settings page.
 *
 * The registry is three rows in the account settings store (see
 * `shared/mcpRegistry.ts`). They are read and written through
 * `window.ade.accountSettings`, the same bridge every account-scoped setting
 * uses; `window.ade.mcpRegistry` adds what only the main process can do: say
 * where this computer and this project file their rows, check this computer,
 * scan the provider CLIs' own configs, and write secret values to the vault.
 *
 * Every write goes to the brain's own copy and is awaited, because the brain
 * reads that same copy when it launches the next chat. A write that the brain
 * did not take comes back as a sentence, never as a thrown error, and the list
 * on screen is only changed after the brain confirmed it.
 *
 * Nothing here polls. The page loads once when it opens, again after each
 * change, and when asked. Each load is followed by a real handshake with every
 * HTTP / SSE server that is on (`connections`), which is what the page's
 * "Connected", "Needs sign-in" and "Can't connect" come from.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { mcpServiceKey } from "../../../../shared/mcpProjectAccess";
import { ACCOUNT_SCOPE_ALL } from "../../../../shared/accountSettingsScope";
import {
  MCP_OFF_SETTING_KEY,
  MCP_SERVERS_SETTING_KEY,
  mcpSecretVaultKey,
  mcpRegistryState,
  sameMcpServerTarget,
  normalizeMcpOffList,
  normalizeMcpRegistry,
  normalizeMcpRegistryServer,
  type McpLaunchScope,
  type McpRegistryServer,
  type McpSecretField,
} from "../../../../shared/mcpRegistry";
import type { McpFoundServer, McpRegistryContext, McpServerConnection, McpServerSignIn } from "../../../../shared/types/mcpRegistry";
import {
  MAX_MACHINES_IN_LIST,
  MAX_PROJECTS_IN_LIST,
  intersectWhereScopes,
  normalizeProjectsScope,
  normalizeWhereScope,
  type ProjectsScope,
  type WhereScope,
} from "../../../../shared/whereScope";
import { matchMcpCatalogue } from "../../../../shared/mcpCatalogue";
import { useAccountUserId } from "../../../lib/account";
import { mcpSettingsStore } from "./mcpSettingsStore";
import { indexMcpSettings, type McpSettingsIndex } from "./mcpProjectSettings";
import {
  checkMcpSettingSize, MCP_EDIT_CONFLICT, registerMcpConnection, type McpAccountChoice,
} from "../../../../shared/mcpRegistration";
import { useAppStore } from "../../../state/appStore";
import { originUrlForBinding } from "../../lanes/laneMachines";
import { isWebClientMode } from "../../../lib/webClientMode";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { plainErrorText } from "../../../lib/plainError";
import { markFoundHere } from "../../../onboarding/foundFeatures";
import { BRAND } from "../../../../shared/brand";
import { captureError } from "../../../../shared/sentry/capture";
import { signInToMcpServer, type McpSignInOutcome } from "./mcpSignIn";

/** The three places a server can be switched off. */
export type McpRegistryLevel = "account" | "machine" | "project";

export type McpSecretValue = { field: McpSecretField; name: string; value: string };

export type McpSaveOptions = {
  /** A draft taken when the editor opened, not the latest props. */
  original?: McpRegistryServer;
  choice?: McpAccountChoice;
  authorize?: boolean;
  signal?: AbortSignal;
};

export type McpRegistryView = {
  /**
   * `unavailable`: the background service could not be asked. The list is then
   * this computer's last saved copy, and nothing can be changed.
   */
  phase: "loading" | "ready" | "unavailable";
  /** Why, when `unavailable`. */
  message: string | null;
  servers: McpRegistryServer[];
  off: { machine: string[]; project: string[] };
  context: McpRegistryContext;
  index?: McpSettingsIndex;
  /**
   * What this computer holds and can start. Null when it could not be checked;
   * the page then shows no warning rather than a wrong one.
   */
  check: {
    heldSecretKeys: ReadonlySet<string>;
    missingCommands: ReadonlySet<string>;
    /** Browser sign-in by server name, for servers that have or want one. */
    signIns: ReadonlyMap<string, McpServerSignIn>;
  } | null;
  /** Independent definitions on this computer, including matching registry names. */
  found: McpFoundServer[];
  /** Names the scan saw but ADE cannot hold. */
  skipped: string[];
};

export type McpRegistryApi = McpRegistryView & {
  /**
   * The last handshake with each HTTP / SSE server that is on, by name. A
   * server with no entry has not been checked yet (or cannot be, here).
   */
  connections: ReadonlyMap<string, McpServerConnection>;
  /** Names of servers being checked right now. */
  checking: ReadonlySet<string>;
  /** Checks again now, skipping the reuse of a recent answer: one server, or all of them. */
  recheck: (name?: string) => Promise<void>;
  /** A reload is running (the page's Try again shows it). */
  reloading: boolean;
  reload: (syncFirst?: boolean) => Promise<void>;
  /** Each resolves to null on success, or one sentence saying what went wrong. */
  saveServer: (server: McpRegistryServer, secrets: readonly McpSecretValue[], mode: "create" | "edit", options?: McpSaveOptions) => Promise<string | null>;
  removeServer: (name: string) => Promise<string | null>;
  setLevel: (name: string, level: McpRegistryLevel, on: boolean) => Promise<string | null>;
  setSecret: (server: string, field: McpSecretField, name: string, value: string) => Promise<string | null>;
  importFound: (found: McpFoundServer, name: string, scope: { where: WhereScope; projects: ProjectsScope }, choice?: McpAccountChoice) => Promise<string | null>;
  /** Opens the browser and waits for it. `cancelled` covers Cancel here, a newer sign-in, or another window. */
  signIn: (server: McpRegistryServer) => Promise<{ ok: true } | { ok: false; cancelled: boolean; message: string }>;
  cancelSignIn: (name: string) => void;
  signOut: (name: string) => Promise<string | null>;
};

function sameWhereScope(left: WhereScope | null | undefined, right: WhereScope | null | undefined): boolean {
  const a = normalizeWhereScope(left);
  const b = normalizeWhereScope(right);
  if (a.mode !== b.mode || a.machines.length !== b.machines.length) return false;
  const sortedA = [...a.machines].sort();
  const sortedB = [...b.machines].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

function sameProjectsScope(left: ProjectsScope | undefined, right: ProjectsScope | undefined): boolean {
  const a = normalizeProjectsScope(left);
  const b = normalizeProjectsScope(right);
  if (a.mode !== b.mode || a.personalChats !== b.personalChats || a.projects.length !== b.projects.length) return false;
  const sortedA = [...a.projects].sort();
  const sortedB = [...b.projects].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

/** Where one "switched off here" list is saved, and what it holds before its first save there. */
type OffTarget = { scope: string; key: string; inherited: string[] };

const NO_BRIDGE = "MCP servers can't be changed from here.";

const EMPTY: McpRegistryView = {
  phase: "loading",
  message: null,
  servers: [],
  off: { machine: [], project: [] },
  context: { deviceOffKey: null, repoScope: null, cached: null },
  check: null,
  found: [],
  skipped: [],
};

/** Build the canonical machine/project `McpLaunchScope` from a registry context. */
export function launchScopeFromContext(context: McpRegistryContext): McpLaunchScope {
  return {
    machineKey: context.machineKey ?? null,
    isCloud: context.isCloud === true,
    projectKeys: context.projectKeys ?? [],
    projectAccess: context.projectAccess,
  };
}

export function useMcpRegistry(
  page: string | null = null,
  currentProjectKeys?: readonly string[],
  enabled = true,
): McpRegistryApi {
  const remote = useAppStore((state) => state.projectBinding?.kind === "remote");
  const projectRoot = useAppStore((state) =>
    state.projectBinding?.kind === "remote" ? null : state.project?.rootPath?.trim() || null);
  const remoteOrigin = useAppStore((state) =>
    state.projectBinding?.kind === "remote" ? originUrlForBinding(state.projectBinding) : null);
  // Remote tabs have no local checkout. Use their directory identity only.
  // Directory refreshes issue fresh arrays even on the same project. Do
  // not reset open editors or probe every server again for an equal key set.
  const web = isWebClientMode();
  const remoteKey = web ? (currentProjectKeys ?? []).join("\0") : remote && !remoteOrigin
    ? (currentProjectKeys ?? []).filter((key) => /^local:[^:]+:project_/.test(key)).join("\0")
    : null;
  const remoteProjectKeys = useMemo(() => remoteKey === null ? undefined : remoteKey ? remoteKey.split("\0") : [], [remoteKey]);
  const focusedVendor = page?.startsWith("vendor-") ? page.slice("vendor-".length) : null;
  const focusedName = page?.startsWith("custom-") ? page.slice("custom-".length) : null;
  const inView = useCallback((server: McpRegistryServer) => {
    if (focusedName) return server.name === focusedName;
    return !focusedVendor || matchMcpCatalogue(server)?.id === focusedVendor;
  }, [focusedName, focusedVendor]);
  const owner = useAccountUserId();
  const focus = focusedVendor || focusedName ? page : null;
  const [view, setView] = useState<McpRegistryView & { checkedFor?: string | null }>(EMPTY);
  const [reloading, setReloading] = useState(false);
  const [connections, setConnections] = useState<ReadonlyMap<string, McpServerConnection>>(new Map());
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const serversRef = useRef<McpRegistryServer[]>([]);
  const contextRef = useRef<McpRegistryContext>(EMPTY.context);
  const checkIds = useRef(new Map<string, number>());
  const checkSequence = useRef(0);
  const reloadRef = useRef<(syncFirst?: boolean) => Promise<void>>(async () => undefined);
  // The newest load wins: a slow answer for a project the user has left must
  // not overwrite the page for the project they are on.
  const loadSeq = useRef(0);

  const readAll = useCallback(async (syncFirst: boolean): Promise<McpRegistryView> => {
    const settings = window.ade?.accountSettings;
    const registry = window.ade?.mcpRegistry;
    if (!isAdeAvailable(settings?.list)) return { ...EMPTY, phase: "unavailable", message: NO_BRIDGE };
    // Hosted settings can read the account snapshot, but have no local
    // checkout, credential vault or provider processes to query.
    if (web) {
      const rows = await settings.list();
      if (!rows.ok) return { ...EMPTY, phase: "unavailable", message: rows.message };
      const index = indexMcpSettings(rows.value);
      const projectKeys = remoteProjectKeys ?? [];
      return {
        ...EMPTY, phase: "ready", servers: index.servers, index,
        context: { ...EMPTY.context, projectKeys, projectAccess: index.access(projectKeys) },
        off: { machine: [], project: index.off(projectKeys) },
      };
    }
    if (!isAdeAvailable(registry)) return { ...EMPTY, phase: "unavailable", message: NO_BRIDGE };
    // The scan and the context read files on this computer and need no brain,
    // so the "found here" list still shows when the registry itself cannot.
    const [context, scan] = await Promise.all([
      registry.context({ projectRoot, remoteOrigin }),
      focusedName || focusedVendor ? { servers: [], skipped: [] } : registry.scan({ projectRoot }),
    ]);
    const getServers = async () => {
      const rows = await settings.list();
      return rows.ok ? { ok: true as const, value: indexMcpSettings(rows.value) } : rows;
    };
    const readServers = async () => {
      const cached = syncFirst ? null : await getServers();
      if (cached && (!cached.ok || cached.value.rawServers != null)) return cached;
      const synced = await settings.sync();
      if (!synced.ok) return synced;
      if (synced.value === "failed" || synced.value === "unavailable") {
        return { ok: false as const, message: `${BRAND.NAME} couldn't sync your MCP servers. Check your ${BRAND.NAME} sign-in and internet connection, then try again.` };
      }
      return getServers();
    };
    const serversRow = await readServers();
    if (!serversRow.ok) {
      // Show this computer's own copy, the one a chat launch reads, so the
      // page still says what agents get. It cannot be changed until the
      // background service answers.
      const cached = context.cached;
      const cachedNames = new Set((cached?.servers ?? []).map((server) => server.name));
      return {
        ...EMPTY,
        phase: "unavailable",
        message: serversRow.message,
        context,
        servers: cached?.servers ?? [],
        off: cached?.off ?? EMPTY.off,
        found: scan.servers.filter((server) => !cachedNames.has(server.name)),
        skipped: scan.skipped,
      };
    }
    const index = serversRow.value;
    const servers = index.servers;
    // Use the same proved repository aliases as launch, even for remote
    // tabs. Only a machine-bound directory key may identify a local folder.
    const projectKeys = context.projectKeys?.length ? context.projectKeys
      : context.repoScope ? [context.repoScope] : [...(remoteProjectKeys ?? [])];
    const here = {
      ...context, projectKeys,
      projectAccess: index.access(projectKeys, context.unprovenProjectKeys),
    };
    const projectOff = [...projectKeys, ...context.unprovenProjectKeys ?? []]
      .map((key) => index.get(key, MCP_OFF_SETTING_KEY))
      .find((row) => row != null);
    const check = await registry.check({ servers: servers.filter(inView) });
    return {
      phase: "ready",
      message: null,
      servers, index,
      off: {
        machine: context.deviceOffKey ? normalizeMcpOffList(index.get(ACCOUNT_SCOPE_ALL, context.deviceOffKey)) : [],
        project: normalizeMcpOffList(projectOff),
      },
      context: here,
      check: check.ok
        ? {
            heldSecretKeys: new Set(check.value.heldSecretKeys),
            missingCommands: new Set(check.value.missingCommands),
            signIns: new Map((check.value.signIns ?? []).map((entry) => [entry.server, entry])),
          }
        : null,
      found: scan.servers,
      skipped: scan.skipped,
    };
  }, [focusedName, focusedVendor, inView, projectRoot, remoteOrigin, remoteProjectKeys, web]);

  /**
   * The handshake with each remote server that is on (all of `servers`, or
   * the one named). Runs after the list shows, so a slow server never holds
   * the page. A server the brain corrected (saved as SSE, answers HTTP) makes
   * the list load again.
   */
  const loadConnections = useCallback(async (
    servers: readonly McpRegistryServer[],
    force: boolean,
    only?: string,
    context?: McpRegistryContext,
    off = EMPTY.off,
  ): Promise<void> => {
    if (isWebClientMode()) return;
    const read = window.ade?.mcpRegistry?.connections;
    if (!isAdeAvailable(read)) return;
    const targets = servers.filter((server) => {
      if (server.transport === "stdio" || !server.enabled || !inView(server)) return false;
      if (only != null && server.name !== only) return false;
      if (context && mcpRegistryState(server, off, launchScopeFromContext(context)) !== "on") {
        return false;
      }
      return true;
    });
    if (!targets.length) return;
    // Each server's newest check owns its answer and its "Checking…": an older
    // one (for a URL since edited, or one Retry overtook) changes neither.
    const ids = new Map(targets.map((server) => {
      const id = ++checkSequence.current;
      checkIds.current.set(server.name, id);
      return [server.name, id] as const;
    }));
    const isNewest = (name: string) => checkIds.current.get(name) === ids.get(name);
    setChecking((current) => new Set([...current, ...ids.keys()]));
    let answers: ReadonlyMap<string, McpServerConnection>;
    try {
      const result = await read({ names: targets.map((server) => server.name), force });
      if (!result.ok) throw new Error(result.message);
      const answered = new Map(result.value.connections.map((entry) => [entry.server, entry]));
      // A server the brain did not check (its saved copy is off, or not a URL
      // server) is not left on "Checking…".
      const checkedAt = new Date().toISOString();
      for (const server of targets) {
        if (!answered.has(server.name)) answered.set(server.name, { server: server.name, state: "failed", message: "Not checked. Retry, or reopen this page.", checkedAt });
      }
      answers = answered;
      if (result.value.repaired.length) void reloadRef.current();
    } catch (error) {
      // No answer is a failed check with Retry, never "Connected" and never
      // an endless "Checking…".
      captureError(error, { fingerprint: ["mcp_registry", "connections"] });
      const message = plainErrorText(error, `${BRAND.NAME} couldn't check the connection.`);
      const checkedAt = new Date().toISOString();
      answers = new Map(targets.map((server) => [server.name, { server: server.name, state: "failed", message, checkedAt }]));
    }
    setConnections((current) => {
      const next = new Map(current);
      for (const [name, entry] of answers) if (isNewest(name)) next.set(name, entry);
      return next;
    });
    setChecking((current) => new Set([...current].filter((name) => !(ids.has(name) && isNewest(name)))));
  }, [inView]);

  const reload = useCallback(async (syncFirst = false): Promise<void> => {
    const seq = ++loadSeq.current;
    setReloading(true);
    let next: McpRegistryView;
    try {
      next = await readAll(syncFirst);
    } catch (error) {
      next = { ...EMPTY, phase: "unavailable", message: plainErrorText(error, `${BRAND.NAME} couldn't read the MCP servers.`) };
    }
    if (seq === loadSeq.current) {
      // A detail page only checks its own servers and skips the provider
      // scan. Retain the last scan until the list can refresh it.
      setView((previous) => focus && next.phase === "ready"
        ? { ...next, checkedFor: focus, found: previous.found, skipped: previous.skipped }
        : next);
      setReloading(false);
      serversRef.current = next.servers;
      contextRef.current = next.context;
      const names = new Set(next.servers.map((server) => server.name));
      setConnections((current) => ([...current.keys()].some((name) => !names.has(name))
        ? new Map([...current].filter(([name]) => names.has(name)))
        : current));
      if (next.phase === "ready") void loadConnections(next.servers, false, undefined, next.context, next.off);
    }
  }, [focus, loadConnections, readAll]);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  const recheck = useCallback(async (name?: string) => {
    await loadConnections(serversRef.current, true, name, contextRef.current, view.off);
  }, [loadConnections, view.off]);

  // A status belongs to a specific account and project. Late answers from
  // the previous selection must not repopulate a reused server name.
  useEffect(() => {
    checkIds.current.clear();
    setConnections(new Map());
    setChecking(new Set());
    setView(EMPTY);
    serversRef.current = [];
    contextRef.current = EMPTY.context;
  }, [owner, projectRoot, remoteOrigin, remoteProjectKeys]);

  useEffect(() => {
    if (!enabled) return;
    void reload();
    return () => {
      loadSeq.current += 1;
    };
  }, [enabled, owner, reload]);

  // A server added, edited or repaired elsewhere (an agent's `daex mcp
  // servers add`, another computer, a transport repair) shows up without
  // leaving the page. One read for a burst of changes.
  useEffect(() => {
    if (!enabled || !isAdeAvailable(window.ade?.accountSettings)) return;
    const onChanged = window.ade.accountSettings.onChanged;
    if (!isAdeAvailable(onChanged)) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = onChanged(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void reloadRef.current();
      }, 400);
    });
    return () => {
      if (timer) clearTimeout(timer);
      stop();
    };
  }, [enabled]);

  /**
   * One change to the list, applied to the brain's copy as it is NOW rather
   * than as this page last read it, so two computers editing different servers
   * do not undo each other. `change` returns the new list, or a sentence.
   */
  const writeServers = useCallback(async (
    change: (current: McpRegistryServer[]) => McpRegistryServer[] | string,
  ): Promise<string | null> => {
    const settings = window.ade?.accountSettings;
    if (!settings) return NO_BRIDGE;
    const row = await settings.get({ scope: ACCOUNT_SCOPE_ALL, key: MCP_SERVERS_SETTING_KEY });
    if (!row.ok) return row.message;
    const next = change(normalizeMcpRegistry(row.value));
    if (typeof next === "string") return next;
    await mcpSettingsStore(owner).set({ scope: ACCOUNT_SCOPE_ALL, key: MCP_SERVERS_SETTING_KEY }, next, row.value);
    return null;
  }, [owner]);

  /** Adds a name to, or takes it out of, one "switched off here" list. */
  const writeOff = useCallback(async (
    { inherited, ...target }: OffTarget,
    name: string,
    off: boolean,
  ): Promise<string | null> => {
    const settings = window.ade?.accountSettings;
    if (!settings) return NO_BRIDGE;
    const row = await settings.get(target);
    if (!row.ok) return row.message;
    const current = normalizeMcpOffList(row.value ?? inherited);
    if (current.includes(name) === off) return null;
    const next = off ? [...current, name] : current.filter((entry) => entry !== name);
    await mcpSettingsStore(owner).set(target, next, row.value);
    return null;
  }, [owner]);

  /** Runs one change, then shows what the brain holds now, whatever the outcome. */
  const mutate = useCallback(async (run: () => Promise<string | null>): Promise<string | null> => {
    if (isWebClientMode()) return NO_BRIDGE;
    // A returned refusal and a thrown error read the same way.
    let outcome: unknown;
    try {
      outcome = await run();
    } catch (error) {
      outcome = error;
    }
    await reload();
    return outcome == null ? null : plainErrorText(outcome, `${BRAND.NAME} couldn't save the MCP server change.`);
  }, [reload]);

  const offTarget = useCallback((level: "machine" | "project"): OffTarget | null => {
    if (level === "machine") {
      return view.context.deviceOffKey ? { scope: ACCOUNT_SCOPE_ALL, key: view.context.deviceOffKey, inherited: [] } : null;
    }
    return view.context.repoScope
      ? { scope: view.context.repoScope, key: MCP_OFF_SETTING_KEY, inherited: view.off.project }
      : null;
  }, [view.context, view.off.project]);

  const saveServer = useCallback((
    draft: McpRegistryServer,
    secrets: readonly McpSecretValue[],
    mode: "create" | "edit",
    options: McpSaveOptions = {},
  ) => mutate(async () => {
    const registry = window.ade?.mcpRegistry;
    if (!isAdeAvailable(registry)) return NO_BRIDGE;
    if ((draft.where?.machines.length ?? 0) > MAX_MACHINES_IN_LIST || (draft.projects?.projects.length ?? 0) > MAX_PROJECTS_IN_LIST) {
      return `Choose up to ${MAX_MACHINES_IN_LIST} computers or ${MAX_PROJECTS_IN_LIST} projects. No access changes were saved.`;
    }
    const normalized = normalizeMcpRegistryServer(draft);
    const original = options.original ?? view.servers.find((existing) => existing.name === draft.name);
    const server = normalized && mode === "edit" && original
      ? { ...normalized, connectionId: original.connectionId, groupId: original.groupId }
      : normalized;
    if (!server) return `${BRAND.NAME} can't save that server. Check its name and its command or URL.`;
    const settings = window.ade?.accountSettings;
    if (!settings) return NO_BRIDGE;
    if (mode === "create") {
      await registerMcpConnection({
        store: mcpSettingsStore(owner),
        reviewedServers: view.servers,
        server,
        choice: options.choice,
        prepare: options.authorize || secrets.length ? async (reserved) => {
          if (options.authorize) {
            const cancel = () => { void registry.cancelSignIn({ server: reserved.name }); };
            options.signal?.throwIfAborted();
            options.signal?.addEventListener("abort", cancel, { once: true });
            try {
              const outcome = await signInToMcpServer(reserved);
              if (!outcome.ok) throw new Error(outcome.cancelled ? "Sign-in cancelled." : outcome.message);
              options.signal?.throwIfAborted();
            } finally {
              options.signal?.removeEventListener("abort", cancel);
            }
          }
          for (const secret of secrets) {
            if (!secret.value.length) continue;
            const stored = await registry.setSecret({ ...secret, server: reserved.name, connectionId: reserved.connectionId, where: reserved.where ?? null });
            if (!stored.ok) throw new Error(stored.message);
          }
        } : undefined,
        discard: async (reserved) => {
          const result = await registry.pruneSecrets({ server: reserved.name, connectionId: reserved.connectionId, keep: null });
          if (!result.ok) throw new Error(result.message);
        },
      });
      markFoundHere("mcp-once");
      return null;
    }
    const currentRow = await settings.get({ scope: ACCOUNT_SCOPE_ALL, key: MCP_SERVERS_SETTING_KEY });
    if (!currentRow.ok) return currentRow.message;
    const currentServers = normalizeMcpRegistry(currentRow.value);
    const existingServer = currentServers.find((entry) => entry.name === server.name);
    if (!existingServer || !original || JSON.stringify(existingServer) !== JSON.stringify(normalizeMcpRegistryServer(original))) {
      return MCP_EDIT_CONFLICT;
    }
    if (server.label && server.label !== existingServer.label && currentServers.some((entry) =>
      entry !== existingServer && mcpServiceKey(entry) === mcpServiceKey(server)
      && (entry.label || entry.name).trim().toLowerCase() === server.label!.toLowerCase())) {
      return "Choose a different name for this account.";
    }
    const whereChanged = !sameWhereScope(existingServer.where, server.where);
    const projectsChanged = !sameProjectsScope(existingServer.projects, server.projects);
    checkMcpSettingSize(currentServers.map((entry) => entry === existingServer ? server : entry));
    // Security ordering for scope + credential writes:
    // Compute the intersection of the previous and next computer scopes.
    // - Any computer being REMOVED is excluded from the vault BEFORE `writeServers`.
    // - Any computer being ADDED is withheld from both existing and newly-entered
    //   secrets until AFTER `writeServers` succeeds (then widened via `syncWhere`).
    const preSaveWhere = whereChanged
      ? intersectWhereScopes(existingServer.where, server.where)
      : (existingServer.where ?? null);
    // Reject `except ∩ except` intersections that exceed the 64-machine wire
    // cap before any side effects so normalization can never silently drop an exclusion.
    if (preSaveWhere && preSaveWhere.mode === "except" && preSaveWhere.machines.length > MAX_MACHINES_IN_LIST) {
      return "Too many excluded computers to update in one step. Switch to Only selected computers instead.";
    }
    const needsPreSaveSync = whereChanged && !sameWhereScope(existingServer?.where, preSaveWhere);
    // Reconcile vault `where_scope` after `writeServers` on every edit so:
    // 1. Widening changes apply only after the settings write succeeds.
    // 2. Retrying after an interrupted post-save `syncWhere` heals credentials
    //    even though `mcp.servers` already holds the updated scope.
    // 3. Any credential created concurrently on another device during a
    //    narrowing window is immediately restricted to the final `server.where`.
    // A project-only edit or rename has no effect on credential delivery.
    // A retry with unchanged metadata still reconciles an interrupted save.
    const fieldsChanged = JSON.stringify([server.headerNames, server.envNames]) !== JSON.stringify([existingServer.headerNames, existingServer.envNames]);
    const needsPostSaveSync = whereChanged || fieldsChanged || secrets.length > 0
      || (!projectsChanged && existingServer.label === server.label);
    if (needsPreSaveSync && typeof registry.syncWhere === "function") {
      const synced = await registry.syncWhere({ server: server.name, connectionId: server.connectionId, where: preSaveWhere });
      if (!synced.ok) return synced.message;
    }
    // Values first: once the server is in the list the next chat starts it,
    // and it must find its values already there — tagged with `preSaveWhere`
    // so neither removed computers nor newly-added computers receive a secret
    // early if `writeServers` fails.
    for (const secret of secrets) {
      if (!secret.value.length) continue;
      const stored = await registry.setSecret({
        server: server.name,
        connectionId: server.connectionId,
        field: secret.field,
        name: secret.name,
        value: secret.value,
        where: preSaveWhere,
      });
      if (!stored.ok) return stored.message;
    }
    const written = await writeServers((current) => {
      const index = current.findIndex((entry) => entry.name === server.name);
      if (index < 0 || JSON.stringify(current[index]) !== JSON.stringify(existingServer)) return MCP_EDIT_CONFLICT;
      return current.map((entry, at) => (at === index ? server : entry));
    });
    if (written) return written;
    // Now that the server list update landed, widen all credentials (existing
    // and newly written) to the final `server.where`.
    if (needsPostSaveSync && typeof registry.syncWhere === "function") {
      const synced = await registry.syncWhere({ server: server.name, connectionId: server.connectionId, where: server.where ?? null });
      if (!synced.ok) return synced.message;
    }
    // Older per-device and repository exclusions are independent decisions.
    // A change to the shared defaults must never clear those implicitly.
    if (fieldsChanged) {
      const result = await registry.pruneSecrets({ server: server.name, connectionId: server.connectionId, keep: server });
      if (!result.ok) return result.message;
    }
    return null;
  }), [mutate, owner, view.servers, writeServers]);

  const removeServer = useCallback((name: string) => mutate(async () => {
    const registry = window.ade?.mcpRegistry;
    if (!isAdeAvailable(registry)) return NO_BRIDGE;
    const original = view.servers.find((entry) => entry.name === name);
    const written = await writeServers((current) => {
      const existing = current.find((entry) => entry.name === name);
      if (!existing || !original || JSON.stringify(existing) !== JSON.stringify(original)) return MCP_EDIT_CONFLICT;
      return current.filter((entry) => entry !== existing);
    });
    if (written) return written;
    // A later server of the same name must not start out switched off here.
    for (const level of ["machine", "project"] as const) {
      const target = offTarget(level);
      if (!target) continue;
      // This legacy bookkeeping is best effort. Failure must never skip
      // removing the connection's credentials from the vault.
      try {
        const message = await writeOff(target, name, false);
        if (message) throw new Error(message);
      } catch (error) {
        captureError(error, { fingerprint: ["mcp_registry", "remove-off-list"], handled: true });
      }
    }
    const pruned = await registry.pruneSecrets({ server: name, connectionId: original?.connectionId, keep: null });
    return pruned.ok ? null : `${name} was removed, but its saved values were not: ${pruned.message}`;
  }), [mutate, offTarget, view.servers, writeOff, writeServers]);

  const setLevel = useCallback((name: string, level: McpRegistryLevel, on: boolean) => mutate(async () => {
    if (level === "account") {
      return await writeServers((current) => current.map((entry) => (entry.name === name ? { ...entry, enabled: on } : entry)));
    }
    const target = offTarget(level);
    if (!target) {
      return level === "machine"
        ? `This computer has no sync identity yet. Sign in to ${BRAND.NAME} on it first.`
        : `This project has no git remote, so ${BRAND.NAME} can't tell it apart on your other computers.`;
    }
    return await writeOff(target, name, !on);
  }), [mutate, offTarget, writeOff, writeServers]);

  const setSecret = useCallback((server: string, field: McpSecretField, name: string, value: string) => mutate(async () => {
    const registry = window.ade?.mcpRegistry;
    if (!isAdeAvailable(registry)) return NO_BRIDGE;
    // Main-process `mcpRegistryService.setSecret` resolves the server's freshest
    // `where` scope directly from the cache so secrets inherit restrictions atomically.
    const target = view.servers.find((s) => s.name === server);
    if (!target) return MCP_EDIT_CONFLICT;
    const stored = await registry.setSecret({ server, connectionId: target.connectionId, field, name, value });
    return stored.ok ? null : stored.message;
  }), [mutate, view.servers]);

  const importFound = useCallback((found: McpFoundServer, name: string, scope: { where: WhereScope; projects: ProjectsScope }, choice?: McpAccountChoice) => mutate(async () => {
    const registry = window.ade?.mcpRegistry;
    if (!isAdeAvailable(registry)) return NO_BRIDGE;
    const other = view.servers.find((item) => sameMcpServerTarget(item, found));
    const server = normalizeMcpRegistryServer({
      ...found, name, ...scope, enabled: true,
      ...(other && !matchMcpCatalogue(other) ? { groupId: other.groupId ?? other.name } : {}),
    });
    if (!server) return "Choose a valid server name and try again.";
    await registerMcpConnection({
      store: mcpSettingsStore(owner),
      reviewedServers: view.servers,
      server, choice,
      prepare: async (reserved) => {
        const imported = await registry.import({
          name: found.name, provider: found.providers[0], expected: reserved, projectRoot, ...scope,
        });
        if (!imported.ok) throw new Error(imported.message);
      },
      discard: async (reserved) => {
        const result = await registry.pruneSecrets({ server: name, connectionId: reserved.connectionId, keep: null });
        if (!result.ok) throw new Error(result.message);
      },
    });
    markFoundHere("mcp-once");
    return null;
  }), [mutate, owner, projectRoot, view.servers]);

  const signIn = useCallback(async (server: McpRegistryServer): Promise<McpSignInOutcome> => {
    const outcome = await signInToMcpServer(server);
    await reload();
    return outcome;
  }, [reload]);

  const cancelSignIn = useCallback((name: string) => {
    if (isAdeAvailable(window.ade?.mcpRegistry?.cancelSignIn)) void window.ade.mcpRegistry.cancelSignIn({ server: name });
  }, []);

  const signOut = useCallback((name: string) => mutate(async () => {
    const registry = window.ade?.mcpRegistry;
    if (!isAdeAvailable(registry)) return NO_BRIDGE;
    const target = view.servers.find((s) => s.name === name);
    if (!target) return MCP_EDIT_CONFLICT;
    const result = await registry.signOut({ server: name, connectionId: target.connectionId });
    return result.ok ? null : result.message;
  }), [mutate, view.servers]);

  return useMemo(() => ({
    ...view,
    // A partial set of held keys says nothing about other services.
    check: view.checkedFor && view.checkedFor !== focus ? null : view.check,
    connections, checking, recheck, reloading, reload, saveServer, removeServer,
    setLevel, setSecret, importFound, signIn, cancelSignIn, signOut,
  }), [view, focus, connections, checking, recheck, reloading, reload, saveServer, removeServer,
    setLevel, setSecret, importFound, signIn, cancelSignIn, signOut]);
}

/** The secret values of one server this computer does not hold, as `field` + `name`. */
export function missingMcpSecrets(
  server: McpRegistryServer,
  heldSecretKeys: ReadonlySet<string>,
): Array<{ field: McpSecretField; name: string }> {
  return [
    ...server.envNames.map((name) => ({ field: "env" as const, name })),
    ...server.headerNames.map((name) => ({ field: "header" as const, name })),
  ].filter((entry) => !heldSecretKeys.has(mcpSecretVaultKey(server, entry.field, entry.name)));
}
