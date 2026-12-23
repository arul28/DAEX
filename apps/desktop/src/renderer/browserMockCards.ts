import { AGENT_CARD_METADATA_KEY, type AgentCardV1 } from "../shared/agentCard";
import { CLOUD_LANE_APPROVAL_METADATA_KEY } from "../shared/cloudLaneApprovalCard";
import { COMPOSIO_CONNECT_METADATA_KEY, CONNECTION_APPROVAL_METADATA_KEY } from "../shared/composioConnections";
import { INTEGRATION_CONNECT_METADATA_KEY } from "../shared/integrationConnect";
import { MACHINE_REMOVAL_REQUEST_METADATA_KEY } from "../shared/machineRemovalRequest";
import { MCP_SERVER_REQUEST_METADATA_KEY } from "../shared/mcpServerRequest";
import { PASSWORD_LOGIN_REQUEST_METADATA_KEY } from "../shared/passwordLoginRequest";
import { PROJECT_SECRET_REQUEST_METADATA_KEY } from "../shared/projectSecretRequest";
import { PROJECT_PUBLISH_METADATA_KEY } from "../shared/publishToGithubRequest";

type MockQuestion = Record<string, unknown> & { id: string; question: string };

const option = (label: string, value: string, more: Record<string, unknown> = {}) => ({ label, value, ...more });
const connect = (provider: string, more: Record<string, unknown> = {}) => ({
  metadata: { [INTEGRATION_CONNECT_METADATA_KEY]: { provider, reason: "To read the launch checklist before I start.", ...more } },
});
const cloud = (os: string, question: string, specsLine: string, confirmLabel: string, more: Record<string, unknown> = {}) => ({
  metadata: { [CLOUD_LANE_APPROVAL_METADATA_KEY]: {
    v: 1, os, question, specsLine, confirmLabel,
    alwaysAllowNote: os === "linux" ? "Macs and iPhone still ask. Limits still apply." : "Uses credits every time. Limits still apply.",
    alwaysAllowOptions: [
      option("Release Scout", "always_agent", { hint: "On all machines" }),
      option("Any agent in acme/web", "always_project", { hint: "On all machines" }),
      option("All agents in DAEX", "always_all"),
    ],
    ...more,
  } },
});

const action = (toolkitSlug: string, actionTitle: string, tier: "write" | "delete", fields: Record<string, string>) => ({
  connectionId: "mock", toolkitSlug, accountLabel: "sam@acme.dev", toolSlug: actionTitle.toUpperCase().replace(/ /g, "_"), actionTitle, tier,
  fields: Object.entries(fields).map(([label, value]) => ({ label, value })),
});
const appAction = (actions: ReturnType<typeof action>[], more: Record<string, unknown> = {}) => ({
  metadata: { [CONNECTION_APPROVAL_METADATA_KEY]: { requestId: "mock", source: "composio", askedBy: null, trigger: "person", expiresAt: null, actions, ...more } },
});
const secret = (name: string, more: Record<string, unknown> = {}) => ({
  metadata: { [PROJECT_SECRET_REQUEST_METADATA_KEY]: { name, reason: "To send a test payment before the launch.", generate: false, exists: false, delivery: "secrets", ...more } },
});
const computer = (name: string, platform: string, online: boolean, isThisComputer = false) => ({
  metadata: { [MACHINE_REMOVAL_REQUEST_METADATA_KEY]: { machineKey: `mock-${platform}`, name, install: "DAEX Beta", platform, lastSeenAt: Date.now() - (online ? 5_000 : 41 * 86_400_000), online, isThisComputer, needsConfirm: online } },
});
const mcp = (server: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
  metadata: { [MCP_SERVER_REQUEST_METADATA_KEY]: { source: "agent", reason: "To read the numbers for the launch report.", server, providers: [], secrets: [], ...more } },
});
const agentCard = (kind: string, card: Omit<AgentCardV1, "v">, description: string | null = null) => ({
  request: { kind, source: "claude", description, questions: [] },
  metadata: { [AGENT_CARD_METADATA_KEY]: { v: 1, ...card } },
});

