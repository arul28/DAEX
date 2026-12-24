import { describe, expect, it } from "vitest";
import type { CloudModelCatalog } from "./accountCloudLaunches";
import type { CloudMentionSnapshotModels } from "./cloudMentionSnapshot";
import { compactCloudSavedModels, expandCloudSavedModels, mergeCloudRestingModels, type CloudSavedModels } from "./cloudSavedModels";
import { getModelById } from "./modelRegistry";

const SAVED_AT = Date.UTC(2026, 11, 24);
const OPUS = getModelById("anthropic/claude-opus-5-6")!;
const GO_GLM = "opencode/opencode-go/glm-5.4";
const GO_KIMI = "opencode/opencode-go/kimi-k3";
const ZEN_GPT = "opencode/opencode/gpt-6-luna";
const ROUTER = "opencode/openrouter/qwen%2Fqwen4-max";
/** Models that a key saved in DAEX adds: only their route says what runs them. */
const OWN_KEY = "opencode:cred-1:my-gpt";
const OWN_KEY_CLAUDE = "claude:cred-2:my-opus";

/** A computer's own list, as its rest save keeps it: Claude, and OpenCode with a Go and an OpenRouter sign-in. */
const saved: CloudMentionSnapshotModels = (() => {
  const row = (id: string, displayName: string, efforts: readonly string[] = [], extra: object = {}) =>
    ({ id, displayName, isAvailable: true, ...(efforts.length ? { reasoningEfforts: efforts.map((effort) => ({ effort, description: "" })) } : {}), ...extra });
  const group = (key: string, providers: Record<string, object[]>) => ({
    key,
    displayName: key,
    providers: Object.entries(providers).map(([provider, models]) => ({ key: provider, displayName: provider, badgeColor: "", modelCount: models.length, subsections: [{ key: "all", label: "All", models }] })),
  });
  return {
    groups: [
      group("claude", { anthropic: [
        row(OPUS.id, OPUS.displayName, OPUS.reasoningTiers),
        row(OWN_KEY_CLAUDE, "My Opus", ["high"], { credentialId: "cred-2", provider: "claude", runtimeModelId: "my-opus" }),
      ] }),
      group("cursor", { cursor: [row("cursor/auto", "Auto", [], { cursorAvailability: { cli: true, sdk: true } }), row("cursor/cli-only", "CLI only", [], { cursorAvailability: { cli: true, sdk: false } })] }),
      group("opencode", { "opencode-go": [row(GO_GLM, "GLM-5.4", ["low", "max"])], openrouter: [row(ROUTER, "Qwen4 Max")], openai: [row(OWN_KEY, "my-gpt", [], { credentialId: "cred-1", provider: "opencode", runtimeModelId: "my-gpt" })] }),
    ],
    truncated: false,
    asked: ["claude", "cursor", "opencode"],
  } as unknown as CloudMentionSnapshotModels;
})();

const catalog = {
  providers: [
    ["claude", [OPUS.id, "anthropic/claude-sonnet-5-6"]],
    ["codex", ["openai/gpt-6.3-astra"]],
    ["opencode", [GO_GLM, GO_KIMI, ZEN_GPT]],
  ].map(([provider, ids]) => ({ provider, models: (ids as string[]).map((id) => ({ id, displayName: `cloud ${id}`, reasoningTiers: [] })) })),
} as unknown as CloudModelCatalog;

