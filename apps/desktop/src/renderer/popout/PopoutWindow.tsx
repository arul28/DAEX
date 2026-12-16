import { globalVoiceRecorder } from "../services/globalVoiceRecorder";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HashRouter } from "react-router-dom";
import { APP_WILL_QUIT_EVENT } from "../../shared/appWillQuit";
import { POPOUT_BAR_SIZE, POPOUT_COPY, popoutDockOpen, type PopoutTarget, type PopoutWindowState } from "../../shared/popout";
import { POPOUT_ROUTE_HASH } from "../../shared/popoutRoute";
import type { QuickPromptOpenInMain } from "../../shared/quickPrompt";
import type { OpenProjectBinding, ProjectInfo } from "../../shared/types";
import { WORK_TOOL_SHOW_SURFACES } from "../../shared/types/workToolShow";
import { AppearanceRoot } from "../components/app/AppearanceRoot";
import { ToastStack } from "../components/app/toast/ToastStack";
import { showToast } from "../components/app/toast/toastStore";
import { BotPage } from "../components/bots/BotPage";
import { AgentChatPane } from "../components/chat/AgentChatPane";
import { COMPOSER_TEXT_SELECTOR } from "../components/chat/launch/chatLaunchDock";
import { useCtoLiveState } from "../components/cto/useCtoLiveState";
import { PopoutHeader } from "../components/popout/PopoutHeader";
import { ChatHostContext, PopoutFrameContext, usePopoutFrame, type PopoutFrame } from "../components/popout/popoutChats";
import { personalChatsMachineTargetKey } from "../components/personalChats/personalChatMachines";
import { usePersonalChatPaneScope } from "../components/personalChats/usePersonalChatPaneScope";
import { DialogHost } from "../components/ui/dialog/confirm";
import { useAccountSettingsSync } from "../lib/useAccountSettingsSync";
import { useWorkToolShowHandler } from "../lib/workToolShowRequests";
import { RouteForwarder, applyStoredZoom, applyWindowSession, nextFrame } from "../quickPrompt/windowWithoutShell";
import { reloadSavedUserPreferences, useAppStore } from "../state/appStore";

const OWN_PATH = POPOUT_ROUTE_HASH.slice(1);
/** What the bar has no room for: with one of these open, the chat comes back. */
const OPEN_LAYER_SELECTOR = "[role='menu']:not(.ade-screen-modes), [role='listbox'], [role='dialog']";
/** What floats next to the capsule, in the bar's own window, and the space between them. */
const BAR_FLOAT_SELECTOR = ".ade-popout-float, .ade-popout-toasts";
const BAR_FLOAT_GAP = 8;
const ACCOUNT_SYNC = { readsBrainCopy: true } as const;

const bridge = () => window.ade.popout!.window;

function openInMain(open: QuickPromptOpenInMain): Promise<boolean> {
  const refused = () => {
    showToast({ tone: "error", title: POPOUT_COPY.dockFailed });
    return false;
  };
  return bridge().openInMain(open).then((result) => (result?.ok ? true : refused()), refused);
}

/**
 * The bar is as tall as what it shows: the capsule (a notice over the prompt,
 * and the prompt's lines), and a menu or a toast that floats next to it. The
 * rest of the window is see-through. Watched only while the window is a bar.
 *
 * What the capsule needs to know about the chat's own prompt box, it reads here
 * from the page, so the chat pane stays the same in every window: `data-ask`
 * (a line takes the prompt's place: `needs` an answer, or the `status` of a
 * chat with no prompt box), and `data-working`.
 */
