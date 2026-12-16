import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import type { BotId } from "../../../../shared/types/bots";
import type { ToolHold } from "../../../../shared/types/toolHolds";
import type { CopilotNativeHandlers } from "../copilot/copilotNative";
import { createScreenControl, onScreenControlChanged, type ScreenControl } from "./screenControl";

const SCOUT = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const CHAT = "scout-chat";
const call = { chatSessionId: CHAT };

let control: ScreenControl;
let origin: SessionInputOrigin | null;
let off: Set<BotId>;
let folders: string[];
/** What the person does while the native processes start. */
let whileStarting: (() => void) | null;
/** What happens once the new session is there, before its start ends. */
let whileArming: (() => void) | null;

function build(): ScreenControl {
  return createScreenControl({
    holds: { takeOver: () => ({ holdId: "h" }) as ToolHold, handBack: () => null, list: () => [] },
    scoutOf: (chat) => (chat === CHAT ? SCOUT : null),
    saved: {
      isOff: (botId) => off.has(botId),
      setOff: (botId, next) => {
        if (next) off.add(botId);
        else off.delete(botId);
        return true;
      },
    },
    inputOrigin: () => origin,
    cloud: false,
    platform: "darwin",
    // Two native processes that arm at once and answer every question.
    startNative: async (handlers: CopilotNativeHandlers) => {
      const folder = mkdtempSync(path.join(os.tmpdir(), "screen-control-test-"));
      folders.push(folder);
      whileStarting?.();
      return {
        folder,
        brake: (command) => {
          if (command.type !== "arm") return;
          whileArming?.();
          setImmediate(() => handlers.onEvent({ type: "armed", epoch: command.epoch, idleMs: 60_000 }));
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
  whileStarting = null;
  whileArming = null;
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
    // Less than now: the session, and the step in it, end at once. The windows hear of one change, not of a new start.
    const told: (string | null)[] = [];
    const stopListening = onScreenControlChanged((event) => told.push(event.state.session));
    expect((await set("teach")).session).toBeNull();
    await vi.waitFor(() => expect(told.at(-1)).toBe("teach"));
    stopListening();
    expect(told).not.toContain(null);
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
  });

  it("holds a start of the Scout's own to a pick made while it starts", async () => {
    control.service.noteTurnStarted(CHAT);
    whileStarting = () => void set("teach");
    let acted: Promise<unknown> | null = null;
    whileArming = () => {
      if (session() === "drive") acted ??= control.service.input(call, { op: "press", key: "Enter" }).catch(String);
    };
    await expect(control.service.start(call, { mode: "drive" })).rejects.toThrow("copilot_cancelled");
    expect(session()).not.toBe("drive");
    await vi.waitFor(() => expect(session()).toBe("teach"));
    expect(await acted).toContain("set screen control to teach");
  });

  it("starts nothing for a turn that another computer asked for", async () => {
    await set("drive");
    origin = { clientId: "phone", local: false };
    control.service.noteTurnStarted(CHAT);
    await expect(control.service.start(call, { mode: "drive" })).rejects.toThrow("copilot_local_only");
    expect(session()).toBeNull();
  });
});
