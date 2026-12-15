import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdeAccountStatus } from "../../../shared/types";
import { canRemoveHomeWidget, normalizeHomeLayout, normalizeHomeLayouts } from "./homeLayout";
import {
  claimHomePromptHandoff,
  clearHomePromptHandoff,
  matchesHomePromptProjectTarget,
  queueHomePromptHandoff,
} from "../../lib/homePromptHandoff";

describe("home layout migration and chat-first routing contracts", () => {
  it("defaults brand-new users to Chat Focus while preserving Dashboard for existing stored layouts", () => {
    const fresh = normalizeHomeLayouts(null, null);
    expect(fresh.presets[0]?.layout.mode).toBe("chat");
    expect(fresh.presets[0]?.layout.items.map((item) => item.type)).toEqual(["projects", "heatmap"]);
    expect(fresh.lastChatMode).toBe("chat");

    // Projects widget can never be dropped from a layout so users always have a way to open projects.
    const noProjects = normalizeHomeLayout({ mode: "chat", items: [{ id: "clock", type: "clock", size: "s" }], columns: 3 }, "chat");
    expect(noProjects.items[0]?.type).toBe("projects");
    expect(canRemoveHomeWidget(noProjects.items, noProjects.items[0]!.id)).toBe(false);
    expect(canRemoveHomeWidget(noProjects.items, "clock")).toBe(true);

    // Existing v2 storage without `mode` (pre-chat-first user) stays on Dashboard.
    const existingV2 = normalizeHomeLayouts(
      {
        version: 2,
        defaultStack: 2,
        activeId: "default",
        presets: [{ id: "default", name: "Default", layout: { items: [], columns: 3 } }],
      },
      null,
    );
    expect(existingV2.presets[0]?.layout.mode).toBe("dashboard");

    // Legacy v1 storage migrates onto Dashboard (zero disruption) and preserves previous layout.
    const legacyV1 = normalizeHomeLayouts(null, { items: [{ id: "clock", type: "clock", size: "s" }], columns: 3 });
    expect(legacyV1.presets[0]?.layout.mode).toBe("dashboard");
    expect(legacyV1.presets.some((preset) => preset.id === "previous")).toBe(true);

    // Explicit hybrid mode is preserved and recorded as `lastChatMode`.
    const explicitHybrid = normalizeHomeLayouts(
      {
        version: 2,
        defaultStack: 2,
        activeId: "default",
        presets: [{ id: "default", name: "Default", layout: { mode: "hybrid", items: [], columns: 3 } }],
      },
      null,
    );
    expect(explicitHybrid.presets[0]?.layout.mode).toBe("hybrid");
    expect(explicitHybrid.lastChatMode).toBe("hybrid");
  });

  it("a Home prompt is claimed once, and only by the pane on its exact binding", () => {
    clearHomePromptHandoff();
    queueHomePromptHandoff({
      text: "Fix flaky CI",
      modelId: "opencode/opencode/big-pickle",
      launch: {
        fastMode: false,
        pick: null,
        laneMode: "new-lane",
        reasoningEffort: null,
        fastTier: null,
        permissionMode: null,
      },
      target: { kind: "project", rootPath: "C:\\Repo\\Alpha", bindingKey: "local:C:\\Repo\\Alpha" },
    });
    // Personal pane and parked Cloud tabs must not claim a locally pinned handoff; exact binding claims once.
    expect(claimHomePromptHandoff((h) => h.target.kind === "personal")).toBeNull();
    expect(claimHomePromptHandoff((h) =>
      matchesHomePromptProjectTarget(h.target, {
        rootPath: "remote:acct-1",
        bindingKey: "remote:__ade_cloud__:acct-1",
        accountProjectId: "acct-1",
      }),
    )).toBeNull();
    const claimed = claimHomePromptHandoff((h) =>
      matchesHomePromptProjectTarget(h.target, { rootPath: "c:/repo/alpha", bindingKey: "local:C:\\Repo\\Alpha" }),
    );
    expect(claimed?.text).toBe("Fix flaky CI");
    expect(claimHomePromptHandoff(() => true)).toBeNull();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a prompt no pane takes comes back once when it expires; a change of account drops it instead", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    // The renderer's window, as far as the handoff and the account watch use it.
    vi.stubGlobal("window", { dispatchEvent: () => true });
    const { publishAccountStatus } = await import("../../lib/account");
    (await import("../../state/accountScopedStorage")).accountScope();
    const handoff = await import("../../lib/homePromptHandoff");
    const status = (userId: string | null) => (
      { signedIn: userId != null, userId, email: null, name: null, expiresAt: null, provider: null, imageUrl: null } as AdeAccountStatus
    );
    const launch = { fastMode: false, pick: null, laneMode: "new-lane" as const, reasoningEffort: null, fastTier: null, permissionMode: null };
    const queue = (text: string) => handoff.queueHomePromptHandoff({
      text,
      modelId: null,
      launch,
      attachments: [{ path: "/repo/.ade/attachments/a.txt", type: "file" }],
      target: { kind: "project", rootPath: "/repo", bindingKey: "local:/repo" },
    });
    publishAccountStatus(status("user-a"));
    const expired = vi.fn();
    handoff.subscribeHomePromptHandoffExpired(expired);

    // Nobody takes it: after the minute it is handed back, with its files, exactly once.
    queue("first prompt");
    vi.advanceTimersByTime(61_000);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(expired.mock.calls[0]![0]).toMatchObject({ text: "first prompt", attachments: [{ path: "/repo/.ade/attachments/a.txt" }] });
    expect(handoff.claimHomePromptHandoff(() => true)).toBeNull();

    // A claimed prompt never comes back.
    queue("second prompt");
    expect(handoff.claimHomePromptHandoff(() => true)?.text).toBe("second prompt");
    vi.advanceTimersByTime(61_000);
    expect(expired).toHaveBeenCalledTimes(1);

    // Another account: the prompt and its cover go, and it is never handed back to the new account.
    queue("third prompt");
    expect(handoff.getHomeSendCover()?.handoff.text).toBe("third prompt");
    publishAccountStatus(status("user-b"));
    expect(handoff.claimHomePromptHandoff(() => true)).toBeNull();
    expect(handoff.getHomeSendCover()).toBeNull();
    vi.advanceTimersByTime(61_000);
    expect(expired).toHaveBeenCalledTimes(1);
  });
});
