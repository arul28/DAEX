import { describe, expect, it } from "vitest";
import type { ApiConnection } from "../../../../../shared/apiConnections";
import { applyConnectionChange, emptyConnectionPreferences, type ConnectionTarget } from "../../../../../shared/connectionPreferences";
import { encodeConnectionRoute } from "../../../../../shared/connectionRoute";
import { nativeKeyEndpoint, type NativeKeyRef, type NativeKeySource } from "../../../../../shared/nativeKeyLink";
import type { WhereScope } from "../../../../../shared/whereScope";
import { apiDefaultSelection, chatUsesConnection, defaultNeedsConfirm, harnessConnections } from "./connectionChoices";

const target: ConnectionTarget = { machineKey: "mac-studio", harness: "codex" };
const place = { name: "Mac Studio", keptSeparate: false };
const everywhere: WhereScope = { mode: "everywhere", machines: [] };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function connection(n: number, over: Partial<ApiConnection> = {}): ApiConnection {
  return {
    id: uuid(n), name: `Key ${n}`, format: "responses", baseUrl: "https://api.openai.com/v1", where: everywhere,
    harnesses: ["codex"], models: ["gpt-test"], keyTail: "1234", headerNames: [], revision: "r1", ...over,
  };
}
const nativeRef = (provider: NativeKeyRef["provider"]): NativeKeyRef => ({ provider, credentialId: "default", revision: "a".repeat(64) });
const nativeSource = (provider: NativeKeyRef["provider"], where = everywhere): NativeKeySource => ({ nativeKeyRef: nativeRef(provider), where });

describe("who pays for a new chat", () => {
  it("keeps the exact default after it is turned off, and never puts another key in its place", () => {
    const id = `api:${uuid(1)}` as const;
    let saved = applyConnectionChange(emptyConnectionPreferences(), { ...target, kind: "default", selection: { source: "openai", id }, forNewChats: true });
    saved = applyConnectionChange(saved, { ...target, kind: "enabled", id, enabled: false });
    expect(apiDefaultSelection(saved, target)?.id).toBe(id);
    expect(apiDefaultSelection(saved, { ...target, machineKey: "macbook" })).toBeNull();
  });

  it("doesn't move the default when another key becomes a tab's first choice", () => {
    const paid = { source: "openai", id: `api:${uuid(1)}`, keyVersion: "r1" } as const;
    let saved = applyConnectionChange(emptyConnectionPreferences(), { ...target, kind: "default", selection: paid, forNewChats: true });
    saved = applyConnectionChange(saved, { ...target, kind: "default", selection: { ...paid, id: `api:${uuid(2)}` }, forNewChats: false });
    expect(apiDefaultSelection(saved, target)).toEqual(paid);
  });

  it("asks again for a paid default with no version or an old one, and never for an account", () => {
    const paid = { source: "openai", id: "key:openai:default" } as const;
    expect(defaultNeedsConfirm({ ...paid, keyVersion: "v1" }, "v1")).toBe(false);
    expect(defaultNeedsConfirm({ ...paid, keyVersion: "v1" }, "v2")).toBe(true);
    expect(defaultNeedsConfirm({ ...paid, keyVersion: "v1" }, null)).toBe(true);
    expect(defaultNeedsConfirm(paid, undefined)).toBe(true);
    expect(defaultNeedsConfirm({ source: "chatgpt", id: "account:work" }, undefined)).toBe(false);
  });

  it("uses a saved key only in a tool that a person turned on for it", () => {
    const rows = [connection(1), connection(2, { harnesses: undefined }), connection(3, { harnesses: [] })];
    const codex = harnessConnections(rows, [], target, "codex", place);
    expect(codex.used.map((entry) => entry.row.id)).toEqual([uuid(1)]);
    expect(codex.addable.map((entry) => entry.row.id)).toEqual([uuid(2), uuid(3)]);
    const opencode = harnessConnections(rows, [], { ...target, harness: "opencode" }, "opencode", place);
    expect(opencode.used.map((entry) => entry.row.id)).toEqual([uuid(2)]);
  });

  it("shows a key that isn't allowed on this computer with its reason, and doesn't offer it", () => {
    const where: WhereScope = { mode: "only", machines: ["macbook"] };
    const { used, addable } = harnessConnections([connection(1, { where }), connection(2, { where, harnesses: [] })], [], target, "codex", place);
    expect(used[0]?.problem).toContain("Mac Studio");
    expect(addable).toEqual([]);
  });

  it("never links a tool to its own key, and offers another tool's key only while it is unlinked and allowed here", () => {
    const sources = [nativeSource("openai"), nativeSource("anthropic"), nativeSource("openrouter")];
    const offered = (keys: NativeKeySource[], rows: ApiConnection[] = []) =>
      harnessConnections(rows, keys, target, "codex", place).linkable.map((entry) => entry.source.nativeKeyRef.provider);
    expect(offered(sources)).toEqual(["openrouter"]);
    expect(offered([nativeSource("openrouter", { mode: "only", machines: ["macbook"] })])).toEqual([]);
    const link = connection(4, { ...nativeKeyEndpoint("openrouter"), nativeKeyRef: nativeRef("openrouter"), keyTail: "••••" });
    expect(offered(sources, [link])).toEqual([]);
    const own = connection(5, { nativeKeyRef: nativeRef("openai") });
    expect(harnessConnections([own], [], target, "codex", place)).toEqual({ used: [], addable: [], linkable: [] });
  });

  it("stops a link whose key was replaced", () => {
    const stale = connection(4, {
      ...nativeKeyEndpoint("openrouter"), nativeKeyRef: nativeRef("openrouter"), keyTail: "••••", where: { mode: "only", machines: [] },
    });
    expect(harnessConnections([stale], [], target, "codex", place).used[0]?.problem).toContain("changed or was removed");
  });
});

it("names only chats that are known to run on a connection", () => {
  const route = encodeConnectionRoute({ harness: "codex", id: uuid(1), revision: "r1", model: "gpt-test" });
  const chat = { provider: "codex", modelId: "gpt-test" } as Parameters<typeof chatUsesConnection>[0];
  expect(chatUsesConnection({ ...chat, presetId: route }, "codex", `api:${uuid(1)}`)).toBe(true);
  expect(chatUsesConnection({ ...chat, presetId: route, credentialId: "default" }, "codex", "key:openai:default")).toBe(false);
  expect(chatUsesConnection({ ...chat, instanceId: "work", credentialId: "default" }, "codex", "account:work")).toBe(false);
  expect(chatUsesConnection(chat, "codex", "account:work")).toBe(false);
});
