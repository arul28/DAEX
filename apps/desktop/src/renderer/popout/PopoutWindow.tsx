import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HashRouter } from "react-router-dom";
import { APP_WILL_QUIT_EVENT } from "../../shared/appWillQuit";
import { POPOUT_COPY, type PopoutTarget, type PopoutWindowState } from "../../shared/popout";
import { POPOUT_ROUTE_HASH } from "../../shared/popoutRoute";
import type { QuickPromptOpenInMain } from "../../shared/quickPrompt";
import type { OpenProjectBinding, ProjectInfo } from "../../shared/types";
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
import { RouteForwarder, applyStoredZoom, applyWindowSession, nextFrame } from "../quickPrompt/windowWithoutShell";
import { reloadSavedUserPreferences, useAppStore } from "../state/appStore";

const OWN_PATH = POPOUT_ROUTE_HASH.slice(1);
/** What the bar has no room for: with one of these open, the chat comes back. */
const OPEN_LAYER_SELECTOR = "[role='menu']:not(.ade-screen-modes), [role='listbox'], [role='dialog']";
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
 * The bar is as tall as what it shows: the header, and under it the prompt box
 * (with a question, or a call's strip) or the screen modes. Watched only while
 * the window is a bar.
 */
function useBarHeight(root: React.RefObject<HTMLDivElement | null>, frame: PopoutFrame): void {
  const isBar = frame.size === "bar";
  const { setSize } = frame;
  useEffect(() => {
    const page = root.current;
    if (!isBar || !page) return undefined;
    let observed: Element[] = [];
    const measure = () => {
      const header = page.querySelector(".ade-popout-header");
      const below = page.querySelector(".ade-popout-modes") ?? page.querySelector("[data-chat-composer-dock]");
      if (header && below) bridge().setBarHeight(Math.ceil(header.getBoundingClientRect().height + below.getBoundingClientRect().height));
    };
    const resized = new ResizeObserver(measure);
    const look = () => {
      if (document.querySelector(OPEN_LAYER_SELECTOR)) {
        setSize("chat");
        return;
      }
      const now = [...page.querySelectorAll("[data-chat-composer-dock], .ade-popout-modes")];
      if (now.length === observed.length && now.every((element, index) => element === observed[index])) return;
      resized.disconnect();
      observed = now;
      for (const element of now) resized.observe(element);
      measure();
    };
    const changed = new MutationObserver(look);
    changed.observe(document.body, { childList: true, subtree: true });
    look();
    return () => {
      changed.disconnect();
      resized.disconnect();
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

function statusOf(live: { awaitingInput: boolean; turnActive: boolean }): string | null {
  return live.awaitingInput ? "Needs you" : live.turnActive ? "Working" : null;
}

function ProjectChat({ target }: { target: Extract<PopoutTarget, { kind: "chat" }> }) {
  const live = useCtoLiveState(target.sessionId, target.pin, true);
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
  useBarHeight(rootRef, frame);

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
      </div>
      <ToastStack />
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
