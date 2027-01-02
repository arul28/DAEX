import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  activeClerkSession,
  ClerkApiError,
  ClerkFrontendApi,
  type ClerkClientState,
  type ClerkEnvironment,
  type ClerkSessionSummary,
  type ClerkSignIn,
  type ClerkSignUp,
} from "./clerkFrontendApi";
import { runClerkCaptcha, signUpNeedsCaptcha } from "./clerkCaptcha";
import { expectedErrorKind } from "../../../shared/expectedError";
import { captureError } from "../../../shared/sentry/capture";
import { captureWebSignIn, forgetWebGravityAttribution, webGravityMeasure, type WebSignInMethod } from "../preConnectAnalytics";
import { IN_APP_BROWSER_GOOGLE_HINT, isEmbeddedInAppBrowser } from "./inAppBrowser";
import { sendXSignupConversion } from "./xSignupConversion";
import {
  GITHUB_APP_PATHS,
  GITHUB_APP_SIGN_IN_TTL_MS,
  type GithubAppAccountAuthRedeemResponse,
  type GithubAppAccountAuthStartResponse,
} from "../../../../../account-directory/src/githubApp/contract";

/**
 * What ADE's own sign-in card needs to run a Clerk sign-in on its page.
 * Built by the boot shell (`WebClientBoot`), for two callers:
 *  - ADE Web's signed-out page: `finish` starts ADE Web's OAuth sign-in, which
 *    Clerk completes at once because this page just made the session;
 *  - the page a desktop or CLI sign-in opens (`/sign-in?continue=…`): `finish`
 *    goes on to that sign-in's authorize URL.
 */
export type ClerkSignInSetup = {
  /** Clerk's Frontend API origin, the same as the OAuth issuer. */
  fapiBase: string;
  /** Account directory origin for 1-step GitHub App sign-in (`POST /github/app/auth/start`). */
  directoryBaseUrl?: string | null;
  /** The person signed out: end the browser's Clerk session and ask again. */
  fresh: boolean;
  /** Where Google / GitHub / Apple send the browser back to. */
  oauthReturnUrl: string;
  /** This page load is that return. */
  resumeOAuth: boolean;
  /**
   * Called once this browser holds an active Clerk session. `decorate` must
   * wrap any URL on the Clerk instance the page then navigates to.
   */
  finish: (decorate: (url: string) => string) => Promise<void> | void;
  /**
   * The URL this page loaded with, when the shell has already rewritten the
   * address bar: a development instance's OAuth return carries its dev-browser
   * id there.
   */
  landingUrl?: string;
  /** The way in the person already picked on daex.dev. */
  autoStart?: {
    method: "github" | "google" | "apple" | "email";
    /** The card starts it by itself. False on a page they came back to: that one shows the buttons. */
    due: boolean;
    /** Uses up the one automatic start. False: it was used already. */
    spend: () => boolean;
    /** It came to nothing here. */
    ended: (how: "sign_in_failed" | "sign_in_cancelled") => void;
  };
  /**
   * Where a sign-up this card makes comes from, sent to Clerk as
   * `unsafe_metadata` (`daex_signup_surface`, `daex_signup_source`,
   * `daex_signup_entry`). Only a
   * suggestion (as is `daex_signup_code`): the account server's Clerk webhook keeps a value only when it
   * is on its own closed list (`signupOrigin` in signupAnalytics.ts).
   */
  signupOrigin?: {
    surface: "web_client" | "desktop" | "cli";
    /** The promo code in this sign-up, read when the account is made (it can be typed until then); the account server checks it. */
    promoCode?: () => string | null;
    source?: string | null;
    entry?: string | null;
    /** `campaign` and `utm_source` / `utm_medium` / `utm_campaign` slugs (`webSignupAttribution`). */
    attribution?: Record<string, string> | null;
    /** Random anonymous PostHog id carried from `daex.dev` / `app.daex.dev` (`webSignupAnonId`). */
    anonId?: string | null;
    /**
     * The kept Gravity ad click (`?daex_gr=` form, `webGravityAttribution`), read when the sign-up is sent, so an
     * opt-out or a used click since the page opened counts; the account server checks it again.
     */
    gravity?: () => string | null;
  };
};

export type ClerkSignInStep =
  | { kind: "loading" }
  /** Clerk cannot be reached or answered in a shape this card does not know: show Clerk's own page instead. */
  | { kind: "unavailable" }
  | { kind: "choose"; session: ClerkSessionSummary }
  | { kind: "form" }
  /** `sends` counts the codes sent for this attempt, so each resend restarts the cooldown. */
  | { kind: "code"; email: string; flow: "sign_in" | "sign_up"; attemptId: string; sends: number }
  | { kind: "finishing"; message: string };

export type ClerkSignInBusy = null | "email" | "code" | "resend" | "switch" | `oauth_${string}`;

