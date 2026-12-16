import { expect, it } from "vitest";
import { runCuaAction } from "./cuaActions";

it("validates every stroke before input and stops a desktop path at the first changed window", async () => {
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
    result: { completedCount: 1, stoppedAt: 2, doNotReplay: true },
  });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ laneId: "lane", from: { x: -30, y: 10 }, to: { x: -20, y: 20 } });
});
