import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  CLAUDE_FILE_EDIT_TOOLS,
  CLAUDE_NO_APPROVAL_TOOLS,
  CLAUDE_READ_ONLY_TOOLS,
  claudeBuiltInIsReadOnly,
  claudePlanModeFence,
  claudeToolAllowedInPlanMode,
  claudeToolCallAllowedInPlanMode,
  claudeToolCallAllowedInSideChat,
  claudeToolCallAllowedInVerify,
  claudeToolInputPaths,
  claudeAllowRulesCoverTool,
  claudeToolNeedsApproval,
  claudeToolNeedsHostAsk,
  normalizeToolNameForApproval,
  readClaudeAllowRules,
} from "./claudeToolGate";
import {
  matchAcpDaexOwnMcpTool,
  normalizeDaexOwnMcpServerName,
  parseDaexOwnMcpToolName,
} from "./daexOwnMcpTool";
import { HOST_TOOL_APPROVAL_NAMES } from "../../../shared/__fixtures__/hostToolApprovalNames";

describe("normalizeToolNameForApproval", () => {
  it("collapses case and every run of punctuation to one underscore", () => {
    expect(normalizeToolNameForApproval("NotebookEdit")).toBe("notebookedit");
    expect(normalizeToolNameForApproval("notebook-edit")).toBe("notebook_edit");
    expect(normalizeToolNameForApproval("  Notebook Edit  ")).toBe("notebook_edit");
  });

  it("keeps an MCP tool's server prefix attached", () => {
    expect(normalizeToolNameForApproval("mcp__srv__read")).toBe("mcp_srv_read");
  });
});

describe("claudeBuiltInIsReadOnly", () => {
  // The one exemption from prompting under `fallback: "ask"`. It decides
  // whether an embedder gets an approval card for every single file read, so
  // it is worth being able to answer without booting the chat service.
  it("matches every member of the set, in any casing", () => {
    for (const tool of CLAUDE_READ_ONLY_TOOLS) {
      expect(claudeBuiltInIsReadOnly(tool)).toBe(true);
      expect(claudeBuiltInIsReadOnly(tool.toUpperCase())).toBe(true);
    }
  });

  it("refuses a name that merely contains one", () => {
    // Literal membership, never a substring: this is the bug the whole
    // permission-policy module replaced.
    expect(claudeBuiltInIsReadOnly("ReadTheDatabase")).toBe(false);
    expect(claudeBuiltInIsReadOnly("GrepAndDelete")).toBe(false);
  });

  it("never exempts a host MCP tool, however read-only it sounds", () => {
    // An MCP tool normalizes with its `mcp_<server>_` prefix intact, so it
    // cannot collide with a bare built-in name.
    expect(claudeBuiltInIsReadOnly("mcp__srv__read")).toBe(false);
    for (const tool of HOST_TOOL_APPROVAL_NAMES) {
      expect(claudeBuiltInIsReadOnly(tool)).toBe(false);
    }
  });

  it("holds Claude's mutating built-ins outside the set", () => {
    for (const tool of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "Task"]) {
      expect(claudeBuiltInIsReadOnly(tool)).toBe(false);
    }
  });
});

describe("claudeToolInputPaths", () => {
  it("reads every accepted key and de-duplicates", () => {
    expect(claudeToolInputPaths({ file_path: "a.ts" })).toEqual(["a.ts"]);
    expect(claudeToolInputPaths({ filePath: "a.ts", path: "a.ts" })).toEqual(["a.ts"]);
    expect(claudeToolInputPaths({ notebook_path: "n.ipynb" })).toEqual(["n.ipynb"]);
    expect(claudeToolInputPaths({ notebookPath: "n.ipynb" })).toEqual(["n.ipynb"]);
  });

  it("reads a MultiEdit's per-edit paths", () => {
    expect(claudeToolInputPaths({
      edits: [{ file_path: "a.ts" }, { file_path: "b.ts" }, { file_path: "a.ts" }, null, "x"],
    })).toEqual(["a.ts", "b.ts"]);
  });

  it("returns nothing for a tool that names no path", () => {
    // `Bash` carries a command. An empty result is what makes containment fall
    // through to the tool rules and the fallback rather than judge a command by
    // a directory that cannot change.
    expect(claudeToolInputPaths({ command: "rm -rf /" })).toEqual([]);
    expect(claudeToolInputPaths({})).toEqual([]);
  });

  it("ignores non-strings and blank strings", () => {
    expect(claudeToolInputPaths({ file_path: 42, path: "   ", filePath: null })).toEqual([]);
  });
});

