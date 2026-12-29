import { describe, expect, it } from "vitest";
import {
  addCtoReactionFeedback,
  ctoReactableMessage,
  ctoReactionFeedbackSection,
  ctoReactionFeedbackSinceLastTurn,
  parseCtoReactionFeedback,
  recordCtoReactionChange,
  removeCtoReactionFeedback,
  restoreCtoReactionFeedback,
  settleCtoReactionFeedback,
  stageCtoReactionFeedback,
  type CtoReactionFeedback,
  type CtoReactionFeedbackQueue,
} from "./ctoReactionFeedback";
import { buildCtoReactionWakePrompt } from "./ctoReactionActions";
import {
  newCtoQuietTurnState,
  ctoSilentPersonTurnFallback,
  isDelegationToolName,
  isNoReplyToolName,
  startCtoQuietTurn,
  stepCtoQuietTurn,
} from "./ctoQuietTurn";
import { leadWakeEndsQuiet, newLeadWakeTurn, stepLeadWakeTurn } from "./leadQuietTurn";
import { commandIsOnlyLeadStatus } from "./readOnlyShellCommand";
import { assistantReactionPartId, type AgentChatEvent } from "../../../shared/types/chat";

describe("the CTO's untold reactions", () => {
  it("a send clears only what it told, a refused send gives it back, and the saved list survives a restart", () => {
    const queue: CtoReactionFeedbackQueue = { pending: [], staged: null };
    addCtoReactionFeedback(queue.pending, { targetKey: "message:m-1", emoji: "👍", quote: "Intro" });

    // The context is built, then the person reacts again while it is sent:
    // a new message, and a newer emoji on the message already told.
    const section = stageCtoReactionFeedback(queue);
    expect(section).toContain('👍 (got it) on: "Intro"');
    addCtoReactionFeedback(queue.pending, { targetKey: "message:m-2", emoji: "👎", quote: "Plan" });
    addCtoReactionFeedback(queue.pending, { targetKey: "message:m-1", emoji: "❤️", quote: "Intro" });

    // A send that did not deliver the section keeps everything.
    settleCtoReactionFeedback(queue, false);
    expect(queue.pending.map((item) => `${item.targetKey} ${item.emoji}`)).toEqual([
      "message:m-2 👎",
      "message:m-1 ❤️",
    ]);
    expect(queue.staged).toBeNull();

    // A delivered send clears what it told, never what came in after.
    stageCtoReactionFeedback(queue);
    addCtoReactionFeedback(queue.pending, { targetKey: "message:m-3", emoji: "🎉", quote: "Done" });
    const told = settleCtoReactionFeedback(queue, true);
    expect(queue.pending).toEqual([{ targetKey: "message:m-3", emoji: "🎉", quote: "Done" }]);

    // The provider then refuses that send: what it told comes back, but a
    // newer reaction on the same message stays instead.
    addCtoReactionFeedback(queue.pending, { targetKey: "message:m-1", emoji: "😂", quote: "Intro" });
    restoreCtoReactionFeedback(queue, told);
    expect(queue.pending.map((item) => `${item.targetKey} ${item.emoji}`)).toEqual([
      "message:m-2 👎",
      "message:m-3 🎉",
      "message:m-1 😂",
    ]);

    // The chat state saves `pending` as JSON; a restart reads it back.
    const saved = JSON.parse(JSON.stringify([
      ...queue.pending,
      { targetKey: "message:m-4", emoji: "❤", quote: "Thanks" },
      { targetKey: "message:m-5", emoji: "🦄", quote: "x" },
      { targetKey: "", emoji: "👍", quote: "x" },
      "junk",
    ])) as unknown[];
    expect(parseCtoReactionFeedback(saved)).toEqual([
      { targetKey: "message:m-2", emoji: "👎", quote: "Plan" },
      { targetKey: "message:m-3", emoji: "🎉", quote: "Done" },
      { targetKey: "message:m-1", emoji: "😂", quote: "Intro" },
      { targetKey: "message:m-4", emoji: "❤️", quote: "Thanks" },
    ]);
  });

  it("tracks per-part reactions, removals, and formats exact part quotes for the scout", () => {
    const quote = "Should I start an agent on it now?";
    const part = { id: assistantReactionPartId(quote), quote };
    const events: AgentChatEvent[] = [
      { type: "text", messageId: "m-1", turnId: "t-1", text: `Looks good. ${quote}` },
      { type: "done", turnId: "t-1", status: "completed" },
      { type: "assistant_message_reaction", targetKey: "message:m-1", emoji: "👍", part },
      { type: "assistant_message_reaction", targetKey: "message:m-1", emoji: "🔥" },
      { type: "assistant_message_reaction", targetKey: "message:m-1", emoji: "", removed: true },
    ];
    const info = ctoReactableMessage(events, "message:m-1");
    expect(info?.current).toBeNull();
    expect(info?.partReactions.get(part.id)).toEqual({ id: part.id, quote, emoji: "👍" });
    expect(info?.isNewestAssistantMessage).toBe(true);

    const rebuilt = ctoReactionFeedbackSinceLastTurn(events);
    expect(rebuilt).toEqual([
      { targetKey: "message:m-1", emoji: "👍", quote: `Looks good. ${quote}`, partId: part.id, partQuote: quote },
    ]);
    expect(ctoReactionFeedbackSection(rebuilt)).toContain(`on the part "${quote}"`);

    expect(removeCtoReactionFeedback(rebuilt, "message:m-1", part.id)).toBe(true);
    expect(rebuilt).toEqual([]);
  });
});

