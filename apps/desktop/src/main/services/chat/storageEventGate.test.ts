import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { createStorageEventGate } from "./storageEventGate";
import { isStorageNotAnsweringFailure, setUnansweringRoots, STORAGE_ANSWER_LIMIT_MS } from "../state/unansweringRoots";

const DRIVE = path.resolve("/drive/project");

/** A chat's gate, what its steps did in order, and what the limit reported. */
function gateWith(options: { roots?: () => string[]; maxSteps?: number; maxBytes?: number; turnRunning?: () => boolean } = {}) {
  const ran: string[] = [];
  const limits: Array<{ lostEvents: number; reason: string }> = [];
  const gate = createStorageEventGate({
    roots: () => [DRIVE],
    onLimit: (error, info) => {
      expect(isStorageNotAnsweringFailure(error)).toBe(true);
      limits.push(info);
      ran.push("limit");
    },
    onStepError: () => ran.push("error reported"),
    turnRunning: () => true,
    ...options,
  });
  const event = (name: string) => gate.run(() => ran.push(name), { event: true });
  return { gate, ran, limits, event };
}

// Every timer is fake; a macrotask per step is `setImmediate`.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "clearImmediate", "Date"] });
});
afterEach(() => {
  setUnansweringRoots([]);
  vi.useRealTimers();
});

