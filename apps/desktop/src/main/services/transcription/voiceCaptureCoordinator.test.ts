import { describe, expect, it } from "vitest";
import { createVoiceCaptureCoordinator, type VoiceCaptureOwnerHandle } from "./voiceCaptureCoordinator";
import type {
  VoiceCaptureControlMessage,
  VoiceCaptureState,
} from "../../../shared/voiceCapture";

function createFakeOwner(webContentsId: number): {
  handle: VoiceCaptureOwnerHandle;
  controls: VoiceCaptureControlMessage[];
  focusCount: () => number;
  lose: (reason?: string) => void;
  markDeadSilently: () => void;
} {
  let alive = true;
  let focused = 0;
  const controls: VoiceCaptureControlMessage[] = [];
  const lossListeners = new Set<(reason: string) => void>();

  return {
    handle: {
      webContentsId,
      isAlive: () => alive,
      sendControl: (msg) => {
        controls.push(msg);
      },
      focusWindow: () => {
        focused += 1;
      },
      watchLoss: (onLost) => {
        lossListeners.add(onLost);
        return () => {
          lossListeners.delete(onLost);
        };
      },
    },
    controls,
    focusCount: () => focused,
    lose: (reason = "window-closed") => {
      alive = false;
      for (const listener of [...lossListeners]) {
        listener(reason);
      }
    },
    markDeadSilently: () => {
      alive = false;
    },
  };
}

