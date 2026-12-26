/**
 * The calls about a project that this computer answers for the account, for a
 * tab bound to DAEX Cloud (`shared/adeCloud/binding.ts`): no computer that has
 * the project is on. The desktop app answers them itself:
 * - the project's Linear and Jira connection, the Linear agent and the
 *   repository's GitHub links (`main/services/integrations/accountProjectConnections.ts`);
 * - the settings that the account keeps for the repository
 *   (`main/services/account/accountProjectSettings.ts`).
 *
 * The panes send what they send to a computer, in the runtime vocabulary.
 * `account_project_settings` is the one domain that no computer has: on a
 * computer those values are part of the project config.
 *
 * DAEX Web has no vault of its own, so it still refuses them.
 */
export type AccountProjectConnectionCall = {
  /** The account project id (`ap_…`), or the repository's address (`repo:<host>/<path>`). */
  projectId: string;
  domain: string;
  action: string;
  args?: unknown;
  arg?: unknown;
};

/** `handled: false`: the vault on this computer has no answer, so the account server is asked. */
export type AccountProjectConnectionAnswer = { handled: true; result: unknown } | { handled: false };

const CALLS: ReadonlySet<string> = new Set([
  "linear_credentials.setToken",
  "linear_credentials.clearToken",
  "linear_oauth.startSession",
  "linear_oauth.getSession",
  "linear_oauth.cancelSession",
  "jira.getConnectionStatus",
  "jira.connect",
  "jira.disconnect",
  "jira.listProjects",
  "linear_agent.getOverview",
  "linear_agent.startInstall",
  "linear_agent.getInstallSession",
  "linear_agent.registerMember",
  "linear_agent.unregisterMember",
  "linear_agent.updateSettings",
  "linear_agent.uninstall",
  "github.detectRepo",
  "github.listRepoAutolinks",
  "github.createRepoAutolink",
  "lane.getNewLaneDefaults",
  "lane.setNewLaneDefaults",
  "lane.setComputerBranchNames",
  "lane.listTemplates",
  "lane.getDefaultTemplate",
  "lane.setDefaultTemplate",
  "account_project_settings.get",
  "account_project_settings.set",
]);

export function isAccountProjectConnectionCall(domain: unknown, action: unknown): boolean {
  return CALLS.has(`${String(domain)}.${String(action)}`);
}
