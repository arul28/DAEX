// cd apps/ade-cli && npx tsx ../../scripts/perf/ui/linear-fake-brain.mts [--port 4599]
// The brain side of linear-pane.mjs: DAEX's real Linear client, tracker and
// runtime action service, against a fake Linear that answers each operation
// after a fixed delay. Nothing goes to the network, and nothing is written to
// Linear. The delays are what linear.app took on 2026-12-04 (the brain's own
// reads of a real workspace, CLI start taken off).
import http from "node:http";
import { registerHooks } from "node:module";
import { flag } from "../service/bench-kit.mts";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "electron") return next(specifier, context);
    const names = ["app", "shell", "BrowserWindow", "nativeImage", "ipcMain", "net", "session", "powerMonitor", "dialog", "clipboard", "screen", "Notification", "systemPreferences", "nativeTheme", "webContents", "Menu", "Tray", "protocol", "utilityProcess", "MessageChannelMain", "desktopCapturer", "globalShortcut", "powerSaveBlocker", "crashReporter", "contextBridge", "ipcRenderer", "BaseWindow", "WebContentsView", "autoUpdater"];
    const source = `export const safeStorage = { isEncryptionAvailable: () => false };\n${names.map((name) => `export const ${name} = undefined;`).join("\n")}\nexport default {};`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true, format: "module" };
  },
});

const { createLinearClient } = await import("../../../apps/desktop/src/main/services/cto/linearClient.ts");
const { createLinearIssueTracker } = await import("../../../apps/desktop/src/main/services/cto/linearIssueTracker.ts");
const { getAdeActionDomainServices } = await import("../../../apps/desktop/src/main/services/adeActions/registry.ts");

const TEAM = { id: "11111111-1111-4111-8111-111111111111", key: "ADE", name: "DAEX" };
const STATES = [["s-todo", "Todo", "unstarted"], ["s-prog", "In Progress", "started"], ["s-back", "Backlog", "backlog"], ["s-done", "Done", "completed"]] as const;
const VIEWER = { id: "u-1", name: "Bench", displayName: "Bench", email: "b@example.com", admin: true };
const ORG = { id: "o-1", name: "Bench", urlKey: "bench", logoUrl: null };
const iso = (minutesAgo: number) => new Date(Date.UTC(2026, 10, 30) - minutesAgo * 60_000).toISOString();

function issueNode(number: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const [stateId, name, type] = STATES[number % STATES.length]!;
  return {
    id: `issue-${number}`, identifier: `ADE-${number}`, number, title: `Bench issue ${number}: the pane shows a long enough title`,
    description: `## Context\n\n${"A line of description text that a person wrote. ".repeat(24)}\n\n- one\n- two\n`,
    url: `https://linear.app/bench/issue/ADE-${number}`, branchName: `bench/ade-${number}`, priority: number % 5,
    createdAt: iso(number * 60), updatedAt: iso(number), sortOrder: number, project: { id: "p-1", name: "Desktop", slug: "desktop" },
    team: TEAM, state: { id: stateId, name, type }, assignee: VIEWER, creator: VIEWER,
    labels: { nodes: [{ id: "l-1", name: "bug", color: "#f00" }] }, children: { nodes: [] }, inverseRelations: { nodes: [] },
    relations: { nodes: [] }, comments: { nodes: [] }, attachments: { nodes: [] }, ...over,
  };
}
const freshIssues = () => Array.from({ length: 250 }, (_, index) => issueNode(250 - index));
let issues = freshIssues();

/** The state part of a Linear issue filter (type or id), so counts match the lists. */
function matchesFilter(node: Record<string, unknown>, filter: Record<string, any> | null): boolean {
  if (!filter) return true;
  if (Array.isArray(filter.and) && !filter.and.every((part: Record<string, any>) => matchesFilter(node, part))) return false;
  const state = node.state as { id: string; type: string };
  const types: string[] | undefined = filter.state?.type?.in;
  const ids: string[] | undefined = filter.state?.id?.in;
  return (!types?.length || types.includes(state.type)) && (!ids?.length || ids.includes(state.id));
}