const SELECT_ACCOUNT_STRATEGIES = new Set(["oauth_google", "oauth_github"]);
const LAST_PROVIDER_KEY = "ade-web:last-sign-in-provider";
const GITHUB_AUTH_PENDING_KEY = "ade-web:github-auth-pending";
const GITHUB_AUTH_PENDING_TTL_MS = GITHUB_APP_SIGN_IN_TTL_MS;
const GITHUB_AUTH_TIMEOUT_MS = 15_000;

export type LastSignInProvider = "oauth_github" | "oauth_google" | "oauth_apple" | "email";

function readLastSignInProvider(): LastSignInProvider | null {
  try {
    const raw = window.localStorage.getItem(LAST_PROVIDER_KEY);
    return raw === "oauth_github" || raw === "oauth_google" || raw === "oauth_apple" || raw === "email" ? raw : null;
  } catch {
    return null;
  }
}

function saveLastSignInProvider(provider: LastSignInProvider): void {
  try {
    window.localStorage.setItem(LAST_PROVIDER_KEY, provider);
  } catch {
    // Storage unavailable; skip silently.
  }
}

type PendingGithubAuth = { signInId: string; redeemSecret: string; mode: "install" | "authorize"; savedAt: number };

/** The storage every tab shares comes first: GitHub can come back in a tab that didn't start the sign-in. */
const STORAGE_NAMES = ["localStorage", "sessionStorage"] as const;

/** One row per sign-in, so one tab never ends another tab's. */
function githubAuthKey(signInId: string): string {
  return `${GITHUB_AUTH_PENDING_KEY}:${signInId}`;
}

/** The sign-ins still open, newest first. Old and unreadable rows are removed. */
function pendingGithubAuths(): PendingGithubAuth[] {
  const found: PendingGithubAuth[] = [];
  for (const name of STORAGE_NAMES) {
    try {
      const store = window[name];
      for (const key of Object.keys(store).filter((entry) => entry.startsWith(GITHUB_AUTH_PENDING_KEY))) {
        let row: Partial<PendingGithubAuth> | null = null;
        try {
          row = JSON.parse(store.getItem(key) ?? "null") as Partial<PendingGithubAuth> | null;
        } catch {
          // Unreadable: removed below.
        }
        if (
          typeof row?.signInId !== "string"
          || typeof row.redeemSecret !== "string"
          || typeof row.savedAt !== "number"
          || Date.now() - row.savedAt > GITHUB_AUTH_PENDING_TTL_MS
        ) {
          store.removeItem(key);
          continue;
        }
        found.push({
          signInId: row.signInId,
          redeemSecret: row.redeemSecret,
          mode: row.mode === "authorize" ? "authorize" : "install",
          savedAt: row.savedAt,
        });
      }
    } catch {
      // Blocked storage (the getter itself can throw SecurityError in hardened browsers).
    }
  }
  return found.sort((left, right) => right.savedAt - left.savedAt);
}

function savePendingGithubAuth(signInId: string, redeemSecret: string, mode: "install" | "authorize"): boolean {
  pendingGithubAuths();
  const key = githubAuthKey(signInId);
  const serialized = JSON.stringify({ signInId, redeemSecret, mode, savedAt: Date.now() } satisfies PendingGithubAuth);
  for (const name of STORAGE_NAMES) {
    try {
      const store = window[name];
      store.setItem(key, serialized);
      if (store.getItem(key) === serialized) return true;
    } catch {
      // Try the next storage.
    }
  }
  return false;
}

function readPendingGithubAuth(signInId: string): PendingGithubAuth | null {
  return pendingGithubAuths().find((row) => row.signInId === signInId) ?? null;
}

function clearPendingGithubAuth(signInId: string): void {
  for (const name of STORAGE_NAMES) {
    try {
      window[name].removeItem(githubAuthKey(signInId));
    } catch {
      // Ignore blocked storage.
    }
  }
}

function readGithubAuthReturnParams(rawUrl: string): { signInId: string; status: string | null; code: string | null } | null {
  try {
    const url = new URL(rawUrl);
    const signInId = url.searchParams.get("githubAuth");
    if (!signInId) return null;
    return { signInId, status: url.searchParams.get("status"), code: url.searchParams.get("code") };
  } catch {
    return null;
  }
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ClerkApiError) return error.message;
  if (error instanceof Error && error.message && error.name !== "TypeError" && error.name !== "TimeoutError") {
    return error.message;
  }
  return fallback;
}

const FAILURE_REASONS: Record<string, string> = {
  form_code_incorrect: "invalid_code",
  form_code_expired: "expired",
  verification_expired: "expired",
  github_auth_missing: "expired",
  sign_in_gone: "expired",
  github_auth_denied: "cancelled",
  denied: "cancelled",
  oauth_access_denied: "cancelled",
  github_auth_requested: "org_approval",
  no_verified_email: "no_verified_email",
  form_identifier_invalid: "invalid_email",
  form_param_format_invalid: "invalid_email",
  no_email_code: "wrong_method",
  account_locked: "account_locked",
  user_locked: "account_locked",
  sign_up_incomplete: "more_steps",
  sign_in_incomplete: "more_steps",
  too_many_requests: "rate_limited",
};
/** The box was empty: not an attempt. */
const NOT_ATTEMPTS = new Set(["email_required", "code_required"]);

