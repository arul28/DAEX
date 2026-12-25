import { ACCOUNT_PROJECT_ID_PATTERN, coerceAccountProjectView, daexRepoIdentityFromOrigin } from "../../../shared/accountProject";
import { adeCloudAccountProjectId } from "../../../shared/adeCloud/binding";
import { codedError, encodeCodedErrorMessage, isCodedError } from "../../../shared/codedError";
import { isTransientNetworkError } from "../../../shared/fetchTransportFailure";
import type { BrowserAccountClient } from "../account/client";
import type { AdapterProjectState } from "./infra/projectState";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { readAccountProjectList } from "../../state/accountProjectListStore";
import type {
  GitHubAccountAppAccountStatus,
  GitHubAccountAppSignInReadResult,
  GitHubAccountAppSignInStartArgs,
  GitHubAccountAppSignInStartResult,
  GitHubAccountAppSignOutResult,
  GitHubAppUserAuthStatus,
  GitHubStatus,
  ListMyGitHubReposResult,
  PublishProjectInput,
  PublishProjectResult,
} from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { PUBLISH_NOT_FINISHED_CODE, PUBLISH_UNCONFIRMED_CODE } from "../../lib/publishOutcome";
import { isGithubAppConnectMode, isGithubAppSetupAction } from "../../../../../account-directory/src/githubApp/contract";

/**
 * What the standalone web client answers for GitHub.
 *
 * The reads that a paired machine can serve are routed to it; everything that
 * needs a machine of its own — the App account credential above all — answers
 * with a stub that says so out loud.
 */

/**
 * What the web client answers for the GitHub App account, and how a renderer
 * knows it is a stub.
 *
 * Deliberately NOT a whole `GitHubAppUserAuthStatus`: this build has no machine
 * to hold the credential. `appUserAuthSupported: false` says so out loud, so a
 * renderer can skip the App surfaces instead of flashing a false "not
 * authorized" banner on every hosted-web project. `credentialState` is carried
 * anyway, so anything that reads it gets the honest answer.
 */
export const GITHUB_APP_USER_AUTH_UNSUPPORTED: Partial<GitHubAppUserAuthStatus> & {
  appUserAuthSupported: false;
} = {
  appUserAuthSupported: false,
  credentialState: "missing",
  refreshBlockedUntil: null,
  lastRefreshError: null,
};

export function githubDisconnectedStatus(): GitHubStatus {
  return {
    tokenStored: false,
    patTokenStored: false,
    tokenDecryptionFailed: false,
    storageScope: "app",
    authSource: "none",
    repo: null,
    hasOrigin: false,
    userLogin: null,
    scopes: [],
    ghCliPath: null,
    ghAuthError: null,
    checkedAt: new Date().toISOString(),
    repoAccessOk: null,
    repoAccessError: null,
    connected: false,
  };
}

/**
 * Fallback returned when the web bridge is slow or unreachable: carries
 * `repo: null` and a network authFailure so UI surfaces treat GitHub status as
 * unknown rather than flashing disconnected nags.
 */
export function githubUnknownStatus(): GitHubStatus {
  return {
    ...githubDisconnectedStatus(),
    originUnknown: true,
    authFailure: {
      kind: "network",
      message: "GitHub status is still loading.",
      retryAt: null,
    },
  };
}

