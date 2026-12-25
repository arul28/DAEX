import {
  cloudCatalogOf,
  type CloudAccountState,
  type CloudComputerStatus,
  type CloudMachineState,
} from "../../../shared/adeCloud";
import type { CloudComputerRestart } from "../../../shared/cloudComputerChange";
import type { CloudLaneMachine } from "../../../shared/cloudLaneLaunch";
import { cloudLaneJobIsLive, type CloudLaneJobSnapshot } from "../../../shared/cloudLaneLife";
import {
  cloudAdsViewOf,
  cloudComputerPriceOf,
  cloudPriceNowRate,
  cloudPriceWhyLine,
  cloudPricingOf,
  cloudRateNumber,
  cloudRateText,
  cloudTierRatePair,
} from "../../../shared/cloudAdPriceWords";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import {
  CLOUD_COMPUTER_SIGNED_OUT_SENTENCE,
  CLOUD_MAC_DRIVE_FILLING_NEXT,
  CLOUD_MAC_PHASE_LABEL,
  CLOUD_MAC_START_WORDS,
  cloudMacDriveText,
  cloudMacOfferOf,
  cloudMacPhaseOf,
  cloudMacIdlePriceText,
  cloudMacPricePerMinute,
  cloudMacRatePair,
  cloudMacRateText,
  cloudMacSentence,
  isCloudMacMachine,
  type CloudMacPhase,
} from "../../../shared/cloudMac";
import { cloudTierOfMachine, cloudTiers } from "../../../shared/cloudTiers";
import { BRAND } from "../../../shared/brand";
import { formatAgo } from "../../lib/format";
import { usageLeftLevel } from "../usage/usageDesign";
import { cloudLaneJobPresentation } from "./cloudLaneJobPresentation";

/**
 * What a cloud lane's chat header says about its computer: the state mark on
 * the cloud button, and the status lines at the top of its menu. Pure: the
 * reads are the lane index, the account, the chat's wake, the list read the
 * menu opens, the status read (`GET .../status`) and the lane's size change
 * or move. Nothing here wakes it.
 */

/** The cloud button's mark. */
export type CloudLanePower = "awake" | "asleep" | "waking" | "stopping" | "trouble";

export const CLOUD_LANE_POWER_TEXT: Record<CloudLanePower, string> = {
  awake: "Awake",
  asleep: "Asleep",
  waking: "Waking",
  stopping: "Going to sleep",
  trouble: "Needs a look",
};

/**
 * The computer's state as the header shows it. This chat's own wake wins (it
 * is the freshest), then the chat's connection (online is awake, whatever an
 * older list read says), then the account's last list read.
 */
export function cloudLanePower(input: {
  state: CloudMachineState;
  /** The chat's wake (`useChatMachineWake`): one from here, a list's, or the box reading "starting" while it rests. */
  waking: boolean;
  /** The chat's machine is an asleep cloud computer (offline by design). */
  resting: boolean;
  /** The chat's connection to the computer is up. */
  online: boolean;
  /** A DAEX Cloud Mac's phase (`LaneComputer.macPhase`): a start that failed or a lost drive needs a look. */
  macPhase?: CloudMacPhase | null;
  /** The server can't wake it now (`computer_unavailable`): no wake to offer. */
  unavailable?: boolean;
}): CloudLanePower {
  if (input.waking) return "waking";
  // A Mac saving its drive reads stopped on the server: it is still stopping, so no Start yet. Its
  // connection can still be up while it saves, and the server's phase wins over it ("Stop now" was asked).
  if (input.macPhase === "stopping") return "stopping";
  if (input.online) return "awake";
  if (input.unavailable) return "trouble";
  if (input.macPhase === "start_failed" || input.macPhase === "drive_lost") return "trouble";
  if (input.macPhase === "queued" || input.macPhase === "starting") return "waking";
  if (input.resting) return input.state === "starting" ? "waking" : input.state === "stopping" ? "stopping" : "asleep";
  return cloudLanePowerOfState(input.state);
}

/** The mark for a computer's state as the account's list last read it, with nothing live to go on. */
export function cloudLanePowerOfState(state: CloudMachineState): CloudLanePower {
  switch (state) {
    case "running":
      return "awake";
    case "asleep":
    case "stopped":
      return "asleep";
    case "starting":
      return "waking";
    case "stopping":
      return "stopping";
    default:
      return "trouble";
  }
}

/**
 * The mark's words. A DAEX Cloud Mac never sleeps: it stops (only its drive is
 * kept) and starts again, or waits in the queue for a free Mac.
 */
