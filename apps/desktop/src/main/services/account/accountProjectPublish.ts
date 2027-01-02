import { ACCOUNT_PROJECT_ID_PATTERN, ACCOUNT_PROJECT_LIST_MAX_BYTES, ACCOUNT_PROJECT_PATHS, coerceAccountProjectListResult, type AccountProjectListResult } from "../../../shared/accountProject";
import {
  createAccountProjectPublisher,
  PUBLISH_UNCONFIRMED_CODE,
  type AccountProjectPublishAnswer,
  type AccountPublishSession,
} from "../../../shared/accountProjectPublish";
import { readBoundedAccountDirectoryJson } from "../../../shared/accountDirectory";
import { BRAND } from "../../../shared/brand";
import { codedError, parseCodedErrorMessage } from "../../../shared/codedError";
import { isRecord } from "../../../shared/guards";
import { reportDesktopFailure } from "../../sentry/desktopFailure";
import { isProgrammingError } from "../../../shared/sentry/expectedFailure";
import type { PublishProjectInput } from "../../../shared/types";

const LIST_TIMEOUT_MS = 20_000;

type AccountProjectPublishDeps = {
  /** The signed-in account now, or null. */
  getUserId: () => string | null;
  getAccessToken: (options?: { forceRefresh?: boolean }) => Promise<string | null>;
  /** The trusted account server. Throws when none is configured. */
  getBaseUrl: () => string;
  fetchImpl?: typeof fetch;
};

/** The renderer's form, read field by field. Private unless it says otherwise. */
function readInput(value: unknown): PublishProjectInput | null {
  if (!isRecord(value) || typeof value.name !== "string" || !value.name.trim()) return null;
  return {
    ...(typeof value.owner === "string" && value.owner.trim() ? { owner: value.owner.trim() } : {}),
    name: value.name.trim(),
    ...(typeof value.description === "string" ? { description: value.description } : {}),
    isPrivate: value.isPrivate !== false,
    ...(value.existingEmptyRepo === true ? { existingEmptyRepo: true } : {}),
  };
}

/**
 * "Publish to GitHub" of a DAEX-hosted project that no online computer holds a
 * copy of: the account server publishes it, as it does for DAEX Web
 * (`shared/accountProjectPublish.ts` has the rules both follow). The account
 * token stays here in main; the window gets the answer as data.
 */
export function createAccountProjectPublish(deps: AccountProjectPublishDeps) {
  const publisher = createAccountProjectPublisher();
  const signedOut = () => codedError(`Sign in to ${BRAND.NAME} to publish this project.`, "signed_out");

  const readProjects = async (session: Pick<AccountPublishSession, "baseUrl" | "getAccessToken">): Promise<AccountProjectListResult> => {
    const send = async (forceRefresh: boolean) => await (deps.fetchImpl ?? fetch)(`${session.baseUrl}${ACCOUNT_PROJECT_PATHS.root}?hosted=1`, {
      headers: { accept: "application/json", authorization: `Bearer ${await session.getAccessToken({ forceRefresh })}` },
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    let response = await send(false);
    if (response.status === 401) response = await send(true);
    if (!response.ok) throw new Error(`The account server answered ${response.status}.`);
    const body = await readBoundedAccountDirectoryJson(response, ACCOUNT_PROJECT_LIST_MAX_BYTES);
    return coerceAccountProjectListResult({ ...(isRecord(body) ? body : {}), state: "ready" });
  };

  return async (projectId: string, form: unknown): Promise<AccountProjectPublishAnswer> => {
    let project: AccountProjectPublishAnswer["project"] = null;
    try {
      const input = readInput(form);
      if (!ACCOUNT_PROJECT_ID_PATTERN.test(projectId) || !input) throw codedError("Refresh this project before publishing.", "not_found");
      const userId = deps.getUserId();
      if (!userId) throw signedOut();
      const access = {
        baseUrl: deps.getBaseUrl().replace(/\/+$/, ""),
        getAccessToken: async (options: { forceRefresh: boolean }) => {
          const token = await deps.getAccessToken(options).catch(() => {
            throw codedError(`${BRAND.NAME} couldn't reach your account. Try again.`, "unavailable");
          });
          if (!token) throw signedOut();
          return token;
        },
      };
      const session: AccountPublishSession = {
        ...access,
        userId,
        checkAccount: () => {
          if (deps.getUserId() !== userId) throw codedError("Your account changed while publishing.", "account_changed");
        },
        readProjects: () => readProjects(access),
        noteProject: (seen) => { project = seen; },
        tooLargeMessage: "This project is too large to publish without a copy. Add a copy on a computer, then choose Publish to GitHub again. No GitHub repository was created.",
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      };
      const result = await publisher.settleEarlier(session, { id: projectId }) ?? await publisher.publish(session, { id: projectId }, input);
      return { ok: true, result, project };
    } catch (error) {
      const { code = "unavailable", message } = parseCodedErrorMessage(error);
      // The publisher checks the directory after an ambiguous POST. Report only
      // if that check could not establish an answer, never the initial timeout.
      if (code === PUBLISH_UNCONFIRMED_CODE) {
        reportDesktopFailure("project_publish", "outcome_unknown", error, { outcome: "unknown" });
      } else if (isProgrammingError(error)) {
        reportDesktopFailure("project_publish", "unexpected", error);
      }
      const pages = error as { manageUrl?: unknown; githubNewUrl?: unknown };
      return {
        ok: false,
        code,
        message: message || "Could not publish this project.",
        ...(typeof pages?.manageUrl === "string" ? { manageUrl: pages.manageUrl } : {}),
        ...(typeof pages?.githubNewUrl === "string" ? { githubNewUrl: pages.githubNewUrl } : {}),
        project,
      };
    }
  };
}
