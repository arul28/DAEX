import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MacDesktopDisplay, MacDesktopEventPayload, MacDesktopStatus } from "../../../../desktop/src/shared/types/macDesktop";
import { MACHINE_DESKTOP_FILE_CHUNK_BYTES, type MachineDesktopCapabilities, type MachineDesktopFileProgress } from "../../../../desktop/src/shared/types/machineDesktop";
import { createTestDirectoryLink } from "../../test/symlinks";
import { createMachineDesktopHost, type MachineDesktopSeat, type MachineDesktopStreamFanout } from "./machineDesktopHost";
import { createMachineDesktopInbox } from "./machineDesktopInbox";
import type { MachineDesktopPhysical } from "./machineDesktopPhysical";
import { runMachineDesktopRemoteCommand } from "./machineDesktopRemoteCommands";

/**
 * A file from the owner's phone, through the sync command seam, into a real
 * inbox in a temporary home: who may send, that nothing is replaced or written
 * through a link, and that an interrupted transfer leaves nothing on disk.
 */

const PHONE = { pairingRecord: { peerPlatform: "iOS", peerDeviceType: "phone" } };
const BROWSER = { pairingRecord: { peerPlatform: "web", peerDeviceType: "browser" } };
const CHUNK = MACHINE_DESKTOP_FILE_CHUNK_BYTES;

let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "daex-inbox-"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const inboxDir = () => path.join(home, "DAEX Inbox");
const inboxFiles = () => (fs.existsSync(inboxDir()) ? fs.readdirSync(inboxDir()).sort() : []);

