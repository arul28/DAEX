import { describe, expect, it } from "vitest";
import { createChatDeleteCascade } from "./chatDeleteCascade";

type Chat = { orchestrationParentSessionId?: string; spawnKind?: "subagent" | "peer" };

function cascadeOver(chats: Map<string, Chat>, stopTurn: (id: string) => void) {
  return createChatDeleteCascade({
    candidatesOf: () => [...chats.keys()],
    lineageOf: (id) => chats.get(id) ?? null,
    isWorkOfItsOwn: () => false,
    exists: (id) => chats.has(id),
    indexLineage: () => {},
    deleteChat: async ({ sessionId }) => {
      chats.delete(sessionId);
      return { recoverable: true };
    },
    onSubagentGoing: () => {},
    stopTurn: async (id) => stopTurn(id),
    awaitStep: async (_id, _step, work) => await work,
    deleteSubagentsElsewhere: () => {},
    logger: { warn: () => {} },
  });
}

describe("chat delete cascade races", () => {
  it("keeps a subagent the person takes over while the delete runs", async () => {
    const chats = new Map<string, Chat>([
      ["root", {}],
      ["child", { orchestrationParentSessionId: "root", spawnKind: "subagent" }],
    ]);
    const cascade = cascadeOver(chats, (id) => {
      if (id === "child") chats.set("child", { orchestrationParentSessionId: "root", spawnKind: "peer" });
    });
    await cascade.deleteSession({ sessionId: "root" });
    expect([...chats.keys()]).toEqual(["child"]);
  });

  it("takes a subagent that a stopping subagent still started", async () => {
    const chats = new Map<string, Chat>([
      ["root", {}],
      ["child", { orchestrationParentSessionId: "root", spawnKind: "subagent" }],
    ]);
    const cascade = cascadeOver(chats, (id) => {
      if (id === "child") chats.set("late", { orchestrationParentSessionId: "child", spawnKind: "subagent" });
    });
    await cascade.deleteSession({ sessionId: "root" });
    expect([...chats.keys()]).toEqual([]);
  });

  it("leaves a chat another machine asked to delete once it reports elsewhere", async () => {
    const chats = new Map<string, Chat>([
      ["child", { orchestrationParentSessionId: "new-parent", spawnKind: "subagent" }],
    ]);
    await cascadeOver(chats, () => {}).deleteSession({ sessionId: "child", onlyIfSubagentOf: "old-parent" });
    expect(chats.has("child")).toBe(true);
  });

  it("cancels provisioning launches for individual Scout/CTO deletes without cascading, prunes mirrored cards on keepSubagents, and skips moved-away copies", async () => {
    const cancelled: string[][] = [];
    const pruned: string[][] = [];
    const warnings: string[] = [];
    const chats = new Map<string, Chat>([
      ["scout-1", {}],
      ["scout-sub", { orchestrationParentSessionId: "scout-1", spawnKind: "subagent" }],
      ["moved-copy", {}],
      ["moved-keep", {}],
      ["scout-keep", {}],
      ["lead-keep", {}],
      ["lead-keep-err", {}],
      ["scout-err", {}],
    ]);
    const ownIds = new Set(["scout-1", "moved-copy", "moved-keep", "scout-keep", "scout-err"]);
    const movedIds = new Set(["moved-copy", "moved-keep"]);
    const cascade = createChatDeleteCascade({
      candidatesOf: () => [...chats.keys()],
      lineageOf: (id) => chats.get(id) ?? null,
      isWorkOfItsOwn: (id) => ownIds.has(id),
      shouldCancelProvisioningOnOwnDelete: (id) => ownIds.has(id) && !movedIds.has(id),
      isCrossMachineMovedCopy: (id) => movedIds.has(id),
      exists: (id) => chats.has(id),
      indexLineage: () => {},
      deleteChat: async ({ sessionId }) => {
        chats.delete(sessionId);
        return { recoverable: true };
      },
      onSubagentGoing: () => {},
      stopTurn: async () => {},
      awaitStep: async (_id, _step, work) => await work,
      deleteSubagentsElsewhere: () => { throw new Error("must not cascade"); },
      cancelProvisioningForDeletedParents: (ids) => {
        if (ids.includes("scout-err")) throw new Error("router boom");
        cancelled.push(ids);
      },
      pruneMirroredCardsForDeletedParents: (ids) => {
        if (ids.includes("lead-keep-err")) throw new Error("prune boom");
        pruned.push(ids);
      },
      logger: { warn: (event) => warnings.push(event) },
    });

    await cascade.deleteSession({ sessionId: "scout-1" });
    expect(chats.has("scout-1")).toBe(false);
    expect(chats.has("scout-sub")).toBe(true);
    expect(cancelled).toEqual([["scout-1"]]);
    expect(pruned).toEqual([]);

    await cascade.deleteSession({ sessionId: "moved-copy" });
    await cascade.deleteSession({ sessionId: "moved-keep", keepSubagents: true });
    await cascade.deleteSession({ sessionId: "scout-keep", keepSubagents: true });
    await cascade.deleteSession({ sessionId: "lead-keep", keepSubagents: true });
    expect(cancelled).toEqual([["scout-1"]]);
    expect(pruned).toEqual([["scout-keep"], ["lead-keep"]]);

    await expect(cascade.deleteSession({ sessionId: "scout-err" })).resolves.toEqual({ recoverable: true });
    await expect(cascade.deleteSession({ sessionId: "lead-keep-err", keepSubagents: true })).resolves.toEqual({ recoverable: true });
    expect(chats.has("scout-err")).toBe(false);
    expect(chats.has("lead-keep-err")).toBe(false);
    expect(warnings).toContain("agent_chat.cancel_provisioning_for_deleted_parents_failed");
    expect(warnings).toContain("agent_chat.prune_mirrored_cards_for_deleted_parents_failed");
  });
});