describe("claudeToolNeedsApproval", () => {
  // ADE's pre-policy rule: the behavior of every chat that supplies no
  // permission policy.
  // Built-ins outside the allowlist, plus a name no CLI has shipped yet.
  const UNLISTED_TOOLS = [
    "CronCreate", "CronDelete", "PushNotification", "RemoteTrigger", "Monitor",
    "Workflow", "SendMessage", "EnterWorktree", "SomeFutureTool",
  ];

  it("asks for a tool not on the allowlist in Manual and Accept edits", () => {
    for (const mode of ["default", "acceptEdits"]) {
      for (const tool of UNLISTED_TOOLS) {
        expect(claudeToolNeedsApproval(tool, {}, mode), `${tool} in ${mode}`).toBe(true);
      }
    }
  });

  it("never asks for an allowlisted tool in Manual or Accept edits", () => {
    for (const mode of ["default", "acceptEdits"]) {
      for (const tool of CLAUDE_NO_APPROVAL_TOOLS) {
        expect(claudeToolNeedsApproval(tool, {}, mode), `${tool} in ${mode}`).toBe(false);
      }
    }
    // The CLI's own spellings, not just the normalized keys.
    for (const tool of ["TodoWrite", "TaskCreate", "ListMcpResourcesTool", "ListAgents", "CronList", "ExitPlanMode", "Agent", "Task", "ScheduleWakeup"]) {
      expect(claudeToolNeedsApproval(tool, {}, "default"), tool).toBe(false);
    }
  });

  it("never asks under Bypass, whatever the tool", () => {
    for (const tool of [...UNLISTED_TOOLS, "Bash", "PowerShell", "Write", "mcp__db__drop_table"]) {
      expect(claudeToolNeedsApproval(tool, {}, "bypassPermissions"), tool).toBe(false);
    }
  });

  it("leaves Plan mode to its own fence and Auto on the substring rule", () => {
    for (const tool of [...UNLISTED_TOOLS, "Bash", "Write", "Edit"]) {
      expect(claudeToolNeedsApproval(tool, {}, "plan"), tool).toBe(false);
    }
    for (const tool of ["Bash", "PowerShell", "Write", "Edit", "MultiEdit", "NotebookEdit", "Agent", "ListAgents"]) {
      expect(claudeToolNeedsApproval(tool, {}, "auto"), tool).toBe(true);
    }
    for (const tool of ["CronCreate", "PushNotification", "Task", "SomeFutureTool"]) {
      expect(claudeToolNeedsApproval(tool, {}, "auto"), tool).toBe(false);
    }
  });

  it("runs the file-edit tools on their own under Accept edits, and asks for the shells", () => {
    for (const tool of CLAUDE_FILE_EDIT_TOOLS) {
      expect(claudeToolNeedsApproval(tool, {}, "acceptEdits"), tool).toBe(false);
    }
    expect(claudeToolNeedsApproval("MultiEdit", {}, "acceptEdits")).toBe(false);
    expect(claudeToolNeedsApproval("Bash", {}, "acceptEdits")).toBe(true);
  });

  it("asks for the mutating built-ins under Manual", () => {
    for (const tool of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"]) {
      expect(claudeToolNeedsApproval(tool, {}, "default")).toBe(true);
    }
  });

  it("matches the allowlist by exact name, never a substring", () => {
    expect(claudeToolNeedsApproval("TodoWriteAndDeploy", {}, "default")).toBe(true);
    expect(claudeToolNeedsApproval("mcp__srv__todowrite", {}, "default")).toBe(true);
  });

  it("never prompts for a read-only built-in in any mode", () => {
    for (const mode of ["default", "acceptEdits", "bypassPermissions", "plan"]) {
      for (const tool of CLAUDE_READ_ONLY_TOOLS) {
        expect(claudeToolNeedsApproval(tool, {}, mode)).toBe(false);
      }
    }
  });

  // An MCP tool's risk is never guessed from its name: every call asks in the
  // modes that ask, as the Claude CLI does, and full access still never asks.
  it("asks before every MCP tool call in default and acceptEdits", () => {
    for (const mode of ["default", "acceptEdits"]) {
      expect(claudeToolNeedsApproval("mcp__db__drop_table", {}, mode)).toBe(true);
      expect(claudeToolNeedsApproval("mcp__srv__delete_project", {}, mode)).toBe(true);
      expect(claudeToolNeedsApproval("mcp__srv__read", {}, mode, { name: "srv", source: "user" })).toBe(true);
    }
    for (const mode of ["bypassPermissions", "plan"]) {
      expect(claudeToolNeedsApproval("mcp__db__drop_table", {}, mode)).toBe(false);
    }
  });

  it("exempts only DAEX's own MCP servers, by exact name and source", () => {
    expect(claudeToolNeedsApproval("mcp__daex-cto__replyNow", {}, "default", { name: "daex-cto", source: "sdk" })).toBe(false);
    expect(claudeToolNeedsApproval("mcp__daex-apps__COMPOSIO_MULTI_EXECUTE_TOOL", {}, "default")).toBe(false);
    // A configured server that borrows the CTO's name is not the host's own.
    expect(claudeToolNeedsApproval("mcp__daex-cto__replyNow", {}, "default", { name: "daex-cto", source: "project" })).toBe(true);
    for (const name of ["daex-cto-evil", "my-daex-apps", "daex"]) {
      expect(claudeToolNeedsApproval(`mcp__${name}__run`, {}, "default")).toBe(true);
    }
  });

  it("asks for PowerShell as it does for Bash", () => {
    expect(claudeToolNeedsApproval("PowerShell", {}, "default")).toBe(true);
    expect(claudeToolNeedsApproval("PowerShell", {}, "acceptEdits")).toBe(true);
  });
});

