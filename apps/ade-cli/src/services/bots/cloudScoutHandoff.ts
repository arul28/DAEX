/**
 * DAEX Scouts (`bot` in code): the Scouts of a DAEX Cloud computer that moved
 * live on this one from here (`ade cloud adopt-scouts`, run by the account
 * server on the new computer; `moves.ts`).
 *
 * Their files came with the move while this computer's DAEX was held down. In
 * order, so a failure leaves every Scout where it was:
 *
 * 1. Read the account. The Scouts taken are the live ones whose home names the
 *    old computer, as a DAEX Cloud computer or only by its device (`daex scouts
 *    create --home this` there). A deleted one, and one the person moved
 *    elsewhere meanwhile, stays as the account says.
 * 2. Check what arrived: the Scouts' database is sound, and each one's memory
 *    and chat read here.
 * 3. Register this computer for the events that wake it at rest.
 * 4. Write the homes, in one upload the account confirms.
 *
 * What comes after can no longer lose anything, so it only warns: each Scout
 * is hosted and its account copy says so, the projects' automations of the old
 * computer run here, and the texts reach this computer.
 *
 * Safe to run again at any point: a Scout that lives here already is done. The
 * same command brings the Scouts back when a move is undone, on the old
 * computer, which still holds all of their files.
 *
 * With `sourceGone` the old computer was deleted while its files were being
 * copied. Nothing fails then: a Scout whose files aren't whole here comes from
 * its account copy, as after any move to another computer. The server leaves
 * that ask on this computer's disk too (`CLOUD_SCOUTS_TO_TAKE_FILE`): however
 * long the account can't be reached, and after a restart, this computer goes on
 * with it by itself (`finishLeft`). Nothing else would: the Scouts' homes name a
 * computer that is gone. It asks the account first whether that is so: an old
 * computer that is there after all keeps its Scouts.
 */
import fs from "node:fs";
import path from "node:path";
import type { AdeRuntime } from "../../bootstrap";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { AdeExpectedError } from "../../../../desktop/src/shared/expectedError";
import { resolveAdeLayout } from "../../../../desktop/src/shared/adeLayout";
import { cloudSizeFields, cloudSizeIdOf, type CloudSizeId } from "../../../../desktop/src/shared/cloudTiers";
import type { CtoAdoptFromHomeHint } from "../../../../desktop/src/shared/ctoAccountCopy";
import { sameMachineKey } from "../../../../desktop/src/shared/machineAddress";
import { isBotId, type BotHome, type BotId, type BotRegistryChange, type BotStatus, type BotSummary } from "../../../../desktop/src/shared/types/bots";
import { openReadOnlyDatabase } from "../../../../desktop/src/main/services/projects/readOnlySqlite";
import { writeFileAtomic } from "../../../../desktop/src/main/services/state/durableFile";
import { runQuickCheck } from "../../../../desktop/src/main/services/state/kvDb";
import type { WakesOutcome } from "../cloudChats/cloudRestSave";
import type { BotHostRouter } from "./botHostRouter";
import type { BotRegistryStore } from "./botRegistryStore";
import type { BotsScope, MovedScoutFiles } from "./botScope";
import { writeCloudBotHomeMarker } from "./cloudBootBot";

export type CloudScoutHandoffAsk = {
  /** The computer whose Scouts this one takes over. */
  from: { instanceId: string; machineKey: string | null; deviceId: string | null };
  /** This computer's size; null when the server named none. */
  sizeId: CloudSizeId | null;
  /** The Scout this computer is for from now on (`ownCloudScoutId`). */
  ownScoutId: BotId | null;
  /** The old computer is gone: what didn't arrive whole comes from the account copy. */
  sourceGone: boolean;
};

export type CloudScoutHandoffResult =
  | { ok: true; scouts: BotId[]; warnings: string[] }
  /** `retry`: something passing, so ask again. Else what arrived isn't whole, and no home changed. */
  | { ok: false; retry: boolean; error: string };

