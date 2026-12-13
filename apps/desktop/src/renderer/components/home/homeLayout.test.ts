import { describe, expect, it } from "vitest";
import { normalizeHomeLayouts } from "./homeLayout";
import {
  buildHomeProjectPickerGroups,
  canShowNoProjectOption,
  defaultHomePickerSelection,
} from "./homeProjectPickerModel";
import {
  claimHomePromptHandoff,
  clearHomePromptHandoff,
  matchesHomePromptProjectTarget,
  queueHomePromptHandoff,
} from "../../lib/homePromptHandoff";
import type { HomeProjectList, HomeProjectRow } from "../projects/homeProjectRows";

function makeProjectRow(input: {
  key: string;
  name: string;
  kind: "account" | "local";
  rootPath: string;
  remoteTargetId?: string;
  reachable?: boolean;
  gitOriginUrl?: string | null;
}): HomeProjectRow {
  const isRemote = Boolean(input.remoteTargetId);
  const rp = isRemote
    ? {
        rootPath: input.rootPath,
        displayName: input.name,
        lastOpenedAt: "2026-12-01T00:00:00.000Z",
        exists: true,
        kind: "remote" as const,
        gitOriginUrl: input.gitOriginUrl ?? null,
        remote: {
          targetId: input.remoteTargetId!,
          projectId: input.key,
          runtimeName: "Workstation",
          hostname: "workstation.local",
          gitOriginUrl: input.gitOriginUrl ?? null,
        },
      }
    : {
        rootPath: input.rootPath,
        displayName: input.name,
        lastOpenedAt: "2026-12-01T00:00:00.000Z",
        exists: true,
        kind: "local" as const,
        gitOriginUrl: input.gitOriginUrl ?? null,
      };
  return {
    key: input.key,
    kind: input.kind,
    repository: input.gitOriginUrl ? "acme/app" : null,
    computers: null,
    copies: [],
    iconDataUrl: null,
    rp,
    group: {
      id: input.key,
      displayName: input.name,
      recentKeys: [input.rootPath],
      pinned: false,
      lastOpenedAt: rp.lastOpenedAt,
      locations: [],
      primary: {
        summary: rp,
        recentKey: input.rootPath,
        machineId: input.remoteTargetId ?? "local",
        machineName: isRemote ? "Workstation" : "This computer",
        connectionState: isRemote ? (input.reachable ? "connected" : "idle") : null,
        reachable: input.reachable ?? true,
      },
    },
  };
}

describe("home layout migration and chat-first routing contracts", () => {
  it("defaults brand-new users to Chat Focus while preserving Dashboard for existing stored layouts", () => {
    const fresh = normalizeHomeLayouts(null, null);
    expect(fresh.presets[0]?.layout.mode).toBe("chat");
    expect(fresh.lastChatMode).toBe("chat");

    // Existing v2 storage without `mode` (pre-chat-first user) stays on Dashboard.
    const existingV2 = normalizeHomeLayouts(
      {
        version: 2,
        defaultStack: 2,
        activeId: "default",
        presets: [{ id: "default", name: "Default", layout: { items: [], columns: 3 } }],
      },
      null,
    );
    expect(existingV2.presets[0]?.layout.mode).toBe("dashboard");

    // Legacy v1 storage migrates onto Dashboard (zero disruption) and preserves previous layout.
    const legacyV1 = normalizeHomeLayouts(null, { items: [{ id: "clock", type: "clock", size: "s" }], columns: 3 });
    expect(legacyV1.presets[0]?.layout.mode).toBe("dashboard");
    expect(legacyV1.presets.some((preset) => preset.id === "previous")).toBe(true);

    // Explicit hybrid mode is preserved and recorded as `lastChatMode`.
    const explicitHybrid = normalizeHomeLayouts(
      {
        version: 2,
        defaultStack: 2,
        activeId: "default",
        presets: [{ id: "default", name: "Default", layout: { mode: "hybrid", items: [], columns: 3 } }],
      },
      null,
    );
    expect(explicitHybrid.presets[0]?.layout.mode).toBe("hybrid");
    expect(explicitHybrid.lastChatMode).toBe("hybrid");
  });

  it("enforces project picker defaults, Web zero-computer rules, and single-claim prompt handoff", () => {
    const emptyList: HomeProjectList = { accountRows: [], hiddenRows: [], localGroups: [], accountCount: 0 };
    const emptyGroups = buildHomeProjectPickerGroups({ list: emptyList, webMode: true });
    expect(defaultHomePickerSelection({ allProjectItems: emptyGroups.allProjectItems })).toBeNull();
    expect(canShowNoProjectOption({ webMode: true, hasOnlineWebMachine: false })).toBe(false);
    expect(canShowNoProjectOption({ webMode: true, hasOnlineWebMachine: true })).toBe(true);
    expect(canShowNoProjectOption({ webMode: false, hasOnlineWebMachine: false })).toBe(true);

    const localRow = makeProjectRow({ key: "p1", name: "Alpha", kind: "local", rootPath: "/Users/dev/alpha" });
    const offlineMachineRow = makeProjectRow({
      key: "p2",
      name: "OfflineWorkstation",
      kind: "local",
      rootPath: "/Users/dev/offline",
      remoteTargetId: "target-workstation",
      reachable: false,
      gitOriginUrl: null,
    });
    const cloudRow = makeProjectRow({
      key: "acct-1",
      name: "CloudRepo",
      kind: "account",
      rootPath: "",
      remoteTargetId: "account-no-copy",
      reachable: false,
      gitOriginUrl: "https://github.com/acme/cloud-repo",
    });
    const groups = buildHomeProjectPickerGroups({
      list: {
        accountRows: [cloudRow],
        hiddenRows: [],
        localGroups: [{ key: "local:this", label: null, computerName: "This computer", rows: [localRow, offlineMachineRow] }],
        accountCount: 1,
      },
      webMode: true,
    });
    expect(groups.machineItems.map((item) => item.displayName)).toEqual(["Alpha", "OfflineWorkstation"]);
    expect(groups.cloudItems.map((item) => item.displayName)).toEqual(["CloudRepo"]);
    expect(defaultHomePickerSelection({ allProjectItems: groups.allProjectItems, preferredRootPath: "/Users/dev/alpha" })?.id)
      .toBe("local:p1");

    clearHomePromptHandoff();
    queueHomePromptHandoff({
      text: "Fix flaky CI",
      modelId: "opencode/opencode/big-pickle",
      launch: {
        fastMode: false,
        pick: null,
        laneMode: "new-lane",
        reasoningEffort: null,
        fastTier: null,
        permissionMode: null,
      },
      target: { kind: "project", rootPath: "C:\\Repo\\Alpha", bindingKey: "local:C:\\Repo\\Alpha" },
    });
    // Personal pane and parked Cloud tabs must not claim a locally pinned handoff; exact binding claims once.
    expect(claimHomePromptHandoff((h) => h.target.kind === "personal")).toBeNull();
    expect(claimHomePromptHandoff((h) =>
      matchesHomePromptProjectTarget(h.target, {
        rootPath: "remote:acct-1",
        bindingKey: "remote:__ade_cloud__:acct-1",
        accountProjectId: "acct-1",
      }),
    )).toBeNull();
    const claimed = claimHomePromptHandoff((h) =>
      matchesHomePromptProjectTarget(h.target, { rootPath: "c:/repo/alpha", bindingKey: "local:C:\\Repo\\Alpha" }),
    );
    expect(claimed?.text).toBe("Fix flaky CI");
    expect(claimHomePromptHandoff(() => true)).toBeNull();
  });
});
