import type { CodeHostRef } from "../../../shared/codeHost";
import type { CodeHostCredentialAnswer, CodeHostTransportDriver } from "./codeHostRegistry";

export type GithubDriverTokenReader = (context?: { owner?: string | null }) => Promise<string | null | undefined>;

/**
 * GitHub HTTPS transport driver. Wraps the process-wide GitHub transport token
 * reader and scopes its Authorization header strictly to `https://github.com/`.
 */
export function createGithubCodeHostDriver(
  readToken: () => GithubDriverTokenReader | null,
): CodeHostTransportDriver {
  return {
    kind: "github",
    matchesUrl(url: string): boolean {
      try {
        const parsed = new URL(url.trim());
        return parsed.protocol === "https:" && parsed.hostname.toLowerCase() === "github.com";
      } catch {
        return false;
      }
    },
    async getGitCredential(ref: CodeHostRef): Promise<CodeHostCredentialAnswer> {
      const reader = readToken();
      if (!reader) return { credential: null };
      const token = (await reader({ owner: ref.owner }).catch(() => null))?.trim() ?? "";
      if (!token) return { credential: null };
      return {
        credential: {
          username: "x-access-token",
          password: token,
          httpConfigScope: "https://github.com/",
          expiresAtMs: null,
        },
      };
    },
  };
}
