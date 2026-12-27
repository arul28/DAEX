import { describe, expect, it } from "vitest";
import type { AgentChatEvent, AgentChatEventEnvelope } from "./types";
import { recordAgentChatLiveAppend } from "./chatHistoryMerge";
import {
  boundChatSourceRefs,
  chatSourceInitial,
  chatSourceSubtitle,
  deriveChatSources,
  linkedSourceUrls,
  normalizeSourceUrl,
  webSourceRefsFromValue,
} from "./chatSources";
import {
  collapseChatTranscriptEvents,
  collapseChatTranscriptEventsIncrementalWithContext,
  filterVisibleTranscriptRows,
  groupChatTranscriptRows,
} from "../renderer/components/chat/chatTranscriptRows";
import { deriveChatTranscriptTurnFolds } from "../renderer/components/chat/chatTranscriptTurnFolds";
import { isLeadCompactionResult, leadTranscriptRows } from "../renderer/components/leads/leadTranscriptFolds";
import { foldTurnFailureRows } from "../renderer/components/chat/turnFailureRows";
import {
  deriveSentSubagentAnswersIncremental,
  deriveSettledQueueRecoveryIdsIncremental,
  deriveStaleInterruptReceiptsIncremental,
  detectTailOnlyTextGrowth,
  isTailOnlyTextGroupedPatch,
  patchTailRow,
} from "../renderer/components/chat/chatTranscriptTailPatch";

function envelope(event: AgentChatEvent, sequence = 1): AgentChatEventEnvelope {
  return {
    sessionId: "session-1",
    timestamp: `2026-09-23T00:00:${String(sequence).padStart(2, "0")}.000Z`,
    sequence,
    event,
  };
}

describe("normalizeSourceUrl", () => {
  it("lowercases scheme and host, drops www, fragment, tracking params, and trailing slash", () => {
    expect(normalizeSourceUrl("HTTPS://WWW.Example.COM/Docs/Guide/?utm_source=x&id=7&fbclid=a&gclid=b#part"))
      .toBe("https://example.com/Docs/Guide?id=7");
    expect(normalizeSourceUrl("https://example.com/")).toBe("https://example.com");
    expect(normalizeSourceUrl("https://user:pass@example.com/a")).toBe("https://example.com/a");
  });

  it("gives one page one key across scheme, mirror hosts, AMP, query order, and referral tags", () => {
    const key = normalizeSourceUrl("https://example.com/post?b=2&a=1");
    for (const variant of [
      "http://example.com/post?a=1&b=2",
      "https://www.example.com/post/?a=1&b=2",
      "https://m.example.com/post?a=1&b=2&utm_campaign=x",
      "https://amp.example.com/post/amp?b=2&a=1",
      "https://example.com:443/post?a=1&b=2&ref=aidevstack.dev",
    ]) {
      expect(normalizeSourceUrl(variant), variant).toBe(key);
    }
    expect(normalizeSourceUrl("https://en.m.wikipedia.org/wiki/Rust")).toBe(normalizeSourceUrl("https://en.wikipedia.org/wiki/Rust"));
    // Real misses from ~/.ade transcripts: a `?ref=<site>` referral tag on a GitHub page.
    expect(normalizeSourceUrl("https://github.com/openai/codex/releases?ref=aidevstack.dev"))
      .toBe(normalizeSourceUrl("https://github.com/openai/codex/releases"));
  });

  it("keeps meaningful differences apart: git refs, other ports, other hosts, a bare m. domain", () => {
    expect(normalizeSourceUrl("https://api.github.com/repos/o/r/contents/a?ref=main"))
      .not.toBe(normalizeSourceUrl("https://api.github.com/repos/o/r/contents/a?ref=v1.2.3"));
    expect(normalizeSourceUrl("https://example.com:8443/a")).not.toBe(normalizeSourceUrl("https://example.com/a"));
    expect(normalizeSourceUrl("https://docs.example.com/a")).not.toBe(normalizeSourceUrl("https://example.com/a"));
    expect(normalizeSourceUrl("https://m.co/a")).toBe("https://m.co/a");
  });

  it("keeps path case and distinct paths apart", () => {
    expect(normalizeSourceUrl("https://github.com/Acme/Repo")).not.toBe(normalizeSourceUrl("https://github.com/acme/repo"));
  });

  it("rejects non-web schemes", () => {
    for (const value of ["file:///etc/passwd", "javascript:alert(1)", "data:text/plain,hi", "not a url", ""]) {
      expect(normalizeSourceUrl(value)).toBeNull();
    }
  });
});

