import { cloudFreePlanOf } from "../../shared/adeCloud";
import { BRAND } from "../../shared/brand";
import type { GithubConnectEntrySurface } from "../../shared/githubConnectFunnel";
import { READABLE_TOAST_DURATION_MS, dismissToast, showToast } from "../components/app/toast/toastStore";
import { dropHomeComposerDraftForRedirect, keepHomeComposerDraftForRedirect } from "../components/home/homeLayout";
import { markGithubConnectStarted, peekGithubConnectFlow } from "../onboarding/onboardingAnalytics";
import { cloudAccountNow, refreshCloudAccount } from "../state/cloudAccountStore";
import { clearGithubCloudConnectIntent, markGithubCloudConnectIntent } from "./githubCloudReturn";
import { clearGithubReturnForm } from "./githubReturnForm";
import { navigateToAppTarget } from "./openExternal";
import {
  cancelGithubAccountAppSignIn,
  githubAccountAppPhase,
  githubConnectInProgress,
  githubSignInFailureDetail,
  GITHUB_UNFINISHED_TOAST_ID,
  refreshGithubAccountApp,
  restartGithubAccountAppSignInAsAuthorize,
  startGithubAccountAppSignIn,
  subscribeGithubAccountApp,
  type GithubAccountAppSignInStartOutcome,
} from "./useGithubAccountApp";
import { isWebClientMode } from "./webClientMode";

/** Opens GitHub's settings from anywhere (a sheet opened outside the router too). */
export function openGithubSettings(): void {
  navigateToAppTarget({ kind: "settings", entryId: "integrations.github", machineId: null });
}

const WAITING_TOAST_ID = "github-connect-waiting";

/**
 * While GitHub's page is open in the browser (Desktop): one toast, on every
 * surface, that says where to finish and gives the two ways out. GitHub's
 * install page shows settings, not a way back, to someone whose account has
 * DAEX for GitHub installed already: "Sign in instead" opens the sign-in
 * alone. The toast leaves by itself once the connect ends.
 */
function showWaitingToast(onDone?: () => void): void {
  waitingToastUnsubscribe?.();
  waitingToastUnsubscribe = null;
  const phase = githubConnectInProgress();
  if (!phase) return;
  const installing = phase.kind === "waiting" && phase.connectMode === "install_and_auth";
  showToast({
    id: WAITING_TOAST_ID,
    title: "Finish on GitHub",
    message: installing ? "Pick your repositories and authorize in your browser." : "Finish signing in to GitHub in your browser.",
    durationMs: 0,
    actions: [
      ...(installing
        ? [{
          label: "Already installed? Sign in instead",
          variant: "secondary" as const,
          onClick: () => {
            dismissToast(WAITING_TOAST_ID);
            void restartGithubConnectAsSignIn(onDone).then((outcome) => {
              if (outcome !== "failed") showWaitingToast(onDone);
            });
          },
        }]
        : []),
      { label: "Cancel", variant: "secondary" as const, onClick: cancelGithubAccountAppSignIn },
    ],
  });
  const stop = subscribeGithubAccountApp(() => {
    if (githubConnectInProgress()) return;
    stop();
    if (waitingToastUnsubscribe === stop) waitingToastUnsubscribe = null;
    dismissToast(WAITING_TOAST_ID);
  });
  waitingToastUnsubscribe = stop;
}

/**
 * "Already installed? Sign in instead": ends the install connect and opens
 * the sign-in alone; one that can't open says why (`showStartFailed`).
 */
export async function restartGithubConnectAsSignIn(onDone?: () => void): Promise<GithubAccountAppSignInStartOutcome> {
  const outcome = await restartGithubAccountAppSignInAsAuthorize(() => {
    refreshCloudAccount();
    onDone?.();
  });
  if (outcome === "failed") showStartFailed();
  return outcome;
}

/** The one listener that takes the waiting toast down when the connect ends. */
let waitingToastUnsubscribe: (() => void) | null = null;

/** A connect that couldn't open GitHub: why, and the other ways in. */
function showStartFailed(): void {
  clearGithubCloudConnectIntent();
  dropHomeComposerDraftForRedirect();
  clearGithubReturnForm();
  const phase = githubAccountAppPhase();
  showToast({
    tone: "error",
    title: "Couldn't open GitHub",
    message: phase.kind === "failed" ? githubSignInFailureDetail(phase) : "Check your connection and try again.",
    actions: [{ label: "Other ways to connect", variant: "secondary", onClick: openGithubSettings }],
  });
}