const PLAN = `## Ship the new checkout

1. Move the price rules out of \`cart.ts\` into their own file.
2. Add the Apple Pay button, behind a switch.
3. Run the payment tests, then turn it on for 10% of people.

It touches **6 files** and changes no saved data.`;

const CARDS: Record<string, { metadata?: Record<string, unknown>; questions?: MockQuestion[]; request?: Record<string, unknown> }> = {
  "connect-github": connect("github", { current: "Connected as release-bot" }),
  "connect-linear": connect("linear", { savedNote: "Saved on this computer only." }),
  "connect-jira": connect("jira"),
  "connect-appstore": connect("appstore"),
  question: { questions: [
    { id: "first", header: "Release order", question: "Which one ships first?", options: [
      option("New checkout", "checkout", { description: "Ready now, all tests pass.", recommended: true, preview: "+ 412 lines in apps/web/checkout" }),
      option("Dark mode", "dark", { description: "One bug left on the settings page.", preview: "+ 96 lines in apps/web/theme" }),
      option("Both together", "both"),
    ] },
    { id: "second", header: "Notes", question: "Anything to say in the release notes?" },
  ] },
  // An agent's own ask-user tool, with the filler title and line its provider sends.
  "question-agent": {
    request: { source: "claude", title: "Questions from Claude", description: "Waiting on your answers." },
    questions: [
      { id: "release", header: "Release order", question: "Which one should ship first on Friday?", options: [
        option("New checkout", "checkout", { description: "Ready now, and every test passes.", recommended: true }),
        option("Dark mode", "dark", { description: "One bug left on the settings page." }),
        option("Both together", "both", { description: "One release to watch, but a longer day if something breaks." }),
      ] },
      { id: "fixes", header: "Code fixes", question: "I found two small bugs on the way. Fix them in this pull request?", options: [
        option("Fix both here", "here"), option("Open a separate one", "separate"), option("Leave them", "leave"),
      ] },
      { id: "notes", header: "Release notes", question: "Anything you want in the release notes?" },
    ],
  },
  "question-long": { request: { source: "claude", title: "Question from Claude" }, questions: [
    { id: "store", header: "Storage", question: "Where should the saved searches live?", options: [
      option("In the browser", "browser", { description: "Fastest to build. They don't follow a person to another device.", preview: "localStorage.setItem('searches', JSON.stringify(list))" }),
      option("In the account", "account", { description: "Follows them everywhere. Needs one new table and a small migration.", recommended: true, preview: "create table saved_searches (\n  user_id text,\n  query text\n);" }),
      option("Both, account wins", "both", { description: "Works offline and syncs later." }),
      option("Skip it for now", "skip"),
    ] },
  ] },
  "question-crowded": {
    request: { subagent: { name: "release-notes-writer-for-the-launch" } },
    metadata: { mcpElicitation: true, serverName: "acme-warehouse-reporting" },
    questions: [
      { id: "first", header: "Release order", question: "Which one ships first?", options: [option("New checkout", "checkout"), option("Dark mode", "dark")] },
      { id: "second", header: "Notes", question: "Anything to say in the release notes?" },
    ],
  },
  "question-multi": { questions: [{ id: "pick", question: "Which checks should I run before I merge?", multiSelect: true, options: [
    option("Unit tests", "unit"), option("Browser tests", "browser", { description: "About 6 minutes." }), option("Type check", "types"),
  ] }] },
  allow: { questions: [{ id: "ok", question: "Merge pull request 482 now?", allowsFreeform: false, impact: "All checks passed. It deploys to acme.dev right after.", options: [option("Merge it", "allow"), option("Not yet", "deny")] }] },
  publish: { metadata: { [PROJECT_PUBLISH_METADATA_KEY]: { reason: "So the tests can run on every change.", suggestedName: "launch-site", suggestedOwner: "acme", defaultPrivate: true, githubConnected: true, currentStorageKind: "daex" } } },
  "cloud-linux": cloud("linux", "Start a lane on DAEX Cloud?", "Small computer (2 CPU, 4 GB). Small computers never use your credits.", "Start it", { detailLine: "If this repository's setup needs more than 4 GB, DAEX uses Medium (it uses 1 credit an hour) instead." }),
  "cloud-mac": cloud("mac", "Start a lane on a DAEX Cloud Mac?", "6 CPU, 8 GB, 20 GB drive · 5 credits a minute · 4 with ads", "Start the Mac"),
  "cloud-iphone": cloud("iphone", "Start the DAEX Cloud iPhone?", "iPhone 17 Pro · 5 credits a minute · 4 with ads", "Start the iPhone", { limitNotice: "Your agents reached today's limit of 20 new computers a day.", alwaysAllowOptions: [] }),
  "app-connect": { metadata: { [COMPOSIO_CONNECT_METADATA_KEY]: { toolkitSlug: "slack", appName: "Slack", reason: "To post the release notes in #launch.", redirectUrl: "https://example.com/connect", connectionId: "mock" } } },
  "app-mail": appAction([action("gmail", "Send email", "write", {
    To: "sam@example.com",
    Subject: "Launch is Thursday",
    Message: "Hi Sam, the new checkout is ready and every test passes. We plan to turn it on Thursday at 10. Can you have the help page updated by then? I put the three changed screens in the shared folder.",
  })], { trigger: "routine", expiresAt: Date.now() + 9 * 60_000 }),
  "app-slack": appAction([action("slack", "Send message", "write", { Channel: "#launch", Message: "The new checkout is live for 10% of people." })]),
  "app-delete": appAction([action("googlecalendar", "Delete event", "delete", { Event: "Launch review", When: "Thursday, 10:00" })]),
  "app-batch": appAction(["Dana", "Sam", "Priya", "Lee"].map((name) => action("gmail", "Send email", "write", { To: `${name.toLowerCase()}@example.com`, Subject: "Launch is Thursday" }))),
  "app-batch-delete": appAction([...["Dana", "Sam", "Priya"].map((name) => action("gmail", "Send email", "write", { To: `${name.toLowerCase()}@acme.com`, Subject: "Launch" })), action("gmail", "Delete email", "delete", { Subject: "Old launch plan" })]),
  "secret-stripe": secret("STRIPE_SECRET_KEY"),
  "secret-made": secret("SESSION_SECRET", { generate: true, reason: "To sign people in on the preview site." }),
  "secret-replace": secret("OPENAI_API_KEY", { exists: true }),
  "secret-file": secret("DEPLOY_KEY", { delivery: "file" }),
  "remove-windows": computer("old-thinkpad", "Windows", false),
  "remove-linux": computer("build-box", "Linux", true),
  "remove-mac": computer("Studio", "macOS", true, true),
  signin: { metadata: { [PASSWORD_LOGIN_REQUEST_METADATA_KEY]: { site: "vercel.com", origin: "https://vercel.com", reason: "To read why the last deploy failed." } } },
  "mcp-posthog": mcp({ name: "posthog", transport: "http", url: "https://mcp.posthog.com/mcp" }, { source: "catalog", catalogueId: "posthog" }),
  "mcp-custom": mcp({ name: "warehouse", transport: "stdio", command: "npx", args: ["-y", "@acme/warehouse-mcp", "--read-only"], envNames: ["WAREHOUSE_TOKEN", "WAREHOUSE_URL"] }, {
    source: "imported", providers: ["claude", "cursor"],
    secrets: [{ field: "env", name: "WAREHOUSE_TOKEN", questionId: "mcp_secret_0", copied: false }, { field: "env", name: "WAREHOUSE_URL", questionId: "mcp_secret_1", copied: true }],
  }),
  command: agentCard("approval", {
    headline: "Allow this command?",
    body: { kind: "approve", subject: { label: "command", verbatim: "npm run db:migrate -- --env staging && npm run test:payments" }, allowForChat: { label: "Allow this command for this chat", scope: "command" }, choices: [], denyNote: true },
  }, "Run the staging migration, then the payment tests."),
  link: agentCard("approval", {
    headline: "Linear wants you to sign in",
    detail: "Sign in so I can read the launch issues.",
    asker: { serverName: "linear" },
    body: { kind: "link", url: "https://mcp.linear.app/authorize?client=daex", host: "mcp.linear.app", openable: true, retriesOnAccept: true },
  }),
  plan: { request: { kind: "plan_approval", source: "claude", description: PLAN, questions: [] } },
};

