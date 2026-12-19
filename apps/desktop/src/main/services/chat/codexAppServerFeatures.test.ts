import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseCodexServerVersion } from "./agentChatService";
import {
  buildCodexDynamicToolSpecs,
  codexDeferCtoTool,
  codexModelSupportsToolSearch,
} from "./codexCtoToolDeferral";
import {
  createCtoOperatorTools,
  filterCtoCompactAdvertisedTools,
  type CtoOperatorToolDeps,
} from "../ai/tools/ctoOperatorTools";
import type { CtoToolPack } from "../ai/tools/ctoToolPacks";
import {
  PINNED_CODEX_APP_SERVER_VERSION,
  codexServerSupportsAccountVoiceSettings,
  codexServerSupportsBackgroundTerminals,
  codexServerSupportsDeferGoalContinuation,
  codexServerSupportsGoalMutationOrigin,
  codexServerSupportsLocalAudio,
  codexServerSupportsMemoryRpc,
  codexServerSupportsPaginatedHistory,
  codexServerSupportsThreadQueue,
  codexServerSupportsThreadRevert,
  codexServerSupportsThreadSample,
  codexServerSupportsThreadSettings,
  codexServerSupportsUserShell,
} from "./codexAppServerFeatures";

describe("codex app-server feature gates", () => {
  it("keeps 0.144 on the old rewind/rollback path", () => {
    const v144 = parseCodexServerVersion("codex/0.144.5");
    expect(codexServerSupportsPaginatedHistory(v144)).toBe(false);
    expect(codexServerSupportsThreadQueue(v144)).toBe(false);
    expect(codexServerSupportsThreadRevert(v144)).toBe(false);
  });

  it("unlocks 0.149 surfaces", () => {
    const v149 = parseCodexServerVersion("codex/0.149.1");
    expect(codexServerSupportsPaginatedHistory(v149)).toBe(true);
    expect(codexServerSupportsDeferGoalContinuation(v149)).toBe(true);
    expect(codexServerSupportsThreadQueue(v149)).toBe(true);
    expect(codexServerSupportsThreadSettings(v149)).toBe(true);
    expect(codexServerSupportsThreadRevert(v149)).toBe(true);
    expect(codexServerSupportsBackgroundTerminals(v149)).toBe(true);
    expect(codexServerSupportsUserShell(v149)).toBe(true);
    expect(codexServerSupportsMemoryRpc(v149)).toBe(true);
  });

  it("pins the app-server version ADE ships", () => {
    // The gates below are written against the app-server ADE installs, so the
    // declared pin and `ade-cli`'s Codex dependency must move together: when
    // one is bumped alone, ADE sends or withholds RPCs the binary disagrees
    // about. Read the real dependency instead of repeating its literal here.
    const cliPackagePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../../ade-cli/package.json",
    );
    const cliPackage = JSON.parse(fs.readFileSync(cliPackagePath, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(cliPackage.dependencies?.["@openai/codex"]).toBe(PINNED_CODEX_APP_SERVER_VERSION);
  });

  it("does not invent support when the user-agent is missing", () => {
    expect(codexServerSupportsThreadQueue(null)).toBe(false);
    expect(codexServerSupportsThreadRevert(null)).toBe(false);
  });

  it("gates the goal mutation `origin` on 0.162, and on nothing older", () => {
    // The server reads a missing provenance as "no user authorization", so this
    // gate is what keeps older servers exactly as they behaved before the field
    // existed rather than sending them one they do not know.
    expect(codexServerSupportsGoalMutationOrigin(parseCodexServerVersion("codex/0.161.0"))).toBe(false);
    expect(codexServerSupportsGoalMutationOrigin(parseCodexServerVersion("codex/0.162.0"))).toBe(true);
    expect(codexServerSupportsGoalMutationOrigin(parseCodexServerVersion("codex/0.162.1"))).toBe(true);
    expect(codexServerSupportsGoalMutationOrigin(null)).toBe(false);
  });

  it("gates `thread/sample` on 0.164, and on nothing older", () => {
    // A server that predates the experimental method answers "method not
    // found"; asking anyway turns every helper failure into a wasted round trip
    // before the fallback gives up, so the gate has to hold exactly at 0.164.
    expect(codexServerSupportsThreadSample(parseCodexServerVersion("codex/0.162.1"))).toBe(false);
    expect(codexServerSupportsThreadSample(parseCodexServerVersion("codex/0.163.0"))).toBe(false);
    expect(codexServerSupportsThreadSample(parseCodexServerVersion("codex/0.164.0"))).toBe(true);
    expect(codexServerSupportsThreadSample(null)).toBe(false);
  });

  it("gates `account/voiceSettings/*` on 0.174, and on nothing older", () => {
    expect(codexServerSupportsAccountVoiceSettings(parseCodexServerVersion("codex/0.173.0"))).toBe(false);
    expect(codexServerSupportsAccountVoiceSettings(parseCodexServerVersion("codex/0.174.0"))).toBe(true);
    expect(codexServerSupportsAccountVoiceSettings(parseCodexServerVersion("codex/0.177.1"))).toBe(true);
    expect(codexServerSupportsAccountVoiceSettings(null)).toBe(false);
  });

  it("gates `localAudio` input blocks on 0.177, and on nothing older", () => {
    expect(codexServerSupportsLocalAudio(parseCodexServerVersion("codex/0.176.0"))).toBe(false);
    expect(codexServerSupportsLocalAudio(parseCodexServerVersion("codex/0.177.0"))).toBe(true);
    expect(codexServerSupportsLocalAudio(parseCodexServerVersion("codex/0.177.1"))).toBe(true);
    expect(codexServerSupportsLocalAudio(null)).toBe(false);
  });

  it("enables Codex CTO tool_search deferral only on search-capable models and falls back to compact eager tools (<128)", () => {
    for (const model of ["gpt-5.5", "openai/gpt-5.6-sol", "gpt-6-astra", "gpt-6.3-astra", "gpt-daybreak-blue-latest", "codex-auto-review"]) {
      expect(codexModelSupportsToolSearch(model)).toBe(true);
    }
    for (const model of ["gpt-5.4", "openai/gpt-5.4-mini", "gpt-5.3-codex", "gpt-5.3-codex-spark", "gpt-5.2", "o3", "", null, undefined]) {
      expect(codexModelSupportsToolSearch(model)).toBe(false);
    }
    expect(codexModelSupportsToolSearch("gpt-6.3-astra", { hasCustomRoute: true })).toBe(false);
    expect(codexModelSupportsToolSearch("gpt-5.4", { supportsSearchTool: true })).toBe(true);

    const tools = createCtoOperatorTools({
      currentSessionId: "cto-test",
    } as unknown as CtoOperatorToolDeps);

    const searchSpecs = buildCodexDynamicToolSpecs(
      tools,
      "daex_cto",
      (_name, def) => codexDeferCtoTool(def, new Set<CtoToolPack>()),
    );
    const eagerCount = searchSpecs.filter((spec) => !spec.deferLoading).length;
    expect(eagerCount).toBeGreaterThan(0);
    expect(searchSpecs.some((spec) => spec.deferLoading === true)).toBe(true);

    const withLinear = buildCodexDynamicToolSpecs(
      tools,
      "daex_cto",
      (_name, def) => codexDeferCtoTool(def, new Set<CtoToolPack>(["linear"])),
    );
    expect(withLinear.filter((spec) => !spec.deferLoading).length).toBeGreaterThan(eagerCount);

    // Non-search fallback: zero deferred tools (so Codex 0.177.4 cannot drop them) and <= 100 tools.
    const compact = filterCtoCompactAdvertisedTools(tools, new Set<CtoToolPack>(), { maxTools: 100 });
    const nonSearchSpecs = buildCodexDynamicToolSpecs(compact, "daex_cto", () => false);
    expect(nonSearchSpecs.every((spec) => spec.deferLoading === false)).toBe(true);
    expect(nonSearchSpecs.length).toBeLessThanOrEqual(100);
    expect(nonSearchSpecs.some((spec) => spec.name === "callCtoTool")).toBe(true);

    const plain = { description: "plain", inputSchema: z.object({}), execute: async () => "ok" };
    expect(codexDeferCtoTool(plain, new Set())).toBe(false);
  });
});