function useBarShape(root: React.RefObject<HTMLDivElement | null>, frame: PopoutFrame): void {
  const isBar = frame.size === "bar";
  const { setSize } = frame;
  useEffect(() => {
    const page = root.current;
    if (!isBar || !page) return undefined;
    const heightOf = (element: Element) => (element as HTMLElement).offsetHeight;
    let told = 0;
    const measure = () => {
      const dock = page.querySelector("[data-chat-composer-dock]");
      const notice = page.querySelector(".ade-popout-notice");
      const prompt = dock && !page.dataset.ask ? heightOf(dock) : 0;
      const capsule = (notice ? heightOf(notice) : 0) + Math.max(POPOUT_BAR_SIZE.height, prompt);
      const float = Math.max(0, ...[...page.querySelectorAll(BAR_FLOAT_SELECTOR)].map(heightOf));
      const total = capsule + (float > 0 ? float + BAR_FLOAT_GAP : 0);
      page.style.setProperty("--bar-height", `${capsule}px`);
      page.toggleAttribute("data-tall", capsule > POPOUT_BAR_SIZE.height);
      // At rest the bar may have moved, so each growth looks again which way has room.
      if (told <= POPOUT_BAR_SIZE.height) {
        const area = window.screen as Screen & { availTop?: number };
        const low = window.screenY + window.outerHeight / 2 > (area.availTop ?? 0) + area.availHeight / 2;
        page.dataset.edge = low ? "low" : "high";
      }
      if (total === told) return;
      told = total;
      bridge().setBarHeight(total, page.dataset.edge === "low");
    };
    let observed: Element[] = [];
    const resized = new ResizeObserver(measure);
    const look = () => {
      if (document.querySelector(OPEN_LAYER_SELECTOR)) {
        setSize("chat");
        return;
      }
      const ask = !page.querySelector("[data-chat-composer-mode]") ? "status"
        : page.querySelector("[data-chat-composer-banner]") || !page.querySelector(COMPOSER_TEXT_SELECTOR) ? "needs"
          : null;
      if (ask) page.dataset.ask = ask;
      else delete page.dataset.ask;
      page.toggleAttribute("data-working", page.querySelector("[aria-label='Stop active turn']") != null);
      const now = [...page.querySelectorAll(`[data-chat-composer-dock], .ade-popout-notice, ${BAR_FLOAT_SELECTOR}`)];
      if (now.length !== observed.length || now.some((element, index) => element !== observed[index])) {
        resized.disconnect();
        observed = now;
        for (const element of now) resized.observe(element);
      }
      measure();
    };
    const changed = new MutationObserver(look);
    changed.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
    look();
    return () => {
      changed.disconnect();
      resized.disconnect();
      for (const name of ["data-ask", "data-working", "data-tall", "data-edge"]) page.removeAttribute(name);
    };
  }, [isBar, root, setSize]);
}

const CHAT_PANE_LOOK = {
  hideSessionTabs: true,
  hideWorkspaceChrome: true,
  hideSurfaceHeader: true,
  hideLaneToolDrawers: true,
  shouldAutofocusComposer: true,
} as const;

function ChatFrame({ title, status, children }: { title: string; status: string | null; children: React.ReactNode }) {
  const frame = usePopoutFrame()!;
  return (
    <div className="ade-popout-page">
      <PopoutHeader frame={frame} title={title} status={status} />
      <div className="ade-popout-body">{children}</div>
    </div>
  );
}

/** A tool that a card of the chat opens (Take over, Open) has its pane only in DAEX, next to that chat. */
function useToolsInMain(target: Exclude<PopoutTarget, { kind: "scout" }>): void {
  useWorkToolShowHandler(target.sessionId, WORK_TOOL_SHOW_SURFACES, async ({ chatSessionId, laneId, surface }) => {
    const opened = await openInMain({ ...popoutDockOpen(target), tool: { chatSessionId, laneId, surface } });
    return opened ? "opened" : "declined";
  });
}

function statusOf(live: { awaitingInput: boolean; turnActive: boolean }): string | null {
  return live.awaitingInput ? "Needs you" : live.turnActive ? "Working" : null;
}

function ProjectChat({ target }: { target: Extract<PopoutTarget, { kind: "chat" }> }) {
  const live = useCtoLiveState(target.sessionId, target.pin, true);
  useToolsInMain(target);
  const [title, onTitle] = useState(target.title);
  const host = useMemo(() => ({ target, onTitle }), [target]);
  return (
    <ChatFrame title={title} status={statusOf(live)}>
      <ChatHostContext.Provider value={host}>
        <AgentChatPane
          laneId={target.laneId}
          runtimePin={target.pin}
          lockSessionId={target.sessionId}
          lockSessionProvider={target.provider}
          {...CHAT_PANE_LOOK}
        />
      </ChatHostContext.Provider>
    </ChatFrame>
  );
}

