import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteRuntimeActionRequest, RemoteRuntimeActionResult } from "../../../shared/types/remoteRuntime";
import { buildForwardFailureResponse } from "./forwardFailurePage";
import { createRemoteSignIns, LINEAR_SIGN_IN_FAMILY } from "./remoteSignIns";

type Loopback = "127.0.0.1" | "::1";
type Answer = { status: number; body: string; headers: http.IncomingHttpHeaders };
type Family = Parameters<Parameters<ReturnType<typeof createRemoteSignIns>["cancelWhere"]>[0]>[0];

const openServers = new Set<http.Server>();
const LINEAR = { domain: "linear_oauth", action: "startSession" };

async function listen(handler: http.RequestListener, port = 0, host: Loopback = "127.0.0.1") {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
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
function browse(
  port: number,
  address: string,
  options: { host?: Loopback; headers?: http.OutgoingHttpHeaders; post?: string } = {},
): Promise<Answer> {
  return new Promise((resolve) => {
    http.request({
      host: options.host ?? "127.0.0.1",
      port,
      path: address,
      method: options.post === undefined ? "GET" : "POST",
      agent: false,
      headers: { cookie: "dev_session=private", ...options.headers },
    }, (answer) => {
      let body = "";
      answer.on("data", (chunk) => { body += chunk; });
      answer.on("end", () => resolve({ status: answer.statusCode ?? 0, body, headers: answer.headers }));
    }).on("error", () => resolve({ status: 0, body: "", headers: {} })).end(options.post);
  });
}

/**
 * A machine with one provider sign-in, on its own port: here it stands for
 * another computer. Like the providers' programs, it ends at a callback with a
 * wrong state, so `broken` tells when one got through.
 */
async function machine(name: string, link: { host?: string; port: number; path: string; extra?: string }) {
  const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const state = { broken: false, reply: (response: http.ServerResponse) => { response.end("Signed in."); } };
  const signIn = await listen((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const url = new URL(request.url ?? "", "http://machine");
      if (url.pathname !== link.path && url.pathname !== "/auth/token") {
        response.writeHead(404).end();
        return;
      }
      seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers, body });
      if (request.method === "GET" && url.searchParams.get("state") !== "right") state.broken = true;
      response.setHeader("content-type", "text/html");
      response.setHeader("set-cookie", "there=1");
      state.reply(response);
    });
  });
  const authUrl = `https://provider.example/authorize?state=right&redirect_uri=${
    encodeURIComponent(`http://${link.host ?? "127.0.0.1"}:${link.port}${link.path}`)}${link.extra ?? ""}`;
  const send = vi.fn(async ({ domain, action }: RemoteRuntimeActionRequest): Promise<RemoteRuntimeActionResult> => ({
    domain,
    action,
    result: action === "opencodeOAuthStart" ? { url: authUrl }
      : action.startsWith("start") ? { sessionId: `session-${name}`, authUrl }
        : { status: "pending" },
  } as RemoteRuntimeActionResult));
  return {
    targetId: `target-${name}`,
    name,
    send,
    seen,
    state,
    port: signIn.port,
    cancels: () => send.mock.calls.map(([request]) => request).filter(({ action }) => action.toLowerCase().includes("cancel")),
  };
}
type Machine = Awaited<ReturnType<typeof machine>>;

function signInsFor(machines: Machine[], options: { ttlMs?: number; forward?: (targetId: string) => number | null } = {}) {
  const releaseForward = vi.fn(async () => undefined);
  const signIns = createRemoteSignIns({
    ensureForward: async (targetId) => {
      const port = options.forward?.(targetId) ?? machines.find((one) => one.targetId === targetId)!.port;
      return { localHost: "127.0.0.1", localPort: port };
    },
    releaseForward,
    ttlMs: options.ttlMs,
  });
  const call = (one: Machine, request: RemoteRuntimeActionRequest) => signIns.callAction(one, request, one.send);
  return { signIns, releaseForward, call };
}

const openCode = (providerId: string): RemoteRuntimeActionRequest => ({ domain: "ai", action: "opencodeOAuthStart", args: { providerId } });

afterEach(async () => {
  await Promise.all([...openServers].map(stop));
});

