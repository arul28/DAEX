/**
 * DAEX Upstream in the browser preview. Made-up projects and people only.
 *
 * `?mockCloud=<scenario>&mockUpstream=<state>` turns it on:
 *  - `new`: nothing started.
 *  - `working`: three tasks in progress (one needs the person), and a year of finished ones.
 *  - `year`: that year, with one task in review and nothing that needs the person.
 *  - `few`: the first week, with one task in review and four finished ones.
 *  - `one`: a single project, nothing started (what the first people see).
 *  - `taken`: every issue has somebody, and nothing is started.
 *  - `failed`: the page's read fails.
 *  - `waiting`: GitHub has not answered for any project yet. `empty`: no project has an open issue.
 *  - `is:<state>`: one task, in that state of the page (`UpstreamTaskState`), to look at each one.
 * `&mockGithub=none|ended|connected|unconfirmed` is a person who keeps no other GitHub login. The sign-in ends after a few seconds.
 * `unconfirmed` is connected, and GitHub does not answer a disconnect.
 * `&mockModels=failed` makes the DAEX Cloud model list fail too.
 */
import {
  CLOUD_UPSTREAM_INCLUDED_MILLI,
  type CloudUpstreamChat,
  type CloudUpstreamCredits,
  type CloudUpstreamHome,
  type CloudUpstreamIssue,
  type CloudUpstreamIssueDetail,
  type CloudUpstreamProject,
  type CloudUpstreamTask,
} from "../../../account-directory/src/cloud/contract";
import type { CloudModelCatalog } from "../shared/accountCloudLaunches";
import { encodeOpenCodeRegistryId, getModelById, listModelDescriptorsForProvider } from "../shared/modelRegistry";
import { mockParam } from "./browserMockAndroidUtil";

/** Read once: the page's own routes drop the query. */
const SCENARIO = mockParam("mockUpstream");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const LABELS: Record<string, string> = {
  bug: "d73a4a",
  "good first issue": "7057ff",
  "help wanted": "008672",
  documentation: "0075ca",
  enhancement: "a2eeef",
};

const person = (login: string) => ({ login, avatarUrl: null });

/** A made-up project's picture. The `#` keeps the size the page asks for out of the drawing. */
const picture = (login: string, from: string, to: string, mark: string) => ({
  login,
  avatarUrl: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><linearGradient id="g" x2="1" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient><path fill="url(#g)" d="M0 0h24v24H0z"/>${mark}</svg>`)}#`,
});

const PROJECTS: CloudUpstreamProject[] = [
  { repo: "kite-ui/kite", name: "kite", owner: picture("kite-ui", "#7fb2ff", "#2f62e8", '<path fill="#fff" d="M12 5l5.5 7L12 19l-5.5-7z"/>'), description: "Accessible React components" },
  { repo: "pocket-sql/pocket-sql", name: "pocket-sql", owner: picture("pocket-sql", "#7fdcc2", "#1f8f7c", '<path fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" d="M7 8h10M7 12h10M7 16h10"/>'), description: "A small SQL engine that runs in the browser" },
  { repo: "openroute/openroute", name: "openroute", owner: picture("openroute", "#b9dc5a", "#5c8f1e", '<path fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" d="M8 17c0-5 8-5 8-10"/><circle cx="8" cy="17" r="2.2" fill="#fff"/><circle cx="16" cy="7" r="2.2" fill="#fff"/>'), description: "Bus and train times for any city, offline" },
];

