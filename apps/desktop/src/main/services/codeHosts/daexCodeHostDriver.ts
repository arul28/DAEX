import { canonicalCloneUrl, isDaexHostedRemote, type CodeHostRef } from "../../../shared/codeHost";
import type { CodeHostCredentialAnswer, CodeHostTransportDriver } from "./codeHostRegistry";
import { daexGitTokenRefusal, getDefaultDaexGitTokenClient, type DaexGitTokenClient } from "./daexGitTokenClient";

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
    async getGitCredential(ref: CodeHostRef, scope: "read" | "write"): Promise<CodeHostCredentialAnswer> {
      const client = getClient();
      const slug = ref.stableId;
      if (!client) return { credential: null, refusal: daexGitTokenRefusal("signed_out") };
      if (!slug) return { credential: null, refusal: daexGitTokenRefusal("unknown_project") };
      const answer = await client.requestTokenForSlug(slug, scope);
      if (!answer.ok) return { credential: null, refusal: answer.refusal };
      const scopeUrl = canonicalCloneUrl(ref) ?? `${ref.baseUrl ?? "https://git.ade-app.dev"}/${ref.path}.git`;
      return {
        credential: {
          username: "x",
          password: answer.token.token,
          httpConfigScope: scopeUrl,
          expiresAtMs: answer.token.expiresAtMs,
        },
      };
    },
    invalidateCredential(ref: CodeHostRef, scope?: "read" | "write"): void {
      if (!ref.stableId) return;
      getClient()?.invalidateSlug(ref.stableId, scope);
    },
  };
}
