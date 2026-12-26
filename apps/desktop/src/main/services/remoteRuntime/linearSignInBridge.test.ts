import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildForwardFailureResponse } from "./forwardFailurePage";
import { createLinearSignInBridge, type LinearSignInMachine } from "./linearSignInBridge";

const HOST = "127.0.0.1";
const openServers = new Set<http.Server>();

async function listen(handler: http.RequestListener, port = 0): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, HOST, resolve));
  openServers.add(server);
  return { server, port: (server.address() as AddressInfo).port };
}

async function stop(server: http.Server): Promise<void> {
  openServers.delete(server);
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections();
  await closed;
}

async function freePort(): Promise<number> {
  const { server, port } = await listen(() => {});
  await stop(server);
  return port;
}

/** The browser's request; `status` 0 when nothing listens. */
function browse(port: number, address: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    http.get({ host: HOST, port, path: address, agent: false, headers: { cookie: "dev_session=private" } }, (answer) => {
      let body = "";
      answer.on("data", (chunk) => { body += chunk; });
      answer.on("end", () => resolve({ status: answer.statusCode ?? 0, body }));
    }).on("error", () => resolve({ status: 0, body: "" }));
  });
}

/** A machine whose sign-in answers like `linearOAuthService`: 400 for a wrong state, 200 for the right one. */
async function machine(name: string) {
  const requests: http.IncomingMessage[] = [];
  const signIn = await listen((request, response) => {
    requests.push(request);
    const right = new URL(request.url ?? "", "http://machine").searchParams.get("state") === "right";
    response.writeHead(right ? 200 : 400, { "content-type": "text/html" }).end(right ? "Linear connected." : "OAuth state mismatch.");
  });
  const call = vi.fn<Parameters<LinearSignInMachine["call"]>, Promise<unknown>>(async (_domain, action) =>
    action === "cancelSession" ? { status: "expired" } : { sessionId: `session-${name}`, authUrl: "https://linear.app/oauth", redirectUri: "" });
  return { targetId: `target-${name}`, name, call, requests, port: signIn.port };
}

async function bridgeFor(machines: Array<{ targetId: string; port: number }>, options: { ttlMs?: number } = {}) {
  const callbackPort = await freePort();
  const releaseForward = vi.fn(async () => undefined);
  const bridge = createLinearSignInBridge({
    ensureForward: async (targetId) => ({ localHost: HOST, localPort: machines.find((one) => one.targetId === targetId)!.port }),
    releaseForward,
    callbackPort,
    ...options,
  });
  return { bridge, callbackPort, releaseForward };
}

afterEach(async () => {
  await Promise.all([...openServers].map(stop));
});

describe("linearSignInBridge", () => {
  it.each([
    ["user", ["linear_oauth", "startSession"]],
    ["agent-install", ["linear_agent", "startInstall"]],
  ] as const)("takes the callback of a %s sign-in here and closes once the machine accepts it", async (purpose, startAction) => {
    const studio = await machine("Studio");
    const { bridge, callbackPort, releaseForward } = await bridgeFor([studio]);

    await expect(bridge.start(studio, purpose)).resolves.toMatchObject({ sessionId: "session-Studio" });
    expect(studio.call.mock.calls).toEqual([[...startAction]]);
    studio.requests.length = 0;

    // Nothing but the callback goes to the machine, and a wrong state leaves the sign-in open.
    expect((await browse(callbackPort, "/other")).status).toBe(404);
    expect(studio.requests).toHaveLength(0);
    expect((await browse(callbackPort, "/oauth/callback?code=c&state=wrong")).status).toBe(400);
    await expect(browse(callbackPort, "/oauth/callback?code=c&state=right"))
      .resolves.toEqual({ status: 200, body: "Linear connected." });

    expect(studio.requests.map((request) => request.url)).toEqual([
      "/oauth/callback?code=c&state=wrong",
      "/oauth/callback?code=c&state=right",
    ]);
    expect(studio.requests.every((request) => request.headers.cookie === undefined)).toBe(true);
    await vi.waitFor(() => expect(releaseForward).toHaveBeenCalledWith("target-Studio"));
    expect((await browse(callbackPort, "/oauth/callback")).status).toBe(0);
    // The machine ended it: nothing is cancelled there.
    expect(studio.call).toHaveBeenCalledTimes(1);
  });

  it("names the computer whose callback port is in use", async () => {
    const studio = await machine("Studio");
    const { bridge, callbackPort } = await bridgeFor([studio]);
    const other = await listen(() => {}, callbackPort);
    await expect(bridge.start(studio, "user")).rejects.toThrow("already in use on this computer");
    expect(studio.call).not.toHaveBeenCalled();
    await stop(other.server);

    studio.call.mockRejectedValueOnce(new Error("Linear OAuth cannot start because callback port 19836 is already in use on 127.0.0.1."));
    await expect(bridge.start(studio, "user")).rejects.toThrow("already in use on Studio");
    expect((await browse(callbackPort, "/oauth/callback")).status).toBe(0);
  });

  it("refuses before the browser opens when the machine cannot be reached, and cancels there", async () => {
    const studio = await machine("Studio");
    const refused = await listen((request) => {
      request.socket.end(buildForwardFailureResponse({ remotePort: 19836, machineLabel: "Studio", reason: null }));
    });
    const { bridge, callbackPort, releaseForward } = await bridgeFor([{ ...studio, port: refused.port }]);

    await expect(bridge.start(studio, "user")).rejects.toThrow("cannot reach the Linear sign-in on Studio");

    expect(studio.call).toHaveBeenLastCalledWith("linear_oauth", "cancelSession", { sessionId: "session-Studio" });
    expect(releaseForward).toHaveBeenCalledTimes(1);
    expect((await browse(callbackPort, "/oauth/callback")).status).toBe(0);
  });

  it("cancels the open sign-in when another replaces it, its machine goes, or its time is up", async () => {
    const [studio, laptop] = [await machine("Studio"), await machine("Laptop")];
    const { bridge, callbackPort } = await bridgeFor([studio, laptop]);
    const cancelled = (one: typeof studio) => one.call.mock.calls.filter(([, action]) => action === "cancelSession").length;

    await bridge.start(studio, "user");
    await bridge.start(laptop, "user");
    expect([cancelled(studio), cancelled(laptop)]).toEqual([1, 0]);
    // The replaced session's end, and another machine's disconnect, leave the open one alone.
    await bridge.end("session-Studio");
    await bridge.cancelOpen((targetId) => targetId === "target-Studio");
    expect((await browse(callbackPort, "/oauth/callback?state=wrong")).status).toBe(400);
    await bridge.cancelOpen((targetId) => targetId === "target-Laptop");
    expect(cancelled(laptop)).toBe(1);
    expect((await browse(callbackPort, "/oauth/callback")).status).toBe(0);

    const short = await bridgeFor([studio], { ttlMs: 1 });
    await short.bridge.start(studio, "user");
    await vi.waitFor(() => expect(cancelled(studio)).toBe(2));
    await vi.waitFor(async () => expect((await browse(short.callbackPort, "/oauth/callback")).status).toBe(0));
  });
});
