import type {
  JiraComment,
  JiraConnectArgs,
  JiraConnectionStatus,
  JiraCreateIssueArgs,
  JiraCreateIssueResult,
  JiraCreateMeta,
  JiraIssueDetail,
  JiraIssuePage,
  JiraListIssuesArgs,
  JiraProject,
  JiraTransition,
  JiraUpdateIssueArgs,
  JiraUser,
} from "../../../shared/types/jira";
import { assertComputerTakesChange } from "./connectionWrites";
import type { AdapterInfra, AdeNamespace } from "./types";
import {
  assertWebMachinePinRoutable,
  assertWebRuntimePinRoutable,
  isWebRuntimePinUnroutableError,
  type RuntimePinArg,
} from "./runtimePinGuard";
import { BRAND } from "../../../shared/brand";

const DISCONNECTED_JIRA_STATUS: JiraConnectionStatus = {
  connected: false,
  siteUrl: null,
  email: null,
  account: null,
  error: null,
  checkedAt: null,
};

/** Jira calls use the selected host's machine credential through sync commands. */
export function createJiraNamespace(infra: AdapterInfra): AdeNamespace<"jira"> {
  const { commands } = infra;
  // A read carries a fallback; a mutation has none — its fallback could never
  // be resolved — so the two shapes stay disjoint at the wrapper too.
  const mutation = { idempotent: false } as const;

  async function call<T>(action: string, args: Record<string, unknown>, pin: RuntimePinArg, idempotent: boolean): Promise<T> {
    assertWebRuntimePinRoutable(`jira.${action}`, pin, infra);
    const fallback = () => {
      throw new Error(`Jira action '${action}' is unavailable on the connected ${BRAND.NAME} host.`);
    };
    return idempotent
      ? await commands.call<T>(`jira.${action}`, args, { fallback })
      : await commands.call<T>(`jira.${action}`, args, mutation);
  }

  async function changeConnection(action: "connect" | "disconnect", change: string, args: Record<string, unknown>, pin: RuntimePinArg): Promise<JiraConnectionStatus> {
    assertWebRuntimePinRoutable(`jira.${action}`, pin, infra);
    assertComputerTakesChange(commands, `jira.${action}`, pin, change);
    return await commands.call<JiraConnectionStatus>(`jira.${action}`, args, mutation);
  }

  return {
    getConnectionStatus: async (pin?: RuntimePinArg): Promise<JiraConnectionStatus> => {
      try {
        assertWebMachinePinRoutable("jira.getConnectionStatus", pin, infra.client);
      } catch (error) {
        // Background status reads during a machine switch may carry a stale
        // remote pin. Return disconnected without hitting the wrong machine.
        if (pin?.kind === "remote" && isWebRuntimePinUnroutableError(error)) {
          return { ...DISCONNECTED_JIRA_STATUS };
        }
        throw error;
      }
      return await commands.call("jira.getConnectionStatus", {}, {
        fallback: { ...DISCONNECTED_JIRA_STATUS },
        idempotent: true,
        requireProject: false,
      });
    },
    connect: (args: JiraConnectArgs, pin?: RuntimePinArg) => changeConnection("connect", "Connecting Jira", { ...args }, pin),
    disconnect: (pin?: RuntimePinArg) => changeConnection("disconnect", "Disconnecting Jira", {}, pin),
    listProjects: (args: { query?: string } = {}, pin?: RuntimePinArg) => call<JiraProject[]>("listProjects", args, pin, true),
    listIssues: (args: JiraListIssuesArgs = {}, pin?: RuntimePinArg) => call<JiraIssuePage>("listIssues", args as unknown as Record<string, unknown>, pin, true),
    getIssue: (args: { key: string }, pin?: RuntimePinArg) => call<JiraIssueDetail>("getIssue", args, pin, true),
    listComments: (args: { key: string; cursor: string | null }, pin?: RuntimePinArg) =>
      call<{ comments: JiraComment[]; nextCursor: string | null }>("listComments", args, pin, true),
    addComment: (args: { key: string; body: string }, pin?: RuntimePinArg) => call<JiraComment>("addComment", args, pin, false),
    updateIssue: (args: JiraUpdateIssueArgs, pin?: RuntimePinArg) => call<void>("updateIssue", args as unknown as Record<string, unknown>, pin, false),
    listTransitions: (args: { key: string }, pin?: RuntimePinArg) => call<JiraTransition[]>("listTransitions", args, pin, true),
    transitionIssue: (args: { key: string; transitionId: string }, pin?: RuntimePinArg) => call<void>("transitionIssue", args, pin, false),
    listAssignableUsers: (args: { projectKey?: string; key?: string; query?: string } = {}, pin?: RuntimePinArg) =>
      call<JiraUser[]>("listAssignableUsers", args, pin, true),
    listLabels: (args: { query?: string } = {}, pin?: RuntimePinArg) => call<string[]>("listLabels", args, pin, true),
    getCreateMeta: (args: { projectKey: string }, pin?: RuntimePinArg) => call<JiraCreateMeta>("getCreateMeta", args, pin, true),
    createIssue: (args: JiraCreateIssueArgs, pin?: RuntimePinArg) =>
      call<JiraCreateIssueResult>("createIssue", args as unknown as Record<string, unknown>, pin, false),
  };
}
