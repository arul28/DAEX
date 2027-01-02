import dc from "node:diagnostics_channel";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import * as Sentry from "@sentry/node";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DB_COMPAT_LEVEL } from "../../../desktop/src/shared/releaseCompat";
import { connectSentry, type SentryApi } from "../../../desktop/src/shared/sentry/capture";
import { ReleaseAssetDownloadError } from "../lib/releaseAssets";
import { createBrainQuietAutoUpdater } from "../services/runtime/brainQuietAutoUpdater";
import { reportBrainFailure, startBrainFailureReporting } from "./brainFailures";
import { buildBrainSentryInitOptions } from "./initBrain";

type CapturedEnvelope = [Record<string, unknown>, Array<[Record<string, unknown>, Record<string, unknown>]>];

const capturedEnvelopes: CapturedEnvelope[] = [];
const tokenCanary = ["ghp_", "CONTRACTBRAINSECRET01234567890123456789"].join("");

function capturedEvents() {
  return capturedEnvelopes.flatMap(([, items]) =>
    items.filter(([header]) => header.type === "event").map(([, payload]) => payload),
  );
}

let priorUncaughtExceptionListeners: Set<(...args: unknown[]) => void>;
let priorUnhandledRejectionListeners: Set<(...args: unknown[]) => void>;