function harness(options: { freeBytes?: number; markDownloaded?: (file: string) => Promise<void> } = {}) {
  const listeners = new Set<(event: MacDesktopEventPayload) => void>();
  let clock = 1_000_000;
  let sweep: (() => void) | null = null;
  let ids = 0;
  const lease = (laneId: string, holderId: string) => ({
    laneId, holder: "user" as const, holderId, holderLabel: "Phone",
    grantedAt: new Date(clock).toISOString(), expiresAt: new Date(clock + 60_000).toISOString(),
  });
  const takeControl = vi.fn(async (args: { laneId: string; controllerId: string }) => lease(args.laneId, args.controllerId));
  const seat = {
    getStatus: vi.fn(async () => ({ supported: true }) as unknown as MacDesktopStatus),
    start: vi.fn(async (args: { laneId: string }) => ({
      supported: true,
      display: { laneId: args.laneId, mode: "virtual", width: 1440, height: 900, scale: 2, origin: { x: 0, y: 0 } } as unknown as MacDesktopDisplay,
    })),
    stop: vi.fn(async () => ({ appsLeftOpen: [] })),
    open: vi.fn(),
    takeControl,
    returnControl: vi.fn(async () => null),
    subscribe: (listener: (event: MacDesktopEventPayload) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: vi.fn(),
  };
  const physical = {
    allowsPairing: () => true,
    listen: () => {},
    capability: async () => ({ supported: false }),
    stream: { releaseConnection: () => {}, unsubscribe: () => ({ ok: true }) },
    start: async () => ({ width: 1440, height: 900, scale: 2, locked: false, name: "Display" }),
    isLive: () => true,
    viewOnly: () => false,
    displayMode: () => undefined,
    takeControl,
  };
  const realInbox = createMachineDesktopInbox({
    adeDir: path.join(home, ".ade"),
    home,
    ...(options.markDownloaded ? { markDownloaded: options.markDownloaded } : {}),
    ...(options.freeBytes === undefined ? {} : { freeBytes: async () => options.freeBytes! }),
  });
  /** Runs once the last chunk is in, before the file is written. */
  let beforeSave = () => {};
  const host = createMachineDesktopHost({
    platform: "darwin",
    createSeat: () => seat as unknown as MachineDesktopSeat,
    createStream: () => ({ releaseConnection: () => {}, unsubscribe: () => ({ ok: true }), dispose: () => {} }) as unknown as MachineDesktopStreamFanout,
    physical: physical as unknown as MachineDesktopPhysical,
    inbox: {
      prepare: realInbox.prepare,
      save: async (file) => {
        beforeSave();
        return await realInbox.save(file);
      },
    },
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    setInterval: (callback) => {
      sweep = callback;
      return 1;
    },
    clearInterval: () => {},
    newSessionId: () => `mdesk-${(++ids).toString(16).padStart(16, "0")}`,
  });
  type Action = Parameters<typeof runMachineDesktopRemoteCommand>[1];
  const call = (action: Action, payload: Record<string, unknown> = {}, context: Record<string, unknown> = {}) =>
    runMachineDesktopRemoteCommand(host, action, payload, { peer: PHONE, connectionId: "conn-a", deviceId: "phone-1", ...context });
  const controlled = async (start: Record<string, unknown> = {}): Promise<{ sessionId: string; controllerId: string }> => {
    const { sessionId } = (await call("machineDesktop.start", start)) as { sessionId: string };
    const control = { sessionId, controllerId: "tab" };
    await call("machineDesktop.takeControl", control);
    return control;
  };
  const begin = async (control: Record<string, unknown>, name: string, size: number) => ({
    ...control,
    transferId: ((await call("machineDesktop.fileBegin", { ...control, name, size })) as { transferId: string }).transferId,
  });
  const chunk = (transfer: Record<string, unknown>, data: Buffer, offset: number) =>
    call("machineDesktop.fileChunk", {
      ...transfer, offset, data: data.subarray(offset, offset + CHUNK).toString("base64"),
    }) as Promise<MachineDesktopFileProgress>;
  const send = async (control: Record<string, unknown>, name: string, data: Buffer) => {
    const transfer = await begin(control, name, data.length);
    let progress: MachineDesktopFileProgress = { received: 0 };
    while (progress.received < data.length) progress = await chunk(transfer, data, progress.received);
    return progress.saved!;
  };
  return {
    host, seat, call, controlled, begin, chunk, send,
    emit: (event: MacDesktopEventPayload) => listeners.forEach((listener) => listener(event)),
    onSave: (run: () => void) => {
      beforeSave = run;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    runSweep: () => sweep?.(),
  };
}

describe("who may send a file", () => {
  it("takes one only from the owner's iOS app, with its own live control, on a private desktop", async () => {
    const h = harness();
    const { sessionId } = (await h.call("machineDesktop.start")) as { sessionId: string };
    const file = { sessionId, controllerId: "tab", name: "a.txt", size: 1 };
    await expect(h.call("machineDesktop.fileBegin", file)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_REQUIRED" });
    await h.call("machineDesktop.takeControl", file);
    await expect(h.call("machineDesktop.fileBegin", file, { connectionId: "conn-b" })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_LEASE_HELD" });
    await expect(h.call("machineDesktop.fileBegin", file, { peer: BROWSER })).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_UNSUPPORTED" });
    const browser = (await h.call("machineDesktop.capabilities", {}, { peer: BROWSER })) as MachineDesktopCapabilities;
    expect(browser.private.sendFile).toBeUndefined();
    const phone = (await h.call("machineDesktop.capabilities")) as MachineDesktopCapabilities;
    expect(phone.private.sendFile).toEqual({ maxBytes: 8 * 1024 * 1024, chunkBytes: 64 * 1024, folder: "DAEX Inbox" });

    const physical = await h.controlled({ kind: "physical", target: { type: "display", id: 1 } });
    await expect(h.call("machineDesktop.fileBegin", { ...physical, name: "a.txt", size: 1 }))
      .rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_UNSUPPORTED" });
    expect(inboxFiles()).toEqual([]);
  });
});

describe("where a file goes", () => {
  it("saves the exact bytes in the inbox, replaces nothing, and opens nothing", async () => {
    const h = harness();
    const control = await h.controlled();
    const data = Buffer.alloc(CHUNK * 2 + 7, 1).fill(9, CHUNK);
    const first = await h.send(control, "photo.jpg", data);
    expect(first).toEqual({ name: "photo.jpg", path: path.join(inboxDir(), "photo.jpg") });
    const second = await h.send(control, "photo.jpg", Buffer.from("other"));
    expect(second.name).toBe("photo (1).jpg");
    expect(fs.readFileSync(first.path).equals(data)).toBe(true);
    expect(fs.readFileSync(second.path, "utf8")).toBe("other");
    // Neither the unfinished file nor an executable bit stays.
    expect(inboxFiles()).toEqual(["photo (1).jpg", "photo.jpg"]);
    if (process.platform !== "win32") expect(fs.statSync(first.path).mode & 0o777).toBe(0o600);
    expect(h.seat.open).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "darwin" || process.platform === "win32")("marks a saved file as downloaded", async () => {
    const h = harness();
    const { path: saved } = await h.send(await h.controlled(), "setup.dmg", Buffer.from("x"));
    if (process.platform === "darwin") {
      expect(execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", saved], { encoding: "utf8" })).toMatch(/^0081;[0-9a-f]+;DAEX;/);
    } else {
      expect(fs.readFileSync(`${saved}:Zone.Identifier`, "utf8")).toContain("ZoneId=3");
    }
  });

  it("shows no file that it could not mark", async () => {
    const seen: string[][] = [];
    const h = harness({
      markDownloaded: async () => {
        seen.push(inboxFiles().filter((name) => !name.startsWith(".")));
        throw new Error("no mark");
      },
    });
    await expect(h.send(await h.controlled(), "setup.dmg", Buffer.from("x"))).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_NOT_SAVED" });
    expect(seen).toEqual([[]]);
    expect(inboxFiles()).toEqual([]);
  });

  it("keeps every name inside the inbox and off Windows' devices", async () => {
    const h = harness();
    const control = await h.controlled();
    for (const [sent, saved] of [
      ["../../.ssh/authorized_keys", "_.._.ssh_authorized_keys"],
      ["C:\\Windows\\a.txt", "C__Windows_a.txt"],
      ["nul .txt", "_nul.txt"],
      ["COM¹", "_COM¹"],
      ["safe\u202Egpj.exe:stream. ", "safegpj.exe_stream"],
      ["..", "file"],
      [`${"é".repeat(300)}.pdf`, `${"é".repeat(88)}.pdf`],
    ]) {
      const result = await h.send(control, sent!, Buffer.from("x"));
      expect(result).toEqual({ name: saved, path: path.join(inboxDir(), saved!) });
    }
    expect(fs.readdirSync(home)).toEqual(["DAEX Inbox"]);
  });

  it("refuses an inbox that is a link, also when it turns into one during the transfer", async () => {
    const h = harness();
    const control = await h.controlled();
    const elsewhere = path.join(home, "elsewhere");
    fs.mkdirSync(elsewhere);
    const transfer = await h.begin(control, "a.txt", 1);
    fs.rmdirSync(inboxDir());
    createTestDirectoryLink(elsewhere, inboxDir());
    await expect(h.chunk(transfer, Buffer.from("x"), 0)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_NOT_SAVED" });
    await expect(h.begin(control, "a.txt", 1)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_NOT_SAVED" });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a file over the limit, a full disk and a flood of starts before taking bytes", async () => {
    const h = harness();
    const control = await h.controlled();
    await expect(h.begin(control, "a", 8 * 1024 * 1024 + 1)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_TOO_LARGE" });
    for (let index = 0; index < 20; index += 1) await h.begin(control, "a", 1);
    await expect(h.begin(control, "a", 1)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_BUSY" });
    const full = harness({ freeBytes: 1024 });
    await expect(full.begin(await full.controlled(), "a", 1)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_NOT_SAVED" });
  });
});

describe("an interrupted transfer", () => {
  const data = Buffer.alloc(CHUNK + 1, 5);

  it("ends when the socket closes, control moves, the phone goes quiet or a chunk is out of order", async () => {
    const interruptions: Array<(h: ReturnType<typeof harness>, sessionId: string, transfer: Record<string, unknown>) => unknown> = [
      (h) => h.host.releaseConnection("conn-a"),
      (h, sessionId) => h.emit({ type: "lease-changed", laneId: sessionId, lease: null }),
      (h) => {
        h.advance(31_000);
        h.runSweep();
      },
      (h, _sessionId, transfer) => expect(h.chunk(transfer, data, 0)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_LOST" }),
    ];
    for (const interrupt of interruptions) {
      const h = harness();
      const control = await h.controlled();
      const transfer = await h.begin(control, "a.bin", data.length);
      await h.chunk(transfer, data, 0);
      await interrupt(h, control.sessionId, transfer);
      // Taking control again does not bring the old transfer back.
      await h.call("machineDesktop.takeControl", control);
      await expect(h.chunk(transfer, data, CHUNK)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_LOST" });
      expect(inboxFiles()).toEqual([]);
    }
  });

  it("leaves no file when control ends while the file is being saved", async () => {
    const h = harness();
    const control = await h.controlled();
    h.onSave(() => h.host.releaseConnection("conn-a"));
    await expect(h.send(control, "a.bin", data)).rejects.toMatchObject({ code: "MACHINE_DESKTOP_FILE_LOST" });
    expect(inboxFiles()).toEqual([]);
  });
});
