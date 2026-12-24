import { parseCodeHostRemote } from "../../../shared/codeHost";
import { daexRepoIdentityFromOrigin } from "../../../shared/accountProject";
import { codedError } from "../../../shared/codedError";
import { assertGithubRepositoryOwner } from "../../../shared/githubApiPath";
import type { GitHubStatus, PublishProjectInput, PublishProjectResult } from "../../../shared/types";
import { runGit } from "../git/git";
import { GIT_ENGLISH_MESSAGES_ENV } from "../git/gitReadEnv";
import { withProjectMutationLock } from "../git/projectMutationLock";
import { prepareHostedOriginSwitch } from "../projects/publishedOrigin";
import { GITHUB_CLI_SIGN_IN_REQUIRED, GITHUB_NOT_CONNECTED_MESSAGE } from "./githubConnectMode";
import { gitSaysNoOrigin } from "./gitConfigOrigin";
import { checkPublishHistory, publishProjectRefs } from "./publishProjectRefs";

type Repository = {
  owner: string;
  name: string;
  fullName: string;
  repoId?: number | null;
  htmlUrl: string;
  cloneUrl: string;
  isPrivate: boolean;
};
type Auth = { source: GitHubStatus["authSource"]; token: string | null };
type PublishDeps = Omit<Parameters<typeof publishProjectRefs>[0], "origin" | "accountProjectId" | "target"> & {
  resolveAccountProjectId?: ((slug?: string | null) => Promise<string | null> | string | null) | null;
  readCredentialInventory(): Promise<{ candidates: readonly { source: string }[] }>;
  readAuthToken(operation: "read" | "repo-create", owner?: string | null): Promise<Auth>;
  validateLogin(token: string, source: Auth["source"]): Promise<string | null | undefined>;
  cliOnly(): boolean;
  diagnoseAccountAppRepoCreateError(owner: string | null, name: string): Promise<Error>;
  getRepository(owner: string, name: string): Promise<Repository>;
  createRepository(input: Omit<PublishProjectInput, "owner"> & { owner: string | null }): Promise<Repository>;
  invalidateStatusCache(): void;
  notify(result: PublishProjectResult): void;
};

export function publishProjectToGithub(deps: PublishDeps, args: PublishProjectInput): Promise<PublishProjectResult> {
  const { projectRoot, logger } = deps;
  return withProjectMutationLock(projectRoot, async () => {
    const requestedOwner = args.owner?.trim() || null;
    const inventory = await deps.readCredentialInventory();
    const isApp = (candidate: { source: string }) => candidate.source === "account_app" || candidate.source === "app";
    const readAuth = inventory.candidates.some(isApp) ? await deps.readAuthToken("read").catch(() => {
      logger.warn("github.publish.read_auth_failed", {});
      return null;
    }) : null;
    const login = async (auth: Auth | null) => auth?.token
      ? await deps.validateLogin(auth.token, auth.source).catch(() => {
        logger.warn("github.publish.validate_login_failed", {});
        return null;
      }) ?? null : null;
    const targetOwner = requestedOwner ?? await login(readAuth);
    const auth = await deps.readAuthToken("repo-create", targetOwner);
    let created: Repository | null = null;
    if (!auth.token) {
      if (!readAuth?.token || !isApp(readAuth)) {
        throw codedError(deps.cliOnly() ? GITHUB_CLI_SIGN_IN_REQUIRED : GITHUB_NOT_CONNECTED_MESSAGE, "github_not_connected");
      }
      created = targetOwner ? await deps.getRepository(targetOwner, args.name).catch(() => {
        logger.warn("github.publish.existing_repo_lookup_failed", {});
        return null;
      }) : null;
      if (!created || created.isPrivate !== args.isPrivate) throw await deps.diagnoseAccountAppRepoCreateError(targetOwner, args.name);
    }

    const remote = await runGit(["remote", "get-url", "origin"], { cwd: projectRoot, timeoutMs: 8_000, env: GIT_ENGLISH_MESSAGES_ENV });
    // Only Git's own "no origin" may lead to a new repository. This reads the
    // same repository as the commands below.
    if (remote.timedOut || remote.stdoutTruncated || (remote.exitCode !== 0 && !gitSaysNoOrigin(remote, projectRoot))) {
      throw new Error("Could not inspect origin.");
    }
    const originUrl = remote.exitCode === 0 ? remote.stdout.trim() : "";
    const origin = parseCodeHostRemote(originUrl);
    if (originUrl && origin?.kind !== "daex") {
      throw codedError("This project already has a GitHub remote named 'origin'.", "remote_already_exists");
    }
    const slug = origin?.kind === "daex" ? origin.stableId : null;
    const accountProjectId = (await deps.resolveAccountProjectId?.(slug))?.trim() || null;
    if (origin?.kind === "daex" && !accountProjectId) throw new Error("Refresh the DAEX project before publishing.");
    if (origin?.kind === "daex" || !args.isPrivate) await checkPublishHistory(projectRoot, args.isPrivate);
    // The switch is checked first, then the repository is created.
    const hostedCloneUrl = origin?.kind === "daex" ? daexRepoIdentityFromOrigin(origin.repoKey)?.cloneUrl : null;
    if (hostedCloneUrl) await prepareHostedOriginSwitch(projectRoot, hostedCloneUrl);

    if (!created) {
      try {
        created = await deps.createRepository({ ...args, owner: requestedOwner });
      } catch (error) {
        if (!/already exists/i.test(error instanceof Error ? error.message : String(error))) throw error;
        const owner = targetOwner ?? await login(auth);
        if (!owner) throw error;
        created = await deps.getRepository(owner, args.name);
        if (created.isPrivate !== args.isPrivate) {
          throw codedError("A GitHub repo named '" + owner + "/" + args.name + "' already exists and is "
            + (created.isPrivate ? "private" : "public") + ". Pick a different name.", "repo_name_taken");
        }
      }
    }
    assertGithubRepositoryOwner(requestedOwner, created);
    const transfer = await publishProjectRefs({ ...deps, origin, accountProjectId, target: created });
    deps.invalidateStatusCache();
    const result: PublishProjectResult = {
      ...transfer, owner: created.owner, name: created.name, fullName: created.fullName,
      ...(created.repoId != null ? { repoId: created.repoId } : {}),
      htmlUrl: created.htmlUrl, isPrivate: created.isPrivate,
    };
    try {
      deps.notify(result);
    } catch {
      logger.warn("github.publish.listener_failed", {});
    }
    return result;
  });
}