/** The `window.ade.github` namespace as the web client implements it. */
export function createGithubNamespace(deps: {
  call: <T>(action: string, args: unknown, fallback: T | (() => T | Promise<T>), idempotent?: boolean) => Promise<T>;
  onStatusChanged: (listener: (status: unknown) => void) => () => void;
}): Record<string, unknown> {
  const { call } = deps;
  return {
    getStatus: (opts?: unknown) => call("github.getStatus", opts, githubUnknownStatus()),
    getRemoteStatus: (opts?: unknown) => call("github.getRemoteStatus", opts, { repo: null, hasOrigin: false, originUnknown: true }),
    setToken: async () => githubDisconnectedStatus(),
    clearToken: async () => githubDisconnectedStatus(),
    // No `setGhAccountSharing`: it is user-only, which the brain grants the
    // desktop app alone, and the field is optional, so Settings shows no
    // sharing buttons here.
    setAccountCredentialOnComputer: (args: { kind: "gh" | "pat"; enabled: boolean }) =>
      call("github.setAccountCredentialOnComputer", args, () => {
        throw new Error(`Update ${BRAND.NAME} there to change this.`);
      }, false),
    getAppUserAuthStatus: async () => ({ ...GITHUB_APP_USER_AUTH_UNSUPPORTED }),
    startAppUserDeviceAuth: async () => ({ ok: false, error: "unsupported" }),
    pollAppUserDeviceAuth: async () => ({ status: "expired" }),
    clearAppUserAuth: async () => ({ ...GITHUB_APP_USER_AUTH_UNSUPPORTED }),
    // Routed to the host: the paired machine spends the quota, so its reserve
    // is the one these pollers must respect.
    getRequestBudget: (opts?: unknown) => call("github.getRequestBudget", opts, {
      pausedUntil: null,
      failureKind: null,
      retryAt: null,
    }),
    // The star pill is desktop-only; the web client never asks.
    isRepoStarred: async () => "unknown",
    detectRepo: () => call("github.detectRepo", {}, null),
    listRepoIssues: (args?: unknown) => call("github.listRepoIssues", args ?? {}, []),
    getIssue: (args?: unknown) => call("github.getIssue", args ?? {}, null),
    getRepoIssueSummary: (args?: unknown) => call("github.getRepoIssueSummary", args ?? {}, null),
    listIssueComments: (args?: unknown) => call("github.listIssueComments", args ?? {}, []),
    listRepoIssueList: (args?: unknown) => call("github.listRepoIssueList", args ?? {}, []),
    getIssueWriteAccess: (args?: unknown) => call("github.getIssueWriteAccess", args ?? {}, null),
    createIssue: (args?: unknown) => call("github.createIssue", args ?? {}, null, false),
    listIssueTemplates: (args?: unknown) => call("github.listIssueTemplates", args ?? {}, { templates: [], blankIssuesEnabled: true }),
    listIssueTypes: (args?: unknown) => call("github.listIssueTypes", args ?? {}, []),
    updateIssue: (args?: unknown) => call("github.updateIssue", args ?? {}, null, false),
    commentOnIssue: (args?: unknown) => call("github.commentOnIssue", args ?? {}, null, false),
    listRepoMilestones: (args?: unknown) => call("github.listRepoMilestones", args ?? {}, []),
    listRepoAutolinks: (args?: unknown) => call("github.listRepoAutolinks", args ?? {}, () => {
      throw new Error(`${BRAND.NAME} couldn't read this repository's links. Check the connection to its computer and try again.`);
    }),
    getAppInstallationStatus: async () => ({
      installed: false,
      state: "unknown",
      appUserAuthFailure: null,
    }),
    createRepoAutolink: (args?: unknown) => call("github.createRepoAutolink", args ?? {}, null, false),
    listRepoLabels: (args?: unknown) => call("github.listRepoLabels", args ?? {}, []),
    listRepoCollaborators: (args?: unknown) => call("github.listRepoCollaborators", args ?? {}, []),
    listMyRepos: async (): Promise<ListMyGitHubReposResult> => ({ repos: [] }),
    // Publishing creates a repo + pushes, so keep it explicitly marked as a
    // mutation and ineligible for adapter read caching.
    publishCurrentProject: (opts?: unknown) => call("github.publishCurrentProject", opts, () => {
      throw new Error(`Update ${BRAND.NAME} on this project's computer to publish it.`);
    }, false),
    onStatusChanged: deps.onStatusChanged,
  };
}

type Publisher = Window["ade"]["github"]["publishCurrentProject"];

/** Server errors sent before a publish starts. Any other 5xx may come after GitHub has the repository. */
const PUBLISH_NOT_STARTED_CODES: ReadonlySet<unknown> = new Set(["publish_busy", "github_app_not_configured", "github_unavailable"]);

/** Publishes with no certain answer, by project: looked up before another one is sent. */
type UnconfirmedPublish = { userId: string; projectId: string; repoKey: string; asked: PublishProjectInput };
const unconfirmedPublishes = new Map<string, UnconfirmedPublish>();
registerAccountOwnedCache("unconfirmedPublishes", () => unconfirmedPublishes.clear());

/**
 * What a publish came to, from a fresh read of the account's projects: the
 * result when the project is on GitHub where it was sent, else null.
 */
