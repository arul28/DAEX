/**
 * Browser preview of "Connect GitHub" (the account's GitHub App sign-in and
 * the repositories it sees). Fake data only: no real login, id or token.
 *
 * `?mockGithubConnect=none|connected` turns it on. Without it nothing here runs.
 *  - `none` (with `&mockCloud=free&cloudGithub=none` for the free credits' hold):
 *    Connect GitHub "opens GitHub" and the sign-in finishes four seconds later,
 *    as the browser coming back does; the hold lifts then.
 *  - `connected`: already connected.
 * `&mockGithubRepos=<n>` (default 0): how many repositories the sign-in sees
 * once connected; 0 previews the "Choose repos on GitHub" state.
 * `&mockGithubSetup=install|update|request` (default install): GitHub's
 * `setup_action` on the way back; `request` previews an organization approval.
 * `&mockGithubLocal=gh` makes this computer's own GitHub status say a `gh`
 * login reaches GitHub (no "Connect GitHub" for repositories then), and Add
 * project's Browse GitHub lists the same `mockGithubRepos` through it.
 */
import { markBrowserMockGithubConnected } from "./browserMockCloud";

const param = (name: string): string | null => {
  try {
    return new URLSearchParams(window.location.search).get(name);
  } catch {
    return null;
  }
};

const SIGN_IN_ID = `gs_${"0".repeat(31)}1`;
const FINISH_AFTER_MS = 4_000;

function mockRepositories(count: number) {
  const names = ["acme-shop", "design-system", "billing-api", "docs", "mobile-app", "infra", "marketing-site", "data-pipeline"];
  return Array.from({ length: count }, (_, index) => {
    const name = names[index % names.length]!;
    return {
      owner: "octo",
      name,
      fullName: `octo/${name}`,
      private: index % 2 === 0,
      defaultBranch: "main",
      pushedAt: new Date(Date.now() - index * 3_600_000).toISOString(),
      htmlUrl: `https://github.com/octo/${name}`,
      permissions: { pull: true, push: true, admin: true },
    };
  });
}

export function applyBrowserMockGithubConnect(ade: any): void {
  const mode = param("mockGithubConnect");
  if (mode !== "none" && mode !== "connected") return;
  const repoCount = Math.max(0, Math.min(8, Number(param("mockGithubRepos") ?? "0") || 0));
  const setup = param("mockGithubSetup");
  const setupAction = setup === "update" || setup === "request" ? setup : "install";
  let connected = mode === "connected";
  let pending: { doneAt: number; connectMode: "install_and_auth" | "oauth_reauth" } | null = null;
  // Starting connected is the state a finished mock sign-in reaches: the cloud hold lifts too.
  if (connected) markBrowserMockGithubConnected();

  const status = () => ({
    available: true,
    error: null,
    connected,
    state: connected ? "active" : null,
    stateReason: null,
    githubLogin: connected ? "octo" : null,
    connectedAt: connected ? Date.now() - 60_000 : null,
    origin: connected ? "web_flow" : null,
  });

  const github = ade.github ?? {};
  const localGh = param("mockGithubLocal") === "gh";
  ade.github = {
    ...github,
    getStatus: async (...args: unknown[]) => {
      const base = typeof github.getStatus === "function" ? await github.getStatus(...args) : {};
      if (localGh) return { ...base, connected: true, authSource: "gh", tokenStored: false, patTokenStored: false };
      // The account's GitHub App: this computer has no sign-in of its own.
      if (connected) {
        return {
          ...base,
          connected: true,
          tokenStored: false,
          patTokenStored: false,
          accountApp: status(),
          userLogin: "octo",
          writeUserLogin: "octo",
        };
      }
      return {
        ...base,
        connected: false,
        authSource: "none",
        writeAuthSource: "none",
        tokenStored: false,
        patTokenStored: false,
        credentialStoreUnreadable: false,
        accountApp: null,
        userLogin: null,
        ghCliPath: null,
      };
    },
    // `mockGithubLocal=gh`: the desktop's own gh sign-in lists the same repositories in Add project.
    ...(localGh
      ? {
          listMyRepos: async ({ search }: { search?: string } = {}) => {
            const query = search?.trim().toLowerCase() ?? "";
            return {
            repos: mockRepositories(repoCount)
              .filter((repo) => !query || repo.fullName.toLowerCase().includes(query))
              .map((repo) => ({
                owner: repo.owner,
                name: repo.name,
                fullName: repo.fullName,
                isPrivate: repo.private,
                pushedAt: repo.pushedAt,
                defaultBranch: repo.defaultBranch,
                htmlUrl: repo.htmlUrl,
                cloneUrl: `${repo.htmlUrl}.git`,
                sshUrl: `git@github.com:${repo.fullName}.git`,
              })),
            };
          },
        }
      : {}),
    getAccountAppStatus: async () => status(),
    startAccountAppSignIn: async (args?: { mode?: string }) => {
      pending = { doneAt: Date.now() + FINISH_AFTER_MS, connectMode: args?.mode === "authorize" ? "oauth_reauth" : "install_and_auth" };
      return { ok: true, signInId: SIGN_IN_ID, expiresAt: Date.now() + 10 * 60_000, connectMode: pending.connectMode };
    },
    readAccountAppSignIn: async ({ signInId }: { signInId: string }) => {
      if (!pending || signInId !== SIGN_IN_ID) return { ok: false, error: "not_found" };
      if (Date.now() < pending.doneAt) return { ok: true, status: "pending", resultCode: null, githubLogin: null, setupAction: null, connectMode: pending.connectMode };
      const connectMode = pending.connectMode;
      pending = null;
      // GitHub's install outcomes come only from its install page; the sign-in alone has none.
      const installing = connectMode === "install_and_auth";
      if (installing && setupAction === "request" && repoCount === 0) {
        return { ok: true, status: "failed", resultCode: "requested", githubLogin: null, setupAction: "request", connectMode };
      }
      connected = true;
      markBrowserMockGithubConnected();
      return { ok: true, status: "done", resultCode: "ok", githubLogin: "octo", setupAction: installing ? setupAction : null, connectMode };
    },
    signOutAccountApp: async () => {
      connected = false;
      return { ok: true, deletedAtGitHub: true, revokeAtGitHubUrl: "https://github.com/settings/apps/authorizations" };
    },
  };

  const direct = ade.githubDirect ?? {};
  ade.githubDirect = {
    ...direct,
    request: async (request: { op: string }, options?: unknown) => {
      if (request.op === "listRepositories") {
        if (!connected) return { ok: false, error: { kind: "not_connected", message: "GitHub isn't connected", reason: "not_connected" } };
        return { ok: true, data: mockRepositories(repoCount), meta: { pagesRead: 1, notModified: 0, truncated: false, fetchedAt: Date.now() } };
      }
      if (typeof direct.request === "function") return direct.request(request, options);
      return { ok: false, error: { kind: "github_unavailable", message: "not in this preview" } };
    },
  };
}
