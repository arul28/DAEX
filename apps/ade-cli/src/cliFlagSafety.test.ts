import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliPlan, CliUsageError, parseCliArgs, runCli, startHeadlessRpcSocketServer } from "./cli";
import { chatIdForLookup } from "./cliChatLocate";
import { cloudAppleCall } from "./cliCloudIphone";
import { secretsExecRawOutput } from "./cliPasswords";
import { runBrainUpdateCommand } from "./commands/brainUpdate";
import { requireChatProvider, requireLaunchProfile } from "./launchArgs";
import { localCuaCall } from "./lib/cliCua";

/**
 * A flag a command does not read must never change what a write does: install
 * an update, reach another agent as the message, or become a group's name.
 */

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-flag-safety-"));
  for (const name of ["ADE_LANE_ID", "ADE_CHAT_SESSION_ID", "DAEX_CHAT_SESSION_ID", "ADE_CHAT_SCOPE"]) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const plan = (...argv: string[]) => buildCliPlan(parseCliArgs(argv).command);

/** The arguments of a plan's first call, whichever envelope the family uses. */
function firstCall(...argv: string[]): Record<string, unknown> {
  const built = plan(...argv);
  if (built.kind !== "execute") throw new Error(`expected a call, got ${built.kind}`);
  const params = built.steps[0]!.params as { args?: Record<string, unknown>; arguments?: { args?: Record<string, unknown> } };
  return params.arguments?.args ?? params.args ?? {};
}

describe("daex update", () => {
  it.each([
    [["update", "--status"], ["update", "status"]],
    [["update", "--status", "--version", "v1.2.140"], ["update", "status"]],
    [["update", "--text", "status"], ["update", "status"]],
    [["update", "--check"], ["update", "check"]],
    [["update", "--check", "--version", "v1.2.140"], ["update", "check", "--version", "v1.2.140"]],
  ])("%j only reads", (argv, rest) => {
    expect(plan(...argv)).toEqual({ kind: "brain", rest });
  });

  it.each([
    [["update", "now", "--status"]],
    [["update", "--status", "--check"]],
    [["update", "--dry-run"]],
    [["update", "--track"]],
    [["update", "now", "please"]],
    [["update", "status", "now"]],
  ])("refuses %j instead of installing", (argv) => {
    expect(() => plan(...argv)).toThrow(CliUsageError);
  });

  it("a read with a second action changes nothing: no track switch, no version change", async () => {
    for (const rest of [["check", "track", "beta"], ["track", "--go-back"], ["check", "--apply-staged", "manifest.json"], ["track", "beta", "--dry-run"]]) {
      await expect(runBrainUpdateCommand(["update", ...rest], { env: { HOME: dir, ADE_HOME: dir } })).rejects.toThrow(/not both|does not take/);
      if (rest[0] === "check") expect(() => plan("update", ...rest)).toThrow(CliUsageError);
    }
  });

  it("still installs with no verb, with `now`, and with a version", () => {
    for (const argv of [["update"], ["update", "now"], ["update", "--text", "now"], ["update", "--version", "v1.2.140"]]) {
      expect(plan(...argv)).toMatchObject({ kind: "execute", steps: [{ method: "machine.updateAndRestart" }] });
    }
    expect(plan("update", "--to=v1.2.140")).toMatchObject({ steps: [{ params: { updateOnly: true, targetVersion: "v1.2.140" } }] });
  });
});

describe("chat respond approval receipts", () => {
  function respond(pending: unknown, flags: string[], result: unknown = { ok: true }) {
    const built = plan("chat", "respond", "chat-1", ...flags);
    if (built.kind !== "execute") throw new Error("expected chat respond");
    const values = { pending, result: { domain: "chat", action: "respondToInput", result } };
    const params = built.steps[1]!.params;
    return { call: typeof params === "function" ? params(values) : params, receipt: built.shapeResult?.(values) };
  }

  it.each<[string, string[], string]>([
    ["droid", ["--option", "cancel"], "decline"],
    ["droid", ["--option", "proceed_always"], "accept_for_session"],
    ["droid", ["--approve", "--text", "cancel"], "decline"],
    ["opencode", ["--approve", "--text", "reject"], "decline"],
    ["opencode", ["--approve", "--text", "always"], "accept"],
  ])("reports the effective %s decision for %j while preserving the wire decision", (source, flags, decision) => {
    const options = source === "droid" ? ["proceed_once", "proceed_always", "cancel"].map((value) => ({ value, label: value })) : [];
    const kind = source === "droid" ? "permissions" : "approval";
    const { call, receipt } = respond({ requests: [{ requestId: "ask", kind, source, questions: [], options }] }, flags);
    expect(call).toMatchObject({ arguments: { args: { itemId: "ask", decision: "accept" } } });
    expect(receipt).toMatchObject({ answered: true, itemId: "ask", decision });
  });

  it("preserves plan handoffs, question answers and explicit decisions without a listed card", () => {
    const card = { requestId: "ask", source: "codex", kind: "plan_approval", providerMetadata: { planHandoffSupported: true } };
    expect(respond({ requests: [card] }, ["--new-chat"], { implementationSessionId: "next" }).receipt)
      .toMatchObject({ decision: "accept", implementationSessionId: "next" });
    const question = { requestId: "q", source: "opencode", kind: "question", questions: [] };
    expect(respond({ requests: [question] }, ["--text", "reject"]).receipt).toMatchObject({ decision: "accept" });
    expect(respond({ ok: false }, ["--item", "old", "--deny"]).receipt).toMatchObject({ itemId: "old", decision: "decline" });
  });
});