const ISSUES: Array<[repo: number, number: number, title: string, excerpt: string, labels: string[], days: number, comments: number]> = [
  [0, 198, "Tooltips are cut off near the edge", "When a button is close to the right edge of the window, its tooltip is cut off. It should move to the other side.", ["bug", "good first issue"], 21, 2],
  [1, 77, "Show an error when a backup file is empty", "restore prints nothing and exits with 0 when the file has no bytes.", ["help wanted"], 3, 0],
  [2, 41, "Bus stops overlap at low zoom", "At zoom 11 and lower the stop markers cover each other, so none can be tapped.", ["bug"], 5, 1],
  [0, 204, "Menu: `onSelect` runs twice with a screen reader", "VoiceOver sends a click after the key press, and the menu item runs both.", ["bug", "help wanted"], 6, 4],
  [1, 71, "Explain how to restore a deleted table", "The docs say that a restore is possible and never say how.", ["documentation", "good first issue"], 9, 0],
  [2, 38, "Remember the last city", "The app opens on the city list each time.", ["enhancement", "good first issue"], 12, 0],
  [0, 187, "Dialog: keep the focus when the content changes", "The focus goes to the page when a step of the dialog is replaced.", ["bug"], 14, 1],
  [1, 66, "Say which column has the wrong type", "The import error gives the row and not the column.", ["enhancement", "help wanted"], 17, 0],
  [0, 180, "Add a `size` prop to Switch", "Button and Checkbox have three sizes. Switch has one.", ["enhancement", "good first issue"], 25, 0],
  [2, 33, "Times are an hour early after the clock change", "Stops show summer times for the first week of November.", ["bug", "help wanted"], 30, 3],
  [1, 58, "`explain` prints the plan on one line", "A plan with more than three joins can't be read.", ["good first issue"], 34, 0],
  [0, 171, "Combobox: search ignores accents", "A search for sao should find São Paulo.", ["enhancement"], 40, 0],
];

function issues(now: number): CloudUpstreamIssue[] {
  return ISSUES.map(([project, number, title, excerpt, labels, days, comments], index) => ({
    repo: PROJECTS[project]!.repo,
    number,
    title,
    excerpt,
    url: `https://github.com/${PROJECTS[project]!.repo}/issues/${number}`,
    author: person(["noor-h", "mira-t", "dellwood"][index % 3]!),
    labels: labels.map((name) => ({ name, color: LABELS[name]! })),
    assignees: index === 9 ? [person("dellwood")] : [],
    milestone: null,
    comments,
    createdAt: now - days * DAY,
    updatedAt: now - days * DAY,
    taken: index === 3 ? { by: "pull", number: 206, url: `https://github.com/${PROJECTS[project]!.repo}/pull/206` } : index === 9 ? { by: "person", login: "dellwood" } : null,
  }));
}

/** The one task of `is:<state>`. */
const ONLY = SCENARIO?.startsWith("is:") ? SCENARIO.slice(3) : null;

