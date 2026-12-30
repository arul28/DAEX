import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { freezeCloudComputerForSleep, liftCloudSleepFreeze } from "./cloudDeleteFreeze";
import { createCloudComputerRest } from "../cloudChats/cloudComputerRest";
import * as rules from "./cloudKeepAwake";
import { isSyncMachineWork } from "./cloudMoveMark";
import { createSyncRemoteUse } from "./syncRemoteUse";

const { cloudKeepAwakePaths, createCloudKeepAwake } = rules;

describe("cloud busy-state freshness & live RPC", () => {
  it("keeps paired Settings sign-in writes awake and exempt from ending the free launch wait", () => {
    const call = (action: string, domain = "ai") => ({ name: "run_ade_action", arguments: { domain, action, args: {} } });
    for (const action of ["antigravitySignInStart", "antigravitySignInComplete"]) {
      expect(rules.cloudRemoteUseKind("ai", action)).toBe("work");
      expect(rules.isRemoteSignInWrite("ade/actions/call", call(action))).toBe(true);
    }
    expect(rules.isRemoteSignInWrite("ade/actions/call", call("antigravitySignInStatus"))).toBe(false);
    expect(rules.isRemoteSignInWrite("ade/actions/call", call("writeTextAtomic", "files"))).toBe(false);
    expect(rules.isRemoteSignInWrite("ade/actions/call", call("antigravitySignInStart", "chat"))).toBe(false);
    expect(rules.isRemoteSignInWrite("ade/actions/call", { ...call("antigravitySignInStart"), name: "work_copy_file" })).toBe(false);
  });

  it.each(["createAuthTerminal", "authTerminal"])("keeps pty.%s outside paid use and the sync freeze", (action) => {
    const args = { verify: true, data: "code" };
    expect(rules.cloudRemoteUseKind("pty", action, args)).toBeNull();
    expect(isSyncMachineWork(`pty.${action}`, args)).toBe(false);
  });

  it("persists keep-awake.json before maintenance awaits and refreshes updatedAt on steady ticks", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-write-order-"));
    const paths = cloudKeepAwakePaths(home);
    let clock = 2_000_000;
    let busy = true;
    let fileDuringPrune: { busy?: boolean; reasons?: string[]; updatedAt?: number } | null = null;
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: 60_000,
      now: () => clock,
      readBusy: async () => ({ busy, reasons: busy ? ["chat"] : [], waitingOnPerson: false }),
      pruneDiskCachesIfNeeded: async () => {
        fileDuringPrune = JSON.parse(fs.readFileSync(paths.state, "utf8"));
        return false;
      },
    });
    try {
      await keepAwake.tick();
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: true, reasons: ["chat"], updatedAt: 2_000_000 });

      // Steady busy state after one interval still refreshes updatedAt so freshness checks never treat it as stale.
      clock += 60_000;
      await keepAwake.tick();
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: true, reasons: ["chat"], updatedAt: 2_060_000 });

      // Transition busy -> idle hits disk BEFORE slow maintenance awaits run.
      busy = false;
      clock += 60_000;
      await keepAwake.tick();
      expect(fileDuringPrune).toMatchObject({ busy: false, reasons: [], updatedAt: 2_120_000 });
    } finally {
      keepAwake.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refreshState updates keep-awake.json within the debounce window even during slow maintenance, with zero pings or sleeps", async () => {
    vi.useFakeTimers();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-refresh-state-"));
    const paths = cloudKeepAwakePaths(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.wakeUrl, JSON.stringify({ instanceId: "thisbox001", url: "https://wake-abc.agent37.app" }));
    let clock = 3_000_000;
    let busy = true;
    let waitingOnPerson = false;
    let releasePrune!: () => void;
    const pinged: string[] = [];
    const sleepAsks: number[] = [];
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: 60_000,
      refreshDebounceMs: 200,
      now: () => clock,
      readBusy: async () => ({ busy, reasons: busy ? ["chat"] : [], waitingOnPerson }),
      pruneDiskCachesIfNeeded: async () => {
        await new Promise<void>((resolve) => { releasePrune = resolve; });
        return false;
      },
      requestIdleSleep: async () => { sleepAsks.push(clock); },
      fetch: async (url) => {
        pinged.push(url);
        return { status: 502 };
      },
    });
    try {
      await keepAwake.tick();
      expect(pinged).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: true, reasons: ["chat"] });

      // Turn ends 5s later (long before 60s interval): refreshState writes idle within 200ms with zero pings/sleeps.
      busy = false;
      clock += 5_000;
      keepAwake.refreshState();
      keepAwake.refreshState();
      await vi.advanceTimersByTimeAsync(200);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: false, reasons: [], updatedAt: 3_005_000 });
      expect(pinged).toHaveLength(1);
      expect(sleepAsks).toEqual([]);

      // While a full tick awaits slow maintenance, refreshState still writes live busy state immediately.
      clock += 60_000;
      const inFlightTick = keepAwake.tick();
      await vi.advanceTimersByTimeAsync(0);
      busy = true;
      waitingOnPerson = true;
      clock += 1_000;
      keepAwake.refreshState();
      await vi.advanceTimersByTimeAsync(200);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({
        busy: true,
        reasons: ["chat"],
        waitingOnPerson: true,
        updatedAt: 3_066_000,
      });
      expect(pinged).toHaveLength(1);
      releasePrune();
      await inFlightTick;
    } finally {
      keepAwake.dispose();
      vi.useRealTimers();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("prevents an older tick awaiting ping from overwriting a newer refreshState idle write and aligns Mac waiting_on_person grace", async () => {
    vi.useFakeTimers();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-seq-race-"));
    const paths = cloudKeepAwakePaths(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.wakeUrl, JSON.stringify({ instanceId: "thisbox001", url: "https://wake-abc.agent37.app" }));
    let clock = 4_000_000;
    let busy = true;
    let releasePing!: () => void;
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: 60_000,
      refreshDebounceMs: 200,
      now: () => clock,
      readBusy: async () => ({ busy, reasons: busy ? ["chat"] : [] }),
      fetch: async () => {
        await new Promise<void>((resolve) => { releasePing = resolve; });
        return { status: 502 };
      },
    });
    const macHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-mac-rpc-"));
    const macKeepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: `mac${"a".repeat(32)}` },
      adeHome: macHome,
      intervalMs: 60_000,
      now: () => clock,
      readBusy: async () => ({ busy: false, reasons: [], waitingOnPerson: true }),
    });
    try {
      // tick() starts while busy=true and pauses inside ping().
      const slowTick = keepAwake.tick();
      await vi.advanceTimersByTimeAsync(0);

      // Turn ends mid-ping -> refreshState() reads busy=false and writes idle to disk.
      busy = false;
      clock += 1_000;
      keepAwake.refreshState();
      await vi.advanceTimersByTimeAsync(200);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: false, reasons: [] });

      // Slow tick's ping resolves: its stale busy=true read MUST NOT overwrite the newer idle file.
      releasePing();
      await slowTick;
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: false, reasons: [] });

      // On Cloud Mac, readBusyState() applies the same waiting_on_person grace reason as keep-awake.json.
      expect(await macKeepAwake.readBusyState()).toMatchObject({
        busy: true,
        reasons: ["waiting_on_person"],
        waitingOnPerson: true,
      });
    } finally {
      keepAwake.dispose();
      macKeepAwake.dispose();
      vi.useRealTimers();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(macHome, { recursive: true, force: true });
    }
  });
});

