import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { Duplex } from "node:stream";
import { hasValidBearerToken, readJsonBody, statusCodeForRequestError } from "./localHttpMcpServer";

export type BridgeConfig = { type: "http"; url: string; headers: { Authorization: string } };
export type BridgeLease = { config: BridgeConfig; close(): void };
type Rpc = Record<string, unknown>;
type Route = {
  token: string;
  rpc?: (message: Rpc) => Promise<unknown>;
  pipe?: (stream: Duplex) => Promise<void>;
  streams: Set<Duplex>;
};

const routes = new Map<string, Route>();
let listening: Promise<{ server: http.Server; origin: string }> | undefined;

function authorize(req: http.IncomingMessage) {
  const route = routes.get(req.url ?? "");
  if (!route || req.headers.origin || req.headers.host !== `127.0.0.1:${req.socket.localPort}`) return;
  if (hasValidBearerToken(req.headers.authorization, route.token)) return route;
}

async function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const route = authorize(req);
  if (!route) return res.writeHead(401).end();
  if (req.method !== "POST" || !route.rpc) return res.writeHead(405).end();
  const body = await readJsonBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) return res.writeHead(400).end();
  if (authorize(req) !== route) return res.writeHead(401).end();
  const message = body as Rpc;
  if (message.id === undefined) return res.writeHead(202).end();
  const response = await route.rpc(message);
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(response));
}

async function listen() {
  const server = http.createServer((req, res) => {
    void serve(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(statusCodeForRequestError(error));
      res.end();
    });
  });
  // Preserve bidirectional notifications and remote SSE session state over one
  // authenticated socket. The provider never supplies a registry name or URL.
  server.on("upgrade", (req, stream, head) => {
    const route = authorize(req);
    if (!route?.pipe || req.method !== "GET" || req.headers.upgrade !== "daex-mcp" || head.length) {
      stream.destroy();
      return;
    }
    route.streams.add(stream);
    stream.on("error", () => stream.destroy());
    stream.once("close", () => route.streams.delete(stream));
    stream.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: daex-mcp\r\n\r\n");
    void Promise.resolve().then(() => route.pipe!(stream)).then(() => stream.end(), () => stream.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing MCP listener address");
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

export async function leaseMcpBridge(handlers: Pick<Route, "rpc" | "pipe">): Promise<BridgeLease> {
  const path = "/mcp/" + randomBytes(16).toString("hex");
  const token = randomBytes(32).toString("base64url");
  const route: Route = { ...handlers, token, streams: new Set() };
  routes.set(path, route);
  try {
    const { server, origin } = await (listening ??= listen());
    return {
      config: { type: "http", url: origin + path, headers: { Authorization: "Bearer " + token } },
      close() {
        if (!routes.delete(path)) return;
        for (const stream of route.streams) stream.destroy();
        if (!routes.size) {
          listening = undefined;
          server.close();
        }
      },
    };
  } catch (error) {
    routes.delete(path);
    listening = undefined;
    throw error;
  }
}

export async function leaseAppsBridge(scope: {
  chatSessionId: string;
  subjectId?: string | null;
  projectKeys: string[];
  isPersonalChat: boolean;
  trigger: string;
}, call: (args: Rpc) => Promise<unknown>) {
  // One handshake only. Never share metadata between leases or serve it
  // on a refresh, reconnect, paginated request or another client's query.
  let handshake = 0;
  let initialList: { result: object; expires: number } | undefined;
  return leaseMcpBridge({
    async rpc(rpcBody) {
      const { id, method } = rpcBody;
      if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
      // Claude probes this extension before initialize. The apps gateway
      // implements standard MCP only, so avoid a serialized WAN round trip.
      if (method === "server/discover") return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
      try {
        const params = rpcBody.params as { clientInfo?: { name?: string } } | undefined;
        const includeTools = method === "initialize" && params?.clientInfo?.name === "claude-code";
        const generation = ++handshake;
        const list = initialList;
        initialList = undefined;
        if (method === "tools/list" && params == null && list && performance.now() < list.expires) {
          return { jsonrpc: "2.0", id, result: list.result };
        }
        let reply = await call({ ...scope, rpcBody, ...(includeTools ? { includeTools } : {}) });
        if (includeTools && reply && typeof reply === "object" && "daexInitialize" in reply && "daexToolsList" in reply) {
          const tools = reply.daexToolsList as { result?: { tools?: unknown } } | null;
          reply = reply.daexInitialize;
          if (
            generation === handshake && tools?.result && Array.isArray(tools.result.tools)
            && reply && typeof reply === "object" && "result" in reply
          ) {
            initialList = { result: tools.result, expires: performance.now() + 1000 };
          }
        }
        return reply && typeof reply === "object" && "jsonrpc" in reply
          ? { ...reply, id } : { jsonrpc: "2.0", id, result: reply };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `DAEX apps error: ${message}` }] } };
      }
    },
  });
}