describe("chat text from a file", () => {
  const verbs = [["send"], ["message"], ["steer"], ["side"], ["send", "--personal"], ["steer", "--personal"]];
  it.each(verbs.flatMap((verb) => ["--prompt-file", "--text-file"].map((flag) => [verb.join(" "), flag] as const)))(
    "chat %s %s sends the file's text",
    (verb, flag) => {
      const file = path.join(dir, "brief.md");
      fs.writeFileSync(file, "\uFEFFline one\nline two");
      const [sub, ...personal] = verb.split(" ");
      expect(firstCall("chat", sub!, "session-1", ...personal, flag, file)).toMatchObject({ sessionId: "session-1", text: "line one\nline two" });
      expect(() => plan("chat", sub!, "session-1", ...personal, flag, path.join(dir, "missing.md"))).toThrow(/could not read/);
      expect(() => plan("chat", sub!, "session-1", ...personal, flag, file, "--text", "x")).toThrow(/not both/);
      expect(() => plan("chat", sub!, "session-1", ...personal, "--text-file", file, "--prompt-file", file)).toThrow(/same flag/);
    },
  );

  it.each([
    [["Only review", "--text-file", "missing.md"]],
    [["Use", "the", "--prompt", "flag", "here"]],
    [["--text", "fix", "the", "bug"]],
    [["--text-file", "missing.md", "--", "Only review"]],
  ])("refuses words that would be dropped: %j", (words) => {
    expect(() => plan("chat", "send", "session-1", ...words)).toThrow(/or words in the command, not both/);
  });

  it.each([
    [["--", "Fix", "the", "--prompt", "flag"], "Fix the --prompt flag"],
    [["run", "git", "checkout", "--", "a.txt"], "run git checkout -- a.txt"],
    [["Run", "git", "diff", "--"], "Run git diff --"],
    [["--", "Use", "--personal", "--session", "session-2"], "Use --personal --session session-2"],
  ])("sends words after -- as typed: %j", (words, text) => {
    for (const personal of [[], ["--personal"]]) {
      const argv = ["chat", "send", "session-1", ...personal, ...words];
      expect(firstCall(...argv)).toMatchObject({ sessionId: "session-1", text });
      // The search on other machines looks for the same chat.
      expect(chatIdForLookup(parseCliArgs(argv))).toBe("session-1");
    }
  });
});

describe("a group's name", () => {
  it.each([
    [["groups", "rename", "grp_a", "New", "name"], "New name"],
    [["groups", "rename", "grp_a", "Foo", "-", "Bar", "--text"], "Foo - Bar"],
    [["groups", "rename", "--text", "grp_a", "New name"], "New name"],
    [["groups", "rename", "grp_a", "--", "--icon", "rocket"], "--icon rocket"],
  ])("%j", (argv, name) => {
    expect(firstCall(...argv)).toEqual({ groupId: "grp_a", name });
  });

  it("after -- is a name, not a flag that takes the chat out of its group", () => {
    expect(firstCall("chat", "group", "--session", "session-1", "--", "--clear")).toEqual({ sessionId: "session-1", group: { name: "--clear" } });
    expect(firstCall("chat", "group", "--session", "session-1", "--clear")).toEqual({ sessionId: "session-1", group: null });
  });

  it.each([
    [["groups", "rename", "grp_a", "New", "--project", "project-1"], "--project"],
    [["groups", "rename", "grp_a", "--name", "New", "--project=project-1"], "--project"],
    [["groups", "update", "grp_a", "--icon", "rocket", "--project-id", "project-1"], "--project-id"],
    [["chat", "group", "New", "--session", "session-1", "--tag", "x"], "--tag"],
    [["groups", "rename", "grp_a", "New", "-p", "project-1"], "-p"],
  ])("refuses the flag in %j", (argv, flag) => {
    expect(() => plan(...argv)).toThrow(`does not take ${flag}.`);
  });
});

