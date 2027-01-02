import { apiConnectionPath, cloudConnectionModels, routeApiConnections } from "../src/cloud/apiConnections";
import type { RelayEnv } from "../src/cloud/accountVault";
import { DAEX_CLOUD_WHERE_KEY } from "../src/whereScope";
import { handleAccountVaultRoute } from "../../push-relay/src/accountVault";
import { sqliteD1 } from "../../push-relay/test/sqliteD1";
import { sqliteD1 as directoryD1 } from "./sqliteD1";
import {
  parseConnectionDraft, parseStoredApiConnection, type ApiConnection, type ApiConnectionResult, type ApiFormat, type ConnectionDraft,
} from "../../desktop/src/shared/apiConnections";
import type { NativeKeySource } from "../../desktop/src/shared/nativeKeyLink";
import { runAdeCloudAccountCall } from "../../desktop/src/shared/adeCloud/accountCalls";
import { createCloudApiClient } from "../../desktop/src/shared/cloudApiClient";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CHAT_TEST_BYTES,
  MAX_LIST_PAGES,
  MAX_MODEL_LIST_BYTES,
  PROBE_TIMEOUT_MS,
  probeApiConnection,
} from "../../desktop/src/shared/apiConnectionProbe";

const SECRET_KEY = "sk-test-super-secret-key-987654321";
const SECRET_HEADER = "tok-custom-secret-header-123456789";

type RecordedCall = {
  url: string;
  method: string;
  redirect: RequestRedirect | undefined;
  headers: Record<string, string>;
  body: string | null;
  signal: AbortSignal | null | undefined;
};

