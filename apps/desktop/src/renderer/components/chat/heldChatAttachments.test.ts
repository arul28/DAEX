/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentChatFileRef } from "../../../shared/types";

type HeldModule = typeof import("./heldChatAttachments");

let lastPageLoad = 0;

/** A fresh copy of the module: what a window reload leaves (memory gone; no stored copy here). */
async function freshHeldModule(pageLoadedAt = Math.max(lastPageLoad + 1, Date.now())): Promise<HeldModule> {
  lastPageLoad = Math.max(lastPageLoad, pageLoadedAt);
  Object.defineProperty(performance, "timeOrigin", { configurable: true, value: pageLoadedAt });
  vi.resetModules();
  return import("./heldChatAttachments");
}

/**
 * A minimal IndexedDB that outlives a module reload (the stored copy). A
 * `get` reads its value when asked, as IndexedDB does, and answers only when
 * the test lets it, so a release can land while the read is out.
 */
function fakeIndexedDb() {
  const stores: Record<string, Map<string, { path: string }>> = { bytes: new Map(), meta: new Map() };
  const heldGets: Array<() => void> = [];
  let holdGets = false;
  const answer = <T>(value: T, hold = false) => {
    const request: { result?: T; onsuccess?: () => void; onerror?: () => void } = {};
    const fire = () => {
      request.result = value;
      request.onsuccess?.();
    };
    if (hold) heldGets.push(fire);
    else setTimeout(fire, 0);
    return request;
  };
  type FakeConnection = {
    objectStoreNames: { contains: () => boolean };
    createObjectStore: () => undefined;
    close: () => void;
    closed: boolean;
    onclose: (() => void) | null;
    onversionchange: (() => void) | null;
    transaction: (names: string | string[], mode?: IDBTransactionMode) => unknown;
  };
  let failTransaction: ((names: string | string[], mode: IDBTransactionMode) => boolean) | null = null;
  const connections: FakeConnection[] = [];
  const open = () => {
    const db: FakeConnection = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => undefined,
      closed: false,
      onclose: null,
      onversionchange: null,
      close: () => {
        db.closed = true;
      },
      transaction: (names, mode = "readonly") => {
        if (db.closed) throw invalidStateError();
        if (failTransaction?.(names, mode)) {
          failTransaction = null;
          throw invalidStateError();
        }
        const transaction: { oncomplete?: () => void; objectStore: (name: string) => unknown } = {
          objectStore: (name: string) => ({
            get: (key: string) => answer(stores[name]!.get(key), holdGets && name === "bytes"),
            getAll: () => answer([...stores[name]!.values()]),
            put: (value: { path: string }) => void stores[name]!.set(value.path, value),
            delete: (key: string) => void stores[name]!.delete(key),
            clear: () => stores[name]!.clear(),
          }),
        };
        setTimeout(() => transaction.oncomplete?.(), 0);
        return transaction;
      },
    };
    connections.push(db);
    return db;
  };
  const indexedDB = {
    open: () => {
      const db = open();
      const request: { result: FakeConnection; onsuccess?: () => void; onupgradeneeded?: () => void } = { result: db };
      setTimeout(() => request.onsuccess?.(), 0);
      return request;
    },
  };
  return {
    indexedDB,
    stores,
    heldGets,
    holdGets: (hold: boolean) => {
      holdGets = hold;
    },
    openCount: () => connections.length,
    failNextTransaction: (predicate: (names: string | string[], mode: IDBTransactionMode) => boolean) => {
      failTransaction = predicate;
    },
  };
}

function invalidStateError(): Error {
  return Object.assign(new Error("Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing."), {
    name: "InvalidStateError",
  });
}

