import { connectGithubForCloud } from "../../lib/githubConnect";
import { useCallback, useEffect, useState } from "react";
import { CheckCircle, GithubLogo } from "@phosphor-icons/react";
import type { GitHubStatus } from "../../../shared/types";
import { extractError } from "../../lib/format";
import { describeGithubPatVerification } from "../../lib/githubIntegrationStatus";
import { isImeComposing } from "../../lib/imeComposition";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { githubReachable } from "../../lib/useLocalGithubReachable";
import { captureGithubConnectFallback } from "../../onboarding/onboardingAnalytics";
import "./firstRunGithub.css";

type Mode = "idle" | "gh" | "pat";

/**
 * "Choose your projects": one quiet row for a computer with no GitHub at all
 * (no `gh` login, no token, no App sign-in). Connect GitHub opens GitHub's
 * one screen to pick repositories and authorize; the `gh` CLI and a pasted
 * token are the quiet other ways. Hidden for anyone GitHub already reaches,
 * and skippable like the rest of setup.
 */
export function FirstRunGithubStrip() {
  const account = useGithubAccountApp();
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [read, setRead] = useState(false);
  const [mode, setMode] = useState<Mode>("idle");
  const [token, setToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** Shown once a connect made here landed, so the row confirms instead of vanishing. */
  const [connectedHere, setConnectedHere] = useState(false);

  const readStatus = useCallback(async (forceRefresh = false) => {
    const getStatus = window.ade?.github?.getStatus;
    if (typeof getStatus !== "function") {
      setRead(true);
      return null;
    }
    const next = await getStatus({ forceRefresh }).catch(() => null);
    setStatus(next);
    setRead(true);
    return next;
  }, []);

  useEffect(() => {
    void readStatus();
  }, [readStatus]);

  const connecting = account.connecting;
  const reachable = githubReachable(status) || account.connected;

  useEffect(() => {
    if (account.connected && read && !githubReachable(status)) setConnectedHere(true);
  }, [account.connected, read, status]);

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
      setConnectedHere(true);
      await readStatus(true);
    } catch (error) {
      setNote(extractError(error));
    } finally {
      setSaving(false);
    }
  }, [readStatus, token]);

  const checkGh = useCallback(async () => {
    setNote(null);
    const next = await readStatus(true);
    if (githubReachable(next)) setConnectedHere(true);
    else setNote("No gh login yet. Run gh auth login, then check again.");
  }, [readStatus]);

  if (!read || (reachable && !connectedHere)) return null;

  if (reachable) {
    return (
      <section className="ade-fr-github" data-state="done" aria-label="GitHub" data-testid="first-run-github">
        <span className="ade-fr-device-glyph" data-done>
          <CheckCircle size={20} weight="fill" />
        </span>
        <span className="ade-fr-device-text">
          <span className="ade-fr-device-title">GitHub connected</span>
          <span className="ade-fr-device-sub">
            {account.status?.githubLogin ? `Signed in as ${account.status.githubLogin}.` : "Your repositories are ready to add."}
          </span>
        </span>
      </section>
    );
  }

  return (
    <section className="ade-fr-github" aria-label="Connect GitHub" data-testid="first-run-github">
      <div className="ade-fr-github-main">
        <span className="ade-fr-device-glyph">
          <GithubLogo size={20} weight="fill" />
        </span>
        <span className="ade-fr-device-text">
          <span className="ade-fr-device-title">Connect GitHub</span>
          <span className="ade-fr-device-sub">Private repos, pull requests, and your free cloud credits.</span>
        </span>
        <button
          type="button"
          className="ade-glass-primary ade-fr-github-connect"
          disabled={connecting}
          onClick={() => connectGithubForCloud("first_run")}
        >
          {connecting ? "Finish on GitHub…" : "Connect GitHub"}
        </button>
      </div>
      {/* The other ways in, or the one picked, in one row: the card never grows past the window. */}
      {mode === "idle" ? (
        <div className="ade-fr-github-other">
          <button
            type="button"
            className="ade-fr-text-btn"
            onClick={() => {
              setNote(null);
              setMode("gh");
              captureGithubConnectFallback("gh_cli", "first_run");
            }}
          >
            Sign in with gh CLI
          </button>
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
        </div>
      ) : mode === "gh" ? (
        <div className="ade-fr-github-panel">
          <span>
            Run <code>gh auth login</code> in a terminal, then
          </span>
          <button type="button" className="ade-fr-text-btn" onClick={() => void checkGh()}>
            check again
          </button>
          <button type="button" className="ade-fr-text-btn" onClick={() => setMode("idle")}>
            Back
          </button>
        </div>
      ) : (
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
              if (event.key === "Escape" && !isImeComposing(event)) setMode("idle");
            }}
          />
          <button type="submit" className="ade-fr-text-btn" disabled={saving}>
            {saving ? "Checking…" : "Save"}
          </button>
          <button type="button" className="ade-fr-text-btn" onClick={() => setMode("idle")}>
            Back
          </button>
        </form>
      )}
      {note ? <p className="ade-fr-github-note" role="status">{note}</p> : null}
    </section>
  );
}
