import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { CloudUpstreamHome } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { useAdeCloudAccountRead } from "../../lib/adeCloudAccountRead";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { useAppStore } from "../../state/appStore";
import { useLatestCallback } from "../../lib/stableIdentity";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { refreshCloudAccount, retryCloudAccountRead, useCloudAccount, useCloudAccountReadFailed, useUpstreamReaches } from "../../state/cloudAccountStore";
import { UPSTREAM_SCENE } from "../../scene/sceneLibrary";
import { PagePictureContext } from "../../scene/useScene";
import { ChatSceneBackdrop } from "../personalChats/ChatSceneBackdrop";
import { subscribeChatLaunchClosed } from "../chat/launch/chatLaunchDraftRestore";
import { UpstreamHome } from "./UpstreamHome";
import { useGithubReturn } from "./upstreamGithub";
import { UpstreamMessage } from "./upstreamParts";
import { UPSTREAM_ADD_ROUTE, UPSTREAM_TASKS_ROUTE, upstreamChatOfRoute, upstreamIssueOfRoute, upstreamIssueRoute } from "../../../shared/upstreamRoutes";
import "./upstream.css";

// The issue viewer and the model picker weigh most of the page: the start page draws without them.
const loadBrowse = () => import("./UpstreamBrowse");
const UpstreamBrowse = lazy(() => loadBrowse().then((module) => ({ default: module.UpstreamBrowse })));
const UpstreamAdd = lazy(() => import("./UpstreamAdd").then((module) => ({ default: module.UpstreamAdd })));
// DAEX's whole chat, with its tools.
const UpstreamChat = lazy(() => import("./UpstreamChat").then((module) => ({ default: module.UpstreamChat })));

/** The last answer, so the page draws at once when the person comes back to it. */
let lastHome: CloudUpstreamHome | null = null;
registerAccountOwnedCache("upstream: page", () => {
  lastHome = null;
});

/** GitHub was slow for a project: ask again soon a few times, then now and then. */
const WAITING_RETRY_MS = 4_000;
const WAITING_RETRIES = 3;
const WAITING_SLOW_RETRY_MS = 35_000;

/** DAEX Upstream: people use their own AI plan on the issues of open source projects. */
export function UpstreamPage() {
  // Another account signed in: nothing read for the first one stays.
  return <UpstreamPageOfAccount key={useAccountOwnedDropEpoch()} />;
}

function UpstreamPageOfAccount() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const openNewTab = useAppStore((state) => state.openNewTab);
  // Home is the new tab, as the top bar's + opens it.
  const goHome = () => {
    openNewTab();
    navigate("/work");
  };
  useGithubReturn();
  const reaches = useUpstreamReaches();
  // Only the "not for you" message asks why; an open page does not draw again for every account read.
  const account = useCloudAccount(!reaches);
  const accountFailed = useCloudAccountReadFailed(!reaches);
  const { state, retry } = useAdeCloudAccountRead(reaches ? { call: "upstreamHome" } : null);
  useEffect(() => {
    if (state.data) lastHome = state.data;
  }, [state.data]);
  const home = reaches ? state.data ?? lastHome : null;
  const loaded = home != null;
  // Behind the start page, so its buttons open the issues at once.
  useEffect(() => {
    if (loaded) void loadBrowse().catch(() => undefined);
  }, [loaded]);

  const [retries, setRetries] = useState(0);
  const waiting = useDocumentVisible() && home != null && home.waiting.length > 0;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = window.setTimeout(() => {
      setRetries((value) => value + 1);
      retry();
    }, retries < WAITING_RETRIES ? WAITING_RETRY_MS : WAITING_SLOW_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [retry, waiting, retries]);

  const chat = upstreamChatOfRoute(pathname);
  const issue = upstreamIssueOfRoute(pathname);
  // The whole path: a GitHub owner can be named "addy" or "tasks".
  const path = pathname.replace(/\/$/, "");
  const browsing = issue != null || path === UPSTREAM_TASKS_ROUTE;

  // From one of these pages to another, the numbers and the states are read again: a task just started, or got merged meanwhile.
  const place = chat?.laneId ?? (browsing ? "issues" : "start");
  const readFor = useRef(place);
  useEffect(() => {
    if (readFor.current === place) return;
    readFor.current = place;
    retry();
  }, [place, retry]);

  // A cancelled launch frees its issue: back to it, with the message as it was.
  const launchClosed = useLatestCallback((launchId: string) => {
    const task = chat?.laneId === launchId ? chat : home?.tasks.find((entry) => entry.laneId === launchId);
    if (!task) return;
    if (chat?.laneId === launchId) navigate(upstreamIssueRoute(task), { replace: true });
    retry();
    refreshCloudAccount();
  });
  useEffect(() => subscribeChatLaunchClosed((notice) => launchClosed(notice.launchId)), [launchClosed]);
  const loading = <div className="up-loading" role="status">Loading tasks…</div>;
  let page;
  if (!reaches) {
    page = account || accountFailed
      ? (
        <UpstreamMessage
          title={account ? `${BRAND.UPSTREAM_NAME} isn't available` : "Couldn't read your account"}
          action={account
            ? <button type="button" className="kit-btn" onClick={goHome}>Go to Home</button>
            : <button type="button" className="kit-btn kit-btn-primary" onClick={retryCloudAccountRead}>Try again</button>}
        >
          {account ? `Your ${BRAND.NAME} account can't use it right now.` : `Check your connection and that you are signed in to ${BRAND.NAME}.`}
        </UpstreamMessage>
      )
      : null;
  } else if (chat) {
    page = <UpstreamChat target={chat} home={home} onTasksMoved={retry} />;
  } else if (path === UPSTREAM_ADD_ROUTE) {
    page = <UpstreamAdd />;
  } else if (!home && (state.status === "failed" || state.status === "unsupported")) {
    page = (
      <UpstreamMessage
        title={`Couldn't load ${BRAND.UPSTREAM_TAB_LABEL}`}
        action={<button type="button" className="kit-btn kit-btn-primary" onClick={retry}>Try again</button>}
      >
        {state.status === "failed" ? state.message : null}
      </UpstreamMessage>
    );
  } else if (browsing) {
    page = <UpstreamBrowse home={home} target={issue} />;
  } else {
    page = home ? <UpstreamHome home={home} onTasksMoved={retry} /> : loading;
  }

  return (
    <PagePictureContext.Provider value={UPSTREAM_SCENE}>
      <div className="ade-chat-scene up-root" data-testid="upstream-page">
        <ChatSceneBackdrop />
        <main className="up-frame"><Suspense fallback={loading}>{page}</Suspense></main>
      </div>
    </PagePictureContext.Provider>
  );
}
