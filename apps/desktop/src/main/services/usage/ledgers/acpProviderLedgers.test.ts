import { expect, it } from "vitest";
import { antigravityDialect } from "../../chat/acpHost/acpDialects/antigravity";
import { summarizeQwenUsageRows } from "../../chat/acpHost/acpDialects/qwenUsageLedger";
import { usageSampleToEvents } from "../../chat/acpHost/acpEventTranslator";
import { buildTurnUsageRecord, observeTurnEvent, type TurnUsageObservation } from "../turnUsageLedger";
import { parsePiEntries, parseQwenUsageEntries } from "./acpProviderLedgers";

it("keeps billed Pi charges, including free requests, separate from catalog estimates", () => {
  const costs = [
    { total: 0.12, totalFromProvider: true },
    { total: 0, totalFromProvider: true },
    { total: 1, totalFromProvider: false },
    { total: 1 },
    { total: -1, totalFromProvider: true },
  ];
  const raw = costs.map((cost, id) => JSON.stringify({
    type: "message", id: String(id),
    message: { role: "assistant", model: "model", usage: { output: 30, reasoning: 15, imageOutput: 10, cost } },
  })).join("\n");
  const entries = parsePiEntries(raw, "session.jsonl");
  expect(entries.map((entry) => entry.costOverrideUsd)).toEqual([0.12, 0, undefined, undefined, undefined]);
  expect(entries.map((entry) => entry.outputTokens)).toEqual([30, 30, 30, 30, 30]);
});

it("reconciles Qwen output per request and keeps helper models apart from the main account", () => {
  const counts = { inputTokens: 100, cachedTokens: 80, outputTokens: 12, thoughtsTokens: 8 };
  const rows = [
    { ...counts, source: "main", model: "a", authType: "openai", totalTokens: 112 },
    { ...counts, source: "main", model: "b", authType: "gemini", totalTokens: 120 },
    { ...counts, source: "helper", model: "c", authType: "openai", totalTokens: 112 },
    { ...counts, source: "helper", model: "d", authType: "openai" },
  ];
  const summary = summarizeQwenUsageRows(rows, (auth) => ({ provider: "qwen", kind: "api_key", upstream: auth ?? "" }));
  expect(summary).toMatchObject({
    requestCount: 2, account: { upstream: "gemini" },
    usage: { inputTokens: 40, cacheReadTokens: 160, outputTokens: 32, reasoningTokens: 16 },
    subagents: [{ model: "c", usage: { outputTokens: 12 } }, { model: "d", usage: { outputTokens: 12 } }],
  });
  const history = parseQwenUsageEntries(rows.map((row) => JSON.stringify(row)).join("\n"), "month.jsonl");
  expect(history.map((entry) => entry.outputTokens)).toEqual([12, 20, 12, 12]);
});

it("uses the latest complete Antigravity snapshot only when the prompt lacks usage", () => {
  const turns = new Map<string, TurnUsageObservation>();
  const usage = {
    inputTokens: 20, cachedReadTokens: 80, cachedWriteTokens: 5,
    outputTokens: 15, thoughtTokens: 10, totalTokens: 120,
  };
  const read = antigravityDialect.usage.behavior;
  expect(read({ promptUsage: { inputTokens: 20, cachedReadTokens: 80 } }))
    .toMatchObject({ inputTokens: 20, cacheReadTokens: 80 });
  expect(read({ promptUsage: { ...usage, inputTokens: 105 } }))
    .toMatchObject({ inputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 5 });
  for (const turnUsage of [undefined, usage, usage, { ...usage, totalTokens: 999 }]) {
    const sample = read({
      usageUpdate: { used: 60, size: 1000, _meta: { antigravity: { turnUsage } } },
    });
    if (!sample) throw new Error("Missing context sample");
    for (const event of usageSampleToEvents(sample, "t")) observeTurnEvent(turns, "s", event, 1000);
  }
  const build = (outputTokens?: number) => buildTurnUsageRecord({
    session: { id: "s", laneId: "lane", model: "gemini", provider: "antigravity" },
    event: { type: "done", turnId: "t", status: "completed", usage: { contextTokens: 60, outputTokens } },
    observation: turns.get("s:t") ?? null, nowMs: 1001,
  });
  expect(build()).toMatchObject({
    inputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 5, outputTokens: 15, reasoningTokens: 10,
    contextTokens: 60, contextWindow: 1000, usageConfidence: "derived",
  });
  expect(build(25)).toMatchObject({ outputTokens: 25, usageConfidence: "measured" });
});
