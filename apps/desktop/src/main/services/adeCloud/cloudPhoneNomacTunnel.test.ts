import { once } from "node:events";
import { createServer as createHttp } from "node:http";
import { createServer as createTcp, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { expect, it } from "vitest";
import type { CloudPhoneStart, CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import { createCloudPhoneService } from "./cloudPhoneService";
import type { CloudProvider } from "./cloudProvider";

const portOf = (server: { address: () => unknown }) => (server.address() as AddressInfo).port;

function wire(type: number, id: number, payload: string | Buffer = "") {
  const bytes = Buffer.from(payload);
  const header = Buffer.alloc(9);
  header[0] = type;
  header.writeUInt32BE(id, 1);
  header.writeUInt32BE(bytes.length, 5);
  return Buffer.concat([header, bytes]);
}

/** An independent peer speaks the upstream byte format and exposes the phone's loopback. */
async function mockPhoneRelay() {
  const protocols: string[] = [];
  const sockets = new Map<number, Socket>();
  let next = 0;
  let relay: WebSocket | undefined;
  const send = (bytes: Buffer) => {
    if (relay?.readyState === WebSocket.OPEN) relay.send(bytes);
  };
  const phone = createTcp((socket) => {
    const id = ++next;
    sockets.set(id, socket);
    send(wire(2, id));
    socket.on("data", (data) => {
      for (let offset = 0; offset < data.length; offset += 65_536) {
        send(wire(3, id, data.subarray(offset, offset + 65_536)));
      }
    });
    socket.on("close", () => {
      if (sockets.delete(id)) send(wire(4, id));
    });
    socket.on("error", () => socket.destroy());
  }).listen(0, "127.0.0.1");
  const hub = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await Promise.all([once(phone, "listening"), once(hub, "listening")]);
  hub.on("connection", (ws, request) => {
    relay = ws;
    protocols.push(request.headers["sec-websocket-protocol"] ?? "");
    const hello = wire(1, 0, JSON.stringify({ port: portOf(phone) }));
    ws.send(hello.subarray(0, 4));
    ws.send(hello.subarray(4));
    ws.on("message", (data: Buffer) => {
      const id = data.readUInt32BE(1);
      const payload = data.subarray(9);
      if (data.readUInt32BE(5) !== payload.length) throw new Error("Invalid frame length from the tunnel");
      if (data[0] === 3) sockets.get(id)?.write(payload);
      if (data[0] === 4) {
        const socket = sockets.get(id);
        sockets.delete(id);
        socket?.end();
      }
    });
    ws.on("close", () => {
      if (relay !== ws) return;
      relay = undefined;
      for (const socket of sockets.values()) socket.destroy();
      sockets.clear();
    });
  });

  return {
    phonePort: portOf(phone),
    url: `ws://127.0.0.1:${portOf(hub)}`,
    protocols,
    connected: () => once(hub, "connection"),
    drop: () => relay!.close(),
    async close() {
      for (const client of hub.clients) client.terminate();
      for (const socket of sockets.values()) socket.destroy();
      await Promise.all([
        new Promise<void>((resolve) => hub.close(() => resolve())),
        new Promise<void>((resolve) => phone.close(() => resolve())),
      ]);
    },
  };
}

it.each(["tunnel stop", "phone stop", "phone end", "account switch", "brain shutdown", "account switch during issuance"] as const)(
  "relays HTTP and WebSocket data, then closes the live connection on %s",
  async (ending) => {
    const peer = await mockPhoneRelay();
    const body = Buffer.from("stream-data".repeat(15_000));
    const server = createHttp((request, response) => {
      request.pipe(response);
    }).listen(0, "127.0.0.1");
    const hmr = new WebSocketServer({ server, path: "/hot" });
    hmr.on("connection", (channel) => channel.on("message", (bytes) => channel.send(bytes)));
    await once(server, "listening");

    const phone: CloudPhoneStart["phone"] = { id: "same-phone", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null };
    const minutes = { included: 100, used: 0, left: 100 };
    let live = true;
    let issued = 0;
    const issuing = Promise.withResolvers<void>();
    const issuedTicket = Promise.withResolvers<void>();
    const client = {
      account: "test-account",
      phoneState: async (): Promise<CloudPhoneState> => ({ access: "on", minutes, phone: live ? phone : null }),
      phoneStart: async (): Promise<CloudPhoneStart> => ({ phone, reused: true, token: { token: "phone-drive", expiresAt: Date.now() + 3_600_000 }, minutes, apiBase: "https://phone.example/api/v1/simulator" }),
      phoneStop: async () => { live = false; return { stopped: true }; },
      phoneTunnel: async () => {
        issuing.resolve();
        if (ending === "account switch during issuance") await issuedTicket.promise;
        return { url: peer.url, protocol: "nomac.tunnel", token: `tunnel-${++issued}` };
      },
    };
    let notifyAccount: (account: string) => void = () => {};
    const service = createCloudPhoneService({
      provider: async () => client as unknown as CloudProvider,
      watchAccount: (changed) => {
        notifyAccount = changed;
        return () => { notifyAccount = () => {}; };
      },
      whyNoProvider: async () => null,
      fetch: async () => Response.json({ session: { state: live ? "ready" : "ended" } }),
    });
    let channel: WebSocket | undefined;
    try {
      const localPort = portOf(server);
      if (ending === "account switch during issuance") {
        const starting = service.tunnelStart({ localPort });
        await issuing.promise;
        client.account = "another-account";
        issuedTicket.resolve();
        await expect(starting).rejects.toThrow();
        expect((await service.tunnelStatus()).tunnels).toEqual([]);
        expect(peer.protocols).toEqual([]);
        return;
      }
      const [first, second] = await Promise.all([service.tunnelStart({ localPort }), service.tunnelStart({ localPort })]);
      expect(first).toEqual(second);
      expect(first.phonePort).not.toBe(localPort);
      expect(issued).toBe(1);

      const reply = await fetch(first.url, { method: "POST", body });
      expect(Buffer.from(await reply.arrayBuffer())).toEqual(body);

      if (ending === "tunnel stop") {
        const reconnected = peer.connected();
        peer.drop();
        await reconnected;
        await service.tunnelStart({ localPort });
        expect(peer.protocols).toEqual(["nomac.tunnel, nomac.token.tunnel-1", "nomac.tunnel, nomac.token.tunnel-2"]);
      }

      const accepted = once(hmr, "connection");
      channel = new WebSocket(`ws://127.0.0.1:${peer.phonePort}/hot`);
      await once(channel, "open");
      const [upstream] = await accepted as [WebSocket];
      channel.send("register-entrypoints");
      expect(String((await once(channel, "message"))[0])).toBe("register-entrypoints");

      const ended = once(channel, "close");
      const upstreamEnded = once(upstream, "close");
      if (ending === "phone stop") await service.stop();
      if (ending === "tunnel stop") service.tunnelStop({ localPort });
      if (ending === "phone end") {
        live = false;
        await service.getStatus();
      }
      if (ending === "brain shutdown") service.dispose();
      if (ending === "account switch") notifyAccount("another-account");
      await Promise.all([ended, upstreamEnded]);
      expect((await service.tunnelStatus()).tunnels).toEqual([]);
      expect(hmr.clients.size).toBe(0);
    } finally {
      channel?.terminate();
      service.dispose();
      for (const client of hmr.clients) client.terminate();
      hmr.close();
      server.closeAllConnections();
      await Promise.all([peer.close(), new Promise<void>((resolve) => server.close(() => resolve()))]);
    }
  },
  10_000,
);
