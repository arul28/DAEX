import { expect, it, vi } from "vitest";
import { createCloudComputerRest } from "../cloudChats/cloudComputerRest";
import * as rules from "./cloudKeepAwake";
import { createSyncRemoteUse } from "./syncRemoteUse";

// Money: a launch's sign-in wait is free until a person uses the computer. A file saved from the
// phone or the web ends it once, and only while the wait runs; what the server hears elsewhere does not.
it("a file saved from the phone or the web ends the free sign-in wait, once, and only during the wait", async () => {
  const recordComputerUse = vi.fn(async () => ({}));
  const rest = createCloudComputerRest({
    instanceId: "thisbox001",
    api: async () => ({ recordComputerUse }) as never,
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    holdFor: () => null,
  });
  const use = createSyncRemoteUse({ keepAwake: null, rest, rules, noteInteraction: () => {} });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  use.onRemoteFileWrite();
  await settled();
  expect(recordComputerUse).not.toHaveBeenCalled();

  rest.noteSignInWait(true);
  use.onRemoteUse({ action: "git.getChanges", args: {} });
  use.onRemoteUse({ action: "chat.prewarmDraft", args: {} });
  use.onRemoteUse({ action: "workTools.noteWatching", args: { tool: "files" } });
  await settled();
  expect(recordComputerUse).not.toHaveBeenCalled();

  use.onRemoteFileWrite();
  use.onRemoteFileWrite();
  await settled();
  expect(recordComputerUse).toHaveBeenCalledTimes(1);

  rest.noteSignInWait(false);
  use.onRemoteFileWrite();
  await settled();
  expect(recordComputerUse).toHaveBeenCalledTimes(1);
});
