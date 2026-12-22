import { appGrantAllowsCapability, appInstallationGrantForOwner } from "../../../shared/github/githubAppGrant";
import { encodeCodedErrorMessage } from "../../../shared/codedError";
import type {
  GithubDirectClientState,
  GithubDirectData,
  GithubDirectOp,
  GithubDirectRequest,
  GithubDirectRequestOptions,
  GithubDirectResult,
  PublishProjectErrorCode,
  WebCreateGithubRepoInput,
  WebCreateGithubRepoResult,
} from "../../../shared/types";
import { createGithubDirectClient } from "../../../shared/github/directClient";
import { createWebGithubAccountCredential, type WebGithubAccountSource } from "./accountCredential";

const GITHUB_OWNER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;
const GITHUB_REPO_PATTERN = /^[a-zA-Z0-9._-]{1,100}$/;

function parseGithubErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const rec = body as { message?: unknown; errors?: unknown };
    if (Array.isArray(rec.errors)) {
      for (const entry of rec.errors) {
        if (entry && typeof entry === "object" && typeof (entry as { message?: unknown }).message === "string") {
          const msg = (entry as { message: string }).message.trim();
          if (msg) return msg;
        }
      }
    }
    if (typeof rec.message === "string" && rec.message.trim()) return rec.message.trim();
  }
  return status === 401 || status === 403
    ? "Check your GitHub connection and permission to create repositories."
    : `GitHub could not create the repository (HTTP ${status}).`;
}

/**
 * `window.ade.githubDirect` on the web client: the same contract as the
 * desktop's, run in the browser. The browser calls api.github.com itself
 * with the account's GitHub App token, which lives in this module's memory
 * only (see accountCredential.ts). GitHub's REST API allows any origin with
 * a bearer token (CORS), and the page's CSP already allows `https:` in
 * `connect-src`.
 */