describe("apple tap", () => {
  /** What each of the three readers of `apple tap` sends: the Mac CLI, its fast path, and the cloud iPhone. */
  const readers = {
    mac: (...argv: string[]) => {
      const built = plan("apple", "tap", ...argv);
      if (built.kind !== "execute") throw new Error(`expected a call, got ${built.kind}`);
      return (built.steps[0]!.params as { arguments: { action: string; args: Record<string, unknown> } }).arguments;
    },
    fast: (...argv: string[]) => localCuaCall(["apple", "tap", ...argv], "lane-1", "chat-1")?.call,
    cloud: (...argv: string[]) => cloudAppleCall("tap", argv, () => dir),
  };

  it("taps the named element, by label or any spelling of its id", () => {
    for (const [argv, query] of [
      [["--label", "Continue"], { label: "Continue" }],
      [["--id", "go"], { identifier: "go" }],
      [["--identifier", "go"], { identifier: "go" }],
      [["--accessibility-id", "go"], { identifier: "go" }],
    ] as const) {
      for (const read of [readers.mac, readers.fast]) {
        expect(read(...argv)).toMatchObject({ action: "tapElement", args: { query } });
      }
      expect(readers.cloud(...argv)).toEqual(cloudAppleCall("tap-element", [...argv], () => dir));
    }
    expect(readers.mac("--text", "Continue")).toMatchObject({ action: "tapElement", args: { query: { text: "Continue" } } });
  });

  it("still taps a point, whatever the output or hold flags", () => {
    for (const argv of [["10", "20"], ["--x", "10", "--y", "20"], ["10", "20", "--text"], ["10", "20", "--hold-ms", "50"]]) {
      expect(readers.mac(...argv)).toMatchObject({ action: "tap", args: { x: 10, y: 20 } });
    }
    expect(readers.cloud("--x", "10", "--y", "20")).toEqual(readers.cloud("10", "20"));
  });

  it("reads --text as the output switch beside a whole point, and as an element's text otherwise, in all three", () => {
    for (const argv of [["--text", "120", "420"], ["--text", "120", "--count", "1", "420"], ["120", "--text", "420"]]) {
      const point = { action: "tap", args: { x: 120, y: 420 } };
      const { command, options } = parseCliArgs(["apple", "tap", ...argv]);
      expect([options.text, command.includes("--text")], argv.join(" ")).toEqual([true, false]);
      expect(readers.mac(...argv)).toMatchObject(point);
      expect(buildCliPlan(["apple", "tap", ...argv])).toEqual(buildCliPlan(command));
      expect(localCuaCall(["apple", "tap", ...argv], "lane-1", "chat-1")).toMatchObject({ text: true, call: point });
      expect(readers.cloud(...argv).args.steps).toEqual(["tap @120,420"]);
    }
    for (const [argv, text] of [[["--text", "5"], false], [["--text", "5", "--text"], true], [["--text", "--text", "5"], true]] as const) {
      const element = { action: "tapElement", args: { query: { text: "5" } } };
      expect(parseCliArgs(["apple", "tap", ...argv]), argv.join(" ")).toMatchObject({ command: ["apple", "tap", "--text", "5"], options: { text } });
      expect(readers.mac(...argv)).toMatchObject(element);
      expect(localCuaCall(["apple", "tap", ...argv], "lane-1", "chat-1")).toMatchObject({ text, call: element });
      expect(readers.cloud(...argv).args.steps).toEqual(['tap "5"']);
    }
  });

  it("never reads a flag's number as half of a point", () => {
    for (const flag of ["--chat-session", "--chat-session-id", "--chat", "--machine-project", "--timeout"]) {
      expect(readers.mac("--text", "5", flag, "7"), flag).toMatchObject({ action: "tapElement", args: { query: { text: "5" } } });
      expect(readers.fast("--text", "5", flag, "7")).toBeUndefined();
      expect(readers.cloud("--text", "5", flag, "7").args.steps).toEqual(['tap "5"']);
    }
    expect(readers.mac("10", "20", "--simulator", "7")).toMatchObject({ action: "tap", args: { x: 10, y: 20, deviceUdid: "7" } });
    for (const argv of [["--text", "5", "--foo", "7"], ["10", "--foo", "20"]]) {
      for (const read of [readers.mac, readers.cloud]) expect(() => read(...argv), argv.join(" ")).toThrow("unknown option --foo");
      expect(readers.fast(...argv)).toBeUndefined();
    }
  });

  it("refuses a generic argument that would move the tap off the target it checked", () => {
    for (const verb of ["tap", "tap-element"]) {
      const target = verb === "tap" ? ["10", "20"] : ["--label", "Go"];
      for (const generic of [
        ["--arg", "x=99"], ["--set", " y =99"], ["--arg", "query.label=Delete"], ["--arg", ".count=3"], ["--arg-json", 'query={"label":"Delete"}'],
        ["--set-json", "holdMs=5000"], ["--input-json", '{"deviceUdid":"OTHER"}'], ["--input", '{"laneId":"l","x":1}'], ["--json-input={\"count\":3}"],
      ]) {
        expect(() => plan("apple", verb, ...target, ...generic), generic.join(" ")).toThrow(CliUsageError);
      }
    }
    expect(readers.mac("10", "20", "--arg", "noRecord=true")).toMatchObject({ action: "tap", args: { x: 10, y: 20, noRecord: true } });
  });

  it("refuses a second target instead of dropping one", () => {
    const element = (...argv: string[]) => plan("apple", "tap-element", ...argv);
    const cloudElement = (...argv: string[]) => cloudAppleCall("tap-element", argv, () => dir);
    for (const argv of [["--label", "Save", "--label", "Delete"], ["--identifier", "a", "--identifier", "b"], ["--text", "Save", "--text", "Delete"], ["--text", "5", "--text", "6"], ["--text", "120", "--text", "420"]]) {
      for (const read of [readers.mac, readers.cloud, element, cloudElement]) expect(() => read(...argv), argv.join(" ")).toThrow(/once/);
      expect(readers.fast(...argv)).toBeUndefined();
    }
    for (const read of [readers.mac, readers.cloud]) {
      for (const [argv, why] of [
        [["--x", "10", "--x", "20", "--y", "30"], "pass --x once."],
        [["--device", "A", "--device", "B", "50", "60"], "pass --device once."],
        [["--device", "A", "--udid", "B", "50", "60"], "pass --device or --udid, not both."],
        [["10", "20", "--count", "1", "--count", "1"], "pass --count once."],
        [["--label", "--label", "Delete"], "--label needs a value."],
        [["10", "20", "--x", "30", "--y", "40"], "<x> <y>"],
        [["10", "20", "30"], "one point"],
        [["10", "20", "--", "30"], "nothing goes after --"],
      ] as const) expect(() => read(...argv), argv.join(" ")).toThrow(why);
    }
    for (const argv of [["--label", "Back", "50", "80"], ["--text", "120", "420"], ["--label", "Sign", "in"]]) {
      for (const read of [element, cloudElement]) expect(() => read(...argv), argv.join(" ")).toThrow(/not both/);
      expect(localCuaCall(["apple", "tap-element", ...argv], "lane-1", "chat-1")).toBeNull();
    }
    for (const read of [element, cloudElement]) expect(() => read("--label", "Back", "--x", "50", "--y", "80")).toThrow(/point/);
    expect(() => cloudElement("Back", "--x", "50", "--y", "80")).toThrow(/taps an element, not a point/);
    expect(cloudElement("Back").args.steps).toEqual(['tap "Back"']);
  });

  it("on the cloud iPhone finds an element by one thing and never reads a flag's number as a point", () => {
    const steps = (...argv: string[]) => readers.cloud(...argv).args.steps;
    for (const flag of ["--text", "--contains", "--text-match", "--label"]) expect(steps(flag, "Sign In")).toEqual(['tap "Sign In"']);
    expect(steps("--text=Go", "--hold-ms", "1500")).toEqual(['hold "Go" 1.5']);
    expect(steps("10", "20", "--session", "7", "--count", "1")).toEqual(["tap @10,20"]);
    for (const argv of [
      ["--label"], ["--label", "--hold-ms", "500"], ["--identifier="], ["--count"], ["10", "20", "--session"],
      ["--label", "Go", "--identifier", "go"], ["--label", "Go", "--text=Now"], ["--label", "Go", "--index", "2"], ["--ref", "e1"],
      ["10", "20", "--udid", "30"], ["10", "20", "--count", "2"], ["--count", "2", "10"], ["10", "20", "30"], ["10"], ["10", "Go"], ["10", ""],
    ]) {
      expect(() => readers.cloud(...argv), argv.join(" ")).toThrow(CliUsageError);
    }
    expect(() => cloudAppleCall("tap-element", ["--label", "Go", "--role", "button"], () => dir)).toThrow(/--role/);
  });

  it("refuses a point and an element together instead of picking one", () => {
    for (const argv of [["10", "20", "--label", "Continue"], ["--x", "10", "--y", "20", "--identifier", "go"]]) {
      expect(() => readers.mac(...argv)).toThrow(CliUsageError);
      expect(readers.fast(...argv)).toBeUndefined();
      expect(() => readers.cloud(...argv)).toThrow(/not both|either/i);
    }
  });
});

