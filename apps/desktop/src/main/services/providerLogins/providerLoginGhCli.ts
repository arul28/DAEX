import fs from "node:fs";
import { BRAND } from "../../../shared/brand";
import type { ProviderLoginGhCliStatus } from "../../../shared/types/providerLogins";
import { ghHostsFiles } from "../shared/providerConfigHomes";
import type { SyncShared } from "./providerLoginSyncShared";

/** The github.com entry of `hosts.yml`: the active user, and the token when gh keeps it in the file. */
export function readGhHostsGithubCom(raw: string | null): { user: string | null; token: string | null } {
  if (!raw) return { user: null, token: null };
  let inGithub = false;
  let indent: number | null = null;
  let user: string | null = null;
  let token: string | null = null;
  const value = (text: string) => text.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "").trim() || null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^\S/.test(line)) {
      inGithub = /^["']?github\.com["']?\s*:\s*$/.test(line.trim());
      indent = null;
      continue;
    }
    if (!inGithub) continue;
    const lead = line.length - line.trimStart().length;
    indent ??= lead;
    // Only the host's own fields: `users:` lists every account gh knows, the active one is `user`.
    if (lead !== indent) continue;
    const match = /^\s+(user|oauth_token)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === "user") user = value(match[2]!);
    else token = value(match[2]!);
  }
  return { user, token };
}

/** Copilot's local GitHub CLI status, read from hosts.yml without starting gh or opening the keychain. */
export function createGhCliStatus({ deps, ctx }: SyncShared) {
  let lastGhHostsReadCode: string | null = null;

  return async function ghCliStatus(): Promise<ProviderLoginGhCliStatus | null> {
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
  };
}
