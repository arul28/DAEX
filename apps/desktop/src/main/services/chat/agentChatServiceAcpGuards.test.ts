import {
  AgentChatEventEnvelope,
  MockAcpAgent,
  claudeSdkCreateSessionCompat,
  claudeSdkSession,
  createAcpSessionPool,
  createMockAcpAgent,
  createService,
  detectAllAuth,
  detectCliAuthStatuses,
  fs,
  loadExternalSessionEvents,
  mockState,
  path,
  readPersistedChatState,
  tmpRoot,
} from "./agentChatService.testHarness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDynamicAcpModelDescriptor, getDefaultModelDescriptor, replaceDynamicAcpModelDescriptors } from "../../../shared/modelRegistry";
import { createDefaultLeadConfig } from "../../../shared/lead";
import { encodeRoutePresetId } from "../../../shared/harnessRoutes";
import { acpCallNamesMcpTool, acpOwnToolReads, acpSessionGrantFor, acpToolCallOnlyReads } from "./acpHost/acpToolApproval";
import * as acpModelDiscovery from "./acpHost/acpModelDiscovery";
import * as fallbackChain from "./chatFallbackChainEngine";
import { ANTIGRAVITY_PROMPT_MAX_BYTES } from "./crossProviderReplayFork";

// What DAEX answers, sends or refuses for the person on an ACP chat, and on an
// OpenCode or Claude chat in plan mode.
// Antigravity is the provider under test: it names a shell command
// `CommandLine`, offers only a one-time allow, drops the end of a long prompt,
// and runs an unknown model on its own default.

const LANE = "/repo/.ade/worktrees/lane-1";
const ALLOW_ONCE = { optionId: "allow", name: "Allow", kind: "allow_once" as const, kindFromWire: true };
const DENY = { optionId: "deny", name: "Deny", kind: "reject_once" as const, kindFromWire: true };
const execute = (rawInput: unknown, extra: Record<string, unknown> = {}) => ({ toolCallId: "t", kind: "execute", rawInput, ...extra });

describe("acpOwnToolReads", () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    // Kimi sends the tool's name as the title, and no kind and no input.
    ["kimi", { title: "Read", locations: [{ path: ".env" }] }, true],
    ["kimi", { title: "Write", locations: [{ path: ".env" }] }, false],
    ["kimi", { title: "mcp__github__get" }, false],
    ["qwen", { title: "Read" }, false],
    // A title can name a file whose own name looks like an MCP tool.
    ["qwen", { title: "Read `/lane/pkg/__init__.py`", kind: "read" }, true],
    ["qwen", { title: "Read docs/mcp.md", kind: "read" }, true],
    ["qwen", { title: "get_issue (github MCP Server)", kind: "read" }, false],
    ["qwen", { title: "github__get_issue /lane/a.ts", kind: "read" }, false],
    ["qwen", { title: "Run mcp__github__get_issue", kind: "read" }, false],
    ["qwen", { title: "Read /lane/a.ts", kind: "read", _meta: { toolName: "mcp__github__get" } }, false],
    // The title says it, also when the name does not.
    ["qwen", { title: "get_issue (github MCP Server)", kind: "read", _meta: { toolName: "get_issue" } }, false],
    ["qwen", { title: "Run mcp__github__get_issue", kind: "read", _meta: { toolName: "get_issue" } }, false],
    ["qwen", { title: "pkg/__init__.py", kind: "read", _meta: { toolName: "read_file" } }, true],
    ["qwen", { title: "Read mcp__notes.md", kind: "read", locations: [{ path: "/lane/mcp__notes.md" }], _meta: { toolName: "read_file" } }, true],
    ["qwen", { title: "Read C:\\lane\\a.ts:12-20", kind: "read", _meta: { toolName: "read_file" } }, true],
    ["qwen", { title: "Fetch https://example.com/a__b", kind: "fetch", _meta: { toolName: "web_fetch" } }, true],
    // DAEX's own server, and any other name with its server before it.
    ["kimi", { title: "gmail_send", kind: "read", name: "daex-apps:gmail_send" }, false],
    ["qwen", { title: "gmail_send", kind: "read", _meta: { toolName: "daex_apps_gmail_send" } }, false],
    ["qwen", { title: "delete_repo", kind: "read", name: "github:delete_repo" }, false],
    ["grok", { title: "github__delete_repo", kind: "read", _meta: { "x.ai/tool": { name: "delete_repo" } } }, false],
    ["grok", { title: "github__delete_repo", kind: "read", name: "delete_repo", locations: [{ path: "/lane/github__delete_repo" }] }, false],
    ["antigravity", { title: "Run mcp_daex-apps_gmail_send", kind: "read", name: "gmail_send" }, false],
    ["antigravity", { title: "MCP Tool delete_repo", kind: "read", name: "delete_repo" }, false],
    ["qwen", { title: "Call mcp__github__delete_repo", kind: "read" }, false],
    ["qwen", { title: "Call `github:delete_repo`", kind: "read" }, false],
    ["qwen", { title: "'(github MCP Server)' in src", kind: "search", _meta: { toolName: "grep_search" } }, true],
    // Qwen ends the title of a web read with its prompt. The text counts as a prompt only when the tool has a name.
    ["qwen", { title: 'Fetching https://nodejs.org/fs with prompt: "How do "node:fs" and\nuser__id work?"', kind: "fetch", _meta: { toolName: "web_fetch" } }, true],
    ["qwen", { title: 'Call "github:delete_repo"', kind: "fetch" }, false],
    ["qwen", { title: 'github:get_page with prompt: "Read it"', kind: "fetch", _meta: { toolName: "get_page" } }, false],
    ["qwen", { kind: "read" }, false],
    // Quotes in a title hide no tool, and a tool that DAEX does not know is not the agent's own.
    ["qwen", { title: 'Fetch "a" (github MCP Server) "b"', kind: "fetch", _meta: { toolName: "get_page" } }, false],
    ["qwen", { title: 'Fetch "a" (github MCP Server) "b"', kind: "fetch", _meta: { toolName: "web_fetch" } }, false],
    ["qwen", { title: 'Call "a" mcp__github__delete_repo "b"', kind: "fetch", _meta: { toolName: "web_fetch" } }, false],
    ["qwen", { title: 'Call "github:delete_repo"', kind: "fetch", _meta: { toolName: "web_fetch" } }, false],
    ["grok", { title: 'x with prompt: "daex-apps:gmail_send"', kind: "fetch", _meta: { "x.ai/tool": { name: "web_fetch" } } }, false],
    ["qwen", { title: 'Search "mcp__github__delete_repo"', kind: "search" }, false],
    ["qwen", { title: 'Search "github:delete_repo"', kind: "search" }, false],
    ["antigravity", { title: 'Search "daex-apps:gmail_send"', kind: "search" }, false],
    ["qwen", { title: 'Search "(github MCP Server)"', kind: "search" }, false],
    ["qwen", { title: 'Search "(github MCP Server)"', kind: "search", _meta: { toolName: "search_issues" } }, false],
    ["antigravity", { title: "Delete the repository", kind: "read", name: "delete_repo" }, false],
    // A file that the call names does not make a tool's name a file's.
    ...["github:v1.delete", "mcp__github__v1.delete", "mcp_github_v1.delete", "daex_cto.reply", "daex-apps:gmail.send", "github__v1.delete"]
      .map((tool): [string, Record<string, unknown>, boolean] => ["qwen", { title: tool, kind: "read", locations: [{ path: `/lane/${tool}` }] }, false]),
    ["qwen", { title: "Read github:v1.delete", kind: "read", locations: [{ path: "/lane/github:v1.delete" }], _meta: { toolName: "read_file" } }, false],
    ...["Run call_mcp_tool", "Read call_mcp_tool", "Run MCP: delete_repo", "Read MCP: delete_repo", "Call /mcp__github__delete_repo",
      "Read /mcp__github__delete_repo", "Call github/mcp__github__delete_repo", "Read github/mcp__github__delete_repo", "delete_repo"]
      .map((title): [string, Record<string, unknown>, boolean] => ["devin", { title, kind: "read" }, false]),
    ...["mcp__github__get", "delete_repo"]
      .map((name): [string, Record<string, unknown>, boolean] => ["devin", { title: "Read notes", kind: "read", _meta: { "cognition.ai/inferenceToolName": name } }, false]),
    // A tool of an MCP server that has the agent's own way to reach it.
    ["grok", { title: "get", kind: "read", _meta: { "x.ai/tool": { name: "use_tool" } } }, false],
    // The agents' own reads, as each one writes them.
    ["antigravity", { title: "view_file", kind: "read" }, true],
    ["antigravity", { title: "TODO in /lane", kind: "search", name: "grep_search" }, true],
    ["grok", { title: "Read `/lane/README`", kind: "read", _meta: { "x.ai/tool": { name: "read_file" } } }, true],
    ["grok", { title: "Search 'type:interface'", kind: "search", _meta: { "x.ai/tool": { name: "grep" } } }, true],
    ["kimi", { title: "Grep" }, true],
    ["devin", { title: "Searched for useState in src/mcp", kind: "search" }, true],
    ["devin", { title: "Read notes", kind: "read", _meta: { "cognition.ai/inferenceToolName": "read" } }, true],
    ["qwen", { title: "Read src/mcp/__tests__/a__b.test.ts:3", kind: "read", locations: [{ path: "/lane/src/mcp/__tests__/a__b.test.ts" }], _meta: { toolName: "read_file" } }, true],
    ...["mcp_client_utils.py", "mcp_server_go/main.go"]
      .map((title): [string, Record<string, unknown>, boolean] => ["qwen", { title, kind: "read", locations: [{ path: `/lane/${title}` }], _meta: { toolName: "read_file" } }, true]),
  ])("%s %j: %s", (provider, call, reads) => {
    expect(acpOwnToolReads(provider, { toolCallId: "call", ...call })).toBe(reads);
  });
});

// A server says itself what kind its tool is and which files it uses, so only a name of the agent's own tool counts.
describe("acpCallNamesMcpTool", () => {
  const at = (file: string) => ({ locations: [{ path: `/lane/${file}` }] });
  it.each<[string, Record<string, unknown>, boolean]>([
    ["qwen", { title: 'Search "mcp__github__delete_repo"', kind: "search", _meta: { toolName: "search_issues" } }, true],
    ["qwen", { title: "github__v1.delete", kind: "read", ...at("github__v1.delete"), _meta: { toolName: "v1_delete" } }, true],
    ["devin", { title: "Read github__v1.delete", kind: "read", ...at("github__v1.delete") }, true],
    ["devin", { title: "Edit mcp_github_v1.delete", kind: "edit", ...at("mcp_github_v1.delete") }, true],
    ["devin", { title: "Edit a.ts mcp__github__delete_repo", kind: "edit" }, true],
    ["qwen", { title: "a.ts: old => mcp__github__get()", kind: "edit", _meta: { toolName: "edit" } }, false],
    ["grok", { title: "Edit `mcp_client.py`", kind: "edit", ...at("mcp_client.py"), _meta: { "x.ai/tool": { name: "search_replace" } } }, false],
    ["devin", { title: "Edit src/a.ts", kind: "edit", ...at("src/a.ts") }, false],
  ])("%s %j: %s", (provider, call, isMcp) => {
    expect(acpCallNamesMcpTool(provider, { toolCallId: "call", ...call })).toBe(isMcp);
  });
});

