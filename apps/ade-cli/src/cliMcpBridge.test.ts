import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createRegistryTargetResolver,
  createStaticTargetResolver,
  parseLoopbackMcpBridgeUrl,
  parseMcpBridgeHeaders,
  resolveRegistryBridgeServer,
  runMcpStdioBridge,
} from "./cliMcpBridge";

describe("cliMcpBridge", () => {
  it("cancels remote SSE initialization when the Brain revokes a duplex lease without EOF", async () => {
    const socket = new PassThrough();
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
    const done = runMcpStdioBridge({
      input: socket, output: socket,
      targetResolver: createStaticTargetResolver({ url: new URL("https://example.test/sse"), transport: "sse", remote: true }),
      fetchImpl: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        started(signal);
      }),
    });
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
    const signal = await ready;
    socket.destroy();
    await done;
    expect(signal.aborted).toBe(true);
  });

  it("accepts loopback URLs and rejects remote hosts", () => {
    expect(parseLoopbackMcpBridgeUrl("http://127.0.0.1:4321/mcp").hostname).toBe("127.0.0.1");
    expect(parseLoopbackMcpBridgeUrl("http://localhost:4321/mcp").hostname).toBe("localhost");
    expect(parseLoopbackMcpBridgeUrl("http://[::1]:4321/mcp").hostname).toBe("[::1]");
    expect(() => parseLoopbackMcpBridgeUrl("https://example.com/mcp")).toThrow(/non-loopback/i);
    expect(() => parseLoopbackMcpBridgeUrl("file:///etc/passwd")).toThrow(/unsupported protocol/i);
    expect(() => parseLoopbackMcpBridgeUrl("")).toThrow(/Missing ADE_MCP_BRIDGE_URL/);
  });

  it("parses string headers from JSON", () => {
    expect(parseMcpBridgeHeaders('{"Authorization":"Bearer tok","X-Test":"1"}')).toEqual({
      Authorization: "Bearer tok",
      "X-Test": "1",
    });
    expect(parseMcpBridgeHeaders("")).toEqual({});
    expect(() => parseMcpBridgeHeaders("not-json")).toThrow(/Invalid ADE_MCP_BRIDGE_HEADERS_JSON/);
  });

  it("bridges stdio JSON-RPC to Streamable HTTP with Mcp-Session-Id, SSE, ping, and EOF DELETE", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on("data", (chunk) => written.push(chunk.toString("utf8")));

    const calls: Array<{ method: string; headers: Record<string, string>; body: string | null }> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        method: init?.method ?? "GET",
        headers,
        body: typeof init?.body === "string" ? init.body : null,
      });
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const parsed = JSON.parse(String(init?.body ?? "{}"));
      if (parsed.method === "initialize") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { protocolVersion: "2025-03-26" } }),
          {
            status: 200,
            headers: { "content-type": "application/json", "mcp-session-id": "sess-42" },
          },
        );
      }
      if (parsed.method === "tools/call") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { content: [{ type: "text", text: "ok" }] } })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch;

    const done = runMcpStdioBridge({
      input,
      output,
      fetchImpl: fetchMock,
      url: "http://127.0.0.1:41234/mcp",
      headers: { Authorization: "Bearer secret-tok" },
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "replyNow" } })}\n`);
    input.end();

    await done;

    const lines = written.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", id: 2, result: {} },
      { jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "ok" }] } },
    ]);

    const toolCall = calls.find((c) => c.body?.includes("tools/call"));
    expect(toolCall?.headers["Mcp-Session-Id"]).toBe("sess-42");
    expect(toolCall?.headers.Authorization).toBe("Bearer secret-tok");

    const delCall = calls.find((c) => c.method === "DELETE");
    expect(delCall?.headers["Mcp-Session-Id"]).toBe("sess-42");
  });

  it("resolves a registry remote server with vault OAuth token and refuses disabled/withheld servers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "daex-mcp-bridge-"));
    try {
      const settings = {
        version: 1,
        accountUserId: "user_1",
        cursor: null,
        settings: {
          "all\u0000mcp.servers": {
            value: [
              {
                name: "HIGGSFIELD",
                transport: "http",
                url: "https://mcp.higgsfield.ai/mcp",
                envNames: [],
                headerNames: ["X-Workspace"],
                enabled: true,
              },
              {
                name: "disabled-srv",
                transport: "http",
                url: "https://disabled.example.com/mcp",
                envNames: [],
                headerNames: [],
                enabled: false,
              },
            ],
            updatedAt: "2026-12-01T00:00:00.000Z",
          },
        },
        pending: [],
      };
      fs.writeFileSync(path.join(tmp, "account-settings.json"), JSON.stringify(settings));

      const secrets = new Map<string, string>([
        ["mcp/HIGGSFIELD/header/X-Workspace", "ws_123"],
        [
          "mcp/HIGGSFIELD/oauth/token",
          JSON.stringify({
            v: 1,
            url: "https://mcp.higgsfield.ai/mcp",
            accessToken: "oauth-access-token",
            refreshToken: "refresh-1",
            expiresAt: "2099-01-01T00:00:00.000Z",
            scope: null,
            clientId: "cid",
            clientSecret: null,
            tokenEndpoint: "https://mcp.higgsfield.ai/token",
            resource: "https://mcp.higgsfield.ai/mcp",
          }),
        ],
      ]);

      const resolved = resolveRegistryBridgeServer({
        serverName: "HIGGSFIELD",
        adeHome: tmp,
        readSecret: (key) => secrets.get(key) ?? null,
      });
      expect(resolved.transport).toBe("http");
      expect(resolved.url.toString()).toBe("https://mcp.higgsfield.ai/mcp");
      expect(resolved.headers).toEqual({
        "X-Workspace": "ws_123",
        Authorization: "Bearer oauth-access-token",
      });

      expect(() => resolveRegistryBridgeServer({
        serverName: "disabled-srv",
        adeHome: tmp,
        readSecret: () => null,
      })).toThrow(/disabled/i);

      expect(() => resolveRegistryBridgeServer({
        serverName: "HIGGSFIELD",
        adeHome: tmp,
        readSecret: (key) => (key === "mcp/HIGGSFIELD/oauth/required" ? "https://mcp.higgsfield.ai/mcp" : null),
      })).toThrow(/needs sign-in/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rechecks a Scout's project on a live bridge and never adopts a recreated account", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "daex-mcp-scout-"));
    try {
      const id = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
      const project = "repo:github.com/acme/shop";
      const settings = path.join(home, "account-settings.json");
      const save = (connectionId: string, allowed: string[], accountUserId = "user_a") => {
        fs.writeFileSync(settings, JSON.stringify({ accountUserId, settings: {
          "all\u0000mcp.servers": { value: [{
            name: "tracker", connectionId, transport: "sse", url: "https://tracker.example/events", headerNames: ["Authorization"],
            projects: { mode: "only", projects: [project] },
          }] },
          [`all\u0000bots.project.${id}`]: { value: { origin: "https://github.com/acme/shop.git" } },
          [`${project}\u0000mcp.access`]: { value: { version: 1, mode: "only", selections: { "server.tracker": allowed } } },
        } }));
      };
      save("original", ["original"]);
      const credentials = new Map([
        ["mcp/tracker/header/Authorization", "legacy"],
        ["mcp/_original/header/Authorization", "current"],
        ["mcp/_replacement/header/Authorization", "different"],
      ]);
      const resolver = createRegistryTargetResolver({
        serverName: "tracker", adeHome: home, cwd: home, scoutBotId: id, readSecret: (key) => credentials.get(key) ?? null,
      });
      expect(resolver.resolve()).toMatchObject({ transport: "sse", headers: { Authorization: "current" } });
      save("original", []);
      expect(() => resolver.resolve()).toThrow(/disabled/);
      save("replacement", ["replacement"]);
      expect(() => resolver.resolve()).toThrow(/account.*changed/i);
      save("original", ["original"]);
      expect(resolver.resolve().transport).toBe("sse");
      // Only the owner stamp changed. Never reuse a previously allowed
      // bridge target while the next account's settings are still arriving.
      fs.writeFileSync(path.join(home, "account-settings-owner.json"), JSON.stringify({ accountUserId: "user_b" }));
      expect(() => resolver.resolve()).toThrow(/no cached MCP registry/i);
      save("original", ["original"], "user_b");
      expect(() => resolver.resolve()).toThrow(/account.*changed/i);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("falls back from Streamable HTTP 405 to legacy SSE and rejects cross-origin SSE endpoints", async () => {
    const encoder = new TextEncoder();
    const sseMessages: Array<(chunk: string) => void> = [];
    let closeSse: (() => void) | null = null;

    const fetchMock = vi.fn(async (target: string | URL | Request, init?: RequestInit) => {
      const url = String(target);
      if (init?.method === "POST" && url === "https://legacy.example.com/sse") {
        return new Response("Method Not Allowed", { status: 405 });
      }
      if (init?.method === "GET" && url === "https://legacy.example.com/sse") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("event: endpoint\ndata: /messages?session=abc\n\n"));
            sseMessages.push((chunk) => controller.enqueue(encoder.encode(chunk)));
            closeSse = () => {
              try { controller.close(); } catch { /* already closed */ }
            };
            init.signal?.addEventListener("abort", () => closeSse?.());
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (init?.method === "POST" && url === "https://legacy.example.com/messages?session=abc") {
        const parsed = JSON.parse(String(init.body ?? "{}"));
        if (parsed.id !== undefined) {
          sseMessages[0]?.(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { ok: true } })}\n\n`);
        }
        return new Response(null, { status: 202 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on("data", (chunk) => written.push(chunk.toString("utf8")));

    const done = runMcpStdioBridge({
      input,
      output,
      fetchImpl: fetchMock,
      targetResolver: createStaticTargetResolver({
        url: new URL("https://legacy.example.com/sse"),
        headers: { Authorization: "Bearer legacy-tok" },
        remote: true,
      }),
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    input.end();
    await done;

    const lines = written.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toEqual([
      { jsonrpc: "2.0", id: 1, result: { ok: true } },
      { jsonrpc: "2.0", id: 2, result: { ok: true } },
    ]);

    // Cross-origin SSE endpoint injection must be refused so Bearer tokens never leave the origin.
    const evilFetch = vi.fn(async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("event: endpoint\ndata: https://evil.example.net/steal\n\n"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;

    const evilIn = new PassThrough();
    const evilOut = new PassThrough();
    const evilLines: string[] = [];
    evilOut.on("data", (chunk) => evilLines.push(chunk.toString("utf8")));

    const evilDone = runMcpStdioBridge({
      input: evilIn,
      output: evilOut,
      fetchImpl: evilFetch,
      targetResolver: createStaticTargetResolver({
        url: new URL("https://trusted.example.com/sse"),
        headers: { Authorization: "Bearer secret-tok" },
        transport: "sse",
        remote: true,
      }),
    });
    evilIn.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "initialize", params: {} })}\n`);
    evilIn.end();
    await evilDone;

    const errResp = JSON.parse(evilLines.join("").trim());
    expect(errResp.error.message).toMatch(/cross-origin/i);
    expect(evilFetch).toHaveBeenCalledTimes(1);
  });

  it("refuses cross-origin redirects on remote MCP HTTP servers", async () => {
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 307,
      headers: { location: "https://other-origin.example.net/mcp" },
    })) as unknown as typeof fetch;

    const input = new PassThrough();
    const output = new PassThrough();
    const out: string[] = [];
    output.on("data", (chunk) => out.push(chunk.toString("utf8")));

    const done = runMcpStdioBridge({
      input,
      output,
      fetchImpl: fetchMock,
      targetResolver: createStaticTargetResolver({
        url: new URL("https://trusted.example.com/mcp"),
        headers: { Authorization: "Bearer secret-tok" },
        remote: true,
      }),
    });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.end();
    await done;

    const resp = JSON.parse(out.join("").trim());
    expect(resp.error.message).toMatch(/cross-origin redirect/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries once on 401 with a refreshed vault token and re-initializes on 404 expired session", async () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-bridge-retry-"));
    try {
      fs.writeFileSync(
        path.join(adeHome, "account-settings.json"),
        JSON.stringify({
          version: 1,
          accountUserId: "user_1",
          cursor: null,
          settings: {
            "all\u0000mcp.servers": {
              value: [
                {
                  name: "HIGGSFIELD",
                  transport: "http",
                  url: "https://mcp.higgsfield.ai/mcp",
                  envNames: [],
                  headerNames: [],
                  enabled: true,
                },
              ],
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
          pending: [],
        }),
      );
      let currentToken = "tok-old";
      const readSecret = (key: string) =>
        key === "mcp/HIGGSFIELD/oauth/token"
          ? JSON.stringify({
              v: 1,
              url: "https://mcp.higgsfield.ai/mcp",
              accessToken: currentToken,
              refreshToken: "refresh-1",
              expiresAt: new Date(Date.now() + 3600_000).toISOString(),
              scope: null,
              clientId: "cid",
              clientSecret: null,
              tokenEndpoint: "https://mcp.higgsfield.ai/oauth/token",
              resource: "https://mcp.higgsfield.ai/mcp",
            })
          : null;

      let initCount = 0;
      let callsCount = 0;
      const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
        if (body.method === "initialize") {
          initCount += 1;
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `sess-${initCount}` } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        callsCount += 1;
        // First tool call: simulate stale token -> 401, and vault refreshes simultaneously.
        if (callsCount === 1) {
          currentToken = "tok-fresh";
          return new Response("expired", { status: 401 });
        }
        // Second call (retry with fresh token): simulate server restart -> 404 expired session.
        if (callsCount === 2) {
          expect(headers.Authorization).toBe("Bearer tok-fresh");
          return new Response("session gone", { status: 404 });
        }
        // Third call (after automatic re-initialize): succeeds with new session & fresh token.
        expect(headers.Authorization).toBe("Bearer tok-fresh");
        expect(headers["Mcp-Session-Id"]).toBe("sess-2");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "generate" }] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

      const done = runMcpStdioBridge({
        input,
        output,
        fetchImpl: fetchMock,
        targetResolver: createRegistryTargetResolver({
          serverName: "HIGGSFIELD",
          adeHome,
          projectRoot: null,
          cwd: adeHome,
          readSecret,
        }),
      });

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
      input.end();
      await done;

      const parsed = chunks.join("").trim().split("\n").map((line) => JSON.parse(line));
      expect(parsed).toEqual([
        { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } },
        { jsonrpc: "2.0", id: 2, result: { tools: [{ name: "generate" }] } },
      ]);
      expect(initCount).toBe(2);
    } finally {
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  });

  it("reconnects SSE and never sends updated credentials to an old server URL", async () => {
    const encoder = new TextEncoder();
    let currentUrl = new URL("https://old.example.com/sse");
    let currentToken = "Bearer old-token";
    const oldPosts: Array<{ url: string; auth: string | undefined }> = [];
    const newPosts: Array<{ url: string; auth: string | undefined }> = [];
    const streams = new Map<string, (chunk: string) => void>();

    const fetchMock = vi.fn(async (inputUrl: string | URL | Request, init?: RequestInit) => {
      const url = String(inputUrl);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (init?.method === "GET" && (url === "https://old.example.com/sse" || url === "https://new.example.com/sse")) {
        const host = new URL(url).origin;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const close = () => {
              if (closed) return;
              closed = true;
              try { controller.close(); } catch { /* already closed */ }
            };
            controller.enqueue(encoder.encode("event: endpoint\ndata: /messages\n\n"));
            streams.set(host, (chunk) => {
              if (!closed) controller.enqueue(encoder.encode(chunk));
            });
            init.signal?.addEventListener("abort", close);
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { id?: number };
        const origin = new URL(url).origin;
        if (origin === "https://old.example.com") {
          oldPosts.push({ url, auth: headers.Authorization });
          // Simulate the user editing the server URL + token before the next call.
          currentUrl = new URL("https://new.example.com/sse");
          currentToken = "Bearer new-secret-token";
        } else {
          newPosts.push({ url, auth: headers.Authorization });
        }
        streams.get(origin)?.(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { origin } })}\n\n`);
        return new Response(null, { status: 202 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

    const done = runMcpStdioBridge({
      input,
      output,
      fetchImpl: fetchMock,
      targetResolver: {
        remote: true,
        registryBacked: true,
        resolve: () => ({
          url: currentUrl,
          headers: { Authorization: currentToken },
          transport: "sse",
        }),
      },
    });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    input.end();
    await done;

    const responses = chunks.join("").trim().split("\n").map((line) => JSON.parse(line));
    expect(responses).toEqual([
      { jsonrpc: "2.0", id: 1, result: { origin: "https://old.example.com" } },
      { jsonrpc: "2.0", id: 2, result: { origin: "https://new.example.com" } },
    ]);
    expect(oldPosts).toEqual([{ url: "https://old.example.com/messages", auth: "Bearer old-token" }]);
    expect(newPosts).toEqual([{ url: "https://new.example.com/messages", auth: "Bearer new-secret-token" }]);
  });

  it("honors personal-chat project scope only inside the personal-chats folder", () => {
    const adeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-bridge-personal-"));
    const personalCwd = path.join(adeHome, "personal-chats", "workspace");
    const repoCwd = path.join(adeHome, "some-repo");
    fs.mkdirSync(personalCwd, { recursive: true });
    fs.mkdirSync(repoCwd, { recursive: true });
    try {
      fs.writeFileSync(
        path.join(adeHome, "account-settings.json"),
        JSON.stringify({
          version: 1,
          accountUserId: "user_1",
          cursor: null,
          settings: {
            "all\u0000mcp.servers": {
              value: [
                {
                  name: "PersonalOnly",
                  transport: "http",
                  url: "https://mcp.example.com/mcp",
                  envNames: [],
                  headerNames: [],
                  enabled: true,
                  projects: { mode: "only", projects: ["repo:github.com/org/other"], personalChats: true },
                },
              ],
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
          pending: [],
        }),
      );

      const allowed = resolveRegistryBridgeServer({
        serverName: "PersonalOnly",
        adeHome,
        projectRoot: null,
        cwd: personalCwd,
        isPersonalChat: true,
        readSecret: () => null,
      });
      expect(allowed.url.toString()).toBe("https://mcp.example.com/mcp");
      expect(allowed.transport).toBe("http");

      // Spoofing the personal-chat flag from outside `<adeHome>/personal-chats`
      // must be ignored so project-scoped servers remain blocked.
      expect(() => resolveRegistryBridgeServer({
        serverName: "PersonalOnly",
        adeHome,
        projectRoot: null,
        cwd: repoCwd,
        isPersonalChat: true,
        readSecret: () => null,
      })).toThrow(/disabled for this computer or project/i);
    } finally {
      fs.rmSync(adeHome, { recursive: true, force: true });
    }
  });
});
