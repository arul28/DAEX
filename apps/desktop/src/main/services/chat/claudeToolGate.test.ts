import { describe, expect, it } from "vitest";

import {
  CLAUDE_READ_ONLY_TOOLS,
  claudeBuiltInIsReadOnly,
  claudeToolAllowedInPlanMode,
  claudeToolCallAllowedInPlanMode,
  claudeToolCallAllowedInSideChat,
  claudeToolInputPaths,
  claudeToolNeedsApproval,
  normalizeToolNameForApproval,
} from "./claudeToolGate";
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
  // ADE's pre-policy heuristic, kept verbatim because it is the behavior of
  // every chat that supplies no permission policy.
  it("never prompts under bypassPermissions or plan", () => {
    for (const mode of ["bypassPermissions", "plan"]) {
      expect(claudeToolNeedsApproval("Write", { file_path: "a" }, mode)).toBe(false);
      expect(claudeToolNeedsApproval("Bash", { command: "ls" }, mode)).toBe(false);
    }
  });

  it("prompts only for Bash under acceptEdits", () => {
    expect(claudeToolNeedsApproval("Bash", {}, "acceptEdits")).toBe(true);
    expect(claudeToolNeedsApproval("Write", {}, "acceptEdits")).toBe(false);
    expect(claudeToolNeedsApproval("Edit", {}, "acceptEdits")).toBe(false);
  });

  it("prompts for the mutating built-ins under default", () => {
    for (const tool of ["Bash", "Write", "Edit", "NotebookEdit", "Agent"]) {
      expect(claudeToolNeedsApproval(tool, {}, "default")).toBe(true);
    }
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
    expect(claudeToolCallAllowedInPlanMode(tool, { command })).toBe(allowed);
    expect(claudeToolCallAllowedInSideChat(tool, { command })).toBe(allowed);
  });

  it("keeps the plan allowlist and side-chat list for non-shell tools", () => {
    expect(claudeToolCallAllowedInPlanMode("Agent", {})).toBe(true);
    expect(claudeToolCallAllowedInSideChat("Agent", {})).toBe(false);
    expect(claudeToolCallAllowedInPlanMode("Bash", {})).toBe(false);
  });
});
