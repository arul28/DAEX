/**
 * An Expo app with its own native code on the cloud iPhone: it is compiled
 * once on the build runner, goes on a phone that can't compile it by its
 * identity alone, and takes its JavaScript from Metro on this computer.
 * The account server, the phone's own API and Expo's two CLIs are faked at
 * their boundaries. The service, the preview, the pack and the tunnel are real.
 */
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudPhoneDevClientScheme, type CloudPhoneCallRequest, type CloudPhoneStart, type CloudPhoneState } from "../../../../../account-directory/src/cloud/contract";
import type { CloudProvider } from "./cloudProvider";

vi.mock("../expo/expoProjectSkills", () => ({ syncExpoProjectSkills: async () => undefined }));
vi.mock("../expo/expoGoCache", async (original) => ({
  ...(await original<typeof import("../expo/expoGoCache")>()),
  ensureExpoGoIosApp: async () => { throw new Error("this machine's own Expo Go"); },
}));
const { createCloudPhoneService } = await import("./cloudPhoneService");

const VERSION = "55555555-5555-4555-8555-555555555555";
const JOB = "44444444-4444-4444-8444-444444444444";
const minutes = { included: 100, used: 0, left: 100 };
const portOf = (server: { address: () => unknown }) => (server.address() as AddressInfo).port;

/** Metro as Expo's CLI starts it: it says how it was started, and serves a bundle. */
const EXPO_CLI = `
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
const argv = process.argv.slice(2);
fs.writeFileSync(path.join(__dirname, "started.json"), JSON.stringify({ argv, proxy: process.env.EXPO_PACKAGER_PROXY_URL }));
http.createServer((request, response) => {
  if (request.url.startsWith("/_expo/open")) return response.end(JSON.stringify({ runtime: "custom", url: null, availableRuntimes: ["custom"] }));
  response.end("bundle");
}).listen(Number(argv[argv.indexOf("--port") + 1]), "127.0.0.1");
`;
/** The native code is native.txt here. */
const FINGERPRINT = `
const { createHash } = require("node:crypto"), fs = require("node:fs");
exports.createFingerprintAsync = async (app) => (fs.writeFileSync(app + "/node_modules/ran.txt", ""), { sources: [], hash: createHash("sha1").update(fs.readFileSync(app + "/node_modules/native.txt")).digest("hex") });
`;

/** The phone's end of the tunnel: its own port, carried to this computer over a web socket. */
async function phoneRelay() {
  const sockets = new Map<number, net.Socket>();
  let next = 0;
  let relay: WebSocket | undefined;
  const frame = (type: number, id: number, payload: string | Buffer = "") => {
    const bytes = Buffer.from(payload);
    const header = Buffer.alloc(9);
    header[0] = type;
    header.writeUInt32BE(id, 1);
    header.writeUInt32BE(bytes.length, 5);
    relay?.send(Buffer.concat([header, bytes]));
  };
  const phone = net.createServer((socket) => {
    const id = ++next;
    sockets.set(id, socket);
    frame(2, id);
    socket.on("data", (data) => frame(3, id, data));
    socket.on("error", () => socket.destroy());
  }).listen(0, "127.0.0.1");
  const hub = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await Promise.all([once(phone, "listening"), once(hub, "listening")]);
  hub.on("connection", (ws) => {
    relay = ws;
    frame(1, 0, JSON.stringify({ port: portOf(phone) }));
    ws.on("message", (data: Buffer) => {
      const socket = sockets.get(data.readUInt32BE(1));
      if (data[0] === 3) socket?.write(data.subarray(9));
      if (data[0] === 4) socket?.end();
    });
  });
  return {
    phonePort: portOf(phone),
    url: `ws://127.0.0.1:${portOf(hub)}`,
    close: () => {
      for (const client of hub.clients) client.terminate();
      for (const socket of sockets.values()) socket.destroy();
      hub.close();
      phone.close();
    },
  };
}