function makeDraft(overrides: Partial<ConnectionDraft> = {}): ConnectionDraft {
  return {
    name: "Test connection",
    format: "chat",
    baseUrl: "https://api.example.com/v1",
    where: { mode: "everywhere", machines: [] },
    key: SECRET_KEY,
    headers: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeRecorder(handler: (call: RecordedCall, index: number) => Promise<Response> | Response) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      headers,
      body: typeof init?.body === "string" ? init.body : null,
      signal: init?.signal,
    };
    const index = calls.length;
    calls.push(call);
    return await handler(call, index);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("probeApiConnection", () => {
  it.each<{
    label: string;
    format: ApiFormat;
    baseUrl: string;
    key?: string;
    expectedListUrl: string;
    expectedAuthHeader?: [string, string];
    expectedExtraHeader?: [string, string];
    listPayload: unknown;
    expectedModels: string[];
  }>([
    {
      label: "chat bare host adds /v1",
      format: "chat",
      baseUrl: "https://api.example.com",
      expectedListUrl: "https://api.example.com/v1/models",
      expectedAuthHeader: ["authorization", `Bearer ${SECRET_KEY}`],
      listPayload: { data: [{ id: "model-10" }, { id: "model-2" }] },
      expectedModels: ["model-2", "model-10"],
    },
    {
      label: "chat preserves custom versioned subpath",
      format: "chat",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4/",
      expectedListUrl: "https://open.bigmodel.cn/api/paas/v4/models",
      expectedAuthHeader: ["authorization", `Bearer ${SECRET_KEY}`],
      listPayload: { data: [{ id: "glm-4.5" }] },
      expectedModels: ["glm-4.5"],
    },
    {
      label: "responses bare host adds /v1",
      format: "responses",
      baseUrl: "https://api.openai.com/",
      expectedListUrl: "https://api.openai.com/v1/models",
      expectedAuthHeader: ["authorization", `Bearer ${SECRET_KEY}`],
      listPayload: { data: [{ id: "gpt-5" }] },
      expectedModels: ["gpt-5"],
    },
    {
      label: "anthropic bare host adds /v1 and version header",
      format: "anthropic",
      baseUrl: "https://api.anthropic.com",
      expectedListUrl: "https://api.anthropic.com/v1/models?limit=1000",
      expectedAuthHeader: ["x-api-key", SECRET_KEY],
      expectedExtraHeader: ["anthropic-version", "2023-06-01"],
      listPayload: { data: [{ id: "claude-sonnet-4" }], has_more: false },
      expectedModels: ["claude-sonnet-4"],
    },
    {
      label: "anthropic with /v1 does not double /v1",
      format: "anthropic",
      baseUrl: "https://api.anthropic.com/v1/",
      expectedListUrl: "https://api.anthropic.com/v1/models?limit=1000",
      expectedAuthHeader: ["x-api-key", SECRET_KEY],
      listPayload: { data: [{ id: "claude-opus-4" }], has_more: false },
      expectedModels: ["claude-opus-4"],
    },
    {
      label: "anthropic subpath without /v1 appends /v1",
      format: "anthropic",
      baseUrl: "https://api.deepseek.com/anthropic",
      expectedListUrl: "https://api.deepseek.com/anthropic/v1/models?limit=1000",
      expectedAuthHeader: ["x-api-key", SECRET_KEY],
      listPayload: { data: [{ id: "deepseek-chat" }], has_more: false },
      expectedModels: ["deepseek-chat"],
    },
    {
      label: "gemini bare host adds /v1beta, uses header auth, filters non-chat models",
      format: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com",
      expectedListUrl: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
      expectedAuthHeader: ["x-goog-api-key", SECRET_KEY],
      listPayload: {
        models: [
          { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent", "countTokens"] },
          { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemini-2.5-pro" },
        ],
      },
      expectedModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    },
    {
      label: "gemini preserves explicit /v1 path",
      format: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1/",
      expectedListUrl: "https://generativelanguage.googleapis.com/v1/models?pageSize=1000",
      expectedAuthHeader: ["x-goog-api-key", SECRET_KEY],
      listPayload: { models: [{ name: "models/gemini-2.0-flash" }] },
      expectedModels: ["gemini-2.0-flash"],
    },
    {
      label: "azure-chat bare resource adds /openai/v1 and api-key header",
      format: "azure-chat",
      baseUrl: "https://my-res.openai.azure.com",
      expectedListUrl: "https://my-res.openai.azure.com/openai/v1/models",
      expectedAuthHeader: ["api-key", SECRET_KEY],
      listPayload: { data: [{ id: "gpt-4o-deploy" }] },
      expectedModels: ["gpt-4o-deploy"],
    },
    {
      label: "azure-responses /openai adds /v1",
      format: "azure-responses",
      baseUrl: "https://my-res.openai.azure.com/openai/",
      expectedListUrl: "https://my-res.openai.azure.com/openai/v1/models",
      expectedAuthHeader: ["api-key", SECRET_KEY],
      listPayload: { data: [{ id: "gpt-5-deploy" }] },
      expectedModels: ["gpt-5-deploy"],
    },
    {
      label: "ollama bare localhost adds /v1 without requiring a key",
      format: "ollama",
      baseUrl: "http://localhost:11434",
      key: "",
      expectedListUrl: "http://localhost:11434/v1/models",
      listPayload: { data: [{ id: "llama3.2:latest" }] },
      expectedModels: ["llama3.2:latest"],
    },
    {
      label: "lmstudio with /v1 preserves /v1",
      format: "lmstudio",
      baseUrl: "http://localhost:1234/v1",
      key: "",
      expectedListUrl: "http://localhost:1234/v1/models",
      listPayload: { data: [{ id: "qwen2.5-coder-7b" }] },
      expectedModels: ["qwen2.5-coder-7b"],
    },
  ])("normalizes URL and lists models: $label", async (tc) => {
    const { calls, fetchImpl } = makeRecorder(() => jsonResponse(tc.listPayload));
    const draft = makeDraft({
      format: tc.format,
      baseUrl: tc.baseUrl,
      key: tc.key ?? SECRET_KEY,
    });
    const result = await probeApiConnection(draft, null, fetchImpl, new AbortController().signal);
    expect(result).toEqual({ ok: true, models: tc.expectedModels });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(tc.expectedListUrl);
    expect(calls[0]!.url).not.toContain(SECRET_KEY);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.redirect).toBe("manual");
    if (tc.expectedAuthHeader) {
      expect(calls[0]!.headers[tc.expectedAuthHeader[0]]).toBe(tc.expectedAuthHeader[1]);
    }
    if (tc.expectedExtraHeader) {
      expect(calls[0]!.headers[tc.expectedExtraHeader[0]]).toBe(tc.expectedExtraHeader[1]);
    }
  });

  it("paginates Anthropic and Gemini model lists and guards against repeated cursors and page caps", async () => {
    // Anthropic pagination via has_more + last_id -> after_id
    const anthropicRec = makeRecorder((_call, i) =>
      i === 0
        ? jsonResponse({ data: [{ id: "claude-a" }], has_more: true, last_id: "claude-a" })
        : jsonResponse({ data: [{ id: "claude-b" }, { id: "claude-a" }], has_more: true, last_id: "claude-a" }),
    );
    const antRes = await probeApiConnection(
      makeDraft({ format: "anthropic", baseUrl: "https://api.anthropic.com/v1" }),
      null,
      anthropicRec.fetchImpl,
      new AbortController().signal,
    );
    expect(antRes).toEqual({ ok: true, models: ["claude-a", "claude-b"] });
    expect(anthropicRec.calls.map((c) => c.url)).toEqual([
      "https://api.anthropic.com/v1/models?limit=1000",
      "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-a",
    ]);

    // Gemini pagination where page 1 has only embedding models and page 2 has chat models
    const geminiRec = makeRecorder((_call, i) =>
      i === 0
        ? jsonResponse({
            models: [{ name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] }],
            nextPageToken: "tok/2",
          })
        : jsonResponse({
            models: [{ name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent"] }],
          }),
    );
    const gemRes = await probeApiConnection(
      makeDraft({ format: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }),
      null,
      geminiRec.fetchImpl,
      new AbortController().signal,
    );
    expect(gemRes).toEqual({ ok: true, models: ["gemini-2.5-flash"] });
    expect(geminiRec.calls[1]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=tok%2F2");

    // Hard page cap prevents runaway pagination
    const cappedRec = makeRecorder((_call, i) =>
      jsonResponse({ data: [{ id: `m-${i}` }], has_more: true, last_id: `cursor-${i}` }),
    );
    const cappedRes = await probeApiConnection(
      makeDraft({ format: "anthropic", baseUrl: "https://api.anthropic.com/v1" }),
      null,
      cappedRec.fetchImpl,
      new AbortController().signal,
    );
    expect(cappedRes.ok).toBe(true);
    expect(cappedRec.calls).toHaveLength(MAX_LIST_PAGES);
  });

  it("tests models across all formats and retries chat/azure-chat once with max_completion_tokens on 400", async () => {
    // 1. chat: retries once when model requires max_completion_tokens
    const chatRec = makeRecorder((_call, i) =>
      i === 0
        ? jsonResponse({ error: { message: "Unsupported parameter: 'max_tokens' is not supported. Use 'max_completion_tokens' instead." } }, 400)
        : jsonResponse({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
    );
    const chatRes = await probeApiConnection(
      makeDraft({ format: "chat", baseUrl: "https://api.openai.com/v1" }),
      "o3-mini",
      chatRec.fetchImpl,
      new AbortController().signal,
    );
    expect(chatRes).toEqual({ ok: true });
    expect(chatRec.calls).toHaveLength(2);
    expect(chatRec.calls[0]!.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(JSON.parse(chatRec.calls[0]!.body!)).toMatchObject({ model: "o3-mini", max_tokens: 16, stream: false });
    expect(JSON.parse(chatRec.calls[1]!.body!)).toMatchObject({ model: "o3-mini", max_completion_tokens: 64, stream: false });
    expect(JSON.parse(chatRec.calls[1]!.body!)).not.toHaveProperty("max_tokens");

    // 2. responses: sends max_output_tokens >= 16 and validates output_text / reasoning output
    const respRec = makeRecorder(() =>
      jsonResponse({
        object: "response",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      }),
    );
    expect(
      await probeApiConnection(
        makeDraft({ format: "azure-responses", baseUrl: "https://res.openai.azure.com/openai/v1" }),
        "gpt-5-deploy",
        respRec.fetchImpl,
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
    expect(respRec.calls[0]!.url).toBe("https://res.openai.azure.com/openai/v1/responses");
    expect(respRec.calls[0]!.headers["api-key"]).toBe(SECRET_KEY);
    expect(JSON.parse(respRec.calls[0]!.body!)).toMatchObject({ model: "gpt-5-deploy", max_output_tokens: 16, stream: false });

    // 3. anthropic: sends /v1/messages with custom anthropic-version override
    const antRec = makeRecorder(() => jsonResponse({ id: "msg_1", type: "message", content: [{ type: "text", text: "ok" }] }));
    expect(
      await probeApiConnection(
        makeDraft({
          format: "anthropic",
          baseUrl: "https://api.anthropic.com",
          headers: [{ name: "anthropic-version", value: "2024-06-01" }],
        }),
        "claude-sonnet-4",
        antRec.fetchImpl,
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
    expect(antRec.calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(antRec.calls[0]!.headers["anthropic-version"]).toBe("2024-06-01");
    expect(antRec.calls[0]!.headers["x-api-key"]).toBe(SECRET_KEY);

    // 4. gemini: strips leading models/ prefix and sends key only in x-goog-api-key header
    const gemRec = makeRecorder(() =>
      jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }),
    );
    expect(
      await probeApiConnection(
        makeDraft({ format: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta" }),
        "models/gemini-2.5-flash",
        gemRec.fetchImpl,
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
    expect(gemRec.calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(gemRec.calls[0]!.headers["x-goog-api-key"]).toBe(SECRET_KEY);
    expect(gemRec.calls[0]!.url).not.toContain(SECRET_KEY);

    // 5. ollama: works without API key (no authorization header) and accepts reasoning-only replies
    const ollamaRec = makeRecorder(() =>
      jsonResponse({ choices: [{ message: { role: "assistant", content: "", reasoning_content: "thinking ok" } }] }),
    );
    expect(
      await probeApiConnection(
        makeDraft({ format: "ollama", baseUrl: "http://localhost:11434", key: "" }),
        "deepseek-r1:8b",
        ollamaRec.fetchImpl,
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
    expect(ollamaRec.calls[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(ollamaRec.calls[0]!.headers.authorization).toBeUndefined();

    // 6. responses: accepts incomplete max_output_tokens reasoning output from reasoning models
    const reasoningRespRec = makeRecorder(() =>
      jsonResponse({
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [{ type: "reasoning", summary: [] }],
      }),
    );
    expect(
      await probeApiConnection(
        makeDraft({ format: "responses", baseUrl: "https://api.openai.com/v1" }),
        "o3",
        reasoningRespRec.fetchImpl,
        new AbortController().signal,
      ),
    ).toEqual({ ok: true });
  });

  it("recognizes a reasoning model consuming the entire probe budget", async () => {
    const chat = { choices: [{ message: { role: "assistant", content: "" }, finish_reason: "length" }] };
    const gemini = { candidates: [{ finishReason: "MAX_TOKENS" }] };
    for (const [format, reply, usage] of [
      ["chat", chat, { usage: { completion_tokens: 16 } }],
      ["gemini", gemini, { usageMetadata: { thoughtsTokenCount: 64 } }],
    ] as const) {
      for (const billed of [true, false]) {
        const { fetchImpl } = makeRecorder(() => jsonResponse(billed ? { ...reply, ...usage } : reply));
        expect((await probeApiConnection(makeDraft({ format }), "reasoner", fetchImpl, new AbortController().signal)).ok).toBe(billed);
      }
    }
  });

  it("rejects empty, mismatched, error-envelope, and non-JSON 200 responses on chat test", async () => {
    const cases: { format: ApiFormat; response: () => Response }[] = [
      { format: "chat", response: () => jsonResponse({ choices: [] }) },
      { format: "chat", response: () => jsonResponse({ choices: [{ message: { role: "assistant", content: "   " } }] }) },
      { format: "chat", response: () => jsonResponse({ error: { message: "quota exceeded" } }) },
      { format: "chat", response: () => new Response("<html>login</html>", { status: 200 }) },
      { format: "responses", response: () => jsonResponse({ choices: [{ message: { content: "wrong format" } }] }) },
      { format: "responses", response: () => jsonResponse({ object: "response", status: "failed", output: [] }) },
      { format: "anthropic", response: () => jsonResponse({ type: "message", content: [{ type: "text", text: "" }] }) },
      { format: "gemini", response: () => jsonResponse({ candidates: [{ content: { parts: [{ text: "" }] } }] }) },
    ];

    for (const tc of cases) {
      const { fetchImpl } = makeRecorder(() => tc.response());
      const res = await probeApiConnection(makeDraft({ format: tc.format }), "test-model", fetchImpl, new AbortController().signal);
      expect(res.ok).toBe(false);
    }
  });

  it("refuses redirects, sanitizes echoed secrets and thrown network errors, and validates inputs/headers", async () => {
    // 1. Redirect refused without following and without leaking Location
    const redirectRec = makeRecorder(() =>
      new Response(null, { status: 307, headers: { location: `https://evil.example/steal?token=${SECRET_KEY}` } }),
    );
    const redirectRes = await probeApiConnection(makeDraft(), null, redirectRec.fetchImpl, new AbortController().signal);
    expect(redirectRes.ok).toBe(false);
    expect(redirectRec.calls).toHaveLength(1);
    expect(redirectRec.calls[0]!.redirect).toBe("manual");
    expect(JSON.stringify(redirectRes)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(redirectRes)).not.toContain("evil.example");

    // 2. Upstream echoes API key + custom header in 401 and 400 error bodies
    const echoRec = makeRecorder(() =>
      new Response(`invalid key ${SECRET_KEY} and header ${SECRET_HEADER}`, { status: 401 }),
    );
    const echoRes = await probeApiConnection(
      makeDraft({ headers: [{ name: "X-Gateway-Token", value: SECRET_HEADER }] }),
      "gpt-4o",
      echoRec.fetchImpl,
      new AbortController().signal,
    );
    expect(echoRes.ok).toBe(false);
    expect(JSON.stringify(echoRes)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(echoRes)).not.toContain(SECRET_HEADER);

    // 3. Network error thrown by fetchImpl containing secret header value
    const throwRec = makeRecorder(() => {
      throw new TypeError(`socket failed with Authorization: Bearer ${SECRET_KEY}`);
    });
    const throwRes = await probeApiConnection(makeDraft(), null, throwRec.fetchImpl, new AbortController().signal);
    expect(throwRes.ok).toBe(false);
    expect(JSON.stringify(throwRes)).not.toContain(SECRET_KEY);

    // 4. Invalid URLs & reserved/malformed headers rejected before fetch
    const neverFetch = makeRecorder(() => jsonResponse({ data: [] }));
    const badDrafts: ConnectionDraft[] = [
      makeDraft({ baseUrl: "https://user:pass@api.example.com/v1" }),
      makeDraft({ baseUrl: "https://api.example.com/v1?key=abc" }),
      makeDraft({ baseUrl: "https://api.example.com/v1/chat/completions" }),
      makeDraft({ format: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent" }),
      makeDraft({ headers: [{ name: "Content-Type", value: "text/plain" }] }),
      makeDraft({ headers: [{ name: "Host", value: "evil.example" }] }),
      makeDraft({ headers: [{ name: "Cookie", value: "sid=1" }] }),
      makeDraft({ headers: [{ name: "CF-Connecting-IP", value: "1.2.3.4" }] }),
      makeDraft({ headers: [{ name: "X-Custom", value: "line1\r\nInjected: yes" }] }),
      makeDraft({ headers: [{ name: "X-Dup", value: "a" }, { name: "x-dup", value: "b" }] }),
      makeDraft({ key: "bad key with spaces" }),
    ];
    for (const bad of badDrafts) {
      const res = await probeApiConnection(bad, null, neverFetch.fetchImpl, new AbortController().signal);
      expect(res.ok).toBe(false);
    }
    expect(neverFetch.calls).toHaveLength(0);

    // 5. Echoed API key in model list entries is stripped
    const leakListRec = makeRecorder(() =>
      jsonResponse({ data: [{ id: "gpt-4o" }, { id: `leaked-${SECRET_KEY}` }, { id: "__proto__" }] }),
    );
    const leakListRes = await probeApiConnection(makeDraft(), null, leakListRec.fetchImpl, new AbortController().signal);
    expect(leakListRes).toEqual({ ok: true, models: ["gpt-4o"] });
  });

  it("enforces max response sizes (Content-Length and streamed chunks) and respects abort and timeout", async () => {
    // 1. Oversized Content-Length fast-rejects and cancels body without reading a chunk
    let streamPulled = false;
    let contentLengthCancelled = false;
    const contentLengthRec = makeRecorder(() =>
      new Response(
        new ReadableStream(
          {
            pull(controller) {
              streamPulled = true;
              controller.close();
            },
            cancel() {
              contentLengthCancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200, headers: { "content-length": String(MAX_MODEL_LIST_BYTES + 1) } },
      ),
    );
    const clRes = await probeApiConnection(makeDraft(), null, contentLengthRec.fetchImpl, new AbortController().signal);
    expect(clRes.ok).toBe(false);
    expect(streamPulled).toBe(false);
    expect(contentLengthCancelled).toBe(true);

    // 2. Chunked stream exceeding MAX_CHAT_TEST_BYTES cancels reader mid-stream
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(65);
    const streamRec = makeRecorder(() =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      ),
    );
    const streamRes = await probeApiConnection(makeDraft(), "gpt-4o", streamRec.fetchImpl, new AbortController().signal);
    expect(streamRes.ok).toBe(false);
    expect(cancelled).toBe(true);
    expect(chunk.byteLength * 9).toBeGreaterThan(MAX_CHAT_TEST_BYTES);

    // 3. Pre-aborted signal never invokes fetchImpl
    const aborted = new AbortController();
    aborted.abort();
    const preAbortRec = makeRecorder(() => jsonResponse({ data: [{ id: "m" }] }));
    const preAbortRes = await probeApiConnection(makeDraft(), null, preAbortRec.fetchImpl, aborted.signal);
    expect(preAbortRes.ok).toBe(false);
    expect(preAbortRec.calls).toHaveLength(0);

    // 4. Caller abort mid-stream cancels the body reader cleanly
    const midAbort = new AbortController();
    let midStreamCancelled = false;
    const midStreamRec = makeRecorder(() =>
      new Response(
        new ReadableStream(
          {
            pull() {
              midAbort.abort();
              return new Promise(() => {});
            },
            cancel() {
              midStreamCancelled = true;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 200 },
      ),
    );
    const midAbortRes = await probeApiConnection(makeDraft(), null, midStreamRec.fetchImpl, midAbort.signal);
    expect(midAbortRes).toEqual({ ok: false, message: "Request cancelled." });
    expect(midStreamCancelled).toBe(true);

    // 5. Caller AbortSignal with TimeoutError reason reports timeout rather than cancellation
    const callerTimeout = new AbortController();
    callerTimeout.abort(new DOMException("Timed out", "TimeoutError"));
    const callerTimeoutRec = makeRecorder(() => jsonResponse({ data: [{ id: "m" }] }));
    const callerTimeoutRes = await probeApiConnection(makeDraft(), null, callerTimeoutRec.fetchImpl, callerTimeout.signal);
    expect(callerTimeoutRes.ok).toBe(false);
    if (!callerTimeoutRes.ok) expect(callerTimeoutRes.message).toMatch(/did not answer in time/i);
    expect(callerTimeoutRec.calls).toHaveLength(0);

    // 6. Internal timeout aborts a hung request via fake timers
    vi.useFakeTimers();
    const hungRec = makeRecorder((call) =>
      new Promise<Response>((_resolve, reject) => {
        call.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }),
    );
    const pending = probeApiConnection(makeDraft(), null, hungRec.fetchImpl, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS + 1);
    const timedOutRes = await pending;
    expect(timedOutRes.ok).toBe(false);
    if (!timedOutRes.ok) expect(timedOutRes.message).toMatch(/did not answer in time/i);
  });
});

// Exercise both workers with real vault encryption and the migrated SQLite schema.
function accountFixture() {
  const { DB, holdReads } = sqliteD1();
  const directory = directoryD1();
  directory.exec("insert into machines (user_id, machine_key, kept_separate) values ('owner', 'mac', 0), ('owner', 'pc', 1), ('other', 'foreign', 0)");
  const vault = { DB, VAULT_ENCRYPTION_KEY: btoa("0123456789abcdef0123456789abcdef") };
  const dispatch = async (req: Request) => {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).slice(2);
    return await handleAccountVaultRoute(req, vault as never, url, "owner", parts,
      req.headers.get("x-ade-directory-auth") === "internal") ?? new Response(null, { status: 404 });
  };
  const env = {
    DB: directory.DB,
    DIRECTORY_AUTH_SECRET: "internal", PUSH_RELAY_URL: "https://relay.example.org",
    ACTIVITY_RELAY: { fetch: (input: string, init: RequestInit) => dispatch(new Request(input, init)) },
  } as unknown as RelayEnv;
  const headers = { authorization: "Bearer signed-in-account", "content-type": "application/json" };
  const base = "https://directory.example.org" + apiConnectionPath;
  const call = async (method: string, body?: unknown, suffix = "") => {
    const url = new URL(base + suffix);
    return routeApiConnections(new Request(url, { headers, method, body: JSON.stringify(body) }), url, url.pathname, env, "owner");
  };
  const sync = async (computer: string) => {
    const res = await dispatch(new Request("https://relay.example.org/attention/account/vault?scope=all", {
      headers: { "x-ade-machine-key": computer, "x-ade-vault-where": "1" },
    }));
    return res.json() as Promise<{ items: Array<{ key: string; value: string | null; withheld?: boolean; updatedAt: string }> }>;
  };
  const catalog = () => cloudConnectionModels(new Request(base, { headers }), env);
  return { call, sync, catalog, dispatch, env, holdReads };
}

describe("account API connections", () => {
  function scopedRecord(value: string | null) {
    const payload = JSON.parse(value!);
    // A flat OpenCode reader starts by requiring the draft at the root.
    expect(parseConnectionDraft(payload, true)).toBeNull();
    const row = parseStoredApiConnection(value!);
    expect(row).not.toBeNull();
    expect(payload).toEqual({ version: 2, connection: row });
    return row!;
  }

  const fixtureKey = (tail: string) => `synthetic-${tail}`;
  const draft = {
    name: "Gateway", format: "chat", baseUrl: "https://models.example.org/v1",
    key: fixtureKey("0571"), headers: [{ name: "x-tenant", value: "synthetic-header" }],
    where: { mode: "only", machines: ["mac"] },
  };
  const models = ["example/model"];
  const consoleDraft = makeDraft({
    openCodeConsole: true, baseUrl: "https://opencode.ai/inference/openai/v1", harnesses: ["opencode"],
  });
  const zen = "opencode/opencode/vendor%2Fmodel";
  const go = "opencode/opencode-go/vendor%2Fmodel";

  it("keeps one redacted Console key with distinct native Zen and Go IDs, apart from generic connections", async () => {
    const { call, sync, catalog } = accountFixture();
    const save = async (draft: ConnectionDraft, models: string[]) => {
      const response = await call("PUT", { draft, models, testedModel: models[0] });
      expect(response.status).toBe(200);
      return (await response.json() as { connection: ApiConnection }).connection;
    };
    const models = [zen, go, "opencode/opencode-go/beam-free"];
    const initial = await save(consoleDraft, models);
    expect(initial).toMatchObject({ openCodeConsole: true, harnesses: ["opencode"], models, headerNames: [] });
    expect(initial).not.toHaveProperty("testedModel");
    expect(initial).not.toHaveProperty("key");
    const list = await (await call("GET")).json();
    expect(list).toMatchObject({ connections: [initial] });
    expect(JSON.stringify(list)).not.toContain(SECRET_KEY);
    const { items } = await sync("mac");
    expect(items).toHaveLength(1);
    expect(scopedRecord(items[0]!.value)).toMatchObject({ ...consoleDraft, id: initial.id, models });
    expect(await catalog()).toEqual([]);

    const genericDraft = makeDraft({ baseUrl: consoleDraft.baseUrl });
    const generic = await save(genericDraft, ["other"]);
    expect(generic).not.toHaveProperty("openCodeConsole");
    expect(await catalog()).toMatchObject([{ id: "opencode/daex-" + generic.id + "/other" }]);
    // A matching endpoint never authorizes converting either kind of credential.
    for (const key of ["", SECRET_KEY]) {
      expect((await call("PUT", { draft: { ...genericDraft, id: initial.id, key },
        revision: initial.revision, models })).status).toBe(409);
      expect((await call("PUT", { draft: { ...consoleDraft, id: generic.id, key },
        revision: generic.revision, models: [go] })).status).toBe(409);
    }
    const edit = await call("PUT", { draft: { ...consoleDraft, id: initial.id, key: "", name: "Work" },
      revision: initial.revision, models: [zen] });
    expect(edit.status).toBe(200);
    const updated = (await sync("mac")).items.find(item => item.key === "api-connection/" + initial.id)!;
    expect(updated.updatedAt).not.toBe(initial.revision);
    expect(scopedRecord(updated.value)).toMatchObject({ openCodeConsole: true, key: SECRET_KEY, name: "Work", models: [zen] });
  });

  it("requires an explicit OpenCode-only Console key and canonical paid model IDs without probing", async () => {
    const { call } = accountFixture();
    for (const patch of [
      { openCodeConsole: false }, { openCodeConsole: null }, { harnesses: undefined }, { harnesses: [] },
      { harnesses: ["opencode", "claude"] }, { harnesses: ["copilot"] }, { key: "" }, { headers: draft.headers },
      { nativeKeyRef: { provider: "openai", credentialId: "default", revision: "a".repeat(64) } },
      { baseUrl: consoleDraft.baseUrl + "/" }, { baseUrl: draft.baseUrl }, { format: "responses" },
    ]) {
      expect((await call("PUT", { draft: { ...consoleDraft, ...patch }, models: [zen] })).status).toBe(400);
    }
    for (const invalid of ["raw-model", "opencode/daex-other/model", "opencode/opencode/big-pickle",
      "opencode/opencode/sample-free", "opencode/opencode-go/vendor/model", "opencode/opencode/%", "opencode/opencode/%2E%2E"]) {
      expect((await call("PUT", { draft: consoleDraft, models: [go, invalid] })).status).toBe(400);
    }
    expect((await call("PUT", { draft: consoleDraft, models: [zen], modelsByHarness: { codex: [] } })).status).toBe(400);
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    try {
      for (const suffix of ["/models", "/test"]) {
        expect((await call("POST", { draft: consoleDraft, model: zen }, suffix)).status).toBe(400);
      }
      expect(send).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("pins the Console revision and selected plan independently for new chats and each tab", async () => {
    const { call } = accountFixture();
    const create = async (draft: ConnectionDraft, models: string[]) => {
      const response = await call("PUT", { draft, models });
      expect(response.status).toBe(200);
      const { connection } = await response.json() as { connection: ApiConnection };
      return { id: "api:" + connection.id, source: "opencode", keyVersion: connection.revision };
    };
    const ordinary = await create(makeDraft({ baseUrl: consoleDraft.baseUrl }), [zen]);
    const zenOnly = await create(consoleDraft, [zen]);
    const both = await create(consoleDraft, [zen, go]);
    const goChoice = { ...both, source: "opencode-go" };
    let revision = "absent";
    const choose = (selection: object, forNewChats = true, machineKey: string = DAEX_CLOUD_WHERE_KEY) =>
      call("PUT", { revision, change: { kind: "default", machineKey, harness: "opencode", selection, forNewChats } }, "/preferences");
    expect((await choose({ ...both, keyVersion: undefined })).status).toBe(409);
    for (const choice of [ordinary, { ...zenOnly, source: "opencode-go" }, { ...both, keyVersion: "old" },
      { ...both, source: "custom:" + both.id.slice(4) }]) {
      expect((await choose(choice)).status).toBe(409);
      expect((await choose(choice, false)).status).toBe(409);
    }
    expect((await choose(both, true, "pc")).status).toBe(409);
    const first = await choose(both);
    expect(first.status).toBe(200);
    revision = (await first.json() as { preferencesRevision: string }).preferencesRevision;
    const second = await choose(goChoice, false);
    expect(second.status).toBe(200);
    const result = await second.json() as ApiConnectionResult;
    expect(result.preferences?.targets).toMatchObject([{ defaultSelection: both, preferred: [both, goChoice] }]);
    revision = result.preferencesRevision!;
    const replacement = await call("PUT", { draft: { ...consoleDraft, id: both.id.slice(4), key: "replacement" },
      models: [zen, go], revision: both.keyVersion });
    expect(replacement.status).toBe(200);
    expect((await choose(goChoice)).status).toBe(409);
    expect((await choose(both, false)).status).toBe(409);
  });

  it("links a native key without copying it, widening access or following a replacement", async () => {
    const { call, dispatch, sync, catalog } = accountFixture();
    const where = { mode: "only", machines: ["mac", DAEX_CLOUD_WHERE_KEY] };
    const source = { scope: "all", kind: "provider_api_key", key: "openai" };
    const write = async (items: unknown[], suffix = "") => {
      const response = await dispatch(new Request("https://relay.example.org/attention/account/vault" + suffix, {
        method: "PUT", body: JSON.stringify({ deviceId: "mac", items, where: draft.where }),
      }));
      expect(response.ok).toBe(true);
    };
    await write([{ ...source, value: SECRET_KEY, where }, { ...source, key: "openrouter#ade-cloud", value: "dedicated" }]);
    const list = async () => (await call("GET")).json() as Promise<{ nativeKeys: NativeKeySource[]; connections: ApiConnection[] }>;
    const { nativeKeys } = await list();
    expect(nativeKeys).toEqual([{ where, nativeKeyRef: {
      provider: "openai", credentialId: "default", revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    } }]);
    const link = {
      ...nativeKeys[0]!, name: "Shared", format: "responses", baseUrl: "https://api.openai.com/v1",
      key: "", headers: [], harnesses: ["opencode", "copilot"],
    };
    const save = (patch: object, revision?: string) => call("PUT", { draft: { ...link, ...patch }, models, revision });
    for (const patch of [
      { key: SECRET_KEY }, { headers: draft.headers }, { baseUrl: "https://api.openai.com/v1/elsewhere" },
      { format: "chat" }, { harnesses: undefined }, { harnesses: ["codex"] },
      { nativeKeyRef: { ...link.nativeKeyRef, credentialId: "ade-cloud" } },
    ]) expect((await save(patch)).status).toBe(400);
    expect((await save({ where: { mode: "everywhere", machines: [] } })).status).toBe(409);
    expect((await call("POST", { draft: link }, "/models")).status).toBe(400);
    const saved = await save({});
    expect(saved.status).toBe(200);
    const { connection: initial } = await saved.json() as { connection: ApiConnection };
    const preview = await list();
    for (const summary of [initial, preview.connections[0]]) {
      expect(summary).toMatchObject({ nativeKeyRef: link.nativeKeyRef, keyTail: "••••", headerNames: [] });
      expect(summary).not.toHaveProperty("key");
      expect(summary).not.toHaveProperty("headers");
    }
    expect(JSON.stringify([initial, preview])).not.toContain(SECRET_KEY);
    const stored = (await sync("mac")).items.find(row => row.key === "api-connection/" + initial.id)!;
    expect(stored.value).not.toContain(SECRET_KEY);
    expect(scopedRecord(stored.value)).toMatchObject({ nativeKeyRef: link.nativeKeyRef, key: "", headers: [] });
    expect((await sync("pc")).items.find(row => row.key === stored.key)?.withheld).toBe(true);
    const widen = await dispatch(new Request("https://relay.example.org/attention/account/vault/where", {
      method: "PUT", body: JSON.stringify({ items: [{ scope: "all", kind: "integration", key: stored.key }], where: null }),
    }));
    expect(widen.status).toBe(400);
    expect((await save({ id: initial.id, nativeKeyRef: undefined, key: SECRET_KEY }, initial.revision)).status).toBe(409);
    const edited = await save({ id: initial.id, name: "Renamed" }, initial.revision);
    expect(edited.status).toBe(200);
    const { connection } = await edited.json() as { connection: ApiConnection };
    expect(connection.nativeKeyRef).toEqual(link.nativeKeyRef);
    expect(await catalog()).toHaveLength(1);
    await write([source], "/where");
    expect(await catalog()).toEqual([]);
    const scoped = (await list()).connections[0]!;
    expect(scoped.where).toEqual(draft.where);
    const setDefault = (machineKey: string, revision = "absent") => call("PUT", { revision, change: {
      kind: "default", harness: "opencode", machineKey, forNewChats: true,
      selection: { source: "openai", id: "api:" + scoped.id, keyVersion: scoped.revision },
    } }, "/preferences");
    expect((await setDefault(DAEX_CLOUD_WHERE_KEY)).status).toBe(409);
    const allowed = await setDefault("mac");
    expect(allowed.status).toBe(200);
    const { preferencesRevision } = await allowed.json() as ApiConnectionResult;
    expect(preferencesRevision).toBeTruthy();
    // Replacing with the same bytes is still a new key revision.
    await write([{ ...source, value: SECRET_KEY, where }]);
    const replaced = await list();
    expect(replaced.nativeKeys[0]?.nativeKeyRef).not.toEqual(link.nativeKeyRef);
    expect(replaced.connections[0]?.where).toEqual({ mode: "only", machines: [] });
    expect((await setDefault("mac", preferencesRevision)).status).toBe(409);
    expect(await catalog()).toEqual([]);
    expect((await save({})).status).toBe(409);
    expect((await save({ id: connection.id, ...replaced.nativeKeys[0] }, connection.revision)).status).toBe(409);
  });

  it("syncs one nonsecret preference row and rejects concurrent edits to the same revision", async () => {
    const { env, call, sync, holdReads } = accountFixture();
    const api = createCloudApiClient({
      baseUrl: "https://directory.example.org", accessToken: () => "signed-in-account",
      fetch: async (input, init) => {
        const url = new URL(input);
        return routeApiConnections(new Request(input, init), url, url.pathname, env, "owner");
      },
    });
    const account = (operation: unknown) => runAdeCloudAccountCall(api, { call: "apiConnections", operation });
    expect(await account({ action: "preferences" })).toEqual({
      ok: true, result: { preferences: { version: 1, targets: [] }, preferencesRevision: "absent" },
    });
    const target = { machineKey: DAEX_CLOUD_WHERE_KEY, harness: "codex" };
    expect(await account({ action: "changePreference", revision: "absent", change: {
      ...target, harness: "opencode", kind: "default", forNewChats: true,
      selection: { id: "api:" + crypto.randomUUID(), source: "opencode-go" },
    } })).toMatchObject({ ok: false, code: "stale", status: 409 });
    const id = "key:openai:default";
    const change = { ...target, kind: "enabled", id, enabled: false };
    const operation = { action: "changePreference", revision: "absent", change: { ...change, key: draft.key } };
    const first = await account(operation);
    const preferences = { version: 1, targets: [{ ...target, disabled: [id], preferred: [] }] };
    const { items } = await sync("mac");
    expect(items).toHaveLength(1);
    expect(items[0]?.key).toBe("connection-preferences-v1");
    expect(JSON.parse(items[0]!.value!)).toEqual(preferences);
    const revision = items[0]!.updatedAt;
    expect(first).toEqual({ ok: true, result: { preferences, preferencesRevision: revision } });
    expect(await account(operation)).toMatchObject({ ok: false, status: 409, code: "stale" });
    expect((await call("PUT", { change }, "/preferences")).status).toBe(400);
    expect((await call("PUT", { change: { ...change, harness: "pi" }, revision }, "/preferences")).status).toBe(400);

    // Both requests see the same stored row before either reaches the vault's CAS.
    void holdReads(/from account_vault_items/i, 2);
    const choice = { ...target, kind: "default", selection: { id, source: "openai", keyVersion: "v2", key: draft.key }, forNewChats: true };
    const results = await Promise.all(["pc", "mac"].map(machineKey =>
      call("PUT", { change: { ...choice, machineKey }, revision }, "/preferences")));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = await results.find(r => r.ok)!.json();
    expect(await (await call("GET", undefined, "/preferences")).json()).toEqual(winner);
    const after = (await sync("pc")).items[0]!;
    expect(after.updatedAt).not.toBe(revision);
    const stored = JSON.parse(after.value!);
    expect(winner).toEqual({ preferences: stored, preferencesRevision: after.updatedAt });
    expect(stored.targets).toEqual([...preferences.targets, {
      harness: "codex", machineKey: results[0]!.ok ? "pc" : "mac", disabled: [],
      defaultSelection: { id, source: "openai", keyVersion: "v2" },
      preferred: [{ id, source: "openai", keyVersion: "v2" }],
    }]);
  });

  it("keeps the pinned new-chat payer when a different key is preferred on the same tab", async () => {
    const { call, sync } = accountFixture();
    const target = { machineKey: "mac", harness: "codex" };
    const saveKey = async (name: string) => {
      const response = await call("PUT", {
        draft: { ...draft, name, key: fixtureKey(name), headers: [], harnesses: ["codex"],
          format: "responses", baseUrl: "https://api.openai.com/v1" },
        models,
      });
      expect(response.status).toBe(200);
      const { connection } = await response.json() as { connection: ApiConnection };
      return { id: "api:" + connection.id, source: "openai", keyVersion: connection.revision };
    };
    const first = await saveKey("personal");
    const second = await saveKey("work");
    let revision = "absent";
    for (const [selection, status] of [
      [{ ...first, keyVersion: undefined }, 409],
      [{ ...first, keyVersion: "2025-01-01T00:00:00.000Z" }, 409],
      [{ source: "openai", id: "key:openai:default" }, 400],
    ] as const) {
      const change = { ...target, kind: "default", selection, forNewChats: true };
      expect((await call("PUT", { revision, change }, "/preferences")).status).toBe(status);
    }
    const update = async (change: object) => {
      const response = await call("PUT", { revision, change: { ...target, ...change } }, "/preferences");
      expect(response.status).toBe(200);
      const result = await response.json() as { preferences: { targets: unknown[] }; preferencesRevision: string };
      revision = result.preferencesRevision;
      return result.preferences.targets;
    };
    const row = { ...target, disabled: [], defaultSelection: first };
    expect(await update({ kind: "default", selection: first, forNewChats: true })).toEqual([{ ...row, preferred: [first] }]);
    const split = { ...row, preferred: [second] };
    expect(await update({ kind: "default", selection: second, forNewChats: false })).toEqual([split]);
    const synced = (await sync("mac")).items.find(item => item.key === "connection-preferences-v1");
    expect(JSON.parse(synced!.value!).targets).toEqual([split]);
    expect(await update({ kind: "clearDefault", source: "chatgpt" })).toEqual([split]);
    expect(await update({ kind: "clearDefault", source: "openai" })).toEqual([{ ...target, disabled: [], preferred: [second] }]);
  });

  it("refuses stale, unavailable or disabled API defaults before writing the preference", async () => {
    const { call } = accountFixture();
    const api = makeDraft({ baseUrl: "https://api.openai.com/v1", format: "responses", harnesses: ["codex"] });
    const saved = await (await call("PUT", { draft: api, models })).json() as { connection: ApiConnection };
    const { id, revision: oldVersion } = saved.connection;
    const replace = await call("PUT", { draft: { ...api, id, key: fixtureKey("rotated") }, models, revision: oldVersion });
    const { connection } = await replace.json() as { connection: ApiConnection };
    expect(connection.revision).not.toBe(oldVersion);
    const selection = { id: "api:" + id, keyVersion: connection.revision, source: "openai" };
    const target = { machineKey: "mac", harness: "codex" };
    const choose = (over: object, revision = "absent") => call("PUT", {
      revision, change: { ...target, kind: "default", forNewChats: true, selection, ...over },
    }, "/preferences");
    for (const over of [
      { selection: { ...selection, keyVersion: oldVersion } },
      { machineKey: DAEX_CLOUD_WHERE_KEY, selection: { ...selection, keyVersion: oldVersion } },
      { selection: { ...selection, id: "api:" + crypto.randomUUID() } },
      { selection: { ...selection, source: "openrouter" } },
      { harness: "opencode" }, { machineKey: "pc" }, { machineKey: "foreign" },
    ]) {
      expect((await choose(over)).status).toBe(409);
    }
    const disable = await call("PUT", {
      revision: "absent", change: { ...target, kind: "enabled", id: selection.id, enabled: false },
    }, "/preferences");
    const { preferencesRevision } = await disable.json() as ApiConnectionResult;
    expect((await choose({}, preferencesRevision)).status).toBe(409);
    expect((await choose({ machineKey: DAEX_CLOUD_WHERE_KEY }, preferencesRevision)).status).toBe(200);
  });

  it("round-trips disjoint provider catalogs and preserves empty filtered lists on older edits", async () => {
    const { call, sync, catalog } = accountFixture();
    const shared = makeDraft({ baseUrl: "https://openrouter.ai/api/v1", harnesses: ["claude", "codex", "opencode", "copilot"] });
    const claude = "anthropic/claude";
    const codex = "openai/gpt";
    const byClient = new Map([["claude_code", [claude]], ["codex", [codex]], ["", ["other"]]]);
    const recorder = makeRecorder(({ url, headers }) => {
      if (headers.authorization !== "Bearer " + shared.key) return jsonResponse({}, 401);
      const ids = byClient.get(new URL(url).searchParams.get("client") ?? "");
      return jsonResponse({ data: ids?.map(id => ({ id })) });
    });
    vi.stubGlobal("fetch", recorder.fetchImpl);
    let found: ApiConnectionResult;
    try {
      found = await (await call("POST", { draft: shared }, "/models")).json() as ApiConnectionResult;
      expect(recorder.calls.filter(c => c.url === shared.baseUrl + "/models/user")).toHaveLength(1);
      byClient.set("claude_code", []);
      const filtered = await call("POST", { draft: { ...shared, harnesses: ["claude", "codex"] } }, "/models");
      expect(await filtered.json()).toEqual({ models: [codex], modelsByHarness: { claude: [], codex: [codex] } });
    } finally { vi.unstubAllGlobals(); }
    const modelsByHarness = { claude: [claude], codex: [codex] };
    expect(found).toEqual({ models: [claude, codex, "other"], modelsByHarness });
    for (const invalid of [null, [], { opencode: [codex] }, { copilot: [] }, { codex: "all" }, { claude: ["../model"] }]) {
      expect((await call("PUT", { draft: shared, models: found.models, modelsByHarness: invalid })).status).toBe(400);
    }
    const saved = await (await call("PUT", { draft: shared, ...found })).json() as { connection: ApiConnection };
    expect(saved.connection).toMatchObject(found);
    expect(await (await call("GET")).json()).toEqual({ connections: [saved.connection] });
    expect(await catalog()).toHaveLength(3);
    const legacy = { ...shared, key: "", harnesses: undefined, id: saved.connection.id };
    const edited = await call("PUT", { draft: legacy, models: [codex, "other"], revision: saved.connection.revision });
    const selection = { models: [codex, "other"], modelsByHarness: { claude: [], codex: [codex] } };
    const { connection } = await edited.json() as { connection: ApiConnection };
    expect(connection).toMatchObject(selection);
    expect(scopedRecord((await sync("mac")).items[0]!.value)).toMatchObject(selection);
    expect(await catalog()).toHaveLength(2);
    const refreshed = await call("PUT", {
      draft: legacy, modelsByHarness, models: [claude], revision: connection.revision,
    });
    expect(await refreshed.json()).toMatchObject({ connection: { modelsByHarness: { claude: [claude], codex: [] } } });
  });

  it("discards omitted catalog hints after the key, credentials or endpoint change", async () => {
    const { call, sync } = accountFixture();
    const router = makeDraft({ baseUrl: "https://openrouter.ai/api/v1", harnesses: ["codex"] });
    for (const edit of [
      { key: fixtureKey("replacement") },
      { key: "", headers: [{ name: "x-workspace", value: "new" }] },
      { key: router.key, baseUrl: "https://models.example.org/v1" },
      { key: router.key, format: "responses" },
    ]) {
      const saved = await call("PUT", { draft: router, models, modelsByHarness: { codex: [] } });
      const { connection } = await saved.json() as { connection: ApiConnection };
      const response = await call("PUT", {
        draft: { ...router, id: connection.id, ...edit }, models, revision: connection.revision,
      });
      expect(response.status).toBe(200);
      expect((await response.json() as ApiConnectionResult).connection).not.toHaveProperty("modelsByHarness");
      const row = (await sync("mac")).items.find(item => item.key === "api-connection/" + connection.id);
      expect(scopedRecord(row!.value)).not.toHaveProperty("modelsByHarness");
    }
  });

  it("uses the saved client filters for an older editor and refuses a partial lookup", async () => {
    const { call } = accountFixture();
    const router = makeDraft({ baseUrl: "https://openrouter.ai/api/v1", harnesses: ["claude", "codex"] });
    const saved = await call("PUT", { draft: router, models });
    const { connection } = await saved.json() as { connection: ApiConnection };
    expect(connection).not.toHaveProperty("modelsByHarness");
    const legacy = { ...router, key: "", id: connection.id, harnesses: undefined };
    const recorder = makeRecorder(({ url }) => url.endsWith("?client=codex")
      ? jsonResponse({ error: "unavailable" }, 403)
      : jsonResponse({ data: [{ id: models[0] }] }));
    vi.stubGlobal("fetch", recorder.fetchImpl);
    try {
      const response = await call("POST", { draft: legacy }, "/models");
      expect(response.status).toBe(400);
      expect(await response.json()).not.toHaveProperty("models");
      expect(recorder.calls.map(c => new URL(c.url).searchParams.get("client"))).toEqual(["claude_code", "codex"]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("preserves explicit harness exclusions across older edits, sync and warm Cloud catalogs", async () => {
    // A fast edit can land in the same millisecond as the preceding save.
    vi.useFakeTimers({ toFake: ["Date"] });
    const { call, sync, catalog } = accountFixture();
    const shared = { ...draft, headers: [], where: { mode: "everywhere", machines: [] } };
    for (const harnesses of [null, "opencode", ["pi"], ["copilot", "copilot"]]) {
      expect((await call("PUT", { draft: { ...shared, harnesses }, models })).status).toBe(400);
    }
    const save = async (body: unknown) => (await (await call("PUT", body)).json() as { connection: ApiConnection }).connection;
    const legacy = await save({ draft: shared, models });
    expect(legacy.harnesses).toBeUndefined();
    expect(await catalog()).toHaveLength(1);
    const edit = { ...shared, id: legacy.id, key: "" };
    const unchanged = await save({ draft: edit, revision: legacy.revision, models });
    expect(unchanged.harnesses).toBeUndefined();
    const flat = (await sync("pc")).items[0]!.value!;
    expect(JSON.parse(flat)).toEqual({ ...shared, id: legacy.id, models });
    expect(parseStoredApiConnection(flat)).toMatchObject({ ...shared, id: legacy.id, models });
    expect(await catalog()).toHaveLength(1);
    const opted = await save({ draft: { ...edit, harnesses: ["copilot"] }, revision: unchanged.revision, models });
    expect(opted.harnesses).toEqual(["copilot"]);
    expect(await catalog()).toEqual([]);
    const older = await save({ draft: edit, revision: opted.revision, models });
    expect(older.harnesses).toEqual(["copilot"]);
    expect(scopedRecord((await sync("pc")).items[0]!.value).harnesses).toEqual(["copilot"]);
    expect(await (await call("GET")).json()).toEqual({ connections: [older] });
    expect(await catalog()).toEqual([]);
    const off = await save({ draft: { ...edit, harnesses: [] }, revision: older.revision, models });
    expect(off.harnesses).toEqual([]);
    expect(await catalog()).toEqual([]);
    const stillOff = await save({ draft: edit, revision: off.revision, models });
    expect(stillOff.harnesses).toEqual([]);
    expect(scopedRecord((await sync("pc")).items[0]!.value).harnesses).toEqual([]);
    expect(await catalog()).toEqual([]);
    await save({ draft: { ...edit, harnesses: ["copilot", "opencode"] }, revision: stillOff.revision, models });
    expect(await catalog()).toHaveLength(1);
  });

  it("keeps nicknames separate from launch IDs across vault sync, older edits and clearing", async () => {
    const { call, catalog, sync } = accountFixture();
    const shared = { ...draft, where: { mode: "everywhere", machines: [] } };
    const modelNicknames = { "example/model": " Daily ", removed: "Unused" };
    const save = async (body: unknown) => (await (await call("PUT", body)).json() as { connection: ApiConnection }).connection;
    const row = await save({ draft: shared, models, modelNicknames, testedModel: models[0] });
    expect(row.modelNicknames).toEqual({ "example/model": "Daily" });
    expect(JSON.parse((await sync("mac")).items[0]!.value!).modelNicknames).toEqual(row.modelNicknames);
    const id = "opencode/daex-" + row.id + "/example%2Fmodel";
    expect((await catalog())[0]).toMatchObject({ id, displayName: "Daily", apiConnectionName: shared.name, apiKeyTested: true });
    const edit = { draft: { ...shared, id: row.id, key: "" }, models };
    const older = await save({ ...edit, revision: row.revision });
    expect(older.modelNicknames).toEqual(row.modelNicknames);
    await save({ ...edit, revision: older.revision, modelNicknames: {} });
    expect((await catalog())[0]).toMatchObject({ id, displayName: "Gateway · example/model", apiKeyTested: false });
  });

  it.each([
    { harnesses: undefined }, { harnesses: ["opencode"] },
  ])("replays a lost create response without duplicating, overwriting or reviving a connection ($harnesses)", async ({ harnesses }) => {
    const { call, sync } = accountFixture();
    const create = { draft: { ...draft, id: crypto.randomUUID(), harnesses }, models, revision: "absent" };
    const saved = await (await call("PUT", create)).json() as { connection: ApiConnection };
    expect(saved.connection.id).toBe(create.draft.id);
    expect(await (await call("PUT", create)).json()).toEqual(saved);
    if (harnesses) expect(scopedRecord((await sync("mac")).items[0]!.value).harnesses).toEqual(harnesses);
    expect((await call("PUT", { ...create, draft: { ...create.draft, key: "different-key" } })).status).toBe(409);
    expect((await call("PUT", { ...create, draft: { ...create.draft, key: "", headers: [] } })).status).toBe(400);
    expect(await (await call("GET")).json()).toEqual({ connections: [saved.connection] });
    await call("DELETE", undefined, "/" + saved.connection.id + "?revision=" + encodeURIComponent(saved.connection.revision!));
    expect((await call("PUT", create)).status).toBe(409);
  });

  it("allows a withheld connection to be shared again without accepting empty drafts", async () => {
    const { call, dispatch, sync } = accountFixture();
    const { connection } = await (await call("PUT", { draft, models })).json() as { connection: ApiConnection };
    const where = { mode: "only", machines: [] };
    expect((await call("PUT", { draft: { ...draft, where }, models })).status).toBe(400);
    const res = await dispatch(new Request("https://relay.example.org/attention/account/vault/where", {
      method: "PUT", body: JSON.stringify({ items: [{ scope: "all", kind: "integration", key: "api-connection/" + connection.id }], where }),
    }));
    expect(res.status).toBe(200);
    expect((await sync("mac")).items[0]).toMatchObject({ withheld: true, value: null });
    const list = await (await call("GET")).json() as { connections: ApiConnection[] };
    expect(list.connections[0]?.where).toEqual(where);
    const retry = { draft: { ...draft, id: connection.id, key: "" }, models, revision: list.connections[0]?.revision };
    expect((await call("PUT", retry)).status).toBe(200);
  });

  it("atomically scopes the secret, shares one redacted entry, rotates and revokes it", async () => {
    const { call, sync, catalog, dispatch } = accountFixture();
    expect((await dispatch(new Request("https://relay.example.org/attention/account/vault/api-connections"))).status).toBe(403);
    const saved = await call("PUT", { draft, models });
    expect(saved.status).toBe(200);
    const { connection } = await saved.json() as { connection: ApiConnection };
    expect(connection).toMatchObject({ keyTail: "0571", headerNames: ["x-tenant"], models, where: draft.where });
    const listed = await (await call("GET")).text();
    expect(JSON.parse(listed).connections).toEqual([connection]);
    expect(listed).not.toContain("synthetic-");
    expect((await sync("pc")).items[0]).toMatchObject({ withheld: true, value: null });
    expect(JSON.parse((await sync("mac")).items[0]!.value!)).toMatchObject(draft);
    expect(await catalog()).toEqual([]);
    const update = {
      draft: { ...draft, id: connection.id, key: fixtureKey("3828"), headers: [{ name: "x-tenant", value: "" }],
        where: { mode: "only", machines: [DAEX_CLOUD_WHERE_KEY] } },
      revision: connection.revision, models,
    };
    const rotated = await call("PUT", update);
    expect(rotated.status).toBe(200);
    const { connection: next } = await rotated.json() as { connection: ApiConnection };
    expect(next.keyTail).toBe("3828");
    expect((await sync("mac")).items[0]).toMatchObject({ withheld: true, value: null });
    expect((await catalog())[0]?.id).toBe("opencode/daex-" + connection.id + "/example%2Fmodel");
    expect((await catalog())[0]?.displayName).toBe(draft.name + " · example/model");
    expect((await call("PUT", update)).status).toBe(409);
    const remove = (c: ApiConnection) => call("DELETE", undefined, "/" + c.id + "?revision=" + encodeURIComponent(c.revision!));
    expect((await remove(connection)).status).toBe(409);
    expect((await remove(next)).status).toBe(200);
    expect(await catalog()).toEqual([]);
    expect(await (await call("GET")).json()).toEqual({ connections: [] });
  });

  it("keeps local endpoints off Cloud across independent scope edits and rejects overlong encoded launch IDs", async () => {
    const { call, sync, catalog, dispatch } = accountFixture();
    const local = { ...draft, baseUrl: "http://localhost:11434/v1" };
    expect((await call("PUT", { draft: local, models: ["é".repeat(42)] })).status).toBe(400);
    const { connection } = await (await call("PUT", { draft: local, models })).json() as { connection: ApiConnection };
    const res = await dispatch(new Request("https://relay.example.org/attention/account/vault/where", {
      method: "PUT", body: JSON.stringify({ items: [{ scope: "all", kind: "integration", key: "api-connection/" + connection.id }], where: null }),
    }));
    expect(res.status).toBe(400);
    expect(await catalog()).toEqual([]);
    expect((await sync("pc")).items[0]).toMatchObject({ withheld: true, value: null });
  });

  it("reuses catalog data without decrypting again and sees access revocation on the next read", async () => {
    const { call, catalog, dispatch } = accountFixture();
    const shared = { ...draft, where: { mode: "everywhere", machines: [] } };
    const { connection } = await (await call("PUT", { draft: shared, models })).json() as { connection: ApiConnection };
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    try {
      const first = await catalog();
      expect(first).toHaveLength(1);
      expect(await catalog()).toEqual(first);
      expect(decrypt).toHaveBeenCalledTimes(1);
      const res = await dispatch(new Request("https://relay.example.org/attention/account/vault/where", {
        method: "PUT", body: JSON.stringify({ items: [{ scope: "all", kind: "integration", key: "api-connection/" + connection.id }],
          machine: DAEX_CLOUD_WHERE_KEY, on: false }),
      }));
      expect(res.status).toBe(200);
      // The scope write can open the row to validate a linked key's grant.
      // The next catalog read must discard the revoked row without opening it.
      decrypt.mockClear();
      expect(await catalog()).toEqual([]);
      expect(decrypt).not.toHaveBeenCalled();
    } finally { decrypt.mockRestore(); }
  });

  it("checks public models before save and never forwards a retained key to a different address", async () => {
    const { call } = accountFixture();
    const ask = vi.fn(async () => Response.json({ data: [{ id: models[0] }] }));
    vi.stubGlobal("fetch", ask);
    try {
      const headersOnly = { ...draft, format: "responses", key: "" };
      expect((await call("POST", { draft: headersOnly, model: models[0] }, "/test")).status).toBe(400);
      expect((await call("PUT", { draft: headersOnly, models })).status).toBe(400);
      expect(ask).not.toHaveBeenCalled();
      expect(await (await call("POST", { draft }, "/models")).json()).toEqual({ models });
      const { connection } = await (await call("PUT", { draft, models })).json() as { connection: ApiConnection };
      for (const baseUrl of ["https://other.example.org", "http://localhost:1234/v1", "https://127.0.0.1"]) {
        const changed = { ...draft, id: connection.id, baseUrl, key: "", headers: [] };
        expect((await call("POST", { draft: changed }, "/models")).status).toBe(400);
      }
      expect(ask).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("checks public endpoints only, skipping names that embed a private or loopback address", async () => {
    const { call } = accountFixture();
    const ask = vi.fn(async () => Response.json({ data: [{ id: models[0] }] }));
    vi.stubGlobal("fetch", ask);
    try {
      const address = async (baseUrl: string) => {
        const draft = makeDraft({ baseUrl });
        return (await call("POST", { draft }, "/models")).status;
      };
      for (const baseUrl of [
        "https://127.0.0.1.nip.io",
        "https://app-127-0-0-1.sslip.io",
        "https://foo.traefik.me",
        "https://foo.lvh.me",
        "https://foo.local.gd",
        "https://foo.localhost.direct",
        "https://127-0-0-1.sslip.io",
        "https://7f000001.sslip.io",
        "https://app-7f000001.nip.io",
        "https://7f000001-app.nip.io",
        "https://prefix-127-0-0-1.nip.io",
        "https://c0a80101.sslip.io",
        "https://c0a80001.nip.io",
        "https://a9fe0001.sslip.io",
        "https://ac100001.sslip.io",
        "https://fd00--1.sslip.io",
        "https://--1.nip.io",
        "https://0--1.sslip.io",
        "https://--ffff-7f00-1.sslip.io",
        "https://10-0-0-1.traefik.me",
        "https://127.0.0.1.traefik.me",
      ]) expect(await address(baseUrl)).toBe(400);
      expect(ask).not.toHaveBeenCalled();
      // A public address embedded in a wildcard-DNS name, and ordinary HTTPS
      // providers (including deployment names that look like hex or IPv6), are
      // still checked from the Worker.
      for (const baseUrl of [
        "https://8.8.8.8.sslip.io",
        "https://8.8.8.8.traefik.me",
        "https://2001-4860--1.sslip.io",
        "https://2a01-4f8-fd12--1.sslip.io",
        "https://app-2a01-4f8-fd12--1.sslip.io",
        "https://feature-login--mysite.netlify.app",
        "https://7f3a9c21.my-proxy.pages.dev",
        "https://api.example.com/v1",
        "https://api.example.com",
      ]) {
        expect(await address(baseUrl)).toBe(200);
      }
      expect(ask).toHaveBeenCalledTimes(9);
    } finally { vi.unstubAllGlobals(); }
  });
});