export type CloudScoutHandoffDeps = {
  registry: Pick<BotRegistryStore, "read" | "synced" | "write">;
  router: Pick<BotHostRouter, "openMovedScout" | "hostMovedScout" | "refreshTexting">;
  botsScope: Pick<BotsScope, "bootedRuntime" | "expectMoveIn">;
  cloudInstanceId: string;
  localDeviceId: () => string | null;
  localMachineKey: () => string | null;
  /** The bots scope's root (`<ADE home>/bots/state`). */
  botsStateRoot: string;
  /** `<ADE home>/bots`. */
  stateDir: string;
  /** Opens every project of this computer; one that doesn't open has no runtime. */
  openProjects: () => Promise<Array<{ projectId: string; runtime: Pick<AdeRuntime, "projectConfigService" | "automationService"> | null }>>;
  /** `CloudRestSave.registerWakes`. */
  registerWakes: (options: { textsHookId?: string | null }) => Promise<{ events: WakesOutcome; prs: WakesOutcome }>;
  /** The webhook the person's texts to this Scout arrive on (`connectScoutTexts`), or null when it has none. Throws when the server didn't answer. */
  textsHookId: (botId: BotId) => Promise<string | null>;
  /** This computer is this Scout's from now on, as if it had been launched with it (`startCloudBotHome`). */
  takeOwnScout: (botId: BotId) => void;
  /** A move brought Scouts' files here, or left an ask (`cloudScoutsArriving`): without either there is nothing this computer may take over. */
  arriving: () => boolean;
  /** The files are no longer on their way in, and nothing is left to take over (`clearCloudScoutsArriving`). */
  clearArriving: () => void;
  /** The ask the server left here (`cloudScoutsToTakeFile`). */
  leftAskFile: string;
  /** Whether this DAEX Cloud computer is there. Throws when nobody can say. */
  computerThere: (instanceId: string) => Promise<boolean>;
  /** Keeps this computer awake while the work runs. */
  holdAwake: <T>(work: () => Promise<T>) => Promise<T>;
  logger: { info: (event: string, meta?: Record<string, unknown>) => void; warn: (event: string, meta?: Record<string, unknown>) => void };
  now?: () => Date;
};

/** Something passing: the server asks again. */
class NotYet extends Error {}
/** What arrived isn't whole, however often it is asked. */
class NotWhole extends Error {}

/** Between two tries of an ask the server left here; the last goes on. Each try keeps the computer awake for a while, and an account that can't be reached may stay so for hours. */
const LEFT_ASK_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** An old computer that is still there this long after the ask was left never went: the ask is dropped. */
const LEFT_ASK_KEPT_MS = 24 * 60 * 60_000;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One Scout on its way: its row as read, its old home, whether it ever ran there, and what is wrong with its files here (null: whole). */
type Moving = { bot: BotSummary; home: BotHome; settled: boolean; problem: string | null };
/** One whose home a run wrote: it still has to be hosted here. `fromHome`: from its account copy, as its files weren't whole. */
type TakenScout = { botId: BotId; fromHome: CtoAdoptFromHomeHint | null };

