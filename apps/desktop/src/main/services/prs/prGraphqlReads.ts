import type { GitHubRepoRef } from "../../../shared/types/git";
import type { PrReviewThreadState } from "../../../shared/types/prs";
import { asString } from "../shared/utils";

/**
 * Two pull request reads `prService` makes from GraphQL alone: each review
 * thread's state (REST has none), and the head's checks when REST can't give
 * them. `prService` owns the quota rules around both.
 */

/** A workflow run on the head commit, as GitHub's REST API names its fields. */
export type HeadWorkflowRun = {
  check_suite_id?: unknown;
  workflow_id?: unknown;
  run_number?: unknown;
  event?: unknown;
};

/** What one head's checks are, in the shape GitHub's REST API reports them. */
export type HeadCheckRows = {
  headSha: string;
  baseBranch: string;
  checkRuns: any[];
  statuses: Array<{ context: string; state: string; description: string | null; target_url: string | null; created_at: string | null; updated_at: string | null }>;
  /** Present when the same read already named each check's workflow run. */
  workflowRuns?: HeadWorkflowRun[];
  /** Whether this read saw the pull conflict with its base; null while GitHub works it out. */
  mergeConflicts: boolean | null;
  /** False when a part of the list is missing. */
  complete: boolean;
};

type GraphqlRequest = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

export function createPrGraphqlReads({ graphqlRequest }: { graphqlRequest: GraphqlRequest }) {
  /**
   * Every review thread's state and comment ids, for the PR watch. Without the
   * comment text and reactions it costs a point or two, not fifty.
   */
  const reviewThreadStates = async (repo: GitHubRepoRef, prNumber: number): Promise<PrReviewThreadState[]> => {
    type StateNode = { isResolved?: unknown; isOutdated?: unknown; comments?: { nodes?: Array<{ id?: unknown } | null> | null } | null } | null;
    type StatePage = { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null; nodes?: StateNode[] | null } | null;
    const states: PrReviewThreadState[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const data: { repository?: { pullRequest?: { reviewThreads?: StatePage } | null } | null } = await graphqlRequest(
        `query AdePullRequestReviewThreadStates($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated comments(first: 100) { nodes { id } } }
      }
    }
  }
}`,
        { owner: repo.owner, name: repo.name, number: prNumber, after },
      );
      const threads: StatePage | undefined = data.repository?.pullRequest?.reviewThreads;
      for (const node of threads?.nodes ?? []) {
        states.push({
          isResolved: node?.isResolved === true,
          isOutdated: node?.isOutdated === true,
          commentNodeIds: (node?.comments?.nodes ?? []).map((comment) => asString(comment?.id)).filter(Boolean),
        });
      }
      after = threads?.pageInfo?.hasNextPage ? asString(threads.pageInfo.endCursor) || null : null;
      if (!after) break;
    }
    return states;
  };

  /** The head's checks, in REST's shape so both go through the same reduction. */
  const headCheckRows = async (repo: GitHubRepoRef, prNumber: number): Promise<HeadCheckRows> => {
    type RollupContext = {
      __typename?: unknown;
      databaseId?: unknown; name?: unknown; status?: unknown; conclusion?: unknown; detailsUrl?: unknown; startedAt?: unknown; completedAt?: unknown;
      checkSuite?: {
        databaseId?: unknown;
        app?: { slug?: unknown } | null;
        workflowRun?: { runNumber?: unknown; event?: unknown; workflow?: { databaseId?: unknown } | null } | null;
      } | null;
      context?: unknown; state?: unknown; targetUrl?: unknown; createdAt?: unknown;
    } | null;
    type RollupPage = { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null; nodes?: RollupContext[] | null } | null;
    type RollupCommit = { oid?: unknown; statusCheckRollup?: { contexts?: RollupPage } | null } | null;
    const rows: HeadCheckRows & { workflowRuns: HeadWorkflowRun[] } = {
      headSha: "", baseBranch: "", checkRuns: [], statuses: [], workflowRuns: [], mergeConflicts: null, complete: false,
    };
    let after: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const data: {
        repository?: { pullRequest?: { baseRefName?: unknown; mergeable?: unknown; commits?: { nodes?: Array<{ commit?: RollupCommit } | null> | null } | null } | null } | null;
      } = await graphqlRequest(
        `query AdePullRequestHeadChecks($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      baseRefName
      mergeable
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $after) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    databaseId name status conclusion detailsUrl startedAt completedAt
                    checkSuite { databaseId app { slug } workflowRun { runNumber event workflow { databaseId } } }
                  }
                  ... on StatusContext { context state targetUrl createdAt }
                }
              }
            }
          }
        }
      }
    }
  }
}`,
        { owner: repo.owner, name: repo.name, number: prNumber, after },
      );
      const pull = data.repository?.pullRequest;
      const commit: RollupCommit | undefined = pull?.commits?.nodes?.[0]?.commit;
      const headSha = asString(commit?.oid);
      if (!headSha) throw new Error("GitHub returned no head commit for the pull request.");
      // A push between two pages: rows of two commits must not mix.
      if (rows.headSha && rows.headSha !== headSha) throw new Error("The pull request got a new commit while its checks were read.");
      rows.headSha = headSha;
      rows.baseBranch = asString(pull?.baseRefName);
      rows.mergeConflicts = pull?.mergeable === "CONFLICTING" ? true : pull?.mergeable === "MERGEABLE" ? false : null;
      const contexts: RollupPage | undefined = commit?.statusCheckRollup?.contexts;
      for (const node of contexts?.nodes ?? []) {
        if (node?.__typename === "CheckRun") {
          const suiteId = node.checkSuite?.databaseId;
          rows.checkRuns.push({
            id: node.databaseId,
            name: node.name,
            status: asString(node.status).toLowerCase(),
            conclusion: asString(node.conclusion).toLowerCase() || null,
            details_url: node.detailsUrl,
            started_at: node.startedAt,
            completed_at: node.completedAt,
            app: { slug: node.checkSuite?.app?.slug },
            check_suite: { id: suiteId },
          });
          const run = node.checkSuite?.workflowRun;
          if (run) {
            rows.workflowRuns.push({
              check_suite_id: suiteId,
              workflow_id: run.workflow?.databaseId,
              run_number: run.runNumber,
              event: run.event,
            });
          }
        } else if (node?.__typename === "StatusContext" && asString(node.state) !== "EXPECTED") {
          // "Expected" is a required context nothing reported on; REST has no row for it.
          const at = asString(node.createdAt) || null;
          rows.statuses.push({
            context: asString(node.context),
            state: asString(node.state).toLowerCase(),
            description: null,
            target_url: asString(node.targetUrl) || null,
            created_at: at,
            updated_at: at,
          });
        }
      }
      after = contexts?.pageInfo?.hasNextPage ? asString(contexts.pageInfo.endCursor) || null : null;
      if (!after) {
        rows.complete = true;
        break;
      }
    }
    return rows;
  };

  return { reviewThreadStates, headCheckRows };
}
