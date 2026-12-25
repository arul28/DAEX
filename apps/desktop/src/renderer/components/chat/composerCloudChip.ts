// The composer's DAEX Cloud chip: one segmented pill matching `@model`.
//
//   [ ☁ DAEX Cloud │ Linux │ Auto ]
//   [ ☁ DAEX Cloud │ Linux │ Medium ]
//   [ ☁ DAEX Cloud │ Mac ]
//
// The name part is fixed with the cloud mark. OS and Size are editable in
// place: Tab walks OS → Size → out of the chip (switching OS to Mac collapses
// Size since Cloud Mac has a single fixed spec). `data-composer-chip-text`
// always holds the canonical `@cloud:` token (`@cloud:linux`,
// `@cloud:linux?size=medium`, `@cloud:mac`), so serialization, copy, paste,
// drafts, and send need nothing special.

import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Cloud } from "@phosphor-icons/react";
import { cloudCatalogOf, type CloudAccountState } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { cloudAdsViewOf, cloudRateText, cloudTierRatePair } from "../../../shared/cloudAdPriceWords";
import { canBorrowCloudRunnerOs, cloudMacOfferOf, cloudMacRatePair, cloudMacShapeText } from "../../../shared/cloudMac";
import {
  cloudMentionOsLabel,
  cloudMentionSizeLabel,
  formatCloudMentionToken,
  normalizeCloudMention,
  type CloudMention,
  type CloudMentionOs,
  type CloudMentionSize,
} from "../../../shared/cloudMentions";
import { CLOUD_TIER_IDS, cloudTiers, isCloudTierId, type CloudTier, type CloudTierId } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";

export type CloudChipSegment = "os" | "size";

export type CloudChipOption = {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
};

type ComposerCloudTier = CloudTier & { id: CloudTierId };

export type ComposerCloudInfo = {
  macAvailable: boolean;
  macDetail: string | null;
  /** The offered sizes a mention can name: the ones with a tier. */
  tiers: ComposerCloudTier[];
  sizeDetails: Partial<Record<CloudMentionSize, string>>;
  /** When this chat already runs on a DAEX Cloud computer, its OS (same OS cannot be borrowed). */
  hostCloudOs?: CloudMentionOs | null;
};

// Theme-safe semantic classes so the chip stays legible on both dark and light themes.
export const COMPOSER_CLOUD_CHIP_CLASS =
  "mx-0.5 inline-flex max-w-[24rem] translate-y-px items-center overflow-hidden rounded border border-sky-500/35 bg-sky-500/12 font-sans text-[length:calc(var(--chat-font-size)*11/14)] leading-4 text-fg align-baseline";
const COMPOSER_CLOUD_CHIP_UNAVAILABLE_CLASS =
  "mx-0.5 inline-flex max-w-[24rem] translate-y-px items-center overflow-hidden rounded border border-amber-500/45 bg-amber-500/12 font-sans text-[length:calc(var(--chat-font-size)*11/14)] leading-4 text-fg align-baseline";
const NAME_CLASS = "flex min-w-0 items-center gap-1 px-1 py-px";
const SEGMENT_CLASS = "shrink-0 cursor-pointer border-l border-sky-500/25 px-1 py-px text-fg/80 hover:bg-sky-500/15";
const SEGMENT_ACTIVE_CLASS = "shrink-0 cursor-pointer border-l border-sky-500/25 px-1 py-px bg-sky-500/25 text-fg font-medium";
const SEGMENT_STATIC_CLASS = "shrink-0 border-l border-sky-500/25 px-1 py-px text-muted-fg";
const MARK_CLASS = "inline-flex shrink-0 items-center text-sky-400 [&_svg]:block";
const MARK_UNAVAILABLE_CLASS = "inline-flex shrink-0 items-center text-amber-400 [&_svg]:block";

function markHtml(node: ReactElement): string {
  try {
    return renderToStaticMarkup(node);
  } catch {
    return "";
  }
}

const CLOUD_MARK_HTML = markHtml(createElement(Cloud, { size: 12, weight: "duotone" }));