/** Finished work, newest first: days ago, project, title. One of them was not taken. */
const FINISHED: Array<[days: number, project: number, title: string]> = [
  [3, 0, "Close the date picker with Escape"],
  [4, 1, "Read CSV files with empty rows"],
  [4, 0, "Keep the scroll position in Tabs"],
  [4, 2, "Show the platform next to the time"],
  [6, 2, "Start faster on old phones"],
  [9, 0, "Menu: close when the window loses focus"],
  [11, 0, "Label the search field"],
  [12, 1, "Show the row count while importing"],
  [12, 1, "Accept `;` between the columns of a CSV file"],
  [12, 0, "Table: keep the header in view"],
  [13, 0, "Slider: move with the arrow keys"],
  [17, 1, "Stop an import that takes too long"],
  [18, 2, "Say when a line does not run today"],
  [20, 2, "Show the next three buses"],
  [20, 0, "Tooltip: wait before it opens"],
  [23, 1, "Keep the order of the columns"],
  [26, 0, "Toast: keep the text on two lines"],
  [27, 0, "Fix the focus ring in Safari"],
  [27, 2, "Zoom to the stop that you picked"],
  [27, 1, "Close a table with a double name"],
  [27, 0, "Checkbox: read the error text aloud"],
  [31, 2, "Remember the map position"],
  [34, 1, "Say when a file is not a database"],
  [35, 0, "Select: open upward near the edge"],
  [41, 2, "Sort the lines by number"],
  [42, 0, "Radio: read the group name aloud"],
  [42, 1, "Count rows without a full read"],
  [43, 1, "Close the file after an error"],
  [48, 0, "Tabs: move with Home and End"],
  [50, 2, "Show ferries on the map"],
  [55, 0, "Add a `gap` prop to Stack"],
  [57, 0, "Badge: count past 99"],
  [57, 1, "Import dates with a time zone"],
  [62, 2, "Show delays in minutes"],
  [69, 0, "Dialog: stop the page behind it from scrolling"],
  [70, 1, "Speed up the first query"],
  [70, 1, "Free the memory after a big import"],
  [71, 2, "Night buses are missing on Sunday"],
  [73, 1, "Document the import limits"],
  [77, 0, "Accordion: keep one part open"],
  [84, 2, "Search stops without accents"],
  [88, 0, "Popover: stay open while selecting text"],
  [90, 0, "Button: show that it is busy"],
  [91, 1, "Name the file in each error"],
  [97, 2, "Load the map tiles once"],
  [104, 0, "Fix the contrast of disabled buttons"],
  [105, 1, "Quote table names with spaces"],
  [105, 0, "Avatar: load the picture later"],
  [112, 2, "Hide lines that ended"],
  [119, 1, "Read files bigger than 2 GB"],
  [126, 2, "Use the 24-hour clock in France"],
  [133, 0, "Input: clear with one press"],
  [134, 0, "Switch: follow the text direction"],
  [140, 1, "Explain the error for a missing comma"],
  [149, 0, "Avatar: show the initials offline"],
  [154, 1, "Skip a broken row and go on"],
  [155, 0, "Card: use the right heading level"],
  [161, 2, "Say how far the stop is"],
  [161, 0, "Menu: keep the scroll position"],
  [162, 1, "Sort text without case"],
  [168, 2, "Read the old timetable format"],
  [169, 0, "Dialog: close only the one on top"],
  [175, 1, "Show the size of each table"],
  [176, 0, "Tabs: scroll the active one into view"],
  [176, 1, "Round decimals in the same way everywhere"],
  [183, 2, "Save battery while the map is hidden"],
  [189, 0, "Link: say that it opens a new tab"],
  [190, 0, "Select: show the empty state"],
  [196, 1, "Tell the user when the disk is full"],
  [203, 2, "Show the stop's name in the local language"],
  [204, 0, "Progress: read the value aloud"],
  [204, 1, "Add an example for joins"],
  [211, 0, "Remove a layout shift in Tabs"],
  [217, 2, "Follow the system's dark mode"],
  [218, 1, "Close the connection on reload"],
  [224, 0, "Slider: show the value while it moves"],
  [225, 0, "Table: select a row with Space"],
  [232, 1, "Explain views in the docs"],
  [238, 2, "Keep a favourite stop after an update"],
  [239, 0, "Toast: pause while the pointer is on it"],
  [246, 1, "Import a file by drag and drop"],
  [252, 0, "Stack: accept a list of children"],
  [253, 2, "Sort stops by distance"],
  [260, 1, "Copy a cell with one click"],
  [266, 0, "Button: keep its width while it loads"],
  [273, 2, "Show the line color in the list"],
  [274, 0, "Tooltip: close with Escape"],
  [280, 1, "Keep the backup when a write fails"],
  [281, 0, "Dialog: read the title aloud"],
  [281, 2, "Say when the timetable is old"],
  [287, 1, "Read a table with one column"],
  [288, 0, "Menu: open with the down arrow"],
  [294, 2, "Fix the map on small screens"],
  [295, 0, "Badge: follow the text size"],
  [301, 1, "Show the line of a syntax error"],
  [302, 2, "Load the last city first"],
  [308, 0, "Input: keep the text after an error"],
  [309, 1, "Close idle connections"],
  [309, 0, "Tabs: support a vertical list"],
  [316, 2, "Count the stops on a trip"],
  [322, 0, "Checkbox: show the mixed state"],
  [323, 1, "Trim spaces around names"],
  [329, 2, "Ask before a large download"],
  [330, 0, "Card: open with the Enter key"],
  [337, 1, "Sort dates before 1970"],
  [344, 2, "Show the time of the last update"],
  [351, 0, "Fix the links in the docs"],
  [358, 1, "Add a quick start"],
];

