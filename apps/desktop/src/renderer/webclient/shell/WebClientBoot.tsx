import React, { useEffect, useState } from "react";
import type { DeeplinkTarget } from "../../../shared/deeplinks";
import { BRAND } from "../../../shared/brand";
import { WEB_CLIENT_SIGN_IN_PATH, WEB_CLIENT_SIGN_IN_RETURN_PATH } from "../../../shared/webClientPaths";
import { WebClientEnvStore } from "../sync/envStore";
import { sharedWebDomainCache } from "../sync/domainCache";
import {
  BrowserAccountClient,
  browserAccountIsSignedIn,
  type BrowserAccountSnapshot,
} from "../account/client";
import type { ClerkSignInSetup } from "../account/useClerkSignIn";
import { createAccountNamespace } from "../adapter/account";
import {
  captureWebClientOpened,
  captureWebPreConnectStep,
  captureWebSitePrompt,
  noteWebClientHumanInteraction,
  webGravityAttribution,
  webSignupAnonId,
  webSignupAttribution,
  webSignupEntry,
  webSignupSource,
} from "../preConnectAnalytics";
import { isAppRoute, isPlainStart, WELCOME_PATH } from "./appRoutes";
import { cloudLinkFromSearch, peekCloudLink, stashCloudLink, stripCloudLinkParams, takeCloudLink } from "./cloudPlanLink";
import { clearGithubCloudConnectIntent, clearGithubReturnStash, githubReturnFromSearch, stashGithubReturn, stripGithubReturnParams } from "./githubCloudLink";
import { readPendingPage, readPendingTarget, stashPendingPage, stashPendingTarget } from "./pendingTarget";
import { holdPendingInvite, pendingPromoCode } from "../../lib/pendingInvite";
import {
  bindSitePrompts,
  sitePromptSignInDue,
  spendSitePromptSignIn,
  takeSitePromptArrival,
  waitingSitePrompt,
  type WaitingSitePrompt,
} from "../../lib/sitePromptArrival";
import { parseCloudCode } from "../../../../../account-directory/src/cloud/inviteCode";
import { ProgressScreen, ScreenShell } from "./ScreenShell";
import { reportWebBootError } from "./WebBootErrorBoundary";
import { primaryButton } from "./shellTokens";
import {
  cancelPendingStaleChunkReload,
  getRecordedCssPreloadFailure,
  isChunkLoadFailure,
  reloadForStaleChunk,
  subscribeStaleChunkReloading,
  triggerManualChunkReload,
} from "../../lib/staleChunkReload";

/** Retired routes that must not survive a reload. */
const LEGACY_PATHS = new Set(["/pair", "/hub"]);

/** The computer a `/sign-in?continue=` page finishes a sign-in for (`withWebSignInSurface`); a suggestion the account server checks. */
function handoffSignupSurface(search: string): "desktop" | "cli" | null {
  const surface = new URLSearchParams(search).get("surface");
  return surface === "desktop" || surface === "cli" ? surface : null;
}

/**
 * The sign-in picked on daex.dev, which the card starts by itself, once. A
 * page that came back from it starts nothing: it shows how that ended.
 */
function sitePromptAutoStart(prompt: WaitingSitePrompt | null, cameBack: boolean): ClerkSignInSetup["autoStart"] {
  if (!prompt?.trusted || !prompt.signIn) return undefined;
  const method = prompt.signIn;
  const ended = (how: "sign_in_failed" | "sign_in_cancelled") => captureWebSitePrompt({ outcome: how, signIn: method }, null);
  // Opened again without a return: the person pressed Back there, or closed it.
  if (prompt.signInStarted && !cameBack) ended("sign_in_cancelled");
  return {
    method,
    due: !cameBack && sitePromptSignInDue(prompt) != null,
    spend: () => {
      if (!spendSitePromptSignIn(prompt.id)) return false;
      // The person wrote and pressed on daex.dev: the steps held for a human go out before the page leaves.
      noteWebClientHumanInteraction();
      captureWebSitePrompt({ outcome: "sign_in_started", signIn: method }, null);
      return true;
    },
    ended,
  };
}

/**
 * DAEX's own sign-in card for the signed-out page. Undefined when this build
 * has no Clerk configuration; the card then shows its one button.
 */
