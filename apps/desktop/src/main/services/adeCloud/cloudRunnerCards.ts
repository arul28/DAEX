/**
 * The approval cards for waking or starting a borrowed DAEX Cloud computer
 * (`cloudRunnerActions.ts`): the text only, built from the account's catalog
 * and prices. A chat on a DAEX Cloud computer borrows a second one at the full
 * price, and its card says so.
 */

import {
  cloudCatalogOf,
  cloudHoursRate,
  cloudMachineKindOf,
  cloudShapeFor,
  describeCloudHoursUse,
  describeCloudMachineSize,
  formatCloudHoursRate,
  type CloudAccountState,
  type CloudMachine,
} from "../../../shared/adeCloud";
import { cloudAdsViewOf, cloudRateText, cloudTierRatePair } from "../../../shared/cloudAdPriceWords";
import { CLOUD_MAC_NAME, cloudMacOfferOf, cloudMacRateText, isCloudMacMachine, type CloudComputerOs } from "../../../shared/cloudMac";
import { borrowedComputerNoun } from "../../../shared/cloudRunnerDeleteWords";
import { CLOUD_KIND_LABELS, cloudSizeNoun, isCloudTierId, type CloudTier } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { BRAND } from "../../../shared/brand";
import type { CloudDeviceWork, CloudLaneStartAsk } from "./cloudAgentActions";

export const RUNNER_PERSON_PLACE =
  `Run it from a ${BRAND.NAME} chat so ${BRAND.NAME} can ask you, or manage borrowed computers in Settings › ${BRAND.CLOUD_NAME}.`;

export type CloudRunnerCard = {
  action: "spend" | "delete" | "person_only";
  title: string;
  question?: string;
  body: string | (() => Promise<string>);
  confirm: string;
  confirmDetail?: string;
  madeByThisChat?: boolean;
  newMachine?: boolean;
  personPlace?: string;
  usesHours?: false;
  macStart?: boolean;
  laneStart?: CloudLaneStartAsk;
  launchId?: string | null;
  deviceWork?: CloudDeviceWork | null;
  running?: boolean;
  /**
   * Pre-approved by an explicit human-typed `@cloud:<os>` mention in this
   * chat/lane (e.g. `@cloud:linux?size=medium` or `@cloud:mac`). Never set
   * for deletes, resizes, or non-human/automation/MCP callers.
   */
  mentionPreApproved?: { token: string } | null;
};

type MacOffer = NonNullable<ReturnType<typeof cloudMacOfferOf>>;

type CardContext = {
  account: CloudAccountState | null;
  /** The chat runs on a DAEX Cloud computer of its own. */
  onCloud: boolean;
  projectOrigin: string | null;
  /** The agent's reason, and the command it runs on the computer. */
  why?: string | null;
  runs?: string | null;
  /** The runner belongs to the requester's lane, so every chat and agent in it shares the computer. */
  shared?: boolean;
};

const LANE_SHARED_NOTE = "Every chat and agent in this lane shares it and sees the same files.";

/** How a card words its rates. On a cloud computer: the full price only, marked as such while the account could have ads. */
function pricesFor({ account, onCloud }: CardContext) {
  const ads = cloudAdsViewOf(account);
  const saysFullPrice = onCloud && (ads == null || ads.available);
  return {
    // Null: the plan and prices couldn't be read, so the card says no number.
    words: account ? cloudUnitWords(account) : null,
    ads: onCloud ? null : ads,
    saysFullPrice,
    fullPriceMark: saysFullPrice ? " (full price)" : "",
  };
}

/** What a chat on a DAEX Cloud computer adds to a borrow card: this is a second computer, and what that means. */
function secondComputerNote(input: { newComputer: boolean; fullPrice: boolean; keeps?: string | null }): string {
  return sentences(
    "It's a second computer, next to the one this chat runs on.",
    input.newComputer ? "It takes one more of your plan's computers." : null,
    input.fullPrice ? "Full price: this chat's ads cover its own computer." : null,
    input.keeps ?? null,
  );
}

const macSize = (offer: MacOffer): string => `${offer.cpu} CPU, ${offer.memoryGb} GB, ${offer.driveGb} GB drive`;

/** Sentences joined by a space, without the empty ones. */
const sentences = (...parts: Array<string | null>): string => parts.filter(Boolean).join(" ");

/** Wakes the computer this chat already borrowed. `usesHours: false` when it costs nothing. */
export function wakeRunnerCard(box: CloudMachine, os: CloudComputerOs, context: CardContext): CloudRunnerCard {
  return os === "mac" || isCloudMacMachine(box) ? wakeMacCard(context) : wakeLinuxCard(box, context);
}

