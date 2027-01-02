import { describe, expect, it } from "vitest";

import { compactFirstOffer } from "../../../shared/compactFirst";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import {
  decideParkedThreadReuse,
  lastHeardTurn,
  normalizeParkedProviderThreads,
  parkedThreadRouteKey,
  type ParkedProviderThread,
  type ParkedThreadTarget,
} from "./parkedProviderThreads";

const NOW = Date.parse("2026-12-02T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

const parked: ParkedProviderThread = {
  provider: "claude",
  pointer: { sdkSessionId: "sdk-1" },
  ref: "sdk-1",
  instanceId: "claude-work",
  presetId: null,
  credentialId: null,
  routeKey: null,
  laneWorktreePath: "/repo/lane",
  heardThroughSequence: 7,
  historyGeneration: 1,
  contextTokens: 40_000,
  lastActiveAt: new Date(NOW - 10 * 60 * 1000).toISOString(),
  cacheTtlMs: HOUR,
  parkedAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
};

const target: ParkedThreadTarget = {
  provider: "claude",
  instanceId: "claude-work",
  presetId: null,
  credentialId: null,
  routeKey: null,
  laneWorktreePath: "/repo/lane",
  historyGeneration: 1,
  contextWindowTokens: 200_000,
};

const coldAt = new Date(NOW - 2 * HOUR).toISOString();

describe("decideParkedThreadReuse", () => {
  it("resumes a persisted OpenCode thread only for its original payer and key revision", () => {
    const id = "api:00000000-0000-4000-8000-000000000001";
    const keyVersion = "vault:2+/=";
    const selection = { source: "opencode", id, keyVersion } as const;
    const pin = { openCodeSelection: selection, connectionKeyVersion: keyVersion };
    const extra = { ...pin, openCodeSelection: { ...selection, apiKey: "never-save" } };
    const route = (session: Parameters<typeof parkedThreadRouteKey>[1]) => parkedThreadRouteKey("opencode", session);
    const stored = (routeKey?: string | null) => normalizeParkedProviderThreads(JSON.parse(JSON.stringify({
      opencode: { ...parked, provider: "opencode", pointer: { providerSessionId: "oc-1" }, ref: "oc-1", routeKey },
    })))?.opencode;
    const resume = (thread: ParkedProviderThread, routeKey: string | null) =>
      decideParkedThreadReuse(thread, { ...target, provider: "opencode", routeKey }, NOW);
    const original = stored(route(extra))!;
    expect(original.routeKey).not.toContain("never-save");
    expect(original.routeKey).not.toContain(keyVersion);
    expect(resume(original, route(pin))).toEqual({ reuse: true });
    const changed = { reuse: false, reason: "route" };
    for (const choice of [
      { ...selection, source: "opencode-go" },
      { ...selection, id: "api:00000000-0000-4000-8000-000000000002" as const },
      { ...selection, keyVersion: "vault:3" },
    ]) {
      expect(resume(original, route({ openCodeSelection: choice, connectionKeyVersion: choice.keyVersion }))).toEqual(changed);
    }
    const account = (source: string, id: `account:${string}`) => route({ openCodeSelection: { source, id } });
    const native = stored(account("openai", "account:work"))!;
    expect(resume(native, account("openai", "account:work"))).toEqual({ reuse: true });
    expect(resume(native, account("openai", "account:other"))).toEqual(changed);
    expect(resume(native, account("xai", "account:work"))).toEqual(changed);
    expect(resume(native, route({}))).toEqual(changed);
    const legacy = stored(null)!;
    expect(resume(legacy, route({}))).toEqual({ reuse: true });
    expect(resume(stored()!, route({}))).toEqual({ reuse: true });
    expect(resume(stored()!, route(pin))).toEqual(changed);
    for (const invalid of [
      route({ openCodePinInvalid: true }), route({ ...pin, connectionKeyVersion: "wrong" }), route({ connectionKeyVersion: keyVersion }),
    ]) {
      expect(resume(legacy, invalid)).toEqual(changed);
      expect(resume({ ...legacy, routeKey: invalid }, invalid)).toEqual(changed);
      expect(stored(invalid)).toBeUndefined();
    }
  });

  it("keeps the request clock across a local command while advancing the replay checkpoint", () => {
    const history: AgentChatEventEnvelope[] = [
      { sessionId: "s", timestamp: coldAt, sequence: 1, event: { type: "done", turnId: "a", status: "completed",
        usage: { contextTokens: 150_000, lastRequestStartedAt: coldAt } } },
      { sessionId: "s", timestamp: parked.lastActiveAt, sequence: 2, event: { type: "done", turnId: "b", status: "completed" } },
    ];
    const heard = lastHeardTurn(history)!;
    expect(heard.heardThroughSequence).toBe(2);
    expect(decideParkedThreadReuse({ ...parked, ...heard }, target, NOW)).toEqual({ reuse: false, reason: "cold_and_large" });
    history.push({ sessionId: "s", timestamp: parked.lastActiveAt, sequence: 3,
      event: { type: "done", turnId: "c", status: "completed", usage: { inputTokens: 10 } } });
    expect(decideParkedThreadReuse({ ...parked, ...lastHeardTurn(history)! }, target, NOW)).toEqual({ reuse: true });
  });

  it("checks Codex's last request against the destination window until compaction or handoff", () => {
    const row = { sessionId: "chat", timestamp: coldAt };
    const events: AgentChatEventEnvelope[] = [
      { ...row, sequence: 1, event: { type: "codex_token_usage", usage: { last: { inputTokens: 310_000 }, total: { inputTokens: 9_000_000 } } } },
      { ...row, sequence: 2, event: { type: "done", turnId: "a", status: "completed" } },
      { ...row, sequence: 3, event: { type: "codex_context_compaction", turnId: "a", state: "failed", trigger: "auto" } },
    ];
    const heard = lastHeardTurn(events)!;
    expect(compactFirstOffer({ provider: "codex", events, now: NOW })?.contextTokens).toBe(310_000);
    const decision = decideParkedThreadReuse(
      { ...parked, ...heard, provider: "codex", cacheTtlMs: null },
      { ...target, provider: "codex" }, NOW,
    );
    expect(decision).toMatchObject({ reuse: false, reason: "too_large_for_model" });

    events.push({ ...row, sequence: 4, event: { type: "codex_context_compaction", turnId: "a", state: "completed", trigger: "auto" } });
    expect(lastHeardTurn(events)?.contextTokens).toBeNull();
    expect(compactFirstOffer({ provider: "codex", events, now: NOW })).toBeNull();

    events.push({ ...row, sequence: 5, event: { type: "model_handoff", fromProvider: "codex", toProvider: "claude" } });
    expect(lastHeardTurn(events)).toBeNull();
    events.push({ ...row, sequence: 6, event: { type: "done", turnId: "b", status: "completed", usage: { inputTokens: 310_000, outputTokens: 200 } } });
    expect(compactFirstOffer({ provider: "claude", events, now: NOW })).toBeNull();
  });

  it.each<[string, Partial<ParkedProviderThread>, Partial<ParkedThreadTarget>, string | true]>([
    ["warm and small", {}, {}, true],
    ["warm and large", { contextTokens: 150_000 }, {}, true],
    ["cold and small", { lastActiveAt: coldAt }, {}, true],
    ["cold and large", { lastActiveAt: coldAt, contextTokens: 150_000 }, {}, "cold_and_large"],
    ["a cache that never expires, large and old", { lastActiveAt: coldAt, contextTokens: 150_000, cacheTtlMs: null }, {}, true],
    ["an unknown size, cold", { lastActiveAt: coldAt, contextTokens: null }, {}, true],
    ["another provider", {}, { provider: "codex" }, "provider"],
    ["another account", {}, { instanceId: "claude-personal" }, "account"],
    ["same GitHub account", { provider: "copilot", githubUserId: 42 }, { provider: "copilot", githubUserId: 42 }, true],
    ["changed GitHub account", { provider: "copilot", githubUserId: 42 }, { provider: "copilot", githubUserId: 99 }, "account"],
    ["GitHub to local login", { provider: "copilot", githubUserId: 42 }, { provider: "copilot" }, "account"],
    ["local login to GitHub", { provider: "copilot" }, { provider: "copilot", githubUserId: 99 }, "account"],
    ["another preset", {}, { presetId: "deepseek" }, "route"],
    ["another stored key", {}, { credentialId: "key-2" }, "route"],
    ["another Pi profile", { provider: "pi", routeKey: parkedThreadRouteKey("pi", {}) },
      { provider: "pi", routeKey: parkedThreadRouteKey("pi", { piProfileId: " work " }) }, "route"],
    ["another worktree", {}, { laneWorktreePath: "/repo/other" }, "worktree"],
    ["a history rewritten since", {}, { historyGeneration: 2 }, "history_rewritten"],
    ["a thread too big for the new model", { contextTokens: 150_000 }, { contextWindowTokens: 128_000 }, "too_large_for_model"],
  ])("%s", (_label, parkedPatch, targetPatch, expected) => {
    const decision = decideParkedThreadReuse({ ...parked, ...parkedPatch }, { ...target, ...targetPatch }, NOW);
    expect(decision.reuse ? true : decision.reason).toBe(expected);
  });
});
