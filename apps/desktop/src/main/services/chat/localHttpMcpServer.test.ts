import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { applyCtoToolPackVisibility, createCtoOperatorTools } from "../ai/tools/ctoOperatorTools";
import { compactComposioMcpResponse } from "../composio/composioMcpCompact";
import { CTO_MCP_SERVER_NAME } from "../../../shared/callerMcpServers";
import {
  ANTIGRAVITY_ALWAYS_LOAD_META_KEY,
  ANTIGRAVITY_CTO_ALWAYS_LOAD_TOOLS,
  ANTIGRAVITY_CTO_INSTRUCTIONS,
  ANTIGRAVITY_CTO_MAX_EAGER_BYTES,
  ANTIGRAVITY_CTO_MAX_EAGER_TOKENS,
  ANTIGRAVITY_CTO_MAX_TOTAL_TOKENS,
  antigravityMetaForCtoTool,
  measureAntigravityToolTokens,
  type AntigravityMeasuredTool,
} from "./antigravityCtoTools";
import { createLocalHttpMcpServer, type LocalHttpMcpServer, type LocalHttpMcpTool } from "./localHttpMcpServer";

describe("createLocalHttpMcpServer", () => {
  const servers: LocalHttpMcpServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it("enforces Bearer auth and invokes registered MCP tools over loopback HTTP", async () => {
    const server = createLocalHttpMcpServer({
      name: "test-tools",
      tools: [
        {
          name: "echo_value",
          description: "Echo a string value",
          inputSchema: { value: z.string() },
          handler: async (args) => `echo:${String(args.value ?? "")}`,
        },
        {
          name: "no_args_tool",
          description: "Tool without an explicit inputSchema",
          handler: async (args) => `keys:${Object.keys(args).join(",")}`,
        },
      ],
    });
    servers.push(server);

    const [cfg1, cfg2] = await Promise.all([server.start(), server.start()]);
    expect(cfg1).toEqual(cfg2);
    expect(cfg1.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const authHeader = cfg1.headers.find((h) => h.name === "Authorization")?.value ?? "";
    expect(authHeader.startsWith("Bearer ")).toBe(true);

    // Wrong path -> 404
    const notFound = await fetch(cfg1.url.replace("/mcp", "/other"), { method: "POST" });
    expect(notFound.status).toBe(404);

    // Wrong method -> 405
    const badMethod = await fetch(cfg1.url, { method: "GET" });
    expect(badMethod.status).toBe(405);

    // Missing / wrong Bearer token -> 401
    const unauth = await fetch(cfg1.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Invalid JSON -> 400
    const badJson = await fetch(cfg1.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: authHeader },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    // Authorized tools/call -> invokes handler and returns MCP text content
    const callRes = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: authHeader,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "echo_value", arguments: { value: "hello" } },
      }),
    });
    expect(callRes.status).toBe(200);
    const text = await callRes.text();
    expect(text).toContain("echo:hello");

    // Tool registered without inputSchema receives empty args, never MCP SDK's internal extra object.
    const noArgsRes = await fetch(cfg1.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: authHeader,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "no_args_tool", arguments: {} },
      }),
    });
    expect(noArgsRes.status).toBe(200);
    const noArgsText = await noArgsRes.text();
    expect(noArgsText).toContain("keys:");
    expect(noArgsText).not.toContain("signal");
    expect(noArgsText).not.toContain("requestId");

    await server.close();
    expect(server.config).toBeNull();
  });

  it("emits initialize instructions, per-tool _meta and annotations in tools/list, and serves dynamic getTools()", async () => {
    let phase = 1;
    const server = createLocalHttpMcpServer({
      name: "daex-cto",
      instructions: "Read lazy schemas before calling call_mcp_tool.",
      getTools: (): LocalHttpMcpTool[] => [
        {
          name: "getProjectStatus",
          description: "Inspect project state",
          inputSchema: { verbose: z.boolean().optional() },
          annotations: { readOnlyHint: true },
          meta: { "antigravity/alwaysLoad": true },
          handler: async () => "ok-status",
        },
        ...(phase >= 2
          ? [{
              name: "listLinearIssues",
              description: "List issues after pack load",
              inputSchema: { limit: z.number().optional() },
              annotations: { readOnlyHint: true },
              handler: async () => "ok-linear",
            }]
          : []),
      ],
    });
    servers.push(server);

    const cfg = await server.start();
    const authHeader = cfg.headers.find((h) => h.name === "Authorization")?.value ?? "";
    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(cfg.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: authHeader,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      const dataLine = raw.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() ?? raw;
      return JSON.parse(dataLine) as { result?: Record<string, unknown> };
    };

    const init = await rpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    expect(init.result?.instructions).toBe("Read lazy schemas before calling call_mcp_tool.");

    const list1 = await rpc(2, "tools/list");
    const tools1 = list1.result?.tools as Array<Record<string, unknown>>;
    expect(tools1).toHaveLength(1);
    expect(tools1[0]).toMatchObject({
      name: "getProjectStatus",
      annotations: { readOnlyHint: true },
      _meta: { "antigravity/alwaysLoad": true },
    });

    phase = 2;
    const list2 = await rpc(3, "tools/list");
    const tools2 = list2.result?.tools as Array<Record<string, unknown>>;
    expect(tools2.map((tool) => tool.name)).toEqual(["getProjectStatus", "listLinearIssues"]);
    expect(tools2[1]?._meta).toBeUndefined();
    expect(tools2[1]?.annotations).toEqual({ readOnlyHint: true });

    const call = await rpc(4, "tools/call", { name: "listLinearIssues", arguments: {} });
    expect(call.result).toMatchObject({ content: [{ type: "text", text: "ok-linear" }] });
  });

  it("advertises all daex-cto tools with per-tool antigravity/alwaysLoad strictly inside agy's 20k-token budget", async () => {
    const runtimeTools = createCtoOperatorTools({
      currentSessionId: "contract-session",
      projectId: "contract-project",
      projectRoot: "/tmp/contract-project",
      projectName: "contract-project",
      botId: null,
      getSession: () => null,
    } as unknown as Parameters<typeof createCtoOperatorTools>[0]);
    const advertised = applyCtoToolPackVisibility(runtimeTools, []);
    const server = createLocalHttpMcpServer({
      name: CTO_MCP_SERVER_NAME,
      instructions: ANTIGRAVITY_CTO_INSTRUCTIONS,
      getTools: (): LocalHttpMcpTool[] => Object.entries(advertised).map(([name, tool]) => ({
        name,
        description: tool.description,
        inputSchema: (tool.inputSchema instanceof z.ZodObject ? tool.inputSchema.shape : {}) as Record<string, z.ZodTypeAny>,
        meta: antigravityMetaForCtoTool(name),
        handler: async () => "ok",
      })),
    });
    servers.push(server);

    const cfg = await server.start();
    const authHeader = cfg.headers.find((h) => h.name === "Authorization")?.value ?? "";
    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(cfg.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: authHeader },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      return JSON.parse(raw.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim() ?? raw) as {
        result?: Record<string, unknown>;
      };
    };

    const init = await rpc(1, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "agy-contract-test", version: "1.0.0" },
    });
    expect(init.result?.instructions).toBe(ANTIGRAVITY_CTO_INSTRUCTIONS);

    const tools = ((await rpc(2, "tools/list")).result?.tools ?? []) as AntigravityMeasuredTool[];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const hotName of ANTIGRAVITY_CTO_ALWAYS_LOAD_TOOLS) {
      expect(byName.get(hotName)?._meta?.[ANTIGRAVITY_ALWAYS_LOAD_META_KEY], `missing alwaysLoad on ${hotName}`).toBe(true);
    }
    expect(tools.length).toBe(Object.keys(advertised).length);
    const budget = measureAntigravityToolTokens(tools, { serverName: CTO_MCP_SERVER_NAME });
    expect(budget.eagerCount).toBe(ANTIGRAVITY_CTO_ALWAYS_LOAD_TOOLS.size);
    expect(budget.lazyCount).toBe(tools.length - ANTIGRAVITY_CTO_ALWAYS_LOAD_TOOLS.size);
    expect(budget.eagerBytes).toBeLessThanOrEqual(ANTIGRAVITY_CTO_MAX_EAGER_BYTES);
    expect(budget.eagerTokens).toBeLessThanOrEqual(ANTIGRAVITY_CTO_MAX_EAGER_TOKENS);
    expect(budget.totalTokens).toBeLessThanOrEqual(ANTIGRAVITY_CTO_MAX_TOTAL_TOKENS);

    const compactedApps = compactComposioMcpResponse("tools/list", {
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [
          {
            name: "COMPOSIO_SEARCH_TOOLS",
            description: "Search connected apps. Connected apps: gmail, slack.",
            inputSchema: { type: "object", properties: { use_case: { type: "string" } }, required: ["use_case"] },
          },
          {
            name: "COMPOSIO_GET_TOOL_SCHEMAS",
            description: "Get schemas",
            inputSchema: { type: "object", properties: { tool_slugs: { type: "array", items: { type: "string" } } }, required: ["tool_slugs"] },
          },
          {
            name: "COMPOSIO_MULTI_EXECUTE_TOOL",
            description: "Run tools",
            inputSchema: { type: "object", properties: { tool_slug: { type: "string" } }, required: ["tool_slug"] },
          },
        ],
      },
    }) as { result: { tools: AntigravityMeasuredTool[] } };
    const appsBudget = measureAntigravityToolTokens(compactedApps.result.tools, { serverName: "daex-apps", forceAllEager: true });
    expect(appsBudget.eagerBytes).toBeLessThanOrEqual(4 * 1024);
    expect(budget.totalTokens + appsBudget.totalTokens).toBeLessThan(12_000);
  });
});

