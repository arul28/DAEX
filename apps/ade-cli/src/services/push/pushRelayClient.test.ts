import { describe, expect, it } from "vitest";
import { applyAttentionScopePatchLocally, resolveAttentionScope } from "../../../../desktop/src/shared/attention/attentionScope";
import { repositoryKeys } from "../../../../desktop/src/shared/repositoryAliases";
import { DEFAULT_ATTENTION_PREFERENCES, type AttentionPreferences, type AttentionScopePatch } from "../../../../desktop/src/shared/types/attention";
import { createProjectSettingsCarry } from "./projectSettingsCarry";
import { repositorySettingsKey } from "./projectSettingsKey";
import {
  decodeAccountSettingRecord,
  decodeAccountVaultItem,
} from "./pushRelayClient";

describe("push relay account row decoders", () => {
  it("keeps settings rows with the complete wire shape", () => {
    expect(decodeAccountSettingRecord({
      scope: "all",
      key: "theme",
      value: "dark",
      updatedAt: "2026-09-16T00:00:00.000Z",
      changedAt: null,
      writerDeviceId: "device-a",
    })).toEqual({
      scope: "all",
      key: "theme",
      value: "dark",
      updatedAt: "2026-09-16T00:00:00.000Z",
      changedAt: null,
      writerDeviceId: "device-a",
    });
  });

  it("keeps a settings tombstone so peers can drop the key", () => {
    expect(decodeAccountSettingRecord({
      scope: "all",
      key: "theme",
      value: null,
      updatedAt: "2026-09-16T00:00:00.000Z",
      changedAt: null,
      writerDeviceId: null,
      deleted: true,
    })).toEqual({
      scope: "all",
      key: "theme",
      value: null,
      updatedAt: "2026-09-16T00:00:00.000Z",
      changedAt: null,
      writerDeviceId: null,
      deleted: true,
    });
  });

  it("drops settings rows with invalid identity or timestamp fields", () => {
    expect(decodeAccountSettingRecord({
      scope: "all",
      key: "theme",
      value: "dark",
      updatedAt: "not-a-timestamp",
      changedAt: null,
      writerDeviceId: null,
    })).toBeNull();
  });

  it("drops vault rows with unknown kinds or unreadable values", () => {
    expect(decodeAccountVaultItem({
      scope: "all",
      kind: "unknown",
      key: "token",
      value: "secret",
      updatedAt: "2026-09-16T00:00:00.000Z",
      writerDeviceId: null,
      refreshOwner: null,
    })).toBeNull();
    expect(decodeAccountVaultItem({
      scope: "all",
      kind: "provider_key",
      key: "token",
      value: { leaked: true },
      updatedAt: "2026-09-16T00:00:00.000Z",
      writerDeviceId: null,
      refreshOwner: null,
    })).toBeNull();
  });
});

describe("a project's notification choice after its repository's address changes", () => {
  const daex = "git.ade-app.dev/p/abcdefghijklmnopqrstuvwx";
  const github = "github.com/acme/app";
  const project = {
    id: "ap_" + "a".repeat(32), host: "github.com", repoId: 42, repoKey: `repo:${github}`, owner: "acme", name: "app",
    defaultBranch: "main", addedAt: 0, removedAt: null, mergedInto: null, aliases: [`repo:${daex}`, `repo:${github}`], copies: [],
  } as unknown as Parameters<typeof repositoryKeys>[1] extends readonly (infer Row)[] | null ? Row : never;

  it("keeps a muted project muted after Publish, never for an address GitHub gives another repository, and a cleared choice stays cleared", async () => {
    const preferences: AttentionPreferences = {
      ...DEFAULT_ATTENTION_PREFERENCES,
      projects: { [repositorySettingsKey(daex)!]: { notificationsEnabled: false } },
    };
    let githubRepoId = 7;
    const carry = () => createProjectSettingsCarry({
      relayClient: {
        getAttentionPreferences: async () => structuredClone(preferences),
        putAttentionProjectPreferences: async (_account: string, id: string, patch: AttentionScopePatch) => {
          const next = applyAttentionScopePatchLocally(preferences.projects[id], patch);
          if (Object.keys(next).length > 0) preferences.projects[id] = next;
          else delete preferences.projects[id];
        },
      },
      repositoryKeys: (own) => repositoryKeys(own, [project], { lookups: new Map([[`repo:${github}`, { repoId: githubRepoId, foundAt: 1 }]]), now: 2, freshProofMs: 10 }),
      now: () => 2,
      logger: {},
    });
    const muted = (address: string) => resolveAttentionScope(preferences, { projectIds: [repositorySettingsKey(address)] }).scopedOff;

    await carry()("account-a", [github]);
    expect(muted(github)).toBe(false);

    githubRepoId = 42;
    await carry()("account-a", [github]);
    expect(muted(github)).toBe(true);
    // A computer or an older app still on the DAEX address keeps the choice too.
    expect(muted(daex)).toBe(true);

    delete preferences.projects[repositorySettingsKey(github)!];
    await carry()("account-a", [github]);
    expect(muted(github)).toBe(false);
  });
});
