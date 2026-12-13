import { useCallback, useState } from "react";
import { CircleNotch, GithubLogo, Key } from "@phosphor-icons/react";
import { extractError } from "../../lib/format";
import { describeGithubPatVerification } from "../../lib/githubIntegrationStatus";
import { isImeComposing } from "../../lib/imeComposition";
import { COLORS, SANS_FONT } from "../lanes/laneDesignTokens";
import "./projectFlow.css";
import { Banner, noticeKindModel, type NoticeKind } from "../ui/notice";

/**
 * Asks for GitHub access when the repository list cannot load: `gh auth
 * login`, or a personal access token saved on this computer.
 */
export function ConnectGithubPrompt({
  statusError,
  onConnected,
  onCancel,
}: {
  statusError: string | null;
  onConnected: () => void;
  onCancel: () => void;
}) {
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

  return (
    <div className="ade-project-form ade-project-connect">
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <span className="ade-project-well">
          <GithubLogo size={22} weight="fill" aria-hidden />
        </span>
        <div>
          <div
            style={{
              fontFamily: SANS_FONT,
              fontSize: 14,
              fontWeight: 600,
              color: COLORS.textPrimary,
            }}
          >
            Connect GitHub
          </div>
          <div
            style={{
              fontFamily: SANS_FONT,
              fontSize: 12,
              color: COLORS.textMuted,
              marginTop: 2,
            }}
          >
            Run <code>gh auth login</code> and retry, or enter a token below.
          </div>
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
          onClick={onCancel}
          disabled={pending}
        >
          Cancel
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