describe("createVoiceCaptureCoordinator", () => {
  it("enforces one capture across all windows and strips extra fields on broadcast", () => {
    const broadcasts: Array<VoiceCaptureState | null> = [];
    const coordinator = createVoiceCaptureCoordinator({
      broadcastState: (state) => broadcasts.push(state),
    });

    const ownerA = createFakeOwner(10);
    const ownerB = createFakeOwner(20);

    expect(coordinator.claim("cap-1", ownerA.handle)).toBe(true);
    // Claim immediately broadcasts starting state so other windows lock out and show controls.
    expect(broadcasts).toEqual([
      { id: "cap-1", phase: "starting", startedAt: 0, silent: false },
    ]);
    // Idempotent for same owner + same id; rejected for any other window.
    expect(coordinator.claim("cap-1", ownerA.handle)).toBe(true);
    expect(coordinator.claim("cap-2", ownerB.handle)).toBe(false);

    // Non-owner updates and clears are ignored.
    coordinator.update(20, {
      id: "cap-1",
      phase: "recording",
      startedAt: 1_000,
      silent: false,
    });
    coordinator.update(20, null);
    expect(broadcasts).toHaveLength(1);
    expect(coordinator.getState()).toEqual({
      id: "cap-1",
      phase: "starting",
      startedAt: 0,
      silent: false,
    });

    // Extra fields on owner payload are stripped so no content leaks across windows.
    coordinator.update(10, {
      id: "cap-1",
      phase: "recording",
      startedAt: 5_000,
      silent: false,
      transcript: "secret draft text",
      draftId: "private-draft",
    } as unknown as VoiceCaptureState);

    expect(broadcasts).toEqual([
      { id: "cap-1", phase: "starting", startedAt: 0, silent: false },
      { id: "cap-1", phase: "recording", startedAt: 5_000, silent: false },
    ]);
    expect(Object.keys(broadcasts[1]!)).toEqual(["id", "phase", "startedAt", "silent"]);
    // Newly opened window snapshot returns the exact active state.
    expect(coordinator.getState()).toEqual({
      id: "cap-1",
      phase: "recording",
      startedAt: 5_000,
      silent: false,
    });

    // Stale id update from owner is ignored; identical state is deduplicated.
    coordinator.update(10, { id: "cap-stale", phase: "transcribing", startedAt: 5_000, silent: false });
    coordinator.update(10, { id: "cap-1", phase: "recording", startedAt: 5_000, silent: false });
    expect(broadcasts).toHaveLength(2);

    // Same window superseding its own capture (e.g. cancelled mid-start + quick restart) succeeds.
    expect(coordinator.claim("cap-1b", ownerA.handle)).toBe(true);
    expect(coordinator.getState()).toEqual({
      id: "cap-1b",
      phase: "starting",
      startedAt: 0,
      silent: false,
    });

    // Explicit null release clears state and frees ownership for window B.
    coordinator.update(10, null);
    expect(broadcasts.at(-1)).toBeNull();
    expect(coordinator.getState()).toBeNull();
    expect(coordinator.claim("cap-2", ownerB.handle)).toBe(true);
  });

  it("releases ownership and broadcasts null on owner loss", () => {
    const broadcasts: Array<VoiceCaptureState | null> = [];
    const menuSyncs: Array<VoiceCaptureState | null> = [];
    const coordinator = createVoiceCaptureCoordinator({
      broadcastState: (state) => broadcasts.push(state),
      createMenuBar: () => ({
        sync: (state) => menuSyncs.push(state),
        dispose: () => {},
      }),
    });

    const ownerA = createFakeOwner(10);
    const ownerB = createFakeOwner(20);

    expect(coordinator.claim("cap-1", ownerA.handle)).toBe(true);
    coordinator.update(10, { id: "cap-1", phase: "recording", startedAt: 1_000, silent: false });

    ownerA.lose("render-process-gone");

    expect(coordinator.getState()).toBeNull();
    expect(broadcasts.at(-1)).toBeNull();
    expect(menuSyncs.at(-1)).toBeNull();
    expect(coordinator.claim("cap-2", ownerB.handle)).toBe(true);

    // Silent death without callback is still detected on next claim/getState.
    ownerB.markDeadSilently();
    expect(coordinator.getState()).toBeNull();
    const ownerC = createFakeOwner(30);
    expect(coordinator.claim("cap-3", ownerC.handle)).toBe(true);
  });

  it("routes controls to the owning window and rejects stale or out-of-phase controls", () => {
    const broadcasts: Array<VoiceCaptureState | null> = [];
    const coordinator = createVoiceCaptureCoordinator({
      broadcastState: (state) => broadcasts.push(state),
    });

    const ownerA = createFakeOwner(10);
    expect(coordinator.claim("cap-1", ownerA.handle)).toBe(true);
    coordinator.update(10, { id: "cap-1", phase: "starting", startedAt: 0, silent: false });

    // Finish is rejected while starting; focus and cancel are allowed.
    coordinator.control({ id: "cap-1", action: "finish" });
    expect(ownerA.controls).toEqual([]);

    coordinator.control({ id: "cap-1", action: "focus" });
    expect(ownerA.focusCount()).toBe(1);
    expect(ownerA.controls).toEqual([{ id: "cap-1", action: "focus" }]);

    // Recording phase allows finish and cancel; wrong id is ignored.
    coordinator.update(10, { id: "cap-1", phase: "recording", startedAt: 2_000, silent: false });
    coordinator.control({ id: "cap-old", action: "cancel" });
    coordinator.control({ id: "cap-1", action: "finish" });
    expect(ownerA.controls).toEqual([
      { id: "cap-1", action: "focus" },
      { id: "cap-1", action: "finish" },
    ]);
    // Control itself does not clear state; owner transitions and clears explicitly.
    expect(coordinator.getState()?.phase).toBe("recording");

    // Transcribing rejects finish, but allows Return to draft (focus) and Cancel.
    coordinator.update(10, { id: "cap-1", phase: "transcribing", startedAt: 2_000, silent: false });
    coordinator.control({ id: "cap-1", action: "finish" });
    coordinator.control({ id: "cap-1", action: "focus" });
    coordinator.control({ id: "cap-1", action: "cancel" });
    expect(ownerA.focusCount()).toBe(2);
    expect(ownerA.controls).toEqual([
      { id: "cap-1", action: "focus" },
      { id: "cap-1", action: "finish" },
      { id: "cap-1", action: "focus" },
      { id: "cap-1", action: "cancel" },
    ]);

    coordinator.update(10, null);
    coordinator.control({ id: "cap-1", action: "focus" });
    expect(ownerA.focusCount()).toBe(2);
  });
});
