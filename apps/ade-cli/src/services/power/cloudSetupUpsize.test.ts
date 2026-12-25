import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CloudProviderError } from "../../../../desktop/src/main/services/adeCloud/cloudProvider";
import { cloudDiskGrowStatePath } from "./cloudDiskGuard";
import { createCloudSetupUpsizer } from "./cloudSetupUpsize";

const OUT_OF_MEMORY = "Setup used nearly all of this computer's memory (4 GB), so ADE stopped it before the computer had to restart. Use a bigger size, or make setup use less memory, then retry.";
const LAUNCH = "launch-1";

/** Each step as a computer at it reads: its size, its memory in MB, and the size asked for. */
const STEPS = [
  { name: "Small to Medium", from: { cpu: 2, memory: 4 }, readsMb: 3_900, to: { cpu: 4, memory: 8 }, key: "medium" },
  { name: "Medium to 16 GB", from: { cpu: 4, memory: 8 }, readsMb: 7_800, to: { cpu: 4, memory: 16 }, key: "c-4x16" },
];

describe("cloud setup upsize for a lane setup that ran out of memory", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-upsize-")); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  type Answer = "starts" | "kept" | "out_of_hours" | "no_room" | "lost";
  /** This computer's brain, freshly started: its history is the file in `home`. */
  function brain(options: { from: { cpu: number; memory: number }; readsMb: number; type?: string; choice?: "default" | "picked" | "unreadable"; answer?: Answer }) {
    const resizes: unknown[] = [];
    const server = {
      getInstance: async () => ({ type: options.type ?? "default", resources: { ...options.from, disk: 8 }, metadata: {} }),
      getAccount: async () => { throw new Error("no catalog here"); },
      resizeInstance: async (...args: unknown[]) => {
        resizes.push(args);
        if (options.answer === "kept") throw new CloudProviderError("The size was picked for this launch.", "size_kept", 409, { reason: "picked" });
        if (options.answer === "out_of_hours") throw new CloudProviderError("You're out of hours.", "out_of_hours", 402);
        if (options.answer === "no_room") throw new CloudProviderError("DAEX Cloud has no room for this size right now.", "no_capacity", 503);
        if (options.answer === "lost") throw new CloudProviderError("ADE Cloud did not answer in time. Try again.", "timeout", 0);
        return "updating";
      },
    };
    const readLaunch = async () => {
      if (options.choice === "unreadable") throw new Error("network down");
      return { request: { sizeChoice: options.choice ?? "default" } };
    };
    const setup = createCloudSetupUpsizer({ instanceId: "i-1", client: async () => server as never, adeHome: home, memTotalMb: () => options.readsMb, isFull: () => options.type === "vm", readLaunch })
      .setupMemory(() => true);
    const move = async () => {
      const controller = new AbortController();
      const room = await setup.moreMemory({ launchId: LAUNCH, laneId: "lane-1", signal: controller.signal });
      controller.abort();
      return room;
    };
    return { outOfMemory: () => setup.outOfMemory({ launchId: LAUNCH, error: OUT_OF_MEMORY }), move, resizes };
  }

  // How the launch's record reads its size choice, what the account server answers the ask (a move it starts, its
  // 409 `size_kept`, a refusal, a lost answer), whether that run's setup moved up, and whether the next run of the
  // same launch at the same size may ask again.
  describe.each(STEPS)("$name", (step) => {
    it.each<[string, "default" | "picked" | "unreadable", Answer, "growing" | "refused", boolean]>([
      ["a move the server starts", "default", "starts", "growing", false],
      ["a lost answer (the move may have happened)", "default", "lost", "growing", false],
      ["a size the server keeps (picked for the launch)", "unreadable", "kept", "refused", true],
      ["a size the launch's record says was picked: never asked", "picked", "starts", "refused", true],
      ["a move refused for hours", "default", "out_of_hours", "refused", true],
      ["a move the provider has no room for", "default", "no_room", "refused", true],
    ])("%s", async (_label, choice, answer, state, asksAgain) => {
      const first = brain({ ...step, choice, answer });

      expect(first.outOfMemory()).toEqual({ upsize: true, to: step.key });
      const room = await first.move();

      expect(room?.state).toBe(state);
      // The move asked for is the next size, for this launch, as the computer's own; a picked size is never asked to move.
      expect(first.resizes).toEqual(choice === "picked" ? [] : [["i-1", step.to, { computerIdle: true, origin: "auto", launchId: LAUNCH }]]);
      if (room?.state === "refused") expect(room.error).toMatch(/^Setup used nearly all of this computer's memory .*\. \S/);
      // A move that started counts (each step once per launch); one that didn't is taken back, so a Retry asks again.
      expect(brain(step).outOfMemory().upsize).toBe(asksAgain);
    });
  });

  it("takes both steps in one launch, each once, and stops at 16 GB", async () => {
    for (const step of STEPS) {
      const at = brain(step);
      expect(at.outOfMemory()).toEqual({ upsize: true, to: step.key });
      expect((await at.move())?.state).toBe("growing");
    }
    const last = brain({ from: { cpu: 4, memory: 16 }, readsMb: 15_900 });
    expect(last.outOfMemory()).toEqual({ upsize: false, error: expect.stringMatching(/already moved this computer up for this launch/) });
    expect(last.resizes).toEqual([]);
  });

  it("a brain from before the second step moved this launch to Medium: that step stays spent, the next one is still there", () => {
    // What that brain wrote: the launch's bare id.
    const file = path.join(path.dirname(cloudDiskGrowStatePath(home)), "setup-memory-moves.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ [LAUNCH]: Date.now() }));

    expect(brain(STEPS[0]!).outOfMemory().upsize).toBe(false);
    expect(brain(STEPS[1]!).outOfMemory()).toEqual({ upsize: true, to: "c-4x16" });
  });

  it.each<[string, { from: { cpu: number; memory: number }; readsMb: number; type?: string; choice?: "picked" }]>([
    ["a full computer with 8 GB", { from: { cpu: 4, memory: 8 }, readsMb: 7_900, type: "vm" }],
    ["a full computer whose size was picked", { from: { cpu: 4, memory: 8 }, readsMb: 7_900, type: "vm", choice: "picked" }],
    ["a computer that started with 16 GB", { from: { cpu: 4, memory: 16 }, readsMb: 15_900 }],
  ])("%s is never moved, and setup fails with the guard's own sentence", async (_label, computer) => {
    const at = brain(computer);
    const verdict = at.outOfMemory();
    if (verdict.upsize) expect(await at.move()).toBeNull();
    else expect(verdict.error).toBe(OUT_OF_MEMORY);
    expect(at.resizes).toEqual([]);
  });
});
