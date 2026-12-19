import { connectGithubForCloud, restartGithubConnectAsSignIn } from "../../lib/githubConnect";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { CheckCircle, CircleNotch, GithubLogo } from "@phosphor-icons/react";
import type { GitHubStatus } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { extractError } from "../../lib/format";
import { describeGithubPatVerification } from "../../lib/githubIntegrationStatus";
import { isImeComposing } from "../../lib/imeComposition";
import { cancelGithubAccountAppSignIn, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { githubReachable } from "../../lib/useLocalGithubReachable";
import { captureGithubConnectFallback } from "../../onboarding/onboardingAnalytics";
import "./firstRunGithub.css";

type Mode = "idle" | "gh" | "pat";

/**
 * Where GitHub stands for "Choose your projects":
 * - `loading`: this computer's GitHub status or the account's App sign-in is still being read.
 * - `not_connected`: no App, no `gh` login, no token. Connect GitHub leads the card.
 * - `cli_only`: a `gh` login or token works here, the App is not connected.
 * - `connected`: the account's App sign-in works.
 */
export type FirstRunGithubState = "loading" | "not_connected" | "cli_only" | "connected";

/** Waits between reads of this computer's GitHub status after one fails. */
const STATUS_RETRY_MS = [800, 2_000, 4_000] as const;

export type FirstRunGithub = {
  state: FirstRunGithubState;
  /** The account's GitHub login, once known. */
  login: string | null;
  /** True when the account signed up through GitHub, so only the install is left. */
  signedUpWithGithub: boolean;
  /** Re-reads this computer's GitHub status (after a token or gh login). */
  reread: () => Promise<GitHubStatus | null>;
};

/**
 * Reads where GitHub stands on this computer and for the account. A failed
 * status read is never taken as "no GitHub": it is read again a few times,
 * and only the account's App answer decides once every read failed.
 */
export function useFirstRunGithub({ signedUpWithGithub = false }: { signedUpWithGithub?: boolean } = {}): FirstRunGithub {
  const account = useGithubAccountApp();
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  /** `pending` until the first usable answer, `failed` once every retry failed. */
  const [read, setRead] = useState<"pending" | "ok" | "failed">("pending");

  const readStatus = useCallback(async (forceRefresh = false): Promise<GitHubStatus | null> => {
    const getStatus = window.ade?.github?.getStatus;
    if (typeof getStatus !== "function") {
      setRead("failed");
      return null;
    }
    const next = await getStatus({ forceRefresh }).catch((error: unknown) => {
      // Retried below; the strip says so once every try failed.
      console.warn("[onboarding] GitHub status read failed", error);
      return null;
    });
    if (next) {
      setStatus(next);
      setRead("ok");
    }
    return next;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (await readStatus()) return;
      for (const wait of STATUS_RETRY_MS) {
        await new Promise((resolve) => window.setTimeout(resolve, wait));
        if (cancelled) return;
        if (await readStatus(true)) return;
      }
      if (!cancelled) setRead((current) => (current === "pending" ? "failed" : current));
    })();
    return () => {
      cancelled = true;
    };
  }, [readStatus]);

  const appConnected = account.connected || status?.accountApp?.connected === true;
  let state: FirstRunGithubState;
  if (appConnected) state = "connected";
  else if (read === "pending" || !account.loaded) state = "loading";
  else if (read === "ok" && githubReachable(status)) state = "cli_only";
  else state = "not_connected";

  return {
    state,
    login: account.status?.githubLogin ?? status?.accountApp?.githubLogin ?? null,
    signedUpWithGithub,
    reread: () => readStatus(true),
  };
}

export type FirstRunGithubStripHandle = {
  /** Draws the eye to the row and focuses its Connect button ("Open from GitHub" before GitHub is connected). */
  cue: () => void;
};

/**
 * "Choose your projects", top of the card: GitHub in one row.
 * - Not connected: Connect GitHub (GitHub's one screen to install and
 *   authorize), with the `gh` CLI and a pasted token on the line under it.
 * - A `gh` login or token here: Connect GitHub App, for free cloud computers
 *   and sync. The local ways are hidden, since GitHub already works here.
 * - Connected: a quiet line that says so.
 * While GitHub's page is open the button becomes "Finish on GitHub…" with
 * Cancel beside it: the gate has no toasts to carry them.
 */