/**
 * "Connect GitHub", from any surface: GitHub's one-screen Install & Authorize
 * (the account server picks the sign-in alone when the App is already
 * installed), on Desktop in the system browser and on the web in this tab.
 * No detour through Settings: a typed draft stays (the web keeps the Home
 * draft through the redirect), and the return refreshes the credits and the
 * repositories (`finishGithubConnect`). `entry` says where the click came from,
 * for the funnel; `onDone` runs once the grant is saved. A second click while
 * one is open says where to finish instead of starting another. Settings ›
 * GitHub opens only when this DAEX can't start the sign-in at all.
 */
export function connectGithubForCloud(
  entry: GithubConnectEntrySurface,
  options: {
    onDone?: () => void;
    mode?: "auto" | "authorize";
    /** True when switching GitHub accounts so GitHub prompts to choose another account (`prompt=select_account`). */
    pickAccount?: boolean;
    /** The same connect again ("Sign in instead" after coming back): not a new start in the funnel. */
    continueFlow?: boolean;
    /** Says where to finish even for an `entry` whose sheet does (`free_models` from a chat's line has no sheet). */
    waitingToast?: boolean;
  } = {},
): void {
  const { onDone, mode, pickAccount, continueFlow, waitingToast = entry !== "settings" && entry !== "free_models" } = options;
  if (githubConnectInProgress()) {
    showWaitingToast(onDone);
    return;
  }
  // Free credits a GitHub rule holds (or an account not read yet): the return
  // says when they're on, and the web lands on Home's "GitHub connected" card.
  const account = cloudAccountNow();
  if (!account || (account.rules === "free" && (cloudFreePlanOf(account).github?.state ?? "ok") !== "ok")) markGithubCloudConnectIntent();
  if (!continueFlow) markGithubConnectStarted(entry);
  if (typeof window.ade?.github?.startAccountAppSignIn !== "function") {
    openGithubSettings();
    return;
  }
  if (isWebClientMode()) keepHomeComposerDraftForRedirect();
  void startGithubAccountAppSignIn(() => {
    refreshCloudAccount();
    onDone?.();
  }, { mode: pickAccount ? "authorize" : mode, pickAccount }).then((outcome) => {
    if (outcome === "started") {
      // Settings › GitHub and the Free Models sheet show their own waiting state.
      if (!isWebClientMode() && waitingToast) showWaitingToast(onDone);
      return;
    }
    if (outcome === "failed") {
      showStartFailed();
      return;
    }
    dropHomeComposerDraftForRedirect();
    clearGithubReturnForm();
  });
}

/**
 * The web came back with no answer from GitHub (Back from GitHub's own
 * settings page, which is what its install page shows an account that has
 * the App already): the install can't finish, so offer the sign-in alone.
 */
export async function offerSignInAfterUnfinishedInstall(): Promise<void> {
  const flow = peekGithubConnectFlow();
  const read = window.ade?.github?.readAccountAppSignIn;
  if (!flow?.signInId || flow.connectMode !== "install_and_auth" || typeof read !== "function") return;
  const answer = await read({ signInId: flow.signInId }).catch(() => null);
  // Still this connect, still waiting: a status read may have finished it meanwhile.
  if (!answer?.ok || answer.status !== "pending" || peekGithubConnectFlow()?.signInId !== flow.signInId) return;
  showToast({
    id: GITHUB_UNFINISHED_TOAST_ID,
    title: "Didn't finish on GitHub?",
    message: `If ${BRAND.NAME} for GitHub is already on your account, sign in instead.`,
    durationMs: READABLE_TOAST_DURATION_MS,
    actions: [
      { label: "Sign in instead", variant: "primary", onClick: () => connectGithubForCloud(flow.entry ?? "home_card", { mode: "authorize", continueFlow: true }) },
      { label: "Try again", variant: "secondary", onClick: () => connectGithubForCloud(flow.entry ?? "home_card") },
    ],
  });
}

/**
 * The web page came back from the browser's page cache (Back from GitHub
 * without finishing): it still thinks it is waiting on GitHub, with Connect
 * held. Stop waiting, drop the draft kept for a reload that didn't happen,
 * pick up a grant made meanwhile, and offer the sign-in alone if the install
 * can't finish.
 */
export function resumeAfterBackFromGithub(): void {
  if (!githubConnectInProgress()) return;
  cancelGithubAccountAppSignIn();
  dropHomeComposerDraftForRedirect();
  clearGithubReturnForm();
  void refreshGithubAccountApp();
  void offerSignInAfterUnfinishedInstall();
}
