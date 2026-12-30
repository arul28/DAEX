import { describe, expect, it } from "vitest";
import { MAX_MODEL_LIST_BYTES, probeApiConnection } from "./apiConnectionProbe";
import { apiConnectionSummary, OPEN_CODE_CONSOLE_BASE_URL, parseConnectionDraft, type ConnectionDraft } from "./apiConnections";
import { connectionSourceId, directConnectionEndpoint, directConnectionReason } from "./connectionCompatibility";
import { nativeKeyEndpoint } from "./nativeKeyLink";

const id = "f59f402a-c1b6-47d8-b62e-d5a337c22a35";
const model = "vendor/model:free";
const router = "https://openrouter.ai/api/v1";
const draft: ConnectionDraft = {
  name: "OpenRouter",
  baseUrl: router,
  format: "chat",
  where: { mode: "everywhere", machines: [] },
  key: "fixture-key",
  headers: [],
};

function connection(changes: Partial<ConnectionDraft> = {}) {
  const parsed = parseConnectionDraft({ ...draft, ...changes });
  if (!parsed) throw new Error("Invalid fixture");
  return apiConnectionSummary({ ...parsed, id, models: [model] }, "revision");
}

describe("direct API connections", () => {
  it("keeps Console credentials out of direct agents even on a compatible endpoint", () => {
    const baseUrl = OPEN_CODE_CONSOLE_BASE_URL;
    const ordinary = connection({ baseUrl });
    const consoleKey = connection({ baseUrl, harnesses: ["opencode"], openCodeConsole: true });
    expect(directConnectionEndpoint(ordinary, "copilot")).not.toBeNull();
    expect(connectionSourceId(ordinary)).not.toBe(connectionSourceId(consoleKey));
    expect(directConnectionReason(consoleKey, "opencode", "chat")).toBeNull();
    for (const agent of ["copilot", "claude", "codex", "antigravity"] as const) {
      expect(directConnectionReason(consoleKey, agent, "chat")).not.toBeNull();
      expect(directConnectionEndpoint(consoleKey, agent)).toBeNull();
    }
  });

  it.each([
    { provider: "anthropic", harness: "claude" },
    { provider: "openai", harness: "codex" },
  ] as const)("keeps linked $provider keys out of their own native harness", ({ provider, harness }) => {
    const linked = connection({
      ...nativeKeyEndpoint(provider), harnesses: ["copilot"], key: "",
      nativeKeyRef: { provider, credentialId: "default", revision: "a".repeat(64) },
    });
    const row = { ...linked, keyTail: undefined };
    expect(directConnectionReason(row, harness, "chat")).toBeTruthy();
    expect(directConnectionEndpoint(row, harness, model)).toBeNull();
    expect(directConnectionReason(row, "copilot", "chat", model)).toBeNull();
    expect(directConnectionEndpoint(row, "copilot", model)).toBeTruthy();
  });

  it("only accepts a linked OpenRouter key at its fixed address, format and header policy", () => {
    const nativeKeyRef = { provider: "openrouter", credentialId: "work", revision: "b".repeat(64) } as const;
    const linked = connection({ ...nativeKeyEndpoint("openrouter"), nativeKeyRef, key: "", harnesses: ["codex", "opencode"] });
    expect(directConnectionEndpoint({ ...linked, keyTail: undefined }, "codex", model))
      .toEqual({ protocol: "openai-responses", baseUrl: router });
    for (const row of [
      { ...linked, baseUrl: "https://other.example.com/api/v1" },
      { ...linked, baseUrl: router + "/" },
      { ...linked, format: "responses" as const },
      { ...linked, headerNames: ["authorization"] },
      { ...linked, nativeKeyRef: { ...nativeKeyRef, credentialId: "ade-cloud" } },
    ]) {
      expect(directConnectionReason(row, "opencode", "chat")).toBeTruthy();
      expect(directConnectionReason(row, "codex", "chat", model)).toBeTruthy();
      expect(directConnectionEndpoint(row, "codex", model)).toBeNull();
    }
  });

  it("keeps legacy OpenCode availability separate from direct compatibility and Copilot chat consent", () => {
    const row = connection();
    expect(row.harnesses).toBeUndefined();
    expect(connectionSourceId(row)).toBe("openrouter");
    expect(directConnectionEndpoint(row, "claude", model)).toEqual({ protocol: "anthropic", baseUrl: "https://openrouter.ai/api" });
    expect(directConnectionEndpoint(row, "codex", model)).toEqual({ protocol: "openai-responses", baseUrl: router });
    expect(directConnectionEndpoint(row, "copilot", model)).toEqual({ protocol: "openai-chat", baseUrl: router });
    expect(directConnectionReason(row, "copilot", "chat", model)).toBeNull();
    expect(directConnectionReason(row, "copilot", "cli", model)).toBeTruthy();
    expect(directConnectionEndpoint(row, "codex", "vendor/model")).toBeNull();
    expect(directConnectionReason(row, "codex", "chat", "vendor/model")).toBeTruthy();
  });

  it.each(["https://openrouter.ai.example.com/api/v1", "https://openrouter.ai:8443/api/v1", router + "/other"])(
    "never upgrades a lookalike Chat Completions endpoint at %s",
    async baseUrl => {
      const row = connection({ baseUrl });
      expect(connectionSourceId(row)).toBe(`custom:${id}`);
      expect(directConnectionEndpoint(row, "claude")).toBeNull();
      expect(directConnectionEndpoint(row, "codex")).toBeNull();
      expect(directConnectionEndpoint(row, "copilot")).toEqual({ protocol: "openai-chat", baseUrl });
      const result = await probeApiConnection({ ...draft, baseUrl, harnesses: ["codex"] }, null, async (input, init) => {
        if (String(input) !== baseUrl + "/models" || init?.method !== "GET") return new Response(null, { status: 400 });
        return Response.json({ data: [{ id: model }] });
      }, new AbortController().signal);
      expect(result).toEqual({ ok: true, models: [model] });
    },
  );

  it("keeps the declared custom protocol, API prefix and Anthropic version", () => {
    const baseUrl = "https://models.example.com/tenant";
    const messages = connection({ baseUrl, format: "anthropic" });
    const responses = connection({ baseUrl: baseUrl + "/v2", format: "responses" });
    expect(directConnectionEndpoint(messages, "claude")).toEqual({ protocol: "anthropic", baseUrl });
    expect(directConnectionEndpoint(messages, "copilot")).toEqual({ protocol: "anthropic", baseUrl });
    expect(directConnectionEndpoint(messages, "codex")).toBeNull();
    expect(directConnectionEndpoint({ ...messages, baseUrl: baseUrl + "/v2" }, "claude")).toBeNull();
    expect(directConnectionEndpoint(responses, "codex")).toEqual({ protocol: "openai-responses", baseUrl: responses.baseUrl });
    expect(directConnectionEndpoint(responses, "copilot")).toEqual({ protocol: "openai-responses", baseUrl: responses.baseUrl });
    expect(directConnectionEndpoint(responses, "claude")).toBeNull();
  });

  it.each(["ollama", "lmstudio"] as const)("requires an explicit key for Copilot chat on %s", format => {
    const origin = format === "ollama" ? "http://127.0.0.1:11434" : "http://localhost:1234";
    const local = { format, baseUrl: origin, where: { mode: "only" as const, machines: ["desktop"] } };
    const keyed = connection(local);
    expect(directConnectionEndpoint(keyed, "copilot", model)).toEqual({ protocol: "openai-chat", baseUrl: origin + "/v1" });
    expect(directConnectionReason(keyed, "copilot", "chat", model)).toBeNull();
    expect(directConnectionReason(keyed, "copilot", "cli", model)).toBeTruthy();
    expect(directConnectionEndpoint(keyed, "codex")).toBeNull();
    expect(directConnectionEndpoint(keyed, "claude")).toBeNull();
    const keyless = connection({ ...local, key: "" });
    expect(directConnectionReason(keyless, "opencode", "chat")).toBeNull();
    expect(directConnectionReason(keyless, "copilot", "chat")).toBeTruthy();
    expect(directConnectionEndpoint(keyless, "copilot")).toBeNull();
  });

  it.each([
    { format: "azure-chat", protocol: "openai-chat" },
    { format: "azure-responses", protocol: "openai-responses" },
  ] as const)("preserves the approved destination for $format in Copilot chat", ({ format, protocol }) => {
    const origin = "https://example-1.openai.azure.com";
    const azure = connection({ format, baseUrl: origin, harnesses: ["copilot"] });
    for (const baseUrl of [origin, origin + "/openai/", origin + "/openai/v1/"]) {
      const row = connection({ format, baseUrl, harnesses: ["copilot"] });
      expect(connectionSourceId(row)).toBe("azure");
      expect(directConnectionReason(row, "copilot", "chat", model)).toBeNull();
      expect(directConnectionEndpoint(row, "copilot", model)).toEqual({ protocol, baseUrl: origin + "/openai/v1" });
    }
    expect(directConnectionReason(azure, "opencode", "chat")).toBeNull();
    expect(directConnectionEndpoint(azure, "codex")).toBeNull();
    expect(directConnectionEndpoint(azure, "claude")).toBeNull();
    expect(directConnectionReason(azure, "copilot", "cli")).toBeTruthy();
    for (const row of [{ ...azure, keyTail: undefined }, { ...azure, headerNames: ["x-tenant"] }]) {
      expect(directConnectionReason(row, "copilot", "chat", model)).toBeTruthy();
      expect(directConnectionEndpoint(row, "copilot", model)).toBeNull();
    }
    for (const baseUrl of [
      azure.baseUrl + "/tenant",
      origin + ":8443/openai/v1",
      "https://another.example.openai.azure.com/openai/v1",
      "https://example.openai.azure.com.other.com/openai/v1",
      "https://example.services.ai.azure.com/openai/v1",
    ]) {
      const custom = connection({ format, baseUrl });
      expect(connectionSourceId(custom)).toBe(`custom:${id}`);
      expect(directConnectionReason(custom, "copilot", "chat")).toBeTruthy();
      expect(directConnectionEndpoint(custom, "copilot")).toBeNull();
    }
  });

  it("never drops headers, substitutes a missing key or routes an API connection as native Gemini", () => {
    const withHeaders = connection({ headers: [{ name: "x-tenant", value: "tenant" }] });
    const local = connection({ baseUrl: "http://localhost:1234/v1", key: "", where: { mode: "only", machines: ["desktop"] } });
    const gemini = connection({ format: "gemini", baseUrl: "https://generativelanguage.googleapis.com" });
    expect(connectionSourceId(gemini)).toBe("antigravity-gemini");
    for (const row of [withHeaders, local, gemini]) {
      expect(directConnectionReason(row, "opencode", "chat")).toBeNull();
      for (const harness of ["antigravity", "claude", "codex", "copilot"] as const) {
        expect(directConnectionReason(row, harness, "chat")).toBeTruthy();
        expect(directConnectionEndpoint(row, harness)).toBeNull();
      }
    }
  });
});

