import { describe, expect, it } from "vitest";
import type { ApiConnection } from "../../../../shared/apiConnections";
import { applyConnectionChange, emptyConnectionPreferences } from "../../../../shared/connectionPreferences";
import { decodeConnectionRoute } from "../../../../shared/connectionRoute";
import { isFreeModel } from "../../../../shared/freeModels";
import { getModelById, MODEL_REGISTRY } from "../../../../shared/modelRegistry";
import {
  apiConnectionModelRows,
  buildPickerConnections,
  consoleModelRows,
  initialSourceConnection,
  listedConsoleModels,
  mixedPageConnection,
  openCodeServiceGroup,
  pickerConnectionSelection,
  pickerModelId,
  pickerRowBlock,
  pickerRowIsActive,
  pickerRowKey,
  withConsoleInventory,
  withPickerConnection,
  type PickerConnectionInputs,
} from "./pickerConnections";

const WORK = "11111111-1111-4111-8111-111111111111";
const HOME = "22222222-2222-4222-8222-222222222222";
const CLOUD = "__ade_cloud__";

function openRouter(id: string, over: Partial<ApiConnection> = {}): ApiConnection {
  return {
    id, name: id === WORK ? "Work" : "Home", format: "chat", baseUrl: "https://openrouter.ai/api/v1",
    where: { mode: "everywhere", machines: [] }, models: ["openai/gpt-5"], revision: "r1", keyTail: "abcd",
    headerNames: [], harnesses: ["codex"], ...over,
  };
}

function build(over: Partial<PickerConnectionInputs> = {}) {
  return buildPickerConnections({
    machineKey: "mac", mode: "chat", preferences: emptyConnectionPreferences(),
    connections: [openRouter(WORK), openRouter(HOME)],
    accounts: { codex: [{ id: "codex", label: "me@example.com", isDefault: true, signedIn: true }] },
    nativeKeys: { openai: { status: "manual", keyVersion: "k1" } },
    ...over,
  });
}

function codex(over?: Partial<PickerConnectionInputs>) {
  const view = build(over).harnesses.codex!;
  const source = (id: string) => view.sources.find((entry) => entry.id === id)!;
  return { view, source, open: (id: string) => initialSourceConnection(source(id), { active: over?.active ?? null, harness: "codex", preferred: view.preferred?.[id] })! };
}

const model = MODEL_REGISTRY.find((entry) => entry.family === "openai" && !entry.deprecated)!;

