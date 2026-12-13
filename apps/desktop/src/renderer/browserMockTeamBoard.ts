import type { TeamBoardArgs, TeamBoardMember, TeamBoardPost, TeamBoardSnapshot } from "../shared/types/teamBoard";

/**
 * `?mockTeamBoard=swarm` (an Antigravity `/swarm`) or `?mockTeamBoard=claude`
 * (a Claude agent team): every chat answers `chat.getTeamBoard` with a made-up
 * team, for previews and screenshots. Without the flag nothing here runs.
 * A read with the cursor of the one before gets the next post, so the feed
 * moves as it would live.
 */

const INITIAL_SEARCH = typeof window === "undefined" ? "" : window.location.search;
const BASE_MS = Date.now() - 22 * 60_000;

function scenario(): "swarm" | "claude" | null {
  try {
    const value = new URLSearchParams(INITIAL_SEARCH).get("mockTeamBoard");
    return value === "swarm" || value === "claude" ? value : null;
  } catch {
    return null;
  }
}

const member = (patch: Partial<TeamBoardMember> & Pick<TeamBoardMember, "name">): TeamBoardMember => ({
  role: null,
  model: null,
  state: "working",
  lead: false,
  color: null,
  lastActivityAt: new Date(Date.now() - 40_000).toISOString(),
  transcriptId: `mock-${patch.name}`,
  transcriptUnavailableReason: null,
  ...patch,
});

function post(seq: number, author: string, text: string, extra: Partial<TeamBoardPost> = {}): TeamBoardPost {
  const mentions = [...text.matchAll(/(?:^|\s)@([\w-]+)/g)].map((m) => m[1]!).filter((name) => name !== "all");
  return {
    id: `seq:${seq}`,
    seq,
    author,
    mentions,
    all: /(?:^|\s)@all\b/.test(text),
    channel: null,
    summary: null,
    text,
    at: new Date(BASE_MS + seq * 75_000).toISOString(),
    system: false,
    ...extra,
  };
}

const SWARM_MEMBERS: TeamBoardMember[] = [
  member({ name: "coordinator", role: "coordinator", model: "gemini-4-neon", lead: true, transcriptId: null, transcriptUnavailableReason: "The coordinator is this chat." }),
  member({ name: "checkout-api", role: "worker", model: "gemini-3-pro" }),
  member({ name: "cart-ui", role: "worker", model: "claude-opus-5-5" }),
  member({ name: "verifier", role: "worker", model: "gemini-3-flash", state: "waiting" }),
  member({ name: "monitor", role: "monitor", model: "gemini-3-flash", state: "waiting" }),
  member({ name: "fixtures", role: "worker", model: "gemini-3-flash", state: "retired", lastActivityAt: new Date(BASE_MS + 9 * 75_000).toISOString() }),
];

const SWARM_POSTS: TeamBoardPost[] = [
  post(1, "coordinator", "@checkout-api @cart-ui @fixtures Splitting the coupon checkout work. Briefs are in your first message. Post here when a piece is ready."),
  post(2, "fixtures", "Seeded three coupon fixtures: expired, single-use, stackable. They live in test/fixtures/coupons.json."),
  post(3, "checkout-api", "Picked up the coupon endpoint. @cart-ui the response will carry `discountCents` and a `reason` string when a code is refused."),
  post(4, "cart-ui", "@checkout-api Good. I will show `reason` under the code field and keep the total unchanged until the API answers."),
  post(5, "coordinator", "Opened #perf: Checkout latency", { system: true, channel: "perf", mentions: [] }),
  post(6, "checkout-api", "p95 for apply-coupon is 180 ms with the fixtures. One query per cart line; I will batch it.", { channel: "perf" }),
  post(7, "fixtures", "Done here. Retiring."),
  post(8, "cart-ui", "@verifier Ready for a look: the code field, the refused state and the new total row.\nScreenshot: /brain/cart-ui/after.png | Refused code under the field"),
  post(9, "verifier", "@cart-ui The refused state reads well. On a narrow window the total wraps under the button; please keep it on one line."),
  post(10, "checkout-api", "Batched the line lookups. p95 is 64 ms now. @all the endpoint is merged into the lane."),
  post(11, "cart-ui", "@verifier Fixed the wrap with a min width on the total. Same screenshot path, updated."),
  post(12, "coordinator", "@verifier one last pass on both themes, then I will write up the result."),
];

const CLAUDE_MEMBERS: TeamBoardMember[] = [
  member({ name: "team-lead", role: "lead", lead: true, transcriptId: null, transcriptUnavailableReason: "The team lead is this chat." }),
  member({ name: "schema-research", model: "claude-opus-5-5", color: "blue", state: "waiting" }),
  member({ name: "migration", model: "claude-opus-5-5", color: "green" }),
  member({ name: "api-tests", role: "general-purpose", model: "claude-sonnet-5-5", color: "yellow" }),
];