function tasks(now: number): CloudUpstreamTask[] {
  const task = (id: string, project: number, number: number, title: string, hours: number, pull: CloudUpstreamTask["pull"]): CloudUpstreamTask => ({
    laneId: `lane-upstream-${id}`,
    repo: PROJECTS[project]!.repo,
    number,
    title,
    url: `https://github.com/${PROJECTS[project]!.repo}/issues/${number}`,
    startedAt: now - hours * HOUR,
    pull,
    launch: null,
    gone: false,
  });
  const pull = (project: number, number: number, state: NonNullable<CloudUpstreamTask["pull"]>["state"], hours: number | null) => ({
    number,
    url: `https://github.com/${PROJECTS[project]!.repo}/pull/${number}`,
    state,
    closedAt: hours == null ? null : now - hours * HOUR,
  });
  if (ONLY) {
    const state = ONLY === "review" ? "open" : ONLY === "draft" || ONLY === "merged" || ONLY === "closed" ? ONLY : null;
    const only = task("a", 0, 176, "Menu closes when you press Tab", ONLY === "starting" ? 0 : 1, state && pull(0, 231, state, state === "merged" || state === "closed" ? 0.2 : null));
    return [{ ...only, launch: ONLY === "starting" ? "starting" : ONLY === "not_started" ? "failed" : null }];
  }
  return [
    task("a", 0, 176, "Menu closes when you press Tab", 1, null),
    task("b", 2, 29, "Dates show the wrong day in Japan", 2, null),
    task("c", 0, 169, "Show the keyboard shortcuts in `Menu`", 26, pull(0, 231, "open", null)),
    ...FINISHED.map(([days, project, title], index) =>
      // A project takes a few hours to a few days to merge.
      task(`m${index}`, project, 168 - index, title, days * 24, pull(project, 230 - index * 2, index === 8 ? "closed" : "merged", Math.max(2, days * 24 - [9, 26, 70, 7, 48][index % 5]!)))),
  ];
}

/** The chats of the tasks in progress, for the Activity feed. `base` is the preview's own item shape. */
export function browserMockUpstreamActivity(base: Record<string, unknown>): Array<Record<string, unknown>> {
  if (SCENARIO !== "working" && !ONLY) return [];
  const chat = (id: string, project: number, title: string, needsYou: boolean, provider: string, model: string, preview: string) => ({
    ...base,
    id: `mock-upstream-${id}`,
    kind: "agent",
    eventKind: needsYou ? "agent_needs_you" : "agent_running",
    phase: needsYou ? "needs_you" : "running",
    project: { projectId: `mock-upstream-${project}`, name: PROJECTS[project]!.name, rootPath: `/home/ade/work/${PROJECTS[project]!.name}` },
    laneId: `lane-upstream-${id}`,
    provider,
    model,
    title,
    preview,
    destination: { kind: "session", sessionId: `mock-upstream-${id}` },
  });
  if (ONLY) {
    if (ONLY === "starting" || ONLY === "not_started" || ONLY === "resting") return [];
    const phase = ONLY === "needs_you" ? "needs_you" : ONLY === "failed" ? "failed" : ONLY === "working" ? "running" : "idle";
    return [{
      ...chat("a", 0, "Menu closes when you press Tab", ONLY === "needs_you", "claude", "claude-opus-5-5", ONLY === "failed" ? "The model stopped answering." : "It works now and all 212 tests pass."),
      phase,
      ...(phase === "idle" ? { eventKind: "agent_completed", activityTier: "idle", boardColumn: "done" } : {}),
    }];
  }
  return [
    chat("a", 0, "Menu closes when you press Tab", true, "claude", "claude-opus-5-5", "It works now and all 212 tests pass. Do you want to look before I open the pull request?"),
    chat("b", 2, "Dates show the wrong day in Japan", false, "codex", "gpt-6.2-sol", "Running the date tests. It changed two files so far."),
  ];
}

