import { afterEach, expect, it, vi } from "vitest";
import type { AgentChatSideChatReuse, AgentChatStartSideChatResult } from "../../../shared/types";
import {
  dismissSideChatChoice, noteSideChat, noteSideChatEnded, requestSideChat,
  resolveSideChatView, sideChatChoiceNow, sideChatUnsentNow,
} from "./sideChatState";

vi.mock("../../state/projectMachines", () => ({ isLinkLostReadError: () => false }));
vi.mock("../app/toast/toastStore", () => ({ showToast: vi.fn() }));
vi.mock("../ui/dialog", () => ({ confirmDialog: vi.fn() }));
vi.mock("../cloudLane/cloudRunnerDeleteNotice", () => ({
  borrowedRunnersWarningForChats: vi.fn(),
  readBorrowersOnce: vi.fn(),
}));

afterEach(() => { vi.unstubAllGlobals(); });

function start(mainSessionId: string, prompt: string, shownSideSessionId: string | null = null, reuse: AgentChatSideChatReuse = "ask") {
  let resolve!: (result: AgentChatStartSideChatResult) => void;
  let reject!: (error: Error) => void;
  const response = new Promise<AgentChatStartSideChatResult>((ok, fail) => { resolve = ok; reject = fail; });
  const dispatch = vi.fn(() => response);
  vi.stubGlobal("window", { ade: { agentChat: { startSideChat: dispatch } } });
  const onUnsent = vi.fn();
  const request = requestSideChat({
    mainSessionId, prompt, shownSideSessionId, reuse, onUnsent,
    runtimePin: { kind: "local", key: "local:project", rootPath: "/project", displayName: "Local" },
  });
  return {
    onUnsent, dispatch, request,
    async fail() {
      const refusal = new Error("turn_in_flight");
      reject(refusal);
      await expect(request).rejects.toBe(refusal);
    },
    async open(id: string, needsChoice = false) {
      resolve({
        session: { id } as AgentChatStartSideChatResult["session"], created: id !== shownSideSessionId,
        turnsBehind: needsChoice ? 2 : 0, needsChoice,
      });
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

it.each(["continue", "fresh"] as const)("keeps both questions when %s fails during another /side", async (reuse) => {
  const id = "choice-" + reuse;
  await start(id, "held", "side").open("side", true);
  const pick = start(id, "held", "side", reuse);
  const shown = reuse === "fresh" ? null : "side";
  const reopen = start(id, "", shown);
  expect(reopen.dispatch).not.toHaveBeenCalled();
  await reopen.request;
  const next = start(id, "new", shown);
  await expect(next.request).rejects.toMatchObject({ adeExpected: "user" });
  expect(next.dispatch).not.toHaveBeenCalled();
  expect(next.onUnsent).toHaveBeenCalledTimes(1);
  await pick.fail();
  expect(resolveSideChatView(id, null)).toEqual({ kind: "open", sideSessionId: "side" });
  expect(sideChatChoiceNow(id)).toMatchObject({ prompt: "held", error: expect.any(String) });
});

it("retains Send again through a failed retry and clears it on success", async () => {
  const first = start("retry", "held");
  noteSideChat("retry", "side");
  await first.fail();
  const retry = start("retry", "held", "side", "continue");
  const reopen = start("retry", "", "side");
  expect(reopen.dispatch).not.toHaveBeenCalled();
  await reopen.request;
  await retry.fail();
  expect(sideChatUnsentNow("retry")?.prompt).toBe("held");
  await start("retry", "held", "side", "continue").open("side");
  expect(sideChatUnsentNow("retry")).toBeUndefined();
});

it("preserves a choice across empty opens until the person cancels it", async () => {
  const ask = start("refresh", "held", "side");
  const reopen = start("refresh", "", "side");
  expect(reopen.dispatch).not.toHaveBeenCalled();
  await reopen.request;
  await ask.open("side", true);
  expect(sideChatChoiceNow("refresh")?.prompt).toBe("held");
  await start("refresh", "", "side").open("side", true);
  expect(sideChatChoiceNow("refresh")?.prompt).toBe("held");
  const refresh = start("refresh", "", "side");
  dismissSideChatChoice("refresh");
  await refresh.open("side", true);
  expect(sideChatChoiceNow("refresh")).toBeUndefined();
});

it.each(["ended", "replaced"])("does not restore a failed pick after its chat was %s", async (id) => {
  await start(id, "held", "side").open("side", true);
  const pick = start(id, "held", "side", "continue");
  if (id === "ended") noteSideChatEnded(id, "side");
  else noteSideChat(id, "other");
  await pick.fail();
  expect(sideChatChoiceNow(id)).toBeUndefined();
  expect(sideChatUnsentNow(id)).toBeUndefined();
});

it("returns the draft when the host clears a missing side chat and cannot fork", async () => {
  const ask = start("missing", "question", "stale");
  noteSideChat("missing", null);
  await ask.fail();
  expect(ask.onUnsent).toHaveBeenCalledTimes(1);
  expect(resolveSideChatView("missing", "stale")).toEqual({ kind: "none" });
  expect(sideChatChoiceNow("missing")).toBeUndefined();
  expect(sideChatUnsentNow("missing")).toBeUndefined();
});

it.each(["refused", "choice", "delivered"])("returns only unsent questions after replacement (%s)", async (outcome) => {
  const id = "replacement-" + outcome;
  const ask = start(id, "question", "stale");
  noteSideChat(id, "other");
  if (outcome === "refused") await ask.fail();
  else await ask.open("other", outcome === "choice");
  expect(ask.onUnsent).toHaveBeenCalledTimes(outcome === "delivered" ? 0 : 1);
  expect(resolveSideChatView(id, "stale")).toEqual({ kind: "open", sideSessionId: "other" });
  expect(sideChatChoiceNow(id)).toBeUndefined();
  expect(sideChatUnsentNow(id)).toBeUndefined();
});

it.each(["refused", "choice"])("ignores a superseded ask after the host cleared its pointer (%s)", async (outcome) => {
  const id = "superseded-" + outcome;
  const old = start(id, "old", "stale");
  noteSideChat(id, null);
  const next = start(id, "new");
  if (outcome === "refused") {
    await old.fail();
    expect(resolveSideChatView(id, null)).toMatchObject({ kind: "starting", prompt: "new" });
    await next.open("new-side");
  } else {
    await next.open("new-side");
    await old.open("stale", true);
  }
  expect(old.onUnsent).not.toHaveBeenCalled();
  expect(sideChatChoiceNow(id)).toBeUndefined();
  expect(resolveSideChatView(id, null)).toEqual({ kind: "open", sideSessionId: "new-side" });
});

it("allows reopening after End while a previous Continue is still pending", async () => {
  const id = "reopen-after-end";
  await start(id, "held", "side").open("side", true);
  const pick = start(id, "held", "side", "continue");
  noteSideChatEnded(id, "side");
  const reopen = start(id, "");
  expect(reopen.dispatch).toHaveBeenCalledTimes(1);
  await reopen.open("new-side");
  await pick.fail();
  expect(pick.onUnsent).not.toHaveBeenCalled();
  expect(sideChatChoiceNow(id)).toBeUndefined();
  expect(resolveSideChatView(id, null)).toEqual({ kind: "open", sideSessionId: "new-side" });
});