describe("boundChatSourceRefs / webSourceRefsFromValue", () => {
  it("drops unusable refs, dedupes by normalized URL, clips, and caps", () => {
    const refs = boundChatSourceRefs([
      { kind: "web_search_result", url: "https://a.dev/x#1", title: "A" },
      { kind: "web_search_result", url: "https://www.a.dev/x/", title: "dupe" },
      { kind: "web_search_result", url: "javascript:alert(1)" },
      { kind: "citation" },
      { kind: "file", path: "/repo/MEMORY.md", lineStart: 3, lineEnd: 9, snippet: "x".repeat(5_000) },
    ]);
    expect(refs.map((ref) => ref.url ?? ref.path)).toEqual(["https://a.dev/x#1", "/repo/MEMORY.md"]);
    expect(refs[1]!.snippet!.length).toBeLessThanOrEqual(400);
    const many = boundChatSourceRefs(
      Array.from({ length: 50 }, (_, index) => ({ kind: "web_search_result" as const, url: `https://a.dev/${index}` })),
    );
    expect(many).toHaveLength(20);
  });

  it("rejects credential-bearing source URLs before they can be synced or opened", () => {
    expect(boundChatSourceRefs([
      { kind: "citation", url: "https://user:secret@example.com/private" },
    ])).toEqual([]);
    expect(boundChatSourceRefs([
      { kind: "citation", url: "https://example.com/public" },
    ])).toEqual([{ kind: "citation", url: "https://example.com/public" }]);
  });

  it("walks wrappers and JSON strings, never prose", () => {
    const refs = webSourceRefsFromValue(
      { status: "success", value: { references: [{ title: "Ref", url: "https://r.dev", chunk: "excerpt" }] } },
      "web_search_result",
      { query: "q" },
    );
    expect(refs).toEqual([{ kind: "web_search_result", url: "https://r.dev", title: "Ref", snippet: "excerpt", query: "q" }]);
    expect(webSourceRefsFromValue(JSON.stringify([{ link: "https://j.dev" }]), "fetched_url")).toHaveLength(1);
    expect(webSourceRefsFromValue("see https://prose.dev for details", "fetched_url")).toEqual([]);
  });
});