export const FirstRunGithubStrip = forwardRef<FirstRunGithubStripHandle, {
  github: FirstRunGithub;
  /** The card's one primary: true only while nothing else on it is the main action. */
  primary: boolean;
}>(function FirstRunGithubStrip({ github, primary }, ref) {
  const account = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const [mode, setMode] = useState<Mode>("idle");
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [cued, setCued] = useState(0);
  const connectRef = useRef<HTMLButtonElement | null>(null);

  useImperativeHandle(ref, () => ({
    cue: () => {
      setCued((value) => value + 1);
      connectRef.current?.focus({ preventScroll: false });
      connectRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    },
  }), []);

  // The cue settles after one pulse.
  useEffect(() => {
    if (!cued) return;
    const timer = window.setTimeout(() => setCued(0), 1_600);
    return () => window.clearTimeout(timer);
  }, [cued]);

  const saveToken = useCallback(async () => {
    const trimmed = token.trim();
    if (!trimmed) {
      setNote("Paste a token first.");
      return;
    }
    setSaving(true);
    setNote(null);
    try {
      const result = await window.ade.github.setToken(trimmed);
      const verification = describeGithubPatVerification(result);
      if (!verification.verified) {
        setNote(verification.message);
        return;
      }
      setToken("");
      setMode("idle");
      await github.reread();
    } catch (error) {
      setNote(extractError(error));
    } finally {
      setSaving(false);
    }
  }, [github, token]);

  const checkGh = useCallback(async () => {
    setNote(null);
    const next = await github.reread();
    // A login that works, not a stored token: a revoked one stays stored after a failed save.
    if (next?.connected) setMode("idle");
    else setNote("No gh login yet.");
  }, [github]);

  if (github.state === "loading") {
    return <section className="ade-fr-github ade-fr-github--loading" aria-hidden="true" data-testid="first-run-github" />;
  }

  if (github.state === "connected") {
    return (
      <section className="ade-fr-github ade-fr-github--done" data-state="done" aria-label="GitHub" data-testid="first-run-github">
        <CheckCircle size={15} weight="fill" className="ade-fr-github-done-mark" />
        <span>
          GitHub connected{github.login ? <> as <strong>{github.login}</strong></> : null}
        </span>
      </section>
    );
  }

  // User opted into CLI-only mode: hide the App pitch once local `gh` works,
  // and keep the setup strip focused on `gh auth login` when not yet signed in.
  if (githubCliOnly && github.state === "cli_only") {
    return null;
  }

  if (githubCliOnly) {
    return (
      <section
        className="ade-fr-github"
        data-cue={cued ? "true" : undefined}
        aria-label="Sign in with GitHub CLI"
        data-testid="first-run-github"
      >
        <span className="ade-fr-device-glyph">
          <GithubLogo size={20} weight="fill" />
        </span>
        <span className="ade-fr-device-text">
          <span className="ade-fr-device-title">Sign in with GitHub CLI</span>
          <span className="ade-fr-device-sub ade-fr-github-sub">
            Run <code>gh auth login</code> in a terminal, then check again.
          </span>
          {note ? <span className="ade-fr-github-note" role="status">{note}</span> : null}
        </span>
        <button
          ref={connectRef}
          type="button"
          className={primary ? "ade-glass-primary ade-fr-github-connect" : "ade-glass-secondary ade-fr-github-connect"}
          onClick={() => void checkGh()}
        >
          Check again
        </button>
      </section>
    );
  }

  const appOnly = github.state === "cli_only";
  const installing = account.phase.kind === "waiting" && account.phase.connectMode === "install_and_auth";
  const pickReposOnly = !appOnly && github.signedUpWithGithub;
  const title = appOnly
    ? `Unlock free ${BRAND.CLOUD_NAME} & mobile access`
    : pickReposOnly
      ? "Pick your repositories"
      : "Connect GitHub";
  const sub = appOnly
    ? "Your local GitHub is ready. Connect once for free cloud computers, free models, and iPhone access."
    : pickReposOnly
      ? `Signed in with GitHub. Choose which repos ${BRAND.NAME} can access.`
      : `Access your repos and free ${BRAND.CLOUD_NAME} computers.`;

  const backButton = (
    <button
      type="button"
      className="ade-fr-text-btn"
      onClick={() => {
        setNote(null);
        setMode("idle");
      }}
    >
      Back
    </button>
  );

  return (
    <section
      className="ade-fr-github"
      data-cue={cued ? "true" : undefined}
      aria-label={title}
      data-testid="first-run-github"
    >
      <span className="ade-fr-device-glyph">
        <GithubLogo size={20} weight="fill" />
      </span>
      <span className="ade-fr-device-text">
        <span className="ade-fr-device-title">{title}</span>
        <span className="ade-fr-device-sub ade-fr-github-sub">{sub}</span>
        {account.connecting ? (
          <span className="ade-fr-github-panel" role="status">
            <span>{installing ? "Pick your repos and authorize in your browser." : "Finish signing in to GitHub in your browser."}</span>
          </span>
        ) : appOnly ? null : mode === "gh" ? (
          <span className="ade-fr-github-panel">
            <span>
              Run <code>gh auth login</code> in a terminal, then
            </span>
            <button type="button" className="ade-fr-text-btn" onClick={() => void checkGh()}>
              Check again
            </button>
            {backButton}
            {note ? <span className="ade-fr-github-note" role="status">{note}</span> : null}
          </span>
        ) : mode === "pat" ? (
          <form
            className="ade-fr-github-panel"
            onSubmit={(event) => {
              event.preventDefault();
              void saveToken();
            }}
          >
            <input
              type="password"
              className="ade-fr-github-token"
              placeholder="ghp_… or github_pat_…"
              aria-label="GitHub token"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              value={token}
              disabled={saving}
              onChange={(event) => setToken(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !isImeComposing(event)) {
                  setNote(null);
                  setMode("idle");
                }
              }}
            />
            <button type="submit" className="ade-fr-text-btn" disabled={saving}>
              {saving ? "Checking…" : "Save"}
            </button>
            {backButton}
            {note ? <span className="ade-fr-github-note" role="status">{note}</span> : null}
          </form>
        ) : (
          // The other ways in, in plain sight: a gh login or a token works on this computer only.
          <span className="ade-fr-github-panel">
            <button
              type="button"
              className="ade-fr-text-btn"
              onClick={() => {
                setNote(null);
                setMode("gh");
                captureGithubConnectFallback("gh_cli", "first_run");
              }}
            >
              Use gh CLI
            </button>
            <span aria-hidden>·</span>
            <button
              type="button"
              className="ade-fr-text-btn"
              onClick={() => {
                setNote(null);
                setMode("pat");
                captureGithubConnectFallback("pat", "first_run");
              }}
            >
              Paste a token
            </button>
          </span>
        )}
      </span>
      {account.connecting ? (
        <span className="ade-fr-github-waiting">
          <span className="ade-fr-github-finish" role="status">
            <CircleNotch size={13} weight="bold" className="animate-spin" />
            Finish on GitHub…
          </span>
          <span className="ade-fr-github-waiting-actions">
            {installing ? (
              <button
                type="button"
                className="ade-fr-text-btn"
                onClick={() => void restartGithubConnectAsSignIn()}
              >
                Already installed? Sign in instead
              </button>
            ) : null}
            <button type="button" className="ade-fr-text-btn" onClick={cancelGithubAccountAppSignIn}>
              Cancel
            </button>
          </span>
        </span>
      ) : (
        <button
          ref={connectRef}
          type="button"
          className={primary && !appOnly ? "ade-glass-primary ade-fr-github-connect" : "ade-glass-secondary ade-fr-github-connect"}
          onClick={() => connectGithubForCloud("first_run")}
        >
          Connect GitHub
        </button>
      )}
    </section>
  );
});