function home(state: string): CloudUpstreamHome {
  const now = Date.now();
  const only = state === "one" ? PROJECTS[0]!.repo : null;
  return {
    projects: PROJECTS.filter((project) => !only || project.repo === only),
    issues: state === "empty" || state === "waiting" ? [] : issues(now)
      .filter((issue) => !only || issue.repo === only)
      .map((issue) => (state === "taken" ? { ...issue, taken: { by: "upstream" } } : issue)),
    tasks: state === "working" ? tasks(now) : state === "year" ? tasks(now).slice(2) : state === "few" ? tasks(now).slice(2, 7) : ONLY ? tasks(now) : [],
    waiting: state === "waiting" ? PROJECTS.map((project) => project.repo) : [],
  };
}

/** The account's Upstream chats: a click on one of these rows opens it in the tab. */
export function mockUpstreamChats(): CloudUpstreamChat[] {
  return home(SCENARIO ?? "new").tasks.map(({ laneId, repo, number }) => ({ laneId, repo, number }));
}

/** The account's monthly free Upstream cloud credits in the browser preview. */
export function mockUpstreamCredits(now: number, resetsAt: number): CloudUpstreamCredits {
  const usedMilli = SCENARIO === "working" || SCENARIO === "year" ? 1_600 : 0;
  return {
    includedMilli: CLOUD_UPSTREAM_INCLUDED_MILLI,
    usedMilli,
    leftMilli: Math.max(0, CLOUD_UPSTREAM_INCLUDED_MILLI - usedMilli),
    resetsAt: resetsAt || now + 20 * DAY,
  };
}

const BODY = `When a button is close to the right edge of the window, its tooltip is cut off. It should move to the other side when there is no room.

## How to see it

1. Open the example page and make the window narrow.
2. Put the pointer on the **Copy link** button.

The position is set in \`tooltip/position.ts\`:

\`\`\`ts
const left = anchor.left + anchor.width / 2;
\`\`\`

## Done when

- [ ] The tooltip stays inside the window on every side
- [ ] A test covers the right edge`;

function detail(repo: string, number: number): CloudUpstreamIssueDetail | null {
  const all = home("new");
  const issue = all.issues.find((entry) => entry.repo === repo && entry.number === number);
  const project = all.projects.find((entry) => entry.repo === repo);
  if (!issue || !project) return null;
  return {
    issue,
    project,
    body: BODY,
    comments: Array.from({ length: issue.comments }, (_, index) => ({
      id: index + 1,
      author: person(index % 2 ? "noor-h" : "mira-t"),
      body: index % 2 ? "I see it on Windows too." : "Confirmed. Please check the left edge too: `left` can be below zero there.",
      createdAt: issue.createdAt + (index + 1) * DAY,
    })),
    shortened: false,
  };
}

const MODELS_FAIL = mockParam("mockModels") === "failed";