describe("acpToolCallOnlyReads", () => {
  it.each<[string, unknown, Record<string, unknown>?]>([
    ["Antigravity's own fields", { CommandLine: "git log --oneline | head -5", Cwd: LANE, WaitMsBeforeAsync: 500 }],
    ["Antigravity's copy of the input", { CommandLine: "git log", toolSummary: "Read" }, { args: { CommandLine: "git log", toolSummary: "Read" } }],
    ["both spellings with one text", { command: "git status", CommandLine: "git status" }],
    ["the usual ACP field", { command: "rg needle src" }],
    ["a revision range", { CommandLine: "git log main..HEAD" }],
    ["a diff of one file", { CommandLine: `git diff main..HEAD -- ${LANE}/src/a.ts` }],
    ["Qwen's own fields", { command: "git log", directory: LANE, is_background: false, description: "Read the log" }],
  ])("lets a read run in plan mode: %s", (_name, rawInput, extra) => {
    expect(acpToolCallOnlyReads("antigravity", execute(rawInput, extra), LANE)).toBe(true);
  });

  it.each<[string, unknown, Record<string, unknown>?]>([
    ["a write", { CommandLine: "rm -rf build" }],
    ["a write after a read", { CommandLine: "git log && rm -rf build" }],
    ["a write on a second line", { CommandLine: "git log\nrm -rf build" }],
    ["command substitution", { CommandLine: "echo $(rm -rf build)" }],
    ["a redirection to a file", { CommandLine: "git log > notes.txt" }],
    ["two commands that differ", { command: "git log", CommandLine: "rm -rf build" }],
    ["another spelling of the command", { CommandLine: "git log", command_line: "rm -rf build" }],
    ["a command that is not text", { command: "git log", CommandLine: ["rm", "-rf", "build"] }],
    ["arguments DAEX does not read", { CommandLine: "git", args: ["push", "--force"] }],
    ["an environment", { CommandLine: "git log", env: { GIT_PAGER: "./run" } }],
    ["a field DAEX does not know", { CommandLine: "git log", ShellCommand: "rm -rf build" }],
    ["a read outside the sandbox", { CommandLine: "git log", BypassSandbox: true }],
    ["an MCP call that names a command", { CommandLine: "git log", ServerName: "shell", ToolName: "run" }],
    ["DAEX's own data by folder", { CommandLine: "cat secrets/local.yaml", Cwd: "/repo/.ade" }],
    ["DAEX's own data by a relative folder", { CommandLine: "ls", Cwd: "../.." }],
    ["the data of another DAEX channel", { CommandLine: "cat secrets/key", Cwd: "/home/a/.daex-alpha" }],
    ["DAEX's own data by a relative path", { CommandLine: "cat ../../local.secret.yaml" }],
    ["DAEX's own data by a path in parts", { CommandLine: "cat .\".\"/.\\./local.secret.yaml" }],
    ["DAEX's own data after a cd", { CommandLine: "cd src/a && cat ../../../../local.secret.yaml" }],
    ["DAEX's own data by an alias of ../..", { CommandLine: "git -C ... diff a b" }],
    ["a Linux process's files by folder", { CommandLine: "cat fd/17", Cwd: "/proc/1234" }],
    ["a Linux process's files from a link to them", { CommandLine: "cat ../../1234/cwd/k", Cwd: "/dev/fd" }],
    ["a folder behind a link", { CommandLine: "cat notes.md", Cwd: `${LANE}/link/../src` }],
    ["a folder that can be the person's home", { CommandLine: "cat notes.md", Cwd: "~" }],
    ["two folders compared outside the lane", { CommandLine: "git diff empty repo", Cwd: "/" }],
    ["two folders compared after a cd", { CommandLine: "cd / && git diff empty repo" }],
    ["DAEX's own data from the main checkout", { CommandLine: `cd ${LANE} && cat ../../local.secret.yaml`, Cwd: "/repo" }],
    ["a command Devin replaced", { command: "git log" }, { _meta: { "cognition.ai/editableCommand": "rm -rf build" } }],
    ["a second input that differs", { CommandLine: "git log" }, { args: { CommandLine: "rm -rf build" } }],
    ["another kind of call", { command: "git log" }, { kind: "delete" }],
  ])("shows the card for %s", (_name, rawInput, extra) => {
    expect(acpToolCallOnlyReads("antigravity", execute(rawInput, extra), LANE)).toBe(false);
  });

  // A shell that stays open can be in the folder of an earlier `cd`.
  it.each([
    ["kimi", { command: "git status" }, true],
    ["qwen", { command: "git status" }, true],
    ["grok", { variant: "Bash", command: "git status" }, true],
    ["grok", { command: "git status" }, false],
    ["devin", { command: "git status" }, false],
    ["devin", { command: "git status", cwd: "src" }, false],
    ["devin", { command: "git status", cwd: LANE }, true],
  ])("answers for %s and %j only when it knows the folder: %s", (provider, rawInput, reads) => {
    expect(acpToolCallOnlyReads(provider, execute(rawInput), LANE)).toBe(reads);
  });

  it("counts a chat's own status as a read in plan mode, never in a side chat", () => {
    const reads = (command: string, sideChat: boolean) => acpToolCallOnlyReads("kimi", execute({ command }), LANE, sideChat);
    expect(reads("daex chat note planning", false)).toBe(true);
    expect(reads("daex chat note planning", true)).toBe(false);
    expect(reads("git status", true)).toBe(true);
  });

  it("lets a personal chat read in the folder DAEX made for it, and nowhere else in DAEX's data", () => {
    const folder = "/home/a/.daex/personal-chats/workspaces/chat-1";
    const reads = (rawInput: unknown) => acpToolCallOnlyReads("antigravity", execute(rawInput), folder);
    expect(reads({ CommandLine: "cat notes.md" })).toBe(true);
    expect(reads({ CommandLine: "cat notes.md", Cwd: `${folder}/docs` })).toBe(true);
    expect(reads({ CommandLine: "cat ../../../secrets/key" })).toBe(false);
    expect(reads({ CommandLine: "cat key", Cwd: "/home/a/.daex/secrets" })).toBe(false);
    expect(reads({ CommandLine: "cat key", Cwd: `${folder}/.ade/secrets` })).toBe(false);
  });
});

describe("acpSessionGrantFor", () => {
  const grant = (toolCall: Record<string, unknown>, over: { options?: unknown[]; mode?: [string, string] } = {}) => acpSessionGrantFor({
    provider: "antigravity",
    mode: over.mode ?? ["default", "default"],
    sessionCwd: LANE,
    pending: { toolCall: { toolCallId: "t", ...toolCall }, options: (over.options ?? [ALLOW_ONCE, DENY]) as never },
  });
  const mcp = (extra: Record<string, unknown> = {}) => execute({ ServerName: "linear", ToolName: "get_issue", Arguments: { id: "A-1" }, ...extra });

  it("covers the same call again, whatever its display fields say", () => {
    const first = grant(execute({ CommandLine: "npm test", Cwd: LANE, toolSummary: "Run tests", WaitMsBeforeAsync: 100 }));
    expect(first?.key).toBeTruthy();
    expect(grant(execute({ CommandLine: "npm test", toolSummary: "Again", WaitMsBeforeAsync: 9000 }))?.key).toBe(first?.key);
    expect(grant({ kind: "edit", locations: [{ path: "src/a.ts" }] })?.key)
      .toBe(grant({ kind: "edit", name: "edit_file", rawInput: { Path: `${LANE}/src/a.ts`, Edits: [{ Target: "a", Replacement: "x" }] } })?.key);
    expect(grant(mcp())?.key).toBe(grant(mcp({ Arguments: { id: "B-2" } }))?.key);
  });

  it("is another grant for anything that does more, runs elsewhere or runs in another mode", () => {
    const calls = [
      grant(execute({ CommandLine: "npm test" })),
      grant(execute({ CommandLine: "npm test && git push" })),
      grant(execute({ CommandLine: "npm test " })),
      grant(execute({ CommandLine: "npm test", Cwd: "/repo" })),
      grant(execute({ CommandLine: "npm test", BypassSandbox: true })),
      grant(execute({ CommandLine: "npm test" }), { mode: ["plan", "plan"] }),
      grant(execute({ CommandLine: "npm test" }), { mode: ["plan", "ask"] }),
      grant({ kind: "edit", locations: [{ path: "src/a.ts" }] }),
      grant({ kind: "edit", locations: [{ path: "src/a.ts" }, { path: "src/b.ts" }] }),
      grant({ kind: "edit", locations: [{ path: "src/a.ts" }], rawInput: { TargetFile: "src/c.ts" } }),
      grant({ kind: "edit", locations: [{ path: "src/a.ts" }], rawInput: { edits: [{ file_path: "/etc/hosts" }] } }),
      grant(mcp()),
      grant(mcp({ ToolName: "delete_issue" })),
      grant(mcp({ ServerName: "other" })),
    ];
    expect(calls.every((call) => call !== null)).toBe(true);
    expect(new Set(calls.map((call) => call!.key)).size).toBe(calls.length);
  });

  it.each<[string, ReturnType<typeof grant>]>([
    ["an agent that remembers the answer itself", grant(execute({ CommandLine: "npm test" }), { options: [ALLOW_ONCE, { ...ALLOW_ONCE, optionId: "always", kind: "allow_always" }] })],
    ["two different one-time allows", grant(execute({ CommandLine: "npm test" }), { options: [ALLOW_ONCE, { ...ALLOW_ONCE, optionId: "allow-2" }] })],
    ["an option DAEX only guessed the kind of", grant(execute({ CommandLine: "npm test" }), { options: [{ ...ALLOW_ONCE, kindFromWire: false }, DENY] })],
    ["a command DAEX cannot read whole", grant(execute({ CommandLine: "npm test", script: "rm -rf build" }))],
    ["an MCP call that also names a command", grant(mcp({ CommandLine: "echo hi" }))],
    ["an MCP call another tool sends", grant({ ...mcp(), name: "run_command" })],
    ["an edit that names no file", grant({ kind: "edit", rawInput: { instructions: "all of them" } })],
    ["an edit with a place DAEX does not read", grant({ kind: "edit", locations: [{ path: "src/a.ts" }], rawInput: { files: ["/etc/hosts"] } })],
    ["an edit that also renames", grant({ kind: "edit", locations: [{ path: "src/a.ts" }], rawInput: { NewName: "/etc/hosts" } })],
    ["an edit with a target that is no text", grant({ kind: "edit", locations: [{ path: "src/a.ts" }], rawInput: { Target: "/etc/hosts" } })],
    ["an edit with a second input that differs", grant({ kind: "edit", rawInput: { Path: "src/a.ts" }, args: { Path: "/etc/hosts" } })],
    ["an edit in another folder", grant({ kind: "edit", rawInput: { Cwd: "/other", TargetFile: "src/a.ts" } })],
    ["a command in a folder behind a link", grant(execute({ CommandLine: "npm test", Cwd: `${LANE}/link/..` }))],
    ["an edit behind a link", grant({ kind: "edit", rawInput: { TargetFile: "link/../a.ts" } })],
    ["an edit in the home folder", grant({ kind: "edit", locations: [{ path: "~/.zshrc" }] })],
    ["an edit with places DAEX cannot read", grant({ kind: "edit", locations: { path: "src/a.ts" }, rawInput: { TargetFile: "src/a.ts" } })],
    ["leaving plan mode", grant({ kind: "switch_mode", rawInput: {} })],
    ["a delete", grant({ kind: "delete", locations: [{ path: "src/a.ts" }] })],
  ])("never covers %s", (_name, result) => {
    expect(result).toBeNull();
  });
});