describe("an event wait", () => {
  it.each([
    ["chat", "wait-event", "github.pr_merged"], ["chats", "wait-event", "github.pr_merged"], ["work", "--compact", "wait-event", "github.pr_merged"],
    ["prs", "watch", "--on", "merge"], ["pr", "--compact", "watch", "--on", "merge"],
  ])("%s %s %s … keeps a value that looks like a flag", (...command) => {
    const argv = [...command, ...(command.includes("wait-event") ? ["--numbers", "12"] : ["12"]), "--session-id", "chat-1", "--title", "--json", "--prompt", "--text"];
    const parsed = parseCliArgs(argv);
    expect(parsed.options).toMatchObject({ text: false, json: false });
    const built = buildCliPlan(parsed.command);
    expect(built).toMatchObject({ kind: "execute", steps: [{ params: { arguments: { args: { sessionId: "chat-1", numbers: [12], title: "--json", prompt: "--text" } } } }] });
  });

  it("takes --text before its words as the output switch", () => {
    expect(parseCliArgs(["chat", "--text", "wait-event", "github.pr_merged"])).toMatchObject({ options: { text: true }, command: ["chat", "wait-event", "github.pr_merged"] });
    expect(parseCliArgs(["chat", "event-waits", "--text", "--session-id", "chat-1"]).options.text).toBe(true);
    expect(firstCall("chat", "event-waits", "--session-id", "chat-1")).toMatchObject({ sessionId: "chat-1" });
  });
});

