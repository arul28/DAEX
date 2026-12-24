import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CloudInstance } from "../../../../account-directory/src/cloud/contract";
import type { CloudApiClient } from "../../../../desktop/src/shared/cloudApiClient";
import type { BotHome, BotId, BotSummary } from "../../../../desktop/src/shared/types/bots";
import { BOT_MOVED_DELETE_REASON, createBotComputerReleaser } from "./botComputerRelease";
import { startCloudBotHome } from "./cloudBootBot";

const BOT_ID = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa" as BotId;
const LOCAL_HOME: BotHome = { kind: "machine", deviceId: "dev-mac", name: "My Mac", hostname: null, chosenAt: "2026-12-04T12:00:00.000Z" };
const logger = { info: () => {}, warn: () => {} };

const makeBot = (home: BotHome): BotSummary => ({
  v: 1,
  id: BOT_ID,
  kind: "bot",
  name: "test scout",
  look: { animal: "fox", color: "amber", skin: "natural" },
  createdAt: "2026-12-01T00:00:00.000Z",
  createdBy: { kind: "person" },
  project: null,
  home,
  brain: null,
  muted: false,
  status: null,
  readSeq: 0,
});

describe("the DAEX Cloud computer a scout left", () => {
  it("stays until the conversation is proved safe, and is then deleted with its chats kept", async () => {
    const computer = {
      id: "inst-cloud-1",
      botId: BOT_ID,
      metadata: { ade_machine_key: "mk-cloud-1" },
      backups: { saved: true, restedAt: Date.parse("2026-12-04T11:55:00.000Z") },
    } as unknown as CloudInstance;
    const deleteComputer = vi.fn(async () => ({ deleted: true }));
    const timers: Array<() => void> = [];
    let proved = false;
    const releaser = createBotComputerReleaser({
      listBots: () => [makeBot(LOCAL_HOME)],
      hostsHere: () => true,
      cloudApi: async () => ({
        listComputers: async () => [computer],
        deleteComputer: deleteComputer as unknown as CloudApiClient["deleteComputer"],
        savedChats: async () => ({ chats: [], nextCursor: null }),
        savedChat: async () => null,
      }),
      proveConversationSafe: async () => (proved
        ? { safe: true, reason: "saved_chat_and_local_verified" }
        : { safe: false, reason: "not_adopted_yet" }),
      logger,
      now: () => Date.parse("2026-12-04T12:05:00.000Z"),
      setTimer: (fn) => {
        timers.push(fn);
        return { cancel: () => {} };
      },
    });

    releaser.noteRegistry();
    // The next look is set only when this one ended.
    await vi.waitFor(() => expect(timers.length).toBe(1));
    expect(deleteComputer).not.toHaveBeenCalled();

    proved = true;
    timers.shift()!();
    await vi.waitFor(() => expect(deleteComputer).toHaveBeenCalledTimes(1));
    expect(deleteComputer).toHaveBeenCalledWith("inst-cloud-1", expect.objectContaining({
      onlyIfRestedAt: computer.backups!.restedAt,
      reason: BOT_MOVED_DELETE_REASON,
      keepChats: true,
    }));
  });
});

