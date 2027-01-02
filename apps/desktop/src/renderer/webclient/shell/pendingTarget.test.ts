import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetPendingLinkSavedBy,
  PENDING_TARGET_TTL_MS,
  readPendingPage,
  readPendingTarget,
  stashPendingPage,
  stashPendingTarget,
} from "./pendingTarget";

const APP = "https://app.example.test";
const SAVED_AT = 1_800_000_000_000;

describe("the page kept across a sign-in", () => {
  const values = new Map<string, string>();
  const stored = () => [...values.values()].join("\n");

  beforeEach(() => {
    values.clear();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [`${APP}/settings`, "/settings"],
    [`${APP}/settings/?tab=integrations#github-connection`, "/settings?tab=integrations#github-connection"],
    [`${APP}/settings?tab=integrations#add-mcp-context7`, "/settings?tab=integrations#add-mcp-context7"],
    [`${APP}/bots`, "/bots"],
    [`${APP}/activity`, "/activity"],
    [`${APP}/attention`, "/activity"],
    [`${APP}/upstream/owner/repo/12`, "/upstream/owner/repo/12"],
    [`${APP}/verify/repo/owner/repo`, "/verify/repo/owner/repo"],
    [`${APP}/verify/repo/owner/repo?tab=app&code=SECRET`, "/verify/repo/owner/repo?tab=app"],
    [`${APP}/verify/run/run-1`, "/verify/run/run-1"],
  ])("keeps the page of %s until the time limit", (address, page) => {
    stashPendingPage(address, SAVED_AT);
    expect(readPendingPage(SAVED_AT + PENDING_TARGET_TTL_MS)).toBe(page);
    expect(readPendingPage(SAVED_AT + PENDING_TARGET_TTL_MS + 1)).toBeNull();
  });

  it.each([
    [`${APP}/settings?code=SECRET&state=SECRET&tab=general&invite=SECRET#access_token=SECRET`, "/settings?tab=general"],
    [`${APP}/settings?tab=sk-live-51habc123def456#ghp-abc123def4567890`, "/settings"],
    [`${APP}/upstream/anything/tok_SECRET`, "/upstream"],
    [`${APP}/verify/anything/tok_SECRET`, "/verify"],
    [`${APP}/settings?tab=eyJSECRET.eyJSECRET.SECRET`, "/settings"],
    [`${APP}/settings?tab=//evil.example/SECRET`, "/settings"],
    [`${APP}/bots?token=SECRET&new=1`, "/bots"],
    [`${APP}/activity?next=https://evil.example/SECRET`, "/activity"],
    [`${APP}/upstream?code=SECRET`, "/upstream"],
    [`${APP}/verify/run/run-1?code=SECRET`, "/verify/run/run-1"],
  ])("stores no other part of %s", (address, page) => {
    stashPendingPage(address, SAVED_AT);
    expect(readPendingPage(SAVED_AT)).toBe(page);
    expect(stored()).not.toContain("SECRET");
  });

  it.each([
    `${APP}/account/callback?code=SECRET&state=SECRET`,
    `${APP}/sign-in/return?continue=SECRET`,
    `${APP}//evil.example/settings`,
    `${APP}/settings.evil.example`,
    `${APP}/upstream/..//evil.example`,
    "javascript:alert(1)",
  ])("keeps nothing for %s, and forgets the page before it", (address) => {
    stashPendingPage(`${APP}/settings`, SAVED_AT);
    stashPendingPage(address, SAVED_AT);
    expect(readPendingPage(SAVED_AT)).toBeNull();
    expect(stored()).toBe("");
  });

  it("checks a stored value again, so an edited one cannot leave the app", () => {
    stashPendingPage(`${APP}/bots`, SAVED_AT);
    const [key] = values.keys();
    values.set(key!, JSON.stringify({ value: "https://evil.example/", savedAtMs: SAVED_AT }));
    expect(readPendingPage(SAVED_AT)).toBeNull();
    values.set(key!, JSON.stringify({ value: "//evil.example/settings", savedAtMs: SAVED_AT }));
    expect(readPendingPage(SAVED_AT)).toBe("/settings");
  });

  it("keeps the newest link only, a page or a target", () => {
    stashPendingPage(`${APP}/settings`, SAVED_AT);
    stashPendingTarget({ kind: "lane", laneId: "lane-1" }, SAVED_AT);
    expect(readPendingPage(SAVED_AT)).toBeNull();
    stashPendingPage(`${APP}/bots`, SAVED_AT);
    expect(readPendingTarget(SAVED_AT)).toBeNull();
    expect(readPendingPage(SAVED_AT)).toBe("/bots");
  });

  it.each([
    ["page", () => stashPendingPage(`${APP}/settings`, SAVED_AT)],
    ["target", () => stashPendingTarget({ kind: "lane", laneId: "lane-1" }, SAVED_AT)],
  ])("an ended session forgets its own %s, not a newer one of another tab", (_kind, save) => {
    save();
    forgetPendingLinkSavedBy(SAVED_AT - 1);
    expect(readPendingPage(SAVED_AT) ?? readPendingTarget(SAVED_AT)).not.toBeNull();
    forgetPendingLinkSavedBy(SAVED_AT);
    expect(stored()).toBe("");
  });
});