function webClerkSignInSetup(
  accountClient: BrowserAccountClient,
  resumeOAuth: boolean,
  landingUrl: string,
  autoStart: ClerkSignInSetup["autoStart"],
): ClerkSignInSetup | undefined {
  const fapiBase = accountClient.clerkFrontendApiBase();
  if (!fapiBase) return undefined;
  return {
    fapiBase,
    directoryBaseUrl: accountClient.getDirectoryBaseUrl(),
    fresh: accountClient.signedOutByUser(),
    oauthReturnUrl: `${window.location.origin}${WEB_CLIENT_SIGN_IN_RETURN_PATH}`,
    resumeOAuth,
    landingUrl,
    ...(autoStart ? { autoStart } : {}),
    signupOrigin: {
      surface: "web_client",
      promoCode: pendingPromoCode,
      source: webSignupSource(),
      entry: webSignupEntry(),
      attribution: webSignupAttribution(),
      anonId: webSignupAnonId(),
      gravity: webGravityAttribution,
    },
    finish: async (decorate) => {
      await accountClient.startSignIn({ clerkSessionReady: true, decorateAuthorizeUrl: decorate });
    },
  };
}

/**
 * Starts downloading the signed-in shell and workspace in parallel with
 * `accountClient.bootstrap()` whenever IndexedDB already holds a session.
 * A signed-out visitor never triggers this and skips downloading the sync
 * client, machine session manager, deeplink parser, and workspace bundle.
 */
async function preloadSignedInWorkspace(): Promise<void> {
  // Vite marks CSS as seen when the request starts. Even if another preload
  // fails early, boot must wait for the original stylesheets to settle.
  await Promise.allSettled([
    import("./WebClientRoot"),
    import("../sync"),
    import("../../index.css"),
    import("./webTargetPaths"),
    import("../adapter/federated"),
    import("../../components/app/App"),
    import("../../components/onboarding/LaunchGate"),
    import("../../lib/account"),
    import("../../components/app/RendererErrorBoundary"),
    import("../../state/appStore"),
    import("./WebOwnedLinkBanner"),
    import("./WebCloudPlanLink"),
    import("../../state/cloudTranscriptDiskCache"),
  ]);
}

type BootPhase =
  | { kind: "signing-in" }
  | { kind: "booting"; message: string }
  | { kind: "updating"; message: string }
  | { kind: "signed-out"; SignIn: React.ComponentType }
  | { kind: "signed-in"; SignedIn: React.ComponentType }
  | { kind: "error"; message: string };

/**
 * Lightweight entry router for DAEX Web.
 *
 * Keeps the signed-out startup bundle minimal: only account bootstrap, the
 * IndexedDB privacy prune, and the lazy sign-in card download until a session
 * exists. Returning signed-in visitors preload the full `WebClientRoot`, sync
 * client, and workspace in parallel with session restore.
 */
