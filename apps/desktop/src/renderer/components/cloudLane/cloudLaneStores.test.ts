import { describe, expect, it, vi } from "vitest";
import type { CloudLaneLifeCallRequest, CloudLaneWithoutComputer } from "../../../shared/cloudLaneLife";
import { SAVED_CHATS_MACHINE_PREFIX } from "../../../shared/cloudSavedChats";
import { cloudTierHoldsDisk, type CloudTier, type CloudTierShape } from "../../../shared/cloudTiers";
import type { OpenProjectBinding } from "../../../shared/types/core";
import type { LaneDeletePick } from "../lanes/laneDelete/laneDeletePlan";
import { runLaneDeletes } from "../lanes/laneDelete/laneDeleteRun";
import { confirmDialog } from "../ui/dialog";
import { dismissToast, getToasts } from "../app/toast/toastStore";
import { cloudLaneWithoutComputerForBinding } from "./cloudLaneStores";
import { tierChangeComputerOf, tierChangeRefusal } from "./cloudTierChangeFacts";

function kept(laneId: string, formerInstanceId: string, formerMachineKey: string | null): CloudLaneWithoutComputer {
  return {
    laneId,
    laneName: laneId,
    projectOrigin: "github.com/acme/app",
    branchRef: `ade/${laneId}`,
    reason: "idle_cleanup",
    type: "default",
    cpu: 2,
    memoryGb: 4,
    formerInstanceId,
    formerMachineKey,
    since: 1,
  };
}

function remote(targetId: string, hostname?: string): OpenProjectBinding {
  return {
    kind: "remote",
    key: `${targetId}:project`,
    targetId,
    runtimeName: "ADE Cloud",
    transport: "paired",
    ...(hostname ? { hostname } : {}),
    projectId: "project",
    rootPath: "",
    displayName: "app",
  };
}

// The kept lane a chat's pin points at decides what the chat's Delete removes
// and which computer's queue its next message goes to.
describe("the kept lane a chat's machine pin points at", () => {
  const lanes = [
    kept("onboarding", "inst-onboarding", "MK-Onboarding"),
    kept("pricing", "inst-pricing", null),
  ];
  it.each([
    { name: "a live pin, by the old computer's id", binding: remote("conn-1", "INST-PRICING"), expected: "pricing" },
    { name: "a pin whose target is the old machine key", binding: remote("MK-Onboarding"), expected: "onboarding" },
    {
      name: "a saved chat's pin, by the key inside its cloud-saved target, in any case",
      binding: remote(`${SAVED_CHATS_MACHINE_PREFIX}mk-onboarding`),
      expected: "onboarding",
    },
    { name: "a saved chat's pin of another computer", binding: remote(`${SAVED_CHATS_MACHINE_PREFIX}mk-other`), expected: null },
    { name: "a lane with no machine key never matches an empty target", binding: remote(""), expected: null },
    {
      name: "a local pin",
      binding: { kind: "local", key: "local", rootPath: "/repo", displayName: "app" } satisfies OpenProjectBinding,
      expected: null,
    },
  ])("$name", ({ binding, expected }) => {
    expect(cloudLaneWithoutComputerForBinding(binding, lanes)?.laneId ?? null).toBe(expected);
  });
});

