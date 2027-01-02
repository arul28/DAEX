import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CircleNotch, DeviceMobile, WarningCircle } from "@phosphor-icons/react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { fetchAccountStatus, accountSessionTitle, type AdeAccountSessionState } from "../../lib/account";
import { phoneScreenDisclosure } from "../../lib/accountLogin";
import { useSignInFlow } from "../account/useSignInFlow";
import type { ClerkSignInSetup } from "../../webclient/account/useClerkSignIn";
import { ClerkSignInPanel } from "./ClerkSignInPanel";
import { SignInInviteField, SignInPromoCard } from "./SignInInviteField";
import { COLORS } from "../lanes/laneDesignTokens";
import { AdeWordmark } from "../ui/AdeWordmark";
import { PRIVACY_URL, TERMS_URL } from "../../../shared/legalLinks";
import { markPrivacyPolicyNoticeSeen } from "../../lib/privacyPolicyNotice";
import { isWebClientMode } from "../../lib/webClientMode";
import { captureWebSignIn, noteWebClientHumanInteraction } from "../../webclient/preConnectAnalytics";
import { BRAND } from "../../../shared/brand";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";

// The notice system (popover, issue report), brain repair (confirm dialog,
// issue report), and another-device QR panel load only when shown. Imported
// eagerly, they added ~200 KB of desktop/fallback JS to DAEX Web's sign-in page.
const Banner = lazy(() => import("../ui/notice/Banner").then((module) => ({ default: module.Banner })));
const BrainRepairButton = lazy(() => import("../settings/BrainRepairButton").then((module) => ({ default: module.BrainRepairButton })));
const AnotherDeviceSignInPanel = lazy(() => import("../account/AnotherDeviceSignInPanel").then((module) => ({ default: module.AnotherDeviceSignInPanel })));

/**
 * Every sign-in that runs in the desktop or web renderer passes this card (the
 * desktop gate, ADE Web, and the page a desktop or `ade login` sign-in opens),
 * so the agreement lives here. The links open the system browser in the
 * desktop app and a new tab on the web.
 */
function LegalLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={isWebClientMode() ? undefined : (event) => {
        event.preventDefault();
        void import("../../lib/openExternal").then((m) => m.openExternalUrl(href));
      }}
    >
      {children}
    </a>
  );
}

/** After this long in the browser, the card also offers the link to copy. */
const OFFER_LINK_AFTER_MS = 30_000;

function LegalAgreementLine() {
  return (
    <p className="ade-glass-legal" data-testid="sign-in-legal">
      By continuing, you agree to {BRAND.NAME}'s <LegalLink href={TERMS_URL}>Terms</LegalLink> and{" "}
      <LegalLink href={PRIVACY_URL}>Privacy Policy</LegalLink>.
    </p>
  );
}

/**
 * The launch gate's sign-in card over the installer sky or a chosen scene.
 * Needs `launchGateGlass.css` and an `.ade-gate` ancestor for its tokens. The
 * sign-in state is the Account page's (`useSignInFlow`); only the drawing
 * differs. With `clerk` (ADE Web, and the page a desktop sign-in opens) the
 * card runs the whole Clerk sign-in itself and falls back to the one button,
 * which opens Clerk's hosted page, only when Clerk cannot be reached.
 */
