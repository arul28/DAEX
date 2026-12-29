// cd apps/ade-cli && ./node_modules/.bin/vite-node ../../scripts/perf/web/web-attachment-upload.bench.mts -- [--rtt 40,80,150] [--up 2.5] [--runs 5] [--sizes 16,120,512,513,4096] [--faults] [--compete] [--host current|old] [--json <file>]
//
// What attaching a file costs in DAEX Web, through the REAL stack on both ends:
// createAdeWebAdapter -> stageBrowserAttachment -> CommandCaller -> AdeSyncClient
// -> SyncConnection (its own deflate and framing) -> a socket with injected
// latency and an upstream bandwidth cap -> the production createSyncHostService
// writing into a throwaway project. Nothing leaves this computer: fetch throws,
// and the database, secrets and ADE_HOME live in one temp folder removed at the end.
//
// Per file: wall time, attachment commands sent, upstream wire bytes, and
// whether the stored bytes, extension, type and size match the source.
// On macOS and Linux every stored file must have mode 0600.
// --faults: a lost reply (with its socket, or with the socket alive and the wait
// cut to 700 ms), cancels, and a disconnect. Every case has its own browser
// connection and one shared host process, and asserts its outcome, the commands
// sent, the distinct command ids and the files left on the host. An abort is
// best effort, so it is counted apart; so is a `.part`, the start of an
// unfinished chunked upload that the host removes at a later upload.
// --compete: what an upload does to the other commands on its socket. A diff save
// and a chat interrupt go out right behind every chunk, on a slow uplink and on
// one that also stalls. Speed, stall and reply timers all run 10 times faster
// than the case names say. Fails when a save times out: the host still applies
// it later, after the page has said it failed.
// Exits 1 when any upload, fault or competing command is not what it should be.
// Every size runs twice: "current host", and "old host", which lists the chunk
// actions and chat.saveTempAttachment but lacks private save and offset support.
//
// Not modelled: the relay's own hops, a real browser's main thread, composer UI.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync, crc32 } from "node:zlib";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const at = argv.indexOf(name);
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1]! : fallback;
};
const rtts = flag("--rtt", "40,80,150").split(",").map(Number);
const upMBps = Number(flag("--up", "2.5")); // 0 = unlimited
const runs = Math.max(1, Number(flag("--runs", "5")));
const sizesKiB = flag("--sizes", "16,120,512,513,4096").split(",").map(Number);
const jsonFile = flag("--json", "");
const onlyHost = flag("--host", "");

for (const key of Object.keys(process.env)) if (/^(ADE|DAEX)_/.test(key)) delete process.env[key];
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "web-attachment-upload-"));
process.env.ADE_HOME = path.join(scratch, "home");
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
globalThis.fetch = (async () => { throw new Error("The bench has no network."); }) as typeof fetch;

const { startMeasurementSyncHost } = await import("../../../apps/ade-cli/src/test/phoneWireHarness");
const { createAdeWebAdapter } = await import("../../../apps/desktop/src/renderer/webclient/adapter/index");
const { AdeSyncClient, MemoryStorage } = await import("../../../apps/desktop/src/renderer/webclient/sync/index");

const PROJECT_ID = "bench-project";
const projectRoot = path.join(scratch, "project");
fs.mkdirSync(path.join(projectRoot, ".ade"), { recursive: true });
const SAVE_PRIVATE = "chat.savePrivateTempAttachment";
/** `DEFAULT_REQUEST_TIMEOUT_MS` in webclient/sync/client.ts. */
const CLIENT_REPLY_TIMEOUT_MS = 65_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A one-pixel PNG padded to exactly `bytes` with an incompressible private ancillary chunk. */
function png(bytes: number): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const fixed = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, 1, 2, 3]))),
  ];
  const end = chunk("IEND", Buffer.alloc(0));
  const used = fixed.reduce((sum, part) => sum + part.length, end.length);
  const whole = Buffer.concat([...fixed, chunk("prVt", randomBytes(bytes - used - 12)), end]);
  if (whole.length !== bytes) throw new Error(`fixture is ${whole.length}, not ${bytes}`);
  return new Uint8Array(whole);
}

