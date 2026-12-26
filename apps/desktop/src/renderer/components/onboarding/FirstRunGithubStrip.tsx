import { connectGithubForCloud, restartGithubConnectAsSignIn } from "../../lib/githubConnect";
import { useCallback, useEffect, useState } from "react";
import { CheckCircle, CircleNotch } from "@phosphor-icons/react";
import { BrandMark } from "../terminals/workToolBrandMarks";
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
 * - `not_connected`: no App, no `gh` login, no token. Setup goes on without it.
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

/**
 * GitHub on "Choose your projects": one quiet line under "Add a folder" and
 * "Open from GitHub". Setup never needs it.
 * - Not connected: Connect GitHub (GitHub's one screen to install and
 *   authorize), with the `gh` CLI and a pasted token beside it.
 * - A `gh` login or token here: GitHub already works on this computer, so the
 *   line only offers the App.
 * - Connected: says so.
 * While GitHub's page is open the line says where to finish, with Cancel
 * beside it: the gate has no toasts to carry them.
 */
export function FirstRunGithubStrip({ github }: { github: FirstRunGithub }) {
  const account = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const [mode, setMode] = useState<Mode>("idle");
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const choose = useCallback((next: Mode) => {
    setNote(null);
    setMode(next);
    if (next === "gh") captureGithubConnectFallback("gh_cli", "first_run");
    if (next === "pat") captureGithubConnectFallback("pat", "first_run");
  }, []);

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
    return <div className="ade-fr-github" aria-hidden="true" data-testid="first-run-github" />;
  }

  if (github.state === "connected") {
    return (
      <div className="ade-fr-github" data-state="done" data-testid="first-run-github">
        <CheckCircle size={14} weight="fill" className="ade-fr-github-done-mark" />
        <span className="ade-fr-github-text">
          GitHub connected{github.login ? <> as <strong>{github.login}</strong></> : null}
        </span>
      </div>
    );
  }

  // CLI-only mode: nothing to offer once `gh` works here, else only `gh auth login`.
  if (githubCliOnly && github.state === "cli_only") return null;

  const noteLine = note ? <span className="ade-fr-github-note" role="status" title={note}>{note}</span> : null;
  const back = <button type="button" className="ade-fr-text-btn" onClick={() => choose("idle")}>Back</button>;

  if (account.connecting) {
    const installing = account.phase.kind === "waiting" && account.phase.connectMode === "install_and_auth";
    return (
      <div className="ade-fr-github" data-testid="first-run-github">
        <CircleNotch size={14} weight="bold" className="animate-spin" />
        <span className="ade-fr-github-text" role="status">
          {installing ? "Pick your repositories on GitHub." : "Finish on GitHub in your browser."}
        </span>
        {installing ? (
          <button type="button" className="ade-fr-text-btn" onClick={() => void restartGithubConnectAsSignIn()}>
            Already installed? Sign in instead
          </button>
        ) : null}
        <button type="button" className="ade-fr-text-btn" onClick={cancelGithubAccountAppSignIn}>
          Cancel
        </button>
      </div>
    );
  }

  if (githubCliOnly || mode === "gh") {
    return (
      <div className="ade-fr-github" data-testid="first-run-github">
        <BrandMark brand="github" size={14} />
        <span className="ade-fr-github-text">
          Run <code>gh auth login</code> in a terminal, then check again.
        </span>
        {noteLine}
        <button type="button" className="ade-fr-text-btn" data-accent="true" onClick={() => void checkGh()}>
          Check again
        </button>
        {githubCliOnly ? null : back}
      </div>
    );
  }

  if (mode === "pat") {
    return (
      <form
        className="ade-fr-github"
        data-testid="first-run-github"
        onSubmit={(event) => {
          event.preventDefault();
          void saveToken();
        }}
      >
        <BrandMark brand="github" size={14} />
        <input
          type="password"
          className="ade-fr-github-token"
          placeholder="ghp_... or github_pat_..."
          aria-label="GitHub token"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          value={token}
          disabled={saving}
          onChange={(event) => setToken(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || isImeComposing(event)) return;
            // Leaves the token field, not setup.
            event.preventDefault();
            choose("idle");
          }}
        />
        {noteLine}
        <button type="submit" className="ade-fr-text-btn" data-accent="true" disabled={saving}>
          {saving ? "Checking..." : "Save"}
        </button>
        {back}
      </form>
    );
  }

  const appOnly = github.state === "cli_only";
  const pickReposOnly = !appOnly && github.signedUpWithGithub;
  return (
    <div className="ade-fr-github" data-testid="first-run-github">
      <BrandMark brand="github" size={14} />
      <span className="ade-fr-github-text">
        {appOnly
          ? "GitHub works on this computer. Connect it for your other devices too."
          : pickReposOnly
            ? `Optional: choose the repositories ${BRAND.NAME} can use.`
            : "Optional: browse your GitHub repositories."}
      </span>
      {appOnly ? null : (
        <>
          <button type="button" className="ade-fr-text-btn" onClick={() => choose("gh")}>Use gh CLI</button>
          <button type="button" className="ade-fr-text-btn" onClick={() => choose("pat")}>Paste a token</button>
        </>
      )}
      <button
        type="button"
        className="ade-fr-text-btn"
        data-accent="true"
        onClick={() => connectGithubForCloud("first_run")}
      >
        Connect GitHub
      </button>
    </div>
  );
}
