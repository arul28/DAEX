import { isDaexAppAuthor } from "../prBotIdentity";
import { GITHUB_APP_SLUGS } from "../github/githubAppIdentity";
import { VERIFY_CHECK_NAME, parseVerifyMarkerFromComment, type VerifyMarker } from "./verifyGithubFormat";

/**
 * What of a pull request is DAEX Verify's own. Anyone can type a marker into a comment and any app
 * can name its check "DAEX Verify", so each answer starts with who wrote it.
 */

/** The marker of a comment that DAEX's GitHub App wrote, else null. `authorIsBot`: GitHub's own flag, never a guess from the login. */
export function trustedVerifyMarker(comment: { author: string | null | undefined; authorIsBot?: boolean | null; body: string | null | undefined }): VerifyMarker | null {
  return isDaexAppAuthor(comment.author, comment.authorIsBot) ? parseVerifyMarkerFromComment(comment.body) : null;
}

/** GitHub says which app made a check run, so its slug is enough. */
export function isVerifyCheck(check: { name: string; appSlug?: string | null }): boolean {
  return check.name === VERIFY_CHECK_NAME && GITHUB_APP_SLUGS.includes(check.appSlug ?? "");
}