function wakeMacCard(context: CardContext): CloudRunnerCard {
  const { onCloud, projectOrigin, shared = false } = context;
  const { words, ads, saysFullPrice, fullPriceMark } = pricesFor(context);
  const offer = cloudMacOfferOf(context.account);
  let rate: string | null = null;
  if (offer && words) rate = cloudMacRateText(offer, words, ads);
  else if (words) rate = onCloud ? "5 credits a minute" : "5 credits a minute · 4 with ads";
  const detailLine = onCloud ? secondComputerNote({ newComputer: false, fullPrice: saysFullPrice }) : null;
  const ownerWord = shared ? "lane" : "chat";
  return {
    action: "spend",
    title: `Wake this ${ownerWord}'s ${borrowedComputerNoun("mac")}`,
    question: `Wake this ${ownerWord}'s ${borrowedComputerNoun("mac")}?`,
    body: sentences(`${BRAND.NAME} wakes the ${CLOUD_MAC_NAME} this ${ownerWord} borrowed. It uses ${rate ?? "credits"} while it runs.`, shared ? LANE_SHARED_NOTE : null, detailLine),
    confirm: "Wake the Mac",
    macStart: true,
    personPlace: RUNNER_PERSON_PLACE,
    laneStart: {
      os: "mac",
      projectOrigin,
      specsLine: `${offer ? macSize(offer) : CLOUD_MAC_NAME}${rate ? ` · ${rate}${fullPriceMark}` : ""}`,
      detailLine,
      account: context.account,
      macOffered: Boolean(offer),
    },
  };
}

function wakeLinuxCard(box: CloudMachine, context: CardContext): CloudRunnerCard {
  const { onCloud, projectOrigin, shared = false } = context;
  const { words, saysFullPrice, fullPriceMark } = pricesFor(context);
  const catalog = cloudCatalogOf(context.account);
  const kind = cloudMachineKindOf(box.type);
  const size = describeCloudMachineSize(box, catalog);
  const hoursRate = box.shapeId ? cloudHoursRate(kind, box.shapeId, catalog) : box.hoursRate;
  const free = hoursRate === 0;
  const hoursUse = box.shapeId && words ? describeCloudHoursUse(kind, box.shapeId, catalog, words) : null;
  const fullRate = hoursRate != null && words
    ? cloudRateText({ fullMilli: Math.round(hoursRate * 1000), adMilli: null }, null, words, "hour")
    : "";
  const ownerWord = shared ? "lane" : "chat";
  const borrowed = `the ${BRAND.CLOUD_NAME} computer this ${ownerWord} borrowed`;
  let specsLine: string;
  let body: string;
  let detailLine: string | null = null;
  if (onCloud) {
    let price = fullRate;
    if (free) price = hoursUse ?? fullRate;
    else if (fullRate) price = `${fullRate}${fullPriceMark}`;
    detailLine = secondComputerNote({ newComputer: false, fullPrice: !free && saysFullPrice });
    specsLine = [size, price].filter(Boolean).join(" · ");
    body = sentences(
      `${BRAND.NAME} wakes ${borrowed}${size ? ` (${size})` : ""}.`,
      !free && fullRate ? `It uses ${fullRate} while it runs.` : null,
      detailLine,
    );
  } else {
    const use = hoursUse ?? (box.hoursRate != null && words ? `Uses ${formatCloudHoursRate(box.hoursRate, words)} while awake.` : "");
    specsLine = [size, use].filter(Boolean).join(". ");
    body = `${BRAND.NAME} wakes ${borrowed}${specsLine ? ` (${specsLine})` : ""}.`;
  }
  if (shared) body = sentences(body, LANE_SHARED_NOTE);
  return {
    action: "spend",
    title: `Wake this ${ownerWord}'s ${borrowedComputerNoun("linux")}`,
    question: `Wake this ${ownerWord}'s ${borrowedComputerNoun("linux")}?`,
    body,
    confirm: "Wake it",
    ...(free ? { usesHours: false as const } : {}),
    personPlace: RUNNER_PERSON_PLACE,
    laneStart: { os: "linux", instanceId: box.instanceId, projectOrigin, specsLine, detailLine, account: context.account, macOffered: Boolean(cloudMacOfferOf(context.account)), why: context.why, runs: context.runs },
  };
}

/** Where the work happens, as the end of "for this chat to run tools on". */
const whileLocal = (onCloud: boolean): string => (onCloud ? "" : " while the agent stays local");

