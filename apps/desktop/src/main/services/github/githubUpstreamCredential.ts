import { randomUUID } from "node:crypto";
import { CLOUD_PATHS } from "../../../../../account-directory/src/cloud/contract";
import { resolveTrustedAccountDirectoryBaseUrl } from "../../../shared/accountDirectory";
import { createAccountAppTokenClient, type AccountAppTokenStore } from "../../../shared/github/accountAppTokenClient";
import type { GitHubRepoRef } from "../../../shared/types";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";

/**
 * The person's GitHub sign-in for DAEX Upstream, on a DAEX Cloud computer.
 *
 * A pull request to a project comes from the person's own GitHub account.
 * Most accounts keep a `gh` login or a token that does this. For one that
 * keeps neither, the account server holds a small sign-in for Upstream, and
 * answers only for a project the account has a task in. A caller asks here
 * last, after every other login.
 *
 * The token stays in memory. It is asked for again every ten minutes while it
 * is in use, so a person who disconnects and connects another account does not
 * wait for the old token to end.
 */

const MAX_HOLD_MS = 10 * 60_000;
/** A person connects again in the middle of a chat, and the next push must work. */
const RETRY_ENDED_MS = 2 * 60_000;
const HOLDER_ID = `upstream-${process.pid}-${randomUUID()}`;

/** One answer per project in this process, whichever service asked. */
const answers = new Map<string, string>();
const storeFor = (repo: string): AccountAppTokenStore => ({
  read: () => answers.get(repo) ?? null,
  update: (mutator) => {
    const next = mutator(answers.get(repo) ?? null);
    if (next === null) answers.delete(repo);
    else if (next !== undefined) answers.set(repo, next);
  },
  identity: () => `upstream-github:${repo}`,
});

/** The longest a token waits until the commits name its person. */
const NAMED_WAIT_MS = 5_000;
let onConnected: (() => Promise<unknown>) | null = null;
let announced: string | null = null;
let named: Promise<unknown> = Promise.resolve();
/** The brain names the person in commits once this computer works as their GitHub, and again when they change it. */
export function onUpstreamGithubConnected(listener: () => Promise<unknown>): void {
  onConnected = listener;
}

export function createGithubUpstreamCredential(deps: {
  readRepo: () => Promise<GitHubRepoRef | null>;
  getAccountAccessToken?: ((options?: { forceRefresh?: boolean }) => Promise<string | null>) | null;
  getAccountUserId?: (() => string | null) | null;
  getAccountDirectoryBaseUrl?: (() => string | null | undefined) | null;
  fetchImpl?: typeof fetch;
  logger: { warn(message: string, meta?: Record<string, unknown>): void };
}) {
  const { getAccountAccessToken, getAccountUserId, getAccountDirectoryBaseUrl } = deps;
  const account = isAdeCloudComputer() && getAccountAccessToken && getAccountUserId && getAccountDirectoryBaseUrl
    ? { getAccountAccessToken, getAccountUserId, getAccountDirectoryBaseUrl }
    : null;
  let current: { repo: string; client: ReturnType<typeof createAccountAppTokenClient> } | null = null;

  const clientFor = (from: NonNullable<typeof account>, repo: string) => {
    if (current?.repo === repo) return current.client;
    const client = createAccountAppTokenClient({
      fetchImpl: deps.fetchImpl,
      getAccountAccessToken: (options) => from.getAccountAccessToken(options),
      getAccountUserId: () => from.getAccountUserId(),
      getDirectoryBaseUrl: () => {
        try {
          return resolveTrustedAccountDirectoryBaseUrl(from.getAccountDirectoryBaseUrl() ?? null);
        } catch {
          return null;
        }
      },
      store: storeFor(repo),
      holderId: HOLDER_ID,
      clientKind: "cli",
      tokenRoute: { path: CLOUD_PATHS.upstreamGithubToken, body: { repo }, maxHoldMs: MAX_HOLD_MS, retryEndedMs: RETRY_ENDED_MS },
      logger: { warn: (event, data) => deps.logger.warn(event, data) },
    });
    current = { repo, client };
    return client;
  };

  /** The token for this project, or null. `rejected`: GitHub refused this one. Never throws. */
  const readToken = async (rejected?: string): Promise<string | null> => {
    if (!account) return null;
    try {
      const repo = await deps.readRepo();
      if (!repo) return null;
      const answer = await clientFor(account, `${repo.owner}/${repo.name}`.toLowerCase()).getToken(rejected ? { afterRejected: rejected } : {});
      if (!answer.ok) return null;
      if (answer.token !== announced) {
        announced = answer.token;
        named = Promise.race([
          onConnected?.().catch(() => null),
          new Promise((done) => setTimeout(done, NAMED_WAIT_MS).unref()),
        ]);
      }
      await named;
      return answer.token;
    } catch (error) {
      deps.logger.warn("github.upstream_token_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  return {
    enabled: account !== null,
    readToken,
    /** The token of the last read, with no request. */
    peekToken: (): string | null => current?.client.peek().usableToken ?? null,
  };
}
