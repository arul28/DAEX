import * as Sentry from "@sentry/cloudflare";
import { afterEach, expect, it, vi } from "vitest";
import { routeSavedChats } from "../src/cloud/chats";
import { sentryOptions } from "../src/sentry";
import { buildCloudHarness, INSTANCE, NOW, OWNER, seedAccount, seedComputer } from "./cloudAccountHarness";
import { memoryBucket } from "./memoryBucket";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Exercise the SDK's own unhandled exception boundary, including the span it ends before capture.
it.each<[string, "stream" | "static", number]>([
  ["create", "stream", 1],
  ["append", "static", 1],
  ["replace", "stream", 1],
  ["create", "stream", 0],
])("isolates a failed chat part %s (%s, sample %s) and leaves the same part replayable", async (stage, traceLifecycle, tracesSampleRate) => {
  const h = buildCloudHarness({ getToken: () => undefined, getClock: () => NOW });
  const bucket = Object.assign(memoryBucket(), { createMultipartUpload: vi.fn() });
  const env = { ...h.env, CLOUD_CHAT_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"), CLOUD_CHATS: bucket };
  seedAccount(h, OWNER);
  seedComputer(h, { machine_key: "private-machine" });
  const part = (seq: number, text: string) => new Request(`https://directory.test/cloud/chats/private-machine/private-chat/parts/${seq}`, {
    method: "PUT", body: JSON.stringify({ instanceId: INSTANCE, text, row: { title: "private-title" } }),
  });
  const put = (request: Request, bindings = env) => {
    const url = new URL(request.url);
    return routeSavedChats(request, url, url.pathname, bindings, OWNER, NOW);
  };
  if (stage !== "create") expect((await put(part(1, "first")))?.status).toBe(200);
  const seq = stage === "append" ? 2 : 1;
  const target = () => part(seq, "private-text");
  const rows = () => h.rows("select * from cloud_chat_copies");
  const before = rows();
  const error = new Error(stage === "replace" ? "put: unknown (99999)" : "put: service unavailable (10043)");
  const write = vi.spyOn(bucket, "put").mockRejectedValueOnce(error);
  const items: Array<{ type: string; body: Sentry.Event }> = [];
  const envelopes: unknown[] = [];
  const options: Sentry.CloudflareOptions = {
    ...sentryOptions({ DB: h.env.DB, SENTRY_ENVIRONMENT: "production", SENTRY_RELEASE: "fixture", SENTRY_DSN: "https://test@ingest.invalid/1" }),
    cacheClient: false, traceLifecycle, tracesSampleRate,
    transport: () => ({
      send: async (envelope) => {
        envelopes.push(envelope);
        for (const [header, body] of envelope[1]) items.push({ type: header.type, body: body as Sentry.Event });
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (task: Promise<unknown>) => void pending.push(task), passThroughOnException() {}, props: {} };
  const control = new Error("unrelated failure");
  const worker = Sentry.withSentry(() => options, {
    async fetch(request: Request, bindings: typeof env, _ctx: ExecutionContext) {
      if (request.method === "GET") {
        Sentry.setTag("control", "unchanged");
        await Promise.resolve();
        throw control;
      }
      Sentry.addBreadcrumb({ category: "fetch", data: { url: "https://example.test/private-chat" } });
      Sentry.getCurrentScope().addAttachment({ filename: "private-file", data: "private-attachment" });
      return (await put(request, bindings))!;
    },
  });
  const other = new Request("https://directory.test/control");
  await Promise.all([
    expect(worker.fetch(target(), env, ctx as ExecutionContext)).rejects.toBe(error),
    expect(worker.fetch(other, env, ctx as ExecutionContext)).rejects.toBe(control),
  ]);
  for (const task of pending) await task;
  expect(write).toHaveBeenCalledTimes(1);
  expect(rows()).toEqual(before);
  const events = items.filter(item => item.type === "event").map(item => item.body);
  expect(events).toHaveLength(2);
  const failed = events.find(event => event.tags?.operation === "chat_part_put");
  expect(failed).toMatchObject({
    exception: { values: [{ type: "Error", value: error.message, mechanism: { handled: false } }] },
    tags: { component: "r2", stage, failure_code: stage === "replace" ? "unknown" : "service_unavailable" },
  });
  expect(failed?.fingerprint).toBeUndefined();
  expect(failed?.request).toBeUndefined();
  expect(failed?.transaction ?? "chat_part_put").toBe("chat_part_put");
  const unrelated = events.find(event => event.tags?.control === "unchanged");
  expect(unrelated).toMatchObject({ request: { url: other.url } });
  expect(unrelated?.tags?.operation).toBeUndefined();
  expect(items.filter(item => item.type === "attachment")).toHaveLength(0);
  if (tracesSampleRate) expect(items.some(item => item.type === (traceLifecycle === "static" ? "transaction" : "span"))).toBe(true);
  const wire = JSON.stringify(envelopes);
  if (tracesSampleRate) expect(wire.includes("r2_put")).toBe(true);
  if (tracesSampleRate && stage === "replace") expect(wire.includes("r2_head")).toBe(true);
  expect(/private-|user_owner|abcde12345/.test(wire)).toBe(false);
  expect((await put(target()))?.status).toBe(200);
  expect(rows()).toMatchObject([{ last_seq: seq }]);
  expect((await put(target()))?.status).toBe(200);
  expect(write).toHaveBeenCalledTimes(2);
});