/** The models DAEX Cloud lists, as this build knows them (`GET /cloud/models`). */
function cloudModels(): CloudModelCatalog {
  const openCodeModels = ["glm-5.3", "deepseek-v4.1-flash", "kimi-k2.7-code"]
    .map((id) => getModelById(encodeOpenCodeRegistryId("opencode-go", id)))
    .filter((model): model is NonNullable<typeof model> => Boolean(model))
    .map((model) => ({
      id: model.id,
      displayName: model.displayName,
      reasoningTiers: model.reasoningTiers ?? [],
      defaultReasoningEffort: model.defaultReasoningEffort ?? null,
      fast: false,
    }));
  return {
    version: "preview",
    providers: [
      ...([["claude", "Claude", "terminal"], ["codex", "Codex", "terminal"], ["antigravity", "Antigravity", "url_paste"]] as const).map(([provider, label, remoteSignIn]) => {
        const models = listModelDescriptorsForProvider(provider).filter((model) => !model.deprecated).map((model) => ({
          id: model.id,
          displayName: model.displayName,
          reasoningTiers: model.reasoningTiers ?? [],
          defaultReasoningEffort: model.defaultReasoningEffort ?? null,
          fast: false,
        }));
        return { provider, label, remoteSignIn, defaultModelId: models[0]?.id ?? null, models };
      }),
      { provider: "opencode", label: "OpenCode", remoteSignIn: "api_key", defaultModelId: openCodeModels[0]?.id ?? null, models: openCodeModels },
    ],
  };
}

/** The person's GitHub for their pull requests: `own` unless the address says else. */
const mockUnconfirmed = mockParam("mockGithub") === "unconfirmed";
let github = { state: mockUnconfirmed ? "connected" : mockParam("mockGithub") ?? "own", login: mockUnconfirmed || mockParam("mockGithub") === "connected" ? "mira-t" : null, githubId: null as number | null };
let signInEndsAt = 0;

function githubCall(call: string): unknown {
  switch (call) {
    case "upstreamGithub":
      return github;
    case "upstreamGithubConnect":
      signInEndsAt = Date.now() + 6_000;
      return { signInId: "gu_00000000000000000000000000000000", authorizeUrl: "https://github.com/login/oauth/authorize" };
    case "upstreamGithubSignIn":
      if (Date.now() < signInEndsAt) return { status: "pending", denied: false };
      github = { state: "connected", login: "mira-t", githubId: null };
      return { status: "done", denied: false };
    case "upstreamGithubDisconnect":
      github = { state: "none", login: null, githubId: null };
      return { deletedAtGitHub: !mockUnconfirmed, revokeAtGitHubUrl: "https://github.com/settings/connections/applications/mock" };
    default:
      return null;
  }
}

export function applyBrowserMockUpstream(ade: any): void {
  const state = SCENARIO;
  if (!state) return;
  ade.cloud = {
    ...(ade.cloud ?? {}),
    modelCatalog: async () => {
      if (MODELS_FAIL) throw new Error("DAEX couldn't reach your account.");
      return cloudModels();
    },
  };
  const bridge = ade.adeCloud ?? {};
  const previous = bridge.accountCall;
  ade.adeCloud = {
    ...bridge,
    accountCall: async (call: { call: string; repo?: string; number?: number }) => {
      if (call.call === "upstreamHome") {
        return state === "failed"
          ? { ok: false, code: "network", status: 0, message: "DAEX couldn't reach your account. Check your connection." }
          : { ok: true, result: home(state) };
      }
      if (call.call === "upstreamIssue") {
        const found = detail(call.repo ?? "", call.number ?? 0);
        return found
          ? { ok: true, result: found }
          : { ok: false, code: "issue_closed", status: 409, message: "That issue is closed now. Pick another one." };
      }
      if (call.call.startsWith("upstreamGithub")) return { ok: true, result: githubCall(call.call) };
      // `/no-file` in the name: the project has no rules file yet.
      if (call.call === "upstreamJoin") {
        await new Promise((done) => setTimeout(done, 700));
        const repo = call.repo ?? "";
        return { ok: true, result: repo.endsWith("/no-file") ? { state: "no_rules", repo, branch: "main" } : { state: "sent", repo } };
      }
      return typeof previous === "function" ? await previous(call) : { ok: false, code: "unavailable", status: 404, message: "Not in the preview." };
    },
  };
}
