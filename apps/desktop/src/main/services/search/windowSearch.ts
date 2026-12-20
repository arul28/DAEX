import { reportSearchFailure } from "../../../shared/searchDiagnostics";
import { pathsEqual } from "../shared/pathCompare";
import { savedRepositoryCopyKey } from "../../../shared/windowRepositoryTabs";
import { persistableRemoteProjectIconDataUrl } from "../state/globalState";
import { randomUUID } from "node:crypto";
import type { BrowserWindow, ipcMain, IpcMainInvokeEvent } from "electron";
import { pickLiveCheckout } from "../../../shared/crossMachineHandoff";
import { IPC } from "../../../shared/ipc";
import { isValidRepoRelativePath, parseDeeplink } from "../../../shared/deeplinks";
import { remoteProjectBindingKey } from "../../../shared/projectIdentity";
import { sanitizeRendererProjectBinding } from "../../../shared/projectBinding";
import { connectionMachineKey } from "../../../shared/repositoryTab";
import { isSearchDocKind } from "../../../shared/types/search";
import type {
  OpenProjectBinding, RemoteRuntimeConnectionStatus, RemoteRuntimeProjectRecord,
  SearchQueryArgs, SearchQueryResult, SearchResultItem,
} from "../../../shared/types";
import type {
  OpenSearchResultArgs, OpenSearchResultRequest, ProjectWindowTabs, SavedRepositoryTabCopy,
  SavedWindowRepositoryTabs,
} from "../../../shared/windowRepositoryTabs";

type Project = Pick<RemoteRuntimeProjectRecord, "rootPath" | "projectId" | "displayName" | "gitOriginUrl" | "lastOpenedAt" | "exists">;
type WindowSearchDeps = {
  handle: typeof ipcMain.handle;
  windows: () => BrowserWindow[];
  strip: (id: number) => SavedWindowRepositoryTabs | undefined;
  active: (id: number) => SavedRepositoryTabCopy | null;
  localProjects: () => readonly Project[];
  connections: () => readonly RemoteRuntimeConnectionStatus[];
  refreshProjects: (targetId: string) => Promise<void>;
  queryLocal: (projectId: string, args: SearchQueryArgs) => Promise<SearchQueryResult>;
  open: (pin: OpenProjectBinding) => Promise<number | null>;
  focus: (win: BrowserWindow) => void;
};

function matches(copy: SavedRepositoryTabCopy | null, pin: OpenProjectBinding): boolean {
  if (!copy) return false;
  if (copy.kind === "local") return pin.kind === "local" && pathsEqual(copy.rootPath, pin.rootPath);
  return pin.kind === "remote" && copy.binding.targetId === pin.targetId
    && copy.binding.projectId === pin.projectId && copy.binding.rootPath === pin.rootPath;
}

function projectPin(project: Project, connection?: RemoteRuntimeConnectionStatus): OpenProjectBinding {
  const { projectId, rootPath, displayName, gitOriginUrl } = project;
  if (!connection) {
    return { kind: "local", rootPath, displayName, key: `local:${rootPath}` };
  }
  const { target } = connection;
  return {
    kind: "remote", key: remoteProjectBindingKey(target.id, projectId),
    targetId: target.id, runtimeName: target.name, hostname: target.hostname, transport: target.transport ?? "ssh",
    projectId, rootPath, displayName, gitOriginUrl,
  };
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && !!value.trim() && !value.includes("\0");
}

// Discard renderer-added fields such as sourcePin. File results must be
// repository-relative, even when the destination is a different computer.
function readItem(item: SearchResultItem): SearchResultItem | null {
  if (!isSearchDocKind(item?.kind) || !validId(item.id)
    || (item.projectId !== undefined && !validId(item.projectId))
    || (item.projectRoot !== undefined && !validId(item.projectRoot))
    || (item.laneId != null && !validId(item.laneId))
    || (item.sessionId != null && !validId(item.sessionId))
    || typeof item.deepLink !== "string" || item.deepLink.length > 16384
    || typeof item.title !== "string" || typeof item.snippet !== "string"
    || typeof item.updatedAt !== "string" || !Array.isArray(item.matchRanges)) return null;
  if ((item.kind === "chat" || item.kind === "terminal") && !item.sessionId) return null;
  if (item.kind === "file") {
    const link = parseDeeplink(item.deepLink);
    if (!link.ok || link.target.kind !== "file" || !isValidRepoRelativePath(link.target.path)) return null;
  }
  return {
    kind: item.kind, id: item.id, title: item.title, snippet: item.snippet, updatedAt: item.updatedAt,
    deepLink: item.deepLink, laneId: item.laneId ?? null, sessionId: item.sessionId ?? null,
    laneName: typeof item.laneName === "string" ? item.laneName : null,
    matchRanges: item.matchRanges.filter((r) => Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end))
      .map(({ start, end }) => ({ start, end })),
    ...(item.projectId ? { projectId: item.projectId } : {}),
    ...(item.projectRoot ? { projectRoot: item.projectRoot } : {}),
    ...(typeof item.projectName === "string" ? { projectName: item.projectName } : {}),
  };
}

