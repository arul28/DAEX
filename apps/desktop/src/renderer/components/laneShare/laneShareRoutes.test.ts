import { afterEach, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import { ownSharesAcrossCheckouts, pinsForRequest, type LaneShareTopology } from "./laneShareRoutes";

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
 * Which folders a request's answer is sent to, main first. A Git worktree holds
 * no lane of its own; a clone this window never opened can hold the lane.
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

it("reaches every clone on this computer, also one only its brain knows, and no worktree", () => {
  expect(pinsForRequest({ machineKey: here, repoKey }, localTopology).map((route) => route.pin.rootPath))
    .toEqual(["/work/main", "/work/second", "/work/cli-only"]);
});

it("reaches no worktree on another computer", () => {
  const [box] = topology.connections;
  const connections = [{ ...box!, projects: [...box!.projects, { ...box!.projects[0]!, projectId: "worktree", rootPath: "/box/worktree", isMain: true, worktreeOf }] }];
  expect(pinsForRequest({ machineKey: "box-key", repoKey }, { ...topology, connections }).map((route) => route.pin.rootPath).sort())
    .toEqual(["/box/sibling", "/box/tab"]);
});

it("finds the clone that holds a share before this tab's own origin is known", async () => {
  const tabHere: OpenProjectBinding = { kind: "local", key: "local:/work/second", rootPath: "/work/second", displayName: "repo" };
  vi.stubGlobal("window", { ade: { laneShare: { list: async (_args: unknown, pin: OpenProjectBinding) => ({ shares: [share("theirs", { local: pin.rootPath === "/work/cli-only", machineKey: here })] }) } } });
  const { owners } = await ownSharesAcrossCheckouts(tabHere, [share("theirs", { machineKey: here })], { ...localTopology, activePin: tabHere });
  expect(owners.get("theirs")?.rootPath).toBe("/work/cli-only");
});
