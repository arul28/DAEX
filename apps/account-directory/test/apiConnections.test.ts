import { apiConnectionPath, cloudConnectionModels, routeApiConnections } from "../src/cloud/apiConnections";
import type { RelayEnv } from "../src/cloud/accountVault";
import { DAEX_CLOUD_WHERE_KEY } from "../src/whereScope";
import { handleAccountVaultRoute } from "../../push-relay/src/accountVault";
import { sqliteD1 } from "../../push-relay/test/sqliteD1";
import type { ApiConnection } from "../../desktop/src/shared/apiConnections";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiFormat, ConnectionDraft } from "../../desktop/src/shared/apiConnections";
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
  const { DB } = sqliteD1();
  const vault = { DB, VAULT_ENCRYPTION_KEY: btoa("0123456789abcdef0123456789abcdef") };
  const dispatch = async (req: Request) => {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).slice(2);
    return await handleAccountVaultRoute(req, vault as never, url, "owner", parts,
      req.headers.get("x-ade-directory-auth") === "internal") ?? new Response(null, { status: 404 });
  };
  const env = {
    DIRECTORY_AUTH_SECRET: "internal", PUSH_RELAY_URL: "https://relay.example.org",
    ACTIVITY_RELAY: { fetch: (input: string, init: RequestInit) => dispatch(new Request(input, init)) },
  } as unknown as RelayEnv;
  const headers = { authorization: "Bearer signed-in-account", "content-type": "application/json" };
  const base = "https://directory.example.org" + apiConnectionPath;
  const call = async (method: string, body?: unknown, suffix = "") => {
    const url = new URL(base + suffix);
    return routeApiConnections(new Request(url, { headers, method, body: JSON.stringify(body) }), url, url.pathname, env);
  };
  const sync = async (computer: string) => {
    const res = await dispatch(new Request("https://relay.example.org/attention/account/vault?scope=all", {
      headers: { "x-ade-machine-key": computer, "x-ade-vault-where": "1" },
    }));
    return res.json() as Promise<{ items: Array<{ value: string | null; withheld?: boolean }> }>;
  };
  const catalog = () => cloudConnectionModels(new Request(base, { headers }), env);
  return { call, sync, catalog, dispatch };
}

describe("account API connections", () => {
  const fixtureKey = (tail: string) => `synthetic-${tail}`;
  const draft = {
    name: "Gateway", format: "chat", baseUrl: "https://models.example.org/v1",
    key: fixtureKey("0571"), headers: [{ name: "x-tenant", value: "synthetic-header" }],
    where: { mode: "only", machines: ["mac"] },
  };
  const models = ["example/model"];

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

  it("replays a lost create response without duplicating, overwriting or reviving a connection", async () => {
    const { call } = accountFixture();
    const create = { draft: { ...draft, id: crypto.randomUUID() }, models, revision: "absent" };
    const saved = await (await call("PUT", create)).json() as { connection: ApiConnection };
    expect(saved.connection.id).toBe(create.draft.id);
    expect(await (await call("PUT", create)).json()).toEqual(saved);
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
      expect(await catalog()).toEqual([]);
      expect(decrypt).toHaveBeenCalledTimes(1);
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
});