it("terminal watch keeps the filter and lifetime out of the terminal id when starting a command", () => {
  vi.stubEnv("ADE_CHAT_SESSION_ID", "chat-1");
  const watch = firstCall("terminal", "watch", "--command", "npm run dev", "--match", "error|ready");
  expect(watch).toMatchObject({ chatSessionId: "chat-1", command: "npm run dev", match: "error|ready" });
  expect(watch).not.toHaveProperty("terminalId");

  const timed = firstCall("terminal", "watch", "--chat", "chat-2", "-c", "echo test", "--lifetime", "30m", "--grep", "ready");
  expect(timed).toMatchObject({ chatSessionId: "chat-2", command: "echo test", lifetime: "30m", match: "ready" });
  expect(timed).not.toHaveProperty("terminalId");

  expect(firstCall("term", "watch", "--match", "-c", "--command", "npm run dev")).toMatchObject({
    command: "npm run dev", match: "-c",
  });
});

describe("a terminal watch on another machine", () => {
  const there = (...argv: string[]) => buildCliPlan(["terminal", ...argv], { machine: "Studio" } as Parameters<typeof buildCliPlan>[1]);

  it("requires a real target on another machine even when watch options come first", () => {
    vi.stubEnv("ADE_CHAT_SESSION_ID", "chat-1");
    expect(parseCliArgs(["terminal", "--machine", "Studio", "watch", "--text", "term-1"])).toMatchObject({
      options: { text: true }, command: ["terminal", "--machine", "Studio", "watch", "term-1"],
    });
    expect(() => there("watch", "--match", "ready", "--lifetime", "30m")).toThrow(/requires an explicit/);
    expect(() => there("watch", "--match", "error", "--grep", "warn")).toThrow(CliUsageError);
    expect(() => there("watch", "--for", "10m", "--lifetime", "30m")).toThrow(CliUsageError);
    expect(() => there("watch", "--match", "--lifetime", "30m")).toThrow(CliUsageError);
    expect(() => there("watch", "--filter", "ready")).toThrow(CliUsageError);
    expect(there("watch", "--grep", "ready", "--for", "30m", "term-1")).toMatchObject({
      steps: [{ params: { arguments: { action: "watch", args: { terminalId: "term-1", match: "ready", lifetime: "30m" } } } }],
    });
  });

  it("is only ever the current chat's: any other request says where to run it instead of finding nothing", () => {
    expect(() => there("watches")).toThrow(/ADE_CHAT_SESSION_ID.*without --machine/);
    expect(() => there("unwatch", "watch-1")).toThrow(/without --machine: daex terminal unwatch watch-1/);
    vi.stubEnv("ADE_CHAT_SESSION_ID", "chat-1");
    expect(() => there("watches", "--chat", "chat-2")).toThrow(/daex terminal watches --chat <chat-id>/);
    expect(there("watches")).toMatchObject({ steps: [{ params: { arguments: { action: "listWatches", args: { chatSessionId: "chat-1" } } } }] });
    expect(there("unwatch", "watch-1")).toMatchObject({ steps: [{ params: { arguments: { action: "unwatch", args: { watchId: "watch-1" } } } }] });
  });
});

