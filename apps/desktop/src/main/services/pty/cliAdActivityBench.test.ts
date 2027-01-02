import { describe, expect, it } from "vitest";
import { agentCliStateFromChunk } from "../../utils/terminalSessionSignals";
import {
  claudeHookTurnSignal, cliTurnActivity, cliWorkIndicator, copilotHookTurnSignalFor, createCliTurnState,
  noteCliActivityInput, noteCliPromptTyping, noteCliTurnSubmit, openCodeEventTurnSignal, oscTurnSignalFor, reduceCliTurn,
  type CliInputSource, type CliPromptDraft, type CliTurnActivity, type CliTurnSignal, type CliTurnSource,
} from "./cliTurnSignals";

const providers = ["claude-hooks", "codex-osc", "copilot-hooks", "opencode-events", "vendor-osc", "heuristic"] as const;

/** Deterministic live input and provider traces. No timers, network or generated provider replies. */
function replay(source: typeof providers[number]) {
  const turn = createCliTurnState(source.endsWith("-osc") ? "heuristic" : source);
  const draft: CliPromptDraft = {};
  const events: CliTurnActivity[] = [];
  let now = 1_000;
  let ids = 0;
  const newId = () => `turn-${++ids}`;
  const write = (data: string, origin: CliInputSource = "desktop", screen = "› ") => {
    const line = noteCliPromptTyping(draft, data, origin);
    noteCliActivityInput(turn, draft, origin, data, line, () => screen, ++now);
    if (line && turn.phase !== "needs-input") noteCliTurnSubmit(turn, turn.phase, now);
  };
  const apply = (signal: CliTurnSignal | null, via: CliTurnSource, output = "") => {
    if (!signal) return;
    const transition = reduceCliTurn(turn, signal, via, ++now);
    events.push(...cliTurnActivity(turn, transition, now, newId, cliWorkIndicator(output, turn.pendingSubmit)));
  };
  const provider = (step: "start" | "approval" | "resume" | "end") => {
    switch (source) {
      case "claude-hooks": {
        const event = { start: "UserPromptSubmit", approval: "PermissionRequest", end: "Stop", resume: "" }[step];
        apply(event ? claudeHookTurnSignal({ hook_event_name: event, prompt_id: "p", tool_name: "Bash" }) : { kind: "working" }, source);
        break;
      }
      case "copilot-hooks": {
        const event = { start: "userPromptSubmitted", approval: "permissionRequest", end: "agentStop", resume: "" }[step];
        apply(event ? copilotHookTurnSignalFor(turn, event, { toolName: "bash" }, now) : { kind: "working" }, source);
        break;
      }
      case "opencode-events": {
        const type = { start: "session.execution.started", approval: "permission.asked", resume: "permission.replied", end: "session.execution.succeeded" }[step];
        apply(openCodeEventTurnSignal({ type, data: { sessionID: "s" } }, "s", turn.phase), source);
        break;
      }
      case "codex-osc":
      case "vendor-osc": {
        const app = source === "codex-osc" ? "codex" : "kimi";
        const state = { start: "working", approval: "blocked:kind=permission", resume: "working", end: "done" }[step];
        const first = agentCliStateFromChunk("", "\x1b]7501;sta");
        const chunk = agentCliStateFromChunk(first.carry, `te=${state}:app=${app}\x07\x1b]7501;state=done:id=child\x07`);
        for (const report of chunk.reports) {
          const mapped = oscTurnSignalFor(app, report);
          if (mapped) apply(mapped.signal, mapped.source);
        }
        break;
      }
      case "heuristic":
        if (step === "end") apply({ kind: "ended", reason: "quiet" }, source);
        else if (step === "approval") apply({ kind: "needs-input", message: "Allow tool?" }, source);
        else apply({ kind: "working" }, source, "Generating…  ctrl+c to stop");
    }
  };
  return { write, provider, events, apply, expire: () => { now += 30_000; } };
}