it("isolates concurrent apps leases and revokes only the closed chat", async () => {
  const { leaseAppsBridge } = await import("./sharedMcpBridge");
  const calls: Record<string, unknown>[] = [];
  const open = (chatSessionId: string) => leaseAppsBridge({
    chatSessionId, subjectId: "scout", projectKeys: ["repo"], isPersonalChat: false, trigger: "bot",
  }, async input => {
    calls.push(input);
    return { tools: [] };
  });
  const [a, b] = await Promise.all([open("first"), open("second")]);
  const request = (headers: Record<string, string>, url = a.config.url) => fetch(url, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", subjectId: "another" }),
  });
  try {
    expect(new URL(a.config.url).origin).toBe(new URL(b.config.url).origin);
    expect((await request(b.config.headers)).status).toBe(401);
    expect((await request(a.config.headers)).status).toBe(200);
    a.close();
    expect((await request(a.config.headers)).status).toBe(401);
    expect((await request(b.config.headers, b.config.url)).status).toBe(200);
    expect(calls).toMatchObject([
      { chatSessionId: "first", subjectId: "scout", projectKeys: ["repo"], isPersonalChat: false, trigger: "bot" },
      { chatSessionId: "second", subjectId: "scout" },
    ]);
  } finally {
    a.close();
    b.close();
  }
});