async function reconcilePublish(args: {
  account: BrowserAccountClient;
  projectId: string;
  asked: PublishProjectInput;
  checkSession: () => void;
}): Promise<PublishProjectResult | null> {
  const list = await args.account.readAccountProjects({ requireFresh: true });
  args.checkSession();
  if (list.state !== "ready") throw new Error("Could not read your projects.");
  const project = list.projects.find((entry) => entry.id === args.projectId);
  if (project?.storageKind !== "github") return null;
  const { noteAccountProjectChange } = await import("../../state/accountProjectListClient");
  args.checkSession();
  noteAccountProjectChange({ added: project });
  const { asked } = args;
  const fullName = `${project.owner}/${project.name}`;
  if (project.name.toLowerCase() !== asked.name.toLowerCase()
    || (asked.owner && project.owner.toLowerCase() !== asked.owner.toLowerCase())) {
    throw codedError(`This project is already on GitHub as ${fullName}.`, "remote_already_exists");
  }
  return {
    state: "pushed",
    owner: project.owner,
    name: project.name,
    fullName,
    htmlUrl: `https://github.com/${fullName}`,
    repoId: project.repoId,
    isPrivate: asked.isPrivate,
  };
}

/** A hosted remote belongs to the account, even when its tab has no live computer. */
export function createWebPublisher(account: BrowserAccountClient, state: AdapterProjectState, machine: Publisher): Publisher {
  return async (input, pin) => {
    const bound = pin?.kind === "remote" ? pin.projectId : state.getProjectId();
    const catalog = state.getCatalogProjects().find((entry) => entry.id === bound);
    const id = adeCloudAccountProjectId(catalog?.accountProjectId ?? bound ?? "");
    const hosted = daexRepoIdentityFromOrigin(pin?.gitOriginUrl ?? catalog?.repoScopeKey);
    if (!hosted && !ACCOUNT_PROJECT_ID_PATTERN.test(id)) return machine(input, pin);

    const lease = account.captureSessionLease();
    const base = account.getDirectoryBaseUrl()?.replace(/\/+$/, "");
    if (!lease || !base) throw new Error(`Sign in to ${BRAND.NAME} to publish this project.`);
    const checkSession = () => {
      if (!account.isSessionLeaseCurrent(lease)) throw new Error("Your account changed while publishing.");
    };
    /** A publish with no certain answer: finished when the account says so, else kept for the next press. */
    const settle = async (publish: UnconfirmedPublish, notFoundCode: string, notFound: string): Promise<PublishProjectResult> => {
      let done: PublishProjectResult | null;
      try {
        done = await reconcilePublish({ account, projectId: publish.projectId, asked: publish.asked, checkSession });
      } catch (error) {
        checkSession();
        if (isCodedError(error, "remote_already_exists")) {
          unconfirmedPublishes.delete(publish.projectId);
          throw error;
        }
        throw codedError(`${BRAND.NAME} could not check whether this project is on GitHub. Check again before you publish.`, PUBLISH_UNCONFIRMED_CODE);
      }
      if (done) unconfirmedPublishes.delete(publish.projectId);
      else throw codedError(notFound, notFoundCode);
      return done;
    };
    // The project's address changes once it is on GitHub: the kept one still finds it.
    const earlier = [...unconfirmedPublishes.values()].find((entry) =>
      entry.userId === lease.userId && (entry.projectId === id || entry.repoKey === hosted?.repoKey));
    if (earlier) {
      try {
        return await settle(earlier, PUBLISH_NOT_FINISHED_CODE, "The project is not on GitHub yet. You can publish it again.");
      } catch (error) {
        // Looked, and it is not there: the next press may write.
        if (isCodedError(error, PUBLISH_NOT_FINISHED_CODE)) unconfirmedPublishes.delete(earlier.projectId);
        throw error;
      }
    }
    const matches = (project: { id: string; repoKey: string }) => hosted ? project.repoKey === hosted.repoKey : project.id === id;
    const project = readAccountProjectList().projects.find(matches) ?? (await account.readAccountProjects()).projects.find(matches);
    checkSession();
    if (!hosted && project?.storageKind !== "daex") return machine(input, pin);
    if (!project || project.storageKind !== "daex" || !ACCOUNT_PROJECT_ID_PATTERN.test(project.id)
      || (ACCOUNT_PROJECT_ID_PATTERN.test(id) && id !== project.id)) throw new Error("Refresh this project before publishing.");

    const { owner, name, description, isPrivate } = input;
    const existingEmptyRepo = input.existingEmptyRepo === true;
    const unconfirmed = () => {
      const publish = { userId: lease.userId, projectId: project.id, repoKey: project.repoKey, asked: { ...input } };
      unconfirmedPublishes.set(project.id, publish);
      return settle(publish, PUBLISH_UNCONFIRMED_CODE,
        `${BRAND.NAME} did not get an answer. The publish may still be running. Check again before you publish.`);
    };
    /** Null when the request was sent and its answer never came. */
    const send = async (forceRefresh: boolean) => {
      const token = await account.getAccessToken({ forceRefresh });
      checkSession();
      try {
        return await fetch(`${base}/account/projects/${project.id}/publish-direct`, {
          method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ owner, name, description, isPrivate, ...(existingEmptyRepo ? { existingEmptyRepo } : {}) }), signal: AbortSignal.timeout(120_000),
        });
      } catch {
        checkSession();
        return null;
      }
    };
    let response = await send(false);
    if (response?.status === 401) response = await send(true);
    if (!response) return await unconfirmed();
    const result = await response.json().catch(() => null);
    checkSession();
    if (response.status >= 500 && !PUBLISH_NOT_STARTED_CODES.has((result?.error ?? result)?.code)) return await unconfirmed();
    if (!response.ok) {
      const detail = result?.error ?? result;
      if (response.status === 413 || detail?.code === "publish_too_large") {
        throw Object.assign(new Error(encodeCodedErrorMessage("publish_too_large",
          "This project is too large to publish from the web. Open it in DAEX on a computer and choose Publish to GitHub. No GitHub repository was created.")),
          { code: "publish_too_large", fallback: "desktop_machine" });
      }
      const code = detail?.code ?? "publish_direct_failed";
      throw Object.assign(new Error(encodeCodedErrorMessage(code, detail?.message ?? "Could not publish this project.")), {
        code, manageUrl: detail?.manageUrl, githubNewUrl: detail?.githubNewUrl, fallback: detail?.fallback,
      });
    }
    const added = coerceAccountProjectView(result?.project);
    if (!added || added.id !== project.id || added.storageKind !== "github" || result.state !== "pushed") {
      return await unconfirmed();
    }
    const { noteAccountProjectChange } = await import("../../state/accountProjectListClient");
    checkSession();
    noteAccountProjectChange({ added });
    return result;
  };
}

