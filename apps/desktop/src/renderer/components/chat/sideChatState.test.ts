import { afterEach, expect, it, vi } from "vitest";
import type { AgentChatStartSideChatResult } from "../../../shared/types";
import { noteSideChat, requestSideChat, resolveSideChatView } from "./sideChatState";

vi.mock("../../state/projectMachines", () => ({ isLinkLostReadError: () => false }));
vi.mock("../app/toast/toastStore", () => ({ showToast: vi.fn() }));
vi.mock("../ui/dialog", () => ({ confirmDialog: vi.fn() }));
vi.mock("../cloudLane/cloudRunnerDeleteNotice", () => ({
  borrowedRunnersWarningForChats: vi.fn(),
  readBorrowersOnce: vi.fn(),
}));

afterEach(() => { vi.unstubAllGlobals(); });

function start(mainSessionId: string, prompt: string, shownSideSessionId: string | null = null) {
  let resolve!: (result: AgentChatStartSideChatResult) => void;
  let reject!: (error: Error) => void;
  const response = new Promise<AgentChatStartSideChatResult>((ok, fail) => { resolve = ok; reject = fail; });
  vi.stubGlobal("window", { ade: { agentChat: { startSideChat: () => response } } });
  const onUnsent = vi.fn();
  const request = requestSideChat({
    mainSessionId, prompt, shownSideSessionId, reuse: "ask", onUnsent,
    runtimePin: { kind: "local", key: "local:project", rootPath: "/project", displayName: "Local" },
  });
  return {
    onUnsent,
    async fail() {
      const refusal = new Error("turn_in_flight");
      reject(refusal);
      await expect(request).rejects.toBe(refusal);
    },
    async open(id: string) {
      resolve({ session: { id } as AgentChatStartSideChatResult["session"], created: true, turnsBehind: 0 });
      await request;
    },
  };
}

it("returns refused questions to their own callers across concurrent chats", async () => {
  const first = start("first", "first question");
  const second = start("second", "follow-up", "existing");
  await second.fail();
  await first.fail();
  expect(first.onUnsent).toHaveBeenCalledTimes(1);
  expect(second.onUnsent).toHaveBeenCalledTimes(1);
  expect(resolveSideChatView("first", null)).toMatchObject({ kind: "starting", prompt: "first question", error: expect.any(String) });
});

it("leaves recovery to the side chat when its pointer arrived before the send failed", async () => {
  const attempt = start("opened", "question");
  noteSideChat("opened", "side");
  await attempt.fail();
  expect(attempt.onUnsent).not.toHaveBeenCalled();
  expect(resolveSideChatView("opened", null)).toEqual({ kind: "open", sideSessionId: "side" });
});

it("ignores an earlier success while a newer question is starting", async () => {
  const first = start("pending", "old");
  const latest = start("pending", "new");
  await first.open("old-side");
  expect(resolveSideChatView("pending", null)).toMatchObject({ kind: "starting", prompt: "new" });
  await latest.fail();
  expect(latest.onUnsent).toHaveBeenCalledTimes(1);
});

it("ignores a late rejection after a newer request has settled", async () => {
  const first = start("settled", "old");
  const latest = start("settled", "new");
  await latest.fail();
  await first.fail();
  expect(first.onUnsent).not.toHaveBeenCalled();
  expect(latest.onUnsent).toHaveBeenCalledTimes(1);
  expect(resolveSideChatView("settled", null)).toMatchObject({ kind: "starting", prompt: "new", error: expect.any(String) });
});
