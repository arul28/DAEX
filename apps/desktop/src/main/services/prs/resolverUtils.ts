// ---------------------------------------------------------------------------
// Admin-merge gate detection — shared by the manual merge path (`prService`).
// A branch-protection / base-branch-policy block on an otherwise-ready PR is
// the only thing `gh pr merge --admin` is allowed to bypass.
// ---------------------------------------------------------------------------

function looksLikeBranchPolicyBlock(error: string): boolean {
  return /base branch policy|branch protection|protected branch|protected ref|required status|required check|required review|review is required|review required|code owner|codeowner|repository rule|rule violation|must be up to date|out of date|conversations?(?: on code)? must be resolved|verified signatures?|linear history|merge queue|pull request is not mergeable/i.test(error);
}

/**
 * GitHub's refusal when the `sha` / `--match-head-commit` guard no longer
 * matches the PR head. Matches GitHub's text, not the status: GitHub also
 * answers 409 for other refusals, such as a merge already in progress.
 */
export function isHeadModifiedMergeError(rawMsg: string): boolean {
  return /head branch was modified/i.test(rawMsg);
}

/**
 * True when GitHub gave a specific reason alongside HTTP 405 (e.g. disallowed
 * merge method, repository ruleset violations, merge queue required, missing
 * approvals/checks) rather than a bare "405 Method Not Allowed".
 */
function hasSpecific405Reason(rawMsg: string): boolean {
  const stripped = rawMsg
    .replace(/GitHub API request failed\s*\(HTTP\s*405\)\s*:?/gi, "")
    .replace(/\b405\b/g, "")
    .replace(/Method Not Allowed/gi, "")
    .replace(/Pull Request is not mergeable\.?/gi, "")
    .replace(/[\s:\-–—.()]+/g, "")
    .trim();
  return stripped.length > 0;
}

/** Turn a GitHub merge error into a message a user can act on. */
export function formatMergeError(
  rawMsg: string,
  expectedHeadSha?: string | null,
  httpStatus?: number | null,
): string {
  if (rawMsg.includes("Resource not accessible by personal access token")) {
    return "GitHub auth lacks permission to merge PRs. For gh auth or classic PATs, enable the repo scope. For fine-grained PATs, enable Contents: write and Pull requests: write.";
  }
  if (rawMsg.includes("Resource not accessible by integration")) {
    return "The GitHub App lacks permission to merge this PR (or bypass branch rules). Approve the App's permissions on GitHub, or sign in with GitHub CLI / a PAT.";
  }
  if (httpStatus === 405 || rawMsg.includes("405") || rawMsg.includes("Method Not Allowed")) {
    if (hasSpecific405Reason(rawMsg)) {
      return rawMsg;
    }
    return "PR cannot be merged — branch protection or repository rules may require status checks, reviews, or an up-to-date branch first.";
  }
  // A 409 from the merge API with an explicit `sha` we supplied means the
  // head advanced since the user loaded the PR (`Head branch was modified`).
  // Distinguish it from a generic conflict.
  if (expectedHeadSha && isHeadModifiedMergeError(rawMsg)) {
    return "New commits landed on the PR after you loaded it. Nothing was merged — review them and merge again.";
  }
  if (httpStatus === 409 || /\b409\b/.test(rawMsg) || rawMsg.includes("Conflict")) {
    return "PR has merge conflicts. Rebase or resolve conflicts before merging.";
  }
  return rawMsg;
}

export function shouldAttemptAdminMergeForRestError(
  error: string,
  opts: { allowForceMerge?: boolean; ignoreReview?: boolean } = {},
): boolean {
  if (!looksLikeBranchPolicyBlock(error)) return false;
  if (opts.allowForceMerge) return true;
  return !opts.ignoreReview;
}