describe.each(providers)("CLI proof replay with %s", (source) => {
  it.each(["typed", "cursor edit", "multiline paste", "multiline edit", "mobile", "approval pause"] as const)("attributes one %s turn", (scenario) => {
    const { write, provider, events, apply } = replay(source);
    // A redraw can put a heuristic terminal in working before the prompt.
    // The later work indicator confirms it without a second phase change.
    if (scenario === "typed" && source === "heuristic") apply({ kind: "working" }, source, "redrawing…");
    if (scenario === "cursor edit") {
      write("fix tests", "unstamped");
      write("\x1b[D", "unstamped");
      write("x\r");
    } else if (scenario === "multiline paste") {
      write("\x1b[20", "unstamped");
      write("0~private first\r");
      write("second\nline\x1b[201~", "unstamped");
      write("\r");
    } else if (scenario === "multiline edit") {
      write("first\x1b\r");
      write("second\x1b[13;2u");
      write("third\n");
      write("last\r");
    } else if (scenario === "mobile") write("private prompt\r", "mobile");
    else {
      write("private prompt", "unstamped");
      write("\r");
    }
    expect(events).toEqual([]);
    if (scenario === "cursor edit" && source.endsWith("-osc")) {
      apply({ kind: "working" }, "heuristic");
      apply({ kind: "ended", reason: "stop" }, source);
    }
    if (scenario === "cursor edit" && source === "heuristic") {
      apply({ kind: "working" }, source, "Generating... ctrl+c to st");
      apply({ kind: "working" }, source, "op");
      expect(events[0]?.kind).toBe("cliTurnSubmit");
    }
    provider("start");
    provider("start");
    if (scenario === "approval pause") {
      provider("approval");
      write("\r");
      provider("resume");
    }
    provider("end");
    provider("end");
    const expected = {
      turnId: "turn-1", source, origin: scenario === "mobile" ? "mobile" : "desktop",
      confidence: source === "heuristic" ? "heuristic" : "exact", submittedAt: expect.any(Number),
    };
    expect(events).toEqual([
      { ...expected, kind: "cliTurnSubmit" },
      { ...expected, kind: "cliTurnActive", active: true },
      ...(scenario === "approval pause" ? [
        { ...expected, kind: "cliTurnActive", active: false },
        { ...expected, kind: "cliTurnActive", active: true },
      ] : []),
      { ...expected, kind: "cliTurnEnded", endedAt: expect.any(Number), reason: source === "heuristic" ? "quiet" : "stop" },
    ]);
  });

  // Even a genuine provider turn immediately after these inputs buys no proof.
  it.each([
    "empty Enter", "Shift+Enter", "menu", "sign-in", "approval", "slash command", "edited slash", "edited agent draft", "erased draft", "paste newline",
    "agent wake", "unstamped script", "mixed draft", "reconnect replay", "spinner", "expired submit",
  ])("does not attribute %s to a person", (scenario) => {
    const { write, provider, events, apply, expire } = replay(source);
    switch (scenario) {
      case "empty Enter": write("\r"); break;
      case "Shift+Enter": write("not finished\x1b\r"); break;
      case "menu": write("1\r", "desktop", "❯ 1. Yes\nEnter to confirm"); break;
      case "sign-in": write("123456\r", "desktop", "Enter your verification code"); break;
      case "approval": provider("approval"); write("y\r"); provider("resume"); break;
      case "edited slash": write("model\x1b[H/\r"); break;
      case "edited agent draft": write("wake", "programmatic"); write("\x1b[Dx\r"); break;
      case "erased draft": write("x\x1b[D\x1b[3~\r"); break;
      case "slash command": write("/model\r"); break;
      case "paste newline": write("\x1b[200~part one\r"); write("part two\x1b[201~"); break;
      case "agent wake": write("continue\r", "programmatic"); break;
      case "unstamped script": write("continue\r", "unstamped"); break;
      case "mixed draft": write("continue", "programmatic"); write("\r"); break;
      case "reconnect replay": provider("start"); provider("end"); break;
      case "spinner": apply({ kind: "working" }, "heuristic", "⠹ streaming output…"); break;
      case "expired submit": write("delayed\r"); expire(); break;
    }
    provider("start");
    provider("end");
    expect(events).toEqual([]);
  });
});