describe("app-control", () => {
  it.each(["eval", "evaluate", "exec", "js"])("%s never runs page code, and names the commands that work", (verb) => {
    expect(() => plan("app-control", verb, "document.title")).toThrow(CliUsageError);
    expect(() => plan("app-control", verb, "document.title")).toThrow(/observe/);
  });

  it("scroll sends the direction and target it was given, and no point of its own", () => {
    const fast = (...argv: string[]) => localCuaCall(["app-control", ...argv], "lane-1", "chat-1")?.call.args;
    for (const read of [firstCall.bind(null, "app-control"), fast]) {
      const down = read("scroll", "--down", "600");
      expect([down?.deltaY, down?.x, down?.y]).toEqual([600, undefined, undefined]);
      expect(read("scroll", "--up", "300", "--selector", "#feed")).toMatchObject({ deltaY: -300, selector: "#feed" });
      expect(read("scroll", "--right", "40", "--x", "5", "--y", "6")).toMatchObject({ deltaX: 40, x: 5, y: 6 });
    }
    for (const refused of [["--x", "5"], ["--x", "5", "--y", "6", "--selector", "#feed"], ["--up", "5"], ["--dy", "100001"], ["--left", "1", "--right", "1"]]) {
      expect(() => plan("app-control", "scroll", "--down", "600", ...refused), refused.join(" ")).toThrow(CliUsageError);
      expect(fast("scroll", "--down", "600", ...refused), refused.join(" ")).toBeUndefined();
    }
  });
});

describe("a PR read", () => {
  it("takes the output switches anywhere, and still refuses a second PR or an unknown flag", () => {
    for (const argv of [["checks", "--text", "12"], ["checks", "12", "--text"], ["--text", "checks", "12"]]) {
      expect(parseCliArgs(["prs", ...argv])).toMatchObject({ command: ["prs", "checks", "12"], options: { text: true } });
    }
    expect(parseCliArgs(["pr", "resolve-thread", "--text", "PRRT_a"])).toMatchObject({ command: ["pr", "resolve-thread", "PRRT_a"], options: { text: true } });
    // An app outside DAEX (MCP) builds the plan from its own words, switches included.
    for (const flag of ["--text", "--json"]) {
      const words = (...argv: string[]) => (buildCliPlan(["prs", ...argv]) as { steps: Array<{ params: unknown }> }).steps[0]!.params;
      expect(words("checks", flag, "12")).toEqual(words("checks", "12"));
      expect(words("view", "12", flag)).toEqual(words("view", "12"));
      expect(words("resolve-thread", flag, "12", "--thread", "PRRT_a")).toEqual(words("resolve-thread", "12", "--thread", "PRRT_a"));
      vi.stubEnv("ADE_LANE_ID", "lane-1");
      expect(words("resolve-thread", flag, "PRRT_a")).toEqual(words("resolve-thread", "PRRT_a"));
      expect(() => buildCliPlan(["prs", "checks", "12", flag, "13"])).toThrow("more than one PR");
      expect(() => buildCliPlan(["prs", "checks", flag, "12", "--repo", "o/r"])).toThrow("unknown option --repo");
    }
  });
});

