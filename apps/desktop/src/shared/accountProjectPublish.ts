import { coerceAccountProjectView, type AccountProjectListResult, type AccountProjectView } from "./accountProject";
import { codedError, encodeCodedErrorMessage, isCodedError } from "./codedError";
import { BRAND } from "./brand";
import type { PublishProjectInput, PublishProjectResult } from "./types/core";

/**
 * "Publish to GitHub" for a DAEX-hosted project through the account server
 * (`publish-direct` in apps/account-directory): no computer has to hold a copy
 * or be on. DAEX Web asks with this browser's session
 * (`renderer/webclient/adapter/githubStub.ts`), the desktop with this
 * computer's session in the main process
 * (`main/services/account/accountProjectPublish.ts`), under one set of rules:
 *
 * - An answer that never came is not a failure: GitHub may have the
 *   repository. The next press looks before it can write again.
 * - A publish belongs to the account it started with. A change of account
 *   stops it.
 */

/** The account did not answer a publish, and the project still syncs with DAEX: it may be running. */
export const PUBLISH_UNCONFIRMED_CODE = "publish_unconfirmed";
/** A later look found the project still not on GitHub: the next press publishes again. */
export const PUBLISH_NOT_FINISHED_CODE = "publish_not_finished";

/** How long one publish request may take on the account server. */
export const ACCOUNT_PUBLISH_REQUEST_TIMEOUT_MS = 120_000;

/** Server errors sent before a publish starts. Any other 5xx may come after GitHub has the repository. */
const PUBLISH_NOT_STARTED_CODES: ReadonlySet<unknown> = new Set(["publish_busy", "github_app_not_configured", "github_unavailable"]);

/** The signed-in account one publish runs with. */
export type AccountPublishSession = {
  userId: string;
  /** The trusted account server, without a slash at the end. */
  baseUrl: string;
  /** Throws once the signed-in account is not the one this publish started with. */
  checkAccount: () => void;
  getAccessToken: (options: { forceRefresh: boolean }) => Promise<string>;
  /** The account's projects as the server has them now, never a kept copy. Throws when they can't be read. */
  readProjects: () => Promise<AccountProjectListResult>;
  /** Takes a project that is on GitHub now into the list this app shows. */
  noteProject: (project: AccountProjectView) => Promise<void> | void;
  /** What to do with a project too large for the account server, for the person on this app. */
  tooLargeMessage: string;
  fetchImpl?: typeof fetch;
};

/** The desktop main process's answer to a publish. Electron keeps only an error's message, so a refusal is data here. */
export type AccountProjectPublishAnswer = {
  /** The project as this publish saw it on GitHub, for the list the window shows. */
  project: AccountProjectView | null;
} & (
  | { ok: true; result: PublishProjectResult }
  | { ok: false; code: string; message: string; manageUrl?: string; githubNewUrl?: string }
);

type UnconfirmedPublish = { userId: string; projectId: string; repoKey: string | null; asked: PublishProjectInput };

/**
 * What a publish came to, from a fresh read of the account's projects: the
 * result when the project is on GitHub where it was sent, else null.
 */
