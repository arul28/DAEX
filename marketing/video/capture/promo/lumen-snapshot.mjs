/**
 * Rewrites the generated demo snapshot into the lumen-lanterns story used by
 * the automations promo. Does not edit shared mock source. Run after
 * `node apps/desktop/scripts/demo/build-demo-snapshot.mjs`.
 *
 *   node capture/promo/lumen-snapshot.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const snapPath = path.resolve(here, "../../../../apps/desktop/src/renderer/browser-mock-ade-snapshot.generated.json");
const snap = JSON.parse(await fs.readFile(snapPath, "utf8"));
const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

snap.project.name = "lumen-lanterns";
snap.project.id = "demo-lumen-lanterns";

const laneNames = {
  "lane-checkout": "lantern-catalog",
  "lane-auth": "catalog-photos",
  "lane-ios-receipt": "shop-window",
};
for (const lane of snap.lanes) {
  const name = laneNames[lane.id];
  if (!name) continue;
  lane.name = name;
  lane.branchRef = name;
}

const sessionCopy = {
  "demo-chat-checkout": { title: "Warm the dusk lantern card", preview: "The dusk card now mentions the paper glow." },
  "demo-chat-receipt": { title: "Hang the shop-window lanterns", preview: "The window row now lists the noon lanterns." },
  "demo-chat-auth": { title: "Sort the catalog photos", preview: "Dusk and noon photos sit beside their cards." },
  "demo-chat-tax": { title: "Price the paper shades", preview: "Each shade now shows the shop price." },
  "demo-chat-search": { title: "Find a lantern by glow", preview: "Search now matches the paper glow line." },
};
for (const session of snap.sessions) {
  if (laneNames[session.laneId]) session.laneName = laneNames[session.laneId];
  const copy = sessionCopy[session.id];
  if (!copy) continue;
  session.title = copy.title;
  session.goal = copy.title;
  session.lastOutputPreview = copy.preview;
}

const pr = snap.prs[0];
pr.projectId = "demo-lumen-lanterns";
pr.repoOwner = "lumen-labs";
pr.repoName = "lumen-lanterns";
pr.githubUrl = "https://github.com/lumen-labs/lumen-lanterns/pull/42";
pr.githubPrNumber = 42;
pr.title = "Warm the lantern catalog";
pr.headBranch = "lantern-catalog";
pr.reviewStatus = "changes_requested";
pr.additions = 28;
pr.deletions = 6;
pr.laneId = "lane-checkout";

const shot = snap.prSnapshots[0];
shot.prId = pr.id;
shot.detail.prId = pr.id;
shot.detail.body = [
  "## Why",
  "The dusk lantern card still reads like a spec sheet. Shoppers asked for warmer copy and a note about the paper glow.",
  "",
  "## What changed",
  "- The catalog headline now says the lanterns are hand-folded.",
  "- The dusk photo sits beside a short line about the warm paper light.",
  "",
  "## Review",
  "Mira asked for a warmer dusk line before this lands.",
].join("\n");
shot.detail.author = { login: "lumen-labs", avatarUrl: null };
shot.files = [
  { filename: "catalog/lanterns.md", additions: 18, deletions: 4, status: "modified", patch: null, previousFilename: null },
  { filename: "catalog/photos/dusk-lantern.jpg", additions: 0, deletions: 0, status: "modified", patch: null, previousFilename: null },
  { filename: "src/catalog/LanternCard.tsx", additions: 10, deletions: 2, status: "modified", patch: null, previousFilename: null },
];
shot.reviews = [
  {
    reviewer: "mira",
    reviewerAvatarUrl: null,
    state: "changes_requested",
    body: "The dusk lantern still reads like a product spec. Make the copy warmer, and mention the paper glow.",
    submittedAt: at(6),
  },
];
shot.comments = [
  {
    id: "lantern-review-1",
    author: "mira",
    body: "The dusk lantern still reads like a product spec. Make the copy warmer, and mention the paper glow.",
    source: "review",
    url: null,
    path: "catalog/lanterns.md",
    line: 12,
    createdAt: at(6),
    updatedAt: null,
  },
];
shot.status = {
  prId: pr.id,
  state: "open",
  checksStatus: "passing",
  reviewStatus: "changes_requested",
  isMergeable: true,
  mergeConflicts: false,
  behindBaseBy: 0,
};
shot.reviewThreads = [
  {
    id: "thread-dusk",
    path: "catalog/lanterns.md",
    line: 12,
    isResolved: false,
    comments: [
      {
        id: "lantern-review-1",
        author: "mira",
        body: "The dusk lantern still reads like a product spec. Make the copy warmer, and mention the paper glow.",
        createdAt: at(6),
      },
    ],
  },
];

const prompt =
  "A review was submitted on PR #42 (Warm the lantern catalog). You are on its branch. Read the open review. Mira asked for warmer dusk copy that mentions the paper glow. Make that change, keep the diff tight, then reply on the thread with what you changed.";

const rule = {
  id: "auto-lantern-reviews",
  name: "Fix lantern reviews",
  description: "When a review asks for a change on the lantern catalog, an agent opens the PR branch, makes the change, and replies.",
  enabled: true,
  mode: "fix",
  triggers: [{ type: "github.pr_review_submitted" }],
  trigger: { type: "github.pr_review_submitted" },
  execution: {
    kind: "agent-session",
    laneMode: "pr-branch",
    laneNamePreset: "pr-title-author",
    session: { title: "Lantern review" },
  },
  executor: { mode: "automation-bot" },
  modelConfig: { modelId: "xai/grok-4-6", thinkingLevel: "medium" },
  permissionConfig: {
    providers: { opencode: "edit", claude: "plan", codexSandbox: "workspace-write", allowedTools: ["git", "github"] },
  },
  prompt,
  reviewProfile: "quick",
  toolPalette: ["repo", "git", "github"],
  contextSources: [],
  guardrails: {},
  outputs: { disposition: "comment-only", createArtifact: true },
  verification: { verifyBeforePublish: false, mode: "intervention" },
  billingCode: "auto:lantern-reviews",
  actions: [],
  running: false,
  lastRunAt: at(1),
  lastRunStatus: "succeeded",
  confidence: null,
};

const tidy = {
  id: "auto-clean-up-merged-lanes",
  name: "Clean up merged lanes",
  description: "When a lane is merged, delete it and its local branch so the workspace stays tidy.",
  enabled: true,
  mode: "monitor",
  triggers: [{ type: "lane.merged" }],
  trigger: { type: "lane.merged" },
  execution: {
    kind: "built-in",
    builtIn: { actions: [{ type: "delete-lane", laneDeleteOptions: { deleteBranch: true, deleteRemoteBranch: false } }] },
  },
  executor: { mode: "automation-bot" },
  prompt: "",
  reviewProfile: "quick",
  toolPalette: ["git"],
  contextSources: [],
  guardrails: {},
  outputs: { disposition: "comment-only", createArtifact: true },
  verification: { verifyBeforePublish: false, mode: "intervention" },
  billingCode: "auto:clean-up-merged-lanes",
  actions: [{ type: "delete-lane", laneDeleteOptions: { deleteBranch: true, deleteRemoteBranch: false } }],
  running: false,
  lastRunAt: at(40),
  lastRunStatus: "succeeded",
  confidence: null,
};

const run = {
  id: "run-lantern-1",
  automationId: "auto-lantern-reviews",
  chatSessionId: "demo-chat-lantern-review",
  triggerType: "github.pr_review_submitted",
  startedAt: at(4),
  endedAt: at(1),
  status: "succeeded",
  executionKind: "agent-session",
  actionsCompleted: 1,
  actionsTotal: 1,
  errorMessage: null,
  spendUsd: 0,
  confidence: null,
  triggerMetadata: { repository: "lumen-lanterns", prNumber: 42, reviewer: "mira" },
  summary: "Warmed the dusk lantern copy and replied on Mira's review.",
  billingCode: "auto:lantern-reviews",
};

// The lantern rule is created on camera. The saved list starts with the other rule only.
snap.automations = { rules: [tidy], runs: [] };

snap.githubSnapshot = {
  repo: { owner: "lumen-labs", name: "lumen-lanterns" },
  viewerLogin: "lumen-labs",
  syncedAt: new Date(NOW).toISOString(),
  stacks: [],
  externalPullRequests: [],
  repoPullRequests: [
    {
      id: pr.id,
      scope: "repo",
      repoOwner: "lumen-labs",
      repoName: "lumen-lanterns",
      githubPrNumber: 42,
      githubUrl: pr.githubUrl,
      title: pr.title,
      state: "open",
      isDraft: false,
      baseBranch: "main",
      headBranch: "lantern-catalog",
      author: "lumen-labs",
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt,
      linkedPrId: pr.id,
      linkedLaneId: "lane-checkout",
      linkedLaneName: "lantern-catalog",
      adeKind: "single",
      additions: 28,
      deletions: 6,
    },
    {
      id: "repo-merged-lantern-38",
      scope: "repo",
      repoOwner: "lumen-labs",
      repoName: "lumen-lanterns",
      githubPrNumber: 38,
      githubUrl: "https://github.com/lumen-labs/lumen-lanterns/pull/38",
      title: "Paper shades for the shop window",
      state: "merged",
      isDraft: false,
      baseBranch: "main",
      headBranch: "shop-window",
      author: "lumen-labs",
      createdAt: at(60 * 24 * 4),
      updatedAt: at(60 * 20),
      mergedAt: at(60 * 20),
      linkedPrId: null,
      linkedLaneId: null,
      linkedLaneName: null,
      adeKind: null,
      additions: 16,
      deletions: 3,
    },
  ],
};

const chatId = "demo-chat-lantern-review";
const turnId = "turn-lantern-1";
let ms = NOW - 4 * 60_000;
let sequence = 1;
const events = [];
const push = (event, stepMs = 1400) => {
  ms += stepMs;
  events.push({ sessionId: chatId, timestamp: new Date(ms).toISOString(), event, sequence: sequence++ });
};
push({ type: "user_message", text: prompt, turnId }, 200);
push({ type: "status", turnStatus: "started", turnId }, 200);
push({ type: "reasoning", text: "Mira's review is on catalog/lanterns.md. The dusk line needs warmer copy and a mention of the paper glow.", turnId, itemId: `${turnId}:r1` }, 1800);
push({
  type: "tool_call",
  tool: "Read",
  args: { file_path: "catalog/lanterns.md", path: "catalog/lanterns.md" },
  itemId: `${turnId}:read`,
  logicalItemId: `${turnId}:read`,
  turnId,
}, 900);
push({
  type: "tool_result",
  tool: "Read",
  result: "Dusk lantern. Folded paper shade. Warm LED.",
  itemId: `${turnId}:read`,
  logicalItemId: `${turnId}:read`,
  status: "completed",
  turnId,
}, 700);
push({
  type: "text",
  text: "Mira asked for warmer dusk copy. The current line is still a spec: \"Folded paper shade. Warm LED.\" I'll rewrite it around the paper glow.",
  messageId: "m1",
  turnId,
}, 1600);
push({
  type: "tool_call",
  tool: "Edit",
  args: { file_path: "catalog/lanterns.md", path: "catalog/lanterns.md" },
  itemId: `${turnId}:edit`,
  logicalItemId: `${turnId}:edit`,
  turnId,
}, 1100);
push({
  type: "tool_result",
  tool: "Edit",
  result: "Updated the dusk lantern line.",
  itemId: `${turnId}:edit`,
  logicalItemId: `${turnId}:edit`,
  status: "completed",
  turnId,
}, 800);
push({
  type: "text",
  text: "The dusk card now reads: \"Hand-folded paper, lit from inside, so the dusk lantern glows warm through the shade.\" I replied on Mira's thread with that change.",
  messageId: "m2",
  turnId,
}, 1800);
push({
  type: "turn_diff_summary",
  turnId,
  beforeSha: "a1b2c3d",
  afterSha: "d4e5f6a",
  files: [{ path: "catalog/lanterns.md", additions: 4, deletions: 2, status: "M" }],
}, 400);
push({ type: "status", turnStatus: "completed", turnId }, 200);
push({
  type: "done",
  turnId,
  status: "completed",
  model: "grok-4.6",
  modelId: "xai/grok-4-6",
  usage: { inputTokens: 800, outputTokens: 420, contextTokens: 12000, requestCount: 4, contextWindow: 256000 },
}, 200);

snap.sessions.unshift({
  id: chatId,
  laneId: "lane-checkout",
  laneName: "lantern-catalog",
  ptyId: null,
  tracked: true,
  pinned: false,
  manuallyNamed: true,
  goal: "Lantern review",
  toolType: "grok-chat",
  title: "Lantern review",
  status: "completed",
  startedAt: at(4),
  endedAt: at(1),
  archivedAt: null,
  exitCode: null,
  transcriptPath: `.ade/transcripts/${chatId}.chat.jsonl`,
  headShaStart: null,
  headShaEnd: null,
  lastOutputPreview: "The dusk card now reads warmer, and Mira's thread has the reply.",
  summary: null,
  runtimeState: "exited",
  resumeCommand: null,
  resumeMetadata: { provider: "grok", model: "grok-4.6", modelId: "xai/grok-4-6", reasoningEffort: "medium", permissionMode: "full-auto" },
  chatSessionId: chatId,
  automationId: "auto-lantern-reviews",
  automationRunId: "run-lantern-1",
});
snap.chatTranscripts[chatId] = {
  path: `/Users/demo/Projects/acme-shop/.ade/transcripts/${chatId}.chat.jsonl`,
  events,
};

const liveId = "demo-chat-lantern-live";
snap.sessions.unshift({
  ...snap.sessions[0],
  id: liveId,
  chatSessionId: liveId,
  title: "Fixing the dusk review",
  goal: "Fixing the dusk review",
  status: "running",
  runtimeState: "running",
  endedAt: null,
  lastOutputPreview: "Reading Mira's review on the dusk lantern.",
  transcriptPath: `.ade/transcripts/${liveId}.chat.jsonl`,
  automationRunId: "run-lantern-live",
});
snap.chatTranscripts[liveId] = {
  path: `/Users/demo/Projects/acme-shop/.ade/transcripts/${liveId}.chat.jsonl`,
  events: [
    { sessionId: liveId, timestamp: new Date(NOW - 20_000).toISOString(), sequence: 1, event: { type: "user_message", text: prompt, turnId: "turn-live-1" } },
    { sessionId: liveId, timestamp: new Date(NOW - 19_000).toISOString(), sequence: 2, event: { type: "status", turnStatus: "started", turnId: "turn-live-1" } },
  ],
};

const catalog = [
  "# Lantern catalog",
  "",
  "## Dusk lantern",
  "Hand-folded paper, lit from inside, so the dusk lantern glows warm through the shade.",
  "",
  "## Noon lantern",
  "A pale paper shade for the shop window at midday.",
  "",
].join("\n");

for (const tree of Object.values(snap.filesTreeByWorkspace)) {
  if (!tree[""]) continue;
  if (!tree[""].some((row) => row.path === "catalog")) {
    tree[""].unshift({ name: "catalog", path: "catalog", type: "directory", changeStatus: "M" });
  }
  tree.catalog = [
    { name: "lanterns.md", path: "catalog/lanterns.md", type: "file", changeStatus: "M" },
    { name: "photos", path: "catalog/photos", type: "directory", changeStatus: "M" },
  ];
}
for (const files of Object.values(snap.filesContentsByWorkspace)) {
  files["catalog/lanterns.md"] = { content: catalog, encoding: "utf-8", size: catalog.length, languageId: "markdown" };
}

await fs.writeFile(snapPath, JSON.stringify(snap, null, 2) + "\n", "utf8");
console.log("[lumen] patched", snapPath);
