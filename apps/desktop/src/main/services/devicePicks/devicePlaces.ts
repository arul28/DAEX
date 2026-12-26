/**
 * Where Android and Mac app work can run: this computer, the person's other
 * computers, and a cloud computer of the chat's own. iPhone work has the plan
 * resolver's own list (`apple/applePlanResolver.ts`), which also knows Xcode,
 * the cloud iPhone and the app.
 */
import { applePlanPriceKey, type ApplePlanCardOption, type MobilePlanFacts } from "../../../shared/applePlan";
import { BRAND } from "../../../shared/brand";
import { cloudRateText } from "../../../shared/cloudAdPriceWords";
import { canBorrowCloudRunnerOs, type CloudComputerOs } from "../../../shared/cloudMac";
import { cloudCreditScaleOf, cloudUnitWords } from "../../../shared/cloudUnitWords";
import {
  CLOUD_PLACE_LABEL,
  DEVICE_PLACE_CLOUD_LINUX,
  DEVICE_PLACE_CLOUD_MAC,
  DEVICE_PLACE_HERE,
  machinePlace,
  type DevicePickKind,
  type DevicePlaceId,
} from "../../../shared/devicePicks";
import type { CloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import type { WherePlace } from "./devicePickService";

/** One of the account's computers, as the account directory lists it. */
export type AccountComputer = {
  machineKey: string;
  name: string;
  platform: string | null;
  online: boolean;
  isSelf: boolean;
  isCloud: boolean;
  /** True ONLY when Cloud verification succeeded and proved this is a non-Cloud local computer. */
  verifiedOwn?: boolean;
};

/** The size an Android emulator needs. */
export const ANDROID_CLOUD_SIZE = "large" as const;

const isMac = (platform: string | null): boolean => ["darwin", "mac", "macos"].includes(platform?.trim().toLowerCase() ?? "");

const outOfCredits = (status: CloudAccountStatus): boolean =>
  status.hours != null && status.hours.left <= 0 && !status.hours.extraHours.enabled;

const noRoom = (status: CloudAccountStatus): boolean => status.computers != null && status.computers.inUse >= status.computers.limit;

const shown = (status: CloudAccountStatus, units: number | null | undefined): number | null =>
  units != null && Number.isFinite(units) ? Math.round(units * cloudCreditScaleOf(status) * 1000) / 1000 : null;

function fullRateLabel(status: CloudAccountStatus, rateInUnits: number | null | undefined, unit: "hour" | "minute"): string | null {
  if (rateInUnits == null || !Number.isFinite(rateInUnits)) return null;
  const words = cloudUnitWords({ credits: undefined, pricing: status.pricing ?? null });
  return cloudRateText({ fullMilli: Math.round(rateInUnits * 1000), adMilli: null }, null, words, unit);
}

/** What picking a borrowed cloud computer means. A chat on a cloud computer gets a second one, at full price. */
export function borrowedCloudNeeds(onCloud: boolean): string[] {
  return [
    `${BRAND.NAME} starts one just for this chat.`,
    onCloud ? "It’s a second computer, at full price: this chat’s ads cover its own." : "It uses credits while it runs.",
    "It stops by itself when it’s idle.",
  ];
}

/**
 * The cloud Mac a chat can borrow. Its rate is the full one, so a price the
 * person agreed to holds whether or not an ad makes a minute cheaper. On a
 * cloud computer the label is also the full price only (the chat's ads cover
 * the computer it runs on), and a cloud Mac never borrows a second Mac.
 */
export function borrowedMacFact(
  status: CloudAccountStatus | null,
  ownState: "running" | "asleep" | null,
  hostCloudOs: CloudComputerOs | null = null,
): MobilePlanFacts["cloudMac"] {
  if (!status?.mac || !canBorrowCloudRunnerOs("mac", hostCloudOs)) return null;
  const rateLabel = hostCloudOs !== null
    ? (fullRateLabel(status, status.mac.ratePerMinute, "minute") ?? status.mac.rate)
    : status.mac.rate;
  return {
    ratePerMin: shown(status, status.mac.ratePerMinute),
    rateLabel,
    outOfCredits: outOfCredits(status),
    noRoom: !ownState && noRoom(status),
    ownRunning: ownState === "running",
  };
}

/** Why a borrowed cloud computer can't start now, and what to do about it. Null when it can. */
export function borrowedCloudOff(fact: { outOfCredits: boolean; noRoom: boolean }): { unavailable: string; setup: string[] } | null {
  if (fact.outOfCredits) return { unavailable: "Out of credits", setup: ["Add credits in Settings.", "Then ask me again."] };
  if (fact.noRoom) return { unavailable: "No room for another", setup: [`Your plan’s ${BRAND.CLOUD_NAME} computers are all in use.`, `Delete one in Settings › ${BRAND.CLOUD_NAME}.`, "Then ask me again."] };
  return null;
}

type PlaceInput = {
  id: DevicePlaceId;
  label: string;
  subtitle: string;
  eta?: string;
  needs?: string[];
  machineKey?: string | null;
  platform?: string | null;
  canAlwaysAllowChecks?: boolean;
  off?: { unavailable: string; setup: string[] } | null;
  price?: { ratePerMin: number | null; label: string };
};

function placeRow(input: PlaceInput): WherePlace {
  const option: ApplePlanCardOption = {
    id: input.id,
    label: input.label,
    subtitle: input.subtitle,
    ...(input.eta ? { eta: input.eta } : {}),
    ...(input.needs ? { needs: input.needs } : {}),
    costKind: input.price ? "credits" : "free",
    costBadge: input.price?.label ?? "Free",
    recommended: false,
    requiresSpendConsent: Boolean(input.price),
    ...(input.machineKey ? { machineKey: input.machineKey } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.canAlwaysAllowChecks ? { canAlwaysAllowChecks: true } : {}),
    ...(input.off ?? {}),
  };
  return {
    place: input.id,
    priceKey: input.price ? applePlanPriceKey({ kind: "credits", requiresSpendConsent: true, ...input.price }) : null,
    option,
  };
}

export function listDevicePlaces(input: {
  kind: Exclude<DevicePickKind, "ios">;
  /** This computer can do the work itself, once it is set up for it. */
  here: { able: boolean; setUp: boolean; name: string; machineKey: string | null };
  computers: readonly AccountComputer[];
  /** Null with no cloud account: nothing to borrow. */
  cloud: CloudAccountStatus | null;
  ownCloud: { linux: "running" | "asleep" | null; mac: "running" | "asleep" | null };
  /** Which DAEX Cloud OS this computer runs, or null on the person's own machine. */
  hostCloudOs?: CloudComputerOs | null;
  /** True when the card may offer the explicit opt-in to auto-allow checks for `machineKey` (setting currently OFF). */
  canAlwaysAllowChecks?: (machineKey: string) => boolean;
}): WherePlace[] {
  const { kind, cloud } = input;
  const hostCloudOs = input.hostCloudOs ?? null;
  const onCloud = hostCloudOs !== null;
  const android = kind === "android";
  const does = android ? "Runs an Android emulator." : "Runs the app, live here.";
  const rows: WherePlace[] = [];
  if (input.here.able) {
    rows.push(placeRow({
      id: DEVICE_PLACE_HERE,
      label: input.here.name,
      subtitle: android ? "Android emulator, live here." : does,
      machineKey: input.here.machineKey,
      platform: process.platform,
      off: input.here.setUp ? null : { unavailable: "Not set up", setup: ["Open Tools › Android and press Set up Android.", "Then ask me again."] },
    }));
  }
  const others = input.computers
    .filter((entry) => !entry.isSelf && !entry.isCloud && (android ? true : isMac(entry.platform)))
    .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  for (const computer of others) {
    rows.push(placeRow({
      id: machinePlace(computer.machineKey),
      label: computer.name,
      subtitle: does,
      machineKey: computer.machineKey,
      platform: computer.platform,
      canAlwaysAllowChecks: android && !onCloud && computer.verifiedOwn === true && !computer.isCloud && input.canAlwaysAllowChecks?.(computer.machineKey) === true,
      needs: ["Streams here so you can click around.", `Just keep your ${computer.name} on.`],
      off: computer.online ? null : { unavailable: "Offline", setup: [`Turn on your ${computer.name}.`, `Open ${BRAND.NAME} on it.`, "Then ask me again."] },
    }));
  }
  if (cloud && android && canBorrowCloudRunnerOs("linux", hostCloudOs)) {
    const size = cloud.sizes.find((entry) => entry.id === ANDROID_CLOUD_SIZE);
    const price = onCloud
      ? fullRateLabel(cloud, size?.hoursRate, "hour")
      : cloud.pricing?.sizes.find((entry) => entry.id === ANDROID_CLOUD_SIZE)?.price;
    const hourly = shown(cloud, size?.hoursRate);
    if (size) {
      rows.push(placeRow({
        id: DEVICE_PLACE_CLOUD_LINUX,
        label: CLOUD_PLACE_LABEL[DEVICE_PLACE_CLOUD_LINUX]!,
        subtitle: "Android emulator in the cloud.",
        eta: input.ownCloud.linux === "running" ? "About 1 min" : "2–4 min",
        needs: borrowedCloudNeeds(onCloud),
        price: { ratePerMin: hourly === null ? null : hourly / 60, label: price ?? (hourly === null ? "Uses credits" : `${hourly} credits an hour`) },
        off: borrowedCloudOff({ outOfCredits: outOfCredits(cloud), noRoom: !input.ownCloud.linux && noRoom(cloud) }),
      }));
    }
  }
  const mac = cloud && !android ? borrowedMacFact(cloud, input.ownCloud.mac, hostCloudOs) : null;
  if (mac) {
    rows.push(placeRow({
      id: DEVICE_PLACE_CLOUD_MAC,
      label: CLOUD_PLACE_LABEL[DEVICE_PLACE_CLOUD_MAC]!,
      subtitle: "A Mac in the cloud.",
      eta: mac.ownRunning ? "About 1 min" : "5–10 min",
      needs: borrowedCloudNeeds(onCloud),
      price: { ratePerMin: mac.ratePerMin, label: mac.rateLabel ?? "Uses credits" },
      off: borrowedCloudOff(mac),
    }));
  }
  // The first one that can be used is the suggestion: here, then the person's own, then the cloud.
  const best = rows.find((entry) => !entry.option.unavailable);
  return rows.map((entry) => (entry === best ? { ...entry, option: { ...entry.option, recommended: true } } : entry));
}
