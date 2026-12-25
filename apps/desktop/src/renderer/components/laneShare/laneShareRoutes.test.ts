import { afterEach, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { ownSharesAcrossCheckouts, type LaneShareTopology } from "./laneShareRoutes";

/**
 * Which checkout an edit or a revoke is sent to. A wrong owner is refused by
 * the runtime; a missing one leaves the guest connected until the next read.
 */

const origin = "https://github.com/example/repo.git";
const copy = (projectId: string): Extract<OpenProjectBinding, { kind: "remote" }> => ({
  kind: "remote",
  key: `remote:box:${projectId}`,
  targetId: "box",
  projectId,
  rootPath: `/box/${projectId}`,
  displayName: "repo",
  runtimeName: "Box",
  hostname: "box.local",
  gitOriginUrl: origin,
});
const tab = copy("tab");
const sibling = copy("sibling");
const topology = {
  activePin: tab,
  thisMachineKey: null,
  connections: [{
    state: "connected",
    target: { id: "box", name: "Box", hostname: "box.local", pairedMachine: { machineKey: "box-key" } },
    projects: [tab, sibling].map(({ projectId, rootPath }) => ({ projectId, rootPath, displayName: "repo", gitOriginUrl: origin })),
  }],
  projects: null,
  machineNames: {},
} as unknown as LaneShareTopology;
const share = (grantId: string, over: Partial<LaneShareGivenEntry>) =>
  ({ grantId, laneId: grantId, state: "active", local: false, machineKey: "box-key", repoKey: "repo:github.com/example/repo", ...over }) as LaneShareGivenEntry;

afterEach(() => { vi.unstubAllGlobals(); });

it.each<[string, Partial<LaneShareGivenEntry>, () => Promise<unknown>, { owner: string | undefined; asked: string[]; local: boolean }]>([
  ["a sibling that holds it", {}, async () => ({ shares: [share("theirs", { local: true })] }), { owner: sibling.key, asked: [sibling.key], local: true }],
  ["nobody while the sibling is unreachable", {}, async () => { throw new Error("offline"); }, { owner: undefined, asked: [sibling.key], local: false }],
  ["nobody when no sibling holds it", {}, async () => ({ shares: [share("theirs", {})] }), { owner: undefined, asked: [sibling.key], local: false }],
  ["nobody once it ended, and asks no sibling", { state: "revoked" }, async () => ({ shares: [] }), { owner: undefined, asked: [], local: false }],
  ["nobody on another computer, and asks no sibling", { machineKey: "other-key" }, async () => ({ shares: [] }), { owner: undefined, asked: [], local: false }],
])("gives a share this checkout does not hold to %s", async (_label, over, list, expected) => {
  const asked: string[] = [];
  vi.stubGlobal("window", { ade: { laneShare: { list: async (_args: unknown, pin: OpenProjectBinding) => { asked.push(pin.key); return list(); } } } });
  const { shares, owners } = await ownSharesAcrossCheckouts(tab, [share("mine", { local: true }), share("theirs", over)], topology);
  expect(owners.get("mine")?.key).toBe(tab.key);
  expect({ owner: owners.get("theirs")?.key, asked, local: shares.find((entry) => entry.grantId === "theirs")?.local }).toEqual(expected);
  expect(shares.map((entry) => entry.grantId)).toEqual(["mine", "theirs"]);
});