describe("the DAEX Cloud computer a scout starts on", () => {
  const folders: string[] = [];
  afterEach(() => { for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

  /** The first boot of a scout's cloud computer, with the home its account row has by then. */
  function boot(home: BotHome) {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-boot-bot-"));
    folders.push(stateDir);
    const write = vi.fn(async () => {});
    const adopt = vi.fn(async () => ({ restored: true, fromName: "My Mac", savedAt: "2026-12-04T11:59:00.000Z" }));
    const hostScout = vi.fn(async () => ({ set: { accountCopy: { adopt } } }));
    const stop = startCloudBotHome({
      botId: BOT_ID,
      registry: { available: () => true, isDeleted: () => false, get: () => makeBot(home), write, onChange: () => () => {} } as never,
      botsScope: { hostScout: hostScout as never, expectMoveIn: () => undefined },
      cloudInstanceId: "inst-cloud-1",
      localDeviceId: () => "dev-cloud-1",
      localMachineKey: () => "mk-cloud-1",
      stateDir,
      logger,
    });
    const marker = path.join(stateDir, `cloud-home-${BOT_ID}.json`);
    /** The marker is the last step of a boot. */
    const ended = async () => {
      await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
      stop();
      return JSON.parse(fs.readFileSync(marker, "utf8")) as { skipped?: string };
    };
    return { write, adopt, hostScout, ended };
  }

  it("leaves the scout where the person moved it while this computer started", async () => {
    const h = boot(LOCAL_HOME);
    expect((await h.ended()).skipped).toBe("moved_away");
    expect(h.write).not.toHaveBeenCalled();
    expect(h.hostScout).not.toHaveBeenCalled();
  });

  it("becomes its home and takes the account's copy", async () => {
    const h = boot({ kind: "cloud", instanceId: null, deviceId: null, machineKey: null, chosenAt: "2026-12-04T11:59:00.000Z" });
    expect((await h.ended()).skipped).toBeUndefined();
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.adopt).toHaveBeenCalledTimes(1);
  });

  it("claims a gone cloud computer's home, waits for readiness on first boot, and re-claims after returning", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-boot-bot-"));
    folders.push(stateDir);
    let currentHome: BotHome = { kind: "cloud", instanceId: "inst-old", deviceId: "dev-old", machineKey: "mk-old", name: "DAEX Cloud", chosenAt: "2026-12-04T11:00:00.000Z" };
    let onChange: (() => void) | null = null;
    const write = vi.fn(async (writes: Array<{ value: BotHome }>) => {
      if (writes[0]?.value) currentHome = writes[0].value;
    });
    const adopt = vi.fn(async () => ({ restored: true, fromName: "DAEX Cloud", savedAt: "2026-12-04T11:59:00.000Z" }));
    const hostScout = vi.fn(async () => ({ set: { accountCopy: { adopt } } }));
    let listState: "live" | "error" | "gone" = "live";
    let releaseReady!: () => void;
    const waitReady = vi.fn(() => new Promise<void>((resolve) => { releaseReady = resolve; }));

    const stop = startCloudBotHome({
      botId: BOT_ID,
      registry: {
        available: () => true,
        isDeleted: () => false,
        get: () => makeBot(currentHome),
        write,
        onChange: (cb: () => void) => { onChange = cb; return () => { onChange = null; }; },
      } as never,
      botsScope: { hostScout: hostScout as never, expectMoveIn: () => undefined },
      cloudInstanceId: "inst-cloud-1",
      localDeviceId: () => "dev-cloud-1",
      localMachineKey: () => "mk-cloud-1",
      stateDir,
      cloudApi: async () => ({
        listComputers: async () => {
          if (listState === "error") throw new Error("network down");
          return listState === "live" ? [{ id: "inst-old", status: "running" } as CloudInstance] : [];
        },
      }),
      waitReady,
      logger,
    });

    // Live other cloud computer: leaves it untouched and writes skipped marker.
    const marker = path.join(stateDir, `cloud-home-${BOT_ID}.json`);
    await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true));
    expect((JSON.parse(fs.readFileSync(marker, "utf8")) as { skipped?: string }).skipped).toBe("moved_away");
    expect(write).not.toHaveBeenCalled();

    // Fresh boot with failed listComputers: must NOT claim or skip.
    stop();
    fs.rmSync(marker, { force: true });
    listState = "error";
    const stop2 = startCloudBotHome({
      botId: BOT_ID,
      registry: {
        available: () => true,
        isDeleted: () => false,
        get: () => makeBot(currentHome),
        write,
        onChange: (cb: () => void) => { onChange = cb; return () => { onChange = null; }; },
      } as never,
      botsScope: { hostScout: hostScout as never, expectMoveIn: () => undefined },
      cloudInstanceId: "inst-cloud-1",
      localDeviceId: () => "dev-cloud-1",
      localMachineKey: () => "mk-cloud-1",
      stateDir,
      cloudApi: async () => ({
        listComputers: async () => {
          if (listState === "error") throw new Error("network down");
          return [];
        },
      }),
      waitReady,
      logger,
    });
    await vi.waitFor(() => expect(onChange).not.toBeNull());
    expect(write).not.toHaveBeenCalled();
    expect(fs.existsSync(marker)).toBe(false);

    // Once the old computer is confirmed gone, first claim waits for waitReady before writing home.
    listState = "gone";
    onChange!();
    await vi.waitFor(() => expect(waitReady).toHaveBeenCalledTimes(1));
    expect(write).not.toHaveBeenCalled();
    releaseReady();
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(adopt).toHaveBeenCalledTimes(1));

    // Scout later moves away and returns to pending cloud: re-claims immediately without waitReady and adopts with fromHome.
    currentHome = { kind: "cloud", instanceId: null, deviceId: null, machineKey: null, name: "DAEX Cloud", chosenAt: "2026-12-05T00:00:00.000Z" };
    onChange!();
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(adopt).toHaveBeenCalledTimes(2));
    expect(waitReady).toHaveBeenCalledTimes(1);
    stop2();
  });
});