/** Summarize the account's DAEX Cloud catalog for the `@DAEX Cloud` chip popovers. */
export function composerCloudInfo(
  account: CloudAccountState | null | undefined,
  hostCloudOs: CloudMentionOs | null = null,
): ComposerCloudInfo {
  const catalog = cloudCatalogOf(account ?? null);
  // A mention's text names a size by its tier (`cloudMentions.ts`), which every app that shows it reads: the sizes with none are left out.
  const tiers = cloudTiers(catalog).filter((tier): tier is ComposerCloudTier => isCloudTierId(tier.id));
  const macOffer = cloudMacOfferOf(account ?? null);
  const ads = cloudAdsViewOf(account ?? null);
  const words = cloudUnitWords(account ?? null);
  // A chat on a cloud computer pays the full price for one it borrows: its ads cover its own.
  const fullPriceFirst = hostCloudOs ? false : undefined;
  const sizeDetails: Partial<Record<CloudMentionSize, string>> = {
    auto: "Agent picks for the task",
  };
  for (const tier of tiers) {
    const rate = cloudRateText(cloudTierRatePair(tier), ads, words, "hour", fullPriceFirst);
    const kind = tier.type === "vm" ? " · Docker/Android" : "";
    sizeDetails[tier.id] = `${tier.cpu} CPU · ${tier.memoryGb} GB${kind}${rate ? ` · ${rate}` : ""}`;
  }
  const macDetail = macOffer
    ? [
      cloudMacShapeText(macOffer),
      cloudRateText(cloudMacRatePair(macOffer), ads, words, "minute", fullPriceFirst),
    ].filter(Boolean).join(" · ")
    : null;
  return {
    macAvailable: macOffer != null,
    macDetail,
    tiers,
    sizeDetails,
    hostCloudOs,
  };
}

function isSameHostCloudOs(os: CloudMentionOs, info: ComposerCloudInfo): boolean {
  return !canBorrowCloudRunnerOs(os, info.hostCloudOs ?? null);
}

/** Segments editable on this chip, in Tab order. Mac has one fixed spec, so no Size segment. */
export function cloudChipSegments(mention: CloudMention, info: ComposerCloudInfo): CloudChipSegment[] {
  const normalized = normalizeCloudMention(mention);
  if (normalized.os === "mac") {
    // On a cloud Linux host, Mac is the only borrowable OS (no switch to Linux).
    if (info.hostCloudOs === "linux") return [];
    return ["os"];
  }
  if (info.hostCloudOs === "linux") {
    // Same OS as the host computer: only offer switching to Mac when available.
    return info.macAvailable ? ["os"] : [];
  }
  if (info.hostCloudOs === "mac") {
    // On a cloud Mac host, Linux is the only borrowable OS (size still editable).
    return ["size"];
  }
  return info.macAvailable ? ["os", "size"] : ["size"];
}

/** Choices shown in the popover for one segment of a `@DAEX Cloud` chip. */
export function cloudChipOptions(
  segment: CloudChipSegment,
  info: ComposerCloudInfo,
  currentMention?: CloudMention | null,
): CloudChipOption[] {
  if (segment === "os") {
    const options: CloudChipOption[] = [];
    if (info.hostCloudOs === "linux") {
      if (currentMention?.os === "linux") {
        options.push({
          value: "linux",
          label: "Linux",
          detail: "This chat already runs on Linux",
          disabled: true,
        });
      }
    } else {
      options.push({ value: "linux", label: "Linux", detail: "Small to X-Large · Electron, Docker, Android" });
    }
    if (info.hostCloudOs === "mac") {
      if (currentMention?.os === "mac") {
        options.push({
          value: "mac",
          label: "Mac",
          detail: "This chat already runs on a Mac",
          disabled: true,
        });
      }
    } else if (info.macAvailable) {
      options.push({ value: "mac", label: "Mac", detail: info.macDetail ?? "macOS · Xcode & iOS" });
    } else if (currentMention?.os === "mac") {
      options.push({
        value: "mac",
        label: "Mac",
        detail: "Not available on this account",
        disabled: true,
      });
    }
    return options;
  }
  const tierIds = info.tiers.length > 0 ? info.tiers.map((tier) => tier.id) : CLOUD_TIER_IDS;
  const options: CloudChipOption[] = [
    { value: "auto", label: "Auto", detail: info.sizeDetails.auto ?? "Agent picks for the task" },
  ];
  for (const id of tierIds) {
    options.push({
      value: id,
      label: cloudMentionSizeLabel(id),
      detail: info.sizeDetails[id],
    });
  }
  return options;
}

/** Default mention when picking `DAEX Cloud` from the `@` menu. */
export function initialCloudMention(info?: Pick<ComposerCloudInfo, "hostCloudOs" | "macAvailable"> | null): CloudMention {
  if (info?.hostCloudOs === "linux" && info.macAvailable) return { os: "mac", size: null };
  return { os: "linux", size: "auto" };
}

/** Build a segmented DAEX Cloud chip DOM node for the rich composer. */
export function createCloudChipNode(mention: CloudMention, info: ComposerCloudInfo): HTMLElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.composerChip = "cloud";
  chip.className = COMPOSER_CLOUD_CHIP_CLASS;
  renderCloudChip(chip, mention, info, null);
  return chip;
}