describe("a resting DAEX Cloud computer's models", () => {
  it("come back the same from the compact form", () => {
    const compact = compactCloudSavedModels({ savedAt: SAVED_AT, models: saved })!;
    expect(compact.p).toEqual({
      claude: [OPUS.id, [OWN_KEY_CLAUDE, "My Opus", "high", { c: "cred-2", r: "claude", m: "my-opus" }]],
      cursor: [["cursor/auto", "Auto", ""]],
      opencode: { "opencode-go": [["glm-5.4", "GLM-5.4", "low,max"]], openrouter: [["qwen/qwen4-max", "Qwen4 Max", ""]], "": [[OWN_KEY, "my-gpt", "", { c: "cred-1", r: "opencode", m: "my-gpt" }]] },
    });
    const rows = expandCloudSavedModels(JSON.parse(JSON.stringify(compact)));
    expect(rows).toMatchObject({ savedAt: SAVED_AT, truncated: false, asked: ["claude", "cursor", "opencode"] });
    expect(rows!.models).toContainEqual({ id: OPUS.id, provider: "claude", source: null, displayName: OPUS.displayName, reasoningTiers: OPUS.reasoningTiers });
    expect(rows!.models).toContainEqual({ id: GO_GLM, provider: "opencode", source: "opencode-go", displayName: "GLM-5.4", reasoningTiers: ["low", "max"] });
    // Without its route, a saved key's model would run in OpenCode, without the key.
    expect(rows!.models).toContainEqual({
      id: OWN_KEY_CLAUDE, provider: "claude", source: null, displayName: "My Opus", reasoningTiers: ["high"],
      credentialId: "cred-2", providerRoute: "claude", providerModelId: "my-opus",
    });
    expect(rows!.models.map((row) => row.id)).toEqual([OPUS.id, OWN_KEY_CLAUDE, "cursor/auto", GO_GLM, ROUTER, OWN_KEY]);
  });

  it("are read from the whole copy too, which a server from before the compact form answers", () => {
    const compact = compactCloudSavedModels({ savedAt: SAVED_AT, models: saved });
    expect(expandCloudSavedModels({ version: 1, savedAt: SAVED_AT, rows: [], files: {}, models: saved })).toEqual(expandCloudSavedModels(compact));
    // The models alone carry no time: every key the account saved then counts as newer.
    expect(expandCloudSavedModels(saved)).toEqual({ ...expandCloudSavedModels(compact), savedAt: 0 });
    expect([null, {}, { savedAt: SAVED_AT, models: null }, { unchanged: true, savedAt: SAVED_AT }].map(expandCloudSavedModels)).toEqual([null, null, null, null]);
  });

  // A wrong merge hides a model the person pays for, or offers ones the computer said it can't run.
  const list = expandCloudSavedModels({ savedAt: SAVED_AT, models: saved })!;
  const key = (providers: string[], savedAt: number) => [{ providers, saved: true, savedAt }];
  const OWN = [OPUS.id, OWN_KEY_CLAUDE, "openai/gpt-6.3-astra", GO_GLM, ZEN_GPT, ROUTER, OWN_KEY, "cursor/auto"];
  const RULES: Array<[string, Partial<Parameters<typeof mergeCloudRestingModels>[0]>, string[]]> = [
    ["the computer's rows where it has some, DAEX Cloud's elsewhere, also inside OpenCode", {}, OWN],
    ["no saved list: DAEX Cloud's", { saved: null }, [OPUS.id, "anthropic/claude-sonnet-5-6", "openai/gpt-6.3-astra", GO_GLM, GO_KIMI, ZEN_GPT]],
    ["a provider it did not ask: both", { saved: { ...list, asked: ["opencode"] } }, [...OWN, "anthropic/claude-sonnet-5-6"]],
    ["an older computer, which does not say whom it asked: both", { saved: { ...list, asked: undefined } as CloudSavedModels }, [...OWN, "anthropic/claude-sonnet-5-6", GO_KIMI]],
    ["a list cut to fit: both", { saved: { ...list, truncated: true } }, [...OWN, "anthropic/claude-sonnet-5-6", GO_KIMI]],
    ["a key saved after the list: both, for its provider", { signIns: key(["opencode", "pi"], SAVED_AT + 1) }, [...OWN, GO_KIMI]],
    ["a key saved before the list changes nothing", { signIns: key(["opencode"], SAVED_AT - 1) }, OWN],
    ["the chat's own model and its presets' stay", { currentModelId: GO_KIMI, presetModelIds: ["claude:cred-1:my-model", GO_GLM] }, [...OWN, GO_KIMI, "claude:cred-1:my-model"]],
  ];
  it.each(RULES)("%s", (_case, args, ids) => {
    const merged = mergeCloudRestingModels({ saved: list, catalog, currentModelId: null, ...args });
    expect(merged.map((row) => row.id).sort()).toEqual([...ids].sort());
  });
});