describe("authenticated OpenRouter discovery", () => {
  it("keeps disjoint first-party results and restricts each harness to its own models", async () => {
    const request = parseConnectionDraft({
      ...draft, format: "anthropic", baseUrl: "https://openrouter.ai/api/", harnesses: ["claude", "codex"],
      headers: [{ name: "x-tenant", value: "fixture-tenant" }],
    })!;
    const claude = "anthropic/claude";
    const codex = "openai/gpt";
    const result = await probeApiConnection(request, null, async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const client = url.searchParams.get("client");
      if (init?.method !== "GET" || init.body || init.redirect !== "manual" || url.origin + url.pathname !== router + "/models/user"
        || headers.get("authorization") !== `Bearer ${draft.key}` || headers.has("x-api-key")
        || (client !== "claude_code" && client !== "codex")) return new Response(null, { status: 403 });
      return Response.json({ data: [{ id: client === "claude_code" ? claude : codex }, { id: draft.key }, { id: "fixture-tenant" }] });
    }, new AbortController().signal);
    expect(result).toEqual({ ok: true, models: [claude, codex], modelsByHarness: { claude: [claude], codex: [codex] } });
    if (!result.ok || !result.models) throw new Error("Expected a model list");
    const row = { ...connection(), models: result.models, modelsByHarness: result.modelsByHarness };
    // A listed model does not override the user's narrower saved selection.
    const restricted = { ...row, models: [claude] };
    expect(directConnectionEndpoint(restricted, "codex", codex)).toBeNull();
    for (const harness of ["codex", "claude"] as const) {
      const allowed = harness === "claude" ? claude : codex;
      const blocked = harness === "claude" ? codex : claude;
      expect(directConnectionReason(row, harness, "chat", allowed)).toBeNull();
      expect(directConnectionEndpoint(row, harness, allowed)).toBeTruthy();
      expect(directConnectionReason(row, harness, "cli", blocked)).toBeTruthy();
      expect(directConnectionEndpoint(row, harness, blocked)).toBeNull();
    }
  });

  it("distinguishes no client matches from missing hints even when the whole list is empty", async () => {
    const result = await probeApiConnection({ ...draft, harnesses: ["codex"] }, null, async input => {
      if (String(input) !== router + "/models/user?client=codex") return new Response(null, { status: 403 });
      return Response.json({ data: [] });
    }, new AbortController().signal);
    expect(result).toEqual({ ok: true, models: [], modelsByHarness: { codex: [] } });
    const row = { ...connection(), modelsByHarness: { codex: [] } };
    expect(directConnectionReason(row, "codex", "chat", model)).toBeTruthy();
    expect(directConnectionEndpoint(row, "codex", model)).toBeNull();
    expect(directConnectionEndpoint(row, "claude", model)).toBeTruthy();
    expect(directConnectionReason(row, "codex", "chat")).toBeNull();
  });

  it.each(["opencode", "copilot"] as const)("adds the account catalog for %s without widening Codex", async harness => {
    const result = await probeApiConnection({ ...draft, harnesses: ["codex", harness] }, null, async input => {
      if (String(input) === router + "/models/user?client=codex") return Response.json({ data: [{ id: model }] });
      if (String(input) === router + "/models/user") return Response.json({ data: [{ id: "other" }, { id: model }] });
      return new Response(null, { status: 403 });
    }, new AbortController().signal);
    expect(result).toEqual({ ok: true, models: ["other", model], modelsByHarness: { codex: [model] } });
  });

  it("shares a single account lookup for OpenCode and Copilot and skips it when no agents are enabled", async () => {
    let lookups = 0;
    const list = (harnesses: ConnectionDraft["harnesses"]) => probeApiConnection({ ...draft, harnesses }, null, async input => {
      lookups++;
      if (String(input) !== router + "/models/user") return new Response(null, { status: 403 });
      return Response.json({ data: [{ id: model }] });
    }, new AbortController().signal);
    expect((await list([])).ok).toBe(false);
    expect(lookups).toBe(0);
    expect(await list(["opencode", "copilot"])).toEqual({ ok: true, models: [model] });
    expect(lookups).toBe(1);
    expect(await list(undefined)).toEqual({ ok: true, models: [model] });
  });

  it("never returns partial hints when the combined byte budget is exhausted", async () => {
    const full = JSON.stringify({ data: [{ id: model }] }).padEnd(MAX_MODEL_LIST_BYTES);
    const result = await probeApiConnection({ ...draft, harnesses: ["claude", "codex", "copilot"] }, null,
      async () => new Response(full), new AbortController().signal);
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty("models");
    expect(result).not.toHaveProperty("modelsByHarness");
  });

  it("never falls back to public or partial results if one client is denied", async () => {
    const result = await probeApiConnection({ ...draft, harnesses: ["claude", "codex"] }, null, async input => {
      if (String(input) === router + "/models/user?client=codex") return new Response(draft.key, { status: 403 });
      return Response.json({ data: [{ id: model }] });
    }, new AbortController().signal);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain(draft.key);
  });
});
