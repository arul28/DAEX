import type {
  GithubDirectClientState,
  GithubDirectData,
  GithubDirectOp,
  GithubDirectRequest,
  GithubDirectRequestOptions,
  GithubDirectResult,
} from "../../../shared/types";
import { createGithubDirectClient } from "../../../shared/github/directClient";
import { createWebGithubAccountCredential, type WebGithubAccountSource } from "./accountCredential";

export type WebCreateGithubRepoInput = {
  owner?: string | null;
  name: string;
  isPrivate: boolean;
  personalLogin?: string | null;
};

export type WebCreateGithubRepoResult = {
  owner: string;
  name: string;
  htmlUrl: string;
  cloneUrl: string;
  isPrivate: boolean;
  defaultBranch: string | null;
};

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
    if (!GITHUB_REPO_PATTERN.test(repoName)) {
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
    const useUserEndpoint = !owner || (personalLogin !== "" && owner.toLowerCase() === personalLogin.toLowerCase());
    const url = useUserEndpoint
      ? "https://api.github.com/user/repos"
      : `https://api.github.com/orgs/${encodeURIComponent(owner)}/repos`;
    const postWith = async (token: string) => await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: repoName,
        private: input.isPrivate,
        auto_init: true,
      }),
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
    });
    let response = await postWith(tokenAnswer.token);
    if (response.status === 401) {
      const refreshed = await credential.onRejected(tokenAnswer.token);
      if (refreshed) response = await postWith(refreshed);
    }
    const body = await response.json().catch(() => null);
    if (credential.scopeKey() !== scopeBefore) {
      throw new Error("Your account changed while creating the repository. Try again.");
    }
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
