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