describe("grandfathered and legacy disks stay allowed on matching sizes (keepsItsDisk parity)", () => {
  const tiers: Record<CloudTier["id"], CloudTier> = {
    small: { id: "small", shapeId: "c-2x4", offered: true, label: "Small", type: "default", cpu: 2, memoryGb: 4, multiplierMilli: 0, adMultiplierMilli: null, diskMaxGb: 12 },
    medium: { id: "medium", shapeId: "c-4x8", offered: true, label: "Medium", type: "default", cpu: 4, memoryGb: 8, multiplierMilli: 1000, adMultiplierMilli: null, diskMaxGb: 20 },
    large: { id: "large", shapeId: "vm-4x8", offered: true, label: "Large", type: "vm", cpu: 4, memoryGb: 8, multiplierMilli: 2500, adMultiplierMilli: null, diskMaxGb: 48 },
    xlarge: { id: "xlarge", shapeId: "vm-4x16", offered: true, label: "X-Large", type: "vm", cpu: 4, memoryGb: 16, multiplierMilli: 4000, adMultiplierMilli: null, diskMaxGb: 60 },
  };
  const legacy4x32: CloudTierShape = { type: "vm", cpu: 4, memoryGb: 32 };
  const legacy2x4: CloudTierShape = { type: "vm", cpu: 2, memoryGb: 4 };
  const vm8x32: CloudTierShape = { type: "vm", cpu: 8, memoryGb: 32 };

  it.each<[string, CloudTier["id"], number, CloudTierShape | null, boolean]>([
    ["legacy vm-4x32 with 100 GB can resize down to X-Large", "xlarge", 100, legacy4x32, true],
    ["legacy vm-4x32 with 100 GB cannot drop to Large", "large", 100, legacy4x32, false],
    ["legacy vm-4x32 with 100 GB cannot move to Medium", "medium", 100, legacy4x32, false],
    ["non-legacy vm-8x32 with 80 GB cannot drop to X-Large", "xlarge", 80, vm8x32, false],
    ["legacy vm-2x4 with 64 GB can move up to Large", "large", 64, legacy2x4, true],
    ["grandfathered Large (50 GB) still fits on its own card", "large", 50, tiers.large, true],
    ["grandfathered X-Large (100 GB) still fits on its own card", "xlarge", 100, tiers.xlarge, true],
    ["grandfathered X-Large (100 GB) cannot drop to Large", "large", 100, tiers.xlarge, false],
    ["grandfathered Medium (28 GB) fits on Medium (box type) and not Small", "medium", 28, { type: "box", cpu: 4, memoryGb: 8 }, true],
    ["grandfathered Medium (28 GB) cannot drop to Small", "small", 28, { type: "box", cpu: 4, memoryGb: 8 }, false],
    ["grandfathered Large (50 GB) cannot move to Medium", "medium", 50, tiers.large, false],
    ["performance computer (80 GB) does not keep its disk on X-Large", "xlarge", 80, { type: "performance", cpu: 4, memoryGb: 16 }, false],
  ])("%s", (_label, toId, diskGb, from, fits) => {
    expect(cloudTierHoldsDisk(tiers[toId], diskGb, from)).toBe(fits);
  });

  it("tierChangeComputerOf carries shape facts so tierChangeRefusal allows legacy vm-4x32 -> X-Large", () => {
    const computer = tierChangeComputerOf({
      type: "vm",
      resources: { cpu: 4, memoryGb: 32, diskGb: 100 },
      diskUsage: null,
      state: "stopped",
    });
    const from: CloudTierShape = { type: computer.type ?? null, cpu: computer.cpu ?? null, memoryGb: computer.memoryGb ?? null };
    expect(tierChangeRefusal({ to: tiers.xlarge, computer, from })).toBeNull();
    expect(tierChangeRefusal({ to: tiers.large, computer, from })).toContain("up to 48 GB");
  });

  // The server refuses a move on a report from long before the computer last ran (`USAGE_FRESH_MS`); saying yes here first would only fail later.
  it("goes by the files' last measure for a move while it is a day old at most, and never moves a Mac", () => {
    const now = 1_750_000_000_000;
    const hour = 60 * 60_000;
    const box = (hoursOld: number, more: Partial<Parameters<typeof tierChangeComputerOf>[0]> = {}) => tierChangeComputerOf({
      type: "vm", resources: { cpu: 4, memoryGb: 8, diskGb: 48 }, state: "running",
      diskUsage: { measuredAt: now - hoursOld * hour, totalGb: 8, items: [] }, ...more,
    }, now);
    const to = tiers.medium;
    expect(tierChangeRefusal({ to, computer: box(23), from: tiers.large })).toBeNull();
    expect(tierChangeRefusal({ to, computer: box(25), from: tiers.large })).not.toBeNull();
    // Asleep since just after the measure: nothing was written meanwhile.
    expect(tierChangeRefusal({ to, computer: box(200, { state: "stopped", lastActiveAtMs: now - 199 * hour }), from: tiers.large })).toBeNull();
    // A size this app can't name is no reason to read a move as a resize that shrinks the disk.
    expect(tierChangeRefusal({ to, computer: box(1), from: null })).toBeNull();
    expect(tierChangeRefusal({ to, computer: box(1, { type: "performance", os: "mac" }), from: null })).toContain("Mac");
  });
});

vi.mock("../ui/dialog", async (original) => ({
  ...await original<typeof import("../ui/dialog")>(),
  confirmDialog: vi.fn(),
}));

it("keeps the refreshed rest and chat scope through a batch with a failed save, retry and cancellation", async () => {
  const pick = (instanceId: string, onlyChats?: string[]): LaneDeletePick => ({
    target: {
      key: instanceId, laneId: instanceId, laneName: instanceId, branchRef: null, usedBy: null,
      place: { kind: "cloud", instanceId, hasLane: true, onlyChats },
    },
    choices: { keepChats: true, localBranch: true, githubBranch: false },
    work: {
      lines: [], unchecked: false, copyKept: true, readAt: Date.now() - 61_000, message: null,
      githubBranch: null, canKeepChats: true, running: 0,
    },
    takeWork: false,
    repositoryPin: null,
  });
  const deletes: unknown[] = [];
  let rest = 100;
  const laneLife = async ({ method, args }: CloudLaneLifeCallRequest) => {
    if (method === "workState") return { unpushed: false, checkedBy: "backups", restedAt: ++rest };
    if (method !== "deleteLane") throw new Error(method);
    deletes.push(args);
    const { instanceId, withoutCopy, keepChats } = args as Record<string, unknown>;
    return withoutCopy || instanceId === "saved"
      ? { ok: true, chatsKept: keepChats }
      : { ok: false, notSaved: true, message: "Incomplete save" };
  };
  const confirm = vi.mocked(confirmDialog).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  vi.stubGlobal("window", { ade: { cloud: { laneLife } }, setTimeout: () => 0 });
  try {
    const { outcomes, done } = await runLaneDeletes({} as never, [
      pick("keep"), pick("move", ["moved-chat"]), pick("cancel"), pick("saved"),
    ]);
    const first = { instanceId: "keep", skipCheck: true, keepChats: true, onlyIfRestedAt: 101 };
    const moved = { ...first, instanceId: "move", keepChats: false, onlyChats: ["moved-chat"], onlyIfRestedAt: 102 };
    expect(deletes).toEqual([
      first, { ...first, withoutCopy: true }, moved, { ...moved, withoutCopy: true },
      { ...first, instanceId: "cancel", onlyIfRestedAt: 103 },
      { ...first, instanceId: "saved", onlyIfRestedAt: 104 },
    ]);
    expect(done).toBe(false);
    expect(outcomes.map(row => [row.deleted, !!row.keptChats, row.stays.length])).toEqual([
      [true, false, 1], [true, false, 1], [false, false, 0], [true, true, 0],
    ]);
    const result = getToasts().find(toast => toast.id === "lane-delete:keep");
    for (const row of outcomes.slice(0, 2)) expect(result?.message).toContain(row.stays[0]);
  } finally {
    dismissToast("lane-delete:keep");
    confirm.mockReset();
    vi.unstubAllGlobals();
  }
});