type GithubAppDirectorySend = (request: {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
}) => Promise<{ status: number; body: unknown }>;

function errorCode(body: unknown, status: number): string {
  const error = body && typeof body === "object" ? (body as { error?: { code?: unknown } }).error : null;
  return typeof error?.code === "string" ? error.code : `http_${status}`;
}

function sendErrorCode(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  const match = /^([a-z_]+):/.exec(message);
  if (match?.[1] && match[1] !== "unavailable") return match[1];
  if (isTransientNetworkError(cause)) return "network";
  return match?.[1] ?? "unavailable";
}

/**
 * The ADE account's GitHub App sign-in on the web client. Account-scoped like
 * the desktop's: this browser's own account session asks the account
 * directory. These methods never see a GitHub token; the direct reads hold
 * one in memory (`webclient/github/accountCredential.ts`). A sign-in leaves
 * this page for GitHub and comes back to it (`returnTo`); the server checks
 * that the address is a page of the ADE web app.
 *
 * `onGrantChanged` lets the direct reads drop what is no longer true:
 * `"disconnected"` (a disconnect, a finished sign-in with a new grant, or a
 * status read that is not active) drops the token and every answer;
 * `"connected"` (an active status read) drops only a negative answer.
 */
export function createGithubAccountAppWebMethods(
  send: GithubAppDirectorySend,
  onGrantChanged?: (change: "connected" | "disconnected") => void,
) {
  const grantChanged = (change: "connected" | "disconnected"): void => {
    try {
      onGrantChanged?.(change);
    } catch {
      // The sign-in answer does not depend on the direct reads.
    }
  };
  const record = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
  const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
  return {
    getAccountAppStatus: async (): Promise<GitHubAccountAppAccountStatus> => {
      const empty: GitHubAccountAppAccountStatus = {
        available: false,
        error: "unavailable",
        connected: false,
        state: null,
        stateReason: null,
        githubLogin: null,
        connectedAt: null,
        origin: null,
      };
      try {
        const answer = await send({ method: "GET", path: "/github/app/status" });
        if (answer.status !== 200) {
          const code = errorCode(answer.body, answer.status);
          return { ...empty, error: answer.status === 404 || code === "github_app_not_configured" ? "unsupported" : "unavailable" };
        }
        const body = record(answer.body);
        grantChanged(body.connected === true && body.state === "active" ? "connected" : "disconnected");
        return {
          available: true,
          error: null,
          connected: body.connected === true,
          state: body.state === "active" || body.state === "needs_reauth" ? body.state : null,
          stateReason: text(body.stateReason),
          githubLogin: text(body.githubLogin),
          connectedAt: num(body.connectedAt),
          origin: body.origin === "web_flow" || body.origin === "adopted_device_flow" ? body.origin : null,
        };
      } catch (cause) {
        const code = sendErrorCode(cause);
        return { ...empty, error: code === "signed_out" ? "signed_out" : code === "no_directory" ? "unsupported" : "unavailable" };
      }
    },
    startAccountAppSignIn: async (args?: GitHubAccountAppSignInStartArgs): Promise<GitHubAccountAppSignInStartResult> => {
      try {
        const mode = args?.mode === "auto" || args?.mode === "install" || args?.mode === "authorize" ? args.mode : undefined;
        // Back to the page the connect started on: Home lands on its cloud-launch
        // card, a chat's draft or Settings restore as they were.
        const returnTo = `${window.location.origin}${window.location.pathname}${window.location.search}`;
        const answer = await send({ method: "POST", path: "/github/app/sign-in", body: { client: "web", returnTo, ...(mode ? { mode } : {}) } });
        const body = record(answer.body);
        const signInId = text(body.signInId);
        const authorizeUrl = text(body.authorizeUrl);
        const expiresAt = num(body.expiresAt);
        if ((answer.status === 201 || answer.status === 200) && signInId && authorizeUrl && expiresAt != null) {
          let host = "";
          try {
            host = new URL(authorizeUrl).hostname.toLowerCase();
          } catch {
            host = "";
          }
          if (host !== "github.com") return { ok: false, error: "unavailable", message: null };
          const connectMode = isGithubAppConnectMode(body.connectMode) ? body.connectMode : null;
          window.location.assign(authorizeUrl);
          return { ok: true, signInId, expiresAt, connectMode };
        }
        const code = errorCode(answer.body, answer.status);
        return {
          ok: false,
          error: answer.status === 404 || code === "github_app_not_configured" ? "unsupported" : code,
          message: text(record(record(answer.body).error).message),
        };
      } catch (cause) {
        return { ok: false, error: sendErrorCode(cause), message: null };
      }
    },
    readAccountAppSignIn: async (args: { signInId: string }): Promise<GitHubAccountAppSignInReadResult> => {
      const signInId = typeof args?.signInId === "string" ? args.signInId : "";
      if (!/^gs_[0-9a-f]{32}$/.test(signInId)) return { ok: false, error: "invalid_args" };
      try {
        const answer = await send({ method: "GET", path: `/github/app/sign-in/${signInId}` });
        const body = record(answer.body);
        const status = body.status === "pending" || body.status === "done" || body.status === "failed" || body.status === "expired" ? body.status : null;
        if (answer.status !== 200 || !status) return { ok: false, error: errorCode(answer.body, answer.status) };
        const resultCode = body.resultCode === "ok" || body.resultCode === "denied" || body.resultCode === "error" || body.resultCode === "requested"
          ? body.resultCode
          : null;
        if (status === "done") grantChanged("disconnected");
        const setupAction = isGithubAppSetupAction(body.setupAction) ? body.setupAction : null;
        const connectMode = isGithubAppConnectMode(body.connectMode) ? body.connectMode : null;
        return { ok: true, status, resultCode, githubLogin: text(body.githubLogin), setupAction, connectMode };
      } catch (cause) {
        return { ok: false, error: sendErrorCode(cause) };
      }
    },
    signOutAccountApp: async (): Promise<GitHubAccountAppSignOutResult> => {
      try {
        const answer = await send({ method: "DELETE", path: "/github/app/grant" });
        const body = record(answer.body);
        if (answer.status !== 200) return { ok: false, error: errorCode(answer.body, answer.status) };
        grantChanged("disconnected");
        return {
          ok: true,
          deletedAtGitHub: body.deletedAtGitHub === true,
          revokeAtGitHubUrl: text(body.revokeAtGitHubUrl) ?? "https://github.com/settings/apps/authorizations",
        };
      } catch (cause) {
        return { ok: false, error: sendErrorCode(cause) };
      }
    },
  };
}
