import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { isRecord, stringOrNull, optionalFiniteNumber } from "../../../../desktop/src/shared/agentObservationNormalizers";
import { resolveDesktopUserDataPath, resolveElectronAppDataPath } from "../../../../desktop/src/main/desktopUserDataPath";
import { normalizeAppPackageChannel } from "../../../../desktop/src/shared/packageChannel";
import { readGlobalStateForUpdate } from "../../../../desktop/src/main/services/state/globalState";
import { createBuiltInBrowserAgentAccessController } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserAgentAccess";
import { CdpTimeoutError } from "../../../../desktop/src/main/services/shared/cdpClient";
import { BUILT_IN_BROWSER_TAB_LIMIT_DEFAULT } from "../../../../desktop/src/shared/types/builtInBrowser";
import {
  createBuiltInBrowserNetworkLog, filterBuiltInBrowserConsoleLog, filterBuiltInBrowserNetworkLog,
  normalizeConsoleLogLimit, normalizeNetworkLogLimit, redactUrlUserInfoAndQuery,
} from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserCapabilities";
import { readTextSource, recordBrowserNetworkEvent } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserCdpPage";
import { CDP_NETWORK_FLOOD_MAX_PER_WINDOW, DiagnosticFloodGate } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserDiagnosticsGuard";
import { isAllowedNavigationUrl, normalizeBrowserUrl } from "../../../../desktop/src/main/services/builtInBrowser/builtInBrowserNavigation";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import { withDeadline, withTimeout } from "../../../../desktop/src/main/services/shared/withTimeout";
import { createUserBrowserAttachService, type UserBrowserAttachService } from "../../../../desktop/src/main/services/userBrowser/userBrowserAttachService";
import { launchLinuxChromium, linuxChromiumAvailable, type LinuxChromium } from "./linuxChromium";

type Input = Record<string, unknown>;
type Connection = Awaited<ReturnType<UserBrowserAttachService["attachOwned"]>>;

export function supportsHeadlessBrowser(platform: NodeJS.Platform, cloud: boolean, env: NodeJS.ProcessEnv): boolean {
  return platform === "linux" && (cloud || (!env.DISPLAY && !env.WAYLAND_DISPLAY));
}

// An icon-only control may have a computed accessible name but no DOM text
// (e.g. the alt text of a nested image). Supplement the returned copy only.
// Persisted handles still use the collector's exact pre-action guard.
async function withAccessibleNames(page: Connection["page"], result: Input) {
  const dom = result.dom;
  if (!isRecord(dom) || !Array.isArray(dom.elements)) return result;
  const elements = [...dom.elements];
  const unnamed = elements.filter((el) => isRecord(el) && !el.label && !el.text && el.selector
    && !el.framePath && !el.shadowPath && (el.tagName === "button" || el.tagName === "a")).slice(0, 12);
  if (!unnamed.length) return result;
  const { root } = await page.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
  await Promise.allSettled(unnamed.map(async (el) => {
    const { nodeIds } = await page.send<{ nodeIds: number[] }>("DOM.querySelectorAll", { nodeId: root.nodeId, selector: el.selector });
    if (nodeIds.length !== 1) return;
    const { nodes } = await page.send<{ nodes: { name?: { value?: string } }[] }>("Accessibility.getPartialAXTree", {
      nodeId: nodeIds[0], fetchRelatives: false,
    });
    const label = stringOrNull(nodes[0]?.name?.value)?.slice(0, 300);
    if (label) elements[elements.indexOf(el)] = { ...el, label };
  }));
  return { ...result, dom: { ...dom, elements } };
}

