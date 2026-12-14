import { BRAND } from "./brand";
import { GITHUB_APP_INSTALL_URL } from "./github/githubAppIdentity";

/**
 * One answer to "can DAEX reach GitHub here, and if not, what fixes it?",
 * shared by the desktop, the web client, the CLI and the PR and Publish
 * flows (the iPhone mirrors it). Pure: no Node or DOM imports, nothing drawn.
 *
 * The states, and the one action each offers:
 * - `not_connected`: no GitHub App sign-in, no `gh` login, no token.
 *   Connect GitHub. The desktop alone adds quiet "Use gh CLI" and "Paste a
 *   token" links.
 * - `cli_only`: this computer has `gh` or a token, the account has no App
 *   sign-in. Local work already goes; only a surface that needs the account's
 *   sign-in (a cloud computer, another device) offers Connect GitHub App.
 * - `app_not_installed`: the App isn't installed on the repository's owner.
 *   Install on GitHub.
 * - `repo_not_selected`: the App is installed on the owner without this
 *   repository. Select repo on GitHub (the installation's own page), never
 *   "Connect GitHub".
 * - `needs_approval`: an organization owner still has to approve. A calm
 *   note and Check again.
 * - `sso`: the organization needs its SAML sign-in. Authorize SSO on GitHub.
 * - `rate_limited`: GitHub asked DAEX to slow down. Check again.
 * - `connected`: nothing to fix. Repo pickers offer "Missing a repo? Choose
 *   repos on GitHub".
 *
 * Never "Run gh auth login" when the App is connected, nor as the only way
 * when nothing is: `githubNotConnectedCopy` words that case for everyone.
 */

export type GithubAccessState =
  | "not_connected"
  | "cli_only"
  | "app_not_installed"
  | "repo_not_selected"
  | "needs_approval"
  | "sso"
  | "rate_limited"
  | "connected";

/** Where the answer is shown. Only the desktop (and the CLI) can use a `gh` login or a pasted token. */
export type GithubAccessSurface = "desktop" | "web" | "ios" | "cli";

/**
 * What a button does. `connect` starts the DAEX GitHub sign-in (the account
 * server's one-screen install and authorize), `check_again` reads the state
 * again; the rest open `url` on GitHub, or (`use_gh_cli`, `paste_token`) the
 * desktop's own Settings › GitHub flows.
 */
export type GithubAccessActionKind =
  | "connect"
  | "install"
  | "select_repo"
  | "choose_repos"
  | "authorize_sso"
  | "check_again"
  | "use_gh_cli"
  | "paste_token";

export type GithubAccessAction = {
  kind: GithubAccessActionKind;
  label: string;
  /** Set for the actions that open a GitHub page. */
  url?: string;
};

export type GithubAccessResolution = {
  state: GithubAccessState;
  title: string;
  description: string;
  primaryAction?: GithubAccessAction;
  secondaryActions?: GithubAccessAction[];
  /** The App installation's settings page on the owner, when known. */
  manageUrl?: string;
  /** The page that installs the App. */
  installUrl?: string;
};

export type GithubAccessRepo = { owner: string; name: string };

/** What a surface knows about the App installation on the repository's owner. Unknown fields stay out. */
export type GithubAccessInstallation = {
  installed: boolean;
  /** The installation's settings page (`html_url`, or `settings/installations/<id>`). */
  manageUrl?: string | null;
  /** False when the installation is known not to include the repository; null or absent when unknown. */
  repoCovered?: boolean | null;
  /** Installed, and an owner still has to accept a right DAEX asks for. */
  needsApproval?: boolean;
};

