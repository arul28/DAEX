import type {
  CopilotGithubAccountsResponse,
  CopilotGithubAccountSummary,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
} from "../../../../account-directory/src/copilotGithub/contract";
import type { WhereScope } from "../whereScope";

export type {
  CopilotGithubAccountsResponse,
  CopilotGithubAccountSummary,
  CopilotGithubSignInReadResponse,
  CopilotGithubSignInStartResponse,
};

export type CopilotMachineAccountsSnapshot = CopilotGithubAccountsResponse & {
  /** Machine-local default `githubUserId` when multiple OAuth accounts are available here; null = first active. */
  defaultGithubUserId: number | null;
  /** Local `copilot login` username from `~/.copilot/config.json`, if present on this machine. */
  localCopilotLogin: string | null;
  /** Local `gh` CLI username from `hosts.yml`, if present on this machine. */
  localGhLogin: string | null;
  /** True when the user is signed into DAEX and the account directory answered. */
  accountReachable: boolean;
  error?: string;
};

export type CopilotAccountsSignInStartArgs = {
  client?: "desktop" | "web" | "ios" | "cli";
  returnTo?: string;
};

export type CopilotAccountsSignInReadArgs = {
  signInId: string;
};

export type CopilotAccountsSetWhereArgs = {
  githubUserId: number;
  where: WhereScope;
};

export type CopilotAccountsRemoveArgs = {
  githubUserId: number;
};

export type CopilotAccountsSetDefaultArgs = {
  githubUserId: number | null;
};
