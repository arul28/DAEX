import { expect, it } from "vitest";
import { runCuaAction } from "./cuaActions";

it("validates every stroke before input, sends continuous desktop polyline path, and stops at the first changed window", async () => {
  const path = { action: "drag", points: [[-30, 10], [-20, 20], [-10, 20]] };
  const line = { action: "drag", fromX: -50, fromY: 0, toX: -40, toY: 10 };
  const sent: unknown[] = [];
  const batch = (steps: unknown[]) => runCuaAction({}, "caller", {
    domain: "mac_desktop", action: "batch", args: { laneId: "lane", steps },
  }, async ({ action, args }) => {
    if (action === "drag") sent.push(args);
    return { result: action === "observe" ? {
      windows: [{ id: sent.length >= 2 ? 9 : 2 }], elements: [{ role: "AXWindow" }],
    } : { ok: true } };
  });
  await expect(batch([line, { ...path, points: [[0, 0], [1, Infinity]] }])).rejects.toThrow();
  expect(sent).toHaveLength(0);
  await expect(batch([line, path, line])).resolves.toMatchObject({
    result: { completedCount: 2, stoppedAt: 3, doNotReplay: true },
  });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({
    laneId: "lane",
    from: { x: -30, y: 10 },
    to: { x: -10, y: 20 },
    path: [{ x: -30, y: 10 }, { x: -20, y: 20 }, { x: -10, y: 20 }],
  });
});

it("resolves persisted obs- handles in batch on a cold daemon without false stale rejection", async () => {
  const sent: unknown[] = [];
  const res = await runCuaAction({}, "caller", {
    domain: "built_in_browser",
    action: "batch",
    args: { tabId: "tab-1", steps: [{ action: "click", handle: "obs-prior-123:e:1" }] },
  }, async ({ action, args }) => {
    if (action === "click") sent.push(args);
    return {
      result: action === "observe" ? {
        tabId: "tab-1",
        url: "http://127.0.0.1/test",
        batchGuard: JSON.stringify([1, "http://127.0.0.1/test", []]),
        dom: { elements: [{ index: 1, handle: "obs-fresh-456:e:1", label: "Save", selector: "#save" }] },
      } : { ok: true },
    };
  });
  expect(res).toMatchObject({ result: { ok: true, completedCount: 1 } });
  expect(sent[0]).toMatchObject({ handle: "obs-prior-123:e:1" });
});