describe("silent reaction wakes", () => {
  it("coalesces reaction adds, changes, removals, and net no-ops for silent wakes", () => {
    const pending: CtoReactionFeedback[] = [];
    // Add then remove before the scout hears -> net no-op.
    recordCtoReactionChange(pending, { targetKey: "message:m-1", emoji: "👍", previousEmoji: null, quote: "Deployed" });
    expect(pending).toHaveLength(1);
    recordCtoReactionChange(pending, { targetKey: "message:m-1", emoji: null, previousEmoji: "👍", quote: "Deployed" });
    expect(pending).toEqual([]);

    // Add then swap before the scout hears -> single entry with final emoji.
    recordCtoReactionChange(pending, { targetKey: "message:m-1", emoji: "👍", previousEmoji: null, quote: "Deployed" });
    recordCtoReactionChange(pending, { targetKey: "message:m-1", emoji: "🔥", previousEmoji: "👍", quote: "Deployed" });
    expect(pending).toEqual([{ targetKey: "message:m-1", emoji: "🔥", quote: "Deployed" }]);

    // Removing or changing a reaction the scout ALREADY saw stays in pending.
    const afterSeen: CtoReactionFeedback[] = [];
    recordCtoReactionChange(afterSeen, { targetKey: "message:m-2", emoji: null, previousEmoji: "👍", quote: "Ready?" });
    recordCtoReactionChange(afterSeen, { targetKey: "message:m-3", emoji: "👎", previousEmoji: "👍", quote: "Plan" });
    const prompt = buildCtoReactionWakePrompt(afterSeen);
    expect(prompt).toContain('Removed 👍 reaction on: "Ready?"');
    expect(prompt).toContain('Changed reaction 👍 → 👎');
    expect(prompt).toContain("call noReply immediately");
  });

  it.each([
    ["Claude mcp__", "mcp__daex-cto__noReply", "mcp__daex-cto__spawnChat", undefined, undefined],
    ["Antigravity/Droid mcp_", "mcp_daex-cto_noReply", "mcp_daex-cto_spawnChat", undefined, undefined],
    ["OpenCode single-underscore", "daex-cto_noReply", "daex-cto_spawnChat", undefined, undefined],
    ["Copilot/Cursor colon", "daex-cto:noReply", "daex-cto:spawnChat", undefined, undefined],
    ["Grok double-underscore", "daex-cto__noReply", "daex-cto__spawnChat", undefined, undefined],
    ["Codex dot", "daex_cto.noReply", "daex_cto.spawnChat", undefined, undefined],
    ["ACP server badge title", "noReply (daex-cto MCP Server)", "spawnChat (daex-cto MCP Server)", undefined, undefined],
    ["Structured event.mcp", "opaque-wrapper", "call_mcp_tool", { server: "daex-cto", tool: "noReply" }, { server: "daex-cto", tool: "spawnChat" }],
  ])("matches quiet-turn noReply and delegation across provider wire shapes (%s)", (_label, noReplyTool, spawnTool, noReplyMcp, spawnMcp) => {
    const wake = newCtoQuietTurnState();
    wake.silentWakePending = true;
    startCtoQuietTurn(wake);
    expect(stepCtoQuietTurn(wake, {
      type: "tool_call",
      itemId: "tc-nr",
      tool: noReplyTool,
      args: {},
      ...(noReplyMcp ? { mcp: noReplyMcp } : {}),
    }, "opencode")).toBe(true);
    expect(wake.silentWake).toBe(true);

    const turn = newCtoQuietTurnState();
    startCtoQuietTurn(turn);
    stepCtoQuietTurn(turn, { type: "user_message", messageId: "u-1", text: "Check the PR" }, "opencode");
    stepCtoQuietTurn(turn, {
      type: "tool_call",
      itemId: "tc-sp",
      tool: spawnTool,
      args: {},
      ...(spawnMcp ? { mcp: spawnMcp } : {}),
    }, "opencode");
    expect(ctoSilentPersonTurnFallback(turn, { type: "done", turnId: "t-1", status: "completed" }))
      .toEqual({ kind: "reaction", targetKey: "message:u-1", emoji: "👀" });
  });

  it("shows the answer a scout writes when its background command ends after noReply", () => {
    const text = (value: string) => ({ type: "text" as const, text: value, turnId: "t-1" });
    const command = (status: "running" | "completed") => ({
      type: "command" as const, command: "check", cwd: "", output: "", itemId: "c-1", turnId: "t-1", status,
    });
    const quietTurn = (quiet: ReturnType<typeof newCtoQuietTurnState>["quiet"]) => {
      const turn = newCtoQuietTurnState();
      stepCtoQuietTurn(turn, { type: "user_message", messageId: "u-1", text: "What does it say?" }, "antigravity");
      stepCtoQuietTurn(turn, command("running"), "antigravity");
      turn.quiet = quiet;
      expect(stepCtoQuietTurn(turn, text("Ok."), "antigravity")).toBe(true);
      stepCtoQuietTurn(turn, command("completed"), "antigravity");
      return turn;
    };

    const answered = quietTurn({ turnId: "t-1" });
    expect(stepCtoQuietTurn(answered, text("."), "antigravity")).toBe(true);
    expect(stepCtoQuietTurn(answered, text("It says 7."), "antigravity")).toBe(false);

    // A reaction is the whole answer: the same result reopens nothing.
    expect(stepCtoQuietTurn(quietTurn({ turnId: "t-1", reaction: true }), text("Done."), "antigravity")).toBe(true);
  });

  it("never matches unrelated or third-party tools as noReply or delegation", () => {
    expect(isNoReplyToolName("other_noReply")).toBe(false);
    expect(isNoReplyToolName("mcp_other_noReply")).toBe(false);
    expect(isNoReplyToolName("daex-cto_noReplyHelper")).toBe(false);
    expect(isNoReplyToolName("noReply", { server: "third-party", tool: "noReply" })).toBe(false);
    expect(isDelegationToolName("list_agents")).toBe(false);
    expect(isDelegationToolName("my_Agent")).toBe(false);
    expect(isDelegationToolName("other_spawnChat")).toBe(false);
    expect(isDelegationToolName("spawnChat", { server: "third-party", tool: "spawnChat" })).toBe(false);
  });
});