describe("the steps before the idle sleep", () => {
  const minute = 60_000;

  /** A computer idle since its start, checked once a minute; notes each ping and each sleep it asks for. */
  const idleComputer = (options: { save: (pass: (ms: number) => void) => void; answer?: () => Promise<void>; slowMessageLook?: boolean }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-rest-steps-"));
    const { dir, wakeUrl } = cloudKeepAwakePaths(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(wakeUrl, JSON.stringify({ instanceId: "thisbox001", url: "https://wake-abc.agent37.app" }));
    const startedAt = 1_000_000;
    let clock = startedAt;
    const seen = { pings: [] as number[], messageLooks: [] as number[], saves: 0, asks: 0, wakes: 0 };
    let looking = false;
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: minute,
      now: () => clock,
      fetch: async () => {
        seen.pings.push((clock - startedAt) / minute);
        return new Response(null, { status: 502 });
      },
      // The look for queued messages that a wake starts, still out at the next check.
      readBusy: async () => {
        if (!looking) return { busy: false, reasons: [] };
        looking = false;
        seen.messageLooks.push((clock - startedAt) / minute);
        return { busy: true, reasons: ["chat_messages"] };
      },
      saveForRest: async () => {
        seen.saves += 1;
        options.save((ms) => { clock += ms; });
        return null;
      },
      requestIdleSleep: async () => {
        seen.asks += 1;
        await options.answer?.();
      },
      onWoke: () => {
        seen.wakes += 1;
        looking = options.slowMessageLook === true;
      },
    });
    return {
      seen,
      checks: async (count: number) => {
        for (let i = 0; i < count; i += 1) {
          await keepAwake.tick();
          clock += minute;
        }
      },
      end: () => {
        keepAwake.dispose();
        fs.rmSync(home, { recursive: true, force: true });
      },
    };
  };

  // The provider's own timer can end the save. The computer is awake again only because someone or something woke it.
  it("a sleep in the middle of the save is a wake: the computer is not put back to sleep when the save ends", async () => {
    const computer = idleComputer({ save: (pass) => pass(60 * minute) });
    try {
      await computer.checks(4);
      expect(computer.seen).toMatchObject({ saves: 1, asks: 0, wakes: 1 });
      // It gets its full idle wait again, and the next checks see no second wake.
      await computer.checks(2);
      expect(computer.seen).toMatchObject({ saves: 1, asks: 0, wakes: 1 });
    } finally {
      computer.end();
    }
  });

  it("the save after a wake with no work gets its pings, also long after the last work", async () => {
    let long = true;
    const computer = idleComputer({ save: (pass) => { if (long) pass(60 * minute); long = false; } });
    try {
      await computer.checks(4);
      computer.seen.pings.length = 0;
      await computer.checks(5);
      expect(computer.seen).toMatchObject({ saves: 2, asks: 1 });
      expect(computer.seen.pings.length).toBeGreaterThan(0);
    } finally {
      computer.end();
    }
  });

  // Data contract with the provider: any request to the wake address wakes the computer.
  it("the person's Sleep waits for a ping that is out, and no check sends another", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-sleep-ping-"));
    const { dir, wakeUrl } = cloudKeepAwakePaths(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(wakeUrl, JSON.stringify({ instanceId: "thisbox001", url: "https://wake-abc.agent37.app" }));
    const pings: Array<() => void> = [];
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      fetch: () => new Promise((resolve) => pings.push(() => resolve(new Response(null, { status: 502 })))),
      readBusy: async () => ({ busy: true, reasons: ["chat"] }),
    });
    try {
      const check = keepAwake.tick();
      await vi.waitFor(() => expect(pings).toHaveLength(1));
      freezeCloudComputerForSleep();
      let landed = false;
      const wait = keepAwake.holdPings(60_000).then(() => { landed = true; });
      await Promise.resolve();
      expect(landed).toBe(false);
      pings[0]!();
      await Promise.all([wait, check]);
      // A prepare that failed lifts the freeze, and the server sleeps the computer all the same.
      liftCloudSleepFreeze();
      await keepAwake.tick();
      expect(pings).toHaveLength(1);
    } finally {
      liftCloudSleepFreeze();
      keepAwake.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // Each ping holds back the provider's own sleep: all that ends a paid computer whose sleep the server keeps refusing.
  it("pings while the save runs, but never later than ten minutes after the last work", async () => {
    const computer = idleComputer({ save: () => {}, answer: async () => { throw new Error("server away"); } });
    try {
      await computer.checks(40);
      expect(computer.seen.saves).toBeGreaterThan(4);
      expect(computer.seen.pings[0]).toBe(3);
      expect(Math.max(...computer.seen.pings)).toBeLessThan(10);
    } finally {
      computer.end();
    }
  });

  // With the server away, each refused sleep starts a look for messages that finds none. It is no work.
  it("a look for queued messages gives the save's pings no new ten minutes", async () => {
    const computer = idleComputer({ save: () => {}, answer: async () => { throw new Error("server away"); }, slowMessageLook: true });
    try {
      await computer.checks(60);
      expect(computer.seen.messageLooks.length).toBeGreaterThan(4);
      expect(computer.seen.pings.filter((at) => at >= 10 && !computer.seen.messageLooks.includes(at))).toEqual([]);
    } finally {
      computer.end();
    }
  });
});

