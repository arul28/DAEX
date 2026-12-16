import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import type { BotId } from "../../../../shared/types/bots";
import type { ToolHold } from "../../../../shared/types/toolHolds";
import type { CopilotNativeHandlers } from "../copilot/copilotNative";
import { createScreenControl, type ScreenControl } from "./screenControl";

const SCOUT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const CHAT = "scout-chat";
const call = { chatSessionId: CHAT };

let control: ScreenControl;
let origin: SessionInputOrigin | null;
let off: Set<BotId>;
let folders: string[];

function build(platform: NodeJS.Platform = "darwin"): ScreenControl {
  return createScreenControl({
    holds: { takeOver: () => ({ holdId: "h" }) as ToolHold, handBack: () => null, list: () => [] },
    scoutOf: (chat) => (chat === CHAT ? SCOUT : null),
    saved: {
      isOff: (botId) => off.has(botId),
      setOff: (botId, next) => void (next ? off.add(botId) : off.delete(botId)),
    },
    inputOrigin: () => origin,
    cloud: false,
    platform,
    // Two native processes that arm at once and answer every question.
    startNative: async (handlers: CopilotNativeHandlers) => {
      const folder = mkdtempSync(path.join(os.tmpdir(), "screen-control-test-"));
      folders.push(folder);
      return {
        folder,
        brake: (command) => {
          if (command.type === "arm") setImmediate(() => handlers.onEvent({ type: "armed", epoch: command.epoch, idleMs: 60_000 }));
        },
        stage: () => undefined,
        ask: async () => ({ ok: true }),
        dispose: () => undefined,
      };
    },
  });
}

const set = (mode: "off" | "teach" | "assist" | "drive") =>
  control.set({ botId: SCOUT, chatSessionId: CHAT, mode, inputOrigin: { clientId: "desk", local: true } });
const session = () => control.state(SCOUT, CHAT).session;

beforeEach(() => {
  origin = { clientId: "desk", local: true };
  off = new Set();
  folders = [];
  control = build();
});
afterEach(() => {
  control.service.dispose();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

describe("the person's pick of screen control", () => {
  it("starts with the next turn, changes during it, and ends at once with Off", async () => {
    await set("assist");
    expect(session()).toBeNull();
    control.service.noteTurnStarted(CHAT);
    await vi.waitFor(() => expect(session()).toBe("assist"));
    await set("teach");
    await vi.waitFor(() => expect(session()).toBe("teach"));
    expect((await set("off")).session).toBeNull();
    expect(session()).toBeNull();
  });

  it("refuses the Scout's own start after Off, also in a new brain", async () => {
    control.service.noteTurnStarted(CHAT);
    await set("off");
    await expect(control.service.start(call, { mode: "teach" })).rejects.toThrow("copilot_cancelled");
    control.service.dispose();
    control = build();
    control.service.noteTurnStarted(CHAT);
    expect(control.state(SCOUT, CHAT).choice).toBe("off");
    await expect(control.service.start(call, { mode: "teach" })).rejects.toThrow("copilot_cancelled");
  });

  it("is the most that the Scout may take", async () => {
    control.service.noteTurnStarted(CHAT);
    await set("assist");
    await vi.waitFor(() => expect(session()).toBe("assist"));
    await expect(control.service.start(call, { mode: "drive" })).rejects.toThrow("copilot_cancelled");
    await control.service.start(call, { mode: "teach" });
    expect(session()).toBe("teach");
  });

  it("holds a start of the Scout's own to a pick made while it starts", async () => {
    control.service.noteTurnStarted(CHAT);
    const started = control.service.start(call, { mode: "drive" });
    await set("teach");
    await expect(started).rejects.toThrow("copilot_cancelled");
    await vi.waitFor(() => expect(session()).toBe("teach"));
    expect(control.state(SCOUT, CHAT).problem).toBeNull();
  });

  it("starts nothing for a turn that another computer asked for", async () => {
    await set("drive");
    origin = { clientId: "phone", local: false };
    control.service.noteTurnStarted(CHAT);
    await expect(control.service.start(call, { mode: "drive" })).rejects.toThrow("copilot_local_only");
    expect(session()).toBeNull();
  });

  it("is not there on Linux", async () => {
    control.service.dispose();
    control = build("linux");
    expect(control.state(SCOUT, CHAT)).toMatchObject({ supported: false, modes: [] });
    await expect(set("drive")).rejects.toThrow("copilot_unsupported_platform");
  });
});