const CLAUDE_POSTS: TeamBoardPost[] = [
  post(1, "team-lead", "Research the orders schema first, then I will split the migration.", { mentions: ["schema-research"], summary: "Research the orders schema" }),
  post(2, "schema-research", "Orders has 3 nullable columns the new code treats as required. Report: /scratch/orders-schema.md", { mentions: ["team-lead"], summary: "Schema report ready" }),
  post(3, "team-lead", "Write the migration with defaults for the 3 columns. Keep it reversible.", { mentions: ["migration"], summary: "Write the orders migration" }),
  post(4, "team-lead", "Cover the order API with the new defaults once the migration lands.", { mentions: ["api-tests"], summary: "Tests for the order API" }),
  post(5, "migration", "Migration 0042 is written and reverses cleanly on a copy of the dev database.", { mentions: ["team-lead"], summary: "Migration 0042 ready" }),
  post(6, "api-tests", "Which default does `channel` get, web or unknown?", { mentions: ["migration"], summary: "Question on a default" }),
];

/**
 * With the flag: the chat's coordinator reply that starts the team, with the
 * swarm tool call that draws the transcript's team card and the Swarm UI link,
 * after the chat's own history.
 */
/** The start time for a chat with no history: fixed once, so each history read keeps the same rows. */
const FALLBACK_START_MS = Date.now() - 60_000;

export function browserMockTeamStartEvents(sessionId: string, afterTimestamp: string | null): any[] {
  const which = scenario();
  if (!which) return [];
  const base = afterTimestamp ? Date.parse(afterTimestamp) : FALLBACK_START_MS;
  const at = (offset: number) => new Date(base + offset * 1_000).toISOString();
  const turnId = "mock-team-start";
  const call = which === "swarm"
    ? { tool: "swarm", args: { action: "add", name: "checkout-api", model: "Gemini 4 Hydrogen (Low)" } }
    : { tool: "Agent", args: { name: "migration", team_name: "orders", prompt: "Write migration 0042." } };
  const text = which === "swarm"
    ? "Started 4 workers on the coupon checkout. [Open the Swarm UI](sidecar://swarm/swarm_board/?auto_open=false)"
    : "Started a team of 3 for the orders migration.";
  return [
    { sessionId, timestamp: at(1), sequence: 900_001, event: { type: "user_message", text: which === "swarm" ? "/swarm Coupon checkout" : "Make an agent team for the orders migration.", turnId } },
    { sessionId, timestamp: at(2), sequence: 900_002, event: { type: "tool_call", ...call, itemId: "mock-team-call", turnId } },
    { sessionId, timestamp: at(3), sequence: 900_003, event: { type: "tool_result", tool: call.tool, result: "ok", itemId: "mock-team-call", status: "completed", turnId } },
    { sessionId, timestamp: at(4), sequence: 900_004, event: { type: "text", text, messageId: "mock-team-reply", itemId: "mock-team-reply", turnId } },
    { sessionId, timestamp: at(5), sequence: 900_005, event: { type: "done", status: "completed", turnId } },
  ];
}

let served = 0;

export function browserMockTeamBoard(args: TeamBoardArgs): TeamBoardSnapshot | null {
  const which = scenario();
  if (!which) return null;
  const swarm = which === "swarm";
  const all = swarm ? SWARM_POSTS : CLAUDE_POSTS;
  // First read: all but the last two posts. Each later read: one more.
  if (!args.cursor) served = Math.max(1, all.length - 2);
  else served = Math.min(all.length, served + 1);
  const from = args.cursor ? Number(args.cursor) : 0;
  return {
    provider: swarm ? "antigravity" : "claude",
    teamId: swarm ? "mock-coordinator" : "session-mock",
    title: swarm ? "Coupon checkout" : "orders",
    goal: swarm ? { title: "Coupon checkout", line: "API, cart UI and a check in both themes." } : null,
    members: swarm ? SWARM_MEMBERS : CLAUDE_MEMBERS,
    posts: all.slice(from, served),
    tasks: swarm
      ? [
        { id: "checkout-api", title: "Coupon endpoint with refusal reasons", status: "in_progress", owner: "checkout-api" },
        { id: "cart-ui", title: "Code field and total row", status: "in_progress", owner: "cart-ui" },
        { id: "verifier", title: "Check both themes", status: "other", owner: "verifier" },
        { id: "fixtures", title: "Coupon fixtures", status: "completed", owner: "fixtures" },
      ]
      : [
        { id: "1", title: "Research the orders schema", status: "completed", owner: "schema-research" },
        { id: "2", title: "Write migration 0042", status: "completed", owner: "migration" },
        { id: "3", title: "Order API tests", status: "in_progress", owner: "api-tests" },
      ],
    groups: swarm
      ? [
        { id: "t-api", title: "Coupons apply at checkout", goal: "A code changes the total or says why not.", taskIds: ["checkout-api", "fixtures"] },
        { id: "t-ui", title: "The cart shows it", goal: "The field, the refusal and the total read well.", taskIds: ["cart-ui", "verifier"] },
      ]
      : [],
    cursor: String(served),
    truncatedBefore: false,
    reset: false,
    cliConversationId: swarm ? "mock-coordinator" : null,
  };
}
