import { useCallback, useState } from "react";
import { CircleNotch, Key } from "@phosphor-icons/react";
import { extractError } from "../../lib/format";
import { describeGithubPatVerification } from "../../lib/githubIntegrationStatus";
import { isImeComposing } from "../../lib/imeComposition";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { GitHubAccessCard } from "./GitHubAccessCard";
import "./projectFlow.css";
import { Banner, noticeKindModel, type NoticeKind } from "../ui/notice";

/**
 * Asks for GitHub access when the repository list cannot load. Connect
 * GitHub (the App's one-screen install and sign-in) comes first; the gh CLI
 * and a token saved on this computer sit behind one quiet link, offered only
 * while nothing is connected.
 */
export function ConnectGithubPrompt({
  statusError,
  onConnected,
}: {
  statusError: string | null;
  onConnected: () => void;
}) {
  const github = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const [showToken, setShowToken] = useState(false);
  const [token, setToken] = useState("");
  const [pending, setPending] = useState(false);

  const [error, setError] = useState<{ message: string; kind: NoticeKind } | null>(null);

  const handleSave = useCallback(async () => {
    const trimmed = token.trim();
    if (!trimmed) {
      setError({ message: "Enter a token", kind: "hint" });
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await window.ade.github.setToken(trimmed);
      const verification = describeGithubPatVerification(result);
      if (!verification.verified) {
        setError({ message: verification.message, kind: "hint" });
        return;
      }
      onConnected();
    } catch (err) {
      setError({ message: extractError(err), kind: "failure" });
    } finally {
      setPending(false);
    }
  }, [onConnected, token]);

  if (githubCliOnly) {
    return (
      <div className="ade-project-form ade-project-connect">
        <div>
          <div
            style={{
              fontFamily: SANS_FONT,
              fontSize: 14,
              fontWeight: 600,
              color: COLORS.textPrimary,
            }}
          >
            Sign in with GitHub CLI
          </div>
          <div
            style={{
              fontFamily: SANS_FONT,
              fontSize: 12,
              color: COLORS.textMuted,
              marginTop: 2,
            }}
          >
            GitHub CLI only mode is enabled. Run <code>gh auth login</code> on this computer, then check again.
          </div>
        </div>
        {statusError ? (
          <Banner
            layout="inline"
            model={{
              id: "clone-github-connect-error",
              ...noticeKindModel("failure", { surface: "clone_github_connect" }),
              title: statusError,
            }}
          />
        ) : null}
        <div className="ade-project-actions">
          <button
            type="button"
            className="kit-btn ade-project-primary"
            onClick={onConnected}
          >
            Check again
          </button>
        </div>
      </div>
    );
  }

  if (!showToken) {
    return (
      <div className="ade-project-form ade-project-connect">
        {/* The App is connected but the list still failed: no CLI detour, just retry. */}
        {!github.connected ? (
          <GitHubAccessCard
            state="not_connected"
            entry="repo_picker"
            description="See your repositories here and get your free cloud computers."
            onUseCli={() => setShowToken(true)}
            onConnected={onConnected}
          />
        ) : (
          <Banner
            layout="inline"
            model={{
              id: "clone-github-list-retry",
              tone: "warning",
              report: false,
              title: statusError ?? "Couldn't list your repositories.",
              actions: [{ label: "Try again", onClick: onConnected }],
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="ade-project-form ade-project-connect">
      <div>
        <div
          style={{
            fontFamily: SANS_FONT,
            fontSize: 14,
            fontWeight: 600,
            color: COLORS.textPrimary,
          }}
        >
          Use the gh CLI or a token
        </div>
        <div
          style={{
            fontFamily: SANS_FONT,
            fontSize: 12,
            color: COLORS.textMuted,
            marginTop: 2,
          }}
        >
          Sign in with <code>gh auth login</code> on this computer and try again, or paste a token below.
        </div>
      </div>
      <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span className="ade-project-label">
          Personal access token
        </span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder="ghp_... or github_pat_..."
          className="ade-project-input font-mono"
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter" && !pending) {
              event.preventDefault();
              void handleSave();
            }
          }}
          disabled={pending}
        />
      </label>

      {error || statusError ? (
        <Banner
          layout="inline"
          model={{
            id: "clone-github-connect-error",
            ...noticeKindModel(error?.kind ?? "failure", error?.kind === "failure" || !error ? { surface: "clone_github_connect" } : undefined),
            title: error?.message ?? statusError,
          }}
        />
      ) : null}

      <div className="ade-project-actions">
        <button
          type="button"
          className="kit-btn"
          onClick={() => setShowToken(false)}
          disabled={pending}
        >
          Back
        </button>
        <button
          type="button"
          className="kit-btn ade-project-primary"
          onClick={() => {
            void handleSave();
          }}
          disabled={pending || token.trim().length === 0}
        >
          {pending ? (
            <>
              <CircleNotch size={12} weight="bold" className="animate-spin" />
              Saving…
            </>
          ) : (
            <>
              <Key size={12} weight="bold" />
              Save token
            </>
          )}
        </button>
      </div>
    </div>
  );
}
