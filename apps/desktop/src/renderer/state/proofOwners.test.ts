import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdeAccountStatus, ComputerUseArtifactView, OpenProjectBinding } from "../../shared/types";
import { publishAccountStatus } from "../lib/account";
import { accountScope } from "./accountScopedStorage";
import type { CrossMachineMachineLanes } from "./appStore";
import { findProofOwner, forgetProofOwner, helperMachineIds, proofOwnerNow, recheckProofOwner, type ProofPeer } from "./proofOwners";

type Rows = ComputerUseArtifactView[];

const listArtifacts = vi.fn<[{ artifactId: string }, OpenProjectBinding], Promise<Rows>>();
const proof = (id: string) => ({ id, uri: `.ade/artifacts/${id}.png` }) as ComputerUseArtifactView;
const peer = (targetId: string, tier = 1, link = "1"): ProofPeer => ({
  machineName: targetId,
  tier,
  link,
  pin: {
    kind: "remote", key: `remote:${targetId}:project`, targetId, runtimeName: targetId,
    projectId: "project", rootPath: `/${targetId}`, displayName: "ADE",
  },
});
const asked = () => listArtifacts.mock.calls.map(([, pin]) => (pin as { targetId: string }).targetId);
/** `holders`: which computer has which proof. A computer in `down` rejects. */
const machines = (holders: Record<string, string[]>, down: string[] = []) => {
  listArtifacts.mockImplementation(async ({ artifactId }, pin) => {
    const targetId = (pin as { targetId: string }).targetId;
    if (down.includes(targetId)) throw new Error("The machine is not connected.");
    return holders[targetId]?.includes(artifactId) ? [proof(artifactId)] : [];
  });
};
const signIn = (userId: string) => publishAccountStatus({ signedIn: true, userId } as AdeAccountStatus);

let account = 0;
beforeEach(() => {
  vi.stubGlobal("window", { ade: { computerUse: { listArtifacts } }, setTimeout, clearTimeout });
  // Each test is another account, which also drops what the last one kept.
  accountScope();
  signIn(`user-${++account}`);
});
afterEach(() => {
  listArtifacts.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("findProofOwner", () => {
  it("finds the proof on another computer and asks nobody again", async () => {
    machines({ windows: ["p1"] });
    const peers = [peer("macbook"), peer("windows")];
    expect(await findProofOwner("p1", peers)).toMatchObject({ status: "found", owner: { machineName: "windows" } });
    expect(proofOwnerNow("p1")?.pin).toBe(peers[1]!.pin);
    listArtifacts.mockClear();
    expect((await findProofOwner("p1", peers)).status).toBe("found");
    expect(listArtifacts).not.toHaveBeenCalled();
  });

  it("asks a helper's computer first, and a computer that holds another cited proof before the rest", async () => {
    machines({ windows: ["p1", "p2"] });
    await findProofOwner("p1", [peer("macbook"), peer("windows", 0)]);
    expect(asked()).toEqual(["windows"]);
    listArtifacts.mockClear();
    await findProofOwner("p2", [peer("macbook"), peer("windows")]);
    expect(asked()).toEqual(["windows"]);
  });

  it("says absent only when every computer answered, and does not ask those again at once", async () => {
    machines({}, ["windows"]);
    const peers = [peer("macbook"), peer("windows")];
    expect(await findProofOwner("gone", peers)).toEqual({ status: "unanswered", machineNames: ["windows"] });
    machines({});
    listArtifacts.mockClear();
    expect(await findProofOwner("gone", peers)).toEqual({ status: "absent" });
    expect(asked()).toEqual(["windows"]);
    expect(proofOwnerNow("gone")).toBeNull();
    // A new connection is a new question: the proof can be there by now.
    machines({ macbook: ["gone"] });
    expect((await findProofOwner("gone", [peer("macbook", 1, "2")])).status).toBe("found");
  });

  it("forgets the owner when the proof was deleted there, not when that computer gives no answer", async () => {
    machines({ windows: ["p1"] });
    await findProofOwner("p1", [peer("windows")]);
    const owner = proofOwnerNow("p1")!;
    machines({}, ["windows"]);
    await recheckProofOwner(owner);
    expect(proofOwnerNow("p1")).toBe(owner);
    machines({});
    await recheckProofOwner(owner);
    expect(proofOwnerNow("p1")).toBeNull();
  });

  it("passes over a copy that has the record but not its file", async () => {
    listArtifacts.mockImplementation(async (_args, pin) => [
      { ...proof("p1"), availability: (pin as { targetId: string }).targetId === "macbook" ? "missing_file" : "available" },
    ]);
    const peers = [peer("macbook", 0), peer("windows")];
    expect(await findProofOwner("p1", peers)).toMatchObject({ status: "found", owner: { machineName: "windows" } });
  });

  it("keeps an answer that comes after the timeout", async () => {
    vi.useFakeTimers();
    let answer: (rows: Rows) => void = () => undefined;
    listArtifacts.mockImplementation(() => new Promise<Rows>((resolve) => { answer = resolve; }));
    const search = findProofOwner("slow", [peer("windows")]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await search).toEqual({ status: "unanswered", machineNames: ["windows"] });
    answer([proof("slow")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(proofOwnerNow("slow")?.machineName).toBe("windows");
  });

  it("keeps nothing for another account, not even an answer still on its way", async () => {
    machines({ windows: ["p1"] });
    await findProofOwner("p1", [peer("windows")]);
    let answer: (rows: Rows) => void = () => undefined;
    listArtifacts.mockImplementation(() => new Promise<Rows>((resolve) => { answer = resolve; }));
    const search = findProofOwner("p2", [peer("windows"), peer("cloud", 2)]);
    signIn("someone-else");
    expect(proofOwnerNow("p1")).toBeNull();
    answer([proof("p2")]);
    expect((await search).status).toBe("unanswered");
    expect(proofOwnerNow("p2")).toBeNull();
  });

  it("searches again once the computer's address is forgotten", async () => {
    machines({ windows: ["p1"], "windows-paired-again": ["p1"] });
    await findProofOwner("p1", [peer("windows")]);
    forgetProofOwner(proofOwnerNow("p1")!);
    await findProofOwner("p1", [peer("windows-paired-again")]);
    expect(proofOwnerNow("p1")?.machineName).toBe("windows-paired-again");
  });
});

it("knows the computers of a Lead's helpers, and of theirs", () => {
  const machine = (machineId: string, sessions: object[]) =>
    ({ machineId, targetId: machineId, sessions }) as unknown as CrossMachineMachineLanes;
  const ids = helperMachineIds("lead", {
    windows: machine("windows", [{ id: "helper", orchestrationParentSessionId: "remote:studio-device:lead" }]),
    linux: machine("linux", [{ id: "helpers-helper", launchedBySessionId: "helper" }]),
    macbook: machine("macbook", [{ id: "other", orchestrationParentSessionId: "another-lead" }]),
  });
  expect([...ids].sort()).toEqual(["linux", "windows"]);
});
