import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductAnalyticsCapture, ProductAnalyticsCaptureResult } from "../../../shared/types/productAnalytics";

const captureProblem = vi.hoisted(() => vi.fn());
vi.mock("../../../shared/sentry/capture", async (original) => ({
  ...await original<typeof import("../../../shared/sentry/capture")>(),
  captureProblem,
}));

import { connectCuaAnalytics, flushCuaAnalytics, resetCuaAnalyticsForTesting, trackCuaCall } from "./cuaProductAnalytics";
import { sanitizeProductAnalyticsProperties } from "./productAnalyticsPolicy";

const SECRET = "Pay_Jane_Doe_4111";
let sent: Array<{ event: string; properties: Record<string, unknown> }>;
let answer: ProductAnalyticsCaptureResult;

beforeEach(() => {
  resetCuaAnalyticsForTesting();
  captureProblem.mockReset();
  sent = [];
  answer = { accepted: true, reason: "accepted" };
  connectCuaAnalytics({
    captureInternal: (input: ProductAnalyticsCapture) => {
      if (answer.accepted) sent.push({ event: input.event, properties: sanitizeProductAnalyticsProperties(input.event, input.properties) });
      return answer;
    },
  }, "api");
});
afterEach(() => resetCuaAnalyticsForTesting());

const call = (domain: string, action: string, args: unknown, outcome: { result: unknown } | { error: unknown }) =>
  trackCuaCall({ domain, action, args, scout: false })?.("result" in outcome ? { result: { domain, action, result: outcome.result } } : outcome);

describe("computer-use telemetry at the action endpoint", () => {
  it("rolls calls up by closed dimensions and sends no screen text, URL or message", () => {
    const page = { url: `https://bank.test/${SECRET}`, title: SECRET, dom: { elements: [{ text: SECRET }, { text: "b" }] }, dataUrl: "data:image/png;base64,AAAA" };
    call("built_in_browser", "observe", {}, { result: page });
    call("built_in_browser", "observe", {}, { result: page });
    call("built_in_browser", "click", { text: SECRET }, { error: new Error(`${SECRET}: no such button`) });
    call("built_in_browser", "click", { text: SECRET }, { error: Object.assign(new Error(SECRET), { code: `No button ${SECRET}` }) });
    call("mac_desktop", "click", {}, { error: new Error(`MAC_DESKTOP_USER_HAS_CONTROL: ${SECRET} is in use`) });
    call("app_control", "batch", { steps: [{}, {}, {}] }, { result: { ok: false, outcome: "guard", reason: SECRET } });
    expect(trackCuaCall({ domain: "built_in_browser", action: "getStatus", args: {}, scout: false })).toBeNull();
    flushCuaAnalytics();

    expect(JSON.stringify([sent, captureProblem.mock.calls])).not.toMatch(/Jane|4111|bank\.test/i);
    expect(sent).toEqual([
      { event: "cua_observe", properties: expect.objectContaining({ cua_surface: "browser", backend: "cdp", call_count: 2, element_count: 2 }) },
      { event: "cua_action", properties: expect.objectContaining({ cua_surface: "browser", action_kind: "click", call_count: 2, error_code: "uncoded" }) },
      { event: "cua_action", properties: expect.objectContaining({ error_code: "mac_desktop_user_has_control", safety_blocked: true }) },
      { event: "cua_action", properties: expect.objectContaining({ cua_surface: "app_control", action_kind: "batch", batch_size: 3, error_code: "batch_guard" }) },
    ]);
  });

  it("keeps a window PostHog could not take yet", () => {
    call("cloud_phone", "look", {}, { result: {} });
    answer = { accepted: false, reason: "rate_limited" };
    flushCuaAnalytics();
    call("cloud_phone", "look", {}, { result: {} });
    answer = { accepted: true, reason: "accepted" };
    flushCuaAnalytics();
    expect(sent).toEqual([{ event: "cua_observe", properties: expect.objectContaining({ cua_surface: "cloud_iphone", call_count: 2 }) }]);
    flushCuaAnalytics();
    expect(sent).toHaveLength(1);
  });

  it("opens one Sentry issue for a driver that keeps failing, and none for an agent's own misses", () => {
    for (let i = 0; i < 20; i += 1) call("app_control", "agentClick", {}, { error: new Error("No element matches") });
    expect(captureProblem).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i += 1) call("ios_simulator", "tap", {}, { error: Object.assign(new Error(SECRET), { code: "SIM_HELPER_EXITED" }) });
    expect(captureProblem).toHaveBeenCalledTimes(1);
    expect(captureProblem.mock.calls[0]![1]).toMatchObject({
      tags: { "cua.surface": "ios_sim", "cua.backend": "sim_helper", "cua.error_code": "sim_helper_exited" },
      fingerprint: ["cua", "driver_failure", "ios_sim"],
    });
  });
});