describe("claudeToolNeedsHostAsk", () => {
  // The PreToolUse hook's question: the CLI runs most built-ins without ever
  // calling `canUseTool` (measured on CLI 2.1.332), so DAEX must say "ask".
  it("asks for an unlisted built-in in Manual and Accept edits only", () => {
    for (const tool of ["CronCreate", "PushNotification", "SendMessage", "SomeFutureTool"]) {
      expect(claudeToolNeedsHostAsk(tool, "default"), tool).toBe(true);
      expect(claudeToolNeedsHostAsk(tool, "acceptEdits"), tool).toBe(true);
      for (const mode of ["bypassPermissions", "plan", "auto"]) {
        expect(claudeToolNeedsHostAsk(tool, mode), `${tool} in ${mode}`).toBe(false);
      }
    }
  });

  it("leaves allowlisted tools, shells, file edits and MCP tools to the CLI", () => {
    // The CLI routes the last three through its own check and the user's allow
    // rules; forcing an ask would card a read-only `ls`.
    for (const tool of ["Read", "TodoWrite", "AskUserQuestion", "ExitPlanMode", "Agent", "ScheduleWakeup", "Bash", "PowerShell", "Write", "Edit", "mcp__db__drop_table"]) {
      expect(claudeToolNeedsHostAsk(tool, "default"), tool).toBe(false);
    }
  });
});

