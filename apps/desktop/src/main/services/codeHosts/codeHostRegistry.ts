import { parseCodeHostRemote, type CodeHostRef } from "../../../shared/codeHost";
import { GIT_HEADLESS_PROMPT_ENV } from "../git/gitReadEnv";

/**
 * Process-local transport driver registry for Git HTTPS authentication.
 *
 * Keeps host-specific credential lookup isolated per code host (`github`,
 * `daex`) so GitHub tokens are never sent to DAEX hosts and DAEX tokens are
 * never sent to GitHub.
 */

export type CodeHostGitCredential = {
  username: string;
  password: string;
  /** Exact URL prefix for `http.<prefix>.extraheader` (e.g. "https://github.com/" or "https://git.ade-app.dev/p/<slug>.git"). */
  httpConfigScope: string;
  authScheme: "basic" | "bearer";
  expiresAtMs: number | null;
};

export interface CodeHostTransportDriver {
  readonly kind: "github" | "daex";
  matchesUrl(url: string): boolean;
  getGitCredential(ref: CodeHostRef, scope: "read" | "write"): Promise<CodeHostGitCredential | null>;
  invalidateCredential?(ref: CodeHostRef, scope?: "read" | "write"): void;
  describeMissingCredential(ref: CodeHostRef): Promise<string | null>;
}

/**
 * Build an env-only Git config block (`GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*`)
 * that attaches the credential strictly to its `httpConfigScope` (and for `.git`
 * scopes, also the matching extensionless path so both `/p/<slug>` and
 * `/p/<slug>.git` authenticate cleanly). Never writes to disk or argv.
 */
export function codeHostCredentialGitEnv(credential: CodeHostGitCredential): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...GIT_HEADLESS_PROMPT_ENV, GCM_INTERACTIVE: "Never" };
  const password = credential.password.trim();
  if (!password) return env;

  const authValue = credential.authScheme === "bearer"
    ? `Bearer ${password}`
    : `basic ${Buffer.from(`${credential.username}:${password}`, "utf8").toString("base64")}`;

  const scopes = [credential.httpConfigScope];
  if (credential.httpConfigScope.endsWith(".git")) {
    scopes.push(credential.httpConfigScope.slice(0, -4));
  }

  let index = 0;
  for (const scope of scopes) {
    const key = `http.${scope}.extraheader`;
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = "";
    index += 1;
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = `AUTHORIZATION: ${authValue}`;
    index += 1;
  }
  env.GIT_CONFIG_COUNT = String(index);
  return env;
}

export class CodeHostRegistry {
  private readonly drivers = new Map<"github" | "daex", CodeHostTransportDriver>();

  register(driver: CodeHostTransportDriver): void {
    this.drivers.set(driver.kind, driver);
  }

  getDriver(kind: "github" | "daex"): CodeHostTransportDriver | null {
    return this.drivers.get(kind) ?? null;
  }

  resolveForUrl(
    url: string | null | undefined,
    extraDaexHosts?: readonly string[],
  ): { driver: CodeHostTransportDriver; ref: CodeHostRef } | null {
    const trimmed = typeof url === "string" ? url.trim() : "";
    if (!trimmed) return null;
    const ref = parseCodeHostRemote(trimmed, extraDaexHosts);
    if (!ref) return null;
    for (const driver of this.drivers.values()) {
      if (driver.matchesUrl(trimmed)) {
        return { driver, ref };
      }
    }
    return null;
  }
}

export const codeHostRegistry = new CodeHostRegistry();