describe("deriveChatSources", () => {
  it("dedupes web results and page actions across events; queries are metadata, not items", () => {
    const sources = deriveChatSources([
      envelope({
        type: "web_search",
        query: "codex releases",
        actions: [{ type: "open_page", url: "https://openai.com/index/codex#top" }],
        results: [
          { url: "https://www.openai.com/index/codex/?utm_medium=feed", title: "Codex", snippet: "Plans." },
          { url: "https://platform.openai.com/docs/codex", title: "Codex API docs" },
        ],
        itemId: "search-1",
        turnId: "turn-1",
        status: "completed",
      }),
      envelope({
        type: "web_search",
        query: "codex pricing",
        results: [{ url: "https://openai.com/index/codex", title: "Codex pricing and plans" }],
        itemId: "search-2",
        turnId: "turn-2",
        status: "completed",
      }, 2),
      envelope({ type: "web_search", query: "only a query", itemId: "search-3", turnId: "turn-2", status: "completed" }, 3),
    ], { provider: "codex" });

    expect(sources.web.map((source) => source.normalizedUrl)).toEqual([
      "https://openai.com/index/codex",
      "https://platform.openai.com/docs/codex",
    ]);
    const codex = sources.web[0]!;
    expect(codex.title).toBe("Codex pricing and plans");
    expect(codex.kinds).toEqual(["fetched_url", "web_search_result"]);
    expect(codex.queries).toEqual(["codex releases", "codex pricing"]);
    expect(codex.turnIds).toEqual(["turn-1", "turn-2"]);
    expect(codex.itemIds).toEqual(["search-1", "search-2"]);
    expect(codex.provider).toBe("codex");
    expect(codex.domain).toBe("openai.com");
    expect(codex.firstSeenAt).toBe("2026-09-23T00:00:01.000Z");
    expect(sources.total).toBe(2);
    expect(sources.sources.some((source) => source.title === "only a query")).toBe(false);
  });

  it("skips failed web searches and failed tool results", () => {
    const sources = deriveChatSources([
      envelope({
        type: "web_search",
        query: "x",
        results: [{ url: "https://failed.dev" }],
        itemId: "s",
        status: "failed",
      }),
      envelope({
        type: "tool_result",
        tool: "WebFetch",
        result: "error",
        sources: [{ kind: "fetched_url", url: "https://failed-fetch.dev" }],
        itemId: "t",
        status: "failed",
      }, 2),
    ]);
    expect(sources.total).toBe(0);
  });

  it("groups cited first, then web, files, apps; citations from `sources` events are cited", () => {
    const sources = deriveChatSources([
      envelope({
        type: "user_message",
        text: "Use these",
        attachments: [{ type: "file", path: "/repo/spec.md" }, { type: "file", path: "/repo/spec.md" }],
      }),
      envelope({
        type: "tool_result",
        tool: "webFetch",
        result: {},
        sources: [{ kind: "fetched_url", url: "https://docs.dev/a", title: "Docs A" }],
        itemId: "fetch-1",
        turnId: "turn-1",
        status: "completed",
      }, 2),
      envelope({
        type: "sources",
        sources: [
          { kind: "citation", url: "https://docs.dev/a#section", cited: true, snippet: "quoted" },
          { kind: "file", path: "/mem/MEMORY.md", lineStart: 4, lineEnd: 8, cited: true },
        ],
        itemId: "msg-1",
        turnId: "turn-1",
      }, 3),
      envelope({
        type: "tool_call",
        tool: "linear:list_issues",
        args: {},
        mcp: { server: "linear", tool: "list_issues", appContext: { appName: "Linear", actionName: "List issues" } },
        itemId: "mcp-1",
        turnId: "turn-1",
      }, 4),
    ]);

    expect(sources.cited.map((source) => source.url ?? source.path)).toEqual(["https://docs.dev/a", "/mem/MEMORY.md"]);
    expect(sources.cited[0]!.kinds).toEqual(["fetched_url", "citation"]);
    expect(sources.cited[0]!.title).toBe("Docs A");
    expect(sources.web).toEqual([]);
    expect(sources.files.map((source) => source.title)).toEqual(["spec.md"]);
    expect(sources.apps).toEqual([expect.objectContaining({ title: "Linear", detail: "List issues" })]);
    expect(chatSourceSubtitle(sources.cited[1]!)).toBe("/mem/MEMORY.md:4-8");
  });

  it("marks a source cited when an assistant answer links to it, across fragments and turns", () => {
    const events = [
      envelope({ type: "user_message", text: "research", turnId: "turn-1" }),
      envelope({
        type: "tool_result",
        tool: "WebSearch",
        result: {},
        sources: [
          { kind: "web_search_result", url: "https://www.augmentcode.com/guides/what-is-an-agentic-development-environment", title: "Augment" },
          { kind: "web_search_result", url: "https://docs.letta.com/guides/ade/overview/", title: "Letta" },
          { kind: "web_search_result", url: "https://en.wikipedia.org/wiki/Foo_(bar)", title: "Wiki" },
          { kind: "web_search_result", url: "https://arxiv.org/abs/1", title: "Never linked" },
        ],
        itemId: "search-1",
        turnId: "turn-1",
        status: "completed",
      }, 2),
      // A markdown link streamed across two fragments of one message.
      envelope({ type: "text", text: "Sources:\n- [Augment](https://www.augmentcode.com/guides/what-is-an-a", messageId: "m1", turnId: "turn-1" }, 3),
      envelope({ type: "text", text: "gentic-development-environment)\n", messageId: "m1", turnId: "turn-1" }, 4),
      // A later (internal) turn: a bare URL with a trailing period, and a
      // wiki link whose parentheses belong to the URL.
      envelope({
        type: "text",
        text: "See https://docs.letta.com/guides/ade/overview. Also [wiki](https://en.wikipedia.org/wiki/Foo_(bar)).",
        turnId: "claude-idle-1",
      }, 5),
      // A link to a page no tool touched does not become a source.
      envelope({ type: "text", text: "[elsewhere](https://elsewhere.dev/x)", messageId: "m3", turnId: "claude-idle-1" }, 6),
      // A user message linking a source is not a citation.
      envelope({ type: "user_message", text: "what about https://arxiv.org/abs/1 ?", turnId: "turn-2" }, 7),
    ];
    const sources = deriveChatSources(events);
    expect(sources.cited.map((source) => source.title)).toEqual(["Augment", "Letta", "Wiki"]);
    expect(sources.web.map((source) => source.title)).toEqual(["Never linked"]);
    expect(sources.total).toBe(4);
    // Linking changes the group only; the per-turn count is what the turn used.
    expect(sources.byTurn.get("turn-1")).toHaveLength(4);
    expect(sources.byTurn.has("claude-idle-1")).toBe(false);
  });

  it("reads markdown links, autolinks, and bare URLs with the source URL normalization", () => {
    expect([...linkedSourceUrls(
      "Read [A](HTTPS://WWW.A.dev/Docs/?utm_source=x#top), <https://b.dev/path/>, and https://c.dev/q?id=1, then `https://d.dev`.",
    )]).toEqual(["https://a.dev/Docs", "https://b.dev/path", "https://c.dev/q?id=1", "https://d.dev"]);
    expect([...linkedSourceUrls("**https://e.dev/x**")]).toEqual(["https://e.dev/x"]);
    expect(linkedSourceUrls("no links here, file:///etc/passwd").size).toBe(0);
  });

  it("counts per turn without attachments or apps", () => {
    const events = [
      envelope({ type: "user_message", text: "hi", turnId: "turn-1", attachments: [{ type: "file", path: "/a.md" }] }),
      envelope({
        type: "tool_call",
        tool: "github:search",
        args: {},
        mcp: { server: "github", tool: "search" },
        itemId: "m",
        turnId: "turn-1",
      }, 2),
      envelope({
        type: "web_search",
        query: "q",
        results: [{ url: "https://a.dev" }, { url: "https://b.dev" }],
        itemId: "w",
        turnId: "turn-1",
        status: "completed",
      }, 3),
      envelope({
        type: "web_search",
        query: "q2",
        results: [{ url: "https://a.dev/" }],
        itemId: "w2",
        turnId: "turn-2",
        status: "completed",
      }, 4),
    ];
    const derived = deriveChatSources(events);
    expect([...derived.byTurn].map(([turnId, list]) => [turnId, list.length])).toEqual([
      ["turn-1", 2],
      ["turn-2", 1],
    ]);
    expect(derived.apps.map((source) => source.title)).toEqual(["github"]);
    expect(derived.total).toBe(4);
    expect(deriveChatSources([]).total).toBe(0);
  });

  it("keeps MCP connectors and JSON result URLs, excluding node_repl plumbing", () => {
    const mcp = { server: "github", tool: "search_issues", appContext: { appName: "GitHub", actionName: "Search issues" } };
    const sources = deriveChatSources([
      envelope({ type: "tool_call", tool: "github:search_issues", args: {}, mcp, itemId: "mcp-1" }),
      envelope({
        type: "tool_result",
        tool: "github:search_issues",
        result: { items: [{ title: "Issue 56", url: "https://github.com/acme/ade/issues/56#x" }, { url: "file:///tmp/secret" }] },
        itemId: "mcp-1",
        status: "completed",
      }, 2),
      envelope({ type: "tool_call", tool: "node_repl:js", args: {}, mcp: { server: "node_repl", tool: "js" }, itemId: "n" }, 3),
      envelope({ type: "tool_result", tool: "docs:read", result: "See https://prose.dev in prose.", itemId: "p", status: "completed" }, 4),
    ]);
    expect(sources.apps.map((source) => source.title)).toEqual(["GitHub", "docs"]);
    expect(sources.web.map((source) => source.url)).toEqual(["https://github.com/acme/ade/issues/56#x"]);
    expect(sources.web[0]!.title).toBe("Issue 56");
  });

  it("puts every source in exactly one group, with Cited winning over Web and Files", () => {
    const sources = deriveChatSources([
      envelope({ type: "web_search", query: "q", results: [{ url: "https://a.dev/x", title: "A" }, { url: "https://b.dev", title: "B" }], itemId: "w", turnId: "t", status: "completed" }),
      envelope({ type: "tool_result", tool: "WebFetch", result: "", sources: [{ kind: "fetched_url", url: "http://www.a.dev/x/" }], itemId: "f", turnId: "t", status: "completed" }, 2),
      envelope({ type: "sources", sources: [{ kind: "file", path: "/m/MEMORY.md", cited: true }], itemId: "m", turnId: "t" }, 3),
      envelope({ type: "user_message", text: "see", attachments: [{ type: "file", path: "/m/MEMORY.md" }] }, 4),
      envelope({ type: "text", text: "Per [A](https://a.dev/x) it works.", itemId: "answer", turnId: "t" }, 5),
    ]);
    const grouped = [...sources.cited, ...sources.web, ...sources.files, ...sources.apps].map((source) => source.id);
    expect(grouped).toHaveLength(sources.total);
    expect(new Set(grouped).size).toBe(sources.total);
    expect(sources.cited.map((source) => source.url ?? source.path)).toEqual(["https://a.dev/x", "/m/MEMORY.md"]);
    expect(sources.web.map((source) => source.url)).toEqual(["https://b.dev"]);
    expect(sources.files).toEqual([]);
  });

  it("owner's '20 sites' chat: an untitled root fetch no longer prints its domain twice", () => {
    // Trimmed from ~/Projects/ADE/.ade/transcripts/00ed2037-….chat.jsonl: Claude
    // WebFetch results carry only a URL. Root URLs fell back to the domain as the
    // title and the row printed the domain again under it (13 of 22 rows).
    const turnId = "bb8417a7-7663-4425-9695-867f62daa06c";
    const fetched = (itemId: string, url: string, sequence: number) => envelope({
      type: "tool_result",
      tool: "WebFetch",
      result: "# Overview",
      sources: [{ kind: "fetched_url", url }],
      itemId,
      logicalItemId: itemId,
      turnId,
      status: "completed",
    }, sequence);
    const sources = deriveChatSources([
      fetched("toolu_01VwXH7TVduSJgweCbMFdCCh", "https://www.deepseek.com", 1),
      fetched("toolu_01E9uzqxLn14BmARX6jQCnLf", "https://www.anthropic.com/research", 2),
      fetched("toolu_01W6KEu5SbJvKLyjn9GqjJvm", "https://windsurf.com/", 3),
      fetched("toolu_017mab2yfBTYcw7wqYgfYcdw", "https://cursor.com/", 4),
    ]).sources;
    expect(sources.map((source) => [source.title, chatSourceSubtitle(source)])).toEqual([
      ["deepseek.com", null],
      ["anthropic.com/research", null],
      ["windsurf.com", null],
      ["cursor.com", null],
    ]);
    // A real title still gets its domain beside it.
    const [titled] = deriveChatSources([
      envelope({ type: "web_search", query: "q", results: [{ url: "https://www.deepseek.com", title: "DeepSeek" }], itemId: "w", status: "completed" }),
    ]).sources;
    expect(chatSourceSubtitle(titled!)).toBe("deepseek.com");
  });

  it("draws a domain or file initial instead of a remote favicon", () => {
    const [web] = deriveChatSources([
      envelope({ type: "web_search", query: "q", results: [{ url: "https://www.zed.dev" }], itemId: "w", status: "completed" }),
    ]).sources;
    expect(chatSourceInitial(web!)).toBe("Z");
    expect(chatSourceInitial({ title: "x", path: "/repo/readme.md" })).toBe("R");
  });

  it("matches full recompute across incremental tail text deltas, scenes, interrupts, queue recoveries, and sources", () => {
    const emptySet = new Set<string>();
    const receiptIdentity = (event: Extract<AgentChatEvent, { type: "interrupt_receipt" }>) =>
      `${event.turnId ?? ""}:${event.recoveryId ?? ""}`;
    const env = (event: AgentChatEvent, seq: number): AgentChatEventEnvelope => envelope(event, seq);

    const initial: AgentChatEventEnvelope[] = [
      env({ type: "user_message", turnId: "t1", text: "Investigate https://docs.example.com/a" }, 1),
      env({ type: "tool_call", turnId: "t1", itemId: "tc1", tool: "Read", args: { file_path: "/a.ts" } }, 2),
      env({ type: "tool_result", turnId: "t1", itemId: "tc1", tool: "Read", status: "completed", result: "ok" }, 3),
      env({
        type: "interrupt_receipt",
        turnId: "t1",
        recoveryId: "rec-1",
        stillQueuedUuids: [],
        known: [],
      }, 4),
      env({ type: "done", turnId: "t1", status: "interrupted" }, 5),
      env({
        type: "queue_recovery",
        recoveryId: "rec-1",
        state: "available",
        messageCount: 1,
        expiresAt: "2026-12-19T18:00:00.000Z",
        stopMode: "stop_and_clear",
      }, 6),
      env({ type: "system_notice", noticeKind: "info", message: "Unsent subagent answer", status: "unsent_subagent_answer", detail: "answer-1" }, 7),
      env({ type: "user_message", turnId: "t2", text: "Continue" }, 8),
      env({ type: "text", turnId: "t2", text: "Initial reply" }, 9),
    ];

    let events = initial;
    let collapsed = collapseChatTranscriptEventsIncrementalWithContext(events, [], [], null);
    let grouped = foldTurnFailureRows(groupChatTranscriptRows(filterVisibleTranscriptRows(collapsed.rows), []));

    const steps: Array<{ delta: AgentChatEventEnvelope; expectTailOnly: boolean }> = [
      { delta: env({ type: "text", turnId: "t2", text: " with more tokens" }, 10), expectTailOnly: true },
      { delta: env({ type: "text", turnId: "t2", text: " see [spec](https://spec.example.com/v2)" }, 11), expectTailOnly: true },
      { delta: env({ type: "text", turnId: "t2", text: "\n```scene\n{}\n```" }, 12), expectTailOnly: false },
      { delta: env({ type: "done", turnId: "t2", status: "completed" }, 13), expectTailOnly: false },
      {
        delta: env({
          type: "queue_recovery",
          recoveryId: "rec-1",
          state: "restored",
          messageCount: 1,
          expiresAt: "2026-12-19T18:00:00.000Z",
          stopMode: "stop_and_clear",
        }, 14),
        expectTailOnly: false,
      },
      { delta: env({ type: "user_message", turnId: "t3", text: "answer-1" }, 15), expectTailOnly: false },
      { delta: env({ type: "text", turnId: "t3", text: "Starting t3" }, 16), expectTailOnly: false },
      { delta: env({ type: "text", turnId: "t3", text: " streaming delta" }, 17), expectTailOnly: true },
      { delta: env({ type: "text", turnId: "t3", text: "\n~~~ SCENE\n{}\n~~~" }, 18), expectTailOnly: false },
    ];

    for (const step of steps) {
      const nextEvents = [...events, step.delta];
      recordAgentChatLiveAppend(nextEvents, { base: events, appendedFrom: events.length, replacedIndexes: [] });
      const nextCollapsed = collapseChatTranscriptEventsIncrementalWithContext(
        nextEvents,
        events,
        collapsed.rows,
        collapsed.context,
      );
      const isTail = detectTailOnlyTextGrowth(collapsed.rows, nextCollapsed.rows);
      expect(isTail).toBe(step.expectTailOnly);

      const fullGrouped = foldTurnFailureRows(
        groupChatTranscriptRows(filterVisibleTranscriptRows(nextCollapsed.rows), grouped),
      );
      if (isTail) {
        const patched = patchTailRow(grouped, nextCollapsed.rows[nextCollapsed.rows.length - 1]!);
        expect(patched).not.toBeNull();
        expect(isTailOnlyTextGroupedPatch(grouped, patched!)).toBe(true);
        expect(patched).toEqual(fullGrouped);
        grouped = patched!;
      } else {
        grouped = fullGrouped;
      }

      const freshCopy = nextEvents.slice();
      expect(deriveChatSources(nextEvents)).toEqual(deriveChatSources(freshCopy));
      expect(deriveStaleInterruptReceiptsIncremental(nextEvents, receiptIdentity)).toEqual(
        deriveStaleInterruptReceiptsIncremental(freshCopy, receiptIdentity),
      );
      expect(deriveSentSubagentAnswersIncremental(nextEvents, "unsent_subagent_answer", emptySet)).toEqual(
        deriveSentSubagentAnswersIncremental(freshCopy, "unsent_subagent_answer", emptySet),
      );
      expect(deriveSettledQueueRecoveryIdsIncremental(nextEvents, emptySet)).toEqual(
        deriveSettledQueueRecoveryIdsIncremental(freshCopy, emptySet),
      );

      events = nextEvents;
      collapsed = nextCollapsed;
    }

    expect(deriveStaleInterruptReceiptsIncremental(events, receiptIdentity).has("t1:rec-1")).toBe(true);
    expect(deriveSentSubagentAnswersIncremental(events, "unsent_subagent_answer", emptySet).has("answer-1")).toBe(true);
    expect(deriveSettledQueueRecoveryIdsIncremental(events, emptySet).has("rec-1")).toBe(true);
  });

  it("stitches same-messageId fragments across async updates and leaked child rows but respects parent tools", () => {
    // A usage sample must not split an answer or make a later approval transparent.
    const reply = { type: "text", turnId: "build", messageId: "answer" } as const;
    const sample: AgentChatEvent = { type: "context_usage", turnId: "build", origin: "live", usage: {
      categories: [], totalTokens: 100, maxTokens: 1000, percentage: 10,
    } };
    const buildRows = collapseChatTranscriptEvents([
      envelope({ ...reply, text: "**Type" }, 1),
      envelope(sample, 2),
      envelope({ ...reply, text: "Script** passed." }, 3),
      envelope(sample, 4),
      envelope({ ...reply, text: "\n\nPlease ap" }, 5),
      envelope({ type: "system_notice", turnId: "build", noticeKind: "info", message: "Background work complete" }, 6),
      envelope({ ...reply, text: "prove" }, 7),
      envelope(sample, 8),
      envelope({ type: "approval_request", turnId: "build", itemId: "apr", kind: "command", description: "Run deploy" }, 9),
      envelope({ ...reply, text: "All done." }, 10),
      envelope({ type: "done", turnId: "build", status: "completed" }, 11),
    ]);
    expect(buildRows.flatMap(({ event }) => event.type === "text" ? [event.text] : []))
      .toEqual(["**TypeScript** passed.\n\nPlease approve", "All done."]);

    // A provider flush between the name and its closing Markdown must
    // produce the same reply as a single delta.
    const splitBold = collapseChatTranscriptEvents([
      envelope({ ...reply, text: "**Type" }, 1),
      envelope({ type: "system_notice", turnId: "build", noticeKind: "info", message: "Background work complete" }, 2),
      envelope({ ...reply, text: "Script" }, 3),
      envelope({ ...reply, text: "** passed." }, 4),
    ]);
    expect(splitBold.flatMap(({ event }) => event.type === "text" ? [event.text] : []))
      .toEqual(["**TypeScript** passed."]);

    const childToolId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:call_42";
    const swarmRows = collapseChatTranscriptEvents([
      envelope({ type: "user_message", turnId: "t-swarm", text: "/swarm audit" }, 1),
      envelope({ type: "text", turnId: "t-swarm", messageId: "step-7", text: "Swarm **ro" }, 2),
      envelope({ type: "command", turnId: "t-swarm", itemId: childToolId, command: "rg foo", cwd: "/repo", output: "", status: "completed" }, 3),
      envelope({ type: "text", turnId: "t-swarm", messageId: "step-7", text: "uted/delegated** cleanly." }, 4),
      envelope({ type: "done", turnId: "t-swarm", status: "completed" }, 5),
    ]);
    const swarmTexts = swarmRows.filter((row) => row.event.type === "text").map((row) => (row.event as Extract<AgentChatEvent, { type: "text" }>).text);
    expect(swarmTexts).toEqual(["Swarm **routed/delegated** cleanly."]);

    // A normal parent tool call keeps pre- and post-tool text distinct even
    // when the pre-tool line lacks terminal punctuation and the post-tool
    // reply begins with a lowercase word.
    const parentRows = collapseChatTranscriptEvents([
      envelope({ type: "user_message", turnId: "t-parent", text: "search docs" }, 1),
      envelope({ type: "text", turnId: "t-parent", messageId: "msg-1", text: "Checking the config" }, 2),
      envelope({ type: "web_search", turnId: "t-parent", itemId: "search-1", query: "daex", status: "completed" }, 3),
      envelope({ type: "text", turnId: "t-parent", messageId: "msg-1", text: "found the issue." }, 4),
      envelope({ type: "done", turnId: "t-parent", status: "completed" }, 5),
    ]);
    const parentTexts = parentRows.filter((row) => row.event.type === "text").map((row) => (row.event as Extract<AgentChatEvent, { type: "text" }>).text);
    expect(parentTexts).toEqual(["Checking the config", "found the issue."]);

    // Separate sentences around an approval prompt stay below the prompt rather
    // than merging above it, while leaked child splits between finished
    // sentences preserve a paragraph break.
    const approvalRows = collapseChatTranscriptEvents([
      envelope({ type: "user_message", turnId: "t-approval", text: "deploy" }, 1),
      envelope({ type: "text", turnId: "t-approval", messageId: "msg-2", text: "Please approve the deploy." }, 2),
      envelope({ type: "approval_request", turnId: "t-approval", itemId: "apr-1", kind: "command", description: "Run deploy" }, 3),
      envelope({ type: "text", turnId: "t-approval", messageId: "msg-2", text: "All done." }, 4),
      envelope({ type: "done", turnId: "t-approval", status: "completed" }, 5),
    ]);
    expect(approvalRows.filter((row) => row.event.type === "text").map((row) => (row.event as Extract<AgentChatEvent, { type: "text" }>).text))
      .toEqual(["Please approve the deploy.", "All done."]);

    const sentenceSwarmRows = collapseChatTranscriptEvents([
      envelope({ type: "user_message", turnId: "t-swarm-2", text: "/swarm" }, 1),
      envelope({ type: "text", turnId: "t-swarm-2", messageId: "step-8", text: "First step done." }, 2),
      envelope({ type: "command", turnId: "t-swarm-2", itemId: childToolId, command: "ls", cwd: "/repo", output: "", status: "completed" }, 3),
      envelope({ type: "text", turnId: "t-swarm-2", messageId: "step-8", text: "Next step ready." }, 4),
      envelope({ type: "done", turnId: "t-swarm-2", status: "completed" }, 5),
    ]);
    expect(sentenceSwarmRows.filter((row) => row.event.type === "text").map((row) => (row.event as Extract<AgentChatEvent, { type: "text" }>).text))
      .toEqual(["First step done.\n\nNext step ready."]);

    const codeSwarmRows = collapseChatTranscriptEvents([
      envelope({ type: "user_message", turnId: "t-swarm-3", text: "/swarm" }, 1),
      envelope({ type: "text", turnId: "t-swarm-3", messageId: "step-9", text: "Use `obj." }, 2),
      envelope({ type: "command", turnId: "t-swarm-3", itemId: childToolId, command: "ls", cwd: "/repo", output: "", status: "completed" }, 3),
      envelope({ type: "text", turnId: "t-swarm-3", messageId: "step-9", text: "method()` next." }, 4),
      envelope({ type: "done", turnId: "t-swarm-3", status: "completed" }, 5),
    ]);
    expect(codeSwarmRows.filter((row) => row.event.type === "text").map((row) => (row.event as Extract<AgentChatEvent, { type: "text" }>).text))
      .toEqual(["Use `obj.method()` next."]);
  });
});