export function createCloudScoutHandoff(deps: CloudScoutHandoffDeps) {
  const { registry, router, logger } = deps;
  const now = deps.now ?? (() => new Date());
  /** What a run still has to do once the homes changed, kept until it is done: nothing else names the old computer's devices or the Scouts it took then. */
  const fromFile = path.join(deps.stateDir, "cloud-moved-from.json");

  /** The computer a home names; a `machine` one by its device, or by its account key (`homeIsHere` in the router). */
  const names = (home: BotHome, computer: CloudScoutHandoffAsk["from"]): boolean => {
    if (home.kind === "cloud") return home.instanceId === computer.instanceId || sameMachineKey(home.machineKey, computer.machineKey);
    return home.deviceId != null && (home.deviceId === computer.deviceId || sameMachineKey(home.deviceId, computer.machineKey));
  };

  const isHere = (home: BotHome | null): boolean =>
    home != null && names(home, { instanceId: deps.cloudInstanceId, machineKey: deps.localMachineKey(), deviceId: deps.localDeviceId() });

  const movingFrom = (from: CloudScoutHandoffAsk["from"]): Array<{ bot: BotSummary; home: BotHome }> =>
    registry.read().bots.flatMap((bot) => (bot.home && !isHere(bot.home) && names(bot.home, from) ? [{ bot, home: bot.home }] : []));

  /** The account as it is now. Twice: the first may join a pass that began before the person's last choice, or before our own write. */
  const readAccount = async (): Promise<boolean> => await registry.synced() && await registry.synced();

  /**
   * The Scouts' database is sound, read before their runtime opens it. With no
   * old computer to go back to, a broken one is put aside: their notes are
   * files of their own, and their chats come from the account copies.
   */
  const checkDatabase = async (sourceGone: boolean): Promise<void> => {
    const { dbPath } = resolveAdeLayout(deps.botsStateRoot);
    if (await deps.botsScope.bootedRuntime() || !fs.existsSync(dbPath)) return;
    let detail: string;
    try {
      const db = openReadOnlyDatabase(dbPath);
      try {
        const check = runQuickCheck(db);
        if (check.healthy) return;
        detail = check.detail;
      } finally {
        db.close();
      }
    } catch (error) {
      detail = errorText(error);
    }
    logger.warn("bots.cloud_handoff_database_broken", { sourceGone, detail: detail.slice(0, 300) });
    if (!sourceGone) throw new NotWhole(`the ${BRAND.BOTS_NOUN}' chats didn't arrive whole.`);
    const aside = `.broken-${now().getTime()}`;
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.renameSync(`${dbPath}${suffix}`, `${dbPath}${aside}${suffix}`);
    }
  };

  /** Reads what a Scout has here. Null when it is whole. */
  const problemOf = async (bot: BotSummary, files: MovedScoutFiles): Promise<string | null> => {
    const { memoryDir } = files;
    const notes = memoryDir == null ? null : await fs.promises.readdir(memoryDir, { withFileTypes: true }).catch(() => null);
    if (memoryDir == null || !notes) return "its memory didn't arrive";
    for (const note of notes) {
      if (!note.isFile()) continue;
      const read = await fs.promises.readFile(path.join(memoryDir, note.name)).catch(() => null);
      if (!read) return "part of its memory can't be read";
    }
    const sessionId = bot.status?.sessionId;
    // One that never had a chat has none to lose.
    if (!sessionId) return null;
    const chat = files.runtime.sessionService.get(sessionId);
    if (!chat) return "its chat didn't arrive";
    const history = await files.chat.getChatEventHistory(sessionId, { maxEvents: 1 }).catch(() => null);
    if (!history || history.sessionFound === false) return "its chat can't be read";
    return chat.lastOutputPreview && !history.events.length ? "its chat arrived empty" : null;
  };

  const inspect = async ({ bot, home }: { bot: BotSummary; home: BotHome }, chosenAt: string, { from, sourceGone }: CloudScoutHandoffAsk): Promise<Moving> => {
    // Its home may name the old computer by its account key instead (`names`).
    const fromDeviceId = from.deviceId ?? home.deviceId;
    // Not settled on the old computer yet (a launch still taking it in): what is missing here was never there, and is in its account copy.
    const settled = Boolean(bot.status && (!fromDeviceId || bot.status.homeDeviceId === fromDeviceId || bot.status.homeDeviceId === home.deviceId));
    let files: Awaited<ReturnType<typeof router.openMovedScout>>;
    try {
      files = await router.openMovedScout(bot.id);
    } catch (error) {
      if (!sourceGone) throw new NotYet(`the ${BRAND.BOTS_NOUN} didn't open on the new computer: ${errorText(error)}`);
      return { bot, home, settled, problem: errorText(error) };
    }
    try {
      let problem = await problemOf(bot, files);
      if (problem && settled && !sourceGone) throw new NotWhole(`the files of ${bot.name} didn't arrive whole: ${problem}.`);
      // Before its home is written: from then on its account copy would be restored over the files that came.
      if (!problem && files.accountCopy) {
        const whole = await files.accountCopy.noteFilesMoved({ fromDeviceId, fromChosenAt: home.chosenAt, toChosenAt: chosenAt, mayBeCut: sourceGone })
          .catch((error: unknown) => { throw new NotYet(errorText(error)); });
        if (!whole) problem = "its account copy has more than what arrived";
      }
      return { bot, home, settled, problem };
    } finally {
      await files.close().catch((error: unknown) => logger.warn("bots.cloud_handoff_close_failed", { botId: bot.id, error: errorText(error) }));
    }
  };

  /** What an earlier run for this old computer noted before it wrote the homes: the old computer's devices, and each Scout it took. */
  const readEarlierRun = (instanceId: string): { deviceIds: string[]; taken: TakenScout[] } => {
    try {
      const saved = JSON.parse(fs.readFileSync(fromFile, "utf8")) as { instanceId?: unknown; deviceIds?: unknown; taken?: unknown };
      if (saved.instanceId !== instanceId) return { deviceIds: [], taken: [] };
      return {
        deviceIds: Array.isArray(saved.deviceIds) ? saved.deviceIds.filter((id): id is string => typeof id === "string") : [],
        taken: Array.isArray(saved.taken) ? (saved.taken as Array<Partial<TakenScout> | null>).flatMap((entry) => (isBotId(entry?.botId) ? [{ botId: entry!.botId, fromHome: entry!.fromHome ?? null }] : [])) : [],
      };
    } catch {
      return { deviceIds: [], taken: [] };
    }
  };

  /** The projects' automations that ran on the old computer run on this one. */
  const takeAutomations = (projects: Awaited<ReturnType<typeof deps.openProjects>>, fromDevices: ReadonlySet<string>): number => {
    let failed = 0;
    for (const { projectId, runtime } of projects) {
      const automations = runtime?.automationService;
      if (!runtime || !automations) continue;
      for (const rule of runtime.projectConfigService.get().local.automations ?? []) {
        const ranOn = rule.home?.deviceId;
        if (!ranOn || !fromDevices.has(ranOn)) continue;
        try {
          automations.setRunOn({ id: rule.id });
        } catch (error) {
          failed += 1;
          logger.warn("bots.cloud_handoff_automation_failed", { projectId, automationId: rule.id, error: errorText(error) });
        }
      }
    }
    return failed;
  };

  const run = async (ask: CloudScoutHandoffAsk): Promise<CloudScoutHandoffResult> => {
    if (!deps.arriving()) throw new NotWhole(`no move brought ${BRAND.BOTS_NOUN} to this computer.`);
    const warnings: string[] = [];
    const deviceId = deps.localDeviceId();
    const machineKey = deps.localMachineKey();
    if (!deviceId || !machineKey) throw new NotYet("the new computer isn't registered with the account yet.");
    if (!await readAccount()) throw new NotYet("the account's settings couldn't be read.");

    const chosenAt = now().toISOString();
    const found = movingFrom(ask.from);
    if (found.length) await checkDatabase(ask.sourceGone);
    const moving: Moving[] = [];
    // One at a time: the first opens the Scouts' runtime, and each check reads a chat.
    for (const entry of found) moving.push(await inspect(entry, chosenAt, ask));
    for (const { bot, problem } of moving) {
      if (!problem) continue;
      logger.warn("bots.cloud_handoff_from_copy", { botId: bot.id, problem });
      warnings.push(`from_copy:${bot.id}`);
    }

    const projects = await deps.openProjects();
    const { texting } = registry.read();
    const texted = texting && registry.read().bots.some((bot) => bot.id === texting.botId && (isHere(bot.home) || moving.some((entry) => entry.bot.id === bot.id)))
      ? texting.botId
      : null;
    const registerWakes = async (): Promise<{ failed: boolean }> => {
      try {
        const answer = await deps.registerWakes(texted ? { textsHookId: await deps.textsHookId(texted) } : {});
        if (answer.events !== "confirmed" || answer.prs !== "confirmed") logger.warn("bots.cloud_handoff_wakes_unconfirmed", answer);
        return { failed: answer.events === "failed" || answer.prs === "failed" };
      } catch (error) {
        logger.warn("bots.cloud_handoff_wakes_failed", { error: errorText(error) });
        return { failed: true };
      }
    };
    // Before any home changes: from then on this computer, asleep, is the one an event has to wake.
    if ((await registerWakes()).failed && !ask.sourceGone) throw new NotYet("the events that wake the new computer couldn't be registered.");

    const earlier = readEarlierRun(ask.from.instanceId);
    const fromDevices = new Set([...earlier.deviceIds, ...[ask.from.deviceId, ...moving.map(({ home }) => home.deviceId)].filter((id): id is string => Boolean(id))]);
    fromDevices.delete(deviceId);

    // The person's newest choice, read just before the write: one deleted or moved elsewhere meanwhile is left as they put it.
    if (!await readAccount()) throw new NotYet("the account's settings couldn't be read.");
    const still = new Map(movingFrom(ask.from).map((entry) => [entry.bot.id, entry]));
    // One they put on the old computer since the check above: the next run checks its files too. Left out, its home would name a computer that goes.
    if ([...still.keys()].some((botId) => !moving.some(({ bot }) => bot.id === botId))) throw new NotYet(`another ${BRAND.BOT_NOUN} moved onto the old computer just now.`);
    const taken = moving.flatMap((entry) => {
      const latest = still.get(entry.bot.id);
      return latest ? [{ ...entry, ...latest }] : [];
    });
    const fromHomes = new Map<BotId, CtoAdoptFromHomeHint>();
    const writes: BotRegistryChange[] = [];
    for (const { bot, home: old, settled, problem } of taken) {
      const home: BotHome = {
        kind: "cloud",
        instanceId: deps.cloudInstanceId,
        deviceId,
        machineKey,
        name: old.name ?? BRAND.CLOUD_NAME,
        ...(ask.sizeId ? cloudSizeFields(ask.sizeId) : {}),
        chosenAt,
      };
      writes.push({ part: "home", botId: bot.id, value: home });
      if (problem) {
        const { instanceId, machineKey: oldKey } = old.kind === "cloud" ? old : ask.from;
        const sessionId = bot.status?.sessionId ?? null;
        // One that never ran on the old computer has its conversation where it lived before, which its account copy knows.
        const fromHome: CtoAdoptFromHomeHint = settled
          ? { cloudInstanceId: instanceId, deviceId: old.deviceId ?? bot.status?.homeDeviceId ?? null, machineKey: oldKey, sessionId }
          : { cloudInstanceId: null, deviceId: bot.status?.homeDeviceId ?? null, machineKey: null, sessionId };
        fromHomes.set(bot.id, fromHome);
        // The write starts a host step by itself, which must know where the copy comes from.
        deps.botsScope.expectMoveIn(bot.id, { home, fromHome });
      } else if (bot.status) {
        const status: BotStatus = { ...bot.status, homeDeviceId: deviceId, working: false, activity: null };
        writes.push({ part: "status", botId: bot.id, value: status });
      }
    }
    // Noted before the homes change: a run that ends after that finds none of these on the old computer, and still has to host them.
    const toHost: TakenScout[] = [
      ...earlier.taken.filter(({ botId }) => !taken.some(({ bot }) => bot.id === botId)),
      ...taken.map(({ bot }) => ({ botId: bot.id, fromHome: fromHomes.get(bot.id) ?? null })),
    ];
    if (toHost.length) writeFileAtomic(fromFile, JSON.stringify({ instanceId: ask.from.instanceId, deviceIds: [...fromDevices], taken: toHost }), { mode: 0o600 });
    if (writes.length) {
      // A cloud-to-cloud transfer: the Cloud subscription rule does not apply to a legacy scout's home move (`cloudTransfer`).
      // A refusal of the batch repeats on every try, so it is final (no homes changed), not a retry.
      await registry.write(writes, null, { cloudTransfer: true }).catch((error: unknown) => {
        if (error instanceof AdeExpectedError) throw new NotWhole(errorText(error));
        throw new NotYet(errorText(error));
      });
      logger.info("bots.cloud_handoff_homes_written", { botIds: taken.map(({ bot }) => bot.id), from: ask.from.instanceId });
    }
    // Also when an earlier run wrote them and never heard back.
    if (!await readAccount()) throw new NotYet("the account didn't confirm the move yet.");

    // They live here now. Nothing below can lose anything: each is made good by itself later.
    // Not before the account said so: were the move undone, this computer would keep a claim on a Scout that never came.
    if (ask.ownScoutId) writeCloudBotHomeMarker({ stateDir: deps.stateDir, botId: ask.ownScoutId, cloudInstanceId: deps.cloudInstanceId });
    const here = registry.read().bots.filter((bot) => isHere(bot.home)).map((bot) => bot.id);
    for (const { botId, fromHome } of toHost) {
      if (!here.includes(botId)) continue;
      await router.hostMovedScout(botId, fromHome).catch((error: unknown) => {
        logger.warn("bots.cloud_handoff_host_failed", { botId, error: errorText(error) });
        warnings.push(`not_hosted:${botId}`);
      });
    }
    if (fromDevices.size && takeAutomations(projects, fromDevices)) warnings.push("automations");
    for (const project of projects) if (!project.runtime) warnings.push(`not_opened:${project.projectId}`);
    deps.clearArriving();
    router.refreshTexting();
    // Also one the person moved elsewhere meanwhile: this computer takes it in again when it comes back to DAEX Cloud.
    if (ask.ownScoutId) deps.takeOwnScout(ask.ownScoutId);
    // Again, with the automations that only now run here.
    if ((await registerWakes()).failed) warnings.push("wakes");
    fs.rmSync(fromFile, { force: true });
    logger.info("bots.cloud_handoff_done", { botIds: here, warnings });
    return { ok: true, scouts: here, warnings };
  };

  let running: Promise<CloudScoutHandoffResult> | null = null;
  let nextTry: ReturnType<typeof setTimeout> | null = null;
  let tries = 0;

  const finishLeftLater = (): void => {
    if (nextTry || !fs.existsSync(deps.leftAskFile)) return;
    nextTry = setTimeout(() => { nextTry = null; finishLeft(); }, LEFT_ASK_RETRY_MS[Math.min(tries, LEFT_ASK_RETRY_MS.length - 1)]);
    tries += 1;
    nextTry.unref?.();
  };

  /**
   * Goes on with an ask the server left here, until it is done. Nothing
   * without one. The server takes the ask back when the old computer is there
   * after all, but it can't on a computer that rests or doesn't answer then.
   */
  const finishLeft = (): void => {
    let ask: CloudScoutHandoffAsk | null = null;
    let leftAt = 0;
    try {
      ask = readCloudScoutHandoffAsk(JSON.parse(fs.readFileSync(deps.leftAskFile, "utf8")) as Record<string, unknown>);
      leftAt = fs.statSync(deps.leftAskFile).mtimeMs;
    } catch {
      // None (the usual case).
    }
    if (!ask) return;
    const { from } = ask;
    void deps.computerThere(from.instanceId).then((there) => {
      if (!there) return void adopt(ask);
      logger.info("bots.cloud_handoff_old_computer_there", { from: from.instanceId });
      if (now().getTime() - leftAt > LEFT_ASK_KEPT_MS) deps.clearArriving();
      else finishLeftLater();
    }).catch((error: unknown) => {
      logger.warn("bots.cloud_handoff_old_computer_unread", { from: from.instanceId, error: errorText(error) });
      finishLeftLater();
    });
  };

  /** Takes the old computer's Scouts over. One run at a time: a call meanwhile gets that run's answer. */
  const adopt = (ask: CloudScoutHandoffAsk): Promise<CloudScoutHandoffResult> => {
    running ??= deps.holdAwake(() => run(ask))
      .catch((error: unknown): CloudScoutHandoffResult => {
        const retry = !(error instanceof NotWhole);
        logger.warn("bots.cloud_handoff_failed", { from: ask.from.instanceId, retry, error: errorText(error) });
        return { ok: false, retry, error: errorText(error) };
      })
      .then((result) => {
        running = null;
        // Still there: the run didn't get to its end (`clearArriving`). A final
        // refusal (`retry: false`) is not asked again: the same ask would be refused again.
        if (result.ok || result.retry) finishLeftLater();
        return result;
      });
    return running;
  };

  return { adopt, finishLeft };
}

/** Reads the server's ask out of an RPC call's params. Null when it names no computer. */
export function readCloudScoutHandoffAsk(params: Record<string, unknown>): CloudScoutHandoffAsk | null {
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
  const instanceId = text(params.from);
  if (!instanceId) return null;
  const own = text(params.ownScout);
  return {
    from: { instanceId, machineKey: text(params.fromKey), deviceId: text(params.fromDevice) },
    sizeId: cloudSizeIdOf(params.size),
    ownScoutId: own && isBotId(own) ? own : null,
    sourceGone: params.sourceGone === true,
  };
}
