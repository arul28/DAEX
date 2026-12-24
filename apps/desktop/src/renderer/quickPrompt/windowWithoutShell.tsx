import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { OpenProjectBinding, ProjectInfo } from "../../shared/types";
import { buildDeeplink } from "../../shared/deeplinks";
import type { QuickPromptOpenInMain } from "../../shared/quickPrompt";
import {
  ADE_NAVIGATE_TARGET_EVENT,
  ADE_OPEN_BUILT_IN_BROWSER_EVENT,
  ADE_OPEN_DEEPLINK_EVENT,
  canOpenUrlOnThisMachine,
  openExternalUrl,
  type NavigateTargetDetail,
  type OpenBuiltInBrowserDetail,
  type OpenDeeplinkDetail,
} from "../lib/openExternal";
import {
  clearPendingIssueSheetRequest,
  subscribeIssueSheetRequests,
  takePendingIssueSheetRequest,
  type IssueOpenRequest,
} from "../lib/issueNavigation";
import { displayZoomToLevel, getStoredZoomLevel, zoomFactorForDisplay } from "../lib/zoom";
import { useAppStore } from "../state/appStore";

/**
 * What a DAEX window without the app shell does for itself: the quick prompt's
 * pop-up and a popped-out chat (`renderer/popout/`).
 */

/** The main window's zoom, applied here too; returns the render factor main sizes the window by. */
export function applyStoredZoom(): number {
  const display = getStoredZoomLevel();
  try {
    window.ade.zoom.setLevel(displayZoomToLevel(display));
  } catch {
    // The default zoom stays.
  }
  return zoomFactorForDisplay(display);
}

/**
 * The window session main bound to this window, applied to the store as a
 * project window applies its own: the remote branch mirrors AppShell's
 * `applyProjectState` for a project on another machine.
 */
export function applyWindowSession(session: { project: ProjectInfo | null; binding: OpenProjectBinding | null } | null): boolean {
  const store = useAppStore.getState();
  const remote = session?.binding?.kind === "remote" ? session.binding : null;
  if (remote) {
    store.setProjectBinding(remote);
    store.setProject({ rootPath: remote.rootPath, displayName: remote.displayName, baseRef: "main" });
  } else if (session?.project) {
    store.setProject(session.project);
    store.setProjectBinding(session.binding ?? null);
  } else {
    store.setProject(null);
    store.setProjectBinding(null);
    store.setProjectHydrated(true);
    return false;
  }
  store.setShowWelcome(false);
  store.setProjectHydrated(true);
  return true;
}

export function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

/**
 * Hands every route and in-app link the page asks for (Settings from the voice
 * setup or a menu's "Settings…" row, a lane, a chip, an issue) to a project window, and
 * stays on the page's own route. The box never unmounts for it, so nothing
 * typed is lost. There is no App shell here, whose link handler this replaces.
 * `open` must keep its identity.
 */
export function RouteForwarder({ ownPath, projectKey, open }: {
  ownPath: string;
  projectKey: string | null;
  open: (open: QuickPromptOpenInMain) => Promise<boolean>;
}): null {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (location.pathname === ownPath) return;
    const route = `${location.pathname}${location.search}${location.hash}`;
    navigate(ownPath, { replace: true });
    void open({ kind: "route", route, projectKey });
  }, [location.pathname, location.search, location.hash, navigate, open, ownPath, projectKey]);
  useEffect(() => {
    const onNavigateTarget = (event: Event) => {
      const target = (event as CustomEvent<NavigateTargetDetail>).detail?.target;
      if (target) void open({ kind: "target", target, projectKey });
    };
    const onOpenDeeplink = (event: Event) => {
      const url = (event as CustomEvent<OpenDeeplinkDetail>).detail?.url;
      if (url) void open({ kind: "deeplink", url, projectKey });
    };
    // This window has no browser pane, so a tab made here is never on screen.
    const onOpenBrowser = (rawEvent: Event) => {
      const event = rawEvent as CustomEvent<OpenBuiltInBrowserDetail>;
      if (event.defaultPrevented || !canOpenUrlOnThisMachine(event.detail?.url, event.detail)) return;
      event.preventDefault();
      openExternalUrl(event.detail.url);
    };
    window.addEventListener(ADE_NAVIGATE_TARGET_EVENT, onNavigateTarget);
    window.addEventListener(ADE_OPEN_DEEPLINK_EVENT, onOpenDeeplink);
    window.addEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, onOpenBrowser);
    return () => {
      window.removeEventListener(ADE_NAVIGATE_TARGET_EVENT, onNavigateTarget);
      window.removeEventListener(ADE_OPEN_DEEPLINK_EVENT, onOpenDeeplink);
      window.removeEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, onOpenBrowser);
    };
  }, [open, projectKey]);
  useEffect(() => {
    // The issue sheet is part of the App shell, so a project window shows the issue.
    const forward = ({ ref, branch }: IssueOpenRequest) => {
      const url = ref.provider === "linear"
        ? buildDeeplink({ kind: "linear-issue", issueIdentifier: ref.identifier, ...(branch ? { branch } : {}) })
        : ref.provider === "github"
          ? `https://github.com/${ref.owner}/${ref.repo}/issues/${ref.number}`
          : `${ref.siteUrl}/browse/${ref.key}`;
      void open({ kind: "deeplink", url, projectKey });
    };
    const pending = takePendingIssueSheetRequest();
    if (pending) forward(pending);
    return subscribeIssueSheetRequests((request) => {
      clearPendingIssueSheetRequest(request.nonce);
      forward(request);
    });
  }, [open, projectKey]);
  return null;
}
