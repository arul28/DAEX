import { describe, expect, it } from "vitest";
import {
  answerExpoHttp,
  createExpoMetroForwarding,
  failExpoForControl,
  forwardExpoHttp,
  handleExpoTunnelControl,
  hydrateExpoTokensFromAttachment,
  isExpoTunnelTokenActive,
} from "../src/expoMetroForwarding";
import { routeTunnelPath } from "../src/relayShared";
import { scrubString } from "../../worker-common/src/sentryScrub";

const MACHINE_KEY = "a".repeat(32);
const TOKEN = "b".repeat(32);

function makeMockSocket() {
  const sent: Array<Record<string, unknown>> = [];
  const socket = {
    send(payload: string) {
      sent.push(JSON.parse(payload) as Record<string, unknown>);
    },
  } as unknown as WebSocket;
  return { socket, sent };
}

describe("expoMetroForwarding contract", () => {
  it("routes /e/<machineKey>/<token>[/<subpath>] cleanly and rejects malformed tokens", () => {
    expect(routeTunnelPath(`/e/${MACHINE_KEY}/${TOKEN}`)).toEqual({
      kind: "expo",
      machineKey: MACHINE_KEY,
      token: TOKEN,
      path: "/",
    });
    expect(routeTunnelPath(`/e/${MACHINE_KEY}/${TOKEN}/index.bundle`)).toEqual({
      kind: "expo",
      machineKey: MACHINE_KEY,
      token: TOKEN,
      path: "/index.bundle",
    });
    expect(routeTunnelPath(`/e/${MACHINE_KEY}/short`)).toBeNull();
    // Double-slash immediately after token must be rejected so relay and host agree on path validity.
    expect(routeTunnelPath(`/e/${MACHINE_KEY}/${TOKEN}//index.bundle`)).toBeNull();
    // Sentry telemetry scrubber must redact both machineKey and token on /e/ URLs.
    const scrubbed = scrubString(`https://relay.ade-app.dev/e/${MACHINE_KEY}/${TOKEN}/index.bundle`);
    expect(scrubbed).not.toContain(MACHINE_KEY);
    expect(scrubbed).not.toContain(TOKEN);
    expect(scrubbed).toContain("/e/[key]/[token]/index.bundle");
  });

  it("streams chunked Metro HTTP responses over the control socket and revokes tokens on close/disconnect", async () => {
    const fwd = createExpoMetroForwarding();
    const { socket, sent } = makeMockSocket();

    // Unknown token returns 404 before forwarding anything.
    const unknown = await forwardExpoHttp(fwd, new Request("https://relay.test/"), TOKEN, "/", socket);
    expect(unknown.status).toBe(404);
    expect(sent).toHaveLength(0);

    // Open ephemeral token.
    handleExpoTunnelControl(fwd, socket, { t: "expo_tunnel", action: "open", token: TOKEN });
    expect(isExpoTunnelTokenActive(fwd, socket, TOKEN)).toBe(true);

    // Start forwarded HTTP GET and stream chunked binary body back.
    const responsePromise = forwardExpoHttp(
      fwd,
      new Request("https://relay.test/index.bundle?platform=ios", { headers: { "expo-platform": "ios" } }),
      TOKEN,
      "/index.bundle?platform=ios",
      socket,
    );
    expect(sent).toHaveLength(1);
    const rid = String(sent[0]?.rid);
    expect(sent[0]?.t).toBe("expo_http");
    expect((sent[0]?.headers as Record<string, string>)["expo-platform"]).toBe("ios");

    answerExpoHttp(fwd, socket, {
      t: "expo_http_head",
      rid,
      status: 200,
      headers: { "content-type": "application/javascript", "expo-protocol-version": "1" },
    });
    answerExpoHttp(fwd, socket, {
      t: "expo_http_chunk",
      rid,
      data: Buffer.from("console.log('part1');").toString("base64"),
    });
    answerExpoHttp(fwd, socket, {
      t: "expo_http_chunk",
      rid,
      data: Buffer.from("console.log('part2');").toString("base64"),
    });
    answerExpoHttp(fwd, socket, { t: "expo_http_end", rid });

    // Unread buffered bytes MUST remain accounted against the aggregate cap even after expo_http_end.
    expect(fwd.aggregateBytes).toBe("console.log('part1');console.log('part2');".length);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(response.headers.get("expo-protocol-version")).toBe("1");
    expect(await response.text()).toBe("console.log('part1');console.log('part2');");
    expect(fwd.aggregateBytes).toBe(0);

    // Control disconnect revokes active tokens immediately.
    failExpoForControl(fwd, socket);
    expect(isExpoTunnelTokenActive(fwd, socket, TOKEN)).toBe(false);
    const afterDisconnect = await forwardExpoHttp(fwd, new Request("https://relay.test/"), TOKEN, "/", socket);
    expect(afterDisconnect.status).toBe(404);
  });

  it("hydrates persisted tokens after Durable Object hibernation and enforces synchronous POST concurrency cap", async () => {
    const fwd = createExpoMetroForwarding();
    const { socket, sent } = makeMockSocket();

    hydrateExpoTokensFromAttachment(fwd, socket, [TOKEN]);
    expect(isExpoTunnelTokenActive(fwd, socket, TOKEN)).toBe(true);

    // Fire 33 concurrent POSTs before any resolves — the 33rd must be rejected synchronously with 503.
    const pending: Array<Promise<Response>> = [];
    for (let i = 0; i < 33; i += 1) {
      pending.push(
        forwardExpoHttp(
          fwd,
          new Request("https://relay.test/symbolicate", { method: "POST", body: "{\"stack\":[]}" }),
          TOKEN,
          "/symbolicate",
          socket,
        ),
      );
    }
    const thirtyThird = await pending[32]!;
    expect(thirtyThird.status).toBe(429);

    // Clean up all 32 pending requests via disconnect so no timers leak.
    failExpoForControl(fwd, socket);
    const results = await Promise.all(pending.slice(0, 32));
    expect(results.every((r) => r.status === 503)).toBe(true);
    expect(sent.length).toBeLessThanOrEqual(32);
  });
});
