import { useCallback, useEffect, useRef, useState } from "react";
import { publishAccountStatus, SIGNED_OUT_ACCOUNT } from "./account";
import { pendingInviteCode } from "./pendingInvite";
import { isWebClientMode } from "./webClientMode";
import type {
  AdeAccountDeviceLoginPoll,
  AdeAccountDeviceLoginStart,
  AdeAccountStatus,
} from "../../shared/types";
import { BRAND } from "../../shared/brand";

function canConnectPhoneScreens(): boolean {
  if (isWebClientMode()) return false;
  const platform = window.ade?.app?.runtimeTarget?.platform;
  return platform === "darwin" || platform === "win32";
}

/** Shown by the two interactive desktop sign-in surfaces, never by repair. */
export function phoneScreenDisclosure(): string | null {
  if (!canConnectPhoneScreens()) return null;
  const device = window.ade.app.runtimeTarget?.platform === "darwin" ? "Mac" : "PC";
  return `Signing in lets paired iPhones and iPads on your account view and control this ${device} and hear its system audio. Manage access in Connections → Phone.`;
}

// Drives the machine-owned account OAuth PKCE login from the renderer: start the
// flow in main, open the browser to the authorize URL, then poll until the
// loopback callback completes. The raw token never crosses into the renderer —
// only the resulting token-free status does.

export type AccountLoginPhase = "idle" | "starting" | "awaiting" | "signed_in" | "error";

const POLL_INTERVAL_MS = 1_500;
/** Used only when the brain's `expiresAt` cannot be read: its 15-minute wait. */
const FALLBACK_LOGIN_WAIT_MS = 15 * 60_000;
/** Polls a little past `expiresAt`, so the brain's own "timed out" answer is what shows. */
const LOGIN_DEADLINE_MARGIN_MS = 5_000;

function accountApi() {
  return (window.ade as typeof window.ade & {
    account?: {
      startLogin: () => Promise<{ sessionId: string; authorizeUrl: string; expiresAt: string }>;
      pollLogin: (args: { sessionId: string; connectScreens?: boolean }) => Promise<{
        status: "pending" | "signed_in" | "expired" | "error";
        message: string | null;
        authStatus: AdeAccountStatus;
      }>;
      cancelLogin: (args: { sessionId: string }) => Promise<AdeAccountStatus>;
      startDeviceLogin?: () => Promise<AdeAccountDeviceLoginStart>;
      pollDeviceLogin?: (args: { sessionId: string; connectScreens?: boolean }) => Promise<AdeAccountDeviceLoginPoll>;
      cancelDeviceLogin?: (args: { sessionId: string }) => Promise<AdeAccountStatus>;
    };
  })?.account;
}