// Money: a launch's sign-in wait is free until a person uses the computer. A file saved from the
// phone or the web ends it once, and only while the wait runs; what the server hears elsewhere does not.
// Data: a wait the server thinks unused can end with the delete of the computer, so a lost report goes again.
// Outside a wait any use is told once an hour: on Free the idle cleanup deletes a computer it hears of no person on.
it("a file saved from the phone or the web ends the free sign-in wait, once, and other use is told once an hour outside it", async () => {
  let at = 10 * 60 * 60_000;
  const recordComputerUse = vi.fn(async () => ({}));
  recordComputerUse.mockRejectedValueOnce(new Error("offline"));
  const rest = createCloudComputerRest({
    instanceId: "thisbox001",
    api: async () => ({ recordComputerUse }) as never,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    holdFor: () => null,
    now: () => at,
  });
  const use = createSyncRemoteUse({ keepAwake: null, rest, rules, noteInteraction: () => {} });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  rest.noteSignInWait(true);
  use.onRemoteUse({ action: "pty.createAuthTerminal", args: { provider: "claude" } });
  use.onRemoteUse({ action: "pty.authTerminal", args: { verify: true } });
  use.onRemoteUse({ action: "git.getChanges", args: {} });
  use.onRemoteUse({ action: "chat.prewarmDraft", args: {} });
  use.onRemoteUse({ action: "workTools.noteWatching", args: { tool: "files" } });
  await settled();
  expect(recordComputerUse).not.toHaveBeenCalled();

  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    // The second save while the first one's report is under way.
    use.onRemoteFileWrite();
    use.onRemoteFileWrite();
    await settled();
    expect(recordComputerUse).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    use.onRemoteFileWrite();
    await settled();
    expect(recordComputerUse).toHaveBeenCalledTimes(2);

    // A report that failed is not sent again into a newer wait, which nobody used yet.
    rest.noteSignInWait(true);
    recordComputerUse.mockRejectedValueOnce(new Error("offline"));
    use.onRemoteFileWrite();
    await settled();
    rest.noteSignInWait(false);
    rest.noteSignInWait(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recordComputerUse).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }

  rest.noteSignInWait(false);
  use.onRemoteFileWrite();
  await settled();
  expect(recordComputerUse).toHaveBeenCalledTimes(3);
  for (const minutes of [59, 2, 1]) {
    at += minutes * 60_000;
    use.onRemoteUse("terminal_input");
    await settled();
  }
  expect(recordComputerUse).toHaveBeenCalledTimes(4);

  // The idle cleanup starts right after an hourly report that was lost: the person's next work tells it
  // at once, or it deletes the computer under them.
  at += 60 * 60_000;
  recordComputerUse.mockRejectedValueOnce(new Error("offline"));
  use.onRemoteUse("terminal_input");
  await settled();
  at += 1_000;
  rest.noteCleanupStarted();
  await rest.noteRemoteWork();
  await rest.noteRemoteWork();
  expect(recordComputerUse).toHaveBeenCalledTimes(6);
});
