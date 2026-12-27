import dc from "node:diagnostics_channel";
import { createRequire } from "node:module";
import * as Sentry from "@sentry/node";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { DB_COMPAT_LEVEL } from "../../../desktop/src/shared/releaseCompat";
import { connectSentry, type SentryApi } from "../../../desktop/src/shared/sentry/capture";
import { ReleaseAssetDownloadError } from "../lib/releaseAssets";
import { createBrainQuietAutoUpdater } from "../services/runtime/brainQuietAutoUpdater";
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