async function preparePage(browser: LinuxChromium, connection: Connection) {
  const { page, tabId } = connection;
  const log = {
    networkLoggingEnabled: true,
    networkLog: createBuiltInBrowserNetworkLog(),
    networkLogPending: new Map(),
    cdpNetworkFloodGate: new DiagnosticFloodGate({ maxPerWindow: CDP_NETWORK_FLOOD_MAX_PER_WINDOW }),
  };
  for (const method of ["Network.requestWillBeSent", "Network.responseReceived", "Network.loadingFinished", "Network.loadingFailed"]) {
    page.on(method, (event) => recordBrowserNetworkEvent(log, method, event));
  }
  let dialog: Input | null = null;
  page.on("Page.javascriptDialogOpening", (event) => {
    const response = dialog;
    dialog = null;
    const type = isRecord(event) ? event.type : null;
    void page.send("Page.handleJavaScriptDialog", {
      accept: response ? response.accept === true : type === "alert" || type === "beforeunload",
      ...(typeof response?.promptText === "string" ? { promptText: response.promptText } : {}),
    }).catch(() => {});
  });
  await Promise.all([
    browser.client.send("Browser.setDownloadBehavior", { behavior: "deny" }),
    page.send("Page.enable"),
    page.send("Page.setLifecycleEventsEnabled", { enabled: true }),
    page.send("Runtime.enable"),
    page.send("Network.enable"),
  ]);
  // Check redirects, subresources, frames, and workers as well as the URL passed to open.
  const guardFetch = async (channel: Connection["page"]) => {
    channel.on("Fetch.requestPaused", (event) => {
      if (!isRecord(event) || !isRecord(event.request)) return;
      const url = stringOrNull(event.request.url) ?? "";
      const allowed = isAllowedNavigationUrl(url) || /^(blob|data):/.test(url);
      void channel.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", {
        requestId: event.requestId, ...(!allowed ? { errorReason: "BlockedByClient" } : {}),
      }).catch(() => {});
    });
    await channel.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  };
  const closeSecondaryPage = (targetInfo: unknown) => {
    if (!isRecord(targetInfo)) return false;
    const id = stringOrNull(targetInfo.targetId);
    if (targetInfo.type === "page" && id && id !== tabId) {
      void browser.client.send("Target.closeTarget", { targetId: id }).catch(() => {});
      return true;
    }
    return false;
  };
  browser.client.on("Target.targetCreated", (event) => {
    if (isRecord(event)) closeSecondaryPage(event.targetInfo);
  });
  const onSubtargetAttached = (event: unknown) => {
    if (!isRecord(event)) return;
    if (closeSecondaryPage(event.targetInfo)) return;
    const subSessionId = stringOrNull(event.sessionId);
    if (!subSessionId) return;
    const sub = browser.client.session(subSessionId);
    void (async () => {
      try {
        await guardFetch(sub);
      } catch {
        // Not every auxiliary target supports Fetch.
      } finally {
        if (event.waitingForDebugger === true) {
          await sub.send("Runtime.runIfWaitingForDebugger").catch(() => {});
        }
      }
    })();
  };
  page.on("Target.attachedToTarget", onSubtargetAttached);
  browser.client.on("Target.attachedToTarget", onSubtargetAttached);
  await Promise.all([
    guardFetch(page),
    page.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
    browser.client.send("Target.setAutoAttach", {
      autoAttach: true, waitForDebuggerOnStart: true, flatten: true,
      filter: [{ type: "service_worker", exclude: false }, { type: "shared_worker", exclude: false }],
    }).catch(() => {}),
  ]);

  return {
    setDialog: (response: unknown) => { dialog = isRecord(response) ? response : null; },
    getConsoleLog(input: Input, url: string) {
      const all = connection.consoleEntries();
      const matched = filterBuiltInBrowserConsoleLog(all, input);
      return { tabId, url: redactUrlUserInfoAndQuery(url), recordedCount: all.length, suppressedCount: 0,
        matchedCount: matched.length, entries: matched.slice(-normalizeConsoleLogLimit(input.limit)) };
    },
    getNetworkLog(input: Input) {
      const matched = filterBuiltInBrowserNetworkLog(log.networkLog.list(), input);
      return { tabId, enabled: log.networkLoggingEnabled, recordedCount: log.networkLog.size,
        droppedCount: log.networkLog.droppedCount, matchedCount: matched.length, entries: matched.slice(-normalizeNetworkLogLimit(input.limit)) };
    },
    setNetworkLogging(input: Input) {
      log.networkLoggingEnabled = input.enabled === true;
      log.networkLogPending.clear();
      if (log.networkLoggingEnabled && input.clear !== false) {
        log.networkLog.clear();
        log.cdpNetworkFloodGate.reset();
      }
      return { tabId, enabled: log.networkLoggingEnabled, entryCount: log.networkLog.size };
    },
    async readText(input: Input) {
      const { frameTree } = await page.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
      const { executionContextId } = await page.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
      const source = readTextSource(stringOrNull(input.selector));
      const reply = await page.send<{ result: { value?: { text: string; source: string; url: string; title: string; error?: string } } }>("Runtime.evaluate", {
        expression: `({ ...${source}, url: location.href, title: document.title })`, contextId: executionContextId, returnByValue: true,
      });
      const value = reply.result.value;
      if (!value || value.error) throw new Error(value?.error ?? "Chromium could not read the page.");
      const totalChars = value.text.length;
      const offset = Math.min(totalChars, Math.max(0, Math.floor(optionalFiniteNumber(input.offset) ?? 0)));
      const size = Math.min(100_000, Math.max(1, Math.floor(optionalFiniteNumber(input.maxChars) ?? 20_000)));
      const text = value.text.slice(offset, offset + size);
      return { tabId, url: stringOrNull(value.url), title: stringOrNull(value.title), source: value.source,
        text, offset, totalChars, nextOffset: offset + text.length < totalChars ? offset + text.length : null };
    },
  };
}

