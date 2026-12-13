import { describe, expect, it } from "vitest";
import { MAX_UNATTENDED_SCOUT_WAKES, createScoutWakeChain } from "./scoutWakeChain";

function memoryKv() {
  const values = new Map<string, unknown>();
  return {
    getJson: (key: string) => structuredClone(values.get(key) ?? null),
    setJson: (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
  };
}

// The wake chain is what ends a scout <-> child (or scout <-> scout) loop
// while nobody watches: it must stop at its depth, survive a restart, and
// start over only when the person types.
describe("scout wake chain", () => {
  it("stops automatic wakes at the depth, keeps the count across a restart, and a human message resets it", () => {
    const db = memoryKv();
    const chain = createScoutWakeChain({ db });
    for (let index = 0; index < MAX_UNATTENDED_SCOUT_WAKES - 1; index += 1) {
      expect(chain.admit("scout-a")).toBe(true);
    }

    // An app restart or update reads the same store: no fresh budget.
    const restarted = createScoutWakeChain({ db });
    expect(restarted.depth("scout-a")).toBe(MAX_UNATTENDED_SCOUT_WAKES - 1);
    expect(restarted.admit("scout-a")).toBe(true);
    expect(restarted.admit("scout-a")).toBe(false);
    expect(restarted.paused("scout-a")).toBe(true);
    // One visible notice per pause.
    expect(restarted.claimPauseNotice("scout-a")).toBe(true);
    expect(restarted.claimPauseNotice("scout-a")).toBe(false);
    // Another scout's thread has its own count.
    expect(restarted.admit("scout-b")).toBe(true);

    restarted.reset("scout-a");
    expect(restarted.paused("scout-a")).toBe(false);
    expect(restarted.admit("scout-a")).toBe(true);
    expect(createScoutWakeChain({ db }).depth("scout-a")).toBe(1);
  });

  it("never lifts a pause to make room: a store full of paused threads refuses a new one", () => {
    const db = memoryKv();
    // Depth 2: two wakes pause a thread. Fill the store past its 500-thread cap.
    const chain = createScoutWakeChain({ db, maxDepth: 2 });
    for (let index = 0; index < 510; index += 1) {
      chain.admit(`old-${index}`);
      chain.admit(`old-${index}`);
    }
    // Every stored pause holds, the oldest included, across a restart too.
    expect(chain.paused("old-0")).toBe(true);
    expect(createScoutWakeChain({ db, maxDepth: 2 }).paused("old-0")).toBe(true);
    // A new thread is refused (fails closed) rather than counted from zero.
    expect(chain.admit("new")).toBe(false);
    expect(chain.depth("new")).toBe(0);
    // A deleted chat's count leaves (`reset`), and the new thread is counted.
    chain.reset("old-0");
    expect(chain.admit("new")).toBe(true);
    expect(chain.depth("new")).toBe(1);
  });
});