export function registerWindowSearch(deps: WindowSearchDeps) {
  const windowById = (id: number) => deps.windows().find((win) => win.id === id);
  // The trusted URL check on handle also admits auxiliary windows. Only a
  // live project window's own main frame may initiate, claim or answer here.
  const sender = (event: IpcMainInvokeEvent) => deps.windows().find((win) =>
    win.webContents === event.sender && event.senderFrame === win.webContents.mainFrame);
  const tab = (windowId: number, id: string) => deps.strip(windowId)?.tabs.find((entry) => entry.id === id);
  const connected = () => deps.connections().filter((c) =>
    c.state === "connected" && !c.cloudResting && !c.hostGoingAway && !c.hostUpdating);

  // The source pin names a machine. Resolve both source and destination
  // against that machine's registry. Never fall back from one supplied
  // identifier to another, or use the host OS to normalize a peer's paths.
  const resolve = async (pin: OpenProjectBinding, item?: SearchResultItem): Promise<OpenProjectBinding | null> => {
    const find = (projects: readonly Project[], connection?: RemoteRuntimeConnectionStatus) => {
      const sameRoot = (a: string, b: string) => pin.kind === "local" ? pathsEqual(a, b) : a === b;
      const source = projects.find((p) => sameRoot(p.rootPath, pin.rootPath) && p.exists !== false
        && (pin.kind === "local" || p.projectId === pin.projectId));
      if (!source) return null;
      const id = item?.projectId ?? (item?.kind === "project" ? item.id.slice("project:".length) : undefined);
      const project = id || item?.projectRoot
        ? projects.find((p) => (!id || p.projectId === id) && (!item?.projectRoot || sameRoot(p.rootPath, item.projectRoot)))
        : source;
      if (!project || project.exists === false || (item?.kind === "project" && item.id !== `project:${project.projectId}`)) return null;
      return projectPin(project, connection);
    };
    if (pin.kind === "local") return find(deps.localProjects());
    const peer = () => connected().find((c) => c.target.id === pin.targetId);
    const connection = peer();
    if (!connection) return null;
    const match = find(connection.projects, connection);
    if (match) return match;
    // A search can know about a project registered after the connection's handshake.
    await deps.refreshProjects(pin.targetId);
    const refreshed = peer();
    return refreshed ? find(refreshed.projects, refreshed) : null;
  };

  deps.handle(IPC.appListSearchPins, (event): OpenProjectBinding[] => {
    const origin = sender(event);
    if (!origin) return [];
    const active = [origin, ...deps.windows().filter((w) => w !== origin)].map((w) => deps.active(w.id));
    const pins = new Map<string, OpenProjectBinding>();
    const add = (projects: readonly Project[], connection?: RemoteRuntimeConnectionStatus) => {
      const key = connection ? `remote:${connectionMachineKey(connection)}` : "local";
      if (pins.has(key)) return;
      const project = pickLiveCheckout(projects);
      if (project && project.exists !== false) pins.set(key, projectPin(project, connection));
    };
    const local = deps.localProjects();
    const peers = connected();
    // Prefer the asking window, then another live window, then a registered
    // copy on a machine with no window at all. No connection or project open.
    for (const copy of active) {
      if (copy?.kind === "local") add(local.filter((p) => pathsEqual(p.rootPath, copy.rootPath)));
      if (copy?.kind === "remote") {
        const peer = peers.find((c) => c.target.id === copy.binding.targetId);
        if (peer) add(peer.projects.filter((p) =>
          p.projectId === copy.binding.projectId && p.rootPath === copy.binding.rootPath), peer);
      }
    }
    add(local);
    for (const connection of peers) add(connection.projects, connection);
    return [...pins.values()];
  });

  // Home may have no bound project. This narrow read never adds its root to
  // the caller's authorized runtime roots or invokes a renderer-chosen action.
  deps.handle(IPC.appQueryLocalSearch, (event, input: { rootPath: string; args: SearchQueryArgs }) => {
    const args = input?.args;
    if (!sender(event) || args?.allProjects !== true || typeof args.query !== "string") {
      return { results: [], totalByKind: {}, nextCursor: null };
    }
    const project = typeof input.rootPath === "string"
      ? deps.localProjects().find((p) => pathsEqual(p.rootPath, input.rootPath) && p.exists !== false)
      : undefined;
    if (!project) return { results: [], totalByKind: {}, nextCursor: null };
    return deps.queryLocal(project.projectId, {
      allProjects: true, query: args.query,
      ...(args.paletteSource === "index" || args.paletteSource === "live" ? { paletteSource: args.paletteSource } : {}),
      ...(typeof args.projectFilter === "string" ? { projectFilter: args.projectFilter } : {}),
      ...(Array.isArray(args.kinds) ? { kinds: args.kinds.filter(isSearchDocKind) } : {}),
      ...(typeof args.laneId === "string" ? { laneId: args.laneId } : {}),
      ...(Number.isFinite(args.limit) ? { limit: args.limit } : {}),
      ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}),
    });
  });

  deps.handle(IPC.appListOtherWindowTabs, (event, options?: { includeIcons?: boolean }): ProjectWindowTabs[] => {
    const origin = sender(event);
    if (!origin) return [];
    // Saved bindings intentionally omit images. Only open pickers need the live thumbnails.
    const icons = new Map<string, string>();
    if (options?.includeIcons === true) {
      for (const { target, projects } of connected()) {
        for (const project of projects) {
          if (project.icon?.dataUrl) icons.set(remoteProjectBindingKey(target.id, project.projectId), project.icon.dataUrl);
        }
      }
    }
    return deps.windows().filter((win) => win !== origin).map((win) => {
      const strip = deps.strip(win.id);
      return {
        windowId: win.id,
        tabs: (strip?.tabs ?? []).map(({ id, displayName, copy }) => ({
          id, displayName, copyKey: savedRepositoryCopyKey(copy),
          // Focus checks only need to know whether there are tabs.
          ...(options?.includeIcons === true && copy?.kind === "remote"
            ? { iconDataUrl: persistableRemoteProjectIconDataUrl(
                icons.get(remoteProjectBindingKey(copy.binding.targetId, copy.binding.projectId)) ?? copy.binding.iconDataUrl,
              ) }
            : {}),
        })),
      };
    });
  });

  // At most one navigation involving a window can be in flight. Superseding
  // a request or losing either renderer also cancels a claimed delivery.
  type Route = { current: boolean; retire?: () => void };
  type Payload = { tabId: string; waitForBinding: boolean } | OpenSearchResultRequest;
  const routes = new Map<number, Route>();
  const tickets = new Map<string, {
    target: BrowserWindow;
    payload: Payload;
    valid: () => boolean;
    claimed: boolean;
    finish: (ok: boolean) => void;
  }>();
  const invalidate = (id: number) => {
    const route = routes.get(id);
    if (!route) return;
    route.current = false;
    route.retire?.();
    routes.delete(id);
  };
  const reserve = (route: Route, win: BrowserWindow) => {
    if (routes.get(win.id) === route) return;
    invalidate(win.id);
    routes.set(win.id, route);
  };
  const navigate = async (event: IpcMainInvokeEvent, run: (origin: BrowserWindow, route: Route) => Promise<boolean>) => {
    const origin = sender(event);
    if (!origin) return false;
    const route: Route = { current: true };
    reserve(route, origin);
    try {
      return await run(origin, route) && route.current;
    } catch {
      reportSearchFailure("navigate");
      return false;
    } finally {
      for (const [id, pending] of routes) if (pending === route) routes.delete(id);
    }
  };
  deps.handle(IPC.appClaimWindowNavigation, (event, ticket: string) => {
    const entry = tickets.get(ticket);
    if (!entry || entry.claimed || sender(event) !== entry.target) return null;
    if (!entry.valid()) {
      entry.finish(false);
      return null;
    }
    entry.claimed = true;
    return entry.payload;
  });
  deps.handle(IPC.appAnswerWindowNavigation, (event, ticket: string, ok: boolean) => {
    const entry = tickets.get(ticket);
    if (entry?.claimed && sender(event) === entry.target) entry.finish(ok === true);
  });
  const deliver = (
    route: Route, target: BrowserWindow, payload: Payload, valid: () => boolean,
  ) => new Promise<boolean>((done) => {
    const ticket = randomUUID();
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      tickets.delete(ticket);
      route.retire = undefined;
      done(ok);
    };
    const retire = () => {
      const claimed = tickets.get(ticket)?.claimed;
      finish(false);
      if (!claimed || !windowById(target.id)) return;
      try {
        target.webContents.send(IPC.appRetireWindowNavigation, ticket);
      } catch {
        if (!target.isDestroyed()) reportSearchFailure("send");
      }
    };
    const timer = setTimeout(retire, 15_000);
    route.retire = retire;
    tickets.set(ticket, { target, payload, valid, claimed: false, finish });
    try {
      target.webContents.send("tabId" in payload ? IPC.appActivateProjectTab : IPC.appOpenSearchResult, ticket);
    } catch {
      if (!target.isDestroyed()) reportSearchFailure("send");
      finish(false);
    }
  });

  deps.handle(IPC.appFocusWindowTab, (event, target: { windowId: number; tabId: string }) =>
    navigate(event, async (origin, route) => {
      const win = windowById(target?.windowId);
      if (!win || win === origin) return false;
      const id = target.tabId;
      if (!tab(win.id, id)) return false;
      reserve(route, win);
      deps.focus(win);
      return deliver(route, win, { tabId: id, waitForBinding: false }, () => !!tab(win.id, id));
    }));

  const open = async (pin: OpenProjectBinding, route: Route) => {
    const id = await deps.open(pin);
    if (id == null || !route.current || !matches(deps.active(id), pin)) return null;
    return windowById(id);
  };
  deps.handle(IPC.appOpenTabInNewWindow, (event, target: { windowId: number | null; tabId: string }) =>
    navigate(event, async (origin, route) => {
      const win = target?.windowId === null ? origin : windowById(target?.windowId);
      if (!win) return false;
      const copy = tab(win.id, target.tabId)?.copy;
      if (!copy) return false;
      const source = copy.kind === "local" ? sanitizeRendererProjectBinding(copy, () => null) : copy.binding;
      const pin = source && await resolve(source);
      if (!pin || !route.current || !windowById(win.id) || !matches(tab(win.id, target.tabId)?.copy ?? null, pin)) return false;
      const opened = await open(pin, route);
      if (!opened) return false;
      deps.focus(opened);
      return true;
    }));

  deps.handle(IPC.appOpenSearchResult, (event, args: OpenSearchResultArgs) =>
    navigate(event, async (origin, route) => {
      const source = sanitizeRendererProjectBinding(args?.pin, () => null);
      const item = readItem(args?.item);
      if (!source || !item || (args.newWindow !== undefined && typeof args.newWindow !== "boolean")) return false;
      const pin = await resolve(source, item);
      if (!pin || !route.current) return false;
      const active = (win: BrowserWindow) => matches(deps.active(win.id), pin);
      const background = (win: BrowserWindow) => deps.strip(win.id)?.tabs.find((t) => matches(t.copy, pin));
      const windows = args.newWindow ? [] : [origin, ...deps.windows().filter((w) => w !== origin)];
      const target = windows.find(active) ?? windows.find(background) ?? await open(pin, route);
      if (!target || !route.current) return false;
      reserve(route, target);
      // A project can still be bound underneath Home, a machine page or
      // a new-tab cover. A project-only hit must reveal its actual tab.
      const id = background(target)?.id;
      if (!active(target) || (item.kind === "project" && id)) {
        // A warm tab can appear before main is bound. A result needs the
        // confirmed binding before its payload can be released.
        if (!id || !await deliver(route, target, { tabId: id, waitForBinding: true },
          () => matches(tab(target.id, id)?.copy ?? null, pin))) return false;
      }
      if (!route.current || !active(target)) return false;
      const request: OpenSearchResultRequest = {
        item, pin, ...(typeof args.query === "string" ? { query: args.query } : {}),
      };
      // Keep the picker in front on failure. A switch that has already started
      // cannot safely be reversed here: a newer selection may own that window.
      if (!await deliver(route, target, request, () => active(target)) || !route.current || !active(target)) return false;
      deps.focus(target);
      return true;
    }));

  return { invalidate };
}