export function useAccountLogin(options?: {
  onSignedIn?: (status: AdeAccountStatus) => void;
}): {
  phase: AccountLoginPhase;
  error: string | null;
  beginLogin: () => Promise<void>;
  cancel: () => void;
  /** The open attempt's sign-in page, so the card can copy or reopen it. */
  authorizeUrl: string | null;
  /** False when the system browser refused the handoff: show the link at once. */
  browserOpened: boolean;
  /** Opens the open attempt's sign-in page again. */
  reopenBrowser: () => Promise<void>;
} {
  const [phase, setPhase] = useState<AccountLoginPhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  const [browserOpened, setBrowserOpened] = useState(true);
  const sessionIdRef = useRef<string | null>(null);
  const attemptRef = useRef(0);
  const onSignedInRef = useRef(options?.onSignedIn);
  onSignedInRef.current = options?.onSignedIn;

  useEffect(() => {
    return () => {
      attemptRef.current += 1;
    };
  }, []);

  const cancel = useCallback(() => {
    const sessionId = sessionIdRef.current;
    attemptRef.current += 1;
    if (sessionId) {
      void accountApi()?.cancelLogin({ sessionId }).catch(() => {});
    }
    sessionIdRef.current = null;
    setPhase("idle");
    setError(null);
    setAuthorizeUrl(null);
    setBrowserOpened(true);
  }, []);

  const beginLogin = useCallback(async () => {
    const api = accountApi();
    if (!api?.startLogin) {
      setPhase("error");
      setError("Account sign-in isn't available on this build.");
      return;
    }
    const attemptId = ++attemptRef.current;
    // A new attempt replaces the one still open: its browser tab is no longer
    // the one the person is using.
    const previousSessionId = sessionIdRef.current;
    sessionIdRef.current = null;
    if (previousSessionId) void accountApi()?.cancelLogin({ sessionId: previousSessionId }).catch(() => {});
    setError(null);
    setAuthorizeUrl(null);
    setBrowserOpened(true);
    setPhase("starting");
    let sessionId: string;
    let deadlineMs: number;
    try {
      const start = await api.startLogin();
      if (attemptRef.current !== attemptId) {
        void accountApi()?.cancelLogin({ sessionId: start.sessionId }).catch(() => {});
        return;
      }
      sessionId = start.sessionId;
      sessionIdRef.current = sessionId;
      const expiresAtMs = Date.parse(start.expiresAt);
      deadlineMs = (Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + FALLBACK_LOGIN_WAIT_MS)
        + LOGIN_DEADLINE_MARGIN_MS;
      // A code in the sign-in card's box goes along, so a new account has it from the start.
      const typedCode = isWebClientMode() ? null : pendingInviteCode();
      const signInUrl = typedCode
        ? (await import("../../shared/signInCode")).withSignInCode(start.authorizeUrl, typedCode)
        : start.authorizeUrl;
      if (attemptRef.current !== attemptId) return;
      setAuthorizeUrl(signInUrl);
      // A refused handoff must not spin for the whole wait: the card offers
      // the link to copy straight away instead.
      const { tryOpenExternalUrl } = await import("./openExternal");
      const opened = await tryOpenExternalUrl(signInUrl);
      if (attemptRef.current !== attemptId) return;
      setBrowserOpened(opened);
    } catch (err) {
      if (attemptRef.current !== attemptId) return;
      setPhase("error");
      setError(
        err instanceof Error ? err.message : `Couldn't start ${BRAND.NAME} account sign-in.`,
      );
      return;
    }

    setPhase("awaiting");
    while (Date.now() < deadlineMs) {
      if (attemptRef.current !== attemptId) return;
      await new Promise((resolve) => window.setTimeout(resolve, POLL_INTERVAL_MS));
      if (attemptRef.current !== attemptId) return;
      let result: Awaited<ReturnType<NonNullable<typeof api>["pollLogin"]>>;
      try {
        result = await api.pollLogin({ sessionId, connectScreens: canConnectPhoneScreens() });
      } catch {
        continue; // Transient IPC hiccup — keep polling until the TTL.
      }
      if (attemptRef.current !== attemptId) return;
      if (result.status === "signed_in") {
        sessionIdRef.current = null;
        setAuthorizeUrl(null);
        publishAccountStatus(result.authStatus);
        setPhase("signed_in");
        onSignedInRef.current?.(result.authStatus);
        return;
      }
      if (result.status === "expired" || result.status === "error") {
        sessionIdRef.current = null;
        setAuthorizeUrl(null);
        publishAccountStatus(result.authStatus ?? SIGNED_OUT_ACCOUNT);
        setPhase("error");
        setError(
          result.message ??
            (result.status === "expired"
              ? "Sign-in timed out. Try again."
              : "Sign-in didn't complete. Try again."),
        );
        return;
      }
    }
    if (attemptRef.current !== attemptId) return;
    setAuthorizeUrl(null);
    setPhase("error");
    setError("Sign-in timed out. Try again.");
  }, []);

  const reopenBrowser = useCallback(async () => {
    if (!authorizeUrl) return;
    const { tryOpenExternalUrl } = await import("./openExternal");
    setBrowserOpened(await tryOpenExternalUrl(authorizeUrl));
  }, [authorizeUrl]);

  return { phase, error, beginLogin, cancel, authorizeUrl, browserOpened, reopenBrowser };
}