export function GlassSignInCard({
  configured,
  onSignedIn,
  sessionState = "signed_out",
  subtitle,
  callbackFailure,
  clerk,
  invite = false,
  promoCode,
}: {
  configured: boolean;
  onSignedIn: () => void;
  sessionState?: AdeAccountSessionState;
  /** Replaces the default line under the title (a notice still wins). */
  subtitle?: string;
  /** Why the browser sign-in that just came back failed. Shown until the person tries again. */
  callbackFailure?: string | null;
  clerk?: ClerkSignInSetup;
  /**
   * Offer the optional invite field (`SignInInviteField`) on the desktop gate
   * and DAEX Web. Not the page a desktop sign-in opens in the browser: a code
   * held there would never reach the desktop that signs in.
   */
  invite?: boolean;
  /** The promo code a computer sent along to this page (its sign-in carries it), shown as the gift it is. */
  promoCode?: string | null;
}) {
  // This card shows the agree line for the current policy, so a sign-in here
  // needs no "We updated our Privacy Policy" notice afterwards.
  const onSignedInHere = useCallback(() => {
    markPrivacyPolicyNoticeSeen();
    onSignedIn();
  }, [onSignedIn]);
  const clerkHere = useMemo<ClerkSignInSetup | undefined>(() => clerk && {
    ...clerk,
    finish: (decorate) => {
      markPrivacyPolicyNoticeSeen();
      return clerk.finish(decorate);
    },
  }, [clerk]);
  const phoneAccess = phoneScreenDisclosure();
  const { phase, error, beginLogin, cancel, browser, busy, unreadable, expired, notice, repair, signInLabel, otherDevice } = useSignInFlow({
    onSignedIn: onSignedInHere,
    sessionState,
  });
  const blocked = busy || !configured;
  const [triedAgain, setTriedAgain] = useState(false);
  const onAttempt = useCallback(() => setTriedAgain(true), []);
  useEffect(() => {
    if (busy) onAttempt();
  }, [busy, onAttempt]);
  // The browser sign-in owns the primary button while it runs: one spinner,
  // with Cancel and the link right under it.
  const loginActive = phase === "starting" || phase === "awaiting";
  const [linkOffered, setLinkOffered] = useState(false);
  useEffect(() => {
    setLinkOffered(false);
    if (phase !== "awaiting") return;
    const timer = window.setTimeout(() => setLinkOffered(true), OFFER_LINK_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);
  const { copy, copied } = useCopyToClipboard({ write: copyTextToClipboard });
  const browserFailed = phase === "awaiting" && !browser.opened;
  const offerCopy = Boolean(browser.authorizeUrl) && (browserFailed || linkOffered);
  const primaryLabel = phase === "starting"
    ? "Opening browser…"
    : phase === "awaiting"
      ? browserFailed ? "Waiting for sign-in…" : "Waiting in your browser…"
      : signInLabel;
  const [clerkUnavailable, setClerkUnavailable] = useState(false);
  const onClerkUnavailable = useCallback(() => setClerkUnavailable(true), []);
  const showClerk = Boolean(clerk) && configured && !clerkUnavailable && !unreadable;
  return (
    <div className="ade-glass-card ade-sign-in-card" data-testid="sign-in-glass-card">
      <span className="ade-glass-mark">
        <AdeWordmark alt="" draggable={false} />
      </span>
      <h1 className="ade-glass-title">
        {unreadable || expired ? accountSessionTitle(sessionState) : `Sign in to ${BRAND.NAME}`}
      </h1>
      <p className="ade-glass-sub">
        {notice ?? subtitle ?? `One ${BRAND.NAME} account for all your devices. Free models and cloud credits included.`}
      </p>

      {!configured ? (
        <div className="ade-glass-notice">
          <WarningCircle size={16} weight="fill" color={COLORS.warning} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>Account sign-in isn't available in this build.</span>
        </div>
      ) : null}

      {callbackFailure && configured && !triedAgain ? (
        <div className="ade-glass-notice" role="alert" data-testid="sign-in-callback-failure">
          <WarningCircle size={16} weight="fill" color={COLORS.warning} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{callbackFailure}</span>
        </div>
      ) : null}

      {showClerk && clerkHere ? (
        <ClerkSignInPanel setup={clerkHere} onUnavailable={onClerkUnavailable} onAttempt={onAttempt} />
      ) : unreadable ? (
        <div style={{ marginTop: 26, display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
          {repair.available ? (
            <Suspense fallback={null}>
              <BrainRepairButton repair={repair} height={44} />
            </Suspense>
          ) : (
            <button
              type="button"
              className="ade-glass-secondary"
              onClick={() => void fetchAccountStatus({ force: true })}
            >
              Try again
            </button>
          )}
          <button
            type="button"
            className="ade-glass-link"
            disabled={blocked}
            onClick={() => {
              if (isWebClientMode()) {
                noteWebClientHumanInteraction();
                captureWebSignIn("started", "hosted");
              }
              void beginLogin();
            }}
          >
            Sign in anyway
          </button>
        </div>
      ) : otherDevice.prompt ? (
        <div style={{ marginTop: 22 }}>
          <Suspense fallback={null}>
            <AnotherDeviceSignInPanel prompt={otherDevice.prompt} onCancel={otherDevice.cancel} />
          </Suspense>
        </div>
      ) : (
        <div style={{ marginTop: 26, display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="ade-glass-primary"
            disabled={blocked}
            onClick={() => {
              if (isWebClientMode()) {
                noteWebClientHumanInteraction();
                captureWebSignIn("started", "hosted");
              }
              void beginLogin();
            }}
          >
            {loginActive || otherDevice.starting ? <CircleNotch size={16} weight="bold" className="animate-spin" /> : null}
            {primaryLabel}
            {busy ? null : <ArrowRight size={16} weight="bold" className="ade-glass-primary-arrow" />}
          </button>
          {loginActive ? (
            <div className="ade-glass-login-actions" role="status" data-testid="sign-in-awaiting">
              {browserFailed ? <span>Couldn't open your browser.</span> : null}
              <button type="button" className="ade-glass-link" onClick={cancel}>
                Cancel
              </button>
              {phase === "awaiting" && browser.authorizeUrl && !browserFailed ? (
                <button type="button" className="ade-glass-link" onClick={() => void browser.reopen()}>
                  Open browser again
                </button>
              ) : null}
              {offerCopy && browser.authorizeUrl ? (
                <button type="button" className="ade-glass-link" onClick={() => void copy(browser.authorizeUrl!)}>
                  {copied ? "Link copied" : "Copy sign-in link"}
                </button>
              ) : null}
            </div>
          ) : null}
          {otherDevice.available ? (
            <button
              type="button"
              className="ade-glass-link ade-glass-device"
              disabled={!configured || otherDevice.starting}
              onClick={() => void otherDevice.begin()}
            >
              {otherDevice.starting
                ? <CircleNotch size={14} weight="bold" className="animate-spin" />
                : <DeviceMobile size={15} weight="regular" />}
              <span>Sign in from your phone or another device</span>
            </button>
          ) : null}
        </div>
      )}

      {/* Keep drafts and held codes visible during another-device sign-in. */}
      {invite && configured && !unreadable ? <SignInInviteField /> : null}
      {!invite && promoCode && configured && !unreadable ? <SignInPromoCard code={promoCode} /> : null}

      {phoneAccess && <p className="ade-glass-legal">{phoneAccess}</p>}
      <LegalAgreementLine />

      {error ? (
        <Suspense fallback={null}>
        <Banner
          layout="inline"
          style={{ marginTop: 14 }}
          model={{
            id: "glass-sign-in-error",
            tone: "error",
            title: error,
            report: { surface: "account_sign_in" },
          }}
        />
        </Suspense>
      ) : null}
    </div>
  );
}
