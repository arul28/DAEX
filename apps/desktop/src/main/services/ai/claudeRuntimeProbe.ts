import { getErrorMessage } from "../shared/utils";
import { BRAND } from "../../../shared/brand";

export const CLAUDE_RUNTIME_AUTH_ERROR =
  `Claude Code is detected, but ${BRAND.NAME} chat could not authenticate it. Run \`claude auth login\` in a terminal or configure ANTHROPIC_API_KEY, then refresh AI settings.`;
const DEFAULT_RUNTIME_FAILURE =
  `${BRAND.NAME} could not confirm that its Claude Code runtime can start from this app session.`;

function normalizeErrorMessage(error: unknown): string {
  const text = getErrorMessage(error).trim();
  return text.length > 0 ? text : DEFAULT_RUNTIME_FAILURE;
}

function looksLikeClaudeUsageLimitMessage(lower: string): boolean {
  return (
    lower.includes("rate_limit")
    || lower.includes("rate limit")
    || lower.includes("usage limit")
    || lower.includes("hit your limit")
    || lower.includes("extra usage")
    || lower.includes("spending cap")
    || /\b429\b/.test(lower)
  );
}

export function isClaudeRuntimeAuthError(input: unknown): boolean {
  const lower = normalizeErrorMessage(input).toLowerCase();
  // Never misclassify a Claude usage/rate-limit message as a sign-out even if
  // the provider text mentions signing in to manage billing or usage.
  if (looksLikeClaudeUsageLimitMessage(lower) && !lower.includes("401") && !lower.includes("authentication_failed")) {
    return false;
  }
  return (
    lower.includes("not authenticated")
    || lower.includes("not logged in")
    || lower.includes("authentication required")
    || lower.includes("authentication error")
    || lower.includes("authentication_error")
    || lower.includes("login required")
    || lower.includes("sign in")
    || lower.includes("claude auth login")
    || lower.includes("/login")
    || lower.includes("authentication_failed")
    || lower.includes("invalid authentication credentials")
    || lower.includes("invalid api key")
    || lower.includes("api error: 401")
    || lower.includes("status code: 401")
    || lower.includes("status 401")
  );
}
