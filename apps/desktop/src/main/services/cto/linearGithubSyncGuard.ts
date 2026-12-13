import { AdeExpectedError } from "../../../shared/expectedError";
import type { LinearIssueGithubSync } from "../../../shared/types";
import { isRecord } from "../shared/utils";

/** `{ allowPublic: true }` from an untyped action caller; anything else is no. */
export function allowPublicFrom(options: unknown): boolean {
  return isRecord(options) && options.allowPublic === true;
}

/** "owner/name#12" for a sync, or a plain phrase when Linear did not name the repo. */
export function linearGithubSyncLabel(sync: LinearIssueGithubSync): string {
  const repo = sync.repo ?? "an unknown GitHub repository";
  return sync.repo && sync.number != null ? `${repo}#${sync.number}` : repo;
}

/**
 * Linear mirrors comments on a GitHub-synced issue to that GitHub issue, where
 * anyone who can read the repository sees them, often the public. Writing one
 * there needs `allowPublic: true` (`--allow-public`), so an agent never posts
 * private notes to a public issue by accident.
 */
export async function assertLinearCommentNotMirrored(
  lookup: () => Promise<LinearIssueGithubSync[]>,
  allowPublic: boolean,
): Promise<void> {
  // Opted in: no lookup at all, so a Linear hiccup never blocks the person.
  if (allowPublic) return;
  const synced = await lookup();
  if (!synced.length) return;
  const where = synced.map(linearGithubSyncLabel).join(", ");
  throw new AdeExpectedError(
    `This Linear issue syncs to GitHub (${where}), so the comment would post there too, visible to anyone who can read that repo. `
      + "Pass --allow-public (allowPublic: true) only if this text is fit for that GitHub issue: no private notes, internal links or customer details.",
    "user",
  );
}
