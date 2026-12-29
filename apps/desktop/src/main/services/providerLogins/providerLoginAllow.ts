import fs from "node:fs";
import { BRAND } from "../../../shared/brand";
import { ANTIGRAVITY_LOGIN_CARRY_RETIRED } from "../../../shared/cloudSignIns";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { ProviderLoginGhCliStatus, ProviderLoginProvider, ProviderLoginStatus } from "../../../shared/types/providerLogins";
import { invalidateAntigravityAuthCache } from "../ai/antigravityAuth";
import { ghHostsFiles } from "../shared/providerConfigHomes";
import { readGhHostsGithubCom } from "./providerLoginGhCli";
import type { AntigravityKeychainSlot } from "./providerLoginKeychain";
import type { SyncShared } from "./providerLoginSyncShared";

export function createAllow(s: SyncShared) {
  const { deps, ctx } = s;

  /** Older clients still call this action. Never request the secret, even with permission. */
  async function allowKeychain(_args: { provider: ProviderLoginProvider; slot?: AntigravityKeychainSlot | null }): Promise<ProviderLoginStatus> {
    throw new AdeExpectedError(ANTIGRAVITY_LOGIN_CARRY_RETIRED, "user");
  }

  // Compatibility with callers that used the account copy as an identity hint.
  function antigravityAllowedAccount(): { email: string; allowedAt: number } | null {
    return null;
  }

  async function onLocalSignIn(provider: ProviderLoginProvider): Promise<void> {
    if (provider === "antigravity") invalidateAntigravityAuthCache();
  }

  /**
   * This computer's GitHub CLI login, which Copilot signs in with here: from
   * hosts.yml only (a file read, no process, no keychain).
   */
  let lastGhHostsReadCode: string | null = null;

  async function ghCliStatus(): Promise<ProviderLoginGhCliStatus | null> {
    if (deps.cloudComputer || deps.staticOff) return null;
    const candidates = ghHostsFiles({ env: ctx.env, homeDir: ctx.homeDir, platform: ctx.platform });
    const hostsPath = candidates.find((file) => fs.existsSync(file)) ?? candidates[0]!;
    let raw: string | null = null;
    let readFailed = false;
    try {
      raw = await fs.promises.readFile(hostsPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? null;
      // No hosts.yml: gh is not signed in here. Any other error is not "signed out".
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        readFailed = true;
        // Once per error, not on every status read.
        if (code !== lastGhHostsReadCode) deps.logger.warn("provider_login.gh_hosts_read_failed", { code });
        lastGhHostsReadCode = code;
      }
    }
    if (!readFailed) lastGhHostsReadCode = null;
    const host = readGhHostsGithubCom(raw);
    return {
      present: Boolean(host.user || host.token),
      user: host.user,
      ...(readFailed ? { readFailed: true, lastError: `${BRAND.NAME} couldn't read the GitHub CLI login file on this computer.` } : {}),
    };
  }

  return { allowKeychain, antigravityAllowedAccount, onLocalSignIn, ghCliStatus };
}
