import { appGrantAllowsCapability, appInstallationGrantForOwner } from "../../../shared/github/githubAppGrant";
import { reportPersistenceFailure } from "../../lib/reportPersistenceFailure";
import { GITHUB_APP_INSTALL_URL } from "../../../shared/github/githubAppIdentity";
import { encodeCodedErrorMessage, isCodedError } from "../../../shared/codedError";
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
import {
  GITHUB_RATE_LIMITED_CODE,
  confirmedGithubRepo,
  forgetPendingGithubRepo,
  githubRateLimitError,
  keepPendingGithubRepo,
  pendingGithubRepo,
  repoNotFoundError,
  repoVisibilityError,
  unconfirmedRepoError,
  type PendingGithubRepo,
} from "./repositoryCreate";

/** GitHub makes a repository in seconds. After this the answer counts as lost. */
const CREATE_TIMEOUT_MS = 60_000;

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
    if (!scopeBefore) throw new Error("Sign in before creating a GitHub repository.");
    const tokenAnswer = await credential.getToken();
    if (!tokenAnswer.ok) {
      throw new Error(tokenAnswer.error.message || "Connect GitHub before creating a GitHub repository.");
    }
    const checkScope = () => {
      if (credential.scopeKey() !== scopeBefore) throw new Error("Your account changed while creating the repository. Try again.");
    };
    let token = tokenAnswer.token;
    const read = async (path: string) => {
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
      const limited = githubRateLimitError(response, data);
      if (limited) throw limited;
      return { status: response.status, ok: response.ok, data };
    };
    const get = async (path: string) => {
      const { status, ok, data } = await read(path);
      if (!ok && status !== 403) throw new Error(parseGithubErrorMessage(data, status));
      return data;
    };
    const login = personalLogin || (await get("/user"))?.login;
    const target = owner || login;
    if (typeof target !== "string" || !GITHUB_OWNER_PATTERN.test(target)) throw new Error("Check your GitHub connection.");
    const repoPath = "/repos/" + target + "/" + repoName;
    const request: PendingGithubRepo = {
      accountUserId: scopeBefore,
      owner: target,
      name: repoName,
      isPrivate: input.isPrivate,
      existingEmptyRepo: input.existingEmptyRepo === true,
      state: "unconfirmed",
    };
    /** The repository an answer confirms. The record of the create goes with it. */
    const confirm = (body: unknown): WebCreateGithubRepoResult => {
      const repo = confirmedGithubRepo(body, target, repoName);
      if (!repo) throw unconfirmedRepoError();
      if (repo.isPrivate !== input.isPrivate) throw repoVisibilityError(repo);
      forgetPendingGithubRepo(request);
      return repo;
    };
    /** Sends the write once it is on record: an answer that never comes, or says nothing certain, leaves the record. */
    const sendCreate = async (
      send: () => Promise<Response>,
      record: PendingGithubRepo = request,
    ): Promise<{ status: number; body: unknown }> => {
      keepPendingGithubRepo(record);
      let response: Response;
      try {
        response = await send();
      } catch {
        checkScope();
        throw unconfirmedRepoError();
      }
      const body = await response.json().catch(() => null);
      checkScope();
      if (response.status >= 500) {
        reportPersistenceFailure("web_project_create", "outcome_unknown");
        throw unconfirmedRepoError();
      }
      const limited = githubRateLimitError(response, body);
      if (response.status >= 400) forgetPendingGithubRepo(record);
      if (limited) throw limited;
      return { status: response.status, body };
    };
    // An earlier create got no answer: look for its repository before another write.
    const earlier = pendingGithubRepo(scopeBefore, target, repoName);
    const lookedAndFoundNothing = earlier?.state === "not_found";
    if (earlier?.state === "unconfirmed") {
      const found = await read(repoPath).catch((error: unknown) => {
        checkScope();
        if (isCodedError(error, GITHUB_RATE_LIMITED_CODE)) throw error;
        throw unconfirmedRepoError("GitHub could not check for the repository. Check again before you create it.");
      });
      if (found.status === 404) {
        keepPendingGithubRepo({ ...earlier, state: "not_found" });
        throw repoNotFoundError(target, repoName);
      }
      if (!found.ok) throw unconfirmedRepoError("GitHub could not check for the repository. Check again before you create it.");
      let filled = true;
      if (earlier.existingEmptyRepo) {
        const foundId = (found.data as { id?: unknown } | null)?.id;
        if (earlier.repoId != null && foundId !== earlier.repoId) {
          forgetPendingGithubRepo(earlier);
          const code: PublishProjectErrorCode = "destination_not_empty";
          throw Object.assign(new Error(encodeCodedErrorMessage(code, "The repository changed before initialization completed. Check GitHub and try again.")), { code });
        }
        const branches = await get(repoPath + "/branches?per_page=2");
        if (!Array.isArray(branches)) throw unconfirmedRepoError();
        if (branches.length === 0) {
          filled = false;
        } else if (branches.length === 1 && earlier.initMarker) {
          const headSha = (branches[0] as { commit?: { sha?: unknown } } | null)?.commit?.sha;
          if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/i.test(headSha)) throw unconfirmedRepoError();
          const commit = await get(repoPath + "/commits/" + headSha);
          const message = typeof commit?.commit?.message === "string" ? commit.commit.message : "";
          const parents = Array.isArray(commit?.parents) ? commit.parents : null;
          const files = Array.isArray(commit?.files) ? commit.files : null;
          const treeSha = typeof commit?.commit?.tree?.sha === "string" ? commit.commit.tree.sha : null;
          const tree = treeSha ? await get(repoPath + "/git/trees/" + treeSha) : null;
          const treeItems = Array.isArray(tree?.tree) ? tree.tree : null;
          const isOurInit = Boolean(
            parents && parents.length === 0
            && message.includes(`DAEX-Init: ${earlier.initMarker}`)
            && files && files.length === 1 && files[0]?.filename === "README.md"
            && treeItems && treeItems.length === 1 && treeItems[0]?.path === "README.md" && treeItems[0]?.type === "blob",
          );
          if (!isOurInit) {
            forgetPendingGithubRepo(earlier);
            const code: PublishProjectErrorCode = "destination_not_empty";
            throw Object.assign(new Error(encodeCodedErrorMessage(code, "Choose an empty GitHub repository without branches or tags.")), { code });
          }
          filled = true;
        } else {
          forgetPendingGithubRepo(earlier);
          const code: PublishProjectErrorCode = "destination_not_empty";
          throw Object.assign(new Error(encodeCodedErrorMessage(code, "Choose an empty GitHub repository without branches or tags.")), { code });
        }
      }
      if (filled) return confirm(found.data);
      // The person's own repository is still empty: the first commit never arrived.
      forgetPendingGithubRepo(earlier);
    }
    let grant = appInstallationGrantForOwner(null, target);
    for (let page = 1; page <= 10; page++) {
      const data = await get("/user/installations?per_page=100&page=" + page);
      grant = appInstallationGrantForOwner(data, target);
      if (grant.installed || !Array.isArray(data?.installations) || data.installations.length < 100) break;
    }
    const approval = () => {
      const code = "github_app_repo_create_needs_approval";
      const manageUrl = grant.manageUrl ?? (grant.installed
        ? "https://github.com/settings/installations" : GITHUB_APP_INSTALL_URL);
      const githubNewUrl = "https://github.com/new?name=" + encodeURIComponent(repoName);
      return Object.assign(new Error(encodeCodedErrorMessage(code, "Approve repository creation on GitHub or create the repository there.")),
        { code, manageUrl, githubNewUrl });
    };
    if (input.existingEmptyRepo) {
      if (!grant.installationId || !appGrantAllowsCapability(grant, "git")) throw approval();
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
      const initMarker = crypto.randomUUID();
      const initRecord: PendingGithubRepo = { ...request, repoId: repo.id, initMarker };
      const initialized = await sendCreate(() => fetch("https://api.github.com" + repoPath + "/contents/README.md", {
        method: "PUT", credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer",
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify({ message: `Initial commit\n\nDAEX-Init: ${initMarker}`, content: btoa("# " + repoName + "\n") }),
        signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
      }), initRecord);
      if (initialized.status !== 201) {
        forgetPendingGithubRepo(initRecord);
        throw new Error("Could not initialize this repository. Check GitHub before retrying.");
      }
      return confirm(repo);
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
      signal: AbortSignal.timeout(CREATE_TIMEOUT_MS),
    });
    let created = await sendCreate(() => postWith(token));
    if (created.status === 401) {
      const refreshed = await credential.onRejected(token);
      checkScope();
      if (refreshed) created = await sendCreate(() => postWith(refreshed));
    }
    if (created.status === 403) throw approval();
    // The look found nothing, and now the name is taken: it is there, where the look cannot see it.
    if (created.status === 422 && lookedAndFoundNothing) {
      keepPendingGithubRepo(request);
      throw unconfirmedRepoError(`GitHub says ${target}/${repoName} exists, but does not show it. Give DAEX access to it on GitHub, then check again, or use another name.`);
    }
    if (created.status === 422) {
      const msg = parseGithubErrorMessage(created.body, created.status);
      const errors = created.body && typeof created.body === "object"
        ? (created.body as { errors?: Array<{ field?: unknown; message?: unknown }> }).errors
        : null;
      const nameTaken = /already exists/i.test(msg)
        || (Array.isArray(errors) && errors.some((e) => e?.field === "name" || (typeof e?.message === "string" && /already exists/i.test(e.message))));
      if (nameTaken) {
        const code = "repo_name_taken";
        throw Object.assign(new Error(encodeCodedErrorMessage(code, msg)), { code });
      }
      throw new Error(msg);
    }
    if (created.status >= 400) throw new Error(parseGithubErrorMessage(created.body, created.status));
    // A success GitHub does not describe in full is no confirmation.
    if (created.status !== 201) throw unconfirmedRepoError();
    return confirm(created.body);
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