describe("collapseChatTranscriptEvents partial-window steers", () => {
  it.each(["context_compact", "codex_context_compaction"] as const)("keeps %s after a Lead reply or quiet wake on reload", (type) => {
    const turnId = "reduced";
    const events = [
      envelope({ type: "user_message", text: "Check this", turnId }, 1),
      envelope({ type, turnId, trigger: "auto", state: "started" }, 2),
      envelope({ type, turnId, trigger: "auto", state: "completed" }, 3),
      envelope({ type: "text", turnId, messageId: "answer", text: "Checked." }, 4),
    ];
    for (const quiet of [true, false]) {
      const history = [...events, envelope({ type: "done", status: "completed", turnId, quiet: quiet || undefined }, 5)];
      const rows = groupChatTranscriptRows(filterVisibleTranscriptRows(collapseChatTranscriptEvents(history)), []);
      const lead = leadTranscriptRows(rows);
      const reduction = lead.filter((row) => row.event.type === "context_compact");
      expect(reduction.map((row) => row.event)).toEqual([expect.objectContaining({ state: "completed" })]);
      const folds = deriveChatTranscriptTurnFolds(lead, new Map(), (row) => isLeadCompactionResult(row.event));
      expect(folds.some((fold) => fold.hiddenKeys.has(reduction[0]!.key))).toBe(false);
      if (!quiet) expect(deriveChatTranscriptTurnFolds(rows, new Map()).some((fold) => fold.hiddenKeys.has(reduction[0]!.key))).toBe(true);
    }
  });

  it("hides orphan Codex unprocessed steer transitions in partial tail windows until their original accepted message loads", () => {
    const earlierAccepted = envelope({
      type: "user_message",
      turnId: "turn-long",
      steerId: "steer-early",
      deliveryState: "accepted",
      text: "whoops forgot to attach the ad, here it is",
    }, 10);
    const tailReply = envelope({
      type: "text",
      turnId: "turn-long",
      messageId: "reply-tail",
      text: "Finished analyzing all 24 cases.",
    }, 500);
    const tailUnprocessed = envelope({
      type: "user_message",
      turnId: "turn-long",
      steerId: "steer-early",
      deliveryState: "unprocessed",
      text: "whoops forgot to attach the ad, here it is",
    }, 501);
    const tailDone = envelope({
      type: "done",
      turnId: "turn-long",
      status: "completed",
    }, 502);

    // Partial tail window (`hasOlderHistory: true`): the earlier `accepted`
    // bubble sits above the window, so the late `unprocessed` transition must
    // not materialize a ghost bubble at the bottom of the thread.
    const partialEvents = [tailReply, tailUnprocessed, tailDone];
    const partialIncremental = collapseChatTranscriptEventsIncrementalWithContext(
      partialEvents,
      [],
      [],
      null,
      { hasOlderHistory: true },
    );
    expect(partialIncremental.rows.some((row) => row.event.type === "user_message")).toBe(false);

    // Flipping `hasOlderHistory` to false on the same events invalidates the
    // incremental cache and restores the row.
    const flippedIncremental = collapseChatTranscriptEventsIncrementalWithContext(
      partialEvents,
      partialEvents,
      partialIncremental.rows,
      partialIncremental.context,
      { hasOlderHistory: false },
    );
    expect(flippedIncremental.rows.filter((row) => row.event.type === "user_message")).toHaveLength(1);

    // A steer accepted INSIDE the current partial window still updates in place.
    const inWindowAccepted = envelope({
      type: "user_message",
      turnId: "turn-long",
      steerId: "steer-here",
      deliveryState: "accepted",
      text: "check this too",
    }, 503);
    const inWindowUnprocessed = envelope({
      type: "user_message",
      turnId: "turn-long",
      steerId: "steer-here",
      deliveryState: "unprocessed",
      text: "check this too",
    }, 504);
    const inWindowRows = collapseChatTranscriptEvents(
      [tailReply, inWindowAccepted, inWindowUnprocessed, tailDone],
      { hasOlderHistory: true },
    );
    const inWindowUserRows = inWindowRows.filter((row) => row.event.type === "user_message");
    expect(inWindowUserRows).toHaveLength(1);
    expect((inWindowUserRows[0]!.event as Extract<AgentChatEvent, { type: "user_message" }>).deliveryState).toBe("unprocessed");

    // No RPC answer yet. The transport submission anchors the later updates.
    const submitted = { type: "user_message", turnId: "turn-long", steerId: "pending", text: "Follow up" } as const;
    const pending = [tailReply, envelope({ ...submitted, deliveryState: "submitted" }, 503),
      envelope({ ...submitted, deliveryState: "unconfirmed" }, 504), tailDone];
    for (const received of [false, true]) {
      if (received) pending.push(envelope({ ...submitted, deliveryState: "processed" }, 505));
      const bubbles = collapseChatTranscriptEvents(pending, { hasOlderHistory: true }).filter((row) => row.event.type === "user_message");
      expect(bubbles.map((row) => row.event)).toEqual([expect.objectContaining({ deliveryState: received ? "processed" : "unconfirmed" })]);
    }

    // Once older history loads (both `accepted` and `unprocessed` present), the
    // bubble renders once at its true earlier position with `unprocessed` merged.
    const fullRows = collapseChatTranscriptEvents([earlierAccepted, tailReply, tailUnprocessed, tailDone], { hasOlderHistory: false });
    const fullUserIndex = fullRows.findIndex((row) => row.event.type === "user_message");
    const fullReplyIndex = fullRows.findIndex((row) => row.event.type === "text");
    expect(fullUserIndex).toBe(0);
    expect(fullReplyIndex).toBeGreaterThan(fullUserIndex);
    expect(fullRows.filter((row) => row.event.type === "user_message")).toHaveLength(1);
    expect((fullRows[fullUserIndex]!.event as Extract<AgentChatEvent, { type: "user_message" }>).deliveryState).toBe("unprocessed");
  });
});