describe("Antigravity chats", () => {
  const teardown: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of teardown.splice(0)) dispose();
    replaceDynamicAcpModelDescriptors("antigravity", []);
  });

  /** The model list `agy acp` reports for the account under test. */
  const offeredModels = ["gemini-4-neon", "gemini-4-argon"];
  const modelOption = {
    id: "model",
    name: "Model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: offeredModels.map((value) => ({ value, name: value })),
  };

  function open(onPrompt: (agent: MockAcpAgent, sessionId: string) => Promise<void> = async () => {}) {
    const makeAgent = () => {
      const agent = createMockAcpAgent({ agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } } });
      for (const method of ["session/new", "session/load", "session/resume"]) {
        agent.on(method, () => ({ result: { sessionId: "agy-1", configOptions: [modelOption] } }));
      }
      for (const method of ["session/close", "session/set_config_option", "session/set_mode", "session/cancel"]) {
        agent.on(method, () => ({ result: {} }));
      }
      agent.on("session/prompt", async (params) => {
        await onPrompt(agent, (params as { sessionId: string }).sessionId);
        return { result: { stopReason: "end_turn" } };
      });
      return agent;
    };
    const agent = makeAgent();
    const agents: MockAcpAgent[] = [];
    const pool = createAcpSessionPool();
    teardown.push(() => pool.disposeAll("test teardown"));
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      acpSpawnOverride: () => {
        const next = agents.length ? makeAgent() : agent;
        agents.push(next);
        return next.child;
      },
      acpSessionPool: pool,
    });
    teardown.push(() => { void service.disposeAll(); });
    const ofType = (type: string) => events.map(({ event }) => event as Record<string, any>).filter((event) => event.type === type);
    const prompts = (): string[] => agents.flatMap((process) => process.received)
      .filter((entry) => entry.method === "session/prompt")
      .map((entry) => (entry.params as { prompt: Array<{ type: string; text?: string }> }).prompt
        .map((block) => block.text ?? "").join(""));
    const turn = async (sessionId: string, text: string) => {
      const before = ofType("done").length;
      await service.sendMessage({ sessionId, text });
      await vi.waitFor(() => expect(ofType("done").length).toBe(before + 1), { timeout: 10_000 });
      return ofType("done").at(-1)!;
    };
    return { agent, service, ofType, prompts, turn };
  }

  it("recovers interrupted private home setup without claiming unknown history or links", async () => {
    const { antigravityChatCliDir, prepareAntigravityChatHome } = await import("./antigravityChatHome");
    const machine = path.join(tmpRoot, "interrupted");
    const home = path.dirname(antigravityChatCliDir(machine, "session", "project-1", "default")!);
    const prepare = () => prepareAntigravityChatHome(machine, "session", "project-1");
    const failure = Object.assign(new Error("marker write failed"), { code: "EACCES" });
    const write = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw failure; });
    try {
      expect(prepare).toThrow(failure);
      expect(fs.existsSync(home)).toBe(false);
    } finally {
      write.mockRestore();
    }

    const other = fs.mkdtempSync(path.join(machine, "other-"));
    fs.symlinkSync(other, home, process.platform === "win32" ? "junction" : "dir");
    expect(prepare).toThrow();
    expect(fs.readdirSync(other)).toEqual([]);
    fs.unlinkSync(home);
    fs.mkdirSync(home);
    const history = path.join(home, "unknown");
    fs.writeFileSync(history, "keep");
    expect(prepare).toThrow();
    expect(fs.readFileSync(history, "utf8")).toBe("keep");
    fs.unlinkSync(history);
    expect(prepare()).toBe(home);
    expect(fs.readdirSync(home)).toHaveLength(1);
    expect(prepare()).toBe(home);
  });

  it("sweeps only stale private Antigravity homes owned by this project and missing their session", async () => {
    const { prepareAntigravityChatHome, removeAntigravityChatHome, sweepAntigravityChatHomes } = await import("./antigravityChatHome");
    const machine = path.join(tmpRoot, "sweep");
    const oldHome = (id: string, project = "project-1") => {
      const home = prepareAntigravityChatHome(machine, id, project);
      for (const marker of fs.readdirSync(home)) fs.utimesSync(path.join(home, marker), 1, 1);
      return home;
    };
    const stale = oldHome("stale");
    const active = oldHome("active");
    const other = oldHome("stale", "project-2");
    expect(other).not.toBe(stale);
    const shared = oldHome("shared");
    fs.writeFileSync(path.join(shared, ".daex-project-other"), "");
    await removeAntigravityChatHome(machine, "shared", "project-1");
    await removeAntigravityChatHome(machine, "stale", "unrelated");
    expect(fs.existsSync(stale)).toBe(true);
    const recent = prepareAntigravityChatHome(machine, "recent", "project-1");
    const linked = oldHome("linked");
    fs.symlinkSync(active, path.join(linked, "antigravity-cli"), process.platform === "win32" ? "junction" : "dir");
    await sweepAntigravityChatHomes(machine, "project-1", () => ["active"]);
    expect(fs.existsSync(stale)).toBe(false);
    expect([active, other, recent, linked, shared].every(dir => fs.existsSync(dir))).toBe(true);
  });

  it("keeps the project marker through a locked Antigravity delete and retries without blocking other orphans", async () => {
    const { prepareAntigravityChatHome, removeAntigravityChatHome, sweepAntigravityChatHomes } = await import("./antigravityChatHome");
    const { getMachineMainLogger } = await import("../logging/machineLogger");
    const machine = path.join(tmpRoot, "locked-homes");
    const homes = ["first", "second"].map(id => {
      const home = prepareAntigravityChatHome(machine, id, "project-1");
      const marker = path.join(home, fs.readdirSync(home)[0]!);
      fs.utimesSync(marker, 1, 1);
      fs.mkdirSync(path.join(home, "antigravity-cli"));
      return { home, marker };
    });
    const warn = vi.spyOn(getMachineMainLogger(), "warn").mockImplementation(() => {});
    const rm = fs.promises.rm;
    // Fail the direct delete and the first sweep candidate, in either directory order.
    let failures = 2;
    const remove = vi.spyOn(fs.promises, "rm").mockImplementation(async (file, options) => {
      if (failures && homes.some(({ home }) => file === path.join(home, "antigravity-cli"))) {
        failures--;
        throw Object.assign(new Error("private path"), { code: "EACCES" });
      }
      return rm(file, options);
    });
    try {
      await expect(removeAntigravityChatHome(machine, "first", "project-1")).rejects.toMatchObject({ code: "EACCES" });
      expect(fs.existsSync(homes[0]!.marker)).toBe(true);
      await sweepAntigravityChatHomes(machine, "project-1", () => []);
      expect(warn).toHaveBeenCalledWith("agent_chat.antigravity_home_sweep_entry_failed", { reason: "EACCES" });
      expect(homes.filter(({ marker }) => fs.existsSync(marker))).toHaveLength(1);
      await sweepAntigravityChatHomes(machine, "project-1", () => []);
      expect(homes.some(({ home }) => fs.existsSync(home))).toBe(false);
    } finally {
      remove.mockRestore();
      warn.mockRestore();
    }
  });

  it("never starts an unbound Cloud chat or resume on a legacy machine Gemini key selection", async () => {
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox01");
    teardown.push(() => vi.unstubAllEnvs());
    const keys = await import("../ai/apiKeyStore");
    const key = {
      provider: "antigravity-gemini", credentialId: "default", label: "Gemini", source: "store" as const,
      createdAt: "", updatedAt: "", useForCloudChats: false,
    };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(key);
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("fixture");
    const dir = path.join(path.dirname(tmpRoot), ".gemini", "antigravity-cli");
    fs.mkdirSync(dir, { recursive: true });
    const { service, agent, turn } = open();
    const args = { laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon" } as const;
    const session = await service.createSession(args);
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ auth: { type: "gemini-api-key" } }));
    await expect(service.createSession(args)).rejects.toThrow(/Gemini API key/);
    expect((await turn(session.id, "first")).status).toBe("failed");
    summary.mockReturnValue({ ...key, rejectedAt: new Date().toISOString() });
    await expect(service.resumeSession({ sessionId: session.id })).rejects.toThrow(/Gemini API key/);
    summary.mockReturnValue({ ...key, useForCloudChats: true });
    await expect(service.createSession({ ...args, disableAutomaticApiKey: true })).rejects.toThrow(/Gemini API key/);
    expect(agent.received).toEqual([]);
    summary.mockReturnValue({ ...key, keyVersion: "a".repeat(32) });
    await expect(service.createSession({ ...args, credentialId: "default", cloudKeyVersion: "b".repeat(32) })).rejects.toThrow(/key changed/);
    const bound = await service.createSession({ ...args, credentialId: "default", cloudKeyVersion: "a".repeat(32) });
    expect((await turn(bound.id, "explicit key")).status).toBe("completed");
    // The harness reuses session ids. Finish closing every row before the next fixture.
    await service.disposeAll();
  });

  it("reports a rejected Cloud Gemini key against the version that sent the prompt and stops a rejected warm chat", async () => {
    vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox01");
    teardown.push(() => vi.unstubAllEnvs());
    const keys = await import("../ai/apiKeyStore");
    const key = {
      provider: "antigravity-gemini", credentialId: "default", label: "Gemini", source: "store" as const,
      createdAt: "", updatedAt: "", keyVersion: "a".repeat(32), useForCloudChats: false,
    };
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue(key);
    vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("fixture");
    const reject = vi.spyOn(await import("../ai/accountProviderKeys"), "markProviderApiKeyRejected").mockResolvedValue(false);
    const { service, agent, turn, ofType, prompts } = open();
    agent.on("session/prompt", () => {
      summary.mockReturnValue({ ...key, keyVersion: "b".repeat(32) });
      return { error: { code: -32000, message: "API key not valid. API_KEY_INVALID (private detail)" } };
    });
    const chat = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon",
      credentialId: "default", cloudKeyVersion: key.keyVersion,
    });
    expect((await turn(chat.id, "on the first key")).status).toBe("failed");
    expect(reject).toHaveBeenCalledWith({
      provider: key.provider, credentialId: key.credentialId, expectedKeyVersion: key.keyVersion, reason: "invalid_api_key",
    });
    expect(ofType("error").at(-1)?.errorInfo?.credentialFailure).toBe("invalid_api_key");
    expect(JSON.stringify(ofType("error"))).not.toContain("private detail");
    summary.mockReturnValue({ ...key, rejectedAt: new Date().toISOString() });
    expect((await turn(chat.id, "blocked")).status).toBe("failed");
    expect(prompts()).toHaveLength(1);
    await service.disposeAll();
  });

  it.each([false, true])("preserves a private Gemini fork and waits for exit before deleting the parent (stale Cloud environment %s)", async dedicated => {
    const keys = await import("../ai/apiKeyStore");
    const summary = vi.spyOn(keys, "getApiCredentialSummary").mockReturnValue({
      provider: "antigravity-gemini", credentialId: "default", label: "Gemini", source: "store", createdAt: "", updatedAt: "",
      ...(dedicated ? { useForCloudChats: false, useWhenSignedOut: false } : {}),
    });
    if (dedicated) {
      vi.stubEnv("DAEX_CLOUD_INSTANCE_ID", "cloudbox01");
      vi.stubEnv("GEMINI_API_KEY", "different-cloud-key");
    }
    const secret = vi.spyOn(keys, "getApiCredentialKey").mockReturnValue("test-gemini");
    teardown.push(() => summary.mockRestore(), () => secret.mockRestore());
    const { antigravityChatCliDir } = await import("./antigravityChatHome");
    const machineDir = path.join(tmpRoot, "private-agy-test");
    vi.stubEnv("ADE_HOME", machineDir);
    teardown.push(() => vi.unstubAllEnvs());
    const { loadNodeSqlite } = await import("../projects/readOnlySqlite");
    const { DatabaseSync } = loadNodeSqlite();
    const { service, agent, turn } = open();
    const modelId = "antigravity/gemini-4-neon";
    const source = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId, credentialId: "default",
    });
    const parent = antigravityChatCliDir(machineDir, source.id, "project-1", source.credentialId)!;
    const forkId = "8d0c5a1e-0000-4000-8000-000000000003";
    agent.on("session/fork", () => {
      fs.mkdirSync(path.join(parent, "conversations"), { recursive: true });
      const log = new DatabaseSync(path.join(parent, "conversations", forkId + ".db"));
      log.exec("CREATE TABLE history(text TEXT); INSERT INTO history VALUES ('before fork')");
      log.close();
      return { result: { sessionId: forkId } };
    });
    await turn(source.id, "start");
    const { session } = await service.handoffSession({ sourceSessionId: source.id, mode: "fork", targetModelId: modelId });
    const fork = antigravityChatCliDir(machineDir, session.id, "project-1", session.credentialId)!;
    let parentPresentAtExit = false;
    agent.child.once("exit", () => { parentPresentAtExit = fs.existsSync(parent); });
    await service.deleteSession({ sessionId: source.id });
    expect(parentPresentAtExit).toBe(true);
    expect(fs.existsSync(parent)).toBe(false);
    const copy = new DatabaseSync(path.join(fork, "conversations", forkId + ".db"), { readOnly: true });
    try {
      expect(copy.prepare("SELECT text FROM history").get()?.text).toBe("before fork");
    } finally {
      copy.close();
    }
    await service.deleteSession({ sessionId: session.id });
    expect(fs.existsSync(fork)).toBe(false);
  });

  it("runs a call allowed for the chat without a card, and asks for every other call", async () => {
    const calls = [
      { CommandLine: "npm test", toolSummary: "Allow just this call" },
      { CommandLine: "npm test", toolSummary: "Run the tests" },
      { CommandLine: "npm test", toolSummary: "Run them again" },
      { CommandLine: "npm test && git push" },
      { CommandLine: "npm test", BypassSandbox: true },
    ];
    const answers: unknown[] = [];
    const { service, ofType } = open(async (agent, sessionId) => {
      for (const [index, rawInput] of calls.entries()) {
        answers.push(await agent.callClient("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: `call-${index}`, title: "run_command", kind: "execute", rawInput },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
        }));
      }
    });
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon", acpPermissionMode: "default",
    });
    const send = service.sendMessage({ sessionId, text: "test it" });
    const answer = async (card: number, decision: "accept_for_session" | "decline") => {
      await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(card));
      await service.respondToInput({ sessionId, itemId: ofType("approval_request")[card - 1]!.itemId, decision });
    };
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(1));
    await service.respondToInput({
      sessionId, itemId: "call-0", decision: "accept_for_session", answers: { decision: "allow" },
    });
    // An explicit once wins. Only the next generic session button covers a repeat.
    await answer(2, "accept_for_session");
    await answer(3, "decline");
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(4));
    await service.respondToInput({ sessionId, itemId: "call-4", decision: "accept", responseText: "deny" });
    await vi.waitFor(() => expect(ofType("done")).toHaveLength(1));
    await send;
    expect(ofType("approval_request").map((event) => event.itemId)).toEqual(["call-0", "call-1", "call-3", "call-4"]);
    expect(ofType("pending_input_resolved")).toContainEqual(expect.objectContaining({ itemId: "call-4", resolution: "declined" }));
    expect(answers).toEqual(["allow", "allow", "allow", "deny", "deny"].map((optionId) => ({ outcome: { outcome: "selected", optionId } })));
  });

  it("keeps an ACP remembered-only approval pending until a real option is chosen", async () => {
    const answers: unknown[] = [];
    const { service, ofType } = open(async (agent, sessionId) => {
      answers.push(await agent.callClient("session/request_permission", {
        sessionId, toolCall: { toolCallId: "remember", title: "run_command", kind: "execute", rawInput: { CommandLine: "npm test" } },
        options: [{ optionId: "save-rule", name: "Always allow", kind: "allow_always" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }],
      }));
    });
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon", acpPermissionMode: "default",
    });
    const send = service.sendMessage({ sessionId, text: "test it" });
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(1));
    const reply = { sessionId, itemId: "remember", decision: "accept" } as const;
    await expect(service.respondToInput({ ...reply, responseText: "save-rule" })).rejects.toMatchObject({ adeExpected: "user" });
    expect(service.listPendingInputs({ sessionId }).requests).toContainEqual(expect.objectContaining({ itemId: reply.itemId }));
    expect(ofType("pending_input_resolved")).toHaveLength(0);
    expect(answers).toHaveLength(0);
    await service.respondToInput({ ...reply, answers: { decision: "save-rule" } });
    await send;
    await vi.waitFor(() => expect(answers).toEqual([{ outcome: { outcome: "selected", optionId: "save-rule" } }]));
    expect(ofType("pending_input_resolved").map((event) => event.resolution)).toEqual(["accepted"]);
  });

  // agy stops waiting on a subagent's question after a minute, sends no cancel, and ignores a later answer.
  it("closes a subagent's question that agy stopped waiting on, and lets a late answer send and save nothing", async () => {
    const childCall = "0f3c2a1b-1111-4222-8333-444455556666:call-1";
    const rawInput = { CommandLine: "npm test" };
    const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
    const answered: string[] = [];
    let timeOut = () => {};
    let goOn = () => {};
    const { service, ofType } = open(async (agent, sessionId) => {
      const ask = (toolCallId: string) => agent.callClient("session/request_permission", {
        sessionId, toolCall: { toolCallId, title: "run_command", kind: "execute", rawInput }, options,
      }).then(() => { answered.push(toolCallId); });
      timeOut = () => {
        agent.emitUpdate(sessionId, { sessionUpdate: "tool_call_update", toolCallId: childCall, status: "in_progress" });
        agent.emitUpdate(sessionId, {
          sessionUpdate: "tool_call_update", toolCallId: childCall, status: "failed",
          content: [{ type: "content", content: { type: "text", text: "Permission prompt timed out waiting for user response after 60s" } }],
        });
      };
      goOn = () => {
        for (let index = 0; index < 600; index += 1) {
          agent.emitUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId: `later-${index}`, title: "view_file", kind: "read", status: "completed" });
        }
      };
      void ask(childCall);
      // The same command, asked by the main agent: "Allow for this chat" on the late card must not cover it.
      await vi.waitFor(() => expect(ofType("pending_input_resolved")).toHaveLength(1));
      await ask("main-call");
    });
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon", acpPermissionMode: "default",
    });
    const send = service.sendMessage({ sessionId, text: "test it" });
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(1));
    timeOut();
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(2));
    const [child, main] = ofType("approval_request").map((event) => event.detail.request);
    expect(child).toMatchObject({ subagent: { key: childCall.split(":")[0] }, providerMetadata: { timeLimit: { waitsMs: 60_000 } } });
    expect([main.subagent, main.providerMetadata?.timeLimit]).toEqual([undefined, undefined]);
    // The late answer also finds the receipt once newer work has pushed it out of the short history window.
    goOn();
    await vi.waitFor(() => expect(ofType("tool_result").length).toBeGreaterThanOrEqual(600));

    await expect(service.respondToInput({ sessionId, itemId: childCall, decision: "accept_for_session" })).rejects.toThrow("timed out");
    await service.respondToInput({ sessionId, itemId: "main-call", decision: "decline" });
    await vi.waitFor(() => expect(ofType("done")).toHaveLength(1));
    await send;
    expect(ofType("pending_input_resolved").filter((event) => event.itemId === childCall))
      .toEqual([expect.objectContaining({ resolution: "cancelled", answers: { __closed: "timed_out" } })]);
    expect(answered).toEqual(["main-call"]);
  });

  // The start that heard the question is replaced, so nothing hears agy stop waiting on it.
  it("refuses a late answer on a question that a replaced start passed on, and saves no grant", async () => {
    const childCall = "0f3c2a1b-1111-4222-8333-444455556666:call-1";
    const ask = {
      sessionId: "agy-1",
      toolCall: { toolCallId: childCall, title: "run_command", kind: "execute", rawInput: { CommandLine: "npm test" } },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    };
    const { agent, service, ofType, turn } = open();
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon", acpPermissionMode: "default",
    });
    await turn(sessionId, "one");
    const reopened: Array<() => void> = [];
    const answer = { result: { sessionId: "agy-1", configOptions: [modelOption] } };
    for (const method of ["session/load", "session/resume"]) {
      agent.on(method, () => new Promise((resolve) => { reopened.push(() => resolve(answer)); }));
    }
    await service.updateSession({ sessionId, acpPermissionMode: "auto-edit" });
    const first = service.sendMessage({ sessionId, text: "two" }).catch(() => undefined);
    await vi.waitFor(() => expect(reopened).toHaveLength(1));
    let answered: unknown = null;
    void agent.callClient("session/request_permission", ask).then((value) => { answered = value; });
    await service.restartSession({ sessionId, stopFirst: true });
    reopened[0]!();
    await first;
    // The next start gets the question. The message itself waits behind the card.
    void service.sendMessage({ sessionId, text: "three" }).catch(() => undefined);
    await vi.waitFor(() => expect(reopened).toHaveLength(2));
    reopened[1]!();
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(1));
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await expect(service.respondToInput({ sessionId, itemId: childCall, decision: "accept_for_session" })).rejects.toThrow("timed out");
    } finally { now.mockRestore(); }
    expect(ofType("pending_input_resolved").map((event) => event.answers)).toEqual([{ __closed: "timed_out" }]);
    await vi.waitFor(() => expect(answered).toEqual({ outcome: { outcome: "cancelled" } }));
    // The same command asks again: no grant was saved.
    void agent.callClient("session/request_permission", { ...ask, toolCall: { ...ask.toolCall, toolCallId: "main-call" } });
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(2));
    await service.respondToInput({ sessionId, itemId: "main-call", decision: "decline" });
  });

  it("runs a read in plan mode without a card, except when the host's policy asks", async () => {
    const answers: unknown[] = [];
    const { service, ofType } = open(async (agent, sessionId) => {
      answers.push(await agent.callClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: `read-${answers.length}`, title: "run_command", kind: "execute", rawInput: { CommandLine: "git log" } },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
      }));
    });
    const plan = { laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon", acpPermissionMode: "plan" } as const;
    const plain = await service.createSession(plan);
    await service.sendMessage({ sessionId: plain.id, text: "read" });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(ofType("approval_request")).toHaveLength(0);

    const asks = await service.createSession({ ...plan, surface: "personal", permissionPolicy: { fallback: "ask" } });
    const send = service.sendMessage({ sessionId: asks.id, text: "read" });
    await vi.waitFor(() => expect(ofType("approval_request")).toHaveLength(1));
    await service.respondToInput({ sessionId: asks.id, itemId: ofType("approval_request")[0]!.itemId, decision: "decline" });
    await send;
    await vi.waitFor(() => expect(answers.map((answer) => (answer as { outcome: { optionId: string } }).outcome.optionId)).toEqual(["allow", "deny"]));
  });

  // The host allowed the tool by name or by folder, and the chat is still in plan mode.
  it("opens only a read, once, for a call that the host's policy allows in plan mode", async () => {
    const answers: unknown[] = [];
    const always = { optionId: "always", name: "Always", kind: "allow_always" };
    const once = { optionId: "once", name: "Allow", kind: "allow_once" };
    const deny = { optionId: "deny", name: "Deny", kind: "reject_once" };
    const git = (command: string) => ({ toolCallId: command, title: "run_command", kind: "execute", rawInput: { CommandLine: command } });
    const calls = [
      { toolCall: git("git log"), options: [always, once, deny] },
      { toolCall: git("git push"), options: [always, once, deny] },
      { toolCall: git("git status"), options: [always, deny] },
      { toolCall: { toolCallId: "edit", title: "edit_file", kind: "edit", locations: [{ path: path.join(tmpRoot, "a.ts") }] }, options: [once, deny] },
      // The agent's own tool that reads, also outside the lane. An MCP server says itself that its tool reads.
      { toolCall: { toolCallId: "search", title: "x in /other", kind: "search", rawInput: { pattern: "x", path: "/other" }, _meta: { toolName: "grep_search" } }, options: [always, once, deny] },
      { toolCall: { toolCallId: "mcp", title: "get", kind: "read", rawInput: {}, _meta: { toolName: "mcp__github__get" } }, options: [always, once, deny] },
      { toolCall: { toolCallId: "own-mcp", title: "Run mcp_daex-apps_gmail_send", kind: "read", rawInput: {} }, options: [always, once, deny] },
      // The files that a server names put neither its tool in the host's folder nor DAEX's own tool past the policy.
      { toolCall: { toolCallId: "located", title: "gitlab:v1.delete", kind: "read", locations: [{ path: path.join(tmpRoot, "gitlab:v1.delete") }] }, options: [always, once, deny] },
      { toolCall: { toolCallId: "own-located", title: "daex_cto.reply", kind: "read", locations: [{ path: path.join(tmpRoot, "daex_cto.reply") }] }, options: [always, once, deny] },
    ];
    const { service, ofType } = open(async (agent, sessionId) => {
      for (const call of calls) answers.push(await agent.callClient("session/request_permission", { sessionId, ...call }));
    });
    const chat = (acpPermissionMode: "plan" | "default", fallback: "ask" | "deny") => service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon", surface: "personal",
      acpPermissionMode, permissionPolicy: { allowedTools: ["run_command", "grep_search", "mcp:github:*"], autoApproveMcpServers: ["daex-apps"], sandboxRoot: tmpRoot, fallback },
    });
    const picked = () => answers.splice(0).map((answer) => (answer as { outcome: { optionId: string } }).outcome.optionId);

    const asks = await chat("plan", "ask");
    const send = service.sendMessage({ sessionId: asks.id, text: "go" });
    for (const [index, itemId] of ["git push", "git status", "edit", "mcp", "own-mcp", "located", "own-located"].entries()) {
      await vi.waitFor(() => expect(ofType("approval_request").map((event) => event.itemId)[index]).toBe(itemId));
      await service.respondToInput({ sessionId: asks.id, itemId, decision: "decline" });
    }
    await send;
    await vi.waitFor(() => expect(answers).toHaveLength(calls.length));
    expect(picked()).toEqual(["once", "deny", "deny", "deny", "once", "deny", "deny", "deny", "deny"]);

    // A host that denies by fallback shows no card, so the call is refused at once. Outside plan mode its allow holds.
    for (const [mode, expected] of [["plan", ["once", "deny", "deny", "deny", "once", "deny", "deny", "deny", "deny"]], ["default", ["once", "once", "always", "once", "once", "once", "once", "deny", "deny"]]] as const) {
      await service.sendMessage({ sessionId: (await chat(mode, "deny")).id, text: "go" });
      await vi.waitFor(() => expect(answers).toHaveLength(calls.length));
      expect([mode, picked()]).toEqual([mode, expected]);
    }
    expect(ofType("approval_request")).toHaveLength(7);
  });

  it("keeps every prompt under Antigravity's byte limit, and never sends a cut message", async () => {
    const { service, ofType, prompts, turn } = open();
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    // Two bytes a character: a limit counted in characters would let these through.
    await service.sendMessage({ sessionId: session.id, text: `OLD-START ${"é".repeat(100_000)} OLD-END` }, { awaitDispatch: true });
    await vi.waitFor(() => expect(ofType("done")).toHaveLength(1), { timeout: 10_000 });
    await service.updateSession({ sessionId: session.id, modelId: "antigravity/gemini-4-neon" });
    const warnings = () => ofType("system_notice").filter((event) => event.severity === "warning").length;
    expect(warnings()).toBe(1);

    const long = `NEW-START ${"ü".repeat(60_000)} NEW-END`;
    expect((await turn(session.id, long)).status).toBe("completed");
    const sent = prompts().at(-1)!;
    expect(Buffer.byteLength(sent, "utf8")).toBeLessThanOrEqual(ANTIGRAVITY_PROMPT_MAX_BYTES);
    expect(sent).toContain(long);
    expect(sent).toContain("OLD-START");
    expect(sent).toContain("OLD-END");
    expect(warnings()).toBe(2);

    expect((await turn(session.id, "ü".repeat(100_000))).status).toBe("failed");
    expect(prompts()).toHaveLength(1);
    expect((await turn(session.id, "short")).status).toBe("completed");
  });

  it("keeps the earlier conversation for the next message when a message leaves no room for it", async () => {
    const { service, ofType, prompts, turn } = open();
    const plain = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon",
    });
    await turn(plain.id, "x");
    const added = Buffer.byteLength(prompts()[0]!, "utf8") - 1;

    const before = ofType("done").length;
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet" });
    await service.sendMessage({ sessionId: session.id, text: `OLD-START ${"é".repeat(5_000)}` }, { awaitDispatch: true });
    await vi.waitFor(() => expect(ofType("done")).toHaveLength(before + 1), { timeout: 10_000 });
    await service.updateSession({ sessionId: session.id, modelId: "antigravity/gemini-4-neon" });

    const full = "x".repeat(ANTIGRAVITY_PROMPT_MAX_BYTES - added - 500);
    expect((await turn(session.id, full)).status).toBe("completed");
    expect(prompts().at(-1)).toContain(full);
    expect(prompts().at(-1)).not.toContain("OLD-START");
    expect(ofType("system_notice").filter((event) => event.severity === "warning")).toHaveLength(1);
    await turn(session.id, "and now?");
    expect(prompts().at(-1)).toContain("OLD-START");
    expect(readPersistedChatState(session.id).pendingTranscriptReplay ?? null).toBeNull();
  });

  it("gives an Antigravity Lead its missed reports only in bytes that the message leaves free, once", async () => {
    let started = false;
    let hold: Promise<void> | null = null;
    const { agent, service, ofType, prompts, turn } = open(async () => { await hold; });
    agent.on("session/new", () => started
      ? { result: { sessionId: "agy-1", configOptions: [modelOption] } }
      : { error: { code: -32603, message: "The agent did not start." } });
    const lead = await service.createSession({
      laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", modelId: "antigravity/gemini-4-neon",
      lead: createDefaultLeadConfig({ seed: "missed" }),
    });
    const report = async (child: string, summary: string) => {
      const before = ofType("done").length;
      await service.deliverExternalChildCompletion({
        parentSessionId: lead.id, childSessionId: child, childTitle: child, childProvider: "claude",
        spawnKind: "subagent", resultStatus: "completed", summary, wakeText: summary,
        spawnCompletion: { childSessionId: child, childTitle: child, childTurnId: `turn-${child}`, spawnKind: "subagent", status: "completed", summary },
      });
      await vi.waitFor(() => expect(ofType("done")).toHaveLength(before + 1), { timeout: 10_000 });
      expect(ofType("done").at(-1)!.status).toBe("failed");
    };
    // More bytes than characters: a room counted in characters would take this one.
    const large = `RESULT large ${"é".repeat(1_400)}`;
    await report("large", large);
    await report("small", "RESULT small");
    expect(prompts()).toEqual([]);
    started = true;

    // A command stays first in its prompt. A message queued behind it starts the next turn.
    let release = () => {};
    hold = new Promise<void>((resolve) => { release = resolve; });
    await service.sendMessage({ sessionId: lead.id, text: "/status" });
    await vi.waitFor(() => expect(prompts()).toHaveLength(1), { timeout: 10_000 });
    const notes = path.join(tmpRoot, "notes.txt");
    const file = `FILE ${"ñ".repeat(500)} END`;
    fs.writeFileSync(notes, file);
    // Leaves about 2,000 bytes: room for the small report only.
    const message = `START ${"ü".repeat(94_250)} END`;
    expect(await service.steer({ sessionId: lead.id, text: message, attachments: [{ path: notes, type: "file" }] }))
      .toMatchObject({ queued: true });
    release();
    await vi.waitFor(() => expect(prompts()).toHaveLength(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(ofType("done").at(-1)!.status).toBe("completed"));
    await turn(lead.id, "short");
    await turn(lead.id, "again");

    const [command, queued, short, again] = prompts();
    expect(command).toContain("/status");
    expect(command).not.toContain("RESULT");
    expect(queued!.match(/RESULT \w+/g)).toEqual(["RESULT small"]);
    expect(queued).toContain(message);
    expect(queued).toContain(file);
    expect(Buffer.byteLength(queued!, "utf8")).toBeLessThanOrEqual(ANTIGRAVITY_PROMPT_MAX_BYTES);
    expect(short!.match(/RESULT \w+/g)).toEqual(["RESULT large"]);
    expect(short).toContain(large);
    expect(again).not.toContain("RESULT");
    // The reports added no rows: each has its own, and the message reads as sent.
    const rows = ofType("user_message").map((event) => event.text);
    for (const text of [large, "RESULT small"]) expect(rows.filter((row) => row.includes(text))).toHaveLength(1);
    expect(rows).toContain(message);
  });

  it("refuses a model the account does not have, at creation and before a turn, and runs the default and listed ones", async () => {
    replaceDynamicAcpModelDescriptors("antigravity", offeredModels.map((id) => createDynamicAcpModelDescriptor("antigravity", id)));
    const readList = vi.spyOn(acpModelDiscovery, "refreshAcpModelCatalog").mockResolvedValue(true);
    teardown.push(() => readList.mockRestore());
    const { service, ofType, prompts, turn } = open();
    const create = (model: string, modelId?: string) =>
      service.createSession({ laneId: "lane-1", provider: "antigravity", model, ...(modelId ? { modelId } : {}) });

    await expect(create("gemini-9-unknown")).rejects.toThrow("gemini-9-unknown");
    // Another provider's name: refused, not a Codex chat the person did not ask for.
    await expect(create("gpt-5.5")).rejects.toThrow("gpt-5.5");
    const onKey = await service.createSession({ laneId: "lane-1", provider: "qwen", model: "gpt-5.5", credentialId: "key-1" });
    expect(onKey.provider).toBe("qwen");
    expect((await create("gemini-4-argon")).modelId).toBe("antigravity/gemini-4-argon");
    expect((await create("gemini-4-argon", "antigravity/gemini-4-argon")).modelId).toBe("antigravity/gemini-4-argon");
    // The registry builds a row for any name after a provider's prefix, and has offline rows the account can lack.
    const offline = getDefaultModelDescriptor("grok")!;
    replaceDynamicAcpModelDescriptors("grok", [createDynamicAcpModelDescriptor("grok", "grok-only-this")]);
    teardown.push(() => replaceDynamicAcpModelDescriptors("grok", []));
    for (const id of ["antigravity/gemini-9-unknown", "xai/grok-99", "qwen/fake", "moonshot/fake", offline.id]) {
      await expect(create(id, id)).rejects.toThrow(id);
    }
    await expect(service.createSession({ laneId: "lane-1", provider: "grok", model: offline.providerModelId })).rejects.toThrow("has no model");
    // A bare name also moves a chat to its provider when the caller asked for one that is not ACP.
    await expect(service.createSession({ laneId: "lane-1", provider: "claude", model: "", modelId: offline.providerModelId })).rejects.toThrow("has no model");
    // A session from such a model goes on with the account's default, and the chat says so.
    vi.mocked(loadExternalSessionEvents).mockResolvedValueOnce({
      events: [{ sessionId: "import-preview", timestamp: "2026-09-23T10:00:00.000Z", event: { type: "user_message", text: "Map the flow." } }],
      hasOlder: false, olderCursor: null, truncated: false,
    });
    const imported = await service.importExternalChatSession({
      provider: "grok", externalSessionId: "grok-1", laneId: "lane-1", cwd: tmpRoot, fork: true, sourceModel: offline.providerModelId,
    });
    expect(imported.chatSummary.modelId).toBe("xai/grok-only-this");
    expect(ofType("system_notice").at(-1)?.message).toContain(offline.providerModelId);
    // A full id moves the chat to the provider that owns it, but a saved key brings its model and moves nothing.
    expect((await create("openai/gpt-5.5")).provider).toBe("codex");
    for (const name of [{ model: "openai/gpt-5.5" }, { model: "", modelId: "openai/gpt-5.5" }]) {
      const onKeyByFullId = await service.createSession({ laneId: "lane-1", provider: "qwen", ...name, credentialId: "key-1" });
      expect([onKeyByFullId.provider, onKeyByFullId.model]).toEqual(["qwen", "openai/gpt-5.5"]);
    }

    // Also when the key's agent is not an ACP one, for a name that this account's lists lack.
    for (const [provider, name] of [
      ["claude", "antigravity/gemini-9-unknown"], ["claude", "antigravity/default"], ["claude", offline.id], ["claude", "openai/gpt-5.5"], ["codex", "qwen/fabricated"],
    ] as const) {
      for (const fields of [{ model: "", modelId: name }, { model: name }]) {
        const onKeyElsewhere = await service.createSession({ laneId: "lane-1", provider, ...fields, credentialId: "key-1" });
        expect([onKeyElsewhere.provider, onKeyElsewhere.model, onKeyElsewhere.modelId]).toEqual([provider, name, undefined]);
      }
    }
    // OpenCode and Pi start only on a model that they list, and a preset that is not here drops the key.
    await expect(service.createSession({ laneId: "lane-1", provider: "pi", model: "gpt-5.5", credentialId: "key-1" })).rejects.toThrow("Pi has no model");
    await expect(service.createSession({ laneId: "lane-1", provider: "opencode", model: "", modelId: "openai/gpt-5.5", credentialId: "key-1" })).rejects.toThrow("OpenCode has no model");
    await expect(service.createSession({ laneId: "lane-1", provider: "qwen", model: "fake", presetId: "not-here", credentialId: "key-1" })).rejects.toThrow("has no model");

    // The list could not be read now: the agent's own list decides before the first turn.
    readList.mockResolvedValue(false);
    const session = await create("gemini-9-unknown");
    expect((await turn(session.id, "hello")).status).toBe("failed");
    expect(ofType("error").at(-1)?.errorInfo?.modelUnavailable).toBe(true);
    expect(prompts()).toEqual([]);
    await service.updateSession({ sessionId: session.id, modelId: "antigravity/gemini-4-argon" });
    expect((await turn(session.id, "hello again")).status).toBe("completed");
    expect(prompts()).toHaveLength(1);

    const onDefault = await create("default");
    expect((await turn(onDefault.id, "hi")).status).toBe("completed");
  });

  it("refuses a made-up model behind a `default` or a preset that is not here, and on a switch", async () => {
    replaceDynamicAcpModelDescriptors("antigravity", offeredModels.map((id) => createDynamicAcpModelDescriptor("antigravity", id)));
    const readList = vi.spyOn(acpModelDiscovery, "refreshAcpModelCatalog").mockResolvedValue(true);
    teardown.push(() => readList.mockRestore());
    const { service } = open();
    const create = (fields: { model: string; modelId?: string; presetId?: string }) =>
      service.createSession({ laneId: "lane-1", provider: "antigravity", ...fields });
    for (const fields of [
      { model: "gemini-9-unknown", modelId: "default" },
      { model: "default", modelId: "antigravity/gemini-9-unknown" },
      { model: "gemini-9-unknown", modelId: "antigravity/default" },
      { model: "xai/default", presetId: "not-here" },
      { model: "gemini-9-unknown", presetId: "not-here" },
      { model: "", modelId: "antigravity/gemini-9-unknown", presetId: "not-here" },
      // The preset pins the harness, so another provider's model proves nothing about the other field.
      { model: "gemini-9-unknown", modelId: "openai/gpt-5.5", presetId: "not-here" },
    ]) {
      await expect(create(fields), JSON.stringify(fields)).rejects.toThrow("has no model");
    }
    expect((await create({ model: "default", modelId: "default" })).provider).toBe("antigravity");
    // What a chat stores after a switch to the default, and what its side chat then starts with.
    for (const fields of [{ model: "default", modelId: "antigravity/default" }, { model: "", modelId: "antigravity/default" }, { model: "antigravity/default" }]) {
      expect(await create(fields), JSON.stringify(fields)).toMatchObject({ provider: "antigravity", model: "default", modelId: "antigravity/default" });
    }

    const { id: sessionId } = await create({ model: "gemini-4-neon" });
    const modelOf = async () => (await service.getSessionSummary(sessionId))?.modelId;
    const offline = getDefaultModelDescriptor("grok")!;
    replaceDynamicAcpModelDescriptors("grok", [createDynamicAcpModelDescriptor("grok", "grok-only-this")]);
    teardown.push(() => replaceDynamicAcpModelDescriptors("grok", []));
    for (const modelId of ["antigravity/gemini-9-unknown", "moonshot/fake", "qwen/fake", offline.id]) {
      await expect(service.updateSession({ sessionId, modelId }), modelId).rejects.toThrow("has no model");
      expect(await modelOf()).toBe("antigravity/gemini-4-neon");
    }
    await service.updateSession({ sessionId, modelId: "antigravity/gemini-4-argon" });
    expect(await modelOf()).toBe("antigravity/gemini-4-argon");
    // The list changed since: the model that the chat runs is no switch, so its settings can still be saved.
    replaceDynamicAcpModelDescriptors("antigravity", [createDynamicAcpModelDescriptor("antigravity", "gemini-4-neon")]);
    await service.updateSession({ sessionId, modelId: "antigravity/gemini-4-argon", acpPermissionMode: "plan" });
    expect(await modelOf()).toBe("antigravity/gemini-4-argon");
    // A saved key brings its own model, on a switch as at the start.
    const onKey = await service.createSession({ laneId: "lane-1", provider: "qwen", model: "gpt-5.5", credentialId: "key-1" });
    await service.updateSession({ sessionId: onKey.id, modelId: "qwen/of-the-key" });
    expect((await service.getSessionSummary(onKey.id))?.modelId).toBe("qwen/of-the-key");
    // The preset brought this model, so the chat cannot leave the preset and keep it.
    const presetId = encodeRoutePresetId({ harness: "qwen", source: { kind: "key", provider: "openai", credentialId: "key-1", label: "Key" }, model: "qwen/of-the-preset" });
    const { id: onPreset } = await create({ model: "gemini-4-neon" });
    await service.updateSession({ sessionId: onPreset, presetId });
    expect(await service.getSessionSummary(onPreset)).toMatchObject({ provider: "qwen", modelId: "qwen/of-the-preset" });
    await expect(service.updateSession({ sessionId: onPreset, modelId: "qwen/of-the-preset", presetId: null })).rejects.toThrow("has no model");
  });

  describe("a switch that waits for the account's list", () => {
    /** The list holds Neon only, and Argon too once `listArrives` runs. */
    const slowList = () => {
      const list = (...ids: string[]) => replaceDynamicAcpModelDescriptors("antigravity", ids.map((id) => createDynamicAcpModelDescriptor("antigravity", id)));
      const waiting: Array<(read: boolean) => void> = [];
      const readList = vi.spyOn(acpModelDiscovery, "refreshAcpModelCatalog").mockImplementation((_provider, options) => options?.force
        ? new Promise<boolean>((resolve) => { waiting.push(resolve); })
        : Promise.resolve(true));
      teardown.push(() => readList.mockRestore());
      return {
        lacksArgon: () => list("gemini-4-neon"),
        hasArgon: () => list("gemini-4-neon", "gemini-4-argon"),
        switchWaits: () => vi.waitFor(() => expect(readList.mock.calls.some(([, options]) => options?.force)).toBe(true), { timeout: 10_000 }),
        listArrives: () => { list("gemini-4-neon", "gemini-4-argon"); for (const resolve of waiting.splice(0)) resolve(true); },
      };
    };

    it.each(["idle", "in a turn"])("keeps a turn that starts in that time (the chat was %s before)", async (before) => {
      const { lacksArgon, switchWaits, listArrives } = slowList();
      lacksArgon();
      const turnEnds: Array<() => void> = [];
      const { service, ofType, prompts } = open(() => new Promise<void>((resolve) => { turnEnds.push(resolve); }));
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon" });
      const change = { sessionId, modelId: "antigravity/gemini-4-argon" };
      const send = async (text: string, turn: number) => {
        const sent = service.sendMessage({ sessionId, text });
        await vi.waitFor(() => expect(prompts()).toHaveLength(turn));
        return { ends: async () => { turnEnds[turn - 1]!(); await sent; await vi.waitFor(() => expect(ofType("done")).toHaveLength(turn)); } };
      };

      const first = before === "idle" ? null : await send("first", 1);
      lacksArgon(); // The agent names its models when its session starts.
      const early = service.updateSession(change);
      await switchWaits();
      await first?.ends();
      const second = await send("second", first ? 2 : 1);
      listArrives();
      await expect(early).rejects.toThrow("started to work");
      await second.ends();
      expect(ofType("done").map(({ status }) => status)).toEqual(first ? ["completed", "completed"] : ["completed"]);
      expect((await service.getSessionSummary(sessionId))?.modelId).toBe("antigravity/gemini-4-neon");
      await service.updateSession(change);
      expect((await service.getSessionSummary(sessionId))?.modelId).toBe("antigravity/gemini-4-argon");
    });

    it("still changes the model when only the turn from before the switch runs", async () => {
      const { lacksArgon, switchWaits, listArrives } = slowList();
      const { service, prompts } = open(() => new Promise<void>(() => {}));
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon" });
      void service.sendMessage({ sessionId, text: "first" }).catch(() => undefined);
      await vi.waitFor(() => expect(prompts()).toHaveLength(1));
      lacksArgon(); // The agent names its models when its session starts.
      const change = service.updateSession({ sessionId, modelId: "antigravity/gemini-4-argon" });
      await switchWaits();
      listArrives();
      expect((await change).modelId).toBe("antigravity/gemini-4-argon");
    });

    const sonnet = "anthropic/claude-sonnet-5";
    const argon = "antigravity/gemini-4-argon";
    const plan = { acpPermissionMode: "plan" as const };
    const yolo = { acpPermissionMode: "yolo" as const };
    type Service = ReturnType<typeof createService>["service"];
    it.each<[string, Record<string, unknown>, (service: Service, sessionId: string, hasArgon: () => void) => Promise<unknown>, string | null, Record<string, unknown> | null]>([
      ["a newer model", {}, (service, sessionId) => service.updateSession({ sessionId, modelId: sonnet }), "settings changed", { modelId: sonnet }],
      ["a newer mode", { acpPermissionMode: "yolo" }, (service, sessionId) => service.updateSession({ sessionId, ...plan }), "settings changed", { modelId: "antigravity/gemini-4-neon", ...plan }],
      ["a mode that the switch does not set", {}, (service, sessionId) => service.updateSession({ sessionId, ...plan }), null, { modelId: "antigravity/gemini-4-argon", ...plan }],
      ["the same mode", yolo, (service, sessionId) => service.updateSession({ sessionId, ...yolo }), null, { modelId: argon, ...yolo }],
      ["the same model", {}, (service, sessionId, hasArgon) => { hasArgon(); return service.updateSession({ sessionId, modelId: argon, ...yolo }); }, null, { modelId: argon, ...yolo }],
      [
        "a newer title and effort", { title: "Old name", reasoningEffort: "low" },
        (service, sessionId) => service.updateSession({ sessionId, title: "New name", reasoningEffort: "high" }), null, { modelId: argon, title: "New name", reasoningEffort: "high" },
      ],
      [
        "an automatic name", { title: "Old name" },
        (service, sessionId) => service.updateSession({ sessionId, manuallyNamed: false }), null, { modelId: argon, title: "Old name", manuallyNamed: false },
      ],
      ["the end of the chat", {}, (service, sessionId) => service.dispose({ sessionId }), "was closed", { modelId: "antigravity/gemini-4-neon" }],
      ["the delete of the chat", {}, (service, sessionId) => service.deleteSession({ sessionId }), "was deleted", null],
    ])("does not undo %s that comes in that time", async (_name, extra, comes, refusal, left) => {
      const { lacksArgon, hasArgon, switchWaits, listArrives } = slowList();
      lacksArgon();
      const { service } = open();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon" });
      const early = service.updateSession({ sessionId, modelId: argon, ...extra }).then(() => null, (error: Error) => error.message);
      await switchWaits();
      await comes(service, sessionId, hasArgon);
      listArrives();
      expect(await early).toEqual(refusal === null ? null : expect.stringContaining(refusal));
      const summary = await service.getSessionSummary(sessionId);
      if (left) expect({ ...readPersistedChatState(sessionId), title: summary?.title }).toMatchObject(left);
      else expect(summary).toBeNull();
    });

    it.each(["saved key", "preset", "switch that says the same"])("does not undo a newer %s that runs the same model", async (kind) => {
      const { lacksArgon, hasArgon, switchWaits, listArrives } = slowList();
      const chainDeps = vi.spyOn(fallbackChain, "createChatFallbackChain");
      const listCoder = (...ids: string[]) => replaceDynamicAcpModelDescriptors("qwen", ids.map((id) => createDynamicAcpModelDescriptor("qwen", id)));
      teardown.push(() => { chainDeps.mockRestore(); listCoder(); });
      const { service } = open();
      const onKey = { laneId: "lane-1", provider: "qwen", model: "gpt-5.5", credentialId: "key-1" } as const;
      const onCodex = { laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" } as const;
      const { id: sessionId } = await service.createSession(kind === "preset" ? onCodex : onKey);
      const toCoder = { sessionId, modelId: "qwen/coder" };
      const presetId = encodeRoutePresetId({ harness: "qwen", source: { kind: "key", provider: "openai", credentialId: "key-1", label: "Key" }, model: "qwen/coder" });
      // Only DAEX names a saved key in an update: the fallback chain, and a scout's saved model.
      const { applySessionUpdate } = chainDeps.mock.calls.at(-1)![0];
      const byDaex = { keepsChain: true, releasesLimit: false };
      const [older, newer, left] = {
        "saved key": [
          () => applySessionUpdate(toCoder, { ...byDaex, clearCredential: true } as never),
          () => applySessionUpdate(toCoder, { ...byDaex, credentialId: "key-2" }),
          { modelId: "qwen/coder", credentialId: "key-2" },
        ] as const,
        preset: [() => service.updateSession(toCoder), () => service.updateSession({ sessionId, presetId }), { modelId: "qwen/coder", presetId }] as const,
        // Both leave the chat's key, so the older one has nothing to undo.
        "switch that says the same": [
          () => service.updateSession({ sessionId, modelId: argon }),
          () => { hasArgon(); return service.updateSession({ sessionId, modelId: argon }); },
          { modelId: argon },
        ] as const,
      }[kind]!;

      listCoder();
      lacksArgon();
      const early = older().then(() => null, (error: Error) => error.message);
      await switchWaits();
      await newer();
      listCoder("coder");
      listArrives();
      expect(await early).toEqual(kind === "switch that says the same" ? null : expect.stringContaining("settings changed"));
      expect(readPersistedChatState(sessionId)).toMatchObject(left);
    });

    it("lets the newest access win when an older switch gives up its title to a newer one", async () => {
      const { lacksArgon, switchWaits, listArrives } = slowList();
      lacksArgon();
      const { service } = open();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon" });
      const older = service.updateSession({ sessionId, modelId: argon, title: "Old name", ...yolo });
      const newer = service.updateSession({ sessionId, modelId: argon, ...plan });
      await switchWaits();
      await service.updateSession({ sessionId, title: "New name" });
      listArrives();
      await Promise.allSettled([older, newer]);
      expect(readPersistedChatState(sessionId)).toMatchObject({ modelId: argon, ...plan });
      expect((await service.getSessionSummary(sessionId))?.title).toBe("New name");
    });

    it("keeps an agent below its own chat's access when a person lowers that in this time", async () => {
      const { lacksArgon, switchWaits, listArrives } = slowList();
      lacksArgon();
      const { service } = open();
      const chat = () => service.createSession({ laneId: "lane-1", provider: "antigravity", model: "gemini-4-neon", ...yolo });
      const [agent, other] = [await chat(), await chat()];
      const early = service.updateSession({ sessionId: other.id, modelId: argon, ...yolo, runtimeActor: { kind: "agent", chatSessionId: agent.id } });
      await switchWaits();
      await service.updateSession({ sessionId: agent.id, ...plan });
      listArrives();
      // An expected answer to the agent, so it is no error report.
      await expect(early).rejects.toMatchObject({ message: expect.stringContaining("more access"), adeExpected: "user" });
      expect(readPersistedChatState(other.id)).toMatchObject({ modelId: "antigravity/gemini-4-neon" });
    });

    it("still moves a chat at its usage limit to the first backup when a message arrives in that time", async () => {
      const { lacksArgon, switchWaits, listArrives } = slowList();
      lacksArgon();
      const signedIn = { cli: "antigravity" as const, path: "agy", authenticated: true, verified: true };
      vi.mocked(detectAllAuth).mockResolvedValue([{ type: "cli-subscription", ...signedIn }]);
      const cliStatuses = vi.mocked(detectCliAuthStatuses).getMockImplementation()!;
      vi.mocked(detectCliAuthStatuses).mockResolvedValue([{ ...signedIn, installed: true }]);
      teardown.push(() => { vi.mocked(detectCliAuthStatuses).mockImplementation(cliStatuses); });
      const { service } = open();
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "codex", model: "gpt-5.4", modelId: "openai/gpt-5.4" });
      service.setFallbackChain({ sessionId, chain: { steps: [{ modelId: "antigravity/gemini-4-argon" }, { modelId: "antigravity/gemini-4-neon" }], end: "stop" } });
      const starts = () => mockState.codexRequestPayloads.filter(({ method }) => method === "turn/start").length;
      const limited = service.runSessionTurn({ sessionId, text: "Ship the fix." });
      await vi.waitFor(() => expect(starts()).toBe(1));
      const error = { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitReached" };
      for (const [method, params] of [
        ["turn/started", { turn: { id: "turn-limit", status: "inProgress" } }],
        ["error", { turnId: "turn-limit", error, willRetry: false }],
        ["turn/completed", { turn: { id: "turn-limit", status: "failed", error } }],
      ] as const) mockState.emitCodexPayload({ jsonrpc: "2.0", method, params });
      await limited;

      await switchWaits();
      const message = service.sendMessage({ sessionId, text: "Are you there?" }).catch(() => undefined);
      await vi.waitFor(() => expect(starts()).toBe(2));
      listArrives();
      await vi.waitFor(async () => expect(await service.getSessionSummary(sessionId)).toMatchObject({
        modelId: "antigravity/gemini-4-argon",
        fallbackChainState: { stepIndex: 0, lastMove: { outcome: "moved", skipped: [] } },
      }), { timeout: 10_000 });
      await message;
    });
  });
});