/** Why a sign-in failed, for analytics: a closed reason and the error's own name. */
function signInFailure(cause: unknown): { reason: string; code: string } {
  if (!(cause instanceof ClerkApiError)) {
    const network = expectedErrorKind(cause) === "network"
      || (cause instanceof Error && (cause.name === "TypeError" || cause.name === "TimeoutError"));
    return { reason: network ? "network" : "other", code: network ? "network" : "unknown" };
  }
  const reason = FAILURE_REASONS[cause.code]
    ?? (cause.code.startsWith("captcha") ? "captcha" : null)
    ?? (cause.status === 429 ? "rate_limited" : cause.status >= 500 ? "unavailable" : "other");
  return { reason, code: cause.code };
}

const OAUTH_METHODS: Record<string, WebSignInMethod> = {
  oauth_github: "github",
  oauth_google: "google",
  oauth_apple: "apple",
};

/** The card falls back to Clerk's hosted page; report why, so a Clerk API change or outage shows up. */
function reportUnavailable(reason: string, cause?: unknown): void {
  captureError(cause ?? new Error(`Clerk sign-in card unavailable: ${reason}`), {
    fingerprint: ["web", "clerk_sign_in_unavailable", reason],
    tags: { area: "web_sign_in" },
    level: "warning",
    handled: true,
  });
}

/**
 * A sign-up Clerk left short of an account (a requirement this card does not
 * send). Report the fields it still wants: on 2026-11-24 a Clerk setting made
 * every new sign-up stop here, and nothing showed it for two days.
 */
function reportSignUpIncomplete(signUp: ClerkSignUp, flow: "email" | "oauth"): void {
  const status = signUp.status ?? "unknown";
  captureError(new Error(`Clerk sign-up incomplete: ${status}`), {
    fingerprint: ["web", "clerk_sign_up_incomplete", flow, status],
    tags: { area: "web_sign_in", flow, status, missing: signUp.missingFields.join(",") || "none" },
    level: "error",
    handled: true,
  });
}

/**
 * The card shows "By continuing, you agree to ADE's Terms and Privacy Policy"
 * above every way in, so a sign-up it creates carries that acceptance. Clerk
 * requires it while the instance's legal-consent setting is on.
 */
const LEGAL_ACCEPTED = { legal_accepted: true } as const;

function emailCodeFactor(signIn: ClerkSignIn): string | null {
  return signIn.supportedFirstFactors.find((factor) => factor.strategy === "email_code" && factor.emailAddressId)
    ?.emailAddressId ?? null;
}

/**
 * The sign-up's `unsafe_metadata` param (a JSON string, as clerk-js sends it),
 * or nothing. `daex_gm: "1"` lets the account server report the sign-up to
 * Gravity without an ad click (`webGravityMeasure`).
 */
function signupMetadataParam(origin: ClerkSignInSetup["signupOrigin"], promoCode: string | null): { unsafe_metadata?: string } {
  if (!origin) return {};
  const gravity = origin.gravity?.() ?? null;
  return {
    unsafe_metadata: JSON.stringify({
      daex_signup_surface: origin.surface,
      // Null, not left out: it also clears an earlier one.
      daex_signup_code: promoCode,
      ...(origin.source ? { daex_signup_source: origin.source } : {}),
      ...(origin.entry ? { daex_signup_entry: origin.entry } : {}),
      ...(origin.attribution?.campaign ? { daex_signup_campaign: origin.attribution.campaign } : {}),
      ...(origin.attribution?.utm_source ? { daex_signup_utm_source: origin.attribution.utm_source } : {}),
      ...(origin.attribution?.utm_medium ? { daex_signup_utm_medium: origin.attribution.utm_medium } : {}),
      ...(origin.attribution?.utm_campaign ? { daex_signup_utm_campaign: origin.attribution.utm_campaign } : {}),
      ...(origin.anonId ? { daex_signup_anon_id: origin.anonId } : {}),
      ...(gravity ? { daex_gr: gravity } : {}),
      // Read at submit, after this session's region lookup has answered.
      ...(webGravityMeasure() ? { daex_gm: "1" } : {}),
    }),
  };
}

/** Clerk refused the metadata param itself: the sign-up goes on without it. */
function refusedMetadataParam(cause: unknown): boolean {
  return cause instanceof ClerkApiError
    && (cause.code === "form_param_unknown" || cause.code === "form_param_format_invalid" || cause.code === "form_param_value_invalid")
    && JSON.stringify(cause.meta).includes("unsafe_metadata");
}

