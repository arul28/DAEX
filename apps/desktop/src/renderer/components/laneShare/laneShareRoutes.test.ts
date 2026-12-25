import { afterEach, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { laneShareTopologyKey, laneTypeOnCheckouts, ownSharesAcrossCheckouts, pinsForRequest, type LaneShareTopology } from "./laneShareRoutes";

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
  localProjects: [],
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

/**
 * Which folders a request's answer is sent to, main first. A clone this window
 * never opened can hold the lane. A Git worktree opened as a project can too:
 * left out, nothing could answer for its shares; first, it would answer for the
 * repository.
 */
const here = "this-key";
const repoKey = "repo:github.com/example/repo";
const worktreeOf = { rootPath: "/work/main", displayName: "main" };
const folder = (rootPath: string, over: Record<string, unknown> = {}) =>
  ({ rootPath, displayName: "repo", lastOpenedAt: "", exists: true, kind: "local", gitOriginUrl: origin, ...over });
const accountCopy = (rootPath: string, over: Record<string, unknown> = {}) =>
  ({ checkoutId: rootPath, machineKey: here, rootPath, isMain: false, ...over });
const localTopology = {
  ...topology,
  activePin: null,
  thisMachineKey: here,
  projects: [{ id: "ap_1", name: "repo", repoKey, aliases: [], copies: [accountCopy("/work/published-worktree", { isMain: true }), accountCopy("/work/second"), accountCopy("/work/main", { isMain: true })] }],
  localProjects: [
    folder("/work/published-worktree", { worktreeOf }),
    folder("/work/worktree", { worktreeOf }),
    folder("/work/main/"),
    folder("/work/cli-only"),
    folder("/work/unplugged", { exists: false }),
    folder("/work/other", { gitOriginUrl: "https://github.com/example/other.git" }),
  ],
} as unknown as LaneShareTopology;

it("reaches every clone on this computer, also one only its brain knows, then its worktrees", () => {
  expect(pinsForRequest({ machineKey: here, repoKey }, localTopology).map((route) => route.pin.rootPath))
    .toEqual(["/work/main", "/work/second", "/work/cli-only", "/work/published-worktree", "/work/worktree"]);
});

it("reaches another computer's worktree after its clones, also one marked main", () => {
  const [box] = topology.connections;
  const connections = [{ ...box!, projects: [{ ...box!.projects[0]!, projectId: "worktree", rootPath: "/box/worktree", isMain: true, worktreeOf }, ...box!.projects] }];
  expect(pinsForRequest({ machineKey: "box-key", repoKey }, { ...topology, connections }).map((route) => route.pin.rootPath))
    .toEqual(["/box/tab", "/box/sibling", "/box/worktree"]);
});

it("reads the requests again when a folder changes, not when the lists change order", () => {
  const key = laneShareTopologyKey(localTopology);
  const [box] = localTopology.connections;
  const withBox = (projects: unknown[]) => ({ ...localTopology, connections: [{ ...box!, projects }] }) as unknown as LaneShareTopology;
  expect(laneShareTopologyKey({ ...withBox([...box!.projects].reverse()), localProjects: [...localTopology.localProjects].reverse(), tabsKey: "another tab order" })).toBe(key);
  expect(laneShareTopologyKey({ ...localTopology, localProjects: localTopology.localProjects.map((entry) => ({ ...entry, worktreeOf: undefined })) })).not.toBe(key);
  expect(laneShareTopologyKey(withBox(box!.projects.map((project, index) => (index === 0 ? { ...project, projectId: "replaced" } : project))))).not.toBe(key);
});

// The main checkout's warning depends on it, and a folder copied with its `.ade` lists the same lane ids.
it("takes a lane's type only from the checkout it is on, however its key is spelled", () => {
  const state = {
    projectBinding: { key: "local:/work/main" },
    lanes: [{ id: "lane", laneType: "worktree" }],
    crossMachineLanesByMachineId: { box: { binding: { key: tab.key }, lanes: [{ id: "lane", laneType: "primary" }] } },
  };
  expect(laneTypeOnCheckouts("lane", [{ key: "local:/work/main/" }], state)).toBe("worktree");
  expect(laneTypeOnCheckouts("lane", [tab], state)).toBe("primary");
  expect(laneTypeOnCheckouts("lane", [sibling], state)).toBeNull();
});

it("finds the clone that holds a share before this tab's own origin is known", async () => {
  const tabHere: OpenProjectBinding = { kind: "local", key: "local:/work/second", rootPath: "/work/second", displayName: "repo" };
  vi.stubGlobal("window", { ade: { laneShare: { list: async (_args: unknown, pin: OpenProjectBinding) => ({ shares: [share("theirs", { local: pin.rootPath === "/work/cli-only", machineKey: here })] }) } } });
  const { owners } = await ownSharesAcrossCheckouts(tabHere, [share("theirs", { machineKey: here })], { ...localTopology, activePin: tabHere });
  expect(owners.get("theirs")?.rootPath).toBe("/work/cli-only");
});
