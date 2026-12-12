import { AdeExpectedError } from "../../../shared/expectedError";
import type { LinearIssueGithubSync } from "../../../shared/types";
import { isRecord } from "../shared/utils";

/**
 * Linear mirrors comments on a GitHub-synced issue to that GitHub issue, where
 * anyone who can read the repository sees them, often the public. Writing one
 * there needs `allowPublic: true` (`--allow-public`), so an agent never posts
 * private notes to a public issue by accident.
 */
export async function assertLinearCommentNotMirrored(
  lookup: () => Promise<LinearIssueGithubSync[]>,
  options: unknown,
): Promise<void> {
  // Opted in: no lookup at all, so a Linear hiccup never blocks the person.
  if (isRecord(options) && options.allowPublic === true) return;
  const synced = await lookup();
  if (!synced.length) return;
  const where = synced.map((sync) => (sync.number != null ? `${sync.repo}#${sync.number}` : sync.repo)).join(", ");
  throw new AdeExpectedError(
    `This Linear issue syncs to GitHub (${where}), so the comment would post there too, visible to anyone who can read that repo. `
      + "Re-run with --allow-public (allowPublic: true) to post anyway.",
    "user",
  );
}