export type GithubAccessInput = {
  surface: GithubAccessSurface;
  /** The account's DAEX GitHub App sign-in is active. */
  appConnected: boolean;
  /** This computer has a `gh` login or a pasted token (desktop and CLI only). */
  cliOrToken?: boolean;
  /** The action needs the account's App sign-in (a cloud computer, another device), not just this computer's. */
  needsAccountAccess?: boolean;
  /** The repository being worked on, when there is one. */
  repo?: GithubAccessRepo | null;
  installation?: GithubAccessInstallation | null;
  /** An install request waits on this organization's owners. */
  approvalRequestedFor?: string | null;
  /** The organization needs its SAML SSO sign-in; `url` is GitHub's authorize page when it gave one. */
  sso?: { org: string; url?: string | null } | null;
  /** GitHub is rate limiting DAEX until this epoch ms. */
  rateLimitedUntil?: number | null;
  /** A server refusal (`github_app_not_installed` with `reason` and `installUrl`) wins over what the client guessed. */
  serverRefusal?: { reason: "repo_not_selected" | "app_not_installed"; installUrl?: string | null } | null;
  now?: number;
};

const APP_NAME = `${BRAND.NAME} for GitHub`;
/** Every installation of the App the person can manage, when the exact one isn't known. */
const INSTALLATIONS_URL = "https://github.com/settings/installations";

/** Only a github.com https page is opened; anything else falls back. */
function githubPage(url: string | null | undefined, fallback: string): string {
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
}

const repoName = (repo: GithubAccessRepo | null | undefined): string | null =>
  repo?.owner && repo.name ? `${repo.owner}/${repo.name}` : null;

function repoNotSelected(repo: GithubAccessRepo | null | undefined, manageUrl: string): GithubAccessResolution {
  const name = repoName(repo);
  return {
    state: "repo_not_selected",
    title: name ? `${BRAND.NAME} doesn't have access to ${name} yet` : `${BRAND.NAME} doesn't have access to this repository yet`,
    description: `Select it in ${APP_NAME} on GitHub, then come back.`,
    primaryAction: { kind: "select_repo", label: "Select repo on GitHub", url: manageUrl },
    manageUrl,
  };
}

function appNotInstalled(repo: GithubAccessRepo | null | undefined, installUrl: string): GithubAccessResolution {
  const name = repoName(repo);
  return {
    state: "app_not_installed",
    title: repo?.owner ? `Install ${APP_NAME} on ${repo.owner}` : `Install ${APP_NAME}`,
    description: name && repo ? `Install it on ${repo.owner} to access ${name}.` : `Install it on GitHub so ${BRAND.NAME} can reach your repositories.`,
    primaryAction: { kind: "install", label: "Install on GitHub", url: installUrl },
    installUrl,
  };
}