it("binds bundled discovery to one handshake and still authorizes every app call upstream", async () => {
  const { leaseAppsBridge } = await import("./sharedMcpBridge");
  const open = (chatSessionId: string) => leaseAppsBridge({
    chatSessionId, projectKeys: ["repo"], isPersonalChat: false, trigger: "person",
  }, async ({ rpcBody, includeTools }) => {
    const { method } = rpcBody as { method: string };
    if (method === "initialize" && includeTools) {
      return {
        daexInitialize: { jsonrpc: "2.0", result: { capabilities: { tools: {} } } },
        daexToolsList: { jsonrpc: "2.0", id: "list", result: { tools: [{ name: chatSessionId }] } },
      };
    }
    if (method === "tools/call") return { isError: true, content: [{ type: "text", text: "Approval required" }] };
    return { tools: [] };
  });
  const [a, b] = await Promise.all([open("first"), open("second")]);
  const request = async (lease: typeof a, id: number, method: string, params?: object) => {
    const response = await fetch(lease.config.url, {
      method: "POST", headers: lease.config.headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return response.json();
  };
  try {
    await Promise.all([a, b].map(lease => request(lease, 1, "initialize", { clientInfo: { name: "claude-code" } })));
    expect(await request(a, 2, "tools/list")).toMatchObject({ id: 2, result: { tools: [{ name: "first" }] } });
    expect(await request(b, 3, "tools/list", { cursor: "page2" })).toMatchObject({ result: { tools: [] } });
    expect(await request(a, 4, "tools/list")).toMatchObject({ result: { tools: [] } });
    expect(await request(a, 5, "tools/call", { name: "first" })).toMatchObject({ result: { isError: true } });
  } finally {
    a.close();
    b.close();
  }
});