describe("remoteSignIns", () => {
  it.each([
    ["the person's Linear sign-in", LINEAR],
    ["the Linear agent install", { domain: "linear_agent", action: "startInstall" }],
    ["an OpenCode sign-in", openCode("gitlab")],
  ])("passes one callback of %s on, and nothing else", async (_what, start) => {
    const port = await freePort();
    const studio = await machine("Studio", { port, path: "/callback" });
    const { call, releaseForward } = signInsFor([studio]);

    await call(studio, start);
    // A wrong or missing state would end the provider's sign-in on the machine.
    for (const query of ["?code=c&state=wrong", "?code=c", "?state=right&state=wrong"]) {
      expect((await browse(port, `/callback${query}`)).status).toBe(400);
    }
    expect((await browse(port, "/other?state=right")).status).toBe(404);
    expect((await browse(port, "/callback?state=right", { post: "" })).status).toBe(404);
    // A site that points its own name at this computer.
    expect((await browse(port, "/callback?state=right", { headers: { host: `evil.example:${port}` } })).status).toBe(404);
    expect(studio.seen).toEqual([]);

    const answer = await browse(port, "/callback?code=c&state=right");
    expect(answer).toMatchObject({ status: 200, body: "Signed in." });
    // A page of another computer, on this computer's localhost: no script, no cookie either way.
    expect(answer.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(answer.headers["content-security-policy"]).not.toContain("script-src");
    expect(answer.headers["set-cookie"]).toBeUndefined();
    expect(studio.seen.map(({ url, headers }) => [url, headers.cookie, headers.host]))
      .toEqual([["/callback?code=c&state=right", undefined, `127.0.0.1:${port}`]]);

    await vi.waitFor(() => expect(releaseForward).toHaveBeenCalledWith("target-Studio", port));
    expect((await browse(port, "/callback?code=c&state=right")).status).toBe(0);
    // The machine ended it: nothing is cancelled there.
    expect(studio.cancels()).toEqual([]);
  });

  it("takes one callback at a time, and again after the link to the machine dropped", async () => {
    const port = await freePort();
    const studio = await machine("Studio", { port, path: "/callback" });
    const gone = await listen((request) => {
      request.socket.end(buildForwardFailureResponse({ remotePort: port, machineLabel: "Studio", reason: null }));
    });
    let forwardTo: number | null = null;
    const { call } = signInsFor([studio], { forward: () => forwardTo });
    await call(studio, LINEAR);

    forwardTo = gone.port;
    const dropped = await browse(port, "/callback?code=c&state=right");
    expect(dropped.status).toBe(502);
    expect(dropped.body).toContain("could not reach Studio");

    forwardTo = null;
    let finish = (): void => {};
    studio.state.reply = (response) => { finish = () => response.end("Signed in."); };
    const first = browse(port, "/callback?code=c&state=right");
    await vi.waitFor(() => expect(studio.seen).toHaveLength(1));
    expect((await browse(port, "/callback?code=c&state=right")).status).toBe(409);
    finish();
    expect((await first).body).toBe("Signed in.");
    expect(studio.seen).toHaveLength(1);
  });

  it("takes both loopbacks for a localhost address, and the posted answer of a page that reads the address", async () => {
    const port = await freePort();
    const studio = await machine("Studio", { host: "localhost", port, path: "/auth/callback", extra: "&response_type=token" });
    const { call, releaseForward } = signInsFor([studio]);
    await call(studio, openCode("digitalocean"));
    const headers = { host: `localhost:${port}`, origin: `http://localhost:${port}` };
    const post = (json: unknown, more: http.OutgoingHttpHeaders = {}) =>
      browse(port, "/auth/token", { host: "::1", headers: { ...headers, ...more }, post: JSON.stringify(json) });

    for (const host of ["127.0.0.1", "::1"] as const) {
      const page = await browse(port, "/auth/callback", { host, headers });
      expect(page).toMatchObject({ status: 200, body: "Signed in." });
      expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
    }
    studio.seen.length = 0;
    expect((await post({ access_token: "t", state: "wrong" })).status).toBe(404);
    expect((await post({ access_token: "t", error: "x" })).status).toBe(404);
    expect((await post({ access_token: "t", state: "right" }, { origin: "https://evil.example" })).status).toBe(404);
    expect(studio.seen).toEqual([]);

    expect((await post({ access_token: "t", state: "right" })).status).toBe(200);
    expect(studio.seen.map(({ method, url, body }) => [method, url, body]))
      .toEqual([["POST", "/auth/token", JSON.stringify({ access_token: "t", state: "right" })]]);
    await vi.waitFor(() => expect(releaseForward).toHaveBeenCalledTimes(1));
    expect((await browse(port, "/auth/callback", { host: "::1", headers })).status).toBe(0);
  });

  it("names the computer whose callback port is in use", async () => {
    const port = await freePort();
    const studio = await machine("Studio", { host: "localhost", port, path: "/callback" });
    const { call } = signInsFor([studio]);
    // Also when the other app has only the IPv6 half of `localhost`.
    for (const host of ["127.0.0.1", "::1"] as const) {
      const other = await listen(() => {}, port, host);
      await expect(call(studio, openCode("openai"))).rejects.toThrow(`port ${port} is already in use on this computer`);
      await stop(other.server);
    }
    expect(studio.cancels()).toHaveLength(2);

    studio.send.mockRejectedValueOnce(new Error("Failed to start server. Is port 1455 in use?"));
    await expect(call(studio, openCode("openai"))).rejects.toThrow("port 1455 is already in use on Studio");
    expect((await browse(port, "/callback")).status).toBe(0);
  });

  it("refuses before the browser opens when the machine cannot be reached, and cancels there", async () => {
    const port = await freePort();
    const studio = await machine("Studio", { port, path: "/callback" });
    const refused = await listen((request) => {
      request.socket.end(buildForwardFailureResponse({ remotePort: port, machineLabel: "Studio", reason: null }));
    });
    const { call, releaseForward } = signInsFor([studio], { forward: () => refused.port });

    await expect(call(studio, LINEAR)).rejects.toThrow("cannot reach the Linear sign-in on Studio");

    expect(studio.cancels()).toEqual([{ domain: "linear_oauth", action: "cancelSession", args: { sessionId: "session-Studio" } }]);
    expect(releaseForward).toHaveBeenCalledTimes(1);
    expect((await browse(port, "/callback")).status).toBe(0);
  });

  it("frees the port after a cancel, a replacement, a disconnect, a sign-in here and the time limit", async () => {
    const port = await freePort();
    const [studio, laptop] = [await machine("Studio", { port, path: "/callback" }), await machine("Laptop", { port, path: "/callback" })];
    const { signIns, call } = signInsFor([studio, laptop]);
    const late = async () => (await browse(port, "/callback?code=c&state=right")).status;

    // A computer too old to cancel still gets no late approval.
    await call(studio, LINEAR);
    studio.send.mockRejectedValueOnce(new Error("Unsupported action."));
    await expect(call(studio, { domain: "linear_oauth", action: "cancelSession", args: { sessionId: "session-Studio" } }))
      .rejects.toThrow("Unsupported");
    expect(await late()).toBe(0);

    // Two windows, two computers, one port: the newer sign-in has it.
    studio.send.mockClear();
    await call(studio, LINEAR);
    await call(laptop, LINEAR);
    expect([studio.cancels().length, laptop.cancels().length]).toEqual([1, 0]);
    const onTarget = (targetId: string) => (signIn: Family) => signIn.targetId === targetId;
    await signIns.cancelWhere(onTarget("target-Studio"));
    expect((await browse(port, "/callback?state=wrong")).status).toBe(400);
    await signIns.cancelWhere(onTarget("target-Laptop"));
    expect(laptop.cancels()).toHaveLength(1);
    expect(await late()).toBe(0);

    await call(laptop, LINEAR);
    await signIns.makeRoomFor(openCode("gitlab"));
    expect((await browse(port, "/callback?state=wrong")).status).toBe(400);
    await signIns.makeRoomFor(LINEAR);
    expect(await late()).toBe(0);

    const short = signInsFor([studio], { ttlMs: 1 });
    await short.call(studio, LINEAR);
    await vi.waitFor(async () => expect((await browse(port, "/other")).status).toBe(0));
    expect(studio.cancels()).toHaveLength(2);
    expect(studio.seen).toEqual([]);
    expect(laptop.seen).toEqual([]);
  });

  it("ends the callback here when the machine says that the sign-in ended", async () => {
    const port = await freePort();
    const studio = await machine("Studio", { port, path: "/callback" });
    const { signIns, call } = signInsFor([studio]);
    const ask = { domain: "linear_oauth", action: "getSession", arg: "session-Studio" };
    await call(studio, LINEAR);
    await call(studio, ask);
    expect((await browse(port, "/callback")).status).toBe(400);
    studio.send.mockResolvedValueOnce({ domain: "linear_oauth", action: "getSession", result: { status: "expired" } } as RemoteRuntimeActionResult);
    await call(studio, ask);
    await vi.waitFor(async () => expect((await browse(port, "/callback")).status).toBe(0));
    await signIns.cancelWhere(({ family }) => family === LINEAR_SIGN_IN_FAMILY);
    expect(studio.cancels()).toEqual([]);
  });

  it("opens no port for a link that needs none, and refuses one that only the machine can show", async () => {
    const port = await freePort();
    const studio = await machine("Studio", { port, path: "/callback" });
    const { call, releaseForward } = signInsFor([studio]);
    const answerWith = (url: string) =>
      studio.send.mockResolvedValueOnce({ domain: "ai", action: "opencodeOAuthStart", result: { url } } as RemoteRuntimeActionResult);

    answerWith("https://github.com/login/device");
    await expect(call(studio, openCode("github-copilot"))).resolves.toMatchObject({ result: { url: "https://github.com/login/device" } });
    for (const url of [
      `http://localhost:${port}/login`,
      `https://provider.example/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/callback`)}`,
    ]) {
      answerWith(url);
      await expect(call(studio, openCode("custom"))).rejects.toThrow("only Studio can show");
    }
    // Another host is not this computer: the browser goes there by itself.
    const elsewhere = `https://provider.example/authorize?state=right&redirect_uri=${encodeURIComponent("http://192.168.1.4:8080/callback")}`;
    answerWith(elsewhere);
    await call(studio, openCode("custom"));
    expect(studio.cancels()).toHaveLength(2);
    expect(releaseForward).not.toHaveBeenCalled();
    expect((await browse(port, "/callback")).status).toBe(0);
  });
});