describe("brain Sentry privacy contract", () => {
  beforeAll(() => {
    priorUncaughtExceptionListeners = new Set(
      process.listeners("uncaughtException") as Array<(...args: unknown[]) => void>,
    );
    priorUnhandledRejectionListeners = new Set(
      process.listeners("unhandledRejection") as Array<(...args: unknown[]) => void>,
    );

    const options = buildBrainSentryInitOptions({
      env: {},
      packaged: true,
      version: "1.0.0-test",
    });
    Sentry.init({
      ...options,
      dsn: "https://00000000000000000000000000000000@o0.ingest.invalid/0",
      transport: () => ({
        send: async (envelope) => {
          capturedEnvelopes.push(envelope as unknown as CapturedEnvelope);
          return { statusCode: 200 };
        },
        flush: async () => true,
      }),
      tracesSampler: () => 1.0,
    });
  });

  beforeEach(() => {
    capturedEnvelopes.length = 0;
  });

  afterAll(async () => {
    await Sentry.close(2000);
    for (const listener of process.listeners("uncaughtException") as Array<(...args: unknown[]) => void>) {
      if (!priorUncaughtExceptionListeners.has(listener)) {
        process.removeListener("uncaughtException", listener);
      }
    }
    for (const listener of process.listeners("unhandledRejection") as Array<(...args: unknown[]) => void>) {
      if (!priorUnhandledRejectionListeners.has(listener)) {
        process.removeListener("unhandledRejection", listener);
      }
    }
  });

  it("excludes LocalVariables and MCP integrations, disables MCP data collection, and preserves core integrations", () => {
    const client = Sentry.getClient();
    expect(client).toBeDefined();
    const names = client!.getIntegrationNames();
    expect(names.some((name) => /^LocalVariables/i.test(name))).toBe(false);
    expect(names.some((name) => /mcp/i.test(name))).toBe(false);
    expect(names).toEqual(expect.arrayContaining([
      "Http",
      "NodeFetch",
      "OnUncaughtException",
      "OnUnhandledRejection",
    ]));
    expect(client!.getDataCollectionOptions().mcp).toEqual({ inputs: false, outputs: false });
  });

  it("does not subscribe to MCP constructor channels, inject trace metadata into server notifications, or capture MCP spans or tool errors", async () => {
    // Load through Node's native CJS loader rather than Vitest's Vite transform
    // so `@sentry/server-runtime-injection` actually hooks `@modelcontextprotocol/sdk`
    // the same way the packaged CJS brain runtime does.
    const nodeRequire = createRequire(import.meta.url);
    const { McpServer } = nodeRequire("@modelcontextprotocol/sdk/server/mcp.js") as typeof import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = nodeRequire("@modelcontextprotocol/sdk/client/index.js") as typeof import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = nodeRequire("@modelcontextprotocol/sdk/inMemory.js") as typeof import("@modelcontextprotocol/sdk/inMemory.js");

    const v1Channel = dc.tracingChannel("orchestrion:@modelcontextprotocol/sdk:mcpServerConstructor");
    const v2Channel = dc.tracingChannel("orchestrion:@modelcontextprotocol/server:mcpServerConstructor");
    expect(v1Channel.end.hasSubscribers).toBe(false);
    expect(v2Channel.end.hasSubscribers).toBe(false);

    const server = new McpServer(
      { name: "daex-contract-mcp", version: "1.0.0" },
      { capabilities: { logging: {} } },
    );
    const inCanary = ["CANARY_MCP_ARG_", "PRIVATE_USER_PROMPT"].join("");
    const outCanary = ["CANARY_MCP_OUT_", "PRIVATE_TOOL_RESULT"].join("");
    const errCanary = ["CANARY_MCP_ERR_", "UNEXPECTED_TOOL_THROW"].join("");
    const deliveredNotifications: Array<{ method?: string; params?: { _meta?: Record<string, unknown>; data?: unknown } }> = [];

    server.tool("contract_echo", { text: z.string() }, async ({ text }) => {
      await server.sendLoggingMessage({ level: "info", data: "contract-notify" });
      return { content: [{ type: "text", text: `${outCanary}:${text}` }] };
    });
    server.tool("contract_throw", { text: z.string() }, async ({ text }) => {
      throw new Error(`${errCanary}:${text}`);
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "daex-contract-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await mcpClient.connect(clientTransport);

    // Observe the raw JSON-RPC notification delivered to the client transport.
    const originalOnMessage = clientTransport.onmessage;
    clientTransport.onmessage = (message, extra) => {
      const candidate = message as { method?: string; params?: { _meta?: Record<string, unknown>; data?: unknown } };
      if (candidate.method === "notifications/message") {
        deliveredNotifications.push(candidate);
      }
      originalOnMessage?.(message, extra);
    };

    const okResult = await mcpClient.callTool({ name: "contract_echo", arguments: { text: inCanary } });
    const errResult = await mcpClient.callTool({ name: "contract_throw", arguments: { text: inCanary } });
    await mcpClient.close();
    await server.close();

    await Sentry.flush(2000);

    expect((okResult as { content?: Array<{ text?: string }> }).content?.[0]?.text).toContain(outCanary);
    expect((errResult as { isError?: boolean }).isError).toBe(true);
    expect(deliveredNotifications).toHaveLength(1);
    expect(deliveredNotifications[0]?.params?.data).toBe("contract-notify");
    expect(deliveredNotifications[0]?.params?._meta?.["sentry-trace"]).toBeUndefined();
    expect(deliveredNotifications[0]?.params?._meta?.baggage).toBeUndefined();

    const serialized = JSON.stringify(capturedEnvelopes);
    expect(serialized).not.toContain("contract_echo");
    expect(serialized).not.toContain("contract_throw");
    expect(serialized).not.toContain("mcp.server");
    expect(serialized).not.toContain(inCanary);
    expect(serialized).not.toContain(outCanary);
    expect(serialized).not.toContain(errCanary);
  });

  const url = "https://example.invalid/asset";
  it.each([
    ["tar_ownership", new Error(`tar: ./node_modules/${"a".repeat(210)}: Cannot change ownership to uid 1001, gid 1002: Operation not permitted`)],
    ["download", new ReleaseAssetDownloadError(`Download failed with HTTP 503: ${url}`, { url, statusCode: 503 })],
    ["unknown", new Error(`staging failed token=${tokenCanary}`)],
  ] as const)("sends one scrubbed quiet update warning grouped by %s", async (cause, failure) => {
    const updater = createBrainQuietAutoUpdater({
      currentVersion: "1.2.150",
      env: { ADE_HOME: process.env.ADE_HOME, ADE_DESKTOP_USER_DATA_PATH: process.env.ADE_HOME },
      fastLayer: null,
      quietGraceMs: 0,
      readAutomaticInstallEnabled: () => true,
      readUpdateInstallMode: () => ({ updateInstallMode: "automatic" }),
      isDesktopAppOpen: async () => false,
      readActivity: async () => ({ idle: true }),
      readUpdateStatus: () => null,
      fetchGithubManifestImpl: async () => ({
        version: "1.2.151", tag: "v1.2.151", track: "stable", dbCompat: DB_COMPAT_LEVEL,
      }),
      applyUpdate: async () => { throw failure; },
    });
    connectSentry(Sentry);
    try {
      expect((await updater.checkNow()).status).toBe("waiting_quiet");
      expect((await updater.checkNow()).status).toBe("failed");
      await Sentry.flush(2000);
    } finally {
      updater.stop();
      connectSentry(null as unknown as SentryApi);
    }

    const events = capturedEvents();
    expect(events).toMatchObject([{
      level: "warning",
      tags: { area: "auto_update", step: "brain_quiet_auto_update" },
      exception: { values: [{ mechanism: { type: "ade", handled: true } }] },
      fingerprint: ["auto_update", "brain_quiet_auto_update_threw", cause],
    }]);
    expect(JSON.stringify(events)).not.toContain(tokenCanary);
  });

  it("isolates fatal module diagnostics and keeps one budget across targets and startup steps", async () => {
    const cases = [
      ["MODULE_NOT_FOUND", "Cannot find module 'zod/private-subpath'\nRequire stack:\n- /private-dir/ws", "zod"],
      ["ERR_MODULE_NOT_FOUND", 'Cannot find package "ws" imported from /private-dir/zod', "ws"],
      ["MODULE_NOT_FOUND", "Cannot find module 'ws-private-addon'\nRequire stack:\n- /private-dir/ws", "other_package"],
      ["MODULE_NOT_FOUND", "Cannot find module 'C:\\private-dir\\node_modules\\ws'", "absolute_file"],
      ["ERR_MODULE_NOT_FOUND", "Cannot find module './private-chunk' imported from /private-dir/ws", "relative_file"],
      ["MODULE_NOT_FOUND", "Cannot find module '..'", "relative_file"],
      ["MODULE_NOT_FOUND", "Cannot find module 'private-addon.node'", "other_package"],
      ["MODULE_NOT_FOUND", "Cannot find module './private-addon.node'", "native"],
      ["ERR_DLOPEN_FAILED", "private-dir/addon.node", "native"],
      ["MODULE_NOT_FOUND", "private-error\nCannot find module 'ws'", "unknown"],
    ];
    const now = Date.now;
    let offset = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
    connectSentry(Sentry);
    try {
      startBrainFailureReporting();
      for (const [code, message, target] of cases) {
        capturedEnvelopes.length = 0;
        await Sentry.withScope(async (scope) => {
          scope.setUser({ id: "private-user" });
          scope.addAttachment({ filename: "private-attachment", data: "private-body" });
          const error = new Error(message, { cause: new Error("Cannot find module 'koffi'") });
          reportBrainFailure("serve", Object.assign(error, { code }), undefined, "runtime_imports");
          reportBrainFailure("serve", Object.assign(new Error("Cannot find module 'node-pty'"), { code }), undefined, "rpc");
          await Sentry.flush(2000);
        });
        expect(capturedEvents()).toMatchObject([{
          level: "fatal", fingerprint: ["brain", "serve", "module"],
          tags: { startup_step: "runtime_imports", module_target: target, detail_code: code },
        }]);
        expect(JSON.stringify(capturedEnvelopes)).not.toMatch(/private-|Cannot find|koffi/);
        // SDK deduplication compares consecutive stacks and fingerprints even across hours.
        Sentry.captureMessage("startup fixture boundary");
        await Sentry.flush(2000);
        offset += 3_600_001;
      }
    } finally {
      clock.mockRestore();
      connectSentry(null as unknown as SentryApi);
    }
  });

  it("reports only the triggering snapshot category across mixed failures without leaking the error", async () => {
    const { createAccountMachinePublisherService } = await import("../services/account/accountMachinePublisherService");
    let clock = 0;
    let failure: unknown = Object.defineProperty(new Error("private-detail"), "code", {
      get() { throw new Error("private-getter"); },
    });
    const service = createAccountMachinePublisherService({
      getAccessToken: async () => null,
      getSnapshot: async () => { throw failure; },
      getMachineKey: () => "private-machine",
      directoryBaseUrl: () => "https://directory.example",
      now: () => clock,
    });
    connectSentry(Sentry);
    try {
      await service.publishNow();
      clock = 150_000;
      failure = Object.assign(new Error("private-path"), { code: "EPERM" });
      await service.publishNow();
      await Sentry.flush(2000);
      expect(capturedEvents()).toHaveLength(0);
      clock = 300_000;
      failure = Object.assign(new Error(`private-query ${tokenCanary}`), { code: "ERR_SQLITE_ERROR", errcode: 517 });
      await service.publishNow();
      clock = 450_000;
      failure = new Error("private-detail");
      await service.publishNow();
      await Sentry.flush(2000);
      expect(capturedEvents()).toMatchObject([{
        fingerprint: ["brain", "account_publish", "snapshot_stalled"],
        tags: { daex_isolated: "brain_failure", snapshot_failure: "sqlite_busy" },
      }]);
      expect(JSON.stringify(capturedEnvelopes)).not.toMatch(/private-|ERR_SQLITE_ERROR/);
      expect(JSON.stringify(capturedEnvelopes)).not.toContain(tokenCanary);
    } finally {
      service.dispose();
      connectSentry(null as unknown as SentryApi);
    }
  });

  it("keeps rejected transcripts pending and isolates each distinct issue from ordinary event context", async () => {
    const { createCloudChatUploader } = await import("../services/cloudChats/cloudChatUploader");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-report-"));
    const sessionId = "private-chat-id";
    const line = { sessionId, timestamp: "2026-12-03T00:00:00.000Z", event: { type: "user_message", text: "private-transcript" } };
    fs.writeFileSync(path.join(root, sessionId + ".jsonl"), JSON.stringify(line) + "\n");
    let status = 503;
    let code = "unavailable";
    const uploader = createCloudChatUploader({
      env: { ADE_CLOUD_INSTANCE_ID: "private-instance" },
      adeDir: root, chatTranscriptsDir: root,
      directoryBaseUrl: () => "https://account.invalid",
      getAccessToken: async () => tokenCanary,
      getMachineKey: () => "private-machine",
      readChatRow: async () => ({
        title: "private-title", laneId: "lane", laneName: "lane", status: "idle",
        toolType: null, provider: null, model: null, projectKey: null, projectId: null, projectRoot: root, lastActivityAt: null,
      }),
      flushTranscript: async () => {},
      redactSecrets: (text) => text,
      fetch: async () => Response.json({ error: { code, message: "private-response" } }, { status }),
    });
    try {
      uploader.noteTurnStarted(sessionId);
      status = 413;
      code = "part_too_large";
      expect((await uploader.uploadPending()).remaining).toBe(1);
      connectSentry(Sentry);
      for ([status, code] of [[503, "unavailable"], [401, "unauthorized"], [413, "account_full"]] as const) {
        expect((await uploader.uploadPending()).remaining).toBe(1);
      }
      await Sentry.flush(2000);
      expect(capturedEvents()).toHaveLength(0);
      await Sentry.withScope(async (scope) => {
        scope.setUser({ id: "private-user" });
        scope.setExtra("detail", "private-extra");
        scope.addBreadcrumb({ category: "fixture", message: "private-crumb" });
        scope.addAttachment({ filename: "private-attachment", data: "private-body" });
        status = 400;
        code = "bad_request";
        expect((await uploader.uploadPending()).remaining).toBe(1);
        expect((await uploader.uploadPending()).remaining).toBe(1);
        status = 413;
        code = "part_too_large";
        expect((await uploader.uploadPending()).remaining).toBe(1);
        Sentry.captureException(new Error("Ordinary failure"));
        await Sentry.flush(2000);
      });
      status = 200;
      expect((await uploader.uploadPending()).remaining).toBe(0);
    } finally {
      uploader.dispose();
      connectSentry(null as unknown as SentryApi);
      fs.rmSync(root, { recursive: true, force: true });
    }

    expect(capturedEvents()).toHaveLength(3);
    const isolated = capturedEvents().filter((event) => Array.isArray(event.fingerprint) && event.fingerprint[0] === "brain");
    expect(isolated.map((event) => event.fingerprint)).toEqual(expect.arrayContaining([
      ["brain", "cloud_save", "chat_bad_request"],
      ["brain", "cloud_save", "chat_part_too_large"],
    ]));
    for (const issue of isolated) {
      const envelope = capturedEnvelopes.find(([, items]) => items.some(([, event]) => event === issue));
      expect(envelope?.[1].map(([header]) => header.type)).toEqual(["event"]);
      expect(JSON.stringify(envelope)).not.toMatch(/private-|CONTRACTBRAINSECRET|ade-cloud-report-/);
    }
    const ordinary = capturedEvents().find((event) => !isolated.includes(event));
    expect(ordinary).toMatchObject({
      extra: { detail: "private-extra" },
      breadcrumbs: expect.arrayContaining([expect.objectContaining({ message: "private-crumb" })]),
    });
    expect(capturedEnvelopes.some(([, items]) => items.some(([header]) => header.filename === "private-attachment"))).toBe(true);
  });

  it("still captures ordinary scrubbed brain errors without server_name or leaked secrets", async () => {
    Sentry.captureException(new Error(`Brain sync failed token=${tokenCanary}`));
    await Sentry.flush(2000);

    const events = capturedEvents();
    expect(events.length).toBeGreaterThanOrEqual(1);
    const last = events[events.length - 1] as {
      server_name?: string;
      exception?: { values?: Array<{ value?: string }> };
    };
    expect(last.server_name).toBeUndefined();
    expect(last.exception?.values?.[0]?.value).toBe("Brain sync failed token=[redacted]");
    expect(JSON.stringify(events)).not.toContain(tokenCanary);
  });
});