export function cloudLanePowerText(power: CloudLanePower, macPhase?: CloudMacPhase | null, restart?: CloudComputerRestart | null): string {
  if (power === "waking" && restart) return restart === "size_change" ? "Restarting" : "Updating";
  if (!macPhase) return CLOUD_LANE_POWER_TEXT[power];
  switch (power) {
    case "awake":
      return CLOUD_MAC_PHASE_LABEL.running;
    case "waking":
      return macPhase === "queued" ? CLOUD_MAC_PHASE_LABEL.queued : CLOUD_MAC_PHASE_LABEL.starting;
    case "stopping":
      return CLOUD_MAC_PHASE_LABEL.stopping;
    case "asleep":
      return CLOUD_MAC_PHASE_LABEL.stopped;
    default:
      return macPhase === "start_failed" || macPhase === "drive_lost" ? CLOUD_MAC_PHASE_LABEL[macPhase] : CLOUD_LANE_POWER_TEXT.trouble;
  }
}

/** "42m", "3h 5m", "2d 4h": how long it has been awake. */
export function formatUptime(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

const GB = 1024 ** 3;
const gbText = (gb: number) => (gb >= 10 ? Math.round(gb).toString() : (Math.round(gb * 10) / 10).toString());

export type CloudLaneStatusTone = "ok" | "warn" | "crit" | null;
export type CloudLaneStatusLine = {
  key: string;
  text: string;
  tone: CloudLaneStatusTone;
  hint?: string;
  /** A quieter part after the text (a change's step now, the price when on). */
  detail?: string | null;
};

/** The price now: the rate, the other price beside it, and one sentence why. */
export type CloudLaneStatusPrice = { text: string; other: string | null; why: string | null; reduced: boolean | null };

export type CloudLaneStatusModel = {
  os: "mac" | "linux";
  /** The lane's setup now while a launch still sets it up ("Cloning repository · 62%"), else null. */
  setup: string | null;
  /** The lane's size change or move while it runs or after it failed; null otherwise. */
  job: CloudLaneStatusLine | null;
  /** The lane's size change or move runs now (`cloudLaneJobIsLive`): no other change or sleep starts meanwhile. */
  changing: boolean;
  /** Stopped or asleep, with nothing wrong: the short state (`resting` lines) instead of the running facts. */
  resting: boolean;
  /** What it costs now, while it is on (or a Mac's "Nothing while it waits"); null when the account says nothing. */
  price: CloudLaneStatusPrice | null;
  /** While on and no change runs: what happens when work stops ("Idle. Sleeps in about 4 minutes if nothing starts."). */
  stops: string | null;
  /** Stopped or asleep: at most four short lines. */
  restingLines: CloudLaneStatusLine[];
  /** Trouble and the server's sentences, always shown. */
  alerts: CloudLaneStatusLine[];
};

/** "When on: 4 credits a minute with ads · 5 with no ads", "When on: Free": a label before the rate, never an edit of it. */
const whenOnText = (rate: string) => `When on: ${rate}`;

const minutesWords = (minutes: number) => (minutes === 1 ? "1 minute" : `${minutes} minutes`);

/**
 * The cloud button's menu. Every fact is from a read in hand (the lane index,
 * the account, the list read the menu opens, the status read, the lane's
 * launch and its size change or move); a missing one is left out. The server
 * decides every price, count and reason: this only words them.
 */
export function cloudLaneStatusModel(input: {
  power: CloudLanePower;
  /** What the lane index says runs it, before the list read answers. */
  os: "mac" | "linux";
  /** The account's list read for this computer, once the menu's read answered. */
  box: CloudLaneMachine | null;
  status: CloudComputerStatus | null;
  account: CloudAccountState | null;
  now: number;
  /** The computer lost its DAEX sign-in, as the header's pill says it: a chat online there is newer than the list read. */
  signedOut?: boolean;
  /** The lane's newest size change or move (`cloudLaneJobFor`), or null. */
  job?: CloudLaneJobSnapshot | null;
  /** The lane's setup line while its launch still runs (`useLaneSetupStatusLine`). */
  setup?: string | null;
  /** Words a time of day ("3:40 PM"). */
  timeText: (ms: number) => string;
  /** The menu sits in a chat (not a CLI session): a next message there can bring the price with ads. */
  inChat?: boolean;
  /** True when this computer is a borrowed runner owned by a chat on another DAEX Cloud computer. */
  cloudChatRunner?: boolean;
}): CloudLaneStatusModel {
  const { power, box, status, account, now } = input;
  const mac = isCloudMacMachine(box) ? box : null;
  const isMac = mac != null || input.os === "mac";
  const macPhase = mac ? cloudMacPhaseOf(mac.mac, mac.status) : null;
  const macOffer = isMac ? cloudMacOfferOf(account) : null;
  const words = cloudUnitWords(account);
  const view = cloudAdsViewOf(account);
  const priced = cloudPricingOf(account) != null;
  // A change that runs: the computer won't sleep on its idle clock, so that line is left out; the change's line says what happens.
  const changing = input.job != null && cloudLaneJobIsLive(input.job);
  const failed = input.job?.phase === "failed";
  const presented = input.job && (changing || failed) ? cloudLaneJobPresentation(input.job, account) : null;
  const job: CloudLaneStatusLine | null = presented
    ? { key: "job", text: presented.title, detail: presented.stepLine, tone: failed ? "warn" : null, hint: presented.stepLine ?? undefined }
    : null;
  const tier = !isMac && box?.resources ? cloudTierOfMachine(box, cloudTiers(cloudCatalogOf(account))) : null;

  // The setup: a computer that is on but still cloning is not ready yet.
  const setup = input.setup && (power === "awake" || power === "waking") ? input.setup : null;

  const alerts: CloudLaneStatusLine[] = [];
  // The server's sentence for a computer it can't wake now; nothing here can start it.
  if (box?.unavailable) alerts.push({ key: "unavailable", text: box.unavailable, tone: "warn" });
  else if (input.signedOut) alerts.push({ key: "signed-out", text: `Signed out of ${BRAND.NAME}`, tone: "warn", hint: CLOUD_COMPUTER_SIGNED_OUT_SENTENCE });
  if (mac && macPhase && macPhase !== "running" && macPhase !== "stopped") {
    // Where the Mac is (waiting, starting, saving its drive), or why its start failed: the server's sentence.
    const sentence = cloudMacSentence(mac.mac);
    const bad = macPhase === "start_failed" || macPhase === "drive_lost";
    if (sentence) alerts.push({ key: "mac", text: sentence, tone: bad ? "warn" : null });
  }
  // Only what needs a person: running out of memory (a restart count and memory pressure show in the card's tiles and inspector).
  if (power === "awake" && (status?.outOfMemory || status?.memory === "critical")) {
    alerts.push({ key: "memory", text: "It ran out of memory", tone: "crit", hint: isMac ? undefined : "A bigger size has more memory." });
  }

  // Its disk, only when it runs low (the card's gauge shows it otherwise). A running Mac's drive as this run's brain reported it (the
  // server sends it only from this run: the status read's, else the list's); otherwise as its last stop saved it.
  const macLive = mac && power === "awake"
    ? (status?.disk?.limitBytes ? { usedBytes: status.disk.usedBytes, totalBytes: status.disk.limitBytes } : mac.mac?.drive.live ?? null)
    : null;
  const limitGb = macLive ? macLive.totalBytes / GB : box?.resources?.diskGb ?? (status?.disk?.limitBytes != null ? status.disk.limitBytes / GB : null);
  const usedGb = macLive ? macLive.usedBytes / GB : status?.disk ? status.disk.usedBytes / GB : box?.diskUsage?.totalGb ?? null;
  const macDrive = mac && !macLive ? cloudMacDriveText(mac.mac) : null;
  const disk: CloudLaneStatusLine | null = macDrive
    ? { key: "disk", text: `Drive ${macDrive}`, tone: null }
    : (!mac || macLive) && usedGb != null && limitGb != null && limitGb > 0
    ? {
        key: "disk",
        text: `${mac ? "Drive" : "Disk"} ${gbText(Math.min(usedGb, limitGb))} of ${gbText(limitGb)} GB used`,
        tone: usageLeftLevel(Math.max(0, 100 - (usedGb / limitGb) * 100)) ?? null,
      }
    : null;
  if (disk && (disk.tone === "warn" || disk.tone === "crit")) alerts.push(disk);
  // A filling Mac drive can't grow: one line on what happens next.
  if (mac && disk && disk.tone) alerts.push({ key: "drive-next", text: CLOUD_MAC_DRIVE_FILLING_NEXT, tone: null });
  // Its work on GitHub: only work not there yet is said.
  const work = box?.laneWork ?? null;
  if (work?.unpushed) alerts.push({ key: "work", text: "Some work isn't on GitHub yet", tone: "warn", hint: `Checked ${formatAgo(work.checkedAt, now)}` });

  // What it costs when on, from the catalog's prices (both under Pricing v3), for a computer that isn't on now:
  // "4 credits a minute with ads · 5 with no ads", "Free with ads · 5 credits an hour with no ads", "Free", "2.5 credits an hour".
  const pricedView = priced ? view : null;
  const leadAd = input.cloudChatRunner ? false : pricedView?.on === true;
  const rateWhenOn = isMac
    ? (macOffer ? (input.cloudChatRunner ? cloudRateText(cloudMacRatePair(macOffer), pricedView, words, "minute", false) : cloudMacRateText(macOffer, words, pricedView)) : null)
    : tier
    ? cloudRateText(cloudTierRatePair(tier), pricedView, words, "hour", leadAd)
    : box?.hoursRate != null ? cloudRateText({ fullMilli: Math.round(box.hoursRate * 1000), adMilli: null }, null, words) : null;

  // Stopped or asleep with nothing wrong: four short lines at most.
  const resting = power === "asleep" && !box?.unavailable;
  if (resting) {
    const driveGb = mac?.mac?.drive.sizeGb ?? macOffer?.driveGb ?? null;
    const restingLines: CloudLaneStatusLine[] = [
      { key: "state", text: isMac ? "Stopped. Not using credits." : "Asleep. Not using credits.", tone: null },
      {
        key: "kept",
        text: !isMac ? "Its disk and files are kept." : driveGb ? `Its ${driveGb} GB drive is kept: the lane, its chats and build caches.` : "Its drive is kept: the lane, its chats and build caches.",
        tone: null,
      },
      // A signed-out computer takes no message: its alert says what to do.
      ...(input.signedOut ? [] : [{
        key: "start",
        text: isMac ? `Your next message starts it ${CLOUD_MAC_START_WORDS}.` : "Your next message wakes it.",
        detail: rateWhenOn ? whenOnText(rateWhenOn) : null,
        tone: null,
      }]),
    ];
    const unpushed = alerts.findIndex((line) => line.key === "work");
    if (unpushed >= 0) restingLines.push(alerts.splice(unpushed, 1)[0]!);
    return { os: isMac ? "mac" : "linux", setup: null, job, changing, resting, price: null, stops: null, restingLines, alerts };
  }

  // The price now. Pricing v3: the server's price for this computer and its reason. Before it: the size's rate.
  let price: CloudLaneStatusPrice | null = null;
  const listed = box ? cloudComputerPriceOf(account, box.instanceId) : null;
  if (power === "awake") {
    if (listed) {
      // A Mac's price comes an hour from the server; it reads a minute.
      const now = isMac ? cloudMacPricePerMinute(listed) : listed;
      const unit = isMac ? "minute" : "hour";
      const two = view?.available === true && now.rateMilli !== now.otherRateMilli;
      price = {
        text: cloudPriceNowRate(now, words, unit),
        // The other price: a bare number when the price now carries the unit, the whole rate when the price now is Free.
        other: two
          ? `${now.otherRateMilli <= 0 ? "Free" : now.rateMilli <= 0 ? cloudPriceNowRate({ rateMilli: now.otherRateMilli }, words, unit) : cloudRateNumber(now.otherRateMilli, words)} ${now.now === "ad" ? "with no ads" : "with ads"}`
          : null,
        why: cloudPriceWhyLine(now, view, input.timeText, input.inChat ? { words, unit } : null, input.cloudChatRunner ? { cloudChatRunner: true } : undefined),
        reduced: two ? now.now === "ad" : null,
      };
    } else if (!priced && rateWhenOn) {
      price = { text: rateWhenOn, other: null, why: null, reduced: null };
    }
  } else if (isMac) {
    // A Mac costs something only while it is on: waiting, starting, stopping or a failed start say so.
    const idlePhase = power === "waking" ? (macPhase === "queued" ? "queued" : "starting") : macPhase === "running" ? "stopping" : macPhase;
    // A start says what is happening, then the price: nothing is charged before it is on.
    const idle = idlePhase === "starting" ? "Starting. No credits until it is on." : cloudMacIdlePriceText(idlePhase);
    if (idle) price = { text: idle, other: null, why: rateWhenOn ? whenOnText(rateWhenOn) : null, reduced: null };
  }

  // What happens when work stops; a change that runs keeps it on, and its own line says what happens.
  let stops: string | null = null;
  if (power === "awake" && !changing) {
    const activity = status?.activity ?? null;
    if (activity && !activity.busy && activity.sleepsAt != null) {
      const minutes = Math.round((activity.sleepsAt - now) / 60_000);
      stops = isMac
        ? (minutes >= 1 ? `Idle. Stops in about ${minutesWords(minutes)} if nothing starts.` : "Idle. Stopping soon.")
        : minutes >= 1 ? `Idle. Sleeps in about ${minutesWords(minutes)} if nothing starts.` : "Idle. Going to sleep soon.";
    } else if (isMac) {
      stops = macOffer ? `Stops ${minutesWords(macOffer.stopAfterIdleMinutes)} after work ends. Its drive is kept.` : "Stops a few minutes after work ends. Its drive is kept.";
    } else {
      stops = "Sleeps soon after work ends. Its files are kept.";
    }
  }

  return { os: isMac ? "mac" : "linux", setup, job, changing, resting, price, stops, restingLines: [], alerts };
}
