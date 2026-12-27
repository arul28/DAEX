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

  async function read<T>(action: string, args: object, pin: RuntimePinArg): Promise<T> {
    assertWebRuntimePinRoutable(`jira.${action}`, pin, infra);
    const fallback = () => {
      throw new Error(`Jira action '${action}' is unavailable on the connected ${BRAND.NAME} host.`);
    };
    return await commands.call<T>(`jira.${action}`, { ...args }, { fallback });
  }

  /** `name` starts the sentence of a refusal: "Connecting Jira". */
  async function change<T>(action: string, name: string, args: object, pin: RuntimePinArg): Promise<T> {
    assertWebRuntimePinRoutable(`jira.${action}`, pin, infra);
    assertComputerTakesChange(commands, `jira.${action}`, pin, name);
    return await commands.call<T>(`jira.${action}`, { ...args }, { idempotent: false });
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
    connect: (args: JiraConnectArgs, pin?: RuntimePinArg) => change<JiraConnectionStatus>("connect", "Connecting Jira", args, pin),
    disconnect: (pin?: RuntimePinArg) => change<JiraConnectionStatus>("disconnect", "Disconnecting Jira", {}, pin),
    listProjects: (args: { query?: string } = {}, pin?: RuntimePinArg) => read<JiraProject[]>("listProjects", args, pin),
    listIssues: (args: JiraListIssuesArgs = {}, pin?: RuntimePinArg) => read<JiraIssuePage>("listIssues", args, pin),
    getIssue: (args: { key: string }, pin?: RuntimePinArg) => read<JiraIssueDetail>("getIssue", args, pin),
    listComments: (args: { key: string; cursor: string | null }, pin?: RuntimePinArg) =>
      read<{ comments: JiraComment[]; nextCursor: string | null }>("listComments", args, pin),
    addComment: (args: { key: string; body: string }, pin?: RuntimePinArg) => change<JiraComment>("addComment", "Commenting on a Jira issue", args, pin),
    updateIssue: (args: JiraUpdateIssueArgs, pin?: RuntimePinArg) => change<void>("updateIssue", "Changing a Jira issue", args, pin),
    listTransitions: (args: { key: string }, pin?: RuntimePinArg) => read<JiraTransition[]>("listTransitions", args, pin),
    transitionIssue: (args: { key: string; transitionId: string }, pin?: RuntimePinArg) => change<void>("transitionIssue", "Changing a Jira issue", args, pin),
    listAssignableUsers: (args: { projectKey?: string; key?: string; query?: string } = {}, pin?: RuntimePinArg) =>
      read<JiraUser[]>("listAssignableUsers", args, pin),
    listLabels: (args: { query?: string } = {}, pin?: RuntimePinArg) => read<string[]>("listLabels", args, pin),
    getCreateMeta: (args: { projectKey: string }, pin?: RuntimePinArg) => read<JiraCreateMeta>("getCreateMeta", args, pin),
    createIssue: (args: JiraCreateIssueArgs, pin?: RuntimePinArg) =>
      change<JiraCreateIssueResult>("createIssue", "Creating a Jira issue", args, pin),
  };
}