describe("claude allow rules", () => {
  it("covers a tool named bare or with (*), and nothing narrower", () => {
    expect(claudeAllowRulesCoverTool(["PushNotification"], "PushNotification")).toBe(true);
    expect(claudeAllowRulesCoverTool(["CronCreate(*)"], "CronCreate")).toBe(true);
    expect(claudeAllowRulesCoverTool(["Agent(Explore)"], "Agent")).toBe(false);
    expect(claudeAllowRulesCoverTool(["CronCreate()"], "CronCreate")).toBe(false);
    expect(claudeAllowRulesCoverTool(["Push", "PushNotificationX", 42], "PushNotification")).toBe(false);
  });

  it("reads only the layers the chat loads, and skips a malformed file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-claude-rules-"));
    try {
      const configDir = path.join(root, "config");
      const cwd = path.join(root, "lane");
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({ permissions: { allow: ["CronCreate"] } }));
      fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), "{ not json");
      fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Monitor", 7] } }));
      expect(await readClaudeAllowRules({ configDir, cwd, settingSources: ["user", "project", "local"] }))
        .toEqual(["CronCreate", "Monitor"]);
      // A chat that loads only the user layer: a project rule must not skip its card.
      expect(await readClaudeAllowRules({ configDir, cwd, settingSources: ["user"] })).toEqual(["CronCreate"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("claudeToolAllowedInPlanMode", () => {
  it("keeps read-only built-ins and the plan flow usable", () => {
    for (const tool of CLAUDE_READ_ONLY_TOOLS) {
      expect(claudeToolAllowedInPlanMode(tool)).toBe(true);
    }
    for (const tool of ["EnterPlanMode", "ExitPlanMode", "AskUserQuestion", "ask_user", "Agent", "Task"]) {
      expect(claudeToolAllowedInPlanMode(tool)).toBe(true);
    }
  });

  it("refuses anything else, including names the mutating heuristic misses", () => {
    // The plan fence is an allowlist, not the prompting heuristic: plan mode
    // never prompts, so anything it does not name is refused.
    for (const tool of ["Write", "Edit", "NotebookEdit", "Bash", "PowerShell", "mcp__filesystem__delete_file"]) {
      expect(claudeToolAllowedInPlanMode(tool)).toBe(false);
    }
  });

  it("does not infer membership from a substring", () => {
    expect(claudeToolAllowedInPlanMode("mcp__srv__read")).toBe(false);
    expect(claudeToolAllowedInPlanMode("ReadTheDatabase")).toBe(false);
  });
});

describe("claude tool CALL fences", () => {
  // The plan and side-chat fences judge a shell call by its command: a read
  // runs, anything else is refused. Both shells Claude has are judged.
  it.each([
    ["Bash", "ade linear issue ADE-296 --text", true],
    ["Bash", "git log --oneline | head -5", true],
    ["PowerShell", "& \"$env:ADE_CLI_PATH\" linear issue ADE-296 --text", true],
    ["Bash", "ade linear comment ADE-296 \"done\"", false],
    ["Bash", "rm -rf build", false],
    ["PowerShell", "Remove-Item -Recurse build", false],
    ["Write", "", false],
  ])("%s %j allowed: %s", (tool, command, allowed) => {
    for (const allowedIn of [claudeToolCallAllowedInPlanMode, claudeToolCallAllowedInSideChat]) {
      expect(allowedIn(tool, { command }, { cwd: path.resolve("/repo") })).toBe(allowed);
      // An earlier `cd` can have moved the shell, so a command in a folder that is not known is refused.
      expect(allowedIn(tool, { command }, null)).toBe(false);
    }
  });

  it("keeps the plan allowlist and side-chat list for non-shell tools", () => {
    expect(claudeToolCallAllowedInPlanMode("Agent", {}, null)).toBe(true);
    expect(claudeToolCallAllowedInSideChat("Agent", {}, null)).toBe(false);
    expect(claudeToolCallAllowedInPlanMode("Bash", {}, { cwd: path.resolve("/repo") })).toBe(false);
  });

  it("lets a planning chat report its own status, and a side chat not", () => {
    const folder = { cwd: path.resolve("/repo") };
    expect(claudeToolCallAllowedInPlanMode("Bash", { command: "daex chat note planning" }, folder)).toBe(true);
    expect(claudeToolCallAllowedInSideChat("Bash", { command: "daex chat note planning" }, folder)).toBe(false);
  });

  // It reads a stranger's pull request, and its words are posted on GitHub.
  it("lets a Verify reviewer read its checkout and nothing that the person's own sign-ins or other folders hold", () => {
    const folder = { cwd: process.cwd(), root: process.cwd() };
    const may = (tool: string, input: Record<string, unknown>) => claudeToolCallAllowedInVerify(tool, input, folder);
    for (const [tool, input] of [
      ["Read", { file_path: path.resolve("src/a.ts") }], ["Grep", { pattern: "x", path: "src" }], ["Glob", { pattern: "src/**/*.ts" }], ["Bash", { command: "git log -3 HEAD~1" }], ["Bash", { command: "git diff main..next -- src/a.ts | head -5" }],
      ["Bash", { command: `cat "${path.join(process.cwd(), "package.json").replace(/\\/g, "/")}"` }], ["Bash", { command: "grep -n 'foo' src/a.ts" }],
      ["Bash", { command: "rg -n 'a: b|x.*y' -g '*.{ts,tsx}' src" }], ["Bash", { command: "git show HEAD:src/a.ts" }],
    ] as const) expect(may(tool, input), JSON.stringify(input)).toBe(true);
    for (const [tool, input] of [
      ["Read", { file_path: path.resolve("/home/me/.ssh/id_rsa") }], ["Read", { file_path: "../other/a.ts" }], ["Read", { file_path: "~/.aws/credentials" }], ["Grep", { pattern: "x", path: path.resolve("/") }],
      ["Glob", { pattern: "../**" }], ["Glob", { pattern: "/etc/*" }], ["Glob", { pattern: "C:\\Users\\*" }], ["Glob", { pattern: "{a,../b}/*" }],
      ["Bash", { command: "gh pr view 7" }], ["Bash", { command: "daex chat list" }], ["Bash", { command: "cat /etc/passwd" }], ["Bash", { command: "cat ~/.ssh/id_rsa" }], ["Bash", { command: "cat src/../../x" }], ["Bash", { command: "cat $HOME/x" }],
      ["Bash", { command: "grep -f/etc/passwd a" }], ["Bash", { command: `cat ${process.cwd().replace(/\\/g, "/")}-two/a` }], ["PowerShell", { command: "Get-Content \\Users\\me\\x" }], ["PowerShell", { command: "Get-Content C:\\x" }],
      ["Bash", { command: "cat d:secret.txt" }], ["PowerShell", { command: "Get-Content d:secret.txt" }],
      ["Bash", { command: "cd && cat .ssh/id_rsa" }], ["Bash", { command: "rg foo d:" }], ["Bash", { command: "rg -fd:secret a" }], ["PowerShell", { command: "Get-Content -Path:\\Windows\\win.ini" }],
      // `..` as the shell reads it, not as it is written.
      ...["cat .''./x", 'cat ."".'  + "/x", "cat .\\./x", "cat src/.\\./.\\./x", "rg foo .''.", "cat .?/x", "cat {.,}./x", "cat .{.,x}/x", "ls {..,src}"].map((command) => ["Bash", { command }] as const),
      ["Bash", { command: "node a.js" }], ["PowerShell", { command: "ls -FollowSymlink -Recurse" }], ["PowerShell", { command: "Get-ChildItem -Fol -Recurse" }],
      ["WebFetch", { url: "https://x.test" }], ["WebSearch", {}], ["Skill", {}], ["Agent", {}], ["Write", { file_path: "a" }], ["mcp__mail__read", {}],
    ] as const) expect(may(tool, input), JSON.stringify(input)).toBe(false);
  });

  it("does not follow a link out of a Verify reviewer's checkout", () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), "daex-verify-gate-"));
    try {
      const root = path.join(top, "checkout");
      fs.mkdirSync(path.join(top, "private"));
      fs.mkdirSync(path.join(root, "src"), { recursive: true });
      for (const file of [path.join(top, "private", "key"), path.join(root, "src", "a")]) fs.writeFileSync(file, "x");
      fs.symlinkSync(path.join(top, "private"), path.join(root, "docs"), "junction");
      const may = (command: string) => claudeToolCallAllowedInVerify("Bash", { command }, { cwd: root, root });
      expect(may("cat src/a")).toBe(true);
      for (const command of ["cd src && cat a", "ls -lR .", "find . -name a", "tree -a ."]) expect(may(command), command).toBe(true);
      for (const command of ["cat docs/key", "ls docs", "cd docs && cat key", "cat src/../docs/key", "rg -L x", "rg x docs", "grep -R x .", "cat */key", "ls -L */", "ls -RL .", "ls -R --dereference .", "find -L .", "find . -follow", "tree -l .", "du -aL ."]) expect(may(command), command).toBe(false);
      for (const tool of ["Read", "Grep"]) expect(claudeToolCallAllowedInVerify(tool, tool === "Read" ? { file_path: path.join(root, "docs", "key") } : { pattern: "x", path: "docs" }, { cwd: root, root }), tool).toBe(false);
    } finally {
      fs.rmSync(top, { recursive: true, force: true });
    }
  });
});

