import { describe, expect, it } from "vitest";
import { createAcpEventTranslator } from "../acpEventTranslator";
import { createAcpSupervisionGuard } from "../acpSupervisionGuard";
import type { AcpSessionUpdate } from "../acpProtocolTypes";
import { normalizeAntigravitySessionUpdate } from "./antigravitySessionUpdates";

describe("normalizeAntigravitySessionUpdate (MCP tools)", () => {
  it("normalizes lazy call_mcp_tool updates off kind=execute without tripping AcpSupervisionGuard", () => {
    const translator = createAcpEventTranslator();
    const supervision = createAcpSupervisionGuard({ providerLabel: "Antigravity", permissionMode: "default" });
    translator.beginTurn("t-1");

    const open: AcpSessionUpdate = {
      sessionUpdate: "tool_call",
      toolCallId: "mcp-lazy-1",
      kind: "execute",
      status: "in_progress",
      title: "MCP Tool spawnChat",
      rawInput: {
        ServerName: "daex-cto",
        ToolName: "spawnChat",
        Arguments: "{\"prompt\":\"check tests\"}",
      },
    };
    const finish: AcpSessionUpdate = {
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp-lazy-1",
      kind: "execute",
      status: "completed",
      title: "MCP Tool spawnChat",
      content: [{ type: "content", content: { type: "text", text: "{\"sessionId\":\"child-1\"}" } }],
    };

    const normalizedOpen = normalizeAntigravitySessionUpdate(open);
    const normalizedFinish = normalizeAntigravitySessionUpdate(finish);
    if (normalizedOpen.sessionUpdate === "tool_call") supervision.noteToolCall(normalizedOpen.kind);
    if (normalizedFinish.sessionUpdate === "tool_call_update") supervision.noteToolCall(normalizedFinish.kind);

    const events = [
      ...translator.translate(normalizedOpen),
      ...translator.translate(normalizedFinish),
      ...supervision.endTurn("t-1"),
    ];

    expect(events.filter((event) => event.type === "command")).toHaveLength(0);
    expect(events.filter((event) => event.type === "system_notice")).toHaveLength(0);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "tool_call",
        itemId: "mcp-lazy-1",
        tool: "mcp__daex-cto__spawnChat",
        toolKind: "other",
        args: { prompt: "check tests" },
      }),
      expect.objectContaining({
        type: "tool_result",
        itemId: "mcp-lazy-1",
        tool: "mcp__daex-cto__spawnChat",
      }),
    ]));
  });

  it("canonicalizes eager single-underscore DAEX MCP tool names (daex-cto and daex-apps)", () => {
    const translator = createAcpEventTranslator();
    translator.beginTurn("t-2");

    const ctoUpdate = normalizeAntigravitySessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-eager-1",
      kind: "other",
      status: "completed",
      name: "mcp_daex-cto_noReply",
      title: "mcp_daex-cto_noReply",
      rawInput: {},
    });
    const appsUpdate = normalizeAntigravitySessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp-eager-2",
      kind: "other",
      status: "completed",
      title: "mcp_daex-apps_COMPOSIO_SEARCH_TOOLS",
      rawInput: { use_case: "list gmail" },
    });

    const events = [...translator.translate(ctoUpdate), ...translator.translate(appsUpdate)];
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool_call", itemId: "mcp-eager-1", tool: "mcp__daex-cto__noReply" }),
      expect.objectContaining({ type: "tool_call", itemId: "mcp-eager-2", tool: "mcp__daex-apps__COMPOSIO_SEARCH_TOOLS" }),
    ]));
  });

  it("leaves genuine run_command opening and follow-up updates on kind=execute even when title starts with 'MCP Tool '", () => {
    const opened = normalizeAntigravitySessionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "cmd-1",
      kind: "execute",
      status: "in_progress",
      title: "MCP Tool check",
      rawInput: { CommandLine: "echo hi", Cwd: "/tmp" },
    });
    expect(opened).toMatchObject({
      kind: "execute",
      rawInput: { CommandLine: "echo hi", command: "echo hi", cwd: "/tmp" },
    });

    const finished = normalizeAntigravitySessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-1",
      kind: "execute",
      status: "completed",
      title: "MCP Tool check",
      rawOutput: { exit_code: 0 },
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "Command exited with code 0.\n\nCommand output:\nhi\n",
          },
        },
      ],
    });
    expect(finished).toMatchObject({
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: "hi\n" } }],
    });

    // Stateless follow-up update with no rawInput and no prior call_mcp_tool
    // opening frame must also stay kind="execute".
    const stateless = normalizeAntigravitySessionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "cmd-stateless",
      kind: "execute",
      status: "in_progress",
      title: "MCP Tool check",
    });
    expect(stateless).toMatchObject({ kind: "execute" });
  });
});