// ---------------------------------------------------------------------------
// Device-authorization sign-in — the flow the account directory can observe.
// ---------------------------------------------------------------------------

/** What the user has to act on while a device sign-in is in flight. */
export type AccountDeviceLoginPrompt = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  /**
   * True when the sign-in page actually opened in the browser. The in-app
   * prompt is a confirmation in that case; when the handoff failed the prompt
   * has to carry the URL itself.
   */
  browserOpened: boolean;
};

export type AccountDeviceLoginOutcome =
  | { status: "signed_in"; authStatus: AdeAccountStatus }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

const DEVICE_POLL_FLOOR_MS = 1_000;
const DEVICE_POLL_CEILING_MS = 15_000;

/**
 * Run one device-authorization sign-in to completion.
 *
 * Deliberately a plain async function rather than a hook: its only caller
 * chains it between two other awaited steps ("try the re-pair" → "sign in" →
 * "re-read the directory"), and a hook that owned this state would force that
 * sequence to be reassembled out of effects.
 *
 * `verification_uri_complete` is preferred over the bare verification URI: it
 * carries the user code, so the whole sign-in costs one Continue click. The
 * code is still surfaced through `onPrompt` for the case where the page opens
 * without it (a different browser profile, a signed-out session).
 */
export async function runAccountDeviceLogin(options: {
  connectScreens?: boolean;
  onPrompt?: (prompt: AccountDeviceLoginPrompt) => void;
  /** Polled between attempts so the caller can abandon the flow. */
  isCancelled?: () => boolean;
  /**
   * Opens the sign-in page. Returns false when the handoff failed, which flips
   * the prompt from a confirmation to instructions with the URL. Injected so
   * tests can drive both branches; defaults to the real external opener.
   */
  openUrl?: (url: string) => Promise<boolean> | boolean;
} = {}): Promise<AccountDeviceLoginOutcome> {
  const api = accountApi();
  if (!api?.startDeviceLogin || !api.pollDeviceLogin) {
    return {
      status: "failed",
      message: "Confirming it's you on this computer isn't available on this build.",
    };
  }

  let start: AdeAccountDeviceLoginStart;
  try {
    start = await api.startDeviceLogin();
  } catch (err) {
    return {
      status: "failed",
      message: err instanceof Error && err.message
        ? err.message
        : `${BRAND.NAME} couldn't start a sign-in on this computer. Try again in a moment.`,
    };
  }

  const abandon = () => {
    void api.cancelDeviceLogin?.({ sessionId: start.sessionId }).catch(() => {});
  };
  if (options.isCancelled?.()) {
    abandon();
    return { status: "cancelled" };
  }

  const openUrl = options.openUrl ?? (await import("./openExternal")).tryOpenExternalUrl;
  const signInUrl = start.verificationUriComplete ?? start.verificationUri;
  const browserOpened = (await openUrl(signInUrl)) !== false;
  options.onPrompt?.({
    userCode: start.userCode,
    verificationUri: start.verificationUri,
    verificationUriComplete: start.verificationUriComplete,
    browserOpened,
  });

  const expiresAtMs = Date.parse(start.expiresAt);
  const deadlineMs = Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 15 * 60_000;
  let intervalMs = Math.min(
    DEVICE_POLL_CEILING_MS,
    Math.max(DEVICE_POLL_FLOOR_MS, start.intervalSec * 1_000),
  );

  while (true) {
    await new Promise((resolve) => window.setTimeout(resolve, intervalMs));
    if (options.isCancelled?.()) {
      abandon();
      return { status: "cancelled" };
    }
    let poll: AdeAccountDeviceLoginPoll;
    try {
      poll = await api.pollDeviceLogin({ sessionId: start.sessionId, connectScreens: options.connectScreens });
    } catch {
      // A transient IPC hiccup is not a failed sign-in; keep waiting out the
      // directory's own expiry rather than telling the user it broke.
      if (Date.now() >= deadlineMs) {
        abandon();
        return { status: "failed", message: "Sign-in timed out. Try again." };
      }
      continue;
    }
    if (options.isCancelled?.()) {
      abandon();
      return { status: "cancelled" };
    }
    if (poll.status === "signed_in") {
      publishAccountStatus(poll.authStatus);
      return { status: "signed_in", authStatus: poll.authStatus };
    }
    if (poll.status === "pending" || poll.status === "slow_down") {
      if (poll.intervalSec) {
        intervalMs = Math.min(
          DEVICE_POLL_CEILING_MS,
          Math.max(DEVICE_POLL_FLOOR_MS, poll.intervalSec * 1_000),
        );
      }
      if (Date.now() >= deadlineMs) {
        abandon();
        return { status: "failed", message: "Sign-in timed out. Try again." };
      }
      continue;
    }
    return {
      status: "failed",
      message: poll.message
        ?? (poll.status === "expired"
          ? "Sign-in timed out. Try again."
          : "Sign-in didn't complete. Try again."),
    };
  }
}

