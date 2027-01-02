import { Suspense, lazy, useEffect } from "react";
import { useLocation } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { verifyTargetOfRoute } from "../../../shared/verify/verifyRoutes";
import { useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { readVerifyHome, useVerifyHome } from "../../state/verifyHomeStore";
import { ChatSceneBackdrop } from "../personalChats/ChatSceneBackdrop";
import { VerifyHome } from "./VerifyHome";
import { VerifyBack, VerifyMessage } from "./verifyParts";
import { useVerifyPlaces } from "./verifyPlaces";
import "../projects/ProjectWelcomePage.css";
import "./verify.css";

const loadRun = () => import("./VerifyRunDetail");
const VerifyRunDetail = lazy(() => loadRun().then((module) => ({ default: module.VerifyRunDetail })));
// The pickers and the settings weigh most.
const loadConfig = () => import("./VerifyRepoConfig");
const VerifyRepoConfig = lazy(() => loadConfig().then((module) => ({ default: module.VerifyRepoConfig })));
// DAEX's whole chat, with its tools.
const VerifyChat = lazy(() => import("./VerifyChat").then((module) => ({ default: module.VerifyChat })));

/** DAEX Verify: reviews of the account's pull requests that prove their bugs by running them. */
export function VerifyPage() {
  // Another account signed in: nothing read for the first one stays.
  return <VerifyPageOfAccount key={useAccountOwnedDropEpoch()} />;
}

function VerifyPageOfAccount() {
  const { pathname } = useLocation();
  const target = verifyTargetOfRoute(pathname);
  const state = useVerifyHome();
  const places = useVerifyPlaces();
  const { home } = state;
  const ready = home !== null;
  // Behind the first page, so a click opens the next one at once.
  useEffect(() => {
    if (ready) void Promise.all([loadRun(), loadConfig()]).catch(() => undefined);
  }, [ready]);
  const loading = <div className="vf-loading" role="status">Loading…</div>;
  const retry = <button type="button" className="kit-btn kit-btn-primary" onClick={() => void readVerifyHome({ available: true })}>Try again</button>;

  let page;
  if (state.status === "old") {
    page = <VerifyMessage title={`${BRAND.VERIFY_NAME} isn't here yet`} action={retry}>It reaches your account soon.</VerifyMessage>;
  } else if (target?.kind === "chat") {
    page = <VerifyChat target={target} home={home} places={places} />;
  } else if (target?.kind === "run") {
    page = <VerifyRunDetail key={target.runId} runId={target.runId} home={home} places={places} />;
  } else if (!home) {
    page = state.status === "failed" ? <VerifyMessage title={`Couldn't load ${BRAND.VERIFY_TAB_LABEL}`} action={retry}>{state.message}</VerifyMessage> : loading;
  } else if (target?.kind === "repo") {
    const name = `${target.owner}/${target.repo}`;
    const summary = home.repos.find((entry) => entry.repo.toLowerCase() === name.toLowerCase());
    page = summary
      ? <VerifyRepoConfig key={summary.repo} summary={summary} home={home} places={places} />
      : <VerifyMessage title={`${name} isn't set up`} action={<VerifyBack label="See your repositories" />}>Add it to {BRAND.VERIFY_TAB_LABEL} first.</VerifyMessage>;
  } else {
    page = <VerifyHome home={home} places={places} />;
  }
  return (
    <div className="ade-chat-scene vf-root" data-testid="verify-page">
      <ChatSceneBackdrop />
      <main className="vf-frame"><Suspense fallback={loading}>{page}</Suspense></main>
    </div>
  );
}
