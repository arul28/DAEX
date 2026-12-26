import { ADE_CLOUD_APPROVAL_METADATA_KEY } from "../shared/adeCloud";
import { AGENT_CARD_METADATA_KEY, attachAgentCard, buildToolApprovalAgentCard, type AgentCardV1 } from "../shared/agentCard";
import { CLOUD_LANE_APPROVAL_METADATA_KEY, CLOUD_USE_ONCE, CLOUD_USE_QUESTION, CLOUD_USE_YES } from "../shared/cloudLaneApprovalCard";
import { COMPOSIO_CONNECT_METADATA_KEY, CONNECTION_APPROVAL_METADATA_KEY } from "../shared/composioConnections";
import { INTEGRATION_CONNECT_METADATA_KEY } from "../shared/integrationConnect";
import { MACHINE_REMOVAL_REQUEST_METADATA_KEY } from "../shared/machineRemovalRequest";
import { MCP_SERVER_REQUEST_METADATA_KEY } from "../shared/mcpServerRequest";
import { PASSWORD_LOGIN_REQUEST_METADATA_KEY } from "../shared/passwordLoginRequest";
import { PROJECT_SECRET_REQUEST_METADATA_KEY } from "../shared/projectSecretRequest";
import { PROJECT_PUBLISH_METADATA_KEY } from "../shared/publishToGithubRequest";
import { cloudKnownSize, cloudSizeShortLabel, cloudSizeSpecs, cloudTierPriceText, cloudTiers, type CloudSizeId } from "../shared/cloudTiers";
import { cloudUnitWords } from "../shared/cloudUnitWords";
import type { PendingInputRequest } from "../shared/types";
import { CREDIT_SCALE, cloudCatalog } from "../../../account-directory/src/cloud/plans";

type MockQuestion = Record<string, unknown> & { id: string; question: string };

const option = (label: string, value: string, more: Record<string, unknown> = {}) => ({ label, value, ...more });
const connect = (provider: string, more: Record<string, unknown> = {}) => ({
  metadata: { [INTEGRATION_CONNECT_METADATA_KEY]: { provider, reason: "To read the launch checklist before I start.", ...more } },
});
const cloud = (os: string, question: string, specsLine: string, confirmLabel: string, more: Record<string, unknown> = {}) => ({
  metadata: { [CLOUD_LANE_APPROVAL_METADATA_KEY]: {
    v: 1, os, question, specsLine, confirmLabel,
    alwaysAllowNote: os === "linux" ? "Macs and iPhone still ask." : "Uses credits every time.",
    alwaysAllowOptions: [
      option("Release Scout", "always_agent", { hint: "On all machines" }),
      option("Any agent in acme/web", "always_project", { hint: "On all machines" }),
      option("All agents in DAEX", "always_all"),
    ],
    ...more,
  } },
});

/** A paid plan's sizes and prices, as the account server sends them. */
const CLOUD = cloudCatalog({ pro: true, max: true }, "pro", { v3: { discountPct: 20, smallFullMilli: 0, freeSmallMilli: 500 } });
const CLOUD_WORDS = cloudUnitWords({ pricing: { creditScale: CREDIT_SCALE } });
const cloudPrice = (id: CloudSizeId): string => cloudTierPriceText(cloudKnownSize(CLOUD, id)!, CLOUD_WORDS);

/** The account's one question, which leaves the prompt box open. */
const cloudUse = (more: Record<string, unknown> = {}) => ({
  ...cloud("linux", CLOUD_USE_QUESTION, "Small computer (2 CPU, 4 GB). Small computers never use your credits.", CLOUD_USE_ONCE, {
    alwaysAllowOptions: [option(CLOUD_USE_YES, "always_all")],
    agentUse: {
      askerChatId: "mock", why: "Your Mac Studio runs four builds, and these tests need Docker.", task: "Checkout tests",
      creditsLeft: "4,180 credits left", size: "small",
      sizeNote: `If the setup needs more memory, DAEX moves it up to Medium (${cloudPrice("medium")}) or Standard 16 GB (${cloudPrice("c-4x16")}).`,
      sizes: cloudTiers(CLOUD).map((size) => ({ id: size.id, label: cloudSizeShortLabel(size), specs: cloudSizeSpecs(size), rate: cloudTierPriceText(size, CLOUD_WORDS) })),
      ...more,
    },
  }),
  request: { source: "claude", blocking: false, allowsFreeform: false },
});

