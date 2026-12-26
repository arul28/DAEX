/**
 * The Linear and Jira calls that change a project's connection, for a tab
 * bound to DAEX Cloud (`shared/adeCloud/binding.ts`): no computer that has the
 * project is on. The desktop app makes the change in the account vault itself
 * (`main/services/integrations/accountProjectConnections.ts`). The panes send
 * what they send to a computer, in the runtime vocabulary.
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
]);

export function isAccountProjectConnectionCall(domain: unknown, action: unknown): boolean {
  return CALLS.has(`${String(domain)}.${String(action)}`);
}