type Sent = { action: string; commandId: string };
const link = {
  rttMs: 0,
  upMBps,
  /** Divides every reply timer, so a slow link can be measured in less time. */
  timeScale: 1,
  upFreeAt: 0,
  wireBytes: 0,
  sockets: 0,
  sent: [] as Sent[],
  /** Command id -> action, for the upload commands of this case. */
  actions: new Map<string, string>(),
  loseReplyOf: null as Set<string> | null,
  dropSocket: true,
  timeoutMs: undefined as number | undefined,
  onSent: null as ((action: string) => void) | null,
};

/** The browser's socket with latency both ways and one upstream pipe. */
class ShapedSocket {
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readyState = 0;
  private readonly inner: WebSocket;
  private lostRequestId: string | null = null;

  constructor(url: string) {
    link.sockets += 1;
    this.inner = new WebSocket(url);
    this.inner.onopen = () => setTimeout(() => {
      this.readyState = 1;
      this.onopen?.({} as Event);
    }, link.rttMs);
    this.inner.onmessage = (event) => {
      const data = String(event.data);
      const frame = JSON.parse(data) as { type: string; requestId?: string | null };
      if (this.lostRequestId && frame.requestId === this.lostRequestId) {
        // The host stored the file; its answer dies with the connection.
        if (frame.type === "command_result") link.dropSocket ? this.drop() : (this.lostRequestId = null);
        return;
      }
      setTimeout(() => { if (this.readyState === 1) this.onmessage?.({ data } as MessageEvent<string>); }, link.rttMs / 2);
    };
    this.inner.onclose = (event) => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.({ code: event.code, reason: event.reason } as CloseEvent);
    };
    this.inner.onerror = () => this.onerror?.({} as Event);
  }

  private drop(): void {
    this.lostRequestId = null;
    this.readyState = 3;
    this.inner.close();
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }

  send(data: string): void {
    const frame = JSON.parse(data) as { type: string; requestId?: string; payload?: { index?: number } };
    const commandId = String(frame.requestId);
    const action = link.actions.get(commandId);
    if (action) {
      link.wireBytes += Buffer.byteLength(data);
      // A command over the frame limit leaves as several chunks with its id.
      if (frame.type !== "envelope_chunk" || frame.payload?.index === 0) {
        link.sent.push({ action, commandId });
        link.onSent?.(action);
        if (link.loseReplyOf?.has(action)) {
          link.loseReplyOf = null;
          this.lostRequestId = commandId;
        }
      }
    }
    const now = performance.now();
    link.upFreeAt = Math.max(now, link.upFreeAt) + (link.upMBps > 0 ? data.length / (link.upMBps * 1024 * 1024) * 1000 : 0);
    setTimeout(() => { if (this.inner.readyState === 1) this.inner.send(data); }, link.upFreeAt - now + link.rttMs / 2);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.inner.close(code === 1000 ? 1000 : 4000, reason);
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

async function pair(url: string, pin: string): Promise<{ secret: string; deviceId: string }> {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const peer = { deviceId: "bench-browser", deviceName: "bench", platform: "macOS", deviceType: "browser", siteId: "b".repeat(32), dbVersion: 0 };
  const answer = new Promise<{ ok: boolean; secret: string; deviceId?: string }>((resolve) => {
    socket.onmessage = (event) => {
      const frame = JSON.parse(String(event.data));
      if (frame.type === "pairing_result") resolve(typeof frame.payload === "string" ? JSON.parse(frame.payload) : frame.payload);
    };
  });
  socket.send(JSON.stringify({ version: 1, type: "pairing_request", requestId: "pair", compression: "none", payloadEncoding: "json", payload: { code: pin, peer } }));
  const result = await answer;
  socket.close();
  if (!result.ok) throw new Error(`pairing failed: ${JSON.stringify(result)}`);
  return { secret: result.secret, deviceId: result.deviceId ?? peer.deviceId };
}

/** What the host has written for `files.writeTextAtomic`, by path. */
const savedText = new Set<string>();
const host = await startMeasurementSyncHost({
  projectRoot, projectId: PROJECT_ID, secretsDir: path.join(scratch, "secrets"),
  fileService: { writeTextAtomic: ({ relPath }: { relPath: string }) => { savedText.add(relPath); } },
});
const url = `ws://127.0.0.1:${host.port}`;
const identity = await pair(url, host.pin);
const hostDeviceId = await new Promise<string>((resolve, reject) => {
  const probe = new WebSocket(url);
  probe.onopen = () => probe.send(JSON.stringify({
    version: 1, type: "hello", requestId: "probe", compression: "none", payloadEncoding: "json",
    payload: {
      peer: { deviceId: identity.deviceId, deviceName: "bench", platform: "macOS", deviceType: "browser", siteId: "b".repeat(32), dbVersion: 0 },
      auth: { kind: "paired", deviceId: identity.deviceId, secret: identity.secret },
    },
  }));
  probe.onmessage = (event) => {
    const frame = JSON.parse(String(event.data));
    if (frame.type === "hello_error") reject(new Error(String(event.data).slice(0, 300)));
    if (frame.type !== "hello_ok") return;
    probe.close();
    const payload = typeof frame.payload === "string" ? null : frame.payload;
    payload ? resolve(payload.brain.deviceId) : reject(new Error("hello_ok came compressed"));
  };
  probe.onerror = () => reject(new Error("probe failed"));
});

async function openWeb() {
  const storage = new MemoryStorage();
  await storage.put("meta", "machineTrustResetVersion", 1);
  await storage.put("environments", "env-1", {
    envId: "env-1", machineName: "bench", hostDeviceId, addressCandidates: [], explicitWssEndpoints: ["wss://bench.invalid"], // never dialed: the socket factory opens `url`
    port: 0, pairedDeviceId: identity.deviceId, secret: identity.secret, dpopKeys: {}, dpopPublicKeyX963: null,
    siteId: "b".repeat(32), localDeviceId: identity.deviceId, localDeviceName: "bench",
    createdAt: "2026-12-01T00:00:00.000Z", activeProjectId: PROJECT_ID,
  } as never);
  const client = new AdeSyncClient({ storage, document: null, socketFactory: () => new ShapedSocket(url) as never });
  const send = client.sendCommand.bind(client);
  client.sendCommand = ((action, args, opts) => {
    const commandId = opts?.commandId ?? randomUUID();
    if (/Temp(File)?Attachment/.test(action)) link.actions.set(commandId, action);
    return send(action, args, { ...opts, commandId, ...(link.timeoutMs ? { timeoutMs: link.timeoutMs } : {}), ...(link.timeScale > 1 ? { timeoutMs: (opts?.timeoutMs ?? CLIENT_REPLY_TIMEOUT_MS) / link.timeScale } : {}) });
  }) as typeof client.sendCommand;
  await client.connect("env-1");
  const adapter = createAdeWebAdapter(client);
  adapter.bindProject({ rootPath: projectRoot, displayName: "bench", baseRef: "main" }, PROJECT_ID);
  await sleep(300);
  return { client, adapter };
}

const pin = {
  kind: "remote", key: `remote:env-1:${PROJECT_ID}`, targetId: "env-1", runtimeName: "bench",
  projectId: PROJECT_ID, rootPath: projectRoot, displayName: "bench",
} as const;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function stored(): string[] {
  for (const folder of [".daex", ".ade"]) {
    const dir = path.join(projectRoot, folder, "attachments");
    if (fs.existsSync(dir)) return fs.readdirSync(dir).map((name) => path.join(dir, name));
  }
  return [];
}
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
const count = (list: Sent[]) => Object.entries(list.reduce<Record<string, number>>((all, { action }) => {
  const name = action.replace(/^chat\./, "").replace(/Temp(File)?Attachment/, "");
  return { ...all, [name]: (all[name] ?? 0) + 1 };
}, {})).map(([name, n]) => (n > 1 ? `${name}x${n}` : name)).join("+");
const reset = () => { link.wireBytes = 0; link.sent = []; link.actions.clear(); link.loseReplyOf = null; link.onSent = null; link.dropSocket = true; link.timeoutMs = undefined; };

const rows: Record<string, unknown>[] = [];
const failures: string[] = [];
const output = (row: Record<string, unknown>, ok: boolean) => {
  rows.push({ ...row, ok });
  console.log(JSON.stringify({ ...row, ok }));
  if (!ok) failures.push([row.case, row.host].join(", "));
};
type Web = Awaited<ReturnType<typeof openWeb>>;
const asOldHost = ({ client }: Web) => {
  const real = client.getCommandDescriptors.bind(client);
  const all = real();
  const hidden = all.filter(({ action }) => action !== SAVE_PRIVATE);
  if (hidden.length !== all.length - 1 || !hidden.some(({ action }) => action === "chat.saveTempAttachment")) {
    throw new Error("The host must list both save actions.");
  }
  client.getCommandDescriptors = () => real().filter(({ action }) => action !== SAVE_PRIVATE);
  const send = client.sendCommand.bind(client);
  client.sendCommand = async (action, args, options) => {
    const result = await send(action, args, options);
    if (action !== "chat.beginTempFileAttachment") return result;
    const legacy = { ...result as Record<string, unknown> };
    delete legacy.maxInFlightChunks;
    return legacy;
  };
};
const stage = (web: Web, bytes: Uint8Array<ArrayBuffer>, filename: string, extra: object = {}, to: object = pin) =>
  web.adapter.ade.agentChat.stageBrowserAttachment!({ file: new File([bytes], filename, { type: "image/png" }), filename, ...extra }, to as typeof pin);
type Stored = { path: string; mimeType: string; byteLength: number };
/** The right bytes, size and file mode, whatever the file is called. */
const intactFile = (result: Stored, bytes: Uint8Array) =>
  sha(fs.readFileSync(result.path)) === sha(bytes) && result.byteLength === bytes.length
  && (process.platform === "win32" || (fs.statSync(result.path).mode & 0o777) === 0o600);
const matches = (result: Stored, bytes: Uint8Array) =>
  intactFile(result, bytes) && result.mimeType === "image/png" && path.extname(result.path) === ".png";
const closeWeb = ({ adapter, client }: Web) => { adapter.dispose(); client.disconnect(); };
const HOSTS = (["current host", "old host"] as const).filter((name) => name.startsWith(onlyHost));
const SAVE = { "current host": SAVE_PRIVATE, "old host": "chat.finishTempFileAttachment" } as const;

try {
  for (const hostKind of HOSTS) {
    const web = await openWeb();
    if (hostKind === "old host") asOldHost(web);
    await stage(web, png(1024), "warm.png");
    for (const rttMs of rtts) for (const kib of sizesKiB) {
      link.rttMs = rttMs;
      const ms: number[] = [];
      let intact = true;
      // A current host takes a small image whole, and a larger file two 256 KiB chunks at a time.
      const requests = hostKind === "old host" ? 2 + Math.ceil(kib / 512) : kib <= 512 ? 1 : 2 + Math.ceil(kib / 256);
      let requestsAsExpected = true;
      for (let run = 0; run < runs; run += 1) {
        const bytes = png(kib * 1024);
        reset();
        const started = performance.now();
        const result = await stage(web, bytes, "Screenshot.PNG");
        ms.push(performance.now() - started);
        intact &&= matches(result, bytes);
        requestsAsExpected &&= link.sent.length === requests;
      }
      output({ case: "upload", host: hostKind, rttMs, upMBps, KiB: kib, medianMs: Math.round(median(ms)), maxMs: Math.round(Math.max(...ms)), requests: link.sent.length, commands: count(link.sent), wireKiB: Math.round(link.wireBytes / 1024), intact }, intact && requestsAsExpected);
    }
    closeWeb(web);
  }

  if (argv.includes("--compete")) {
    const timeScale = 10;
    const cases = [
      { name: "12 KiB/s uplink", KiBps: 12, stallMs: 0 },
      { name: "24 KiB/s uplink, 30 s stall", KiBps: 24, stallMs: 30_000 },
    ];
    for (const hostKind of HOSTS) for (const { name, KiBps, stallMs } of cases) {
      reset();
      link.rttMs = 80;
      const web = await openWeb();
      if (hostKind === "old host") asOldHost(web);
      reset();
      link.upMBps = KiBps * timeScale / 1024;
      link.timeScale = timeScale;
      const saves: Array<{ path: string; ms: number; failed: boolean }> = [];
      const interrupts: number[] = [];
      const pending: Promise<unknown>[] = [];
      let appends = 0;
      link.onSent = (action) => {
        if (action !== "chat.appendTempFileAttachmentChunk") return;
        appends += 1;
        if (appends === 1) link.upFreeAt = Math.max(performance.now(), link.upFreeAt) + stallMs / timeScale;
        const file = `${hostKind}-${KiBps}-${appends}.txt`;
        setTimeout(() => {
          const started = performance.now();
          const took = () => performance.now() - started;
          pending.push(
            web.client.sendCommand("files.writeTextAtomic", { laneId: "bench", path: file, text: "x" }, { projectId: PROJECT_ID })
              .then(() => saves.push({ path: file, ms: took(), failed: false }), () => saves.push({ path: file, ms: took(), failed: true })),
            // No such chat here: the answer is an error, and only its delay counts.
            web.client.sendCommand("chat.interrupt", { sessionId: "none" }, { projectId: PROJECT_ID })
              .then(() => undefined, () => undefined).then(() => interrupts.push(took())),
          );
        }, 0);
      };
      const bytes = png(1536 * 1024);
      const outcome = await stage(web, bytes, "compete.png").then((result) => (matches(result, bytes) ? "stored intact" : "stored wrong"), (error: Error) => `rejected: ${error.message}`);
      await Promise.all(pending);
      await sleep(Math.max(0, link.upFreeAt - performance.now()) + 500); // what still waits in the pipe reaches the host
      const failed = saves.filter((save) => save.failed);
      const seconds = (values: number[]) => Math.round(Math.max(...values) * timeScale / 100) / 10;
      output({
        case: `compete: ${name}`, host: hostKind, outcome, commands: count(link.sent), saves: saves.length,
        savesTimedOut: failed.length, savesTimedOutThenApplied: failed.filter((save) => savedText.has(save.path)).length,
        slowestSaveSec: seconds(saves.map(({ ms }) => ms)), slowestInterruptSec: seconds(interrupts),
      }, outcome === "stored intact" && failed.length === 0 && saves.length === appends);
      closeWeb(web);
      link.upMBps = upMBps;
      link.timeScale = 1;
    }
  }

  if (argv.includes("--faults")) {
    link.rttMs = 80;
    const bytes = png(120 * 1024);
    type Page = { cancelled: boolean; web: Web };
    type Expected = { outcome: RegExp; commands: string; ids: number; files: number };
    const fault = async (host: keyof typeof SAVE, name: string, arm: (page: Page) => void, expected: Expected, canRetry = true, upload: { filename?: string; bytes?: Uint8Array<ArrayBuffer>; to?: object } = {}) => {
      reset();
      const web = await openWeb();
      if (host === "old host") asOldHost(web);
      reset();
      const before = new Set(stored());
      const socketsBefore = link.sockets;
      const page: Page = { cancelled: false, web };
      const sent = upload.bytes ?? bytes;
      arm(page);
      const started = performance.now();
      const outcome = await stage(web, sent, upload.filename ?? "fault.png", {
        cancelled: () => page.cancelled,
        // As the composer does: no while its computer reads offline.
        ...(canRetry ? { canRetry: () => !page.cancelled && web.client.getStatus().readiness === "ready" } : {}),
      }, upload.to).then((result) => (!intactFile(result, sent) ? "stored damaged" : matches(result, sent) ? "stored intact" : `stored as ${path.extname(result.path) || "no extension"}, ${result.mimeType}`), (error: Error) => `rejected: ${error.message}`);
      const ms = Math.round(performance.now() - started);
      await sleep(500); // a late or second save would land by now
      const uploads = link.sent.filter(({ action }) => action !== "chat.abortTempFileAttachment");
      const left = stored().filter((file) => !before.has(file));
      const files = left.filter((file) => !file.endsWith(".part"));
      const row = { case: name, host, ms, outcome, requests: uploads.length, commands: count(uploads), commandIds: new Set(uploads.map(({ commandId }) => commandId)).size, aborts: link.sent.length - uploads.length, redials: link.sockets - socketsBefore, filesLeftOnHost: files.length, partsLeft: left.length - files.length };
      output(row, expected.outcome.test(outcome) && row.commands === expected.commands && row.commandIds === expected.ids && row.filesLeftOnHost === expected.files);
      closeWeb(web);
    };
    const saved = /^stored intact$/;
    const refused = /^rejected: /;
    for (const host of HOSTS) {
      const current = host === "current host";
      const lose = () => { link.loseReplyOf = new Set([SAVE[host]]); };
      /** Commands of a clean upload, or of one whose last command went out twice. */
      const once = { commands: current ? "savePrivate" : "begin+appendChunk+finish", ids: current ? 1 : 3 };
      const again = { commands: current ? "savePrivatex2" : "begin+appendChunk+finishx2", ids: current ? 1 : 4 };
      await fault(host, "reply lost, socket alive", () => { lose(); link.dropSocket = false; link.timeoutMs = 700; }, { outcome: saved, ...again, files: 1 });
      await fault(host, "reply and socket lost", lose, { outcome: saved, ...again, files: 1 });
      await fault(host, "reply and socket lost, no retry allowed", lose, { outcome: refused, ...once, files: 1 }, false);
      await fault(host, "reply and socket lost, cancelled while waiting", (page) => { lose(); link.onSent = (action) => { if (action === SAVE[host]) setTimeout(() => { page.cancelled = true; }, 600); }; }, { outcome: refused, ...once, files: 1 });
      await fault(host, "reply and socket lost, then disconnected and connected again", ({ web }) => { lose(); link.onSent = (action) => { if (action === SAVE[host]) setTimeout(() => { web.client.disconnect(); void web.client.connect("env-1"); }, 600); }; }, { outcome: refused, ...once, files: 1 });
      await fault(host, "cancelled during the last command", (page) => { link.onSent = (action) => { if (action === SAVE[host]) page.cancelled = true; }; }, { outcome: refused, ...once, files: 1 });
      await fault(host, "cancelled before anything is sent", (page) => { page.cancelled = true; }, { outcome: refused, commands: "", ids: 0, files: 0 });
      await fault(host, "named only .png", () => {}, { outcome: /^stored as no extension, application\/octet-stream$/, commands: "begin+appendChunk+finish", ids: 3, files: 1 }, true, { filename: ".png" });
      await fault(host, "pin names another project", () => {}, { outcome: refused, commands: "", ids: 0, files: 0 }, true, { to: { ...pin, projectId: "other" } });
    }
    await fault("old host", "chunk reply and socket lost", () => { link.loseReplyOf = new Set(["chat.appendTempFileAttachmentChunk"]); }, { outcome: saved, commands: "beginx2+appendChunkx2+finish", ids: 5, files: 1 });
    await fault("current host", "text named .png", () => {}, { outcome: refused, commands: "begin+appendChunk+finish", ids: 3, files: 0 }, true, { bytes: new TextEncoder().encode("not a picture at all"), filename: "fake.png" });
  }
} finally {
  await host.dispose();
  if (jsonFile) fs.writeFileSync(jsonFile, `${JSON.stringify(rows, null, 2)}\n`);
}
console.log(failures.length ? `FAILED: ${failures.join("; ")}` : "All cases as expected.");
process.exit(failures.length ? 1 : 0);