describe("a review thread", () => {
  it("is resolved on the PR it is given, else only on the PR of the lane's own branch", async () => {
    const socketPath = process.platform === "win32"
      ? `\\\\.\\pipe\\ade-lane-pr-${process.pid}-${Date.now()}`
      : path.join(dir, "ade.sock");
    const linked = { id: "pr-7", githubPrNumber: 7, headBranch: "daex/feature", githubUrl: "https://github.test/o/r/pull/7" };
    let lanePr: typeof linked | null = linked;
    let branchRef = "refs/heads/daex/feature";
    const calls: Array<{ name: string; action?: string; args: unknown }> = [];
    const stop = await startHeadlessRpcSocketServer({
      socketPath,
      createHandler: () => (async (request: any) => {
        if (request.method === "ade/initialize") return { runtimeInfo: { defaultRole: "agent" } };
        if (request.method === "projects.add") return { project: { projectId: "p-1" } };
        if (request.method !== "ade/actions/call") return {};
        const { name, arguments: call } = request.params;
        if (name === "list_lanes") {
          return { structuredContent: { lanes: [{ id: "lane-1", name: "Feature", branchRef }] } };
        }
        if (call.action === "getForLane") {
          expect(call.argsList).toEqual(["lane-1"]);
          return { structuredContent: { domain: "pr", action: "getForLane", result: lanePr } };
        }
        calls.push({ name, action: call.action, args: call.args ?? call });
        return { structuredContent: { success: true, result: {} } };
      }) as any,
    });
    const said = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubEnv("ADE_LANE_ID", "lane-1");
    const prs = (...argv: string[]) => runCli(["--socket", socketPath, "prs", ...argv]);
    const target = () => {
      const call = calls.splice(0);
      expect(call).toHaveLength(1);
      return call[0]!.args;
    };
    try {
      // The thread is never read as the PR, wherever it stands.
      for (const argv of [["--thread", "PRRT_x", "123"], ["123", "--thread", "PRRT_x"], ["PRRT_x", "123"], ["PRRT_x", "--pr", "123"]]) {
        await prs("resolve-thread", ...argv);
        expect(target()).toMatchObject({ prId: "123", threadId: "PRRT_x" });
      }
      await prs("thread", "set-resolved", "--thread", "PRRT_x", "123");
      expect(target()).toMatchObject({ prId: "123", threadId: "PRRT_x" });
      expect(said).not.toHaveBeenCalledWith(expect.stringContaining("using PR"));

      for (const argv of [["resolve-thread", "--thread", "PRRT_x"], ["resolve-thread", "PRRT_x", "--lane", "Feature"], ["thread", "set-resolved", "--thread", "PRRT_x"]]) {
        await prs(...argv);
        expect(target()).toMatchObject({ prId: "pr-7", threadId: "PRRT_x" });
        expect(said).toHaveBeenLastCalledWith(expect.stringContaining("PR #7"));
      }

      // `getForLane` answers an older PR once the lane moved to another branch.
      lanePr = { ...linked, headBranch: "daex/older" };
      await expect(prs("resolve-thread", "--thread", "PRRT_x")).rejects.toThrow(/daex\/older.*resolve-thread <pr>/s);
      lanePr = null;
      await expect(prs("resolve-thread", "--thread", "PRRT_x")).rejects.toThrow(/no linked PR.*resolve-thread <pr>/s);
      // The lane's own branch, not a branch GitHub literally calls `origin/…`.
      lanePr = { ...linked, headBranch: "origin/daex/feature" };
      await expect(prs("resolve-thread", "--thread", "PRRT_x")).rejects.toThrow(/origin\/daex\/feature.*resolve-thread <pr>/s);
      // A name can end in a no-break space: that is another branch.
      lanePr = linked;
      branchRef += "\u00A0";
      await expect(prs("resolve-thread", "--thread", "PRRT_x")).rejects.toThrow(/nothing ran/);
      for (const two of [["123", "--pr", "124"], ["123", "456"], ["123", "--arg", "prId=456"]]) {
        await expect(prs("resolve-thread", "--thread", "PRRT_x", ...two)).rejects.toThrow("more than one PR");
      }
      await expect(prs("resolve-thread", "PRRT_x", "--repo", "owner/name")).rejects.toThrow("unknown option --repo");
      // A generic argument is one more way to name the thread, never a way around its check.
      await prs("resolve-thread", "123", "--arg", "threadId=PRRT_x");
      expect(target()).toMatchObject({ prId: "123", threadId: "PRRT_x" });
      await expect(prs("resolve-thread", "123", "--thread", "PRRT_x", "--arg", "threadId=PRRT_y")).rejects.toThrow("one review thread");
      await expect(prs("resolve-thread", "123", "--arg", "threadId=PRRC_x")).rejects.toThrow(/PRRT_/);
      // Another machine has its own lanes: this shell's lane and folder are none of them.
      expect(() => buildCliPlan(["prs", "checks"], { ...parseCliArgs([]).options, machine: "mac" })).toThrow(/with --machine.*--lane <lane>/);
      await expect(prs("resolve-thread", "--thread", "PRRT_x", "--pr", "123", "--lane", "lane-1")).rejects.toThrow("not both");
      // What changes the PR itself always names it.
      lanePr = linked;
      for (const argv of [["close"], ["land", "--method", "squash"]]) await expect(prs(...argv)).rejects.toThrow();
      expect(calls).toEqual([]);
      await prs("comment", "--body", "Done");
      expect((target() as { prId?: string | null }).prId ?? null).toBeNull();
    } finally {
      said.mockRestore();
      stop?.();
    }
  });
});

describe("a browser command and the person's Browser panel", () => {
  const commands: string[][] = [["open", "https://example.test"], ["new-tab", "https://example.test"], ["switch", "tab-1"]];

  it.each(commands)("%s: an app outside DAEX takes the front only when it asks with --panel", (...command) => {
    vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "conn-1");
    const plain = firstCall("browser", ...command);
    expect(plain.openPanel).toBe(false);
    if (command[0] !== "switch") expect(plain.activate).toBe(false);
    const asked = firstCall("browser", ...command, "--panel");
    expect(asked.openPanel).toBe(true);
    expect(asked.activate).toBeUndefined();
  });

  it.each(commands)("%s: a person's own terminal still shows it", (...command) => {
    vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
    const call = firstCall("browser", ...command);
    expect(call.openPanel).toBe(true);
    expect(call.activate).toBeUndefined();
  });
});

