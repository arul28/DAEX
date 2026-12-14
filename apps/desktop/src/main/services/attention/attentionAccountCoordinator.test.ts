import { describe, expect, it, vi } from "vitest";
import { PushRelayRequestError } from "../../../../../ade-cli/src/services/push/pushRelayClient";
import { AttentionAccountCoordinator } from "./attentionAccountCoordinator";

describe("AttentionAccountCoordinator presence", () => {
  /**
   * The relay refusing the account token even after the client's forced
   * refresh (e.g. a token older than an account removal) used to throw out of
   * every presence heartbeat into the window's IPC call and Sentry. It is the
   * account state, not a defect: back off and log the edge once.
   */
  it("backs off when the relay refuses the account token instead of failing every heartbeat", async () => {
    const reportAttentionPresence = vi.fn(async () => {
      throw new PushRelayRequestError("reportAttentionPresence", 401, "account token rejected");
    });
    const warn = vi.fn();
    const coordinator = new AttentionAccountCoordinator({
      getLogger: () => ({ warn, info: vi.fn() }),
      accountAttentionClient: {
        reportAttentionPresence,
        getAttentionSnapshot: vi.fn(),
        acknowledgeAttention: vi.fn(),
        getAttentionPreferences: vi.fn(),
        putAttentionPreferences: vi.fn(),
      } as never,
      getCurrentAccountOwnerId: () => "account-a",
    });

    await expect(coordinator.reportPresence({ deviceId: "mac-1", platform: "macOS" }))
      .resolves.toEqual({ userActive: null });
    await expect(coordinator.reportPresence({ deviceId: "mac-1", platform: "macOS" }))
      .resolves.toEqual({ userActive: null });

    // The second heartbeat falls inside the backoff and never reaches the relay.
    expect(reportAttentionPresence).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("attention.presence_no_account_token", expect.anything());
  });
});