export function createWebGithubDirectNamespace(account: WebGithubAccountSource) {
  const { credential, clear, clearNegative } = createWebGithubAccountCredential(account);
  const client = createGithubDirectClient({ credential, browser: true });

  async function createProjectRepository(input: WebCreateGithubRepoInput): Promise<WebCreateGithubRepoResult> {
    const repoName = input.name.trim();
    const owner = input.owner?.trim() ?? "";
    const personalLogin = input.personalLogin?.trim() ?? "";
    const description = input.description?.trim() ?? "";
    if (!GITHUB_REPO_PATTERN.test(repoName) || /^\.{1,2}$/.test(repoName)) {
      throw new Error("Enter a valid GitHub repository name.");
    }
    if (owner && !GITHUB_OWNER_PATTERN.test(owner)) {
      throw new Error("Enter a valid GitHub username or organization.");
    }
    const scopeBefore = credential.scopeKey();
    const tokenAnswer = await credential.getToken();
    if (!tokenAnswer.ok) {
      throw new Error(tokenAnswer.error.message || "Connect GitHub before creating a GitHub repository.");
    }
    const checkScope = () => {
      if (credential.scopeKey() !== scopeBefore) throw new Error("Your account changed while creating the repository. Try again.");
    };
    let token = tokenAnswer.token;
    const get = async (path: string) => {
      const send = () => fetch("https://api.github.com" + path, {
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      });
      checkScope();
      let response = await send();
      if (response.status === 401) {
        const replacement = await credential.onRejected(token);
        checkScope();
        if (replacement) {
          token = replacement;
          response = await send();
        }
      }
      const data = await response.json().catch(() => null);
      checkScope();
      if (!response.ok && response.status !== 403) throw new Error(parseGithubErrorMessage(data, response.status));
      return data;
    };
    const login = personalLogin || (await get("/user"))?.login;
    const target = owner || login;
    if (typeof target !== "string" || !GITHUB_OWNER_PATTERN.test(target)) throw new Error("Check your GitHub connection.");
    let grant = appInstallationGrantForOwner(null, target);
    for (let page = 1; page <= 10; page++) {
      const data = await get("/user/installations?per_page=100&page=" + page);
      grant = appInstallationGrantForOwner(data, target);
      if (grant.installed || !Array.isArray(data?.installations) || data.installations.length < 100) break;
    }
    const approval = () => {
      const code = "github_app_repo_create_needs_approval";
      const manageUrl = grant.manageUrl ?? (grant.installed
        ? "https://github.com/settings/installations" : "https://github.com/apps/daex-dev/installations/new");
      const githubNewUrl = "https://github.com/new?name=" + encodeURIComponent(repoName);
      return Object.assign(new Error(encodeCodedErrorMessage(code, "Approve repository creation on GitHub or create the repository there.")),
        { code, manageUrl, githubNewUrl });
    };
    if (input.existingEmptyRepo) {
      if (!grant.installationId || !appGrantAllowsCapability(grant, "git")) throw approval();
      const repoPath = "/repos/" + target + "/" + repoName;
      const repo = await get(repoPath);
      if (!Number.isSafeInteger(repo?.id) || repo.owner?.login?.toLowerCase() !== target.toLowerCase()
        || repo.name?.toLowerCase() !== repoName.toLowerCase() || repo.private !== input.isPrivate
        || repo.permissions?.push !== true || repo.archived || repo.disabled) {
        throw new Error("Check the empty repository's owner, visibility and write access.");
      }
      let installed = false;
      for (let page = 1; page <= 100; page++) {
        const data = await get("/user/installations/" + grant.installationId + "/repositories?per_page=100&page=" + page);
        if (!Array.isArray(data?.repositories)) break;
        installed = data.repositories.some((item: { id: number }) => item.id === repo.id);
        if (installed || data.repositories.length < 100) break;
      }
      if (!installed) throw approval();
      for (const kind of ["branches", "tags"]) {
        const refs = await get(repoPath + "/" + kind + "?per_page=1");
        if (!Array.isArray(refs)) throw new Error("Could not read this repository's branches and tags. Try again.");
        if (refs.length) {
          const code: PublishProjectErrorCode = "destination_not_empty";
          throw Object.assign(new Error(encodeCodedErrorMessage(code, "Choose an empty GitHub repository without branches or tags.")), { code });
        }
      }
      checkScope();
      const initialized = await fetch("https://api.github.com" + repoPath + "/contents/README.md", {
        method: "PUT", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Initial commit", content: btoa("# " + repoName + "\n") }),
      });
      checkScope();
      if (initialized.status !== 201) throw new Error("Could not initialize this repository. Check GitHub before retrying.");
      const htmlUrl = "https://github.com/" + target + "/" + repoName;
      return { owner: target, name: repoName, htmlUrl, cloneUrl: htmlUrl + ".git", isPrivate: input.isPrivate, defaultBranch: repo.default_branch };
    }
    if (!appGrantAllowsCapability(grant, "repo-create")) throw approval();
    const useUserEndpoint = !owner || owner.toLowerCase() === login?.toLowerCase();
    const url = useUserEndpoint
      ? "https://api.github.com/user/repos"
      : `https://api.github.com/orgs/${encodeURIComponent(owner)}/repos`;
    const postWith = async (token: string) => await fetch(url, {
      method: "POST", redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: repoName,
        ...(description ? { description } : {}),
        private: input.isPrivate,
        auto_init: true,
      }),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    let response = await postWith(token);
    if (response.status === 401) {
      const refreshed = await credential.onRejected(token);
      checkScope();
      if (refreshed) response = await postWith(refreshed);
    }
    const body = await response.json().catch(() => null);
    checkScope();
    if (response.status === 403) throw approval();
    if (response.status !== 201 || !body || typeof body !== "object") {
      throw new Error(parseGithubErrorMessage(body, response.status));
    }
    const record = body as {
      name?: unknown;
      html_url?: unknown;
      clone_url?: unknown;
      private?: unknown;
      default_branch?: unknown;
      owner?: { login?: unknown };
    };
    const actualOwner = typeof record.owner?.login === "string" ? record.owner.login.trim() : owner;
    const actualName = typeof record.name === "string" ? record.name.trim() : repoName;
    if (!actualOwner || !actualName) {
      throw new Error("GitHub returned an incomplete repository response.");
    }
    const htmlUrl = typeof record.html_url === "string" && record.html_url.trim()
      ? record.html_url.trim()
      : `https://github.com/${actualOwner}/${actualName}`;
    const cloneUrl = typeof record.clone_url === "string" && record.clone_url.trim()
      ? record.clone_url.trim()
      : `${htmlUrl}.git`;
    return {
      owner: actualOwner,
      name: actualName,
      htmlUrl,
      cloneUrl,
      isPrivate: typeof record.private === "boolean" ? record.private : input.isPrivate,
      defaultBranch: typeof record.default_branch === "string" && record.default_branch.trim()
        ? record.default_branch.trim()
        : null,
    };
  }

  return {
    namespace: {
      request: <O extends GithubDirectOp>(
        request: Extract<GithubDirectRequest, { op: O }>,
        options?: GithubDirectRequestOptions,
      ): Promise<GithubDirectResult<GithubDirectData[O]>> => client.request<O>(request, options ?? {}),
      getState: async (): Promise<GithubDirectClientState> => client.state(),
      createProjectRepository,
    },
    /**
     * The account's GitHub sign-in changed. Disconnected or a new grant: drop
     * the token, the stored pages and the diagnoses. Connected: drop only a
     * "not connected" or "sign in again" answer.
     * The desktop needs no hook: there, one token client serves the sign-in
     * and the reads, and a finished sign-in clears it.
     */
    onGrantChanged: (change: "connected" | "disconnected"): void => {
      if (change === "connected") {
        clearNegative();
        return;
      }
      clear();
      client.clear();
    },
  };
}