/** The one place every surface decides what GitHub state to show and which action fixes it. */
export function resolveGithubAccess(input: GithubAccessInput): GithubAccessResolution {
  const now = input.now ?? Date.now();
  const localCredentials = (input.surface === "desktop" || input.surface === "cli") && Boolean(input.cliOrToken);

  if (input.rateLimitedUntil != null && input.rateLimitedUntil > now) {
    return {
      state: "rate_limited",
      title: "GitHub asked us to slow down",
      description: "Try again in a minute.",
      primaryAction: { kind: "check_again", label: "Check again" },
    };
  }

  if (input.sso?.org) {
    return {
      state: "sso",
      title: `${input.sso.org} needs its SSO sign-in`,
      description: `Authorize ${APP_NAME} for ${input.sso.org} on GitHub, then come back.`,
      primaryAction: { kind: "authorize_sso", label: "Authorize SSO on GitHub", url: githubPage(input.sso.url, INSTALLATIONS_URL) },
    };
  }

  if (input.serverRefusal) {
    return input.serverRefusal.reason === "repo_not_selected"
      ? repoNotSelected(input.repo, githubPage(input.serverRefusal.installUrl ?? input.installation?.manageUrl, INSTALLATIONS_URL))
      : appNotInstalled(input.repo, githubPage(input.serverRefusal.installUrl, GITHUB_APP_INSTALL_URL));
  }

  if (!input.appConnected) {
    if (localCredentials) {
      return input.needsAccountAccess
        ? {
          state: "cli_only",
          title: "Connect GitHub App",
          description: `GitHub works on this computer. Connect ${APP_NAME} so your other computers can use it too.`,
          primaryAction: { kind: "connect", label: "Connect GitHub App" },
        }
        : {
          state: "cli_only",
          title: "GitHub is connected on this computer",
          description: "Your gh login or token is in use here.",
        };
    }
    return {
      state: "not_connected",
      title: "Connect GitHub",
      description: `${BRAND.NAME} uses GitHub to open your repositories and pull requests.`,
      primaryAction: { kind: "connect", label: "Connect GitHub" },
      ...(input.surface === "desktop"
        ? {
          secondaryActions: [
            { kind: "use_gh_cli", label: "Use gh CLI" },
            { kind: "paste_token", label: "Paste a token" },
          ] satisfies GithubAccessAction[],
        }
        : {}),
    };
  }

  const installation = input.installation;
  const manageUrl = installation?.manageUrl ? githubPage(installation.manageUrl, INSTALLATIONS_URL) : undefined;

  if (input.approvalRequestedFor) {
    return {
      state: "needs_approval",
      title: `Request sent to ${input.approvalRequestedFor}`,
      description: `An owner of ${input.approvalRequestedFor} needs to approve ${APP_NAME}. You can keep working meanwhile.`,
      secondaryActions: [{ kind: "check_again", label: "Check again" }],
      ...(manageUrl ? { manageUrl } : {}),
    };
  }

  if (installation && !installation.installed) return appNotInstalled(input.repo, GITHUB_APP_INSTALL_URL);

  if (installation?.needsApproval) {
    const owner = input.repo?.owner ?? "the owner";
    return {
      state: "needs_approval",
      title: `Waiting on ${owner} to approve`,
      description: `An owner of ${owner} needs to accept ${APP_NAME}'s new permissions.`,
      secondaryActions: [{ kind: "check_again", label: "Check again" }],
      ...(manageUrl ? { manageUrl } : {}),
    };
  }

  if (installation?.installed && installation.repoCovered === false && input.repo) {
    return repoNotSelected(input.repo, manageUrl ?? INSTALLATIONS_URL);
  }

  return {
    state: "connected",
    title: "GitHub is connected",
    description: `${BRAND.NAME} can reach your repositories.`,
    secondaryActions: [{ kind: "choose_repos", label: "Missing a repo? Choose repos on GitHub", url: manageUrl ?? INSTALLATIONS_URL }],
    ...(manageUrl ? { manageUrl } : {}),
  };
}

/**
 * The sentence for "this needs GitHub and nothing reaches it", for every
 * error and empty state that used to say "Run gh auth login".
 * `appConnected`: the account's App sign-in is active (so the App just can't
 * see this repository). `cliOnly`: this computer has `gh` or a token and the
 * account has no App sign-in. `purpose: "publish"`: making a new repository,
 * which a GitHub App user token can't do (the App asks for no Administration
 * right), so it needs `gh` or a token on the desktop.
 */
export function githubNotConnectedCopy(args: {
  appConnected: boolean;
  cliOnly: boolean;
  surface: GithubAccessSurface;
  purpose?: "publish";
}): { title: string; message: string } {
  const local = args.surface === "desktop" || args.surface === "cli";
  if (args.purpose === "publish") {
    if (args.cliOnly) return { title: "Publish to GitHub", message: "Publishing uses your gh login or token on this computer." };
    return local
      ? {
        title: "Publishing needs gh or a token",
        message: `${APP_NAME} can't create repositories. Sign in with gh auth login or paste a token on this computer, then publish again.`,
      }
      : {
        title: "Publish from the desktop app",
        message: `${APP_NAME} can't create repositories. Publish from ${BRAND.NAME} on a computer signed in with gh or a token.`,
      };
  }
  if (args.appConnected) {
    return {
      title: "Choose this repo on GitHub",
      message: `${APP_NAME} can't see this repository yet. Select it on GitHub, then try again.`,
    };
  }
  if (args.cliOnly) {
    return {
      title: "Connect GitHub App",
      message: `Connect GitHub in ${BRAND.NAME} so your other computers can use it too.`,
    };
  }
  return local
    ? { title: "Connect GitHub", message: `Connect GitHub in ${BRAND.NAME}, or sign in with gh auth login or a token on this computer.` }
    : { title: "Connect GitHub", message: `Connect GitHub in ${BRAND.NAME} to reach your repositories.` };
}
