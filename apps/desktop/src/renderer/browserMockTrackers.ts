/**
 * The browser preview's Linear and Jira pages (Settings › Integrations): the
 * answers that the account gives with no computer online, and the states that a
 * working connection never shows. Fake data only.
 *
 * `?mockTracker=<state>[,<state>]`:
 * - `off`: not connected yet; the first connect or sign-in connects it;
 * - `renewal`: a saved sign-in that has ended;
 * - `rejected`: a saved key that the service refuses, and refuses again;
 * - `unreadable`: the connection can't be read;
 * - `waiting`: a sign-in in the browser that is never approved;
 * - `long`: a long workspace, repository and project name;
 * - `device`: the connection stays on one computer (the account can't be reached);
 * - `many`: six team keys;
 * - `agent-off` / `agent-member`: the Linear agent is not added yet, for an admin or a member;
 * - `agent-on`: the agent has its rules;
 * - `agent-other`: Linear sends the agent's issues to another DAEX account;
 * - `agent-down` / `agent-signed-out`: the agent service does not answer, or wants an account;
 * - `old-host`: the computer is too old to change a connection from DAEX Web;
 * - `templates`: the project has two lane templates (with no computer online);
 * - `lanes-unreadable`: the account's lane and pull request settings can't be read;
 * - `links-refused`: GitHub shows the repository's links to an admin only.
 */
import { isAdeCloudBinding } from "../shared/adeCloud/binding";
import { BRAND } from "../shared/brand";
import { ADE_UNAVAILABLE, AdeUnavailableError } from "./lib/adeAvailability";
import { isWebClientMode } from "./lib/webClientMode";
import { githubRepoIdentityFromOrigin } from "../shared/accountProject";
import { isDaexHostedRemote } from "../shared/codeHost";
import type { AccountProjectSettingChange, AccountProjectSettingValues } from "../shared/adeCloud/projectSettings";
import type { LaneTemplate, LinearAgentOverview, LinearConnectionStatus, NewLaneDefaultsSnapshot, OpenProjectBinding } from "../shared/types";
import type { JiraConnectionStatus } from "../shared/types/jira";
import type { Ade } from "./browserMockStubs";

// Read at load: the hash route bridge drops the query on its first navigation.
const STATES: Set<string> = (() => {
  try {
    return new Set((new URLSearchParams(window.location.search).get("mockTracker") ?? "").split(",").filter(Boolean));
  } catch {
    return new Set<string>();
  }
})();
const on = (state: string): boolean => STATES.has(state);

const LONG_WORKSPACE = "Northwind Traders Platform Engineering and Developer Experience";
const LONG_REPOSITORY = { owner: "northwind-traders-platform-engineering", name: "developer-experience-internal-tooling-monorepo" };
const ON_ONE_COMPUTER = { storage: "device", reason: "vault_unavailable", message: null } as const;
const IN_ACCOUNT = { storage: "account", reason: null, message: null } as const;