/**
 * True when this build can sign in from another device: the desktop app with
 * a brain that has the device-authorization actions. The hosted web client is
 * a browser already, so it has nothing to hand to another device.
 */
export function accountDeviceLoginAvailable(): boolean {
  if (isWebClientMode()) return false;
  const api = accountApi();
  return typeof api?.startDeviceLogin === "function" && typeof api.pollDeviceLogin === "function";
}

/**
 * "Sign in with another device": the device-authorization sign-in, but shown
 * instead of opened. No browser opens on this computer; the card draws the
 * link as a QR code and the code as text, and a phone or another computer
 * completes the sign-in. The password is never typed here, which is the point
 * on a VM or a shared machine.
 */
export function useAccountDeviceLogin(options?: {
  onSignedIn?: (status: AdeAccountStatus) => void;
}): {
  phase: "idle" | "starting" | "awaiting" | "error";
  prompt: AccountDeviceLoginPrompt | null;
  error: string | null;
  begin: () => Promise<void>;
  cancel: () => void;
} {
  const [phase, setPhase] = useState<"idle" | "starting" | "awaiting" | "error">("idle");
  const [prompt, setPrompt] = useState<AccountDeviceLoginPrompt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef(0);
  const onSignedInRef = useRef(options?.onSignedIn);
  onSignedInRef.current = options?.onSignedIn;

  // Leaving the card abandons the attempt, so the brain drops its secret.
  useEffect(() => {
    return () => {
      attemptRef.current += 1;
    };
  }, []);

  const cancel = useCallback(() => {
    attemptRef.current += 1;
    setPhase("idle");
    setPrompt(null);
    setError(null);
  }, []);

  const begin = useCallback(async () => {
    const attemptId = ++attemptRef.current;
    const stale = () => attemptRef.current !== attemptId;
    setError(null);
    setPrompt(null);
    setPhase("starting");
    const outcome = await runAccountDeviceLogin({
      connectScreens: canConnectPhoneScreens(),
      isCancelled: stale,
      // Never open this computer's browser: the sign-in belongs elsewhere.
      openUrl: () => false,
      onPrompt: (next) => {
        if (stale()) return;
        setPrompt(next);
        setPhase("awaiting");
      },
    });
    if (stale()) return;
    setPrompt(null);
    if (outcome.status === "signed_in") {
      setPhase("idle");
      onSignedInRef.current?.(outcome.authStatus);
      return;
    }
    if (outcome.status === "cancelled") {
      setPhase("idle");
      return;
    }
    setPhase("error");
    setError(outcome.message);
  }, []);

  return { phase, prompt, error, begin, cancel };
}