type Tab = {
  id: string;
  url: string;
  title: string;
  isolated: boolean;
  browser: LinuxChromium;
  service: UserBrowserAttachService;
  connection: Connection;
  page: Awaited<ReturnType<typeof preparePage>>;
};
type Owner = {
  key: string;
  chat: string | null;
  lane: string | null;
  abort: AbortController;
  tabs: Map<string, Tab>;
  sessions: Map<string, Tab>;
  active: string | null;
  queue: Promise<void>;
};

// Read on each call so revocation takes effect in a running brain. Desktop's
// settings live in Electron userData even with a custom machine ADE_HOME.
// Only a missing file counts as defaults. Unreadable settings fail closed.
function assertBrowserAccess(owner: Owner, projectRoot: string) {
  const appDataPath = resolveElectronAppDataPath({ platform: "linux", homeDir: os.homedir() });
  const channel = normalizeAppPackageChannel(process.env.ADE_PACKAGE_CHANNEL);
  const dir = resolveDesktopUserDataPath({ appDataPath, channel: channel === "alpha" ? channel : null, isPackaged: true });
  const candidates = dir ? [dir] : [path.join(appDataPath, "ADE"), path.join(appDataPath, "ade-desktop")];
  for (const folder of candidates) {
    const saved = readGlobalStateForUpdate(path.join(folder, "ade-state.json")).builtInBrowserAgentAccess;
    if (!saved) continue;
    createBuiltInBrowserAgentAccessController({
      store: { read: () => saved, write: () => { throw new Error("Browser grants require DAEX Desktop."); } },
    }).assertUrlAccessSync(null, { chatSessionId: owner.chat, laneId: owner.lane, projectRoot });
  }
}

export type LinuxBrowserTabs = ReturnType<typeof createLinuxBrowserTabs>;

/** The local end of the forwarder. One supervised profile per tab, never a
 * discovered browser. Serialize each owner's operations, including cold opens. */
