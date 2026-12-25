import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliPlan, CliUsageError, parseCliArgs } from "./cli";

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
  ])("refuses %j instead of installing", (argv) => {
    expect(() => plan(...argv)).toThrow(CliUsageError);
  });

  it("still installs with no verb, with `now`, and with a version", () => {
    for (const argv of [["update"], ["update", "now"], ["update", "--text", "now"], ["update", "--version", "v1.2.140"]]) {
      expect(plan(...argv)).toMatchObject({ kind: "execute", steps: [{ method: "machine.updateAndRestart" }] });
    }
    expect(plan("update", "--to=v1.2.140")).toMatchObject({ steps: [{ params: { updateOnly: true, targetVersion: "v1.2.140" } }] });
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
});

describe("a group's name", () => {
  it.each([
    [["groups", "rename", "grp_a", "New", "name"], "New name"],
    [["groups", "rename", "grp_a", "Foo", "-", "Bar", "--text"], "Foo - Bar"],
    [["groups", "rename", "--text", "grp_a", "New name"], "New name"],
    [["groups", "rename", "grp_a", "--", "--weird", "name"], "--weird name"],
  ])("%j", (argv, name) => {
    expect(firstCall(...argv)).toEqual({ groupId: "grp_a", name });
  });

  it.each([
    [["groups", "rename", "grp_a", "New", "--project", "project-1"], "--project"],
    [["groups", "rename", "grp_a", "--name", "New", "--project=project-1"], "--project"],
    [["groups", "update", "grp_a", "--icon", "rocket", "--project-id", "project-1"], "--project-id"],
    [["chat", "group", "New", "--session", "session-1", "--tag", "x"], "--tag"],
  ])("refuses the flag in %j", (argv, flag) => {
    expect(() => plan(...argv)).toThrow(`does not take ${flag}.`);
  });
});

describe("browser flags", () => {
  it.each([
    [["--selector", "#plan", "--index", "2"], { selector: "#plan", index: 2 }],
    [["--handle", "obs-1:e:1", "--label", "Pro"], { handle: "obs-1:e:1", label: "Pro" }],
    [["--text-match", "Plan", "--label=Pro"], { text: "Plan", label: "Pro" }],
    // The option has a name of its own, so these still name the <select>.
    [["--label", "Plan", "--value", "pro"], { text: "Plan", value: "pro" }],
    [["--index", "3", "pro"], { elementIndex: 3, value: "pro" }],
    [["--selector", "#plan", "--label", "Plan", "--option-label", "Pro"], { selector: "#plan", text: "Plan", label: "Pro" }],
  ])("select-option %j", (flags, expected) => {
    const { includeScreenshot: _shot, observe: _observe, ...args } = firstCall("browser", "select-option", ...flags);
    expect(args).toEqual(expected);
  });

  it("refuses select-option when --label and --index may name either one", () => {
    expect(() => plan("browser", "select-option", "--label", "Plan", "--index", "2")).toThrow(/--option-index/);
    expect(() => plan("browser", "select-option", "--label", "Plan", "--label", "Pro")).toThrow(/--option-label/);
  });

  it("keeps the person's panel closed for an agent's switch and any --background open", () => {
    expect(firstCall("browser", "switch", "t1")).toMatchObject({ tabId: "t1", openPanel: true });
    expect(firstCall("browser", "new-tab", "https://example.test", "--background")).toMatchObject({ background: true, activate: false, openPanel: false });
    expect(firstCall("browser", "open", "https://example.test", "--bg", "--panel")).toMatchObject({ background: true, activate: false, openPanel: false });
    expect(firstCall("browser", "switch", "t1", "--chat-session", "chat-1")).toMatchObject({ chatSessionId: "chat-1", openPanel: false });
    vi.stubEnv("ADE_CHAT_SESSION_ID", "chat-1");
    // The claim still travels only when named (the brain stamps the caller).
    expect(firstCall("browser", "switch", "t1")).toEqual({ tabId: "t1", openPanel: false });
    expect(firstCall("browser", "switch", "t1", "--panel")).toEqual({ tabId: "t1", openPanel: true });
  });
});