export function useClerkSignIn(setup: ClerkSignInSetup) {
  const api = useMemo(() => new ClerkFrontendApi({ fapiBase: setup.fapiBase }), [setup.fapiBase]);
  const [step, setStep] = useState<ClerkSignInStep>({ kind: "loading" });
  const [environment, setEnvironment] = useState<ClerkEnvironment | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ClerkSignInBusy>(null);
  const [lastUsedProvider] = useState<LastSignInProvider | null>(() => readLastSignInProvider());
  const [showDirectGithubFallback, setShowDirectGithubFallback] = useState(false);
  /** After "Use another account" (or a sign-out), Google and GitHub show their account picker. */
  const selectAccountRef = useRef(setup.fresh);
  const captchaBypassRef = useRef(false);
  /** The sign-in this page itself left for GitHub with; other tabs have their own. */
  const githubAuthLeftForRef = useRef<string | null>(null);
  const setupRef = useRef(setup);
  setupRef.current = setup;
  const finishedRef = useRef(false);
  /** The promo code the sign-up carries now. */
  const signUpPromoRef = useRef<string | null>(null);

  /** A sign-up with where it came from; never lost to that metadata. */
  const createSignUp = useCallback(async (params: Record<string, string | boolean | undefined>) => {
    const origin = setupRef.current.signupOrigin;
    const promoCode = origin?.promoCode?.() ?? null;
    const metadata = signupMetadataParam(origin, promoCode);
    signUpPromoRef.current = null;
    if (!metadata.unsafe_metadata) return await api.createSignUp(params);
    try {
      const created = await api.createSignUp({ ...params, ...metadata });
      signUpPromoRef.current = promoCode;
      return created;
    } catch (cause) {
      if (!refusedMetadataParam(cause)) throw cause;
      return await api.createSignUp(params);
    }
  }, [api]);

  /**
   * A step this card does not show (a second factor): the card's one button
   * takes over and opens Clerk's hosted page, which can ask for it.
   */
  const handToHostedPage = useCallback((method: WebSignInMethod) => {
    captureWebSignIn("handed_off", method);
    setError(null);
    setStep({ kind: "unavailable" });
  }, []);

  const finish = useCallback(async (sessionId: string | null, method: WebSignInMethod) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    setStep({ kind: "finishing", message: "Signing you in…" });
    try {
      if (sessionId) await api.touchSession(sessionId);
      // The kept ad click served this sign-up, or this person already had an account: it is not used again.
      forgetWebGravityAttribution();
      // Before `finish`, which can leave the page.
      captureWebSignIn("completed", method);
      await setupRef.current.finish((url) => api.decorateNavigationUrl(url));
    } catch (cause) {
      captureWebSignIn("failed", method, signInFailure(cause));
      finishedRef.current = false;
      setError(errorText(cause, "Sign-in didn't complete. Try again."));
      setStep({ kind: "form" });
    }
  }, [api]);

  const needsCaptcha = useCallback((oauthStrategy?: string | null) => (
    environment ? signUpNeedsCaptcha(environment, { captchaBypass: captchaBypassRef.current, oauthStrategy }) : false
  ), [environment]);

  /** Google / GitHub / Apple came back: finish whatever Clerk left on the client (clerk-js `_handleRedirectCallback`). */
  const resumeOAuth = useCallback(async (env: ClerkEnvironment, client: ClerkClientState) => {
    const { signIn, signUp } = client;
    const oauthStrategy = signIn?.firstFactorVerification.strategy ?? signUp?.externalAccountVerification.strategy;
    const method = OAUTH_METHODS[oauthStrategy ?? ""] ?? "hosted";
    const finishOAuth = (sessionId: string) => {
      if (oauthStrategy === "oauth_github" || oauthStrategy === "oauth_google" || oauthStrategy === "oauth_apple") {
        saveLastSignInProvider(oauthStrategy);
      }
      return finish(sessionId, method);
    };
    if (signIn?.status === "complete" && signIn.createdSessionId) return finishOAuth(signIn.createdSessionId);
    if (signIn?.status === "needs_second_factor") return handToHostedPage(method);
    if (signUp?.status === "complete" && signUp.createdSessionId) {
      sendXSignupConversion();
      return finishOAuth(signUp.createdSessionId);
    }
    const alreadySignedIn = [signIn?.firstFactorVerification, signUp?.externalAccountVerification]
      .find((verification) => verification?.errorCode === "identifier_already_signed_in" && verification.errorSessionId);
    if (alreadySignedIn?.errorSessionId) return finishOAuth(alreadySignedIn.errorSessionId);

    // An account that already exists came through the sign-up side.
    if (signUp?.externalAccountVerification.status === "transferable"
      && signUp.externalAccountVerification.errorCode === "external_account_exists") {
      const transferred = await api.createSignIn({ transfer: true });
      if (transferred.status === "complete" && transferred.createdSessionId) return finishOAuth(transferred.createdSessionId);
      throw new ClerkApiError({ code: "transfer_incomplete", message: "Sign-in didn't complete. Try another way.", status: 200 });
    }

    // A new person: their provider account becomes an ADE account.
    if (signIn?.firstFactorVerification.status === "transferable") {
      const strategy = signIn.firstFactorVerification.strategy;
      const captcha = signUpNeedsCaptcha(env, { captchaBypass: client.captchaBypass, oauthStrategy: strategy })
        ? await runClerkCaptcha(env)
        : {};
      const created = await createSignUp({ transfer: true, ...LEGAL_ACCEPTED, ...captcha });
      if (created.status === "complete" && created.createdSessionId) {
        sendXSignupConversion();
        return finishOAuth(created.createdSessionId);
      }
      // OAuth providers (e.g. GitHub without public email, Apple) can return
      // `missing_requirements` for `email_address`: hand off cleanly to Clerk's
      // hosted page instead of dead-ending on an error (ADE-WEB-Y).
      if (
        created.status === "missing_requirements"
        && (created.missingFields.includes("email_address") || created.unverifiedFields.includes("email_address"))
      ) {
        return handToHostedPage(method);
      }
      reportSignUpIncomplete(created, "oauth");
      throw new ClerkApiError({
        code: "sign_up_incomplete",
        message: "Your account needs a step this page can't show. Use email instead, or try again.",
        status: 200,
      });
    }

    const failure = signIn?.firstFactorVerification.errorMessage ?? signUp?.externalAccountVerification.errorMessage;
    const session = activeClerkSession(client);
    if (!failure && session) return finishOAuth(session.id);
    const failureCode = signIn?.firstFactorVerification.errorCode ?? signUp?.externalAccountVerification.errorCode;
    throw new ClerkApiError({ code: failureCode ?? "oauth_incomplete", message: failure ?? "Sign-in didn't complete. Try again.", status: 200 });
  }, [api, createSignUp, finish, handToHostedPage]);

  /** Clears a session left from before so a new sign-in can start (Clerk keeps one session per browser). */
  const withFreshClient = useCallback(async <T,>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (cause) {
      if (cause instanceof ClerkApiError && cause.code === "session_exists") {
        await api.removeSessions();
        return await work();
      }
      throw cause;
    }
  }, [api]);

  const startClerkOAuth = useCallback(async (strategy: string, promptSelectAccount: boolean): Promise<void> => {
    const returnUrl = setupRef.current.oauthReturnUrl;
    const signIn = await withFreshClient(() => api.createSignIn({
      strategy,
      redirect_url: returnUrl,
      action_complete_redirect_url: returnUrl,
      oidc_prompt: promptSelectAccount && SELECT_ACCOUNT_STRATEGIES.has(strategy) ? "select_account" : undefined,
    }));
    const next = signIn.firstFactorVerification.externalVerificationRedirectUrl;
    if (!next) throw new ClerkApiError({ code: "no_redirect", message: "That sign-in option isn't available right now.", status: 200 });
    window.location.assign(next);
    // Keep the button busy while the browser leaves.
    await new Promise(() => undefined);
  }, [api, withFreshClient]);

  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();
    finishedRef.current = false;
    void (async () => {
      try {
        const landingUrl = setupRef.current.landingUrl;
        api.adoptDevBrowserFromUrl(
          { href: landingUrl ?? window.location.href },
          landingUrl ? () => undefined : (url) => window.history.replaceState(null, "", url),
        );
        const [env, initialClient] = await Promise.all([
          api.environment(abortController.signal),
          api.client(abortController.signal),
        ]);
        if (cancelled) return;
        if (!env.emailCodeEnabled && env.socialStrategies.length === 0) {
          reportUnavailable("no_sign_in_methods");
          captureWebSignIn("handed_off", "hosted", { reason: "unavailable", code: "no_sign_in_methods" });
          setStep({ kind: "unavailable" });
          return;
        }
        setEnvironment(env);
        captchaBypassRef.current = initialClient.captchaBypass;

        const landing = landingUrl ?? window.location.href;
        const githubAuthReturn = readGithubAuthReturnParams(landing);
        if (githubAuthReturn) {
          setStep({ kind: "finishing", message: "Finishing GitHub sign-in…" });
          try {
            const directory = setupRef.current.directoryBaseUrl?.replace(/\/+$/, "");
            const pending = readPendingGithubAuth(githubAuthReturn.signInId);
            if (!directory || !pending) {
              clearPendingGithubAuth(githubAuthReturn.signInId);
              throw new ClerkApiError({ code: "github_auth_missing", message: "That GitHub sign-in expired. Try again.", status: 0 });
            }
            if (githubAuthReturn.status === "denied") {
              clearPendingGithubAuth(githubAuthReturn.signInId);
              if (pending.mode === "install") setShowDirectGithubFallback(true);
              throw new ClerkApiError({ code: "github_auth_denied", message: "GitHub sign-in was cancelled.", status: 0 });
            }
            if (githubAuthReturn.status === "requested") {
              clearPendingGithubAuth(githubAuthReturn.signInId);
              setShowDirectGithubFallback(true);
              throw new ClerkApiError({
                code: "github_auth_requested",
                message: "Your organization needs to approve the DAEX GitHub App first. Sign in directly or try again once approved.",
                status: 0,
              });
            }
            if (!githubAuthReturn.code) {
              clearPendingGithubAuth(githubAuthReturn.signInId);
              throw new ClerkApiError({ code: "github_auth_missing_code", message: "GitHub sign-in didn't complete. Try again.", status: 0 });
            }
            const res = await fetch(`${directory}${GITHUB_APP_PATHS.authRedeem}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                signInId: pending.signInId,
                redeemSecret: pending.redeemSecret,
                callbackCode: githubAuthReturn.code,
              }),
              signal: AbortSignal.timeout(GITHUB_AUTH_TIMEOUT_MS),
            });
            const data = await res.json().catch(() => null) as GithubAppAccountAuthRedeemResponse | null;
            if (data?.resultCode === "two_factor_required") {
              clearPendingGithubAuth(githubAuthReturn.signInId);
              await startClerkOAuth("oauth_github", false);
              return;
            }
            if (!res.ok || !data || data.status !== "done" || !data.ticket) {
              if (res.status >= 500 || !data) {
                captureError(new Error(`GitHub 1-step redeem failed (${res.status})`), {
                  fingerprint: ["web", "github_auth_redeem_failed", String(res.status)],
                  tags: { area: "web_sign_in", status: String(res.status) },
                  handled: true,
                });
              } else {
                clearPendingGithubAuth(githubAuthReturn.signInId);
              }
              const message = data?.resultCode === "no_verified_email"
                ? "GitHub didn't share a verified email address. Verify your email on GitHub or sign in another way."
                : data?.resultCode === "account_locked"
                  ? "This account is currently locked. Contact support or sign in another way."
                  : data?.resultCode === "denied"
                    ? "GitHub sign-in was cancelled."
                    : "GitHub sign-in didn't complete. Try again.";
              throw new ClerkApiError({ code: data?.resultCode ?? "github_auth_failed", message, status: res.status });
            }
            clearPendingGithubAuth(githubAuthReturn.signInId);
            if (initialClient.sessions.length > 0) await api.removeSessions();
            const signedIn = await api.createSignIn({ strategy: "ticket", ticket: data.ticket });
            if (signedIn.status === "complete" && signedIn.createdSessionId) {
              saveLastSignInProvider("oauth_github");
              if (data.isNewAccount) sendXSignupConversion();
              await finish(signedIn.createdSessionId, "github");
              return;
            }
            throw new ClerkApiError({ code: "ticket_incomplete", message: "Sign-in didn't complete. Try again.", status: 200 });
          } catch (cause) {
            if (cancelled) return;
            if (!(cause instanceof ClerkApiError)) {
              captureError(cause, {
                fingerprint: ["web", "github_auth_redeem_exception"],
                tags: { area: "web_sign_in" },
                handled: true,
              });
            }
            captureWebSignIn("failed", "github", signInFailure(cause));
            setError(errorText(cause, "GitHub sign-in didn't complete. Try again."));
            setStep({ kind: "form" });
          }
          return;
        }

        if (setupRef.current.resumeOAuth) {
          setStep({ kind: "finishing", message: "Finishing sign-in…" });
          try {
            await resumeOAuth(env, initialClient);
          } catch (cause) {
            if (cancelled) return;
            const { signIn, signUp } = initialClient;
            const strategy = signIn?.firstFactorVerification.strategy ?? signUp?.externalAccountVerification.strategy;
            captureWebSignIn("failed", OAUTH_METHODS[strategy ?? ""] ?? "hosted", signInFailure(cause));
            setError(errorText(cause, "Sign-in didn't complete. Try again."));
            setStep({ kind: "form" });
          }
          return;
        }
        let client = initialClient;
        if (setupRef.current.fresh && client.sessions.length > 0) {
          client = await api.removeSessions();
          if (cancelled) return;
        }
        const session = activeClerkSession(client);
        setStep(session ? { kind: "choose", session } : { kind: "form" });
      } catch (cause) {
        if (cancelled) return;
        // Cross-origin FAPI calls (`origin_invalid`) and transient network/timeout
        // errors intentionally degrade to Clerk's hosted sign-in page without
        // raising a Sentry issue (ADE-WEB-N).
        const isExpectedNetwork = expectedErrorKind(cause) === "network";
        if (!(cause instanceof ClerkApiError && cause.code === "origin_invalid") && !isExpectedNetwork) {
          reportUnavailable("load_failed", cause);
        }
        captureWebSignIn("handed_off", "hosted", signInFailure(cause));
        setStep({ kind: "unavailable" });
      }
    })();
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [api, finish, resumeOAuth, startClerkOAuth]);

  // Back from Google / GitHub / Apple, or from the authorize step, the browser
  // can restore this page from its back/forward cache exactly as it left: a
  // button still busy and every control disabled. Hand the controls back.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      finishedRef.current = false;
      setBusy(null);
      setStep((current) => (current.kind === "finishing" ? { kind: "form" } : current));
      // If the user pressed Back from GitHub's install screen, surface the direct sign-in link now.
      const leftFor = githubAuthLeftForRef.current;
      if (leftFor && readPendingGithubAuth(leftFor)?.mode === "install") {
        setShowDirectGithubFallback(true);
      }
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  /** `method` is the way in this step belongs to; null for one that is not a sign-in. */
  const run = useCallback(async (label: ClerkSignInBusy, method: WebSignInMethod | null, work: () => Promise<void>, fallback: string) => {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (cause) {
      if (method && !(cause instanceof ClerkApiError && NOT_ATTEMPTS.has(cause.code))) {
        captureWebSignIn("failed", method, signInFailure(cause));
      }
      setError(errorText(cause, fallback));
    } finally {
      setBusy(null);
    }
  }, []);

  const startGithubOneStep = useCallback(async (mode: "install" | "authorize"): Promise<boolean> => {
    const directory = setupRef.current.directoryBaseUrl?.replace(/\/+$/, "");
    if (!directory) return false;
    const origin = setupRef.current.signupOrigin;
    let response: Response;
    try {
      response = await fetch(`${directory}${GITHUB_APP_PATHS.authStart}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client: "web",
          mode,
          returnTo: setupRef.current.oauthReturnUrl,
          ...(origin ? {
            signupOrigin: {
              surface: origin.surface,
              source: origin.source ?? null,
              entry: origin.entry ?? null,
              campaign: origin.attribution?.campaign ?? null,
              utmSource: origin.attribution?.utm_source ?? null,
              utmMedium: origin.attribution?.utm_medium ?? null,
              utmCampaign: origin.attribution?.utm_campaign ?? null,
              promoCode: origin.promoCode?.() ?? null,
              anonId: origin.anonId ?? null,
              // The same two values, under the same checks, as `signupMetadataParam`.
              gravity: origin.gravity?.() ?? null,
              gravityMeasure: webGravityMeasure(),
            },
          } : {}),
        }),
        signal: AbortSignal.timeout(GITHUB_AUTH_TIMEOUT_MS),
      });
    } catch {
      // A CORS preflight rejection (e.g. Worker hasn't deployed auth/start yet)
      // or transient start reachability failure falls back cleanly to Clerk OAuth.
      return false;
    }
    if (response.status === 503 || response.status === 404) return false;
    const data = await response.json().catch(() => null) as (Partial<GithubAppAccountAuthStartResponse> & { error?: { message?: string } }) | null;
    if (!response.ok || !data?.signInId || !data?.authorizeUrl || !data?.redeemSecret) {
      if (response.status >= 500) {
        captureError(new Error(`GitHub 1-step start failed (${response.status})`), {
          fingerprint: ["web", "github_auth_start_failed", String(response.status)],
          tags: { area: "web_sign_in", status: String(response.status) },
          handled: true,
        });
      }
      throw new ClerkApiError({ code: "github_auth_start_failed", message: data?.error?.message ?? "GitHub sign-in isn't available right now.", status: response.status });
    }
    // Hardened/private browsers that refuse both sessionStorage and localStorage
    // cannot preserve `redeemSecret` across the redirect; fall back to Clerk OAuth.
    if (!savePendingGithubAuth(data.signInId, data.redeemSecret, mode)) return false;
    githubAuthLeftForRef.current = data.signInId;
    window.location.assign(data.authorizeUrl);
    await new Promise(() => undefined);
    return true;
  }, []);

  const retryGithubDirectSignIn = useCallback(() => run("oauth_oauth_github", "github", async () => {
    captureWebSignIn("started", "github");
    setShowDirectGithubFallback(false);
    const handled = await startGithubOneStep("authorize");
    if (!handled) await startClerkOAuth("oauth_github", false);
  }, "GitHub sign-in isn't available right now. Try another."), [run, startClerkOAuth, startGithubOneStep]);

  const continueWithProvider = useCallback((strategy: string) => {
    const method = OAUTH_METHODS[strategy] ?? "hosted";
    captureWebSignIn("started", method);
    if (strategy === "oauth_google" && isEmbeddedInAppBrowser()) {
      captureWebSignIn("failed", method, { reason: "in_app_browser", code: "in_app_browser" });
      setError(IN_APP_BROWSER_GOOGLE_HINT);
      return Promise.resolve();
    }
    return run(`oauth_${strategy}`, method, async () => {
      if (strategy === "oauth_github") {
        // Returning GitHub users go straight to 0-click authorize; new users hit 1-screen Install & Authorize.
        const mode: "install" | "authorize" = lastUsedProvider === "oauth_github" && !selectAccountRef.current ? "authorize" : "install";
        const handled = await startGithubOneStep(mode);
        if (handled) return;
      }
      await startClerkOAuth(strategy, selectAccountRef.current);
    }, "That sign-in option isn't available right now. Try another.");
  }, [lastUsedProvider, run, startClerkOAuth, startGithubOneStep]);

  const startSignUp = useCallback(async (email: string): Promise<ClerkSignUp> => {
    const captcha = needsCaptcha(null) && environment ? await runClerkCaptcha(environment) : {};
    const created = await createSignUp({ email_address: email, ...LEGAL_ACCEPTED, ...captcha });
    return await api.prepareSignUpEmailCode(created.id);
  }, [api, createSignUp, environment, needsCaptcha]);

  const submitEmail = useCallback((rawEmail: string) => run("email", "email", async () => {
    const email = rawEmail.trim();
    if (!email) throw new ClerkApiError({ code: "email_required", message: "Enter your email address.", status: 0 });
    captureWebSignIn("started", "email");
    let signIn: ClerkSignIn | null = null;
    try {
      signIn = await withFreshClient(() => api.createSignIn({ identifier: email }));
    } catch (cause) {
      if (!(cause instanceof ClerkApiError) || cause.code !== "form_identifier_not_found") throw cause;
    }
    if (!signIn) {
      const signUp = await startSignUp(email);
      captureWebSignIn("code_sent", "email");
      setStep({ kind: "code", email, flow: "sign_up", attemptId: signUp.id, sends: 1 });
      return;
    }
    const emailAddressId = emailCodeFactor(signIn);
    if (!emailAddressId) {
      throw new ClerkApiError({
        code: "no_email_code",
        message: "This account signs in with Google, GitHub or Apple. Use one of those above.",
        status: 0,
      });
    }
    const prepared = await api.prepareSignInEmailCode(signIn.id, emailAddressId);
    captureWebSignIn("code_sent", "email");
    setStep({ kind: "code", email, flow: "sign_in", attemptId: prepared.id, sends: 1 });
  }, "Couldn't send a code to that address. Check it and try again."), [api, run, startSignUp, withFreshClient]);

  const submitCode = useCallback((rawCode: string) => run("code", "email", async () => {
    if (step.kind !== "code") return;
    const code = rawCode.replace(/\s+/g, "");
    if (!code) throw new ClerkApiError({ code: "code_required", message: "Enter the code from the email.", status: 0 });
    if (step.flow === "sign_in") {
      const result = await api.attemptSignInEmailCode(step.attemptId, code);
      if (result.status === "complete" && result.createdSessionId) {
        saveLastSignInProvider("email");
        return finish(result.createdSessionId, "email");
      }
      if (result.status === "needs_second_factor") return handToHostedPage("email");
      throw new ClerkApiError({ code: "sign_in_incomplete", message: "Your account needs another step. Try Google, GitHub or Apple.", status: 0 });
    }
    // The code box stays open while the email is checked: the account gets the promo code it shows now, not the one it had then.
    const origin = setupRef.current.signupOrigin;
    const promoCode = origin?.promoCode?.() ?? null;
    if (origin && promoCode !== signUpPromoRef.current) {
      try {
        await api.updateSignUp(step.attemptId, signupMetadataParam(origin, promoCode));
        signUpPromoRef.current = promoCode;
      } catch (cause) {
        // Never worth the account: the sign-up goes on with what it has.
        captureError(cause, { fingerprint: ["web", "clerk_sign_up_promo_update"], tags: { area: "web_sign_in" }, level: "warning", handled: true });
      }
    }
    const result = await api.attemptSignUpEmailCode(step.attemptId, code);
    if (result.status === "complete" && result.createdSessionId) {
      saveLastSignInProvider("email");
      sendXSignupConversion();
      return finish(result.createdSessionId, "email");
    }
    reportSignUpIncomplete(result, "email");
    throw new ClerkApiError({ code: "sign_up_incomplete", message: "Your account needs another step. Try Google, GitHub or Apple.", status: 0 });
  }, "That code didn't work. Check it and try again."), [api, finish, handToHostedPage, run, step]);

  const resendCode = useCallback(() => run("resend", "email", async () => {
    if (step.kind !== "code") return;
    if (step.flow === "sign_up") {
      await api.prepareSignUpEmailCode(step.attemptId);
    } else {
      const client = await api.client();
      const emailAddressId = client.signIn ? emailCodeFactor(client.signIn) : null;
      if (!client.signIn || !emailAddressId) throw new ClerkApiError({ code: "sign_in_gone", message: "Start again with your email.", status: 0 });
      await api.prepareSignInEmailCode(client.signIn.id, emailAddressId);
    }
    setStep((current) => (current.kind === "code" ? { ...current, sends: current.sends + 1 } : current));
  }, "Couldn't send a new code. Try again in a moment."), [api, run, step]);

  const continueAsCurrent = useCallback(() => {
    if (step.kind !== "choose") return;
    void finish(step.session.id, "existing_session");
  }, [finish, step]);

  const switchAccount = useCallback(() => run("switch", null, async () => {
    await api.removeSessions();
    selectAccountRef.current = true;
    setStep({ kind: "form" });
  }, "Couldn't sign out of that account. Try again."), [api, run]);

  const backToForm = useCallback(() => {
    setError(null);
    setStep({ kind: "form" });
  }, []);

  return {
    step,
    environment,
    error,
    busy,
    lastUsedProvider,
    showDirectGithubFallback,
    continueWithProvider,
    retryGithubDirectSignIn,
    submitEmail,
    submitCode,
    resendCode,
    continueAsCurrent,
    switchAccount,
    backToForm,
  };
}