/** The chat's own row, not a card at the prompt box: a tool handed to the person. */
const handOff = (tool: string, phase: "waiting" | "held" | "ended", reason: string | null) => {
  const at = new Date(Date.now() - 74_000).toISOString();
  return {
    type: "ade_card", cardId: `mock-hand-off-${tool}`, variant: "tool_handoff", state: phase === "ended" ? "terminal" : "live",
    title: `You have the ${tool}`, fallbackText: "Example hand-off", ...(phase === "ended" ? { durationMs: 74_000 } : {}),
    toolHold: {
      holdId: "mock-hold", kind: tool, origin: reason ? "agent" : "person", phase, reason, laneId: null, startedAt: at,
      takenAt: phase === "waiting" ? null : at, expiresAt: new Date(Date.now() + 900_000).toISOString(),
      endedBy: phase === "ended" ? "hand-back" : null, note: phase === "ended" ? "Signed in, the code was in my mail." : null,
    },
  };
};
const HAND_OFFS: Record<string, Record<string, unknown>> = {
  "hand-browser": handOff("browser", "waiting", "Sign in to Vercel so I can read the deploy log"),
  "hand-browser-held": handOff("browser", "held", "Sign in to Vercel so I can read the deploy log"),
  "hand-screen": handOff("screen", "waiting", "Allow the microphone in System Settings"),
  "hand-ios": handOff("ios", "waiting", "Enter the test card's code"),
  "hand-android": handOff("android", "held", null),
  "hand-ended": handOff("browser", "ended", "Sign in to Vercel"),
};

