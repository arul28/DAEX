import { BRAND } from "../../../shared/brand";
import type { CodeHostRef } from "../../../shared/codeHost";
import type { CodeHostGitCredential, CodeHostTransportDriver } from "./codeHostRegistry";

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
    async getGitCredential(ref: CodeHostRef): Promise<CodeHostGitCredential | null> {
      const reader = readToken();
      if (!reader) return null;
      const token = (await reader({ owner: ref.owner }).catch(() => null))?.trim() ?? "";
      if (!token) return null;
      return {
        username: "x-access-token",
        password: token,
        httpConfigScope: "https://github.com/",
        authScheme: "basic",
        expiresAtMs: null,
      };
    },
    async describeMissingCredential(): Promise<string | null> {
      return `Connect GitHub in ${BRAND.NAME} Settings > Integrations > GitHub to authenticate Git operations.`;
    },
  };
}