describe("picker connections", () => {
  it("gives one model a different identity and launch choice for each payer", () => {
    const { source, open } = codex();
    const plan = withPickerConnection(getModelById(model.id)!, open("chatgpt"));
    const key = withPickerConnection(getModelById(model.id)!, open("openai"));
    const [routed] = apiConnectionModelRows(source("openrouter").connections[1]!);

    expect(new Set([plan, key, routed!].map(pickerRowKey)).size).toBe(3);
    expect(pickerConnectionSelection(plan)).toEqual({ connection: { harness: "codex", source: "chatgpt", id: "account:codex" } });
    expect(pickerConnectionSelection(key)).toEqual({
      connection: { harness: "codex", source: "openai", id: "key:openai:default", keyVersion: "k1" }, credentialId: "default",
    });
    const pick = pickerConnectionSelection(routed!)!;
    expect(decodeConnectionRoute(pick.presetId)).toEqual({ harness: "codex", id: HOME, revision: "r1", model: "openai/gpt-5" });

    // A paid row keeps the provider's exact ID and never passes for a free model.
    const raw = "opencode/opencode/big-pickle";
    const [paid] = apiConnectionModelRows({ ...source("openrouter").connections[0]!, api: openRouter(WORK, { models: [raw] }) });
    expect(isFreeModel(paid!)).toBe(false);
    expect(pickerModelId(paid!)).toBe(raw);
    expect(decodeConnectionRoute(pickerConnectionSelection(paid!)!.presetId)?.model).toBe(raw);

    const active = pickerConnectionSelection(key)!.connection;
    expect([plan, key].map((row) => pickerRowIsActive(row, model.id, active))).toEqual([false, true]);
    // The key was replaced after the pick: its row is no longer this chat's choice.
    expect(pickerRowIsActive(key, model.id, { ...active, keyVersion: "k0" })).toBe(false);
  });

  it("keeps a saved choice that cannot run instead of moving to another payer", () => {
    const target = { machineKey: "mac", harness: "codex" as const };
    let preferences = applyConnectionChange(emptyConnectionPreferences(), {
      ...target, kind: "default", selection: { source: "openrouter", id: `api:${HOME}` }, forNewChats: false,
    });
    preferences = applyConnectionChange(preferences, { ...target, kind: "enabled", id: `api:${HOME}`, enabled: false });

    const off = codex({ preferences }).open("openrouter");
    expect(off).toMatchObject({ id: `api:${HOME}`, blocked: { kind: "off" } });
    expect(pickerRowBlock(apiConnectionModelRows(off)[0]!, "chat")?.kind).toBe("off");
    expect(codex({ preferences, connections: [openRouter(WORK)] }).open("openrouter")).toMatchObject({ id: `api:${HOME}`, blocked: { kind: "missing" } });
    // Off covers new chats only, and a running chat keeps only the key it started with.
    const active = { harness: "codex" as const, source: "openrouter", id: `api:${HOME}` as const, keyVersion: "r1" };
    expect(codex({ preferences, active, existingChat: true }).open("openrouter").blocked).toBeNull();
    expect(codex({ preferences, active: { ...active, keyVersion: "r0" }, existingChat: true }).open("openrouter").blocked?.kind).toBe("off");
    expect(codex({ preferences: applyConnectionChange(emptyConnectionPreferences(), { ...target, machineKey: "pc", kind: "enabled", id: `api:${HOME}`, enabled: false }) })
      .source("openrouter").connections.every((entry) => !entry.blocked)).toBe(true);
  });

  it("never puts a mixed page on a key that nobody chose, also on DAEX Cloud", () => {
    const { view } = codex({ machineKey: CLOUD, nativeKeys: { openai: { status: "saved", keyVersion: "k1" } } });
    expect(mixedPageConnection(view, null)).toMatchObject({ id: "account:codex", blocked: { kind: "mode" } });
    expect(mixedPageConnection(view, { harness: "codex", source: "openai", id: "key:openai:default" })?.id).toBe("key:openai:default");
    expect(codex({ machineKey: CLOUD, mode: "cli" }).open("chatgpt").blocked).toBeNull();
  });

  it("holds every payer while the computer is not known", () => {
    const { harnesses } = build({ machineKey: "", waiting: true, accounts: {} });
    const sources = Object.values(harnesses).flatMap((view) => view.sources);
    expect(sources.length).toBeGreaterThan(0);
    for (const source of sources) {
      const blocks = source.connections.length > 0 ? source.connections.map((entry) => entry.blocked) : [source.blocked];
      expect(blocks.every((block) => block?.kind === "checking")).toBe(true);
    }
  });

  it("lists each agent's own models, and keeps the tab when it has none", () => {
    const row = openRouter(WORK, {
      harnesses: ["codex", "claude"], models: ["a/one", "b/two"], modelsByHarness: { codex: ["a/one"], claude: [] },
    });
    const { harnesses } = build({ connections: [row] });
    const connection = (harness: "codex" | "claude") =>
      harnesses[harness]!.sources.find((entry) => entry.id === "openrouter")!.connections[0]!;
    expect(apiConnectionModelRows(connection("codex")).map(pickerModelId)).toEqual(["a/one"]);
    expect(apiConnectionModelRows(connection("claude"))).toEqual([]);
    expect(connection("claude").blocked).toBeNull();
    // No list from the provider: every saved model stays.
    const unlisted = { ...connection("codex"), api: { ...row, modelsByHarness: undefined } };
    expect(apiConnectionModelRows(unlisted).map(pickerModelId)).toEqual(["a/one", "b/two"]);
  });

  it("offers a saved connection only to the agents and computers it names", () => {
    const old = openRouter(WORK, { harnesses: undefined });
    const { harnesses } = build({ connections: [old, openRouter(HOME, { where: { mode: "only", machines: ["pc"] } })] });
    expect(harnesses.opencode!.sources.map((entry) => entry.id)).toEqual(["openrouter"]);
    expect(harnesses.claude!.sources.map((entry) => entry.id)).toEqual(["claude", "anthropic"]);
    expect(harnesses.codex!.sources.find((entry) => entry.id === "openrouter")!.connections)
      .toMatchObject([{ id: `api:${HOME}`, blocked: { kind: "machine" } }]);
  });

  it("leaves out an agent's own key the account doesn't have, unless a choice still names it", () => {
    const absent = { nativeKeys: { anthropic: { status: "absent" as const } } };
    const claude = (over: Partial<PickerConnectionInputs> = {}) => build({ ...absent, ...over }).harnesses.claude!;
    expect(claude().sources.map((entry) => entry.id)).toEqual(["claude"]);
    expect(claude().addKey).toEqual({ provider: "anthropic", label: "Anthropic API" });
    expect(claude({ machineKey: CLOUD }).sources.map((entry) => entry.id)).toEqual(["claude"]);
    // An unread key is not a missing one.
    expect(claude({ nativeKeys: {} }).sources.map((entry) => entry.id)).toEqual(["claude", "anthropic"]);
    // Saved on the account, scoped off this computer: keep the tab and Allow.
    const elsewhere = claude({ nativeKeys: { anthropic: { status: "elsewhere" } } });
    expect(elsewhere.addKey).toBeUndefined();
    expect(elsewhere.sources.find((entry) => entry.id === "anthropic")?.connections[0]?.blocked)
      .toMatchObject({ kind: "machine", actionLabel: "Allow on this computer" });

    const id = "key:anthropic:default" as const;
    const preferences = applyConnectionChange(emptyConnectionPreferences(), {
      machineKey: "mac", harness: "claude", kind: "default", selection: { source: "anthropic", id }, forNewChats: false,
    });
    const active = { harness: "claude" as const, source: "anthropic", id, keyVersion: "k1" };
    for (const kept of [claude({ preferences }), claude({ active, existingChat: true })]) {
      expect(kept.sources.find((entry) => entry.id === "anthropic")?.connections).toMatchObject([{ id, blocked: { kind: "missing" } }]);
    }
    // A saved OpenAI connection on the same tab is gone. Keep the tab so the choice is explained.
    const savedApi = applyConnectionChange(emptyConnectionPreferences(), {
      machineKey: "mac", harness: "codex", kind: "default",
      selection: { source: "openai", id: `api:${WORK}` }, forNewChats: false,
    });
    const gone = build({
      nativeKeys: { openai: { status: "absent" } },
      preferences: savedApi,
      connections: [],
    }).harnesses.codex!;
    expect(gone.sources.find((entry) => entry.id === "openai")?.connections)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: `api:${WORK}`, label: "Removed key" })]));
  });

  it("routes a linked key as its own connection and never opens another payer when the link is stale", () => {
    const nativeKeyRef = { provider: "openrouter" as const, credentialId: "default", revision: "a".repeat(64) };
    const link = openRouter(WORK, { nativeKeyRef, keyTail: "••••" });
    const live = codex({ connections: [link, openRouter(HOME)] }).source("openrouter").connections[0]!;
    expect(live).toMatchObject({ id: `api:${WORK}`, blocked: null });
    const pick = pickerConnectionSelection(apiConnectionModelRows(live)[0]!)!;
    expect(pick.credentialId).toBeUndefined();
    expect(decodeConnectionRoute(pick.presetId)).toMatchObject({ id: WORK, revision: "r1" });

    const preferences = applyConnectionChange(emptyConnectionPreferences(), {
      machineKey: "mac", harness: "codex", kind: "default", selection: { source: "openrouter", id: `api:${WORK}` }, forNewChats: false,
    });
    const stale = codex({ preferences, connections: [{ ...link, where: { mode: "only", machines: [] } }, openRouter(HOME)] });
    expect(stale.open("openrouter")).toMatchObject({ id: `api:${WORK}`, blocked: { kind: "rejected" } });
  });

  it("keeps the free tier, Zen and Go apart, and holds a paid plan that has no Console key", () => {
    const zen = "opencode/opencode/claude-opus-4-6";
    const go = "opencode/opencode-go/beam-free";
    const key = openRouter(WORK, { baseUrl: "https://opencode.ai", harnesses: ["opencode"], openCodeConsole: true, models: [zen] });
    const view = build({ connections: [key] }).harnesses.opencode!;
    expect(view.sources.map((source) => source.id)).toEqual(["opencode"]);
    expect(view.missingPlans?.map((source) => [source.id, source.blocked?.kind])).toEqual([["opencode-go", "missing"]]);

    const entry = view.sources[0]!.connections[0]!;
    const listed = listedConsoleModels({ version: "fresh", providers: [{
      provider: "opencode", label: "OpenCode", remoteSignIn: "api_key", defaultModelId: null,
      models: [zen, go, "opencode/opencode/beam-free"].map(id => ({
        id, displayName: id, reasoningTiers: [], defaultReasoningEffort: null, fast: false,
      })),
    }] });
    expect(listed.map(model => model.id)).toEqual([zen, go]);
    expect(consoleModelRows(entry, [])).toEqual([]);
    const delisted = withConsoleInventory([getModelById(zen)!], listed.filter(model => model.id !== zen));
    expect(consoleModelRows(entry, delisted)).toEqual([]);
    const [row, ...rest] = consoleModelRows(entry, listed);
    expect(rest).toEqual([]);
    expect(pickerModelId(row!)).toBe(zen);
    expect(pickerConnectionSelection(row!)).toEqual({ connection: { harness: "opencode", source: "opencode", id: `api:${WORK}`, keyVersion: "r1" } });
    expect(consoleModelRows({ ...entry, source: "opencode-go" }, listed)).toEqual([]);

    const tab = (id: string) => openCodeServiceGroup(getModelById(id)!)?.label;
    expect([tab("opencode/opencode/big-pickle"), tab(zen), tab(go)]).toEqual(["Zen Free", "Zen pay-as-you-go", "Go"]);
  });
});
