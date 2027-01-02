import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenProjectBinding } from "../../../shared/types";

vi.mock("../../state/appStore", () => ({ useAppStore: { getState: () => ({}) } }));
vi.mock("../../state/projectMachines", () => ({ isLinkLostReadError: () => false }));

const pin = { kind: "remote", key: "remote:studio:proj", targetId: "studio", projectId: "proj" } as OpenProjectBinding;
const live = { id: "cli", tracked: true, status: "running", ptyId: "pty", toolType: "codex" } as const;
const key = "ade.work.cliInputQueue.cli";
const file = { path: "/staged/photo.png", type: "image" } as const;
const saved = { id: "original", text: "next", state: "queued", createdAt: 1 };
const storage = new Map<string, string>();
const typeIntoCli = vi.fn();
const steer = vi.fn();
let box: typeof import("./cliInputBoxState");

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  storage.clear();
  typeIntoCli.mockReset().mockResolvedValue({ outcome: "delivered" });
  steer.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (name: string) => storage.get(name) ?? null,
      setItem: (name: string, value: string) => storage.set(name, value),
      removeItem: (name: string) => storage.delete(name),
    },
    ade: { agentChat: { typeIntoCli, steer } },
  }));
  box = await import("./cliInputBoxState");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("resumes the original rows after a restart and keeps typed text separate", async () => {
  box.writeCliInputDraft("cli", "unfinished");
  box.writeCliContinueDraft("cli", { text: "later", attachments: [file] });
  box.enqueueCliInput("cli", "first", [file]);
  box.enqueueCliInput("cli", "second", []);
  const [first, second] = JSON.parse(storage.get(key)!);
  box.moveCliInputQueueToContinueDraft("cli");
  expect(box.readCliContinueDraft("cli").text).toBe("later\n\nfirst\n\nsecond");
  expect(storage.has(key)).toBe(false);

  box.restoreCliContinueDraft("cli", "studio:cli");
  box.setCliInputRoute("cli", { pin, offline: false, busy: true });
  expect(box.readCliContinueDraft("cli")).toEqual({ text: "", attachments: [] });
  expect(box.readCliInputDraft("cli")).toBe("unfinished\n\nlater");
  expect(box.readCliInputFiles("studio:cli")).toEqual([file]);
  expect(typeIntoCli).not.toHaveBeenCalled();
  expect(box.removeCliInput("cli", second.id)?.text).toBe("second");
  box.steerCliInput("cli", first.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(steer).toHaveBeenCalledWith(expect.objectContaining({ clientSendId: first.id, text: "first", attachments: [file] }), pin);
  expect(storage.has(key)).toBe(false);
});

it("treats edits to the combined continuation as an unsent draft", () => {
  box.enqueueCliInput("cli", "original", []);
  box.moveCliInputQueueToContinueDraft("cli");
  box.writeCliContinueDraft("cli", { text: "edited", attachments: [file] });
  box.setCliInputRoute("cli", { pin, offline: false });
  box.restoreCliContinueDraft("cli", "studio:cli");
  expect(box.readCliInputDraft("cli")).toBe("edited");
  expect(box.readCliInputFiles("studio:cli")).toEqual([file]);
  expect(typeIntoCli).not.toHaveBeenCalled();
});

it("recovers a host-ended send on the next live roster without mounting a box", async () => {
  storage.set(key, JSON.stringify([saved]));
  typeIntoCli.mockResolvedValueOnce({ outcome: "ended" });
  const stop = box.hydrateSavedCliInputQueues([live], pin, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(box.readCliContinueDraft("cli").text).toBe("next");
  stop();
  box.hydrateSavedCliInputQueues([{ ...live, ptyId: "new" }], pin, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(typeIntoCli).toHaveBeenCalledTimes(2);
  expect(typeIntoCli).toHaveBeenLastCalledWith(expect.objectContaining({ clientMessageId: "original" }), pin);
  expect(box.readCliContinueDraft("cli").text).toBe("");
  expect(storage.has(key)).toBe(false);
});

it("only hydrates tracked, running agent PTYs and waits for connectivity", async () => {
  storage.set(key, JSON.stringify([saved]));
  box.hydrateSavedCliInputQueues([
    { ...live, tracked: false }, { ...live, status: "completed" },
    { ...live, ptyId: null }, { ...live, toolType: "shell" },
  ], pin, false);
  expect(storage.get(key)).toBe(JSON.stringify([saved]));
  const stop = box.hydrateSavedCliInputQueues([live], pin, true);
  expect(typeIntoCli).not.toHaveBeenCalled();
  stop();
  box.hydrateSavedCliInputQueues([live], pin, false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(typeIntoCli).toHaveBeenCalledTimes(1);
  expect(typeIntoCli).toHaveBeenCalledWith(expect.objectContaining({ text: "next" }), pin);
});

it("follows new storage rows, respects another window's claim and cancels a drained retry", async () => {
  box.hydrateSavedCliInputQueues([live], pin, false);
  const changed = () => window.dispatchEvent(Object.assign(new Event("storage"), { key }));
  storage.set(key, JSON.stringify([{ ...saved, state: "sending", claimedBy: "other", claimedAt: Date.now() }]));
  changed();
  expect(typeIntoCli).not.toHaveBeenCalled();
  typeIntoCli.mockResolvedValueOnce({ outcome: "busy" });
  storage.set(key, JSON.stringify([saved]));
  changed();
  await vi.advanceTimersByTimeAsync(0);
  expect(typeIntoCli).toHaveBeenCalledTimes(1);
  storage.delete(key);
  changed();
  await vi.advanceTimersByTimeAsync(61_000);
  expect(typeIntoCli).toHaveBeenCalledTimes(1);
});

it("never automatically retries an interrupted steer across a restart", () => {
  storage.set(key, JSON.stringify([{ ...saved, state: "sending", steer: true, claimedBy: "other", claimedAt: Date.now() - 61_000 }]));
  box.hydrateSavedCliInputQueues([live], pin, false);
  box.moveCliInputQueueToContinueDraft("cli");
  box.setCliInputRoute("cli", { pin, offline: false });
  expect(steer).not.toHaveBeenCalled();
  expect(box.removeCliInput("cli", saved.id)?.state).toBe("unconfirmed");
});

it("restores under the claim lock without replacing a different window's active write", () => {
  box.enqueueCliInput("cli", "parked", []);
  box.moveCliInputQueueToContinueDraft("cli");
  storage.set(key, JSON.stringify([saved]));
  const waiting = new Map<string, () => void>();
  Object.assign(window, { navigator: { locks: {
    request: async (name: string, run: () => void) => { waiting.set(name, run); },
  } } });

  box.setCliInputRoute("cli", { pin, offline: false });
  expect(box.readCliContinueDraft("cli").text).toBe("parked");
  const claimed = { ...saved, state: "sending", claimedBy: "other", claimedAt: Date.now() };
  storage.set(key, JSON.stringify([claimed]));
  waiting.get(key)!();
  expect(JSON.parse(storage.get(key)!)).toMatchObject([{ text: "parked" }, claimed]);
  expect(box.readCliContinueDraft("cli").text).toBe("");
  expect(typeIntoCli).not.toHaveBeenCalled();
});

it("retries a partial draft transfer without duplicating files or in-memory text", () => {
  box.writeCliInputDraft("cli", "unfinished");
  box.writeCliContinueDraft("cli", { text: "later", attachments: [file] });
  const write = vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
    if (name === "ade.work.cliInputDraft.cli") throw new Error("storage full");
    storage.set(name, value);
  });
  box.restoreCliContinueDraft("cli", "studio:cli");
  expect(box.readCliInputFiles("studio:cli")).toEqual([file]);
  expect(box.readCliContinueDraft("cli").text).toBe("later");
  write.mockRestore();
  box.restoreCliContinueDraft("cli", "studio:cli");
  expect(storage.get("ade.work.cliInputDraft.cli")).toBe("unfinished\n\nlater");
  expect(box.readCliInputFiles("studio:cli")).toEqual([file]);
  expect(box.readCliContinueDraft("cli").text).toBe("");
});

it("keeps an interrupted continuation recoverable after reload without replaying it", async () => {
  box.enqueueCliInput("cli", "next", [file]);
  box.moveCliInputQueueToContinueDraft("cli");
  const draft = box.readCliContinueDraft("cli");
  await box.submitCliContinueDraft("cli", draft, async () => {
    box.restoreCliContinueDraft("cli", "studio:cli");
    expect(box.readCliInputDraft("cli")).toBe("");
    vi.resetModules();
    const reloaded = await import("./cliInputBoxState");
    reloaded.setCliInputRoute("cli", { pin, offline: false });
    reloaded.restoreCliContinueDraft("cli", "studio:cli");
    expect(reloaded.readCliInputDraft("cli")).toBe("next");
    expect(reloaded.readCliInputFiles("studio:cli")).toEqual([file]);
    expect(typeIntoCli).not.toHaveBeenCalled();
  });
});

it("leaves a newer edit intact when a continuation fails", async () => {
  const edit = { text: "revised", attachments: [] };
  box.enqueueCliInput("cli", "initial", [file]);
  box.moveCliInputQueueToContinueDraft("cli");
  await expect(box.submitCliContinueDraft("cli", box.readCliContinueDraft("cli"), () => {
    box.writeCliContinueDraft("cli", edit);
    throw new Error("offline");
  })).rejects.toThrow("offline");
  expect(box.readCliContinueDraft("cli")).toEqual(edit);
  box.setCliInputRoute("cli", { pin, offline: false });
  expect(typeIntoCli).not.toHaveBeenCalled();
});

it("clears only the submitted draft on success and keeps late queued rows", async () => {
  box.enqueueCliInput("cli", "submitted", [file]);
  box.moveCliInputQueueToContinueDraft("cli");
  await box.submitCliContinueDraft("cli", box.readCliContinueDraft("cli"), () => {
    box.enqueueCliInput("cli", "late", []);
    box.moveCliInputQueueToContinueDraft("cli");
  });
  expect(box.readCliContinueDraft("cli")).toEqual({ text: "late", attachments: [] });
});

it("does not dispatch if storage cannot retire the original queued rows", async () => {
  box.enqueueCliInput("cli", "original", []);
  box.moveCliInputQueueToContinueDraft("cli");
  const send = vi.fn();
  vi.spyOn(window.localStorage, "setItem").mockImplementationOnce(() => { throw new Error("storage full"); });
  await expect(box.submitCliContinueDraft("cli", box.readCliContinueDraft("cli"), send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(box.readCliContinueDraft("cli").text).toBe("original");
});

it("parks original rows under the queue lock and restores them unchanged on rejection", async () => {
  const uncertain = { ...saved, state: "unconfirmed", error: "check terminal", attachments: [file], steer: true };
  const waiting = { ...saved, id: "waiting", text: "after" };
  box.writeCliContinueDraft("cli", { text: "draft", attachments: [] });
  storage.set(key, JSON.stringify([uncertain, waiting]));
  box.moveCliInputQueueToContinueDraft("cli");
  const draft = box.readCliContinueDraft("cli");
  let held: string | undefined;
  Object.assign(window, { navigator: { locks: {
    request: async (name: string, run: () => Promise<void>) => {
      held = name;
      try { await run(); } finally { held = undefined; }
    },
  } } });
  const writes: (string | undefined)[] = [];
  vi.spyOn(window.localStorage, "setItem").mockImplementation((name, value) => {
    writes.push(held);
    storage.set(name, value);
  });
  await expect(box.submitCliContinueDraft("cli", draft, async () => {
    const pending = JSON.parse(storage.get("ade.work.cliContinueDraft.v2.cli")!);
    expect(pending[2]).toEqual([]);
    expect(pending[4]).toMatchObject([uncertain, waiting]);
    expect(box.readCliContinueDraft("cli")).toEqual(draft);
    throw new Error("offline");
  })).rejects.toThrow("offline");
  expect(writes).toEqual([key, key]);
  box.setCliInputRoute("cli", { pin, offline: false });
  expect(JSON.parse(storage.get(key)!)).toMatchObject([uncertain, waiting]);
  expect(box.readCliContinueDraft("cli")).toEqual({ text: "draft", attachments: [] });
  expect(steer).not.toHaveBeenCalled();
  expect(typeIntoCli).not.toHaveBeenCalled();
});

it("does not submit a stale draft if a live route reclaimed the rows before the lock", async () => {
  box.enqueueCliInput("cli", "original", []);
  box.moveCliInputQueueToContinueDraft("cli");
  const stale = box.readCliContinueDraft("cli");
  box.setCliInputRoute("cli", { pin, offline: false, busy: true });
  const send = vi.fn();
  await expect(box.submitCliContinueDraft("cli", stale, send)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(JSON.parse(storage.get(key)!)).toMatchObject([{ text: "original", state: "queued" }]);
});

it.each(["queue write", "continuation clear"])("keeps a steer parked on %s failure while unrelated messages drain", async (failure) => {
  box.enqueueCliInput("cli", "steer", [file], true);
  const [original] = JSON.parse(storage.get(key)!);
  box.moveCliInputQueueToContinueDraft("cli");
  box.enqueueCliInput("cli", "unrelated", []);
  const fail = () => { throw new Error("storage unavailable"); };
  if (failure === "queue write") vi.spyOn(window.localStorage, "setItem").mockImplementationOnce(fail);
  else vi.spyOn(window.localStorage, "removeItem").mockImplementationOnce(fail);

  box.setCliInputRoute("cli", { pin, offline: false });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(steer).not.toHaveBeenCalled();
  expect(typeIntoCli).toHaveBeenCalledWith(expect.objectContaining({ text: "unrelated" }), pin);
  expect(box.readCliContinueDraft("cli")).toEqual({ text: "steer", attachments: [file] });
  expect(storage.has(key)).toBe(false);

  vi.resetModules();
  const reloaded = await import("./cliInputBoxState");
  reloaded.hydrateSavedCliInputQueues([live], pin, false);
  await vi.advanceTimersByTimeAsync(0);
  reloaded.setCliInputRoute("cli", { pin, offline: false });
  expect(steer).toHaveBeenCalledTimes(1);
  expect(steer).toHaveBeenCalledWith(expect.objectContaining({ clientSendId: original.id }), pin);
  expect(typeIntoCli).toHaveBeenCalledTimes(1);
  expect(reloaded.readCliContinueDraft("cli").text).toBe("");
});

it("ignores a partial transfer on storage events even when rollback also fails", async () => {
  box.enqueueCliInput("cli", "steer", [], true);
  box.moveCliInputQueueToContinueDraft("cli");
  const remove = vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => { throw new Error("read only"); });
  box.setCliInputRoute("cli", { pin, offline: false });
  expect(storage.has(key)).toBe(true);
  window.dispatchEvent(Object.assign(new Event("storage"), { key }));
  expect(steer).not.toHaveBeenCalled();
  remove.mockRestore();
  box.hydrateSavedCliInputQueues([live], pin, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(steer).toHaveBeenCalledTimes(1);
  expect(storage.has(key)).toBe(false);
  expect(box.readCliContinueDraft("cli").text).toBe("");
});
