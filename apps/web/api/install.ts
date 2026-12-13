/**
 * Worker handler behind /install.sh and /install.ps1 — the two
 * URLs printed in the install dialog's one-liners:
 *
 *   curl -fsSL https://daex.dev/install.sh | sh
 *   irm https://daex.dev/install.ps1 | iex
 *
 * Both scripts are stable-named release assets, so this never needs the GitHub
 * API — it hands back a 302 to the latest/download URL. `curl -L` follows it
 * and `irm` follows redirects by default, and because the browser/CLI resolves
 * the final hop itself, GitHub supplies the Content-Type. Nothing here proxies
 * script bytes, so a compromised function cannot rewrite what people pipe into
 * a shell.
 */
import {
  fallbackRedirect,
  installScript,
  resolveStableRedirect,
  SCRIPT_CACHE_CONTROL,
  sendRedirect,
} from "./releaseAssets.ts";

export default function install(script: string | undefined): Response {
  const entry = installScript(script);
  const redirect = entry ? resolveStableRedirect(entry.asset, SCRIPT_CACHE_CONTROL) : fallbackRedirect();
  return sendRedirect(redirect.location, redirect.cacheControl);
}