async function reconcilePublish(session: AccountPublishSession, projectId: string, asked: PublishProjectInput): Promise<PublishProjectResult | null> {
  const list = await session.readProjects();
  session.checkAccount();
  if (list.state !== "ready") throw new Error("Could not read your projects.");
  const project = list.projects.find((entry) => entry.id === projectId);
  if (project?.storageKind !== "github") return null;
  await session.noteProject(project);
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

/** Publishes through the account server, and remembers a publish with no certain answer until it is settled. */
export function createAccountProjectPublisher() {
  /** By project: looked up before another publish of it is sent. */
  const unconfirmedPublishes = new Map<string, UnconfirmedPublish>();

  /** A publish with no certain answer: finished when the account says so, else kept for the next press. */
  const settle = async (
    session: AccountPublishSession,
    publish: UnconfirmedPublish,
    notFoundCode: string,
    notFound: string,
  ): Promise<PublishProjectResult> => {
    let done: PublishProjectResult | null;
    try {
      done = await reconcilePublish(session, publish.projectId, publish.asked);
    } catch (error) {
      session.checkAccount();
      if (isCodedError(error, "remote_already_exists")) {
        unconfirmedPublishes.delete(publish.projectId);
        throw error;
      }
      throw codedError(`${BRAND.NAME} could not check whether this project is on GitHub. Check again before you publish.`, PUBLISH_UNCONFIRMED_CODE);
    }
    if (!done) throw codedError(notFound, notFoundCode);
    unconfirmedPublishes.delete(publish.projectId);
    return done;
  };

  return {
    /** Forgets every kept publish: the account left this app. */
    forgetAll(): void {
      unconfirmedPublishes.clear();
    },

    /**
     * The end of an earlier publish of this project that never got its answer,
     * or null when there is none. Throws while the project is not on GitHub;
     * the next press may then publish again. The project's address changes once
     * it is on GitHub, and the kept one still finds it.
     */
    async settleEarlier(
      session: AccountPublishSession,
      project: { id: string | null; repoKey?: string | null },
    ): Promise<PublishProjectResult | null> {
      const earlier = [...unconfirmedPublishes.values()].find((entry) => entry.userId === session.userId
        && (entry.projectId === project.id || (entry.repoKey != null && entry.repoKey === project.repoKey)));
      if (!earlier) return null;
      try {
        return await settle(session, earlier, PUBLISH_NOT_FINISHED_CODE, "The project is not on GitHub yet. You can publish it again.");
      } catch (error) {
        // Looked, and it is not there: the next press may write.
        if (isCodedError(error, PUBLISH_NOT_FINISHED_CODE)) unconfirmedPublishes.delete(earlier.projectId);
        throw error;
      }
    },

    /** Sends one publish. Call `settleEarlier` first. */
    async publish(
      session: AccountPublishSession,
      project: { id: string; repoKey?: string | null },
      input: PublishProjectInput,
    ): Promise<PublishProjectResult> {
      const { owner, name, description, isPrivate } = input;
      const existingEmptyRepo = input.existingEmptyRepo === true;
      const unconfirmed = () => {
        const publish = { userId: session.userId, projectId: project.id, repoKey: project.repoKey ?? null, asked: { ...input } };
        unconfirmedPublishes.set(project.id, publish);
        return settle(session, publish, PUBLISH_UNCONFIRMED_CODE,
          `${BRAND.NAME} did not get an answer. The publish may still be running. Check again before you publish.`);
      };
      /** Null when the request was sent and its answer never came. */
      const send = async (forceRefresh: boolean): Promise<Response | null> => {
        const token = await session.getAccessToken({ forceRefresh });
        session.checkAccount();
        try {
          return await (session.fetchImpl ?? fetch)(`${session.baseUrl}/account/projects/${project.id}/publish-direct`, {
            method: "POST",
            credentials: "omit",
            redirect: "error",
            referrerPolicy: "no-referrer",
            cache: "no-store",
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: JSON.stringify({ owner, name, description, isPrivate, ...(existingEmptyRepo ? { existingEmptyRepo } : {}) }),
            signal: AbortSignal.timeout(ACCOUNT_PUBLISH_REQUEST_TIMEOUT_MS),
          });
        } catch {
          session.checkAccount();
          return null;
        }
      };
      let response = await send(false);
      if (response?.status === 401) response = await send(true);
      if (!response) return await unconfirmed();
      const result = await response.json().catch(() => null);
      session.checkAccount();
      const detail = result?.error ?? result;
      if (response.status >= 500 && !PUBLISH_NOT_STARTED_CODES.has(detail?.code)) return await unconfirmed();
      if (!response.ok) {
        if (response.status === 413 || detail?.code === "publish_too_large") {
          throw codedError(encodeCodedErrorMessage("publish_too_large", session.tooLargeMessage), "publish_too_large");
        }
        const code = detail?.code ?? "publish_direct_failed";
        throw Object.assign(new Error(encodeCodedErrorMessage(code, detail?.message ?? "Could not publish this project.")), {
          code, manageUrl: detail?.manageUrl, githubNewUrl: detail?.githubNewUrl,
        });
      }
      const added = coerceAccountProjectView(result?.project);
      if (!added || added.id !== project.id || added.storageKind !== "github" || result.state !== "pushed") {
        return await unconfirmed();
      }
      await session.noteProject(added);
      return result;
    },
  };
}