/** Redraw a DAEX Cloud chip in place for a new mention or active segment. */
export function renderCloudChip(
  chip: HTMLElement,
  mention: CloudMention,
  info: ComposerCloudInfo,
  activeSegment: CloudChipSegment | null,
): void {
  const normalized = normalizeCloudMention(mention);
  const macUnavailable = normalized.os === "mac" && !info.macAvailable;
  const sameOs = isSameHostCloudOs(normalized.os, info);
  const unavailable = macUnavailable || sameOs;
  const token = formatCloudMentionToken(normalized);
  chip.dataset.composerChipText = token;
  chip.dataset.cloudOs = normalized.os;
  if (unavailable) chip.dataset.cloudUnavailable = "true";
  else delete chip.dataset.cloudUnavailable;
  chip.className = unavailable ? COMPOSER_CLOUD_CHIP_UNAVAILABLE_CLASS : COMPOSER_CLOUD_CHIP_CLASS;
  chip.title = cloudChipHoverTitle(normalized, info);
  chip.replaceChildren();

  const name = document.createElement("span");
  name.className = NAME_CLASS;
  if (CLOUD_MARK_HTML) {
    const mark = document.createElement("span");
    mark.className = unavailable ? MARK_UNAVAILABLE_CLASS : MARK_CLASS;
    mark.setAttribute("aria-hidden", "true");
    mark.innerHTML = CLOUD_MARK_HTML;
    name.appendChild(mark);
  }
  const label = document.createElement("span");
  label.dataset.composerChipLabel = "true";
  label.className = "truncate";
  label.textContent = BRAND.CLOUD_NAME;
  name.append(label);
  chip.appendChild(name);

  const editableSegments = cloudChipSegments(normalized, info);
  const osEditable = editableSegments.includes("os");
  // Always show OS segment so the chip clearly communicates Linux vs Mac,
  // clickable only when another OS is actually available to switch to.
  const osPart = document.createElement("span");
  if (osEditable) {
    osPart.dataset.cloudSegment = "os";
    osPart.tabIndex = 0;
    osPart.setAttribute("role", "button");
    osPart.setAttribute("aria-label", `${BRAND.CLOUD_NAME} OS: ${cloudMentionOsLabel(normalized.os)}`);
    osPart.className = activeSegment === "os" ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS;
  } else {
    osPart.className = SEGMENT_STATIC_CLASS;
  }
  osPart.textContent = sameOs
    ? `${cloudMentionOsLabel(normalized.os)} · this computer`
    : macUnavailable
      ? `${cloudMentionOsLabel(normalized.os)} · unavailable`
      : cloudMentionOsLabel(normalized.os);
  chip.appendChild(osPart);

  if (normalized.os === "linux" && !sameOs) {
    const sizePart = document.createElement("span");
    sizePart.dataset.cloudSegment = "size";
    sizePart.tabIndex = 0;
    sizePart.setAttribute("role", "button");
    sizePart.setAttribute("aria-label", `${BRAND.CLOUD_NAME} size: ${cloudMentionSizeLabel(normalized.size)}`);
    sizePart.className = activeSegment === "size" ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS;
    sizePart.textContent = cloudMentionSizeLabel(normalized.size);
    chip.appendChild(sizePart);
  }
}

export function cloudChipHoverTitle(mention: CloudMention, info: ComposerCloudInfo): string {
  const normalized = normalizeCloudMention(mention);
  if (isSameHostCloudOs(normalized.os, info)) {
    const other = normalized.os === "linux"
      ? (info.macAvailable ? "click to switch to Mac" : "run commands directly here")
      : "click to switch to Linux";
    return `${BRAND.CLOUD_NAME} · This chat already runs on ${cloudMentionOsLabel(normalized.os)} — ${other}`;
  }
  if (normalized.os === "mac") {
    return [
      BRAND.CLOUD_NAME,
      "Mac",
      info.macAvailable ? info.macDetail : "Not available on this account — click to switch to Linux",
    ].filter(Boolean).join(" · ");
  }
  const sizeDetail = normalized.size ? info.sizeDetails[normalized.size] : undefined;
  return [BRAND.CLOUD_NAME, "Linux", cloudMentionSizeLabel(normalized.size), sizeDetail].filter(Boolean).join(" · ");
}

export function setCloudChipActiveSegment(chip: HTMLElement, activeSegment: CloudChipSegment | null): void {
  chip.querySelectorAll<HTMLElement>("[data-cloud-segment]").forEach((segmentNode) => {
    const seg = segmentNode.dataset.cloudSegment as CloudChipSegment | undefined;
    segmentNode.className = seg && seg === activeSegment ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS;
  });
}

/** Update one segment of a cloud mention cleanly (Mac drops Linux size; Linux defaults to Auto). */
export function applyCloudMentionSegment(
  mention: CloudMention,
  segment: CloudChipSegment,
  value: string,
): CloudMention {
  if (segment === "os") {
    const nextOs: CloudMentionOs = value === "mac" ? "mac" : "linux";
    return normalizeCloudMention({ os: nextOs, size: nextOs === "mac" ? null : (mention.size ?? "auto") });
  }
  return normalizeCloudMention({ os: "linux", size: value });
}