export function createLinuxBrowserTabs(deps: {
  projectRoot: string;
  logger: Logger;
  cloud: boolean;
  heldBy?: (lane: string) => string | null;
  launch?: typeof launchLinuxChromium;
}) {
  const owners = new Map<string, Owner>();
  const selections = new Map<string, { issued: number; selected: number; pending: number }>();
  let disposed = false;
  const keyFor = (input: Input) => JSON.stringify([stringOrNull(input.chatSessionId), stringOrNull(input.laneId)]);
  const forgetEmptyOwner = (owner: Owner, queue: Promise<void>) => {
    if (!owner.tabs.size && owner.queue === queue && owners.get(owner.key) === owner) owners.delete(owner.key);
  };
  const describeTab = (owner: Owner, tab: Tab) => ({
    id: tab.id, url: tab.url, title: tab.title, ownerChatSessionId: owner.chat, ownerLaneId: owner.lane,
    isolatedProfile: tab.id,
  });
  const status = (owner: Owner) => ({
    activeTabId: owner.active,
    tabs: [...owner.tabs.values()].map((tab) => describeTab(owner, tab)),
  });
  const close = async (owner: Owner, tab: Tab) => {
    if (!owner.tabs.delete(tab.id)) return;
    for (const [id, target] of owner.sessions) if (target === tab) owner.sessions.delete(id);
    if (owner.active === tab.id) owner.active = [...owner.tabs.keys()].at(-1) ?? null;
    tab.service.dispose();
    await tab.browser.close();
  };
  const release = (matches: (owner: Owner) => boolean) => {
    for (const [key, owner] of owners) {
      if (!matches(owner)) continue;
      owners.delete(key);
      owner.abort.abort();
      for (const tab of owner.tabs.values()) void close(owner, tab);
    }
  };
  const create = async (owner: Owner): Promise<Tab> => {
    if (owner.tabs.size >= BUILT_IN_BROWSER_TAB_LIMIT_DEFAULT) throw new Error("Close an unused browser tab before opening another.");
    const { signal } = owner.abort;
    const browser = await (deps.launch ?? launchLinuxChromium)({ cloud: deps.cloud, signal, logger: deps.logger });
    const service = createUserBrowserAttachService({ projectRoot: deps.projectRoot, logger: deps.logger, machineName: () => "this machine" });
    let tab: Tab | undefined;
    try {
      const connection = await service.attachOwned(browser.client, owner.chat ?? "terminal", owner.lane, () => {
        if (tab) {
          void close(owner, tab);
          const queue = owner.queue;
          void queue.then(() => forgetEmptyOwner(owner, queue));
        } else void browser.close();
      });
      const page = await preparePage(browser, connection);
      signal.throwIfAborted();
      if (browser.client.isClosed()) throw new Error("Chromium disconnected while opening a tab.");
      tab = { id: connection.tabId, url: "about:blank", title: "", isolated: false, browser, service, connection, page };
      owner.tabs.set(tab.id, tab);
      return tab;
    } catch (error) {
      service.dispose();
      await browser.close();
      throw error;
    }
  };

  async function run(owner: Owner, method: string, input: Input, claim: () => boolean): Promise<unknown> {
    owner.abort.signal.throwIfAborted();
    if (method === "showPanel" || ((owner.chat || owner.lane) && input.openPanel === true)) {
      throw new Error("Showing the browser panel requires DAEX Desktop.");
    }
    assertBrowserAccess(owner, deps.projectRoot);
    const held = owner.lane && deps.heldBy?.(owner.lane);
    if (held) throw new Error(held);
    const id = stringOrNull(input.tabId);
    const session = stringOrNull(input.sessionId);
    const opening = method === "navigate" || method === "createTab";
    let tab = session ? owner.sessions.get(session) : owner.tabs.get(id ?? owner.active ?? "");
    if ((id && id !== tab?.id) || (session && !tab)) throw new Error("No such browser tab or session for this caller.");
    if (method === "getStatus") return status(owner);
    const sessionInfo = (target: Tab, sessionId: string) => ({ ...target.connection.status(), id: sessionId, ownerChatSessionId: owner.chat });
    if (method === "listSessions") return { sessions: [...owner.sessions].map(([key, target]) => sessionInfo(target, key)) };
    let created = false;
    let url: string | undefined;
    if (opening) {
      if (input.localFile || stringOrNull(input.profile)) throw new Error("Local file previews and named profiles require DAEX Desktop.");
      url = normalizeBrowserUrl(stringOrNull(input.url) ?? (method === "createTab" ? "about:blank" : ""));
      if (!isAllowedNavigationUrl(url)) throw new Error("This browser URL is not allowed.");
      const fresh = method === "createTab" || input.newTab === true || input.isolated === true;
      if (fresh && (id || session)) throw new Error("A new or isolated tab cannot target an existing tab or session.");
      if (fresh || !tab || (!id && !session && (tab.isolated || input.background === true))) {
        tab = await create(owner);
        tab.isolated = input.isolated === true;
        created = true;
      }
    }
    if (!tab) throw new Error("Open a browser tab first.");
    const target = tab;
    if (method === "closeTab") {
      await close(owner, target);
      return { ...status(owner), closedTab: describeTab(owner, target) };
    }
    target.connection.touch();
    if (method === "switchTab") {
      if (claim()) owner.active = target.id;
      return status(owner);
    }
    if (method === "startSession") {
      const key = randomUUID();
      owner.sessions.set(key, target);
      return { session: sessionInfo(target, key) };
    }
    if (method === "endSession") {
      if (!session) throw new Error("Specify a browser session id with --browser-session.");
      owner.sessions.delete(session);
      return { session: { ...sessionInfo(target, session), endedAt: new Date().toISOString() } };
    }
    if (method === "getConsoleLog") return target.page.getConsoleLog(input, target.url);
    if (method === "getNetworkLog") return target.page.getNetworkLog(input);
    if (method === "setNetworkLogging") return target.page.setNetworkLogging(input);
    target.page.setDialog(input.dialogResponse);
    try {
      const action = opening ? "navigate" : method;
      let result = await withDeadline(method === "readText" ? target.page.readText(input)
        : target.service.dispatch(action, opening ? { chatSessionId: owner.chat ?? "terminal", url }
          : { ...input, chatSessionId: owner.chat ?? "terminal" }),
      method === "wait" ? 125_000 : 35_000, () => new CdpTimeoutError("Chromium command timed out."));
      if (method === "observe" && isRecord(result)) {
        // The DOM observation is already usable. Bound optional label lookups
        // separately so a slow or stale AX query cannot discard the tab.
        result = await withTimeout(withAccessibleNames(target.connection.page, result), 1_500) ?? result;
      }
      owner.abort.signal.throwIfAborted();
      if (!owner.tabs.has(target.id) || target.browser.client.isClosed()) throw new Error("Chromium disconnected.");
      if (claim()) owner.active = target.id;
      if (isRecord(result)) {
        target.url = stringOrNull(result.url) ?? target.url;
        target.title = stringOrNull(result.title) ?? (method === "readText" ? "" : target.title);
        if (method === "captureScreenshot") return { ...result, headlessLinux: true };
        // The attachment session identifies the on-disk handle cache. Only a
        // session opened by this caller can be used with --browser-session.
        if (method === "observe" || method === "getTrace") return { ...result, sessionId: session };
        if ("observation" in result) {
          return {
            ...result,
            session: session ? sessionInfo(target, session) : null,
            observation: isRecord(result.observation) ? { ...result.observation, sessionId: session } : result.observation,
            trace: isRecord(result.trace) ? { ...result.trace, sessionId: session } : result.trace,
          };
        }
      }
      return opening ? { ...status(owner), targetTabId: target.id, targetTabCreated: created, url: target.url, title: target.title } : result;
    } catch (error) {
      if (created || target.browser.client.isClosed() || error instanceof CdpTimeoutError) await close(owner, target);
      throw error;
    } finally {
      target.page.setDialog(null);
    }
  }

  return {
    // Order overlapping commands when they enter routing, before a bridge
    // lookup or fallback. Only success supersedes an earlier command.
    beginSelection(input: Input) {
      const key = keyFor(input);
      const state = selections.get(key) ?? { issued: 0, selected: 0, pending: 0 };
      selections.set(key, state);
      state.pending++;
      const order = ++state.issued;
      return {
        claim() {
          if (order < state.selected) return false;
          state.selected = order;
          return true;
        },
        release() {
          if (--state.pending === 0) selections.delete(key);
        },
      };
    },
    deselect(input: Input) {
      const owner = owners.get(keyFor(input));
      if (owner) owner.active = null;
    },
    hasTabs(input: Input) { return Boolean(owners.get(keyFor(input))?.tabs.size); },
    available: deps.launch ? () => true : linuxChromiumAvailable,
    has(input: Input) {
      const owner = owners.get(keyFor(input));
      if (!owner) return false;
      const id = stringOrNull(input.tabId);
      const session = stringOrNull(input.sessionId);
      return id ? owner.tabs.has(id) : session ? owner.sessions.has(session) : Boolean(owner.active);
    },
    async dispatch(method: string, input: Input, claim = () => true) {
      if (disposed) throw new Error("The browser runtime is shutting down.");
      const key = keyFor(input);
      const owner: Owner = owners.get(key) ?? {
        key,
        chat: stringOrNull(input.chatSessionId), lane: stringOrNull(input.laneId), abort: new AbortController(),
        tabs: new Map(), sessions: new Map(), active: null, queue: Promise.resolve(),
      };
      owners.set(key, owner);
      const result = owner.queue.then(() => run(owner, method, input, claim));
      const done = result.then(() => {}, () => {});
      owner.queue = done;
      try {
        return await result;
      } finally {
        forgetEmptyOwner(owner, done);
      }
    },
    releaseChat: (id: string) => release((owner) => owner.chat === id),
    releaseLane: (id: string) => release((owner) => owner.lane === id),
    dispose() {
      disposed = true;
      release(() => true);
    },
  };
}