/** Starts a new cloud Mac for this chat (or lane), at the account's offer. */
export function startMacRunnerCard(offer: MacOffer, context: CardContext): CloudRunnerCard {
  const { onCloud, projectOrigin, shared = false } = context;
  const { words, ads, saysFullPrice, fullPriceMark } = pricesFor(context);
  const rate = words ? cloudMacRateText(offer, words, ads) : null;
  const ownerWord = shared ? "lane" : "chat";
  const detailLine = onCloud
    ? secondComputerNote({ newComputer: true, fullPrice: saysFullPrice, keeps: offer.keeps })
    : offer.keeps || null;
  return {
    action: "spend",
    title: `Borrow a ${CLOUD_MAC_NAME} for this ${ownerWord}`,
    question: `Borrow a ${CLOUD_MAC_NAME} for this ${ownerWord}?`,
    body: sentences(
      `${BRAND.NAME} starts a private ${CLOUD_MAC_NAME} (${macSize(offer)}) for this ${ownerWord} to run tools on${whileLocal(onCloud)}. It uses ${rate ?? "credits"} while it runs.`,
      shared ? LANE_SHARED_NOTE : null,
      detailLine,
    ),
    confirm: "Start the Mac",
    newMachine: true,
    macStart: true,
    personPlace: RUNNER_PERSON_PLACE,
    laneStart: { os: "mac", projectOrigin, specsLine: `${macSize(offer)}${rate ? ` · ${rate}${fullPriceMark}` : ""}`, detailLine, account: context.account, macOffered: true },
  };
}

/** Starts a new Linux computer for this chat (or lane). `usesHours: false` when the size costs nothing. */
export function startLinuxRunnerCard(tier: CloudTier, context: CardContext): CloudRunnerCard {
  const { onCloud, projectOrigin, shared = false } = context;
  const { words, saysFullPrice, fullPriceMark } = pricesFor(context);
  const free = tier.multiplierMilli === 0;
  const computer = cloudSizeNoun(tier);
  const shape = cloudShapeFor({ cpu: tier.cpu, memoryGb: tier.memoryGb });
  const hoursUse = shape && words
    ? describeCloudHoursUse(tier.type === "vm" ? "vm" : "box", shape.id, cloudCatalogOf(context.account), words)
    : null;
  // On a cloud computer a size that costs something names its full rate, not the hours it uses.
  const fullRate = onCloud && !free && words ? cloudRateText(cloudTierRatePair(tier), null, words, "hour") : null;
  const detailLine = onCloud ? secondComputerNote({ newComputer: true, fullPrice: !free && saysFullPrice }) : null;
  const ownerWord = shared ? "lane" : "chat";
  return {
    action: "spend",
    title: `Borrow a ${BRAND.CLOUD_NAME} computer for this ${ownerWord}`,
    question: `Borrow a ${isCloudTierId(tier.id) ? tier.label : CLOUD_KIND_LABELS[tier.type]} ${BRAND.CLOUD_NAME} computer for this ${ownerWord}?`,
    body: sentences(
      `${BRAND.NAME} starts a private ${computer} for this ${ownerWord} to run tools on${whileLocal(onCloud)}.`,
      shared ? LANE_SHARED_NOTE : null,
      fullRate ? `It uses ${fullRate} while it runs.` : hoursUse,
      detailLine,
    ),
    confirm: "Start it",
    newMachine: true,
    ...(free ? { usesHours: false as const } : {}),
    personPlace: RUNNER_PERSON_PLACE,
    laneStart: {
      os: "linux",
      projectOrigin,
      specsLine: fullRate ? `${computer} · ${fullRate}${fullPriceMark}` : sentences(`${computer}.`, hoursUse),
      detailLine,
      account: context.account,
      macOffered: Boolean(cloudMacOfferOf(context.account)),
      why: context.why,
      runs: context.runs,
    },
  };
}

/** The delete question for borrowed runners: says who shares them when a lane owns them. */
export function deleteRunnerCard(input: {
  os: CloudComputerOs | null;
  count: number;
  shared?: boolean;
  onCloud: boolean;
  madeByThisChat?: boolean;
}): CloudRunnerCard {
  const { os, count, shared = false, onCloud, madeByThisChat = false } = input;
  const one = count === 1 && os ? borrowedComputerNoun(os) : null;
  const ownerWord = shared ? "lane" : "chat";
  const own = `this ${ownerWord}'s ${one ?? `${count} borrowed computers`}`;
  const laneImpact = shared
    ? `Every chat and agent in this lane shares ${one ? "it" : "them"}, so deleting ${one ? "it" : "them"} stops their work there.`
    : null;
  return {
    action: "delete",
    title: `Delete ${own}`,
    question: `Delete ${own}?`,
    body: sentences(
      `Anything saved only on ${one ? "it" : "them"} is gone. ${one ? "It stops and uses" : "They stop and use"} no more credits.`,
      `This ${ownerWord} and ${onCloud ? "its own computer" : "the code on its machine"} stay.`,
      laneImpact,
    ),
    confirm: one ? `Delete ${one}` : "Delete borrowed computers",
    madeByThisChat,
    personPlace: RUNNER_PERSON_PLACE,
  };
}