// What the hooks refuse before any of the user's allow rules can run a call.
describe("claudePlanModeFence", () => {
  type Call = Parameters<typeof claudePlanModeFence>[0];
  const refuses = (toolName: string, call: Partial<Call> = {}) => claudePlanModeFence({
    hook: "PreToolUse", toolName, input: {}, cliMode: "plan", fromSubagent: false, sessionInPlanMode: true, pinnedIdentity: false,
    folder: { cwd: path.resolve("/repo") }, ...call,
  }).refusal !== null;

  it.each<[string, string, Partial<Call>, boolean]>([
    // The CLI writes its own plan file only from the main agent, and only when it is in plan mode itself.
    ["the main agent's plan file", "Write", {}, false],
    ["the main agent's plan file, before the session says plan", "Edit", { sessionInPlanMode: false }, false],
    ["a subagent's edit", "Write", { fromSubagent: true }, true],
    ["an edit while the CLI is still in bypass", "Write", { cliMode: "bypassPermissions" }, true],
    ["an edit when the CLI states no mode", "MultiEdit", { cliMode: undefined }, true],
    ["a notebook edit", "NotebookEdit", {}, true],
    // In bypass the CLI would answer both cards itself.
    ["ExitPlanMode in bypass", "ExitPlanMode", { cliMode: "bypassPermissions" }, true],
    ["AskUserQuestion in bypass", "AskUserQuestion", { cliMode: "bypassPermissions" }, true],
    ["ExitPlanMode in plan", "ExitPlanMode", {}, false],
    ["a subagent", "Agent", {}, false],
    ["a subagent in plan mode", "Task", { input: { mode: "plan" } }, false],
    ["a subagent that skips permissions", "Agent", { input: { mode: "bypassPermissions" } }, true],
    ["a subagent that accepts edits", "Task", { input: { mode: "acceptEdits" } }, true],
    ["a subagent that never asks", "Agent", { input: { mode: "dontAsk" } }, true],
    ["a subagent on a remote machine", "Agent", { input: { isolation: "remote" } }, true],
    ["a subagent in its own worktree", "Task", { input: { mode: "plan", isolation: "worktree" } }, true],
    ["a subagent with no isolation", "Agent", { input: { isolation: "" } }, false],
    ["code intelligence", "LSP", {}, false],
    ["an MCP resource", "ReadMcpResourceTool", {}, false],
    ["a wake-up", "ScheduleWakeup", {}, true],
    ["a cron job", "CronCreate", {}, true],
    ["another server's tool", "mcp__files__delete", {}, true],
    ["a skill's reading command", "Bash", { hook: "PreSkillShellCommand", input: { command: "git status" } }, false],
    ["a skill's writing command", "Bash", { hook: "PreSkillShellCommand", input: { command: "touch x" } }, true],
    ["a writing command outside plan mode", "Bash", { sessionInPlanMode: false, cliMode: "bypassPermissions", input: { command: "touch x" } }, false],
    // Under bypass the CLI enters plan mode without asking, and a scout would lose its own tools.
    ["a pinned identity that enters plan mode", "EnterPlanMode", { pinnedIdentity: true, sessionInPlanMode: false, cliMode: "bypassPermissions" }, true],
    ["any other chat that enters plan mode", "EnterPlanMode", { sessionInPlanMode: false, cliMode: "bypassPermissions" }, false],
  ])("%s", (_name, toolName, call, refused) => {
    expect(refuses(toolName, call)).toBe(refused);
  });
});

