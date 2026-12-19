import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type * as McpServerModule from "@modelcontextprotocol/sdk/server/mcp.js";
import type * as StreamableHttpServerModule from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ZodTypeAny } from "zod";

import { esmWithCjsFallback } from "../shared/esmWithCjsFallback";

export type LocalHttpMcpToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type LocalHttpMcpTool = {
  name: string;
  description: string;
  inputSchema?: Record<string, ZodTypeAny>;
  annotations?: LocalHttpMcpToolAnnotations;
  meta?: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<string> | string;
};

export type CreateLocalHttpMcpServerOptions = {
  name: string;
  version?: string;
  /** Optional MCP `initialize.instructions` (e.g. written to `instructions.md` by Antigravity). */
  instructions?: string;
  /** Static tool list (backwards-compatible; ignored when `getTools` is provided). */
  tools?: readonly LocalHttpMcpTool[];
  /** Dynamic per-request tool provider so `tools/list` immediately reflects loaded packs. */
  getTools?: () => readonly LocalHttpMcpTool[];
};

export type LocalHttpMcpServerConfig = {
  type: "http";
  name: string;
  url: string;
  oauth: false;
  headers: Array<{ name: string; value: string }>;
};

export type LocalHttpMcpServer = {
  readonly config: LocalHttpMcpServerConfig | null;
  start(): Promise<LocalHttpMcpServerConfig>;
  close(): Promise<void>;
};

class HttpRequestError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message);
  }
}

type McpSdkModules = {
  McpServer: typeof McpServerModule.McpServer;
  StreamableHTTPServerTransport: typeof StreamableHttpServerModule.StreamableHTTPServerTransport;
};

const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
const JSONRPC_VERSION = "2.0";

const loadMcpSdk = esmWithCjsFallback(
  async () => await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  ]),
  (req) => [
    req("@modelcontextprotocol/sdk/server/mcp.js") as typeof McpServerModule,
    req("@modelcontextprotocol/sdk/server/streamableHttp.js") as typeof StreamableHttpServerModule,
  ] as const,
  ([mcpMod, httpMod]): McpSdkModules => ({
    McpServer: mcpMod.McpServer,
    StreamableHTTPServerTransport: httpMod.StreamableHTTPServerTransport,
  }),
);

export function hasValidBearerToken(authorization: string | undefined, token: string): boolean {
  if (!authorization) return false;
  const separator = authorization.indexOf(" ");
  if (separator === -1 || authorization.slice(0, separator).toLowerCase() !== "bearer") return false;
  const actual = Buffer.from(authorization.slice(separator + 1));
  const expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function writeJsonError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({
    jsonrpc: JSONRPC_VERSION,
    error: { code: -32603, message },
    id: null,
  }));
}

export async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    totalBytes += buf.length;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new HttpRequestError(413, "MCP request body exceeded size limit");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function statusCodeForRequestError(error: unknown): number {
  if (error instanceof HttpRequestError) return error.statusCode;
  if (error instanceof SyntaxError) return 400;
  return 500;
}

/**
 * Lightweight loopback HTTP MCP server for per-session runtime tool sets
 * (such as the CTO operator tools). Loads `@modelcontextprotocol/sdk` lazily
 * on first start so neither the brain nor Electron main pays for it at boot,
 * and avoids pulling `@factory/droid-sdk` + `libsodium-sumo` into `cli.cjs`,
 * `bootstrap.cjs`, or `main.cjs`.
 */
export function createLocalHttpMcpServer(options: CreateLocalHttpMcpServerOptions): LocalHttpMcpServer {
  const serverName = options.name;
  const serverVersion = options.version ?? "1.0.0";
  const serverInstructions = options.instructions?.trim() || undefined;
  const staticTools = options.tools ?? [];
  const getTools = options.getTools;

  let active: {
    server: http.Server;
    config: LocalHttpMcpServerConfig;
    token: string;
    sdk: McpSdkModules;
  } | null = null;
  let startingPromise: Promise<LocalHttpMcpServerConfig> | null = null;

  const handleRequest = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const state = active;
    if (!state || !hasValidBearerToken(req.headers.authorization, state.token)) {
      writeJsonError(res, 401, "Unauthorized", { "www-authenticate": "Bearer" });
      return;
    }
    let server: InstanceType<McpSdkModules["McpServer"]> | null = null;
    let transport: InstanceType<McpSdkModules["StreamableHTTPServerTransport"]> | null = null;
    const closeRequestResources = (): Promise<void> =>
      Promise.allSettled([transport?.close(), server?.close()]).then(() => {});
    try {
      server = new state.sdk.McpServer(
        { name: serverName, version: serverVersion },
        serverInstructions ? { instructions: serverInstructions } : undefined,
      );
      const currentTools = getTools ? getTools() : staticTools;
      for (const sdkTool of currentTools) {
        server.registerTool(
          sdkTool.name,
          {
            description: sdkTool.description,
            // Always pass an inputSchema shape (`{}` when omitted) so MCP SDK
            // invokes `(args, extra)` rather than `(extra)` with no args.
            inputSchema: (sdkTool.inputSchema ?? {}) as Record<string, ZodTypeAny>,
            ...(sdkTool.annotations ? { annotations: sdkTool.annotations } : {}),
            ...(sdkTool.meta ? { _meta: sdkTool.meta } : {}),
          },
          async (input: Record<string, unknown>) => {
            const text = await sdkTool.handler(input);
            return { content: [{ type: "text" as const, text: String(text) }] };
          },
        );
      }
      transport = new state.sdk.StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void closeRequestResources();
      });
      const body = await readJsonBody(req);
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      writeJsonError(
        res,
        statusCodeForRequestError(error),
        error instanceof Error ? error.message : "Internal server error",
      );
      await closeRequestResources();
    }
  };

  return {
    get config() {
      return active?.config ?? null;
    },
    async start(): Promise<LocalHttpMcpServerConfig> {
      if (active) return active.config;
      if (startingPromise) return startingPromise;
      startingPromise = (async () => {
        const sdk = await loadMcpSdk();
        const token = randomBytes(32).toString("base64url");
        const server = http.createServer((req, res) => {
          void handleRequest(req, res).catch((error) => {
            writeJsonError(
              res,
              statusCodeForRequestError(error),
              error instanceof Error ? error.message : "Internal server error",
            );
          });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          throw new Error("Unable to determine local HTTP MCP server address");
        }
        const config: LocalHttpMcpServerConfig = {
          type: "http",
          name: serverName,
          url: `http://127.0.0.1:${address.port}/mcp`,
          oauth: false,
          headers: [{ name: "Authorization", value: `Bearer ${token}` }],
        };
        active = { server, config, token, sdk };
        return config;
      })().finally(() => {
        startingPromise = null;
      });
      return startingPromise;
    },
    async close(): Promise<void> {
      if (startingPromise) {
        await startingPromise.catch(() => {});
      }
      const state = active;
      active = null;
      if (!state) return;
      state.server.closeAllConnections?.();
      state.server.close();
      await once(state.server, "close");
    },
  };
}
