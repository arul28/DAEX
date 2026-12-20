import { expect, it, vi } from "vitest";
import { createTerminalWatchService } from "./terminalWatchService";

it("keeps only local terminal watches eligible for project recovery as chats move", async () => {
  let changed!: (event: { sessionId: string; reason: "meta-updated" }) => void;
  const moved = new Set(["away"]);
  const transitions: boolean[] = [];
  const messageSession = vi.fn();
  const service = createTerminalWatchService({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ptyService: {
      readTerminal: async () => ({ terminalId: "shell", data: "", nextSince: 0 }),
      hasLivePty: () => true,
      onData: () => () => {},
      onExit: () => () => {},
    },
    sessionService: {
      get: (id) => ({ toolType: id === "shell" ? "shell" : "claude-chat" }),
      onChanged: (listener) => { changed = listener; return () => {}; },
    },
    messageSession,
    isChatMovedAway: (id) => moved.has(id),
    onPresence: (active) => transitions.push(active),
  });
  try {
    await service.watch({ terminalId: "shell", chatSessionId: "away" });
    expect(transitions).toEqual([]);
    await service.watch({ terminalId: "shell", chatSessionId: "here" });
    moved.add("here");
    changed({ sessionId: "here", reason: "meta-updated" });
    moved.delete("away");
    changed({ sessionId: "away", reason: "meta-updated" });
    service.unwatch({ chatSessionId: "away", terminalId: "shell" });
    expect(transitions).toEqual([true, false, true, false]);
    expect(messageSession).not.toHaveBeenCalled();
  } finally {
    service.dispose();
  }
});