export function applyBrowserMockTrackers(ade: Ade): void {
  const { cto, jira, github, projectConfig, lanes } = ade;
  if (!cto || !github) return;

  const accountValues: AccountProjectSettingValues = { "prs.transcriptGists": null, "prs.pollIntervalSeconds": null, "jira.projectKeys": null };
  projectConfig.getAccountValues = async () => {
    if (on("lanes-unreadable")) throw new Error(`Your ${BRAND.NAME} account did not answer.`);
    return { ...accountValues };
  };
  projectConfig.setAccountValue = async (change: AccountProjectSettingChange) => {
    Object.assign(accountValues, { [change.key]: change.value });
    return { ...accountValues };
  };

  // The new-lane settings as the account answers them: it does not know the main checkout's branch.
  const fromAccount = <A extends unknown[]>(call: (...args: A) => Promise<NewLaneDefaultsSnapshot>) => async (...args: A): Promise<NewLaneDefaultsSnapshot> => {
    const pin = args[args.length - 1] as OpenProjectBinding | null;
    if (!isAdeCloudBinding(pin)) return call(...args);
    if (on("lanes-unreadable")) throw new Error(`Your ${BRAND.NAME} account did not answer.`);
    return { ...(await call(...args)), scope: { kind: "account-repo", repo: pin.gitOriginUrl ?? null } as NewLaneDefaultsSnapshot["scope"], primaryBranch: "" };
  };
  lanes.getNewLaneDefaults = fromAccount(lanes.getNewLaneDefaults);
  lanes.setNewLaneDefaults = fromAccount(lanes.setNewLaneDefaults);
  lanes.setComputerBranchNames = fromAccount(lanes.setComputerBranchNames);
  if (on("templates")) {
    let chosen: string | null = "web";
    const templates: LaneTemplate[] = [{ id: "web", name: "Web app" }, { id: "ios", name: "iPhone app" }];
    lanes.listTemplates = async () => templates;
    lanes.getDefaultTemplate = async () => chosen;
    lanes.setDefaultTemplate = async ({ templateId }) => { chosen = templateId; };
  }

  // As the desktop app answers for a project with no computer online.
  const detectRepo = github.detectRepo;
  github.detectRepo = async (pin: OpenProjectBinding) => {
    const origin = isAdeCloudBinding(pin) ? pin.gitOriginUrl ?? null : null;
    if (origin && isDaexHostedRemote(origin)) return null;
    if (on("long")) return LONG_REPOSITORY;
    return githubRepoIdentityFromOrigin(origin) ?? detectRepo(pin);
  };
  // The web app has only a stand-in for this one.
  if (isWebClientMode()) {
    cto.setLinearToken = Object.assign(async () => { throw new AdeUnavailableError("cto.setLinearToken"); }, { [ADE_UNAVAILABLE]: true });
  }
  if (!STATES.size) return;

  if (on("links-refused")) {
    github.listRepoAutolinks = async () => {
      throw new Error("Only admins of octo/icon-library can see or add its GitHub links.");
    };
  }

  const storage = on("device") ? ON_ONE_COMPUTER : IN_ACCOUNT;
  let linearConnected = !on("off") && !on("renewal") && !on("rejected");
  let jiraConnected = linearConnected;
  const readLinear = cto.getLinearConnectionStatus;
  const linear = async (pin: OpenProjectBinding): Promise<LinearConnectionStatus> => {
    if (on("unreadable")) throw new Error("The computer did not answer in time.");
    const status = { ...(await readLinear(pin)), credentialStorage: storage, ...(on("agent-member") ? { viewerIsAdmin: false } : {}) };
    if (linearConnected) return on("long") ? { ...status, organizationName: LONG_WORKSPACE, viewerName: "Alexandria Montgomery-Featherstonehaugh" } : status;
    const saved = !on("off");
    return {
      ...status,
      tokenStored: saved,
      connected: false,
      viewerName: null,
      organizationName: null,
      organizationUrlKey: null,
      credentialStorage: saved ? storage : null,
      authMode: saved ? (on("renewal") ? "oauth" : "manual") : null,
      message: on("renewal")
        ? "This project's Linear sign-in ended. Sign in with Linear again."
        : on("rejected") ? "Linear rejected the API key. Paste a Linear personal API key from linear.app/settings/api; it should start with lin_api_." : "Linear token not configured.",
    };
  };
  cto.getLinearConnectionStatus = linear;
  if (!isWebClientMode()) cto.setLinearToken = async (_args, pin) => {
    linearConnected = !on("rejected");
    return linear(pin);
  };
  cto.clearLinearToken = async (pin) => {
    if (on("old-host")) throw new Error(`Update ${BRAND.NAME} on Studio Mac to disconnect Linear here.`);
    linearConnected = false;
    STATES.add("off");
    return linear(pin);
  };
  cto.cancelLinearOAuth = async () => ({ status: "expired", error: "The Linear sign-in was cancelled." });
  cto.getLinearOAuthSession = async (_args, pin) => {
    if (on("waiting")) return { status: "pending" };
    linearConnected = true;
    return { status: "completed", connection: await linear(pin) };
  };
  if (on("many")) {
    const projects = ["ADE", "DESIGN", "GROWTH", "INFRA", "MOBILE", "OPS"];
    const readProjects = cto.getLinearProjects;
    cto.getLinearProjects = async (pin) => {
      const [first] = await readProjects(pin);
      return first ? projects.map((teamKey) => ({ ...first, id: `mock-${teamKey}`, name: teamKey, teamKey, teamName: teamKey })) : [];
    };
  }

  const readOverview = cto.getLinearAgentOverview;
  cto.getLinearAgentOverview = async (pin): Promise<LinearAgentOverview> => {
    const overview = await readOverview(pin);
    if (on("agent-down") || on("agent-signed-out")) {
      return { ...overview, available: false, status: null, message: on("agent-down") ? "Linear agent relay request failed (HTTP 502)." : "Sign in to DAEX to use the Linear agent." };
    }
    const status = overview.status && {
      ...overview.status,
      ...(on("long") ? { orgName: LONG_WORKSPACE } : {}),
      ...(on("agent-off") || on("agent-member") ? { installed: false } : {}),
      ...(on("agent-other") ? { me: { ...overview.status.me, routedToOtherAccount: true } } : {}),
    };
    return {
      ...overview,
      status,
      rules: on("agent-on") ? [
        { id: "mock-delegated", name: "Linear agent — delegations", enabled: true, triggerTypes: ["linear.agent_delegated"], modelId: "anthropic/claude-opus-5-6", laneMode: "create" },
        { id: "mock-mentioned", name: "Linear agent — mentions", enabled: true, triggerTypes: ["linear.agent_mentioned"], modelId: "anthropic/claude-opus-5-6", laneMode: "reuse" },
      ] : [],
    };
  };

  const readJira = jira.getConnectionStatus;
  const jiraStatus = async (pin: OpenProjectBinding | null | undefined): Promise<JiraConnectionStatus> => {
    if (on("unreadable")) throw new Error("The computer did not answer in time.");
    const status = { ...(await readJira(pin)), credentialStorage: storage };
    if (jiraConnected) return on("long") ? { ...status, siteUrl: "https://northwind-traders-platform-engineering.atlassian.net" } : status;
    if (on("off")) return { connected: false, siteUrl: null, email: null, account: null, error: null, checkedAt: null };
    return {
      ...status,
      connected: false,
      account: null,
      error: { reason: "unauthenticated", message: "Create a new token at Atlassian and connect again." },
    };
  };
  jira.getConnectionStatus = jiraStatus;
  jira.connect = async (_args, pin) => {
    if (on("old-host")) throw new Error(`Update ${BRAND.NAME} on Studio Mac to connect Jira here.`);
    jiraConnected = !on("rejected");
    return jiraStatus(pin);
  };
  jira.disconnect = async (pin) => {
    if (on("old-host")) throw new Error(`Update ${BRAND.NAME} on Studio Mac to disconnect Jira here.`);
    jiraConnected = false;
    STATES.add("off");
    return jiraStatus(pin);
  };
}
