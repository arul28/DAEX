/**
 * Where an integration credential (Linear, Jira, a GitHub token) is kept, as a
 * status can honestly say it.
 *
 * "account" is a promise that the credential reaches this person's other
 * computers. It is only made when it can be kept: the person is signed in to
 * their ADE account, this runtime has a vault, and (for a per-project
 * credential) the project has a remote that names it on every machine.
 */

import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { IntegrationCredentialStorage } from "../../../shared/types/integrationCredentialStorage";
import { readGitOriginUrl } from "../projects/recentProjectSummary";
import { BRAND } from "../../../shared/brand";
import type { RepositoryKeys } from "../../../shared/repositoryAliases";
import { liveAccountProjectsOnThisComputer, repositoryKeysOnThisComputer } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import { parseCodeHostRemote } from "../../../shared/codeHost";
import { accountProjectAtOlderAddress } from "../projects/repoProjectResolver";

export type { IntegrationCredentialStorage };

/**
 * Where a project's credentials sync: its repository's keys for the
 * signed-in account (`repositoryKeys`: saved to the current address, read
 * from every address this computer proved, so a rename keeps the
 * connection and a fork never gets it), or null without a usable remote.
 */
export function projectCredentialAccountKeys(projectRoot: string, accountUserId: string | null): RepositoryKeys | null {
  let own: string | null;
  try {
    own = accountRepoScopeKey(readGitOriginUrl(projectRoot));
  } catch {
    own = null;
  }
  return own ? repositoryKeysOnThisComputer(own, accountUserId) : null;
}

/** An address that names one repository on every computer and on the account server: on GitHub, or hosted by DAEX. */
export function isSharedRepositoryKey(key: string): boolean {
  const host = parseCodeHostRemote(key);
  return host?.repoKey === key && (host.kind === "github" || host.kind === "github_enterprise" || host.kind === "daex");
}

/** Where the connections of an account project sync, for a computer that may have no copy of it. */
export type AccountProjectCredentialKeys = {
  accountUserId: string;
  /** Every address this computer proved, the current one first: saved to, read from and removed at. */
  proved: readonly string[];
  /** The project's other addresses on the account's list: never read, written or removed here. */
  unproved: readonly string[];
  /** The default branch as the account's list has it. */
  defaultBranch: string | null;
};

/**
 * `projectCredentialAccountKeys` with no folder: the project comes from the
 * signed-in account's own list, by its id (`ap_…`) or its address
 * (`repo:<host>/<path>`). Null when the list has no such project, or when its
 * address names no repository that the account shares: a project on one
 * computer only, or an address that another repository has now.
 */
export function accountProjectCredentialKeys(project: string, accountUserId: string | null): AccountProjectCredentialKeys | null {
  const rows = liveAccountProjectsOnThisComputer(accountUserId);
  if (!accountUserId || !rows) return null;
  const given = project.startsWith("repo:") ? parseCodeHostRemote(project) : null;
  const row = rows.find((entry) => entry.id === project)
    ?? rows.find((entry) => entry.repoKey === given?.repoKey && entry.aliases.includes(entry.repoKey))
    ?? accountProjectAtOlderAddress(rows, given);
  // A project keeps its address after GitHub gave that one to another repository, but no longer lists it.
  if (!row || !row.aliases.includes(row.repoKey) || !isSharedRepositoryKey(row.repoKey)) return null;
  const proved = repositoryKeysOnThisComputer(row.repoKey, accountUserId).read;
  return {
    accountUserId,
    proved,
    unproved: row.aliases.filter((alias) => !proved.includes(alias)),
    defaultBranch: row.defaultBranch ?? null,
  };
}

/** `accountProjectCredentialKeys` for a call of a person: it says why there are none. */
export function requireAccountProjectKeys(
  project: string,
  accountUserId: string | null,
  because: { signedOut: string; noRepository: string },
): AccountProjectCredentialKeys {
  if (!accountUserId) throw new AdeExpectedError(because.signedOut, "user");
  const keys = accountProjectCredentialKeys(project, accountUserId);
  if (!keys) throw new AdeExpectedError(because.noRepository, "user");
  return keys;
}

export function describeIntegrationCredentialStorage(args: {
  /** Null for a per-project credential whose project has no usable remote. */
  scope: string | null;
  perProject: boolean;
  signedIn: boolean;
  hasVault: boolean;
}): IntegrationCredentialStorage {
  if (args.perProject && !args.scope) {
    return {
      storage: "device",
      reason: "no_remote",
      // Read on this computer, on another one and on a phone: name no "this computer".
      message: "This project has no Git remote, so this connection stays on one computer.",
    };
  }
  if (!args.signedIn) {
    return {
      storage: "device",
      reason: "signed_out",
      message: `Sign in to your ${BRAND.NAME} account to use this connection on your other computers.`,
    };
  }
  if (!args.hasVault) {
    return {
      storage: "device",
      reason: "vault_unavailable",
      message: `${BRAND.NAME} can't reach your account there, so this connection stays on one computer for now.`,
    };
  }
  return { storage: "account", reason: null, message: null };
}