/** A cloud lane's delete, as `cloudLaneVerbs.ts` asks it. Raise two or more for the line of waiting cards. */
const cloudDelete = (lane: string, chats: string, work = "All its work is on GitHub.") => ({
  request: { source: "claude", title: `Delete lane "${lane}"`, description: `Delete ${lane}?` },
  metadata: { [ADE_CLOUD_APPROVAL_METADATA_KEY]: true },
  questions: [{
    id: "decision", header: "DAEX Cloud", question: `Delete ${lane}?`, allowsFreeform: false,
    impact: work,
    options: [
      option("Delete lane", "yes", { description: `Its computer, files and ${chats} go for good. Its branch on GitHub stays.` }),
      option("Keep for later", "alternative", { description: "Pushes its work to GitHub and removes only the computer." }),
    ],
  }],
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
/** Cursor's own question, shaped as `cursorSdkToolApproval.ts` raises it. */
const cursorAsks = (title: string, reason: string, metadata: Record<string, unknown>) => {
  const request: PendingInputRequest = {
    requestId: "mock", source: "cursor", kind: "permissions", title, description: reason, questions: [],
    allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false,
    options: [option("Allow", "allow_once"), option("Deny", "reject_once")], providerMetadata: metadata,
  };
  attachAgentCard(request, buildToolApprovalAgentCard({ request, offersAllowForChat: false }));
  const { requestId: _requestId, providerMetadata, questions: _questions, ...rest } = request;
  return { request: { ...rest, questions: [] }, metadata: providerMetadata };
};

const PLAN = `## Ship the new checkout

1. Move the price rules out of \`cart.ts\` into their own file.
2. Add the Apple Pay button, behind a switch.
3. Run the payment tests, then turn it on for 10% of people.

It touches **6 files** and changes no saved data.`;

/** An approval as its provider sends it: its title and drawing come from the same reading as a real one. */
const approval = (source: string, title: string | null, metadata: Record<string, unknown>, description: string | null = null) => ({
  request: { kind: "approval", source, title, description, questions: [], allowsFreeform: true },
  metadata,
});

const LONG_COMMAND_TEXT = "rm -rf dist coverage .turbo && npm ci --prefer-offline --no-audit && NODE_ENV=production npm run build -- --mode staging && find dist -name '*.map' -delete && aws s3 sync dist s3://acme-staging-web --delete --cache-control 'public,max-age=31536000' && aws cloudfront create-invalidation --distribution-id E2EXAMPLE --paths '/index.html' '/sw.js'";
const LONG_COMMAND_ASK = `Allow Copilot to run:\n${LONG_COMMAND_TEXT}`;
const LONG_COMMAND = {
  request: { kind: "approval", source: "copilot", title: "Copilot shell permission", description: LONG_COMMAND_ASK },
  metadata: { copilotSdk: true, input: { command: LONG_COMMAND_TEXT } },
  questions: [{ id: "copilot-permission", question: LONG_COMMAND_ASK, options: [
    option("Allow once", "approve-once"), option("Allow these commands for this chat", "approve-for-session"), option("Deny", "reject"),
  ] }],
};

const CARDS: Record<string, { metadata?: Record<string, unknown>; questions?: MockQuestion[]; request?: Record<string, unknown> }> = {
  "connect-github": connect("github", { current: "Connected as release-bot" }),
  "connect-linear": connect("linear", { savedNote: "Saved on this computer only." }),
  "connect-linear-saved": connect("linear"),
  "connect-jira": connect("jira"),
  "connect-long": connect("linear", {
    reason: "The launch checklist, the open bugs and the owner of each one are in Linear, and I need all three before I can write the release notes and tell the team what is still open for Friday.",
    current: "Alexandria Montgomery-Featherstonehaugh reads only",
  }),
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
  // What each agent really sends: Claude a page or a sketch for a choice, Codex a line of text.
  "question-mockups": { request: { source: "claude", title: "Question from Claude" }, questions: [
    { id: "layout", header: "Layout", question: "Which layout should the billing settings page use?", options: [
      option("Stacked cards (Recommended)", "cards", { description: "One scrolling column with plan, payment method, and invoices as separate cards. Simple and works well on mobile.", preview: "<div style=\"font-family:sans-serif;width:360px;padding:12px;background:#f4f5f7;color:#222\"><div style=\"font-weight:bold;margin-bottom:10px\">Billing</div><div style=\"background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px;margin-bottom:8px\"><b>Pro plan</b><br>$20 / month <span style=\"float:right;color:#2563eb\">Change plan</span></div><div style=\"background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px;margin-bottom:8px\"><b>Payment method</b><br>Visa •••• 4242 <span style=\"float:right;color:#2563eb\">Update</span></div><div style=\"background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px\"><b>Invoices</b><br>Dec 2026 · $20 · Paid<br>Nov 2026 · $20 · Paid</div></div>", previewFormat: "html" }),
      option("Sidebar sections", "sidebar", { description: "Left navigation switches between billing sections. Leaves room to add more settings later.", preview: "<div style=\"font-family:sans-serif;width:360px;display:flex;border:1px solid #ddd;background:#fff;color:#222\"><div style=\"width:110px;background:#f4f5f7;padding:10px;line-height:2\"><b>Billing</b><br><span style=\"color:#2563eb;font-weight:bold\">Plan</span><br>Payment<br>Invoices<br>Tax info</div><div style=\"flex:1;padding:12px\"><b>Your plan</b><p>Pro, $20 / month<br>Renews Jan 1, 2027</p><div style=\"display:inline-block;background:#2563eb;color:#fff;border-radius:4px;padding:5px 10px\">Change plan</div></div></div>", previewFormat: "html" }),
      option("Summary + history", "summary", { description: "Plan and payment sit side by side on top, with a full-width invoice table below. Shows everything at a glance.", preview: "<div style=\"font-family:sans-serif;width:360px;padding:12px;background:#f4f5f7;color:#222\"><div style=\"font-weight:bold;margin-bottom:10px\">Billing</div><div style=\"display:flex;gap:8px;margin-bottom:8px\"><div style=\"flex:1;background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px\"><b>Pro</b><br>$20 / month<br><span style=\"color:#2563eb\">Change</span></div><div style=\"flex:1;background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px\"><b>Card</b><br>Visa •••• 4242<br><span style=\"color:#2563eb\">Update</span></div></div><table style=\"width:100%;background:#fff;border:1px solid #ddd;border-collapse:collapse;text-align:left\"><tr style=\"border-bottom:1px solid #ddd\"><th style=\"padding:6px\">Date</th><th>Amount</th><th>Status</th></tr><tr><td style=\"padding:6px\">Dec 2026</td><td>$20</td><td>Paid</td></tr><tr><td style=\"padding:6px\">Nov 2026</td><td>$20</td><td>Paid</td></tr></table></div>", previewFormat: "html" }),
    ] },
  ] },
  "question-mockups-many": { request: { source: "claude", title: "Question from Claude" }, questions: [
    { id: "layout", header: "Layout", question: "Which layout should the billing settings page use?", options: [
      option("Stacked cards (Recommended)", "cards", { description: "One scrolling column with plan, payment method, and invoices as separate cards. Simple and works well on mobile.", preview: "<div style=\"font-family:sans-serif;width:360px;padding:12px;background:#f4f5f7;color:#222\"><div style=\"font-weight:bold;margin-bottom:10px\">Billing</div><div style=\"background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px;margin-bottom:8px\"><b>Pro plan</b><br>$20 / month <span style=\"float:right;color:#2563eb\">Change plan</span></div><div style=\"background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px;margin-bottom:8px\"><b>Payment method</b><br>Visa •••• 4242 <span style=\"float:right;color:#2563eb\">Update</span></div><div style=\"background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px\"><b>Invoices</b><br>Dec 2026 · $20 · Paid<br>Nov 2026 · $20 · Paid</div></div>", previewFormat: "html" }),
      option("Sidebar sections", "sidebar", { description: "Left navigation switches between billing sections. Leaves room to add more settings later.", preview: "<div style=\"font-family:sans-serif;width:360px;display:flex;border:1px solid #ddd;background:#fff;color:#222\"><div style=\"width:110px;background:#f4f5f7;padding:10px;line-height:2\"><b>Billing</b><br><span style=\"color:#2563eb;font-weight:bold\">Plan</span><br>Payment<br>Invoices<br>Tax info</div><div style=\"flex:1;padding:12px\"><b>Your plan</b><p>Pro, $20 / month<br>Renews Jan 1, 2027</p><div style=\"display:inline-block;background:#2563eb;color:#fff;border-radius:4px;padding:5px 10px\">Change plan</div></div></div>", previewFormat: "html" }),
      option("Summary + history", "summary", { description: "Plan and payment sit side by side on top, with a full-width invoice table below. Shows everything at a glance.", preview: "<div style=\"font-family:sans-serif;width:360px;padding:12px;background:#f4f5f7;color:#222\"><div style=\"font-weight:bold;margin-bottom:10px\">Billing</div><div style=\"display:flex;gap:8px;margin-bottom:8px\"><div style=\"flex:1;background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px\"><b>Pro</b><br>$20 / month<br><span style=\"color:#2563eb\">Change</span></div><div style=\"flex:1;background:#fff;border:1px solid #ddd;border-radius:6px;padding:10px\"><b>Card</b><br>Visa •••• 4242<br><span style=\"color:#2563eb\">Update</span></div></div><table style=\"width:100%;background:#fff;border:1px solid #ddd;border-collapse:collapse;text-align:left\"><tr style=\"border-bottom:1px solid #ddd\"><th style=\"padding:6px\">Date</th><th>Amount</th><th>Status</th></tr><tr><td style=\"padding:6px\">Dec 2026</td><td>$20</td><td>Paid</td></tr><tr><td style=\"padding:6px\">Nov 2026</td><td>$20</td><td>Paid</td></tr></table></div>", previewFormat: "html" }),
      option("One long form", "form", { description: "Every setting on one page with a single Save button.", preview: "<div style=\"font-family:sans-serif;width:360px;padding:14px;background:#fff;box-sizing:border-box\"><b>Billing</b><p>Name on card</p><div style=\"height:26px;border:1px solid #ccc;border-radius:4px\"></div><p>Address</p><div style=\"height:26px;border:1px solid #ccc;border-radius:4px\"></div><p>Tax number</p><div style=\"height:26px;border:1px solid #ccc;border-radius:4px\"></div><p><span style=\"background:#2563eb;color:#fff;padding:7px 14px;border-radius:4px\">Save</span></p></div>" }),
      option("A step at a time", "steps", { description: "Plan, then card, then review.", preview: "<div style=\"font-family:sans-serif;width:360px;padding:14px;background:#fff;box-sizing:border-box\"><div style=\"display:flex;gap:8px\"><b style=\"color:#2563eb\">1 Plan</b><span>2 Card</span><span>3 Review</span></div><p>Pick a plan</p><div style=\"border:1px solid #2563eb;border-radius:6px;padding:10px\">Pro, $20 / month</div></div>" }),
    ] },
  ] },
  // Most agents describe a choice in Markdown, and past three choices the answers fold into a list.
  "question-markdown": { request: { source: "claude", title: "Question from Claude" }, questions: [
    { id: "store", header: "Storage", question: "How should the app keep its saved searches?", options: [
      option("New table (Recommended)", "table", { description: "One small table in the database the project already has.", preview: "## New table\n\nA `saved_searches` table, one row a search.\n\n- Follows people to every device\n- Can be shared later\n  - with a team\n  - by link\n\n| | |\n|---|---|\n| **Work** | 1 day |\n| **Risk** | Low |\n\n```sql\ncreate table saved_searches (\n  id uuid primary key,\n  user_id uuid not null,\n  query text not null\n);\n```" }),
      option("User settings", "settings", { description: "A list inside the settings everyone already has.", preview: "## User settings\n\nAdds one field to [the settings](src/settings.ts) we already [sync](https://example.com/sync).\n\n1. No migration\n2. Gets slow past **about 200** searches\n\n> Good for a first version." }),
      option("Search service", "service", { description: "Its own small service with an API other apps can call.", preview: "| Part | What changes |\n|:--|:--|\n| API | 4 new routes |\n| Database | Its own |\n| Deploy | A new job |\n\n**About a week**, and one more thing to keep running." }),
      option("In the browser", "browser", { description: "Fast, works offline, and stays on one device.", preview: "```ts\nconst KEY = \"searches\";\n\nexport function save(list: Search[]) {\n  localStorage.setItem(KEY, JSON.stringify(list));\n}\n```" }),
      option("A file in the project", "file", { description: "People can read it, edit it and check it in.", preview: "```\n.app/\n├── settings.json\n└── searches/\n    ├── open-bugs.json\n    └── my-reviews.json\n```" }),
      option("Don't save them", "none", { description: "Keep only the last ten in memory." }),
    ] },
  ] },
  "question-markdown-few": { request: { source: "claude", title: "Question from Claude" }, questions: [
    { id: "store", header: "Storage", question: "How should the app keep its saved searches?", options: [
      option("New table (Recommended)", "table", { description: "One small table in the database the project already has.", preview: "## New table\n\nA `saved_searches` table, one row a search.\n\n- Follows people to every device\n- Can be shared later\n  - with a team\n  - by link\n\n| | |\n|---|---|\n| **Work** | 1 day |\n| **Risk** | Low |" }),
      option("User settings", "settings", { description: "A list inside the settings everyone already has.", preview: "## User settings\n\nAdds one field to the settings we already sync.\n\n1. No migration\n2. Gets slow past **about 200** searches\n\n> Good for a first version." }),
      option("Search service", "service", { description: "Its own small service with an API other apps can call.", preview: "| Part | What changes |\n|:--|:--|\n| API | 4 new routes |\n| Database | Its own |\n| Deploy | A new job |\n\n**About a week**, and one more thing to keep running." }),
    ] },
  ] },
  "question-sketch": { request: { source: "claude" }, questions: [
    { id: "layout", header: "Layout", question: "Which layout should the billing settings page use?", options: [
      option("Stacked cards (Recommended)", "cards", { description: "One scrolling column with plan, payment method and invoices as separate cards. Simple and works well on mobile.", preview: "```\n+------------------------------------+\n| Billing                            |\n+------------------------------------+\n| +--------------------------------+ |\n| | Plan: Pro   $20/mo    [Change] | |\n| +--------------------------------+ |\n| +--------------------------------+ |\n| | Visa •••• 4242        [Update] | |\n| +--------------------------------+ |\n| +--------------------------------+ |\n| | Invoices                       | |\n| | Dec 2026     $20.00      [PDF] | |\n| | Nov 2026     $20.00      [PDF] | |\n| +--------------------------------+ |\n+------------------------------------+\n```" }),
      option("Tabbed sections", "tabs", { description: "Tabs for Plan, Payment and Invoices. Keeps each view focused, but only one section is visible at a time.", preview: "```\n+------------------------------------+\n| Billing                            |\n+------------------------------------+\n| [Plan]   Payment    Invoices       |\n| ------                             |\n|                                    |\n|  Current plan: Pro                 |\n|  $20 per month                     |\n|  Renews Jan 1, 2027                |\n|                                    |\n|  [Change plan]   [Cancel]          |\n|                                    |\n+------------------------------------+\n```" }),
      option("Two columns", "columns", { description: "Invoice history in the main column, plan and payment in a sidebar. Shows everything at once on wide screens.", preview: "```\n+------------------------------------------+\n| Billing                                  |\n+---------------------------+--------------+\n| Invoices                  | Plan: Pro    |\n|                           | $20/mo       |\n| Dec 2026  $20.00   [PDF]  | [Change]     |\n| Nov 2026  $20.00   [PDF]  +--------------+\n| Oct 2026  $20.00   [PDF]  | Visa         |\n| Sep 2026  $20.00   [PDF]  | •••• 4242    |\n|                           | [Update]     |\n+---------------------------+--------------+\n```" }),
    ] },
  ] },
  "question-code": { request: { source: "claude" }, questions: [
    { id: "retry", header: "Retry helper", question: "How should the retry helper be written?", options: [
      option("Async loop (Recommended)", "loop", { description: "A plain function. Simple to read and debug.", preview: "```ts\nexport async function retry<T>(\n  fn: () => Promise<T>,\n  attempts = 3,\n): Promise<T> {\n  for (let i = 1; ; i++) {\n    try {\n      return await fn();\n    } catch (err) {\n      if (i >= attempts) throw err;\n      await sleep(200 * 2 ** (i - 1));\n    }\n  }\n}\n```" }),
      option("Wrapper", "wrapper", { description: "Wraps a function once and returns a retrying version.", preview: "```ts\nexport const withRetry =\n  <A extends unknown[], T>(\n    fn: (...args: A) => Promise<T>,\n    attempts = 3,\n  ) =>\n  (...args: A) =>\n    retry(() => fn(...args), attempts);\n\nconst getUser = withRetry(fetchUser);\n```" }),
    ] },
  ] },
  "question-tools": { request: { source: "claude" }, questions: [
    { id: "store", header: "Database", question: "Where should the saved searches live?", options: [
      option("Postgres (Recommended)", "Postgres (Recommended)", { description: "Already in the project. One new table and a small migration." }),
      option("Redis", "Redis", { description: "Fast to read, but it needs its own server and a backup plan." }),
      option("SQLite in the app", "SQLite in the app", { description: "Works offline. Searches stay on that one computer." }),
    ] },
    { id: "model", header: "Model", question: "Which model should answer the search box?", options: [
      option("Claude Haiku 5.5", "haiku"), option("GPT-6 Luna", "luna"), option("Gemini 4 Flash", "flash"),
    ] },
  ] },
  "question-codex": { request: { source: "codex", blocking: false }, metadata: { dismissible: true }, questions: [
    { id: "q0", header: "Question", question: "Which accent color should the dashboard use?", options: [
      option("Indigo #4F46E5", "Indigo #4F46E5"), option("Teal #0D9488", "Teal #0D9488"), option("Amber #D97706", "Amber #D97706"),
    ] },
    { id: "q1", header: "Question", question: "Should the sidebar start open?", options: [option("Yes", "Yes"), option("No", "No")] },
    { id: "q2", header: "Question", question: "What should the empty state say?" },
  ] },
  "question-yesno": { request: { source: "claude" }, questions: [
    { id: "fix", header: "Tests", question: "The checkout test is flaky. Fix it in this pull request?", options: [option("Yes, fix it here", "yes"), option("No, leave it", "no")] },
  ] },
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
  "question-many": { questions: ["Release order", "Code fixes", "Release notes", "Payment tests", "Price rules", "Dark mode", "Launch time", "Who to tell", "Rollback plan", "Screenshots", "Store listing", "Follow-ups"].map((header, index) => ({
    id: `q${index}`, header, question: `Is this one right: ${header.toLowerCase()}?`, options: [option("Yes", "yes"), option("No", "no")],
  })) },
  "question-multi": { questions: [{ id: "pick", question: "Which checks should I run before I merge?", multiSelect: true, options: [
    option("Unit tests", "unit"), option("Browser tests", "browser", { description: "About 6 minutes." }), option("Type check", "types"),
  ] }] },
  "cloud-delete": cloudDelete("Checkout version check", "1 saved chat"),
  "cloud-delete-2": cloudDelete("Beta 9 version check", "2 saved chats"),
  "cloud-delete-3": cloudDelete("Search experiment", "4 saved chats", "Not on GitHub, lost if you delete:\n• search-experiment: 3 commits not pushed"),
  "cloud-delete-4": cloudDelete("Old invoice import", "1 saved chat"),
  allow: { questions: [{ id: "ok", question: "Merge pull request 482 now?", allowsFreeform: false, impact: "All checks passed. It deploys to acme.dev right after.", options: [option("Merge it", "allow"), option("Not yet", "deny")] }] },
  publish: { metadata: { [PROJECT_PUBLISH_METADATA_KEY]: { reason: "So the tests can run on every change.", suggestedName: "launch-site", suggestedOwner: "acme", defaultPrivate: true, githubConnected: true, currentStorageKind: "daex" } } },
  "cloud-linux": cloud("linux", "Start a lane on DAEX Cloud?", "Small computer (2 CPU, 4 GB). Small computers never use your credits.", "Start it", { detailLine: "If this repository's setup needs more than 4 GB, DAEX uses Medium (it uses 1 credit an hour) instead, or a 16 GB computer (it uses more credits) if it needs more than 8 GB." }),
  "cloud-use": cloudUse(),
  "cloud-use-helper": cloudUse({ askerName: "Payment tests", why: "It needs Docker, and your Mac Studio is off." }),
  "cloud-mac": cloud("mac", "Start a lane on a DAEX Cloud Mac?", "6 CPU, 8 GB, 20 GB drive · 5 credits a minute · 4 with ads", "Start the Mac"),
  "cloud-iphone": cloud("iphone", "Start the DAEX Cloud iPhone?", "iPhone 17 Pro · 5 credits a minute · 4 with ads", "Start the iPhone", { limitNotice: "DAEX couldn't verify your DAEX Cloud credits right now, so it asked first.", alwaysAllowOptions: [] }),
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
  command: approval("codex", null, { command: "npm run db:migrate -- --env staging && npm run test:payments", reason: null }, "Run the staging migration, then the payment tests."),
  "approve-short": approval("copilot", "Copilot shell permission", { input: { command: "npm test" } }),
  "approve-delete": approval("claude", "Allow Bash?", { tool: "Bash", input: { command: "rm -rf ~/Projects/shop/uploads", description: "Clear the uploads folder" } }),
  "approve-delete-file": approval("cursor", "Cursor SDK permission required", { toolName: "Delete", risk: "write", toolInput: { file_path: "src/checkout/old-cart.ts" } }),
  "approve-edit": approval("cursor", "Cursor SDK permission required", { toolName: "Write", risk: "write", toolInput: { file_path: "src/checkout/cart.ts" } }, "Move the price rules into their own file."),
  "approve-read": approval("copilot", "Copilot read permission", { request: { kind: "read", path: "/Users/sam/notes.md" }, input: { file_path: "/Users/sam/notes.md" } }, "Read the launch notes."),
  "approve-folder": approval("opencode", null, { type: "external_directory", resources: ["/Users/sam/Designs/*"] }, "external_directory: /Users/sam/Designs/*"),
  "approve-web": approval("claude", "Allow WebFetch?", { tool: "WebFetch", input: { url: "https://docs.stripe.com/payments/checkout" } }, "Read https://docs.stripe.com/payments/checkout"),
  "approve-app": approval("claude", "Allow mcp__linear__create_issue?", { tool: "mcp__linear__create_issue", input: { title: "Checkout fails on Safari" } }, "Use tool: mcp__linear__create_issue"),
  "approve-app-custom": approval("cursor", "Cursor SDK permission required", { toolName: "MCP:run_query", raw: { mcp_server_name: "warehouse" } }, "Run a query in warehouse."),
  "approve-screen": approval("codex", null, { mcpElicitation: true, serverName: "computer_use", toolName: "click" }, "Click Save in Figma."),
  "approve-other": approval("acp", "Devin needs permission", { toolKind: "other" }, "Restart the preview server"),
  "cursor-command": cursorAsks("Cursor asks before running this command", "Not in allowlist: docker compose", { toolName: "Shell", input: { command: "docker compose down --volumes" } }),
  "cursor-file": cursorAsks("Cursor asks before changing this file", "Protected config file: settings.json", {
    toolName: "Write", input: { file_path: "/repo/acme/.vscode/settings.json" },
    subjectText: '/repo/acme/.vscode/settings.json\n\n  {\n-   "editor.tabSize": 4\n+   "editor.tabSize": 2\n  }',
  }),
  // Copilot explains a long command itself (`commandSummary`).
  "command-summary": { ...LONG_COMMAND, metadata: { ...LONG_COMMAND.metadata, commandSummary: "Deletes the build and coverage folders, installs the packages again, then builds the app and uploads it to the staging bucket." } },
  // The same command from a host too old to send its summary.
  "command-long": { ...LONG_COMMAND, metadata: { copilotSdk: true } },
  "command-described": {
    request: { kind: "approval", source: "claude", title: "Allow Bash?", description: "Run command: npm run db:migrate -- --env staging && npm run test:payments", questions: [] },
    metadata: { tool: "Bash", input: { command: "npm run db:migrate -- --env staging && npm run test:payments", description: "Run the staging migration, then the payment tests" } },
  },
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
    const turnId = "mock-card-turn";
    if (at?.sessionId) {
      // An agent asks in the middle of its turn, through its own tool. One turn
      // for every card, so a second one waits behind the first.
      raise(kind, { type: "status", turnStatus: "started", turnId }, at.sessionId);
      raise(kind, { type: "tool_call", tool: "AskUserQuestion", args: {}, turnId, itemId: `${itemId}-tool` }, at.sessionId);
      raise(kind, { type: "activity", activity: "tool_calling", detail: "AskUserQuestion", turnId }, at.sessionId);
    }
    const questions = card.questions ?? [{ id: "decision", question: "Example card", allowsFreeform: false, options: [option("OK", "yes")] }];
    raise(kind, {
      type: "approval_request",
      turnId,
      description: questions[0]!.question,
      detail: { request: {
        requestId: itemId, itemId, turnId, source: "ade", kind: "structured_question",
        title: null, description: null, blocking: true, allowsFreeform: true, canProceedWithoutAnswer: false,
        providerMetadata: card.metadata ?? {}, questions, ...card.request,
        ...(at?.source ? { source: at.source } : {}),
      } },
    }, at?.sessionId);
    return [];
  };
  raiseCardFromAddress();
}

/** Read at load: opening a chat changes the address. */
const ADDRESS = typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);

/** `?mockCard=<kind>[&mockCardChat=<sessionId>]`: raises that card by itself, so a capture tool needs no console. */
function raiseCardFromAddress(): void {
  const kind = ADDRESS.get("mockCard");
  if (!kind) return;
  const sessionId = ADDRESS.get("mockCardChat") ?? undefined;
  window.setTimeout(() => {
    (window as unknown as { adeMockCard?: (kind: string, at?: { sessionId?: string }) => string[] }).adeMockCard?.(kind, { sessionId });
  }, 2_500);
}