describe("an Expo app with native code on the cloud iPhone", () => {
  let root = "";
  let relay: Awaited<ReturnType<typeof phoneRelay>>;
  const services: Array<ReturnType<typeof createCloudPhoneService>> = [];
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-expo-dev-client-")));
    write("package.json", JSON.stringify({ name: "demo", dependencies: { expo: "~58.0.0", "react-native-vision-camera": "5.0.0" } }));
    write("package-lock.json", "{}");
    write("app.json", JSON.stringify({ expo: { name: "Demo", ios: { bundleIdentifier: "com.example.demo" } } }));
    write("App.js", "export default 1;\n");
    write(".gitignore", "node_modules\n");
    write("node_modules/native.txt", "camera 5.0.0");
    write("node_modules/expo/package.json", JSON.stringify({ name: "expo", version: "58.0.0", bin: { expo: "bin/cli.js" } }));
    write("node_modules/expo/bin/cli.js", EXPO_CLI);
    write("node_modules/@expo/fingerprint/package.json", JSON.stringify({ name: "@expo/fingerprint", main: "index.js" }));
    write("node_modules/@expo/fingerprint/index.js", FINGERPRINT);
    relay = await phoneRelay();
  });
  afterEach(async () => {
    for (const service of services.splice(0)) {
      await service.expoStop({ all: true, allSlots: true });
      service.dispose();
    }
    relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /**
   * An account whose phones don't compile Expo apps, and whose builds run on a
   * runner. It finds a finished build again as the real server does.
   */
  function account(options: { installsByArtifact?: boolean; buildStatus?: () => string; linkRunsOut?: boolean } = {}) {
    let live: CloudPhoneStart["phone"] | null = null;
    let finished: Record<string, unknown> | null = null;
    const calls: CloudPhoneCallRequest[] = [];
    const starts: Array<Record<string, unknown>> = [];
    const opened: string[] = [];
    const tools: string[] = [];
    let installs = 0;
    const json = (body: unknown, status = 200) => ({ status, type: "application/json", body: Buffer.from(JSON.stringify(body)) });
    const byPhone = { xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: false, lacks: ["expo" as const] };
    const client = {
      account: "account-1",
      async phoneState(): Promise<CloudPhoneState> {
        const toolchains = live ? [byPhone] : [byPhone, { xcode: "27.2", sdk: "iOS 27.2", buildsBeforePhone: true, lacks: [] }];
        return { access: "on", minutes, phone: live, toolchains, ...(options.installsByArtifact === false ? {} : { installsByArtifact: true as const }) };
      },
      async phoneStart(input: Record<string, unknown>): Promise<CloudPhoneStart> {
        starts.push(input);
        const reused = live !== null;
        live ??= { id: "phone-1", state: "ready", device: "iphone", readyAt: Date.now(), queueUntil: null, endReason: null, stopNotice: null, provider: "nomac" };
        return {
          phone: live, reused, token: { token: "phone-token", expiresAt: Date.now() + 3_600_000 }, minutes, apiBase: "https://phone.example/v1", provider: "nomac",
          ...(input.artifact && !reused ? { artifact: { status: "pending" as const, install_id: "1.start", bundle_id: "com.example.demo" } } : {}),
        };
      },
      async phoneStop() {
        live = null;
        return { stopped: true };
      },
      phoneTunnel: async () => ({ url: relay.url, protocol: "nomac.tunnel", token: "ticket" }),
      async phoneCall(input: CloudPhoneCallRequest) {
        calls.push(input);
        const args = input.body as Record<string, unknown>;
        switch (input.action) {
          case "build.lookup": {
            const match = !finished || finished.configuration !== args.configuration || finished.dev_client !== args.dev_client ? null
              : finished.source_fingerprint === args.source_fingerprint ? "source"
                : args.dev_client && args.native_fingerprint && finished.native_fingerprint === args.native_fingerprint ? "native" : null;
            return json(match ? { match, version_id: VERSION, job: JOB, bundle_id: "com.example.demo" } : { match: null });
          }
          case "build.upload_url": return json({ upload_url: "https://uploads.example/put", upload_fields: { key: "k" } });
          case "build.start":
            finished = args;
            return json({ build_job_id: JOB });
          case "build.status": return json({ status: options.buildStatus?.() ?? "success", version_id: VERSION, steps: [] });
          case "build.logs": return json({ events: [], has_more_before: false });
          case "build.cancel": return json({ cancelled: true });
          case "expo_go.resolve": return json({ available: false, sdk_major: 58 });
          case "app.install_artifact":
            installs += 1;
            return json({ status: "pending", install_id: `${args.install_id ? 2 : 1}.${installs}`, bundle_id: options.linkRunsOut ? "com.example.demo" : null });
          case "app.install_status":
            if (options.linkRunsOut) return json(String(args.install_id).startsWith("1.")
              ? { status: "failed", install_id: args.install_id, bundle_id: null, error: "The download failed.", needs_new_link: true }
              : { status: "installed", install_id: args.install_id, bundle_id: null });
            return json({ status: "installed", install_id: args.install_id, bundle_id: "com.example.demo" });
          default: return json({ error: { code: "bad_request", message: `unexpected ${input.action}` } }, 400);
        }
      },
    } as unknown as CloudProvider;
    /** The phone's own API, and the upload of the source. */
    const fetcher = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://uploads.example/")) return new Response(null, { status: 204 });
      if (init?.method === "GET") return Response.json({ session: { state: "ready" } });
      const tool = url.split("/tools/")[1] ?? url;
      const args = JSON.parse(String(init?.body ?? "{}")) as { action?: string; value?: string };
      tools.push(args.action ?? tool);
      if (args.action === "open_url") opened.push(String(args.value));
      return Response.json({ result: { content: [{ type: "text", text: "Done." }], isError: false } });
    }) as unknown as typeof fetch;
    const service = () => {
      const made = createCloudPhoneService({ provider: async () => client, whyNoProvider: async () => null, fetch: fetcher });
      services.push(made);
      return made;
    };
    return { calls, starts, opened, tools, service, count: (action: string) => calls.filter((call) => call.action === action).length, actions: () => calls.map(({ action }) => action) };
  }

  it("compiles once, opens on a phone that can't compile it, and keeps that build for JavaScript changes and other computers", async () => {
    const server = account();
    const phone = server.service();
    // A second app in the repository: the one the preview chose is the one that compiles.
    write("apps/example/package.json", JSON.stringify({ name: "example", dependencies: { expo: "~58.0.0" } }));
    const before = fs.readdirSync(root);
    const packageJson = fs.readFileSync(path.join(root, "package.json"), "utf8");

    const first = await phone.expoPreview({ root });
    expect(first).toMatchObject({ route: "dev-build", bundleId: "com.example.demo", phonePort: relay.phonePort, build: { reused: false } });
    const built = server.calls.find(({ action }) => action === "build.start")!.body as Record<string, string>;
    expect(built).toMatchObject({ expo: true, configuration: "Debug", dev_client: true, source_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), native_fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // The phone is asked for with the finished app, and never as one that compiles.
    expect(server.starts).toEqual([expect.objectContaining({ artifact: { kind: "simulator", versionId: VERSION } })]);
    expect(server.starts[0]).not.toHaveProperty("builds");
    expect(server.tools).not.toContain("app_run");
    // Identity only: no link goes to the server or comes from it.
    expect(JSON.stringify(server.calls.filter(({ action }) => action.startsWith("app.")))).not.toContain("://");

    // The phone reaches Metro through its own port, not this computer's.
    const started = JSON.parse(fs.readFileSync(path.join(root, "node_modules/expo/bin/started.json"), "utf8")) as { argv: string[]; proxy: string };
    const scheme = cloudPhoneDevClientScheme(built.cache_key!);
    expect(started.argv).toEqual(["start", "--port", String(first.metro.port), "--dev-client", "--scheme", scheme]);
    expect(first.metro.port).not.toBe(relay.phonePort);
    expect(started.proxy).toBe(`http://127.0.0.1:${relay.phonePort}`);
    const link = new URL(server.opened[0]!);
    expect(`${link.protocol}//${link.host}`).toBe(`${scheme}://expo-development-client`);
    expect(await (await fetch(link.searchParams.get("url")!)).text()).toBe("bundle");
    // The project is as it was: the dev client is added on the runner alone.
    expect(fs.readdirSync(root)).toEqual(before);
    expect(fs.readFileSync(path.join(root, "package.json"), "utf8")).toBe(packageJson);

    // JavaScript changed: the same build, the same phone, nothing goes up.
    write("App.js", "export default 2;\n");
    expect(await phone.expoPreview({ root })).toMatchObject({ installSkippedSameBuild: true, build: { reused: true }, metro: { reused: true } });
    // Another computer of the account finds it too.
    write("App.js", "export default 3;\n");
    expect(await server.service().expoPreview({ root })).toMatchObject({ build: { reused: true, job: JOB } });
    expect([server.count("build.upload_url"), server.count("build.start")]).toEqual([1, 1]);

    // Native code changed: that build no longer fits.
    write("node_modules/native.txt", "camera 5.1.0");
    write("App.js", "export default 4;\n");
    await server.service().expoPreview({ root });
    expect(server.count("build.start")).toBe(2);
  }, 60_000);

  it("runs a Release build on the phone that is already up, and builds again only for new source or --clean", async () => {
    const server = account();
    const phone = server.service();
    await phone.start({});
    expect((await phone.launch({ root })).failed).toBe(false);
    expect(server.calls.find(({ action }) => action === "build.start")!.body).toMatchObject({ expo: true, native_fingerprint: expect.any(String) });
    expect(server.calls.find(({ action }) => action === "app.install_artifact")).toMatchObject({ phoneId: "phone-1", body: { artifact: { kind: "simulator", versionId: VERSION } } });
    expect(server.starts).toHaveLength(1);
    expect(server.tools).not.toContain("app_run");

    await server.service().launch({ root });
    expect(server.count("build.start")).toBe(1);
    // JavaScript is inside a Release build, so the same native code is not enough.
    write("App.js", "export default 2;\n");
    await phone.launch({ root });
    expect(server.count("build.start")).toBe(2);
    const lookups = server.count("build.lookup");
    await phone.launch({ root, clean: true });
    expect([server.count("build.start"), server.count("build.lookup")]).toEqual([3, lookups]);
  }, 60_000);

  it("starts no paid build for a launch with --env while a phone that can't take it runs", async () => {
    const server = account();
    const phone = server.service();
    await phone.start({});
    await phone.launch({ root, env: "MODE=demo" }).catch(() => undefined);
    expect([server.count("build.start"), server.count("app.install_artifact")]).toEqual([0, 0]);
  }, 30_000);

  it("asks once for a new link when the first ran out, and launches the app it knows", async () => {
    const server = account({ linkRunsOut: true });
    const phone = server.service();
    await phone.start({});
    expect((await phone.launch({ root })).failed).toBe(false);
    expect(server.calls.filter(({ action }) => action === "app.install_artifact").map(({ body }) => (body as { install_id?: string }).install_id)).toEqual([undefined, "1.1"]);
    expect(server.tools).toContain("launch");
  }, 30_000);

  it("runs none of the project's code here and sends nothing when the person declines the build", async () => {
    const server = account();
    const service = server.service();
    const no = async (): Promise<never> => { throw new Error("declined"); };
    await expect(service.withStartApproval(no, () => service.launch({ root }))).rejects.toThrow("declined");
    expect(fs.existsSync(path.join(root, "node_modules/ran.txt"))).toBe(false);
    expect([server.count("build.upload_url"), server.count("build.start"), server.starts.length]).toEqual([0, 0, 0]);
  }, 30_000);

  it("spends nothing on an app it can't preview: a committed ios/ without a dev client, --expo-go, or an older server", async () => {
    const server = account();
    await expect(server.service().expoPreview({ root, mode: "expo-go" })).rejects.toMatchObject({ code: "expo_needs_build" });
    const older = account({ installsByArtifact: false });
    await expect(older.service().expoPreview({ root })).rejects.toMatchObject({ code: "expo_needs_build", message: expect.stringContaining("--configuration Release") });
    // What goes up counts, not what .gitignore says: a tracked ios/ goes up all the same.
    write("ios/Demo.xcodeproj/project.pbxproj", "// !$*UTF8*$!\n{}\n");
    write(".gitignore", "node_modules\n/ios\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "-f", "ios"], { cwd: root });
    await expect(server.service().expoPreview({ root, mode: "build" })).rejects.toMatchObject({ code: "expo_dev_client_missing", message: expect.stringContaining("--configuration Release") });
    expect([...server.calls, ...server.starts, ...older.calls, ...older.starts]).toEqual([]);
  }, 30_000);

  it("takes this machine's Expo Go when the server has none, with no build", async () => {
    write("package.json", JSON.stringify({ name: "demo", dependencies: { expo: "~58.0.0" } }));
    const server = account();
    await expect(server.service().expoPreview({ root })).rejects.toThrow("this machine's own Expo Go");
    expect(server.actions()).toEqual(["expo_go.resolve"]);
    expect(server.starts).toEqual([]);
  }, 30_000);

  it("a stop while the app compiles cancels the build and starts no phone, and a preview after it runs on its own", async () => {
    const stopped: Array<Promise<unknown>> = [];
    let next: ReturnType<typeof phone.expoPreview> | null = null;
    const server = account({ buildStatus: () => {
      if (next) return "success";
      stopped.push(phone.expoStop({ root }));
      next = phone.expoPreview({ root });
      return "running";
    } });
    const phone = server.service();
    await expect(phone.expoPreview({ root })).rejects.toMatchObject({ code: "phone_stopped" });
    await Promise.all(stopped);
    expect(server.count("build.cancel")).toBe(1);
    expect(server.starts).toEqual([]);
    expect(await next!).toMatchObject({ route: "dev-build" });
  }, 30_000);
});
