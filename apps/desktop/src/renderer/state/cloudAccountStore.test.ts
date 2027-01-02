import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountState, CloudFreeModelsState, CloudMachinesResult, CloudSponsoredConsent } from "../../shared/adeCloud";

// Keep the background refresh independent of the explicit, delayed account
// reads below. The account store and the chat's viewer cache are real.
vi.mock("../components/remoteTargets/useCloudMachines", () => ({ refreshCloudMachines: async () => {} }));

const state = (consent: CloudSponsoredConsent): CloudFreeModelsState => ({
  consent, available: true, modelIds: [], format: "above_prompt", test: true,
});
const list = (consent: CloudSponsoredConsent): CloudMachinesResult => ({
  state: "ok", machines: [], instanceCount: 0, runningCount: 0, message: null,
  account: { hours: { includedMilli: 1, leftMilli: 1 }, freeModels: state(consent) } as CloudAccountState,
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("Free Models account decisions at send", () => {
  it("re-reads a cold account when a consent save beats the initial read", async () => {
    const store = await import("./cloudAccountStore");
    const old = Promise.withResolvers<CloudMachinesResult>();
    let reads = 0;
    vi.stubGlobal("window", { ade: { cloud: {
      listMachines: async () => ++reads === 1 ? old.promise : list("granted"),
      setFreeModelsConsent: async () => state("granted"),
    } } });
    const send = store.freeModelsForSend();
    await store.setCloudFreeModelsConsent("granted", 3);
    old.resolve(list("declined"));
    expect((await send)?.consent).toBe("granted");
    expect(store.cloudAccountNow()?.freeModels?.consent).toBe("granted");
  });

  it("a forced viewer retry supersedes a pending report and ignores its late rejection", async () => {
    const { noteFreeModelChatSend } = await import("../components/chat/sponsored/useSponsoredViewer");
    const first = Promise.withResolvers<boolean>();
    let reports = 0;
    vi.stubGlobal("window", { setTimeout, clearTimeout, ade: { cloud: {
      freeModelsSeen: async () => ++reports === 1 ? first.promise : true,
    } } });
    const original = noteFreeModelChatSend("chat");
    const retry = noteFreeModelChatSend("chat", { force: true });
    first.resolve(false);
    await Promise.all([original, retry]);
    expect(reports).toBe(2);
    await noteFreeModelChatSend("chat");
    expect(reports).toBe(2);
  });

  it("a late grant read cannot override a saved opt-out or authorize the waiting send", async () => {
    const store = await import("./cloudAccountStore");
    const old = Promise.withResolvers<CloudMachinesResult>();
    vi.stubGlobal("window", { ade: { cloud: {
      listMachines: () => old.promise,
      setFreeModelsConsent: async (answer: CloudSponsoredConsent) => state(answer),
    } } });
    store.noteCloudAccountRead(list("granted"));
    store.invalidateFreeModelsRead();
    const send = store.freeModelsForSend();
    await store.setCloudFreeModelsConsent("declined");
    old.resolve(list("granted"));
    expect((await send)?.consent).not.toBe("granted");
    expect(store.cloudAccountNow()?.freeModels?.consent).toBe("declined");
  });

  it("a concurrent refusal returned by the server stops Agree and replaces a cached yes", async () => {
    const store = await import("./cloudAccountStore");
    vi.stubGlobal("window", { ade: { cloud: { setFreeModelsConsent: async () => state("declined") } } });
    store.noteCloudAccountRead(list("granted"));
    await expect(store.setCloudFreeModelsConsent("granted", 3)).rejects.toThrow();
    expect((await store.freeModelsForSend())?.consent).toBe("declined");
  });

  it.each(["refusal", "offline"])("a viewer report failure (%s) forces the next send to check the account again", async (failure) => {
    const store = await import("./cloudAccountStore");
    const { noteFreeModelChatSend } = await import("../components/chat/sponsored/useSponsoredViewer");
    vi.stubGlobal("window", { setTimeout, clearTimeout, ade: { cloud: {
      listMachines: async () => list("declined"),
      freeModelsSeen: async () => {
        if (failure === "offline") throw new Error("offline");
        return false;
      },
    } } });
    store.noteCloudAccountRead(list("granted"));
    await noteFreeModelChatSend("chat");
    expect((await store.freeModelsForSend())?.consent).toBe("declined");
  });
});