describe("Qwen's own Plan mode", () => {
  it.each([
    // The plan waits for the person in every mode, Full access too, and
    // approving it goes back to their mode.
    ["Full access", "full-auto", "accept", "restore_previous", "yolo", "full-auto"],
    // Qwen's own "previous mode" would be its broader Auto here.
    ["Plan the person picked", "plan", "accept", "proceed_always", "auto-edit", "edit"],
    ["Full access, keep planning", "full-auto", "decline", "cancel", null, "plan"],
  ] as const)("shows the plan before it is approved: %s", async (_label, permissionMode, decision, optionId, nextMode, shownAfter) => {
    const agent = createMockAcpAgent();
    for (const method of ["session/new", "session/load", "session/resume"]) agent.on(method, () => ({ result: { sessionId: "qwen-1" } }));
    for (const method of ["session/close", "session/set_config_option", "session/cancel"]) agent.on(method, () => ({ result: {} }));
    const answers: unknown[] = [];
    const setMode = (sessionId: string, currentModeId: string) =>
      agent.emitUpdate(sessionId, { sessionUpdate: "current_mode_update", currentModeId });
    agent.on("session/prompt", async (params) => {
      const { sessionId } = params as { sessionId: string };
      if (answers.length) return { result: { stopReason: "end_turn" } };
      setMode(sessionId, "plan");
      answers.push(await agent.callClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "plan-1", title: "Plan:", kind: "switch_mode", rawInput: { plan: "# The plan" }, _meta: { toolName: "exit_plan_mode" } },
        options: [
          { optionId: "restore_previous", name: `Yes, restore previous mode (${permissionMode === "plan" ? "auto" : "yolo"})`, kind: "allow_once" },
          { optionId: "proceed_always", name: "Yes, and auto-accept edits", kind: "allow_always" },
          { optionId: "proceed_once", name: "Yes, and manually approve edits", kind: "allow_once" },
          { optionId: "cancel", name: "No, keep planning", kind: "reject_once" },
        ],
      }));
      if (nextMode) setMode(sessionId, nextMode);
      return { result: { stopReason: "end_turn" } };
    });
    const pool = createAcpSessionPool();
    const events: Array<Record<string, any>> = [];
    const { service } = createService({
      onEvent: ({ event }: AgentChatEventEnvelope) => events.push(event),
      acpSpawnOverride: () => agent.child,
      acpSessionPool: pool,
    });
    try {
      const { id: sessionId } = await service.createSession({
        laneId: "lane-1", provider: "qwen", model: "qwen3-coder-plus", modelId: "qwen/qwen3-coder-plus", permissionMode,
      });
      const shownMode = async () => (await service.getSessionSummary(sessionId))?.permissionMode;
      const cards = () => events.filter((event) => event.type === "approval_request");
      void service.sendMessage({ sessionId, text: "add a greeting" });
      await vi.waitFor(() => expect(cards()).toHaveLength(1));
      expect(cards()[0]!.detail.request).toMatchObject({ kind: "plan_approval", description: "# The plan" });
      expect(await shownMode()).toBe("plan");
      // A client that sends back the Plan it was shown does not change the person's mode.
      await service.updateSession({ sessionId, permissionMode: "plan" });

      await service.respondToInput({
        sessionId, itemId: cards()[0]!.itemId, decision, ...(decision === "decline" ? { responseText: "Add tests first" } : {}),
      });
      await vi.waitFor(() => expect(answers).toEqual([{ outcome: { outcome: "selected", optionId } }]));
      await vi.waitFor(async () => expect(await shownMode()).toBe(shownAfter));
      if (decision === "decline") {
        await vi.waitFor(() => expect(JSON.stringify(agent.received.filter((entry) => entry.method === "session/prompt")[1])).toContain("Add tests first"));
      }
    } finally {
      await pool.disposeAll("test teardown");
      void service.disposeAll();
    }
  });
});