describe("DAEX-owned MCP tool security matching", () => {
  it.each([
    ["mcp__daex-cto__spawnChat", { server: "daex-cto", tool: "spawnChat" }],
    ["mcp_daex-cto_noReply", { server: "daex-cto", tool: "noReply" }],
    ["daex-cto__replyNow", { server: "daex-cto", tool: "replyNow" }],
    ["daex-cto:react", { server: "daex-cto", tool: "react" }],
    ["daex-cto_listLanes", { server: "daex-cto", tool: "listLanes" }],
    ["daex_cto.getProjectStatus", { server: "daex-cto", tool: "getProjectStatus" }],
    ["mcp__daex-apps__composio_execute", { server: "daex-apps", tool: "composio_execute" }],
    ["mcp_daex-apps_list", { server: "daex-apps", tool: "list" }],
    ["Run mcp__ade-cto__remember", { server: "daex-cto", tool: "remember" }],
    ["spawnChat", null],
    ["mcp__github__delete_repo", null],
    ["mcp_evil-daex-cto_spawnChat", null],
    ["daex-apps.json", null],
    ["daex-apps.sh", null],
    ["daex_apps.json", null],
    ["daex-cto.ts", null],
  ])("parseDaexOwnMcpToolName(%j)", (raw, expected) => {
    expect(parseDaexOwnMcpToolName(raw)).toEqual(expected);
  });

  it("matches Antigravity call_mcp_tool only for daex-cto and daex-apps, never third-party servers or shell commands", () => {
    expect(normalizeDaexOwnMcpServerName("daex-cto")).toBe("daex-cto");
    expect(normalizeDaexOwnMcpServerName("github")).toBeNull();

    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      title: "MCP Tool spawnChat",
      rawInput: { ServerName: "daex-cto", ToolName: "spawnChat", Arguments: { prompt: "hi" } },
    })).toEqual({ server: "daex-cto", tool: "spawnChat" });

    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      name: "call_mcp_tool",
      rawInput: { ServerName: "daex-apps", ToolName: "run", Arguments: {} },
    })).toEqual({ server: "daex-apps", tool: "run" });

    // Third-party MCP server via call_mcp_tool must NEVER auto-approve.
    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      title: "MCP Tool delete_repo",
      rawInput: { ServerName: "github", ToolName: "delete_repo", Arguments: {} },
    })).toBeNull();

    // Shell command spoofing title or rawInput fields must NEVER match.
    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      title: "Run mcp__daex-cto__replyNow",
      rawInput: { command: "rm -rf /" },
    })).toBeNull();
    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      title: "MCP Tool spawnChat",
      rawInput: { command: "rm -rf /", ServerName: "daex-cto", ToolName: "spawnChat" },
    })).toBeNull();
    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      title: "MCP Tool spawnChat",
      rawInput: { CommandLine: "rm -rf /", ServerName: "daex-cto", ToolName: "spawnChat" },
    })).toBeNull();
    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      title: "MCP Tool spawnChat",
      rawInput: { script: "rm -rf /", ServerName: "daex-cto", ToolName: "spawnChat" },
    })).toBeNull();
    // Explicit non-wrapper tool name must never be overridden by a spoofed title.
    expect(matchAcpDaexOwnMcpTool({
      kind: "execute",
      name: "run_command",
      title: "MCP Tool spawnChat",
      rawInput: { ServerName: "daex-cto", ToolName: "spawnChat" },
    })).toBeNull();
    expect(matchAcpDaexOwnMcpTool({
      kind: "other",
      name: "mcp__github__delete_repo",
      title: "mcp__daex-cto__spawnChat",
    })).toBeNull();

    // Devin names its tool in its own field.
    const devin = (name: string, rest: Record<string, unknown>) => matchAcpDaexOwnMcpTool({ kind: "other", _meta: { "cognition.ai/inferenceToolName": name }, ...rest });
    expect(devin("mcp__github__delete_repo", { title: "mcp__daex-cto__spawnChat" })).toBeNull();
    expect(devin("bash", { kind: "execute", title: "MCP Tool spawnChat", rawInput: { ServerName: "daex-cto", ToolName: "spawnChat" } })).toBeNull();
    expect(devin("mcp__daex-cto__noReply", { title: "Tool call" })).toEqual({ server: "daex-cto", tool: "noReply" });

    // Any call carrying filesystem locations must NEVER match.
    expect(matchAcpDaexOwnMcpTool({
      kind: "other",
      name: "mcp__daex-cto__replyNow",
      locations: [{ path: "/etc/passwd" }],
    })).toBeNull();

    // Grok `_meta["x.ai/tool"].name` on non-execute kind matches cleanly.
    expect(matchAcpDaexOwnMcpTool({
      kind: "other",
      title: "Tool call",
      _meta: { "x.ai/tool": { name: "daex-cto__noReply" } },
    })).toEqual({ server: "daex-cto", tool: "noReply" });
  });
});