describe("a Lead's no-reply", () => {
  // The end of any other command is news, so a doubt is a "no": news must not stay hidden.
  it.each<[string, boolean, NodeJS.Platform?]>([
    ["daex chat no-reply", true],
    ["ade chat note 'npm test && done'", true],
    ['"$DAEX_CLI_PATH" chat note "Tests pass"', true],
    ['cd "/a b" && "$ADE_CLI_PATH" chat note "Waiting" --session "$DAEX_CHAT_SESSION_ID" && daex chat no-reply', true],
    ["/bin/bash -lc 'cd repo && daex chat no-reply'", true],
    ['cd repo && npm test -- -t "chat note"', false],
    ["npm test -- chat no-reply", false],
    ["cd repo && ./daex chat note x", false],
    ["cd repo", false],
    ["cd a && cd b && daex chat no-reply", false],
    ["daex chat no-reply && npm test", false],
    ["npm test; daex chat no-reply", false],
    ["daex chat no-reply\nnpm test", false],
    ["npm test || daex chat no-reply", false],
    ["npm test | daex chat note x", false],
    ["npm test & daex chat no-reply", false],
    ["daex chat note x > out.txt", false],
    // `ledger record` and newline/semicolon-separated housekeeping are the Lead's own words too.
    ['daex ledger record "note" --key k', true],
    ['daex chat note "checking"\ndaex ledger record "note"\ndaex chat no-reply --session s', true],
    ['daex chat note "checking"; daex chat no-reply --session s', true],
    ['ps -axo pid,pcpu,command\ndaex ledger record "note"\ndaex chat no-reply --session s', false],
    ["daex ledger list", false],
    ['powershell -Command \'daex chat note "done"; daex chat no-reply --session s\'', true, "win32"],
    ['powershell -Command "daex chat note done; daex chat no-reply --session s"', true, "win32"],
    ["npm test $(daex chat no-reply)", false],
    ['daex chat note "$(npm test)"', false],
    ["daex chat note `npm test`", false],
    ["CI=1 daex chat no-reply", false],
    ["daex chat send abc hello", false],
    ["/bin/bash -lc 'daex chat note a'; npm test 'x'", false],
    ["/bin/bash -lc 'npm test && daex chat no-reply'", false],
    ["ssh box 'daex chat no-reply'", false],
    // With no wrapper on Windows the shell can be PowerShell, where a `\` escapes nothing.
    ['cd C:\\repo && "$DAEX_CLI_PATH" chat note "Tests pass"', true, "win32"],
    ["daex chat note Checking C:\\; npm test", false, "win32"],
    ["daex chat note Checking C:\\\nnpm test", false, "win32"],
    ["daex chat note Checking C:\\| npm test", false, "win32"],
  ])("takes %j for the Lead's own status words only: %s", (text, isStatus, platform = "linux") => {
    expect(commandIsOnlyLeadStatus(text, platform)).toBe(isStatus);
  });

  it("shows what a Lead writes about news that came after its no-reply, and stays quiet without it", () => {
    const step = (wake: ReturnType<typeof newLeadWakeTurn>, event: Record<string, unknown>) => stepLeadWakeTurn(wake, event as any, "claude") as any;
    const command = (status: string, id = "npm test", text = id) => ({ type: "command", itemId: id, command: text, status, output: "", cwd: "/" });
    const wake = newLeadWakeTurn();
    step(wake, command("running"));
    step(wake, command("running", "daex chat no-reply"));
    wake.silent = true;
    // Codex sends a command's output without the command's text.
    step(wake, command("running", "daex chat no-reply", "command"));
    step(wake, command("completed", "daex chat no-reply"));
    expect(step(wake, { type: "text", text: "Noted." }).metadata?.leadInternal).toBe(true);

    // The tests it started end: that alone shows nothing, its words about them do.
    const endsQuiet = (hidesRoutineWakes = true) => leadWakeEndsQuiet(wake, () => hidesRoutineWakes);
    step(wake, command("failed"));
    expect(endsQuiet()).toBe(true);
    // A word that only confirms the report is no news, in whatever pieces it streams.
    for (const text of ["Not", "ed. "]) step(wake, { type: "text", text });
    expect(endsQuiet()).toBe(true);
    expect(step(wake, { type: "text", text: "The tests fail." }).metadata?.leadInternal).toBeUndefined();
    expect(endsQuiet()).toBe(false);

    // The no-reply in one command with work: the end of that work is news. A lone "." stays hidden, one that opens a word does not get lost.
    const mixed = newLeadWakeTurn();
    step(mixed, command("running", "daex chat no-reply && npm test"));
    mixed.silent = true;
    step(mixed, command("completed", "daex chat no-reply && npm test"));
    expect(step(mixed, { type: "text", text: ".", messageId: "a" }).metadata?.leadInternal).toBe(true);
    expect(leadWakeEndsQuiet(mixed, () => true)).toBe(true);
    step(mixed, { type: "text", text: ".", messageId: "b" });
    expect(step(mixed, { type: "text", text: "env is missing", messageId: "b" })).toEqual({ type: "text", text: ".env is missing", messageId: "b" });
    expect(step(mixed, { type: "text", text: "\n\n", messageId: "b" }).metadata?.leadInternal).toBeUndefined();
    const plainQuiet = newLeadWakeTurn();
    step(plainQuiet, command("running", "cd /x && daex chat no-reply"));
    plainQuiet.silent = true;
    step(plainQuiet, command("completed", "cd /x && daex chat no-reply"));
    expect(plainQuiet.silent).toBe(true);

    // The milestone itself stays visible. Its command finishing isn't new work.
    const update = newLeadWakeTurn();
    const post = 'daex chat lead-update --text "PR merged" && daex chat no-reply';
    step(update, command("running", post));
    update.silent = true;
    const visible = step(update, { type: "text", text: "PR merged", metadata: { leadUserUpdate: true } });
    expect(visible.metadata.leadInternal).toBeUndefined();
    step(update, command("completed", post));
    expect(step(update, { type: "text", text: "PR merged" }).metadata?.leadInternal).toBe(true);

    // A command that comes in parts under one id: its last text decides, also when only its end has it.
    for (const lastRunning of ["daex chat no-reply && npm test", "command"]) {
      const parts = newLeadWakeTurn();
      step(parts, command("running", "a", "daex chat no-reply"));
      step(parts, command("running", "a", lastRunning));
      parts.silent = true;
      step(parts, command("failed", "a", "daex chat no-reply && npm test"));
      expect(step(parts, { type: "text", text: "Tests failed. Retry?" }).metadata?.leadInternal).toBeUndefined();
      expect(leadWakeEndsQuiet(parts, () => true)).toBe(false);
    }

    // The same with no no-reply at all, unless the person asked to see every wake.
    for (const [text, quiet] of [["Noted.", true], ["got it!", true], ["OK?", false], ["❌", false], ["Noted. Got it", false], [`Noted.${" ".repeat(300)}The deploy broke.`, false], ["", false]] as const) {
      const plain = newLeadWakeTurn();
      if (text) step(plain, { type: "text", text });
      expect(leadWakeEndsQuiet(plain, () => true)).toBe(quiet);
      expect(leadWakeEndsQuiet(plain, () => false)).toBe(false);
    }
  });
});
