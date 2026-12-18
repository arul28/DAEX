import { useState } from "react";
import { ArrowSquareOut, CircleNotch, GithubLogo } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { GITHUB_APP_INSTALL_URL } from "../../../shared/github/githubAppIdentity";
import { trustedGithubPageUrl } from "../../../shared/github/githubDirectStateCopy";
import type { GithubConnectEntrySurface } from "../../../shared/githubConnectFunnel";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { setGithubConnectMode, useGithubConnectMode } from "../../lib/githubConnectMode";
import { openExternalUrl } from "../../lib/openExternal";
import { refreshGithubAccountApp, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { showToast } from "../app/toast/toastStore";
import { cn } from "../ui/cn";

/**
 * Every GitHub gap the card words, each with one action:
 * - `not_connected`: no App sign-in, no `gh` login, no token. Connect GitHub.
 * - `cli_only`: `gh` or a token works here; the account has no App sign-in.
 * - `app_not_installed`: the App isn't on the repository's owner. Install.
 * - `repo_not_selected`: installed on the owner without this repository.
 *   Select it on the installation's page, never "Connect GitHub".
 * - `needs_approval`: an organization owner still has to approve.
 * - `sso`: the organization needs its SAML sign-in.
 * - `rate_limited`: GitHub asked to slow down. Try again.
 * - `connected`: nothing to fix (the card draws nothing).
 */
export type GithubAccessCardState =
  | "not_connected"
  | "cli_only"
  | "app_not_installed"
  | "org_approval_pending"
  | "repo_not_selected"
  | "needs_approval"
  | "sso"
  | "rate_limited"
  | "connected";

const ORG_APP_BLOCKED_STATES = new Set<GithubAccessCardState>([
  "app_not_installed",
  "org_approval_pending",
  "needs_approval",
  "repo_not_selected",
]);

export const GITHUB_APP_DISPLAY_NAME = `${BRAND.NAME} for GitHub`;

type CardCopy = {
  title: string;
  description: string;
  primary: { label: string; external: boolean } | null;
};

function ownerOf(repo: string | null | undefined): string | null {
  const owner = repo?.split("/")[0]?.trim();
  return owner || null;
}

/** The words for one state. Plain sentences, one action, never "run gh auth login". */
export function githubAccessCardCopy(input: {
  state: GithubAccessCardState;
  repo?: string | null;
  owner?: string | null;
}): CardCopy {
  const repo = input.repo?.trim() || null;
  const owner = input.owner?.trim() || ownerOf(repo);
  switch (input.state) {
    case "not_connected":
      return {
        title: "Connect GitHub",
        description: `See your repositories and get your free ${BRAND.CLOUD_NAME} computers.`,
        primary: { label: "Connect GitHub", external: true },
      };
    case "cli_only":
      return {
        title: `Connect ${GITHUB_APP_DISPLAY_NAME}`,
        description: `Your GitHub sign-in works on this computer. ${BRAND.CLOUD_NAME} and your other devices need ${GITHUB_APP_DISPLAY_NAME}.`,
        primary: { label: "Connect GitHub", external: true },
      };
    case "app_not_installed":
      return {
        title: owner ? `Install ${GITHUB_APP_DISPLAY_NAME} on ${owner}` : `Install ${GITHUB_APP_DISPLAY_NAME}`,
        description: repo
          ? `${BRAND.NAME} needs it to reach ${repo}.`
          : `${BRAND.NAME} needs it to reach your repositories.`,
        primary: { label: "Install on GitHub", external: true },
      };
    case "repo_not_selected":
      return {
        title: repo ? `${BRAND.NAME} doesn't have access to ${repo} yet` : `${BRAND.NAME} doesn't have access to this repo yet`,
        description: `Select it in ${GITHUB_APP_DISPLAY_NAME} on GitHub.`,
        primary: { label: "Select repo on GitHub", external: true },
      };
    case "needs_approval":
    case "org_approval_pending":
      return {
        title: owner ? `Request sent to ${owner}` : "Request sent",
        description: `Its owners need to approve ${GITHUB_APP_DISPLAY_NAME}. This updates once they do.`,
        primary: null,
      };
    case "sso":
      return {
        title: "Authorize single sign-on",
        description: owner
          ? `${owner} uses single sign-on. Authorize ${GITHUB_APP_DISPLAY_NAME} for it on GitHub.`
          : `This organization uses single sign-on. Authorize ${GITHUB_APP_DISPLAY_NAME} for it on GitHub.`,
        primary: { label: "Authorize SSO on GitHub", external: true },
      };
    case "rate_limited":
      return {
        title: "GitHub is busy",
        description: "GitHub asked us to slow down. Try again in a minute.",
        primary: { label: "Try again", external: false },
      };
    case "connected":
      return { title: "GitHub connected", description: "", primary: null };
  }
}

/**
 * One restrained card for every GitHub gap: Add project's repo list, Publish,
 * the dashboard's pull requests, Home's DAEX Cloud pick, and a cloud launch
 * refusal. One primary action per state. The quiet `Use gh CLI · Paste a
 * token` link shows only when nothing is connected on Desktop (`onUseCli`),
 * never once the App or a CLI sign-in exists.
 */
export function GitHubAccessCard({
  state,
  entry,
  repo,
  owner,
  manageUrl,
  installUrl,
  title,
  description,
  onUseCli,
  onCheckAgain,
  onConnected,
  onDismiss,
  compact = false,
  className,
  testId = "github-access-card",
}: {
  state: GithubAccessCardState;
  /** Where the click came from, for the connect funnel. */
  entry: GithubConnectEntrySurface;
  /** `owner/name` the card is about, when there is one. */
  repo?: string | null;
  owner?: string | null;
  /** The installation's settings page (`settings/installations/<id>`): where a repo gets selected. */
  manageUrl?: string | null;
  /** Where the App is installed on an owner; GitHub's install page by default. */
  installUrl?: string | null;
  /** Overrides for a surface that says why it needs GitHub ("to see pull requests"). */
  title?: string;
  description?: string;
  /** Desktop with nothing connected: reveal the gh CLI / token route. */
  onUseCli?: () => void;
  /** Re-read access (approval pending, GitHub busy). */
  onCheckAgain?: () => void;
  /** Runs once the GitHub sign-in is saved. */
  onConnected?: () => void;
  onDismiss?: () => void;
  /** One line, for a composer tray or a widget. */
  compact?: boolean;
  className?: string;
  testId?: string;
}) {
  const github = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const [checking, setChecking] = useState(false);
  const [switchingCliOnly, setSwitchingCliOnly] = useState(false);
  if (state === "connected") return null;
  const copy = githubAccessCardCopy({ state, repo, owner });
  const ownerName = owner?.trim() || ownerOf(repo);
  const connecting = (state === "not_connected" || state === "cli_only") && github.connecting;
  const showCliEscapeHatch = ORG_APP_BLOCKED_STATES.has(state) && (!githubCliOnly || Boolean(onUseCli));

  const handleUseCliEscape = () => {
    if (onUseCli) {
      onUseCli();
      return;
    }
    setSwitchingCliOnly(true);
    void setGithubConnectMode("cli_only").then((err) => {
      setSwitchingCliOnly(false);
      if (err) {
        showToast({ tone: "error", title: "Couldn't switch to GitHub CLI mode", message: err });
        return;
      }
      showToast({
        tone: "info",
        title: "Switched to GitHub CLI only",
        message: `${BRAND.NAME} will use your GitHub CLI sign-in instead of the GitHub App.`,
      });
      onDismiss?.();
    });
  };

  const checkAgain = () => {
    if (onCheckAgain) {
      onCheckAgain();
      return;
    }
    setChecking(true);
    void refreshGithubAccountApp().finally(() => setChecking(false));
  };

  const runPrimary = () => {
    switch (state) {
      case "not_connected":
      case "cli_only":
        connectGithubForCloud(entry, { onDone: onConnected });
        return;
      case "app_not_installed":
        openExternalUrl(trustedGithubPageUrl(installUrl) ?? GITHUB_APP_INSTALL_URL);
        return;
      case "repo_not_selected":
        openExternalUrl(trustedGithubPageUrl(manageUrl) ?? trustedGithubPageUrl(installUrl) ?? GITHUB_APP_INSTALL_URL);
        return;
      case "sso":
        openExternalUrl(trustedGithubPageUrl(manageUrl) ?? (ownerName ? `https://github.com/orgs/${encodeURIComponent(ownerName)}/sso` : "https://github.com/settings/applications"));
        return;
      case "rate_limited":
        checkAgain();
        return;
      default:
        return;
    }
  };

  const primary = copy.primary ? (
    <button
      type="button"
      className="kit-btn kit-btn-primary"
      data-size="sm"
      data-testid={`${testId}-primary`}
      disabled={connecting}
      onClick={runPrimary}
    >
      {connecting ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : null}
      {connecting ? "Finish on GitHub…" : copy.primary.label}
      {copy.primary.external && !connecting && state !== "not_connected" && state !== "cli_only"
        ? <ArrowSquareOut size={11} aria-hidden />
        : null}
    </button>
  ) : null;

  const secondary = (
    <>
      {state === "not_connected" && onUseCli ? (
        <button
          type="button"
          className="text-[11.5px] text-muted-fg underline-offset-2 transition-colors hover:text-fg hover:underline focus-visible:outline-none focus-visible:underline"
          data-testid={`${testId}-cli`}
          onClick={onUseCli}
        >
          Use gh CLI · Paste a token
        </button>
      ) : null}
      {state === "needs_approval" || state === "org_approval_pending" ? (
        <button
          type="button"
          className="kit-btn"
          data-size="sm"
          disabled={checking}
          onClick={checkAgain}
        >
          {checking ? "Checking…" : "Check again"}
        </button>
      ) : null}
      {showCliEscapeHatch ? (
        <button
          type="button"
          className="text-[11.5px] text-muted-fg underline-offset-2 transition-colors hover:text-fg hover:underline focus-visible:outline-none focus-visible:underline disabled:opacity-50"
          data-testid={`${testId}-cli-escape`}
          disabled={switchingCliOnly}
          onClick={handleUseCliEscape}
        >
          {switchingCliOnly ? "Switching…" : "Work repo blocks GitHub Apps? Use GitHub CLI instead"}
        </button>
      ) : null}
      {onDismiss ? (
        <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={onDismiss}>
          Not now
        </button>
      ) : null}
    </>
  );

  if (compact) {
    return (
      <div
        className={cn("flex min-w-0 items-center gap-2.5 text-[12px]", className)}
        data-testid={testId}
        data-state={state}
      >
        <GithubLogo size={15} weight="fill" className="shrink-0 text-fg/80" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="font-medium text-fg/90">{title ?? copy.title}</span>
          {(description ?? copy.description) ? (
            <span className="text-muted-fg"> {description ?? copy.description}</span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {secondary}
          {primary}
        </span>
      </div>
    );
  }

  return (
    <div
      className={cn("flex items-start gap-3", className)}
      data-testid={testId}
      data-state={state}
      role="group"
      aria-label={title ?? copy.title}
    >
      <span className="ade-project-well shrink-0" aria-hidden>
        <GithubLogo size={20} weight="fill" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-semibold leading-snug text-fg">{title ?? copy.title}</div>
        {(description ?? copy.description) ? (
          <div className="mt-0.5 text-[12px] leading-snug text-muted-fg">{description ?? copy.description}</div>
        ) : null}
        {primary || state === "needs_approval" || state === "org_approval_pending" || (state === "not_connected" && onUseCli) || showCliEscapeHatch || onDismiss ? (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {primary}
            {secondary}
          </div>
        ) : null}
      </div>
    </div>
  );
}