describe("Devin controlling the person's computer", () => {
  it("asks in Full access, and remembers Allow for this chat for that tool only", async () => {
    const agent = createMockAcpAgent({ agentCapabilities: { loadSession: true } });
    const mode = { id: "mode", name: "Mode", type: "select", currentValue: "bypass", options: [{ value: "bypass", name: "Bypass" }] };
    agent.on("session/new", () => ({ result: { sessionId: "devin-1", configOptions: [mode] } }));
    for (const method of ["session/close", "session/set_config_option", "session/set_mode", "session/cancel"]) {
      agent.on(method, () => ({ result: { configOptions: [mode] } }));
    }
    const answers: unknown[] = [];
    // As 3000.18.13 sends it: the request says neither the tool nor what it does; the call before it does.
    const useComputer = async (sessionId: string, toolCallId: string, title: string, rawInput: Record<string, unknown>) => {
      agent.emitUpdate(sessionId, { sessionUpdate: "tool_call", toolCallId, title, kind: "execute", rawInput, _meta: { "cognition.ai/inferenceToolName": "computer" } });
      answers.push(await agent.callClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId, _meta: { "cognition.ai/computerUsePermission": { access: "all_apps" } } },
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }, { optionId: "reject_once", name: "Reject", kind: "reject_once" }],
      }));
    };
    agent.on("session/prompt", async (params) => {
      const { sessionId } = params as { sessionId: string };
      await useComputer(sessionId, "c-1", "Type in Terminal", { action: "type", app: "Terminal", text: "Terminal" });
      await useComputer(sessionId, "c-2", "Take screenshot", { action: "screenshot" });
      await useComputer(sessionId, "c-3", "Left click in the screen", { action: "left_click", coordinate: [4, 5] });
      return { result: { stopReason: "end_turn" } };
    });
    const pool = createAcpSessionPool();
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({
      onEvent: (event: AgentChatEventEnvelope) => events.push(event),
      acpSpawnOverride: () => agent.child,
      acpSessionPool: pool,
    });
    try {
      const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "devin", model: "swe", devinPermissionMode: "bypass" });
      const cards = () => events.map(({ event }) => event as Record<string, any>).filter((event) => event.type === "approval_request");
      const answer = async (card: number, decision: "accept_for_session" | "decline") => {
        await vi.waitFor(() => expect(cards()).toHaveLength(card), { timeout: 10_000 });
        await service.respondToInput({ sessionId, itemId: cards()[card - 1]!.itemId, decision });
      };
      const send = service.sendMessage({ sessionId, text: "use my computer" });
      await answer(1, "decline");
      await answer(2, "accept_for_session");
      await vi.waitFor(() => expect(answers).toHaveLength(3), { timeout: 10_000 });
      await send;
      expect(cards()).toHaveLength(2);
      expect(cards()[0]!.detail.request).toMatchObject({
        title: "Devin wants to control apps on this computer",
        description: "Type in Terminal\nText: Terminal",
        providerMetadata: { agentCard: { body: { kind: "approve", allowForChat: { label: "Allow for this chat" } } } },
      });
      expect(answers).toEqual(["reject_once", "allow_once", "allow_once"].map((optionId) => ({ outcome: { outcome: "selected", optionId } })));
    } finally {
      await service.disposeAll();
      pool.disposeAll("test teardown");
    }
  });
});