/**
 * Preview only: `window.adeMockCard("connect-github")` raises that card in the
 * example scout's chat, so every card can be looked at without its real cause.
 */
/** `adeMockCard("question-agent", { sessionId, source: "codex" })` raises it in an ordinary chat, asked by that agent. */
export function installBrowserMockCards(raise: (kind: string, event: Record<string, unknown>, sessionId?: string) => void): void {
  (window as unknown as { adeMockCard?: (kind: string, at?: { sessionId?: string; source?: string }) => string[] }).adeMockCard = (kind, at) => {
    const card = CARDS[kind];
    if (HAND_OFFS[kind]) {
      raise(kind, HAND_OFFS[kind], at?.sessionId);
      return [];
    }
    if (!card) return [...Object.keys(CARDS), ...Object.keys(HAND_OFFS)];
    const itemId = `mock-card-${kind}`;
    if (at?.sessionId) {
      // An agent asks in the middle of its turn, through its own tool.
      raise(kind, { type: "status", turnStatus: "started", turnId: `${itemId}-turn` }, at.sessionId);
      raise(kind, { type: "tool_call", tool: "AskUserQuestion", args: {}, turnId: `${itemId}-turn`, itemId: `${itemId}-tool` }, at.sessionId);
      raise(kind, { type: "activity", activity: "tool_calling", detail: "AskUserQuestion", turnId: `${itemId}-turn` }, at.sessionId);
    }
    const questions = card.questions ?? [{ id: "decision", question: "Example card", allowsFreeform: false, options: [option("OK", "yes")] }];
    raise(kind, {
      type: "approval_request",
      turnId: `${itemId}-turn`,
      description: questions[0]!.question,
      detail: { request: {
        requestId: itemId, itemId, turnId: `${itemId}-turn`, source: "ade", kind: "structured_question",
        title: null, description: null, blocking: true, allowsFreeform: true, canProceedWithoutAnswer: false,
        providerMetadata: card.metadata ?? {}, questions, ...card.request,
        ...(at?.source ? { source: at.source } : {}),
      } },
    }, at?.sessionId);
    return [];
  };
}