/** [operation in the document, delay in ms, answer]; the first match answers. */
type Answer = [RegExp, number, (variables: Record<string, any>) => Record<string, unknown>];
const ANSWERS: Answer[] = [
  [/mutation CreateIssue\b/, 450, (v) => {
    const node = issueNode(1000 + issues.length, { title: v.input.title, description: v.input.description ?? "", updatedAt: new Date().toISOString() });
    issues.unshift(node);
    return { issueCreate: { success: true, issue: node } };
  }],
  [/query SearchIssues/, 430, (v) => {
    const start = v.after ? Number(v.after) : 0;
    const all = issues.filter((node) => matchesFilter(node, v.filter ?? null));
    const nodes = all.slice(start, start + v.first);
    const connection = { nodes, pageInfo: { hasNextPage: start + v.first < all.length, endCursor: String(start + v.first) } };
    return { issues: connection, searchIssues: { ...connection, totalCount: all.length } };
  }],
  [/query IssueById/, 260, (v) => ({ issue: issues.find((node) => node.id === v.id || node.identifier === v.id) ?? null })],
  [/query CountIssues/, 300, (v) => Object.fromEntries(Object.keys(v).filter((key) => key.startsWith("f"))
    .map((key) => [`k${key.slice(1)}`, { nodes: issues.filter((node) => matchesFilter(node, v[key])).map((node) => ({ id: node.id })), pageInfo: { hasNextPage: false } }]))],
  [/query TeamByKey/, 110, () => ({ teams: { nodes: [TEAM] } })],
  [/query (AllTeamStates|TeamStates)/, 150, () => ({ teams: { nodes: [{ ...TEAM, states: { nodes: STATES.map(([id, name, type], position) => ({ id, name, type, position })) } }] } })],
  [/query IssueCreateOptions/, 150, () => ({ team: { ...TEAM, cyclesEnabled: false, issueEstimationType: "notUsed", cycles: { nodes: [] }, templates: { nodes: [] } } })],
  [/query QuickViewTeams/, 130, () => ({ teams: { nodes: [{ ...TEAM, displayName: "DAEX", color: "#5E6AD2", issueCount: 250 }] } })],
  [/query (Projects|QuickViewProjects)/, 250, () => ({ projects: { nodes: [{ id: "p-1", name: "Desktop", slug: "desktop", slugId: "desktop", teams: { nodes: [TEAM] } }], pageInfo: { hasNextPage: false } } })],
  [/query Users/, 150, () => ({ users: { nodes: [VIEWER] } })],
  [/query IssueLabels/, 150, () => ({ issueLabels: { nodes: [{ id: "l-1", name: "bug", color: "#f00" }] } })],
  [/customViews\(/, 110, () => ({ customViews: { nodes: [] } })],
  [/comments/i, 260, (v) => ({ issue: { id: v.id, comments: { nodes: [] } } })],
  [/viewPreferences|ViewPreferences/, 150, () => ({})],
  [/viewer|organization/i, 110, () => ({ viewer: VIEWER, organization: ORG })],
];

/** Every Linear request since the last reset, so the probe can report them. */
let sent: Array<{ op: string; at: number }> = [];
const fetchImpl = (async (_url: unknown, init: { body: string }) => {
  const { query, variables } = JSON.parse(init.body) as { query: string; variables: Record<string, any> };
  const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "anonymous";
  sent.push({ op, at: Date.now() });
  const answer = ANSWERS.find(([pattern]) => pattern.test(query));
  await new Promise((resolve) => setTimeout(resolve, answer?.[1] ?? 150));
  return new Response(JSON.stringify({ data: answer?.[2](variables) ?? {} }), { headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const credentials = { getStatus: () => ({ tokenStored: true, authMode: "manual", oauthConfigured: false, tokenExpiresAt: null }), getTokenOrThrow: () => "fake" };
const logger = { debug() {}, info() {}, warn() {}, error() {} };
let service: Record<string, (...args: unknown[]) => unknown>;
const start = () => {
  // Every run starts from the same 250 issues: creates do not carry over.
  issues = freshIssues();
  const client = createLinearClient({ credentials: credentials as never, fetchImpl, logger: logger as never });
  const runtime = new Proxy({ linearIssueTracker: createLinearIssueTracker({ client }), linearCredentialService: credentials, logger, projectRoot: "/nowhere" }, {
    get: (target, key) => (target as Record<PropertyKey, unknown>)[key] ?? null,
  });
  service = getAdeActionDomainServices(runtime as never).linear_issue_tracker as never;
  sent = [];
};
start();

const port = Number(flag("--port") ?? 4599);
// Chrome opens six connections per origin; the app's own channel has no such
// limit. Six ports take every call at once.
for (let index = 0; index < 6; index += 1) http.createServer((request, response) => {
  response.setHeader("access-control-allow-origin", "*");
  response.setHeader("access-control-allow-headers", "*");
  response.setHeader("access-control-max-age", "86400");
  if (request.method === "OPTIONS") return void response.end();
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", async () => {
    try {
      const { action, args } = JSON.parse(body) as { action: string; args: unknown[] };
      // `reset`: a brain that just started (every cache empty).
      if (action === "reset") start();
      const result = action === "reset" ? null : action === "sent" ? sent : await service[action]!(...args);
      response.end(JSON.stringify({ result }));
    } catch (error) {
      response.statusCode = 500;
      response.end(JSON.stringify({ error: String(error) }));
    }
  });
}).listen(port + index, "127.0.0.1", () => { if (index === 5) console.log("linear fake brain ready"); });