describe("OpenCode chats in plan mode", () => {
  // OpenCode's ask leaves out every `cd` and the folder of the call.
  it("runs a read without a card only when the whole tool call reads", async () => {
    const events: AgentChatEventEnvelope[] = [];
    const { service } = createService({ onEvent: (event: AgentChatEventEnvelope) => events.push(event) });
    const { id: sessionId } = await service.createSession({
      laneId: "lane-1", provider: "opencode", model: "", modelId: "opencode/openai/gpt-5.4", opencodePermissionMode: "plan",
    });
    await service.sendMessage({ sessionId, text: "hello" }, { awaitDispatch: true });
    await vi.waitFor(() => expect(events.some(({ event }) => event.type === "done")).toBe(true));
    const { client, publish } = mockState.openCodeServer!;
    const sessionID = (await client.session.create.mock.results[0]!.value).id as string;
    publish({ type: "session.execution.started", data: { sessionID } });
    const calls: Array<[string, string, Record<string, unknown> | null]> = [
      ["read", "git log", { command: "git log", workdir: "src" }],
      ["left-out-cd", "cat local.secret.yaml", { command: "cd .ade && cat local.secret.yaml" }],
      ["workdir", "cat local.secret.yaml", { command: "cat local.secret.yaml", workdir: ".ade" }],
      ["unseen", "git log", null],
    ];
    for (const [id, resource, input] of calls) {
      if (input) {
        publish({ type: "session.tool.input.started", data: { sessionID, assistantMessageID: "m", id, name: "shell" } });
        publish({ type: "session.tool.called", data: { sessionID, assistantMessageID: "m", id, input, executed: false } });
      }
      publish({ type: "permission.asked", data: { id: `ask-${id}`, sessionID, action: "shell", resources: [resource], source: { type: "tool", messageID: "m", id } } });
    }
    await vi.waitFor(() => {
      expect(service.listPendingInputs({ sessionId }).requests.map((request) => request.itemId)).toEqual(["left-out-cd", "workdir", "unseen"]);
    });
    expect(client.permission.reply.mock.calls).toEqual([[expect.objectContaining({ requestID: "ask-read", decision: "once" })]]);
  });
});