describe("--provider gemini alias and secrets exec raw warnings", () => {
  it("resolves gemini to antigravity across chat providers, launch profiles, and new chat plans", () => {
    expect(requireChatProvider("gemini")).toBe("antigravity");
    expect(requireChatProvider("GEMINI")).toBe("antigravity");
    expect(requireLaunchProfile("gemini", { allowShell: false })).toBe("antigravity");
    expect(requireLaunchProfile("gemini", { allowShell: true })).toBe("antigravity");

    const built = plan(
      "new", "chat", "--mode", "chat", "--provider", "gemini", "--model", "antigravity/gemini-4-neon", "--lane", "lane-1", "--print-config",
    );
    if (built.kind !== "static") throw new Error(`expected static preview plan, got ${built.kind}`);
    expect((built.value as { launch?: { provider?: string } }).launch?.provider).toBe("antigravity");
  });

  it.each([
    [["chat", "create", "--personal", "--provider", "gemini", "--model", "antigravity/gemini-4-neon"]],
    [["chat", "create", "--personal", "--arg", "provider=Gemini", "--model", "antigravity/gemini-4-neon"]],
    [["chat", "models", "--provider", "gemini"]],
    [["chat", "models", "--personal", "--provider", "gemini"]],
    [["chat", "update", "session-1", "--provider", "gemini"]],
    [["chat", "models", "--arg", "provider=gemini"]],
    [["chat", "models", "--personal", "--arg", "provider=gemini"]],
    [["chat", "update", "session-1", "--arg", "provider=gemini"]],
    [["chat", "update", "session-1", "--personal", "--arg", "provider=gemini"]],
    [["drafts", "create", "--provider", "gemini", "--prompt", "Look"]],
    [["drafts", "create", "--new-chat", "--lane", "lane-1", "--in", "30m", "--prompt", "Look", "--provider", "gemini", "--model", "antigravity/gemini-4-neon"]],
    [["router", "routes", "--provider", "gemini"]],
    [["router", "pick", "Look", "--provider", "gemini", "--model", "antigravity/gemini-4-neon"]],
    [["usage", "limits", "--provider", "gemini"]],
    [["usage", "turns", "--provider", "gemini"]],
    [["providers", "accounts", "list", "--provider", "gemini"]],
  ])("sends antigravity for %j", (argv) => {
    const call = firstCall(...argv);
    expect(call.schedule ?? call).toMatchObject({ provider: "antigravity" });
  });

  it.each(["check", "cumulative"])("usage budget %s sends the scope and provider in the order the budget service takes them", (mode) => {
    const sent = (...flags: string[]) => {
      const budget = plan("usage", "budget", mode, ...flags);
      if (budget.kind !== "execute") throw new Error(`expected a call, got ${budget.kind}`);
      return (budget.steps[0]!.params as { arguments: { argsList?: unknown[] } }).arguments.argsList;
    };
    expect(sent("--scope", "project", "--scope-id", "p1", "--provider", "gemini")).toEqual(["project", "p1", "antigravity"]);
    expect(sent("--arg", "provider=Gemini")).toEqual(["global", "all", "antigravity"]);
    expect(sent("--provider", "")).toEqual(["global", "all", "any"]);
  });

  it("reads the alias where the provider only filters or names a route", () => {
    const status = plan("providers", "status", "--provider", "gemini");
    if (status.kind !== "execute") throw new Error(`expected a call, got ${status.kind}`);
    const shown = status.shapeResult!({ result: { availableModelIds: [] } } as never) as { providers: Array<{ provider: string }> };
    expect(shown.providers.map((row) => row.provider)).toEqual(["antigravity"]);
    expect(() => plan("harness", "routes", "--provider", "gemini")).toThrow("antigravity runs directly without --via");
    // Gemini CLI use is kept in the history under its own name.
    expect(firstCall("usage", "stats", "--model", "gemini-3-pro", "--provider", "gemini")).toMatchObject({ provider: "gemini" });
  });

  it.each([
    [["chat", "create", "--personal", "--provider", "nope", "--model", "m"]],
    [["drafts", "create", "--provider", "nope", "--prompt", "Look"]],
    [["drafts", "create", "--new-chat", "--lane", "lane-1", "--in", "30m", "--prompt", "Look", "--provider", "nope", "--model", "m"]],
  ])("refuses an unknown provider before anything is made: %j", (argv) => {
    expect(() => plan(...argv)).toThrow("provider must be one of");
  });

  it("emits clear stderr warnings in raw mode when secrets exec output is truncated or timed out", () => {
    const truncated = secretsExecRawOutput({ stdout: "partial", stderr: "", truncated: true, timedOut: false });
    expect(truncated.stdout).toBe("partial");
    expect(truncated.stderr).toContain("output cut at 1 MB");

    const timedOut = secretsExecRawOutput({ stdout: "", stderr: "err\n", truncated: false, timedOut: true });
    expect(timedOut.stderr).toContain("err\n");
    expect(timedOut.stderr).toContain("timed out");
  });
});
