import { describe, expect, it } from "vitest";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import type { CloudTierId } from "../../../../../account-directory/src/cloud/contract";
import { buildCloudRunnerActions, type CloudRunnerActionDeps } from "./cloudRunnerActions";

const CHAT = "chat_1";
const TIERS: CloudTierId[] = ["small", "medium", "large", "xlarge"];
const catalog = cloudCatalog({ pro: true, max: true });

/** This chat's running runner at a size of the server's, and the cards using it asks. */
function runnerAt(sizeId: string) {
  const size = catalog.sizes.find((entry) => entry.id === sizeId)!;
  const box = {
    instanceId: "r_1", machineKey: "mk_1", name: "Runner", os: "linux", state: "running", status: "running", runnerChatId: CHAT,
    type: size.type === "vm" ? "vm" : "box", resources: { cpu: size.cpu, memoryGb: size.memoryGb, diskGb: 8 },
  };
  const account = { hours: { state: "none" }, catalog };
  const cards: Array<{ deviceWork?: { asksItself?: boolean } | null }> = [];
  const { actions } = buildCloudRunnerActions({
    machines: {},
    readMachines: async () => ({ state: "ok", machines: [box], account }),
    api: () => null,
    approve: async (_approval: unknown, card: { deviceWork?: { asksItself?: boolean } | null }) => { cards.push(card); return { maker: null, choice: "confirm" }; },
    newComputerCheck: async () => account,
    outsideAgentCheck: async () => {},
    readDefaultTier: () => null,
    isOnCloudComputer: () => false,
  } as unknown as CloudRunnerActionDeps);
  const ensure = (args: Record<string, unknown>) =>
    actions.runner_ensure({ os: "linux", ...args, approval: { by: "agent", chatSessionId: CHAT } });
  return { ensure, cards };
}

// A chat keeps one Linux runner, and the size a command names is a minimum: a
// runner that isn't enough is refused before the work starts on it, and one
// that is enough is used, whatever its size is called.
describe("a chat's runner standing in for the size a command names", () => {
  it.each<[string, CloudTierId[]]>([
    ["c-2x4", ["small"]],
    ["c-4x8", ["small", "medium"]],
    ["c-4x16", ["small", "medium"]],
    ["c-4x32", ["small", "medium"]],
    ["vm-2x4", ["small"]],
    ["vm-2x8", ["small"]],
    ["vm-4x8", ["small", "medium", "large"]],
    ["vm-4x16", TIERS],
    ["vm-4x32", TIERS],
    ["vm-8x32", TIERS],
  ])("a %s runner stands in for %j", async (sizeId, enoughFor) => {
    const { ensure } = runnerAt(sizeId);
    const used: CloudTierId[] = [];
    for (const size of TIERS) {
      const answer = await ensure({ size }).then(() => null, (error: Error) => error.message);
      if (answer === null) used.push(size);
      else expect(answer).toContain(`before starting a ${size} runner`);
    }
    expect(used).toEqual(enoughFor);
  });

  it("covers every size the server has", () => {
    expect(catalog.sizes.map((size) => size.id).sort()).toEqual(["c-2x4", "c-4x16", "c-4x32", "c-4x8", "vm-2x4", "vm-2x8", "vm-4x16", "vm-4x32", "vm-4x8", "vm-8x32"]);
  });

  it("says a standard computer isn't a full one, not that it is smaller, when only that is missing", async () => {
    await expect(runnerAt("c-4x32").ensure({ size: "large" })).rejects.toThrow("This chat already has a standard 4 CPU, 32 GB DAEX Cloud runner, which isn't a full computer like large.");
    await expect(runnerAt("vm-2x8").ensure({ size: "medium" })).rejects.toThrow("This chat already has a full 2 CPU, 8 GB DAEX Cloud runner, which is smaller than medium.");
  });

  // Android's card names a Large and its price; a runner that costs more asks for itself.
  it.each([["vm-2x8", undefined], ["vm-4x8", undefined], ["vm-4x16", true], ["vm-8x32", true]])("Android on a %s runner asks on its own card: %s", async (sizeId, asksItself) => {
    const { ensure, cards } = runnerAt(sizeId);
    await ensure({ deviceKind: "android" });
    expect(cards.map((card) => card.deviceWork?.asksItself)).toEqual([asksItself]);
  });
});