export function WebClientBoot() {
  const [accountClient] = useState(() => new BrowserAccountClient());
  const [phase, setPhase] = useState<BootPhase>(() => (
    window.location.pathname === "/account/callback"
      ? { kind: "signing-in" }
      : { kind: "booting", message: "Restoring your workspace…" }
  ));

  useEffect(() => {
    // Listens for a sign-out in another tab before this page reads the account.
    sharedWebDomainCache();
    let disposed = false;
    let bootUpdating = false;
    const unsubscribeReloading = subscribeStaleChunkReloading((active) => {
      if (disposed || !bootUpdating) return;
      if (active) {
        setPhase({ kind: "updating", message: "Loading the latest version now." });
        return;
      }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      setPhase({
        kind: "error",
        message: offline
          ? `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`
          : `A new version of ${BRAND.NAME} is available. Reload this tab to continue.`,
      });
    });

    void (async () => {
      // `?invite=<CODE>`: a friend's invite (the website's invite page) or an
      // ad's promo code (any link from the website). Signed out (below), the
      // sign-in card's box shows it and it is entered after sign-in. Signed in,
      // an invite opens Settings › Account with it in the box, which asks
      // before it is added; a promo code is entered for the account at once.
      const inviteInUrl = new URLSearchParams(window.location.search).get("invite");
      const codeInUrl = parseCloudCode(inviteInUrl);
      const cloudLinkInUrl = cloudLinkFromSearch(window.location.search);
      if (cloudLinkInUrl) stashCloudLink(cloudLinkInUrl);
      stripCloudLinkParams();
      const githubReturnInUrl = githubReturnFromSearch(window.location.search);
      if (githubReturnInUrl) stashGithubReturn(githubReturnInUrl);
      stripGithubReturnParams();
      if (LEGACY_PATHS.has(window.location.pathname)) {
        window.history.replaceState(null, "", "/");
      }
      const path = window.location.pathname;
      const landingUrl = window.location.href;
      const signInRoute = path === WEB_CLIENT_SIGN_IN_PATH || path === WEB_CLIENT_SIGN_IN_RETURN_PATH;
      // A sign-in started on a computer (the desktop app, `daex login`) opens
      // this page with its authorize URL in `?continue=`. The card signs the
      // person in to Clerk and goes on there; this browser's own DAEX Web
      // session, signed in or not, plays no part.
      const handoff = signInRoute ? accountClient.signInHandoff(window.location.search) : null;
      const handoffFapiBase = handoff ? accountClient.clerkFrontendApiBase() : null;
      if (handoff) {
        const { WebSignInScreen } = await import("../../components/onboarding/WebSignInGate");
        if (disposed) return;
        const account = createAccountNamespace(accountClient);
        Object.assign(window.ade, {
          account: {
            ...account,
            // The card's fallback button (Clerk unreachable) must finish the
            // computer's sign-in on Clerk's own page, not sign this browser in
            // to DAEX Web.
            startLogin: async () => {
              window.location.assign(handoff.hostedUrl);
              return {
                sessionId: "browser-redirect",
                authorizeUrl: handoff.hostedUrl,
                expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
              };
            },
          },
        });
        // `?surface=` goes along to Google, GitHub or Apple and back, where a new account is made.
        const handoffSurface = handoffSignupSurface(window.location.search);
        // The computer's sign-in carries its code on this address, never in this browser's own held code.
        const handoffPromo = codeInUrl?.kind === "promo" ? codeInUrl.code : null;
        // Strip single-use GitHub auth return parameters from the address bar
        // while keeping `continue`, `surface`, and `invite` intact (landingUrl still holds them).
        if (window.location.search.includes("githubAuth=")) {
          const clean = new URL(window.location.href);
          for (const key of ["githubAuth", "status", "setup", "code"]) clean.searchParams.delete(key);
          window.history.replaceState(null, "", `${clean.pathname}${clean.search}`);
        }
        const setup: ClerkSignInSetup | undefined = handoffFapiBase
          ? {
              fapiBase: handoffFapiBase,
              directoryBaseUrl: accountClient.getDirectoryBaseUrl(),
              fresh: handoff.fresh,
              oauthReturnUrl: `${window.location.origin}${WEB_CLIENT_SIGN_IN_RETURN_PATH}?continue=${encodeURIComponent(handoff.continueUrl)}${handoffSurface ? `&surface=${handoffSurface}` : ""}${handoffPromo ? `&invite=${handoffPromo}` : ""}`,
              resumeOAuth: path === WEB_CLIENT_SIGN_IN_RETURN_PATH,
              landingUrl,
              ...(handoffSurface
                ? {
                    signupOrigin: {
                      surface: handoffSurface,
                      promoCode: () => handoffPromo,
                      source: webSignupSource(),
                      entry: webSignupEntry(),
                      attribution: webSignupAttribution(),
                      anonId: webSignupAnonId(),
                      gravity: webGravityAttribution,
                    },
                  }
                : {}),
              finish: (decorate) => {
                window.location.assign(decorate(handoff.continueUrl));
              },
            }
          : undefined;
        setPhase({
          kind: "signed-out",
          SignIn: function ComputerSignIn() {
            return <WebSignInScreen clerk={setup} subtitle={`Sign in to finish setting up ${BRAND.NAME} on your computer.`} promoCode={handoffPromo} />;
          },
        });
        return;
      }

      const resumeOAuth = path === WEB_CLIENT_SIGN_IN_RETURN_PATH;
      const sitePromptArrival = takeSitePromptArrival();
      // What the person just asked for on daex.dev goes before whatever waited from earlier: a link, a page, a plan or a return from GitHub.
      if (sitePromptArrival?.trusted) {
        stashPendingTarget(null);
        takeCloudLink();
        clearGithubReturnStash();
        clearGithubCloudConnectIntent();
      }
      if (signInRoute) window.history.replaceState(null, "", WELCOME_PATH);
      // A link in this URL replaces any stored one. A stored link keeps its own
      // age, so revisiting DAEX Web does not keep an abandoned link alive.
      // A plain start is no link: a reload of the sign-in page, or of the page
      // the sign-in came back to, keeps the stored one.
      const searchAtBoot = window.location.search;
      const linkInUrl = path === "/open" || (isAppRoute(path) && !isPlainStart(path, searchAtBoot));
      const wasCallback = path === "/account/callback";
      let signInGatePreload: Promise<unknown> | null = null;
      let workspacePreload: Promise<void> | undefined;
      let bootstrapFinished = false;
      if (!wasCallback) {
        void accountClient.hasPersistedSession().then((restorable) => {
          if (disposed || bootstrapFinished) return;
          if (restorable) {
            workspacePreload = preloadSignedInWorkspace();
          } else {
            // Start fetching the lightweight sign-in card chunk immediately so it
            // overlaps with bootstrap completion and the privacy prune.
            signInGatePreload ??= import("../../components/onboarding/WebSignInGate");
            void signInGatePreload.catch(() => undefined);
          }
        });
      }

      // Overlap route-chunk loading with account bootstrap instead of chaining
      // `import("./webRoutes")` ahead of `accountClient.bootstrap()`.
      const routeTargetPromise: Promise<DeeplinkTarget | null> = linkInUrl
        ? import("./webRoutes").then(({ parseOpenTarget, parseWebPath }) => {
            if (disposed) return null;
            const parsed = path === "/open"
              ? parseOpenTarget(searchAtBoot)
              : parseWebPath(`${path}${searchAtBoot}`);
            stashPendingTarget(parsed);
            return parsed;
          })
        : Promise.resolve(readPendingTarget());

      const [snapshot, pendingTarget]: [BrowserAccountSnapshot, DeeplinkTarget | null] = await Promise.all([
        accountClient.bootstrap(),
        routeTargetPromise,
      ]);
      bootstrapFinished = true;
      if (disposed) return;

      if (!browserAccountIsSignedIn(snapshot.state)) {
        // A page with no deeplink target (Settings, Scouts, Activity, Upstream, Verify)
        // waits for the sign-in too. Signed in, the address itself opens it.
        if (linkInUrl && !pendingTarget) stashPendingPage(landingUrl);
        if (inviteInUrl) holdPendingInvite(inviteInUrl, { linked: true });
        captureWebClientOpened(null);
        if (sitePromptArrival) captureWebSitePrompt({ outcome: "arrived", trusted: sitePromptArrival.trusted }, null);
        // Prune any previous account's cached catalogs and account-owned
        // environments in parallel with loading the sign-in screen, without
        // loading the full sync client.
        const envStore = new WebClientEnvStore();
        const [{ WebSignInScreen }] = await Promise.all([
          signInGatePreload ?? import("../../components/onboarding/WebSignInGate"),
          envStore.pruneMachineCatalogs(null).catch(() => undefined),
          envStore.pruneAccountOwnedEnvironments(null).catch(() => undefined),
          sharedWebDomainCache().pruneForAccount(null).catch(() => undefined),
        ]);
        if (disposed) return;
        const cssFailure = getRecordedCssPreloadFailure();
        if (cssFailure) throw cssFailure;
        Object.assign(window.ade, { account: createAccountNamespace(accountClient) });
        window.history.replaceState(null, "", WELCOME_PATH);
        // A link waits for the sign-in; the card says so.
        const linkWaiting = (pendingTarget ?? readPendingTarget() ?? readPendingPage()) != null || peekCloudLink() != null;
        // The sign-in came back and failed: the card says why.
        const callbackFailure = wasCallback && snapshot.state === "auth_expired" ? snapshot.message : null;
        const sitePrompt = waitingSitePrompt(null);
        const cameBack = resumeOAuth || wasCallback || new URL(landingUrl).searchParams.has("githubAuth");
        const clerk = webClerkSignInSetup(accountClient, resumeOAuth, landingUrl, sitePromptAutoStart(sitePrompt, cameBack));
        const subtitle = sitePrompt
          ? sitePrompt.trusted ? "Your prompt is saved. Sign in to build it." : "Your prompt opens after you sign in."
          : undefined;
        captureWebPreConnectStep("gate_viewed", null);
        setPhase({
          kind: "signed-out",
          SignIn: function SignIn() {
            return <WebSignInScreen linkWaiting={linkWaiting} subtitle={subtitle} clerk={clerk} callbackFailure={callbackFailure} invite />;
          },
        });
        return;
      }

      if (snapshot.userId) bindSitePrompts(snapshot.userId);
      if (sitePromptArrival) captureWebSitePrompt({ outcome: "arrived", trusted: sitePromptArrival.trusted }, snapshot.userId);
      // A prompt on its way to Home keeps the page: the invite is then entered as it is after a sign-in.
      if (codeInUrl?.kind === "invite" && !sitePromptArrival?.trusted) {
        window.history.replaceState(null, "", `/settings?tab=general&invite=${codeInUrl.code}`);
      } else if (codeInUrl) {
        // `PendingInviteRedeemer` enters it once the account reads, and says what happened.
        holdPendingInvite(codeInUrl.code, { linked: true });
        const url = new URL(window.location.href);
        url.searchParams.delete("invite");
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      }
      setPhase({ kind: "booting", message: "Opening your projects…" });
      const [{ WebClientRoot }, { AdeSyncClient, bindProjectHostRecoveryClient }] = await Promise.all([
        import("./WebClientRoot"),
        import("../sync"),
      ]);
      if (disposed) return;
      const client = new AdeSyncClient();
      bindProjectHostRecoveryClient(client);
      setPhase({
        kind: "signed-in",
        SignedIn: function SignedInShell() {
          return (
            <WebClientRoot
              client={client}
              accountClient={accountClient}
              initialAccount={snapshot}
              initialWasCallback={wasCallback}
              initialPendingTarget={pendingTarget}
              workspacePreload={workspacePreload}
            />
          );
        },
      });
    })().catch((error) => {
      if (disposed) return;
      if (reloadForStaleChunk(error, { allowDelayed: true })) {
        bootUpdating = true;
        setPhase({ kind: "updating", message: "Loading the latest version now." });
        return;
      }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      const isChunk = isChunkLoadFailure(error);
      if (!(isChunk && offline)) {
        reportWebBootError(error, { boundary: "web_boot_async" });
      }
      setPhase({
        kind: "error",
        message: isChunk
          ? (offline
              ? `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`
              : `A new version of ${BRAND.NAME} is available. Reload this tab to continue.`)
          : (error instanceof Error ? error.message : String(error)),
      });
    });

    return () => {
      disposed = true;
      unsubscribeReloading();
      if (bootUpdating) cancelPendingStaleChunkReload();
    };
  }, [accountClient]);

  const retryBoot = () => {
    // Never navigate an offline tab onto the browser's dead offline page.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      cancelPendingStaleChunkReload();
      setPhase({
        kind: "error",
        message: `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`,
      });
      return;
    }
    triggerManualChunkReload();
  };

  switch (phase.kind) {
    case "signing-in":
      return <ProgressScreen title="Signing in…" message="Completing secure sign-in…" />;
    case "booting":
      return <ProgressScreen title={`Starting ${BRAND.NAME}`} message={phase.message} />;
    case "updating":
      return (
        <ScreenShell title={`Updating ${BRAND.NAME}…`} subtitle={phase.message}>
          <button
            type="button"
            style={primaryButton({ height: 36 })}
            onClick={retryBoot}
          >
            Reload now
          </button>
        </ScreenShell>
      );
    case "error":
      return (
        <ScreenShell title={`${BRAND.NAME} Web couldn't start`} subtitle={phase.message}>
          <button
            type="button"
            style={primaryButton({ height: 36 })}
            onClick={retryBoot}
          >
            Retry
          </button>
        </ScreenShell>
      );
    case "signed-out": {
      const SignIn = phase.SignIn;
      return <SignIn />;
    }
    case "signed-in": {
      const SignedIn = phase.SignedIn;
      return <SignedIn />;
    }
  }
}