describe("files held on this device for a resting DAEX Cloud chat", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("a held file released while its stored copy is read back after a reload never comes back into memory", async () => {
    const fake = fakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const before = await freshHeldModule();
    const path = before.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "screen.png", mimeType: "image/png" })!;
    await vi.waitFor(() => expect(fake.stores.bytes.has(path)).toBe(true));

    const afterReload = await freshHeldModule();
    fake.holdGets(true);
    const preview = afterReload.heldAttachmentImageDataUrl(path);
    await vi.waitFor(() => expect(fake.heldGets).toHaveLength(1));
    // Removed from the box while the read was out; then the read answers with the old bytes.
    afterReload.releaseHeldAttachments([path]);
    fake.holdGets(false);
    fake.heldGets.splice(0).forEach((fire) => fire());

    const gone = /"screen\.png" was kept on this device until you sent/;
    await expect(preview).rejects.toThrow(gone);
    await vi.waitFor(() => expect(fake.stores.bytes.has(path)).toBe(false));
    await expect(afterReload.heldAttachmentImageDataUrl(path)).rejects.toThrow(gone);
  });

  it("on DAEX Web, a held file survives a reload for its own account, and never comes back for another or after a sign-out", async () => {
    const fake = fakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    let userId: string | null = "user_a";
    const web = window as unknown as { __adeWebClient?: boolean; ade?: unknown };
    const previousAde = web.ade;
    web.__adeWebClient = true;
    web.ade = { account: { status: async () => ({ signedIn: userId !== null, userId }) } };
    try {
      const before = await freshHeldModule();
      const path = before.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "screen.png", mimeType: "image/png" })!;
      await vi.waitFor(() => expect(fake.stores.bytes.has(path)).toBe(true));

      const afterReload = await freshHeldModule();
      await afterReload.hydrateHeldAttachments([{ path, type: "image" }]);
      expect(afterReload.hasHeldAttachmentBytesInMemory(path)).toBe(true);

      // The account changed while no tab was open to drop the copy.
      const stored = { bytes: new Map(fake.stores.bytes), meta: new Map(fake.stores.meta) };
      for (const next of ["user_b", null]) {
        for (const store of ["bytes", "meta"] as const) stored[store].forEach((row, key) => fake.stores[store]!.set(key, row));
        userId = next;
        const other = await freshHeldModule();
        await expect(other.heldAttachmentImageDataUrl(path)).rejects.toThrow(/kept on this device/);
        await vi.waitFor(() => expect(fake.stores.bytes.has(path)).toBe(false));
      }

      // Another tab signs in while this one still shows the last account.
      userId = "user_a";
      const staleTab = await freshHeldModule();
      const staleLoadedAt = lastPageLoad;
      await staleTab.hydrateHeldAttachments([{ path, type: "image" }]);
      userId = "user_b";
      const otherTab = await freshHeldModule();
      const theirs = otherTab.holdAttachmentBytes({ data: "VEhFSVJT", filename: "theirs.png", mimeType: "image/png" })!;
      await vi.waitFor(() => expect(fake.stores.bytes.has(theirs)).toBe(true));
      const late = staleTab.holdAttachmentBytes({ data: "TEFURQ==", filename: "late.png", mimeType: "image/png" })!;
      await expect(staleTab.heldAttachmentImageDataUrl(theirs)).rejects.toThrow(/kept on this device/);
      // That read ran after the late file's write had its turn.
      expect(fake.stores.bytes.has(late)).toBe(false);
      expect(fake.stores.bytes.has(theirs)).toBe(true);

      // An old tab, of the last account or signed out, loads this code only now.
      for (const old of ["user_a", null]) {
        userId = old;
        const lateModule = await freshHeldModule(staleLoadedAt);
        await expect(lateModule.heldAttachmentImageDataUrl(theirs)).rejects.toThrow(/kept on this device/);
        expect(fake.stores.bytes.has(theirs)).toBe(true);
        await expect(otherTab.heldAttachmentImageDataUrl(theirs)).resolves.toBeTruthy();
        const more = otherTab.holdAttachmentBytes({ data: "TU9SRQ==", filename: "more.png", mimeType: "image/png" })!;
        await vi.waitFor(() => expect(fake.stores.bytes.has(more)).toBe(true));
      }
    } finally {
      window.localStorage.clear();
      web.ade = previousAde;
      delete web.__adeWebClient;
    }
  });

  it("reopens the stored copy once when its connection closes before a write or read transaction", async () => {
    const fake = fakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = await freshHeldModule();
      fake.failNextTransaction((names, mode) => mode === "readwrite" && Array.isArray(names) && names.includes("bytes"));
      const path = before.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "screen.png", mimeType: "image/png" })!;
      await vi.waitFor(() => expect(fake.stores.bytes.has(path)).toBe(true));
      expect(fake.openCount()).toBe(2);

      const afterReload = await freshHeldModule();
      const opens = fake.openCount();
      fake.failNextTransaction((names, mode) => mode === "readonly" && names === "bytes");
      await expect(afterReload.heldAttachmentImageDataUrl(path)).resolves.toEqual({
        dataUrl: "data:image/png;base64,UElDVFVSRQ==",
      });
      expect(fake.openCount()).toBe(opens + 2);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("a signed-out web attach opens the store so the previous account's files are pruned", async () => {
    const fake = fakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    let userId: string | null = "user_a";
    const web = window as unknown as { __adeWebClient?: boolean; ade?: unknown };
    const previousAde = web.ade;
    web.__adeWebClient = true;
    web.ade = { account: { status: async () => ({ signedIn: userId !== null, userId }) } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const before = await freshHeldModule();
      const scopedBefore = await import("../../state/accountScopedStorage");
      await vi.waitFor(() => expect(scopedBefore.accountScope()).toBe("user_a"));
      const oldPath = before.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "old.png", mimeType: "image/png" })!;
      await vi.waitFor(() => expect(fake.stores.meta.has(oldPath)).toBe(true));

      userId = null;
      lastPageLoad = Math.max(lastPageLoad + 1, Date.now());
      Object.defineProperty(performance, "timeOrigin", { configurable: true, value: lastPageLoad });
      vi.resetModules();
      const scoped = await import("../../state/accountScopedStorage");
      await vi.waitFor(() => expect(scoped.accountScope()).toBeNull());
      const opens = fake.openCount();
      const signedOut = await import("./heldChatAttachments");
      expect(fake.openCount()).toBe(opens);

      const newPath = signedOut.holdAttachmentBytes({ data: "TkVX", filename: "new.png", mimeType: "image/png" })!;
      expect(signedOut.hasHeldAttachmentBytesInMemory(newPath)).toBe(true);
      await vi.waitFor(() => expect(fake.stores.bytes.has(oldPath)).toBe(false));
      expect(fake.stores.meta.has(oldPath)).toBe(false);
      expect(fake.stores.bytes.has(newPath)).toBe(false);
      expect(fake.openCount()).toBe(opens + 1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      window.localStorage.clear();
      web.ade = previousAde;
      delete web.__adeWebClient;
    }
  });

  it("previews the held bytes, copies each to the chat's machine once per machine, and sends the machine path in its place", async () => {
    const held = await freshHeldModule();
    const path = held.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "C:\\shots\\screen.png", mimeType: "image/png" });
    expect(path).not.toBeNull();
    expect(held.isHeldAttachmentPath(path!)).toBe(true);
    // The stand-in ends in the file's own name, so its chip reads as the file.
    expect(path!.endsWith("/screen.png")).toBe(true);

    await expect(held.heldAttachmentImageDataUrl(path!)).resolves.toEqual({ dataUrl: "data:image/png;base64,UElDVFVSRQ==" });

    const attachments: AgentChatFileRef[] = [
      { path: "/repo/notes.md", type: "file" },
      { path: path!, type: "image" },
    ];
    const save = vi.fn(async (file: { data: string; filename: string }) => ({ path: `/cloud/.ade/attachments/${file.filename}` }));

    const first = await held.stageHeldAttachments(attachments, { machineKey: "cloud-a", save });
    expect(first.attachments).toEqual([
      { path: "/repo/notes.md", type: "file" },
      { path: "/cloud/.ade/attachments/screen.png", type: "image" },
    ]);
    expect(first.stagedHeldPaths).toEqual([path]);
    expect(save).toHaveBeenCalledWith({ data: "UElDVFVSRQ==", filename: "screen.png" });
    // The box still holds the stand-in until the bubble stops showing it.
    expect(attachments[1]!.path).toBe(path);

    // A retry of the same send reuses the copy; another machine gets its own.
    await held.stageHeldAttachments(attachments, { machineKey: "cloud-a", save });
    expect(save).toHaveBeenCalledTimes(1);
    await held.stageHeldAttachments(attachments, { machineKey: "cloud-b", save });
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("a held file whose bytes are gone after a reload stops the send with a plain fix and is never dropped or replaced", async () => {
    const before = await freshHeldModule();
    const path = before.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "screen.png", mimeType: "image/png" })!;
    const attachments: AgentChatFileRef[] = [
      { path: "/repo/notes.md", type: "file" },
      { path, type: "image" },
    ];
    const snapshot = structuredClone(attachments);

    const afterReload = await freshHeldModule();
    const gone = /"screen\.png" was kept on this device until you sent, and its file isn't here anymore\. Remove it and attach it again\./;
    await expect(afterReload.heldAttachmentImageDataUrl(path)).rejects.toThrow(gone);

    const save = vi.fn(async () => ({ path: "/cloud/.ade/attachments/screen.png" }));
    await expect(afterReload.stageHeldAttachments(attachments, { machineKey: "cloud-a", save })).rejects.toThrow(gone);
    // Nothing was copied, and the draft's list is exactly what it was.
    expect(save).not.toHaveBeenCalled();
    expect(attachments).toEqual(snapshot);
  });

  it("a copy that comes back without a path is not sent or kept: the next try copies again and the bytes stay held", async () => {
    const held = await freshHeldModule();
    const path = held.holdAttachmentBytes({ data: "UElDVFVSRQ==", filename: "screen.png", mimeType: "image/png" })!;
    const attachments: AgentChatFileRef[] = [{ path, type: "image" }];
    const save = vi.fn()
      .mockResolvedValueOnce({ path: "  " })
      .mockResolvedValueOnce({ path: "/cloud/.ade/attachments/screen.png" });

    await expect(held.stageHeldAttachments(attachments, { machineKey: "cloud-a", save })).rejects.toThrow("did not return a path");
    const staged = await held.stageHeldAttachments(attachments, { machineKey: "cloud-a", save });

    expect(staged.attachments).toEqual([{ path: "/cloud/.ade/attachments/screen.png", type: "image" }]);
    expect(save).toHaveBeenCalledTimes(2);
    await expect(held.heldAttachmentImageDataUrl(path)).resolves.toEqual({ dataUrl: "data:image/png;base64,UElDVFVSRQ==" });
  });
});