describe("the events of a running agent while its drive does not answer", () => {
  it("changes nothing on a normal day: the same call, the same error, no promise and no timer", () => {
    const { gate, ran, event } = gateWith();
    const size = vi.fn(() => 1);
    event("a");
    gate.run(() => {
      ran.push("b starts");
      event("nested");
      ran.push("b ends");
    }, { bytes: size });
    expect(() => gate.run(() => { throw new Error("handler"); })).toThrow("handler");
    // A drive that is not this chat's.
    setUnansweringRoots([path.resolve("/other")]);
    event("c");
    expect(ran).toEqual(["a", "b starts", "nested", "b ends", "c"]);
    expect([gate.ready(), gate.whenEmpty(), gate.isHolding(), gate.isClosed()]).toEqual([null, null, false, false]);
    expect(size).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs each held event once and in order, behind a new mark, a failure and what arrives meanwhile", async () => {
    const { gate, ran, limits, event } = gateWith();
    setUnansweringRoots([DRIVE]);
    event("text 1");
    // An answer and its timeout keep their places; an answer that ran leaves the timeout nothing to do.
    let answered = false;
    gate.run(() => { answered = true; ran.push("answer"); });
    gate.run(() => { if (!answered) ran.push("timeout"); });
    const reader = gate.ready()!.then(() => ran.push("reader"));
    gate.run(() => { throw new Error("handler"); });
    gate.run(() => {
      ran.push("text 2");
      // The drive stops again in the middle of the line.
      setUnansweringRoots([DRIVE]);
    });
    event("text 3");
    gate.run(() => ran.push("process exit"));
    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS - 1);
    expect(ran).toEqual([]);

    setUnansweringRoots([]);
    // The drive answers, and the line is not empty yet: this one goes behind it.
    event("late");
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await reader;
    expect(ran).toEqual(["text 1", "answer", "reader", "error reported", "text 2"]);

    const empty = gate.whenEmpty()!.then(() => ran.push("empty"));
    setUnansweringRoots([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await empty;
    expect(ran.slice(5)).toEqual(["text 3", "process exit", "late", "empty"]);
    expect(limits).toEqual([]);
    expect(gate.isHolding()).toBe(false);
  });

  it.each([
    { name: "at the time limit", options: {}, fill: () => vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS), reason: "time" },
    { name: "at the event limit", options: { maxSteps: 4 }, fill: async () => undefined, reason: "size" },
    { name: "at the byte limit, with what the agent's library keeps", options: { maxBytes: 10 }, fill: async () => undefined, reason: "size" },
  ])("drops the line and stops the turn once $name", async ({ options, fill, reason }) => {
    const { gate, ran, limits, event } = gateWith(options);
    setUnansweringRoots([DRIVE]);
    // An agent that sends nothing is not stopped.
    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS * 2);
    expect(limits).toEqual([]);
    event("a");
    // DAEX's own requests settle, so that none stays open.
    gate.run(() => ran.push("answer"));
    gate.run(() => ran.push("time again"), { atLimit: () => ran.push("timeout") });
    const reader = expect(gate.ready()).rejects.toSatisfy(isStorageNotAnsweringFailure);
    if (options.maxSteps) event("d");
    if (options.maxBytes) gate.noteBytes(11);
    await fill();
    await reader;
    expect(limits).toEqual([{ lostEvents: options.maxSteps ? 3 : 2, reason }]);
    setUnansweringRoots([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ran).toEqual(["answer", "timeout", "limit"]);
    event("next turn");
    expect(ran.slice(3)).toEqual(["next turn"]);
  });

  it("counts bytes only while their step waits: much output in all, and never too much at one time", async () => {
    const { gate, ran, limits } = gateWith({ maxBytes: 10 });
    const sized = (name: string, size: number, then?: () => void) =>
      gate.run(() => { ran.push(name); then?.(); }, { event: true, bytes: () => size });
    setUnansweringRoots([DRIVE]);
    sized("a", 5, () => sized("c", 5));
    sized("b", 1, () => sized("d", 5));
    // What waits elsewhere goes with the last step.
    gate.noteBytes(4);
    setUnansweringRoots([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([ran, limits]).toEqual([["a", "b", "c", "d"], []]);
  });

  it.each([
    { end: "a Stop", act: (gate: ReturnType<typeof gateWith>["gate"]) => gate.open() },
    { end: "a teardown", act: (gate: ReturnType<typeof gateWith>["gate"]) => void gate.clear() },
    { end: "the limit", act: (gate: ReturnType<typeof gateWith>["gate"]) => gate.noteBytes(11) },
  ])("lets the agent act only when the drive answers, and not at $end", async ({ act }) => {
    const { gate, ran } = gateWith({ maxBytes: 10 });
    const ask = (name: string) => gate.run(() => ran.push(name), { event: true, refuse: () => ran.push(`no ${name}`) });
    setUnansweringRoots([DRIVE]);
    ask("command");
    act(gate);
    expect(ran.filter((step) => step !== "limit")).toEqual(["no command"]);
    // One that comes after the Stop, while the drive is still silent.
    gate.open();
    ask("tool");
    setUnansweringRoots([]);
    ask("next");
    expect(ran.slice(-2)).toEqual(["no tool", "next"]);
  });

  it("keeps what an agent at rest sent past the time limit, and settles the requests", async () => {
    const { gate, ran, limits, event } = gateWith({ turnRunning: () => false });
    setUnansweringRoots([DRIVE]);
    event("a");
    gate.run(() => ran.push("answer"));
    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS * 3);
    setUnansweringRoots([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([ran, limits]).toEqual([["answer", "a"], []]);

    // Where only requests waited, nothing is held after they settle.
    setUnansweringRoots([DRIVE]);
    gate.run(() => ran.push("late answer"));
    const empty = gate.whenEmpty()!.then(() => ran.push("empty"));
    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS);
    await empty;
    expect(ran.slice(2)).toEqual(["late answer", "empty"]);
    expect(gate.isHolding()).toBe(false);
  });

  it("runs the line at once for a Stop, and holds again for the next turn or the next silence", async () => {
    const { gate, ran, event } = gateWith();
    setUnansweringRoots([DRIVE]);
    event("a");
    const reader = gate.ready()!;
    event("b");
    gate.open();
    await reader;
    event("after the Stop");
    expect(ran).toEqual(["a", "b", "after the Stop"]);
    gate.close();
    event("next turn");
    expect(ran).toHaveLength(3);
    gate.open();
    setUnansweringRoots([]);
    event("normal");
    setUnansweringRoots([DRIVE]);
    event("next silence");
    expect(ran.slice(3)).toEqual(["next turn", "normal"]);
    // Also when nothing comes between two silences.
    gate.open();
    setUnansweringRoots([]);
    setUnansweringRoots([DRIVE]);
    event("third silence");
    expect(ran.slice(5)).toEqual(["next silence"]);
  });

  it("opens again when it fails itself", async () => {
    const { gate, ran, event } = gateWith({ turnRunning: () => { throw new Error("gate"); } });
    setUnansweringRoots([DRIVE]);
    event("a");
    event("b");
    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS);
    expect(ran).toEqual(["error reported", "a", "b"]);
    expect(gate.isHolding()).toBe(false);
  });

  it("drops the events, and lets a reader and a request go on, when the agent is gone", async () => {
    const roots = vi.fn(() => [DRIVE]);
    const { gate, ran, limits, event } = gateWith({ roots });
    setUnansweringRoots([DRIVE]);
    event("a");
    gate.run(() => ran.push("answer"));
    const reader = gate.ready()!;
    expect(gate.clear()).toBe(2);
    expect(ran).toEqual([]);
    await reader;
    setUnansweringRoots([]);
    await vi.advanceTimersByTimeAsync(STORAGE_ANSWER_LIMIT_MS);
    expect([ran, limits]).toEqual([["answer"], []]);
    // Nothing keeps a closed chat in memory after a Stop in the silence.
    setUnansweringRoots([DRIVE]);
    gate.open();
    gate.clear();
    roots.mockClear();
    setUnansweringRoots([DRIVE, path.resolve("/other")]);
    expect(roots).not.toHaveBeenCalled();
  });
});