function PersonalChat({ target }: { target: Extract<PopoutTarget, { kind: "personal" }> }) {
  useToolsInMain(target);
  const { chatScope, availableModelIds } = usePersonalChatPaneScope(personalChatsMachineTargetKey(target.machineId), {
    machineId: target.machineId,
    machineName: target.machineName,
  });
  const [title, onTitle] = useState(target.title);
  const host = useMemo(() => ({ target, onTitle }), [target]);
  return (
    <ChatFrame title={title} status={null}>
      <ChatHostContext.Provider value={host}>
        <AgentChatPane
          laneId={null}
          chatScope={chatScope}
          lockSessionId={target.sessionId}
          availableModelIdsOverride={availableModelIds}
          {...CHAT_PANE_LOOK}
        />
      </ChatHostContext.Provider>
    </ChatFrame>
  );
}

function PopoutWindow({ initial }: { initial: PopoutWindowState }) {
  const { target } = initial;
  const [size, setSizeState] = useState(initial.size);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useAccountSettingsSync(true, ACCOUNT_SYNC);

  useEffect(() => bridge().onState((state) => setSizeState(state.size)), []);

  const setSize = useCallback((next: PopoutWindowState["size"]) => {
    // The page changes with the click; main moves the window and says the same.
    setSizeState(next);
    bridge().setSize(next);
  }, []);
  const dock = useCallback(() => {
    // DAEX shows this chat before this window is gone, so the draft is saved now.
    window.dispatchEvent(new Event(APP_WILL_QUIT_EVENT));
    void bridge().dock().then((result) => {
      if (!result.ok) showToast({ tone: "error", title: POPOUT_COPY.dockFailed });
    });
  }, []);
  const frame = useMemo<PopoutFrame>(() => ({ size, setSize, dock, close: () => bridge().close() }), [dock, setSize, size]);
  useBarShape(rootRef, frame);

  useEffect(() => {
    const focusBox = () => {
      if (document.activeElement && document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>(`[data-chat-composer-dock] ${COMPOSER_TEXT_SELECTOR}`)?.focus();
    };
    window.addEventListener("focus", focusBox);
    return () => window.removeEventListener("focus", focusBox);
  }, []);

  // On screen once the page has been laid out and painted, not only mounted.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await nextFrame();
      await nextFrame();
      if (!cancelled) bridge().ready(applyStoredZoom());
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <PopoutFrameContext.Provider value={frame}>
      <RouteForwarder ownPath={OWN_PATH} projectKey={target.kind === "chat" ? target.pin.key : null} open={openInMain} />
      <div ref={rootRef} className="ade-popout" data-popout-size={size} data-testid="popout">
        {target.kind === "scout" ? <BotPage botId={target.botId} settings={false} section={null} />
          : target.kind === "personal" ? <PersonalChat target={target} />
            : <ProjectChat target={target} />}
        <div className="ade-popout-toasts"><ToastStack /></div>
      </div>
    </PopoutFrameContext.Provider>
  );
}

/** Reads the window's chat and session before anything draws, so nothing draws for the wrong project. */
function PopoutLoader() {
  const [initial, setInitial] = useState<PopoutWindowState | null>(null);
  useEffect(() => {
    let cancelled = false;
    reloadSavedUserPreferences();
    applyStoredZoom();
    void (async () => {
      const [state, session] = await Promise.all([
        bridge().state(),
        window.ade.app.getWindowSession().catch(() => null) as Promise<{ project: ProjectInfo | null; binding: OpenProjectBinding | null } | null>,
      ]);
      if (cancelled || !state) return;
      if (applyWindowSession(session)) {
        const store = useAppStore.getState();
        void store.refreshLanes({ includeStatus: false }).catch(() => undefined);
        void store.refreshKeybindings().catch(() => undefined);
        void store.refreshProviderMode().catch(() => undefined);
      }
      setInitial(state);
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return initial ? <PopoutWindow initial={initial} /> : null;
}

export function PopoutApp() {
  useEffect(() => globalVoiceRecorder.connect(), []);
  return (
    <AppearanceRoot>
      <HashRouter>
        <div className="h-full font-sans text-fg antialiased ade-app-selection">
          <PopoutLoader />
        </div>
        <DialogHost />
      </HashRouter>
    </AppearanceRoot>
  );
}
