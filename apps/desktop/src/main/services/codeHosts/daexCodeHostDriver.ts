import { BRAND } from "../../../shared/brand";
import { canonicalCloneUrl, isDaexHostedRemote, type CodeHostRef } from "../../../shared/codeHost";
import type { CodeHostGitCredential, CodeHostTransportDriver } from "./codeHostRegistry";
import { getDefaultDaexGitTokenClient, type DaexGitTokenClient } from "./daexGitTokenClient";

/**
 * DAEX-hosted Cloudflare Artifacts Git proxy transport driver (`https://git.ade-app.dev/p/<slug>.git`).
 *
 * Uses short-lived (1-hour) in-memory `daex_git_v1_` tokens scoped strictly to
 * one project URL prefix so credentials are never written to disk or sent to
 * any other host or repository.
 */
export function createDaexCodeHostDriver(
  getClient: () => DaexGitTokenClient | null = getDefaultDaexGitTokenClient,
): CodeHostTransportDriver {
  return {
    kind: "daex",
    matchesUrl(url: string): boolean {
      try {
        const parsed = new URL(url.trim());
        if (parsed.protocol !== "https:") return false;
        return isDaexHostedRemote(url);
      } catch {
        return false;
      }
    },
    async getGitCredential(ref: CodeHostRef, scope: "read" | "write"): Promise<CodeHostGitCredential | null> {
      const client = getClient();
      const slug = ref.stableId;
      if (!client || !slug) return null;
      const result = await client.getTokenForSlug(slug, scope);
      if (!result) return null;
      const scopeUrl = canonicalCloneUrl(ref) ?? `${ref.baseUrl ?? "https://git.ade-app.dev"}/${ref.path}.git`;
      return {
        username: "x",
        password: result.token,
        httpConfigScope: scopeUrl,
        authScheme: "basic",
        expiresAtMs: result.expiresAtMs,
      };
    },
    invalidateCredential(ref: CodeHostRef, scope?: "read" | "write"): void {
      if (!ref.stableId) return;
      getClient()?.invalidateSlug(ref.stableId, scope);
    },
    async describeMissingCredential(): Promise<string | null> {
      return `Sign in to ${BRAND.NAME} to sync this project.`;
    },
  };
}
