/**
 * Does a failed MCP tool call say the server wants a sign-in? The MCP
 * `mcp/www_authenticate` challenge in the result's `_meta` (Codex passes it
 * through), an HTTP 401,
 * `invalid_token`, Claude Code's "needs you to sign in again (run /mcp to
 * re-authenticate)", or a server's own "connect your account" (Product Hunt:
 * "Connect your Product Hunt account to use this tool"). Only failures count,
 * so a search result that mentions signing in is not one. A bare "401" (an
 * issue number, a line) is not either. A false match only offers a Sign in
 * that DAEX can do: Settings counts it for a server that publishes one.
 */
const SIGN_IN_TEXT = /\b(?:HTTP|status(?: code)?)"?\s*:?\s*\(?401\b|\bunauthori[sz]ed\b|invalid_token|authentication required|re-?authenticat|sign in again|needs? (?:you to )?sign[ -]?in|connect your [^.\n]{0,80} account|run \/mcp\b/i;

export function isMcpSignInFailure(call: { status?: string; result?: unknown }): boolean {
  const result = call.result;
  const failed = call.status === "failed"
    || (typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true);
  if (!failed) return false;
  const meta = typeof result === "object" && result !== null ? (result as { _meta?: unknown })._meta : null;
  if (typeof meta === "object" && meta !== null && (meta as Record<string, unknown>)["mcp/www_authenticate"] != null) return true;
  let text: string;
  try {
    text = typeof result === "string" ? result : JSON.stringify(result) ?? "";
  } catch {
    return false;
  }
  return SIGN_IN_TEXT.test(text.slice(0, 8_000));
}
