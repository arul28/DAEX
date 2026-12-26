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
    result: { completedCount: 2, stoppedAt: 3, doNotReplay: true, failedStep: { index: 2, action: "drag" } },
  });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({
    laneId: "lane",
    from: { x: -30, y: 10 },
    to: { x: -10, y: 20 },
    path: [{ x: -30, y: 10 }, { x: -20, y: 20 }, { x: -10, y: 20 }],
  });
});

it("lists a whole page on a full observe without reporting its unseen part as removed on the next step", async () => {
  const owner = {};
  const row = (index: number, label: string, offscreen: boolean) =>
    ({ index, handle: `obs-${label}`, selector: `#${label}`, label, offscreen });
  const asked: unknown[] = [];
  const run = (action: string, args: Record<string, unknown>) => runCuaAction(owner, "caller", {
    domain: "built_in_browser", action, args: { tabId: "tab-1", ...args },
  }, async (call) => {
    if (call.action === "observe") asked.push((call.args as { wholePage?: boolean }).wholePage ?? false);
    const whole = (call.args as { wholePage?: boolean }).wholePage === true;
    return { result: call.action === "observe" ? {
      tabId: "tab-1", url: "http://127.0.0.1/", batchGuard: "[]",
      dom: { elements: [row(1, "top", false), ...(whole ? [row(2, "below", true)] : [])] },
    } : { ok: true } };
  });
  const full = await run("observe", { diff: false }) as { result: { dom: { elements: unknown[] } } };
  expect(full.result.dom.elements).toHaveLength(2);
  const next = await run("observe", { diff: true });
  expect(asked).toEqual([true, false]);
  expect(JSON.stringify(next)).not.toContain("below");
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

it("normalizes unified batch actions across web, desktop, and mobile with structured failure metadata and unchangedCount diffs", async () => {
  const browserSent: Array<{ action: string; args: Record<string, unknown> }> = [];
  const browserBatch = (steps: unknown[]) => runCuaAction({}, "caller", {
    domain: "built_in_browser",
    action: "batch",
    args: { tabId: "tab-1", steps },
  }, async ({ action, args }) => {
    if (action !== "observe") browserSent.push({ action: String(action), args: args as Record<string, unknown> });
    const count = browserSent.length;
    return {
      result: action === "observe" ? {
        tabId: "tab-1",
        url: "http://127.0.0.1/form",
        batchGuard: JSON.stringify([1, "http://127.0.0.1/form", []]),
        dom: {
          elements: [
            { index: 0, handle: "obs-1:e:0", selector: "#name", label: "Name", value: count >= 1 ? "Ada" : "" },
            { index: 1, handle: "obs-1:e:1", selector: "#save", label: "Save" },
          ],
        },
      } : { ok: true },
    };
  });

  const browserRes = await browserBatch([
    { action: "fill", selector: "#name", value: "Ada" },
    { action: "tap", selector: "#save" },
    { action: "press", key: "Enter" },
    { action: "scroll", direction: "down", amount: 300 },
    { action: "wait", selector: "#done", timeoutMs: 2000 },
    { action: "settle", quietMs: 0, timeoutMs: 100 },
  ]);
  expect(browserRes).toMatchObject({
    result: {
      ok: true,
      completedCount: 6,
      observation: { unchangedCount: expect.any(Number), totalElements: 2 },
    },
  });
  expect(browserSent.map((s) => s.action)).toEqual(["fill", "click", "dispatchKey", "scroll", "wait", "settle"]);
  expect(browserSent[3]!.args).toMatchObject({ deltaX: 0, deltaY: 300 });

  // Mobile batch normalizes click/fill/press/touchPath/scroll/wait into ios_simulator methods.
  const iosSent: Array<{ action: string; args: Record<string, unknown> }> = [];
  const iosRes = await runCuaAction({}, "caller", {
    domain: "ios_simulator",
    action: "batch",
    args: {
      laneId: "lane-1",
      steps: [
        { action: "click", label: "Email" },
        { action: "fill", handle: "ref-email", value: "ada@example.com" },
        { action: "press", key: "return" },
        { action: "touchPath", path: "10,20;30,40;50,60" },
        { action: "scroll", direction: "down", amount: 2 },
        { action: "wait", label: "Done", timeoutMs: 1000 },
      ],
    },
  }, async ({ action, args }) => {
    if (action === "getScreenSnapshot") {
      return { result: { deviceUdid: "sim-1", elements: [{ ref: "ref-email", role: "TextField", label: "Email" }] } };
    }
    if (action === "getForegroundApp") return { result: { bundleId: "com.test.app", pid: 10 } };
    iosSent.push({ action: String(action), args: args as Record<string, unknown> });
    return { result: { ok: true } };
  });
  expect(iosRes).toMatchObject({ result: { ok: true, completedCount: 6 } });
  expect(iosSent.map((s) => s.action)).toEqual(["tapElement", "fillElement", "pressKey", "touchPath", "scroll", "waitForElement"]);
  expect(iosSent[0]!.args).toMatchObject({ query: { label: "Email" } });
  expect(iosSent[1]!.args).toMatchObject({ query: { ref: "ref-email" }, text: "ada@example.com" });
  expect(iosSent[3]!.args).toMatchObject({ points: [{ x: 10, y: 20 }, { x: 30, y: 40 }, { x: 50, y: 60 }] });

  // Window-scoped mac_desktop fill preserves its explicit target while scoping windowId.
  const desktopSent: Array<{ action: string; args: Record<string, unknown> }> = [];
  const desktopRes = await runCuaAction({}, "caller", {
    domain: "mac_desktop",
    action: "batch",
    args: {
      laneId: "lane-1",
      windowId: 42,
      steps: [{ action: "fill", text: "Search", value: "hello" }],
    },
  }, async ({ action, args }) => {
    if (action !== "observe") desktopSent.push({ action: String(action), args: args as Record<string, unknown> });
    return {
      result: action === "observe" ? {
        windows: [{ id: 42 }],
        elements: [{ handle: "h-focused", role: "AXTextField", focused: true, windowId: 42 }],
      } : { ok: true },
    };
  });
  expect(desktopRes).toMatchObject({ result: { ok: true, completedCount: 1 } });
  expect(desktopSent[0]).toMatchObject({
    action: "type",
    args: { target: { text: "Search", windowId: 42 }, text: "hello", clear: true },
  });

  // Structured failedStep + stoppedReason on refused step, and clear validation errors before dispatch.
  await expect(browserBatch([{ action: "click", selector: "#ok", laneId: "spoof" }]))
    .rejects.toThrow(/Invalid built_in_browser batch step 1 \(click\): unexpected field "laneId"/);
  await expect(browserBatch([{ action: "drag", fromX: 0, fromY: 0, toX: 10, toY: 10, durationMs: 200 }]))
    .rejects.toThrow(/unexpected field "durationMs"/);
  await expect(browserBatch([{ action: "click", handle: "h1", ref: "r1" }]))
    .rejects.toThrow(/pass either "handle" or "ref", not both/);
  for (const [scroll, why] of [[{ deltaY: 5, x: 1, y: 2, selector: "#feed" }, /not both/], [{ deltaY: 100_001 }, /at most 100000 px/]] as const) {
    await expect(runCuaAction({}, "caller", { domain: "app_control", action: "batch", args: { steps: [{ action: "scroll", ...scroll }] } }, async () => ({ result: {} })))
      .rejects.toThrow(why);
  }
  const settleTimeout = await runCuaAction({}, "caller", {
    domain: "mac_desktop",
    action: "batch",
    args: { laneId: "lane-1", steps: [{ action: "settle", quietMs: 200, timeoutMs: 500 }, { action: "click", x: 1, y: 2 }] },
  }, async ({ action }) => ({
    result: action === "observe" ? { windows: [{ id: 1 }], elements: [{ role: "AXWindow" }] } : { ok: true, settled: false },
  }));
  expect(settleTimeout).toMatchObject({
    result: { ok: false, outcome: "refused", completedCount: 0, failedStep: { index: 1, action: "settle" } },
  });
  const refused = await runCuaAction({}, "caller", {
    domain: "built_in_browser",
    action: "batch",
    args: { tabId: "tab-1", steps: [{ action: "click", selector: "#missing" }] },
  }, async ({ action }) => ({
    result: action === "observe" ? {
      tabId: "tab-1", url: "http://127.0.0.1", batchGuard: JSON.stringify([1, "http://127.0.0.1", []]),
      dom: { elements: [{ index: 0, handle: "obs-1:e:0", selector: "#ok", label: "OK" }] },
    } : { ok: false, reason: "element not found" },
  }));
  expect(refused).toMatchObject({
    result: {
      ok: false,
      outcome: "refused",
      completedCount: 0,
      stoppedAt: 1,
      stoppedReason: "element not found",
      failedStep: { index: 1, action: "click", reason: "element not found" },
    },
  });
});
