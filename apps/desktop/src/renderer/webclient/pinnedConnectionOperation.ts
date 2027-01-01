// Keep the diagnostic local to the rejected Error. Neither the binding nor the
// adapter path should travel with the error or outlive the call.
function operation(path: readonly PropertyKey[]) {
  if (path.length !== 2) return "other";
  const [area, method] = path;
  if (area === "terminal" && method === "list") return "terminal_list";
  if (area === "lanes" && (method === "detachGitHubIssueFromSession" || method === "detachJiraIssueFromSession")) return "issue_detach";
  if (area === "prs" && method === "openInGitHub") return "pr_open";
  if (area === "lanes" && method === "list") return "lane_list";
  if (area === "sessions" && method === "list") return "session_list";
  if (area === "agentChat" && method === "list") return "chat_list";
  if (area === "projectConfig" && method === "get") return "project_config";
  return "other";
}

const operations = new WeakMap<object, ReturnType<typeof operation>>();

export function notePinnedConnectionFailure(error: Error, path: readonly PropertyKey[]): void {
  operations.set(error, operation(path));
}

export function pinnedConnectionOperation(error: unknown) {
  return typeof error === "object" && error !== null ? operations.get(error) : undefined;
}