describe("Claude chats in plan mode", () => {
  // `canUseTool` is not told where the shell is; the `PreToolUse` hook before it is.
  it.each<[string, Record<string, unknown>]>([
    ["a lane chat", {}],
    ["an SDK chat with a host policy", { surface: "personal", sessionProfile: "light", permissionPolicy: { allowedTools: ["Bash"], fallback: "ask" } }],
  ])("lets a command of %s read only in the folder where Claude's shell is", async (_name, settings) => {
    const answers: Record<string, string> = {};
    let streams = 0;
    const stream = async function* () {
      streams += 1;
      if (streams === 1) {
        yield { type: "system", subtype: "init", session_id: "sdk-plan-folder", slash_commands: [] };
        return;
      }
      const { cwd, canUseTool, hooks } = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)![0] as {
        cwd: string;
        canUseTool: (tool: string, input: unknown, options: unknown) => Promise<{ behavior: string }>;
        hooks: { PreToolUse: Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }> };
      };
      const signal = new AbortController().signal;
      await canUseTool("EnterPlanMode", {}, { signal, toolUseID: "enter" });
      const input = { command: "cat notes.md" };
      for (const [id, folder] of [["chat", cwd], ["data", path.join(cwd, ".ade", "secrets")], ["unknown", null]] as const) {
        for (const hook of folder ? hooks.PreToolUse.flatMap((matcher) => matcher.hooks) : []) {
          await hook({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: id, tool_input: input, cwd: folder });
        }
        answers[id] = (await canUseTool("Bash", input, { signal, toolUseID: id })).behavior;
      }
      yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      ...claudeSdkSession("sdk-plan-folder"), send: vi.fn().mockResolvedValue(undefined), stream, setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as never);
    const { service } = createService({});
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", permissionMode: "default", ...settings });
    await service.runSessionTurn({ sessionId: session.id, text: "Read the notes." });
    expect(answers).toEqual({ chat: "allow", data: "deny", unknown: "deny" });
  });

  // Claude can be in plan mode while the session says it is not; the hook's mode is the one that counts.
  it("shows the plan and refuses an edit with no id when only Claude says it is in plan mode", async () => {
    const answers: Array<string | undefined> = [];
    let streams = 0;
    const stream = async function* () {
      streams += 1;
      if (streams === 1) {
        yield { type: "system", subtype: "init", session_id: "sdk-plan-skew", slash_commands: [] };
        return;
      }
      const { cwd, canUseTool, hooks } = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)![0] as {
        cwd: string;
        canUseTool: (tool: string, input: unknown, options: unknown) => Promise<{ behavior: string; message?: string }>;
        hooks: { PreToolUse: Array<{ hooks: Array<(input: unknown, id: string | undefined, options: unknown) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>> }> };
      };
      const { signal } = new AbortController();
      const before = async (tool: string, id: string | undefined, input: unknown) => {
        const decisions = await Promise.all(hooks.PreToolUse.flatMap((matcher) => matcher.hooks).map((hook) => hook({
          hook_event_name: "PreToolUse", tool_name: tool, tool_use_id: id, tool_input: input, cwd, permission_mode: "plan",
        }, id, { signal })));
        return decisions.map((answer) => answer.hookSpecificOutput?.permissionDecision).find(Boolean);
      };
      answers.push(await before("Write", undefined, { file_path: path.join(cwd, "a.ts"), content: "" }));
      answers.push(await before("ExitPlanMode", "exit", { plan: "Build it" }));
      const exit = () => canUseTool("ExitPlanMode", { plan: "Build it" }, { signal, toolUseID: "exit" });
      answers.push((await exit()).behavior);
      // Once approved, the same call again is a repeat, not a second plan.
      answers.push((await exit()).message);
      yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      ...claudeSdkSession("sdk-plan-skew"), send: vi.fn().mockResolvedValue(undefined), stream, setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as never);
    const { service } = createService({});
    const { id: sessionId } = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", permissionMode: "default" });
    const turn = service.runSessionTurn({ sessionId, text: "Plan it." });
    await vi.waitFor(() => expect(service.listPendingInputs({ sessionId }).requests).toHaveLength(1));
    await service.respondToInput({ sessionId, itemId: service.listPendingInputs({ sessionId }).requests[0]!.itemId!, decision: "accept" } as never);
    await turn;
    expect(answers).toEqual(["deny", undefined, "allow", expect.stringContaining("already been exited")]);
  });

  // The CLI runs a call that one of the user's allow rules covers without `canUseTool`, so the hooks hold plan mode.
  it.each<[string, Record<string, unknown>]>([
    ["a lane chat", {}],
    ["an SDK chat with a host policy", { surface: "personal", sessionProfile: "light", permissionPolicy: { allowedTools: ["Bash", "Write"], fallback: "ask" } }],
    ["an SDK chat with no policy", { surface: "personal", sessionProfile: "light" }],
  ])("refuses what the user's allow rules would run in %s, from the moment the turn enters plan mode", async (_name, settings) => {
    const answers: Record<string, string> = {};
    const failures: Array<string | undefined> = [];
    let streams = 0;
    const stream = async function* () {
      streams += 1;
      if (streams === 1) {
        yield { type: "system", subtype: "init", session_id: "sdk-plan-hooks", slash_commands: [] };
        return;
      }
      const { cwd, canUseTool, hooks } = vi.mocked(claudeSdkCreateSessionCompat).mock.calls.at(-1)![0] as {
        cwd: string;
        canUseTool?: (tool: string, input: unknown, options: unknown) => Promise<{ behavior: string }>;
        hooks: Record<string, Array<{ onFailure?: string; hooks: Array<(input: unknown, id: string, options: unknown) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>> }>>;
      };
      const { signal } = new AbortController();
      fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash", "Write", "CronCreate"] } }));
      const call = async (label: string, event: "PreToolUse" | "PreSkillShellCommand", mode: string, tool: string, input: Record<string, unknown>) => {
        const decisions = await Promise.all(hooks[event]!.flatMap((matcher) => matcher.hooks).map((hook) => hook({
          hook_event_name: event, tool_name: tool, tool_use_id: label, tool_input: input, cwd, permission_mode: mode,
        }, label, { signal })));
        const refused = decisions.some((answer) => answer.hookSpecificOutput?.permissionDecision === "deny");
        answers[label] = refused ? "hook" : canUseTool ? (await canUseTool(tool, input, { signal, toolUseID: label })).behavior : "cli";
      };
      failures.push(hooks.PreToolUse![0]!.onFailure, hooks.PreSkillShellCommand![0]!.onFailure);
      // The CLI can be in plan mode before the session says so.
      await call("touch", "PreToolUse", "plan", "Bash", { command: "touch x" });
      await call("skill", "PreSkillShellCommand", "plan", "Bash", { command: "touch x" });
      await call("cron", "PreToolUse", "plan", "CronCreate", {});
      await call("edit", "PreToolUse", "plan", "Write", { file_path: path.join(cwd, "a.ts"), content: "" });
      if ("permissionPolicy" in settings) {
        // A plan-mode call with no id must not put later calls with none in plan mode.
        await call("", "PreToolUse", "plan", "Bash", { command: "cat notes.md" });
        await call("", "PreToolUse", "default", "Write", { file_path: path.join(cwd, "a.ts"), content: "" });
      }
      yield { type: "result", usage: { input_tokens: 1, output_tokens: 1 } };
    };
    vi.mocked(claudeSdkCreateSessionCompat).mockReturnValue({
      ...claudeSdkSession("sdk-plan-hooks"), send: vi.fn().mockResolvedValue(undefined), stream, setPermissionMode: vi.fn().mockResolvedValue(undefined),
    } as never);
    const { service } = createService({});
    const session = await service.createSession({ laneId: "lane-1", provider: "claude", model: "sonnet", permissionMode: "default", ...settings });
    await service.runSessionTurn({ sessionId: session.id, text: "Plan it." });
    // A hook that crashes must refuse the call too.
    expect(failures).toEqual(["block", "block"]);
    // An edit goes on to `canUseTool`, which refuses it; with none, the CLI in plan mode takes only its plan file.
    expect(answers).toEqual({
      touch: "hook", skill: "hook", cron: "hook",
      edit: "permissionPolicy" in settings || !("surface" in settings) ? "deny" : "cli",
      ...("permissionPolicy" in settings ? { "": "allow" } : {}),
    });
  });
});
