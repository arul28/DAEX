// The composer's DAEX Cloud chip: one segmented pill matching `@model`.
//
//   [ ☁ DAEX Cloud │ Linux │ Standard │ Medium ]
//   [ ☁ DAEX Cloud │ Linux │ Full │ 8 CPU · 32 GB ]
//   [ ☁ DAEX Cloud │ Mac ]
//
// Tab walks OS → kind → size. Mac has one fixed specification.
// The data-composer-chip-text attribute holds the canonical `@cloud:` token (`@cloud:linux`,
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
  cloudMentionKind,
  cloudMentionOsLabel,
  cloudMentionSizeLabel,
  formatCloudMentionToken,
  normalizeCloudMention,
  type CloudMention,
  type CloudMentionOs,
  type CloudMentionSize,
} from "../../../shared/cloudMentions";
import { CLOUD_KIND_LABELS, cloudSizeKinds, cloudTiers, isCloudTierId, type CloudTier } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";

export type CloudChipSegment = "os" | "kind" | "size";

export type CloudChipOption = {
  value: string;
  label: string;
  detail?: string;
  disabled?: boolean;
};

export type ComposerCloudInfo = {
  macAvailable: boolean;
  macDetail: string | null;
  tiers: CloudTier[];
  rates: Partial<Record<CloudTier["id"], string>>;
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
  const tiers = cloudTiers(catalog);
  const macOffer = cloudMacOfferOf(account ?? null);
  const ads = cloudAdsViewOf(account ?? null);
  const words = cloudUnitWords(account ?? null);
  // A chat on a cloud computer pays the full price for one it borrows: its ads cover its own.
  const fullPriceFirst = hostCloudOs ? false : undefined;
  const rates: ComposerCloudInfo["rates"] = {};
  const sizeDetails: ComposerCloudInfo["sizeDetails"] = {};
  for (const tier of tiers) {
    const rate = cloudRateText(cloudTierRatePair(tier), ads, words, "hour", fullPriceFirst);
    rates[tier.id] = rate;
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
    rates,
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
  const segments: CloudChipSegment[] = [];
  if (info.macAvailable && info.hostCloudOs !== "mac") segments.push("os");
  if (info.tiers.length) segments.push("kind", "size");
  return segments;
}

export function cloudChipValue(mention: CloudMention, segment: CloudChipSegment) {
  if (segment === "os") return mention.os;
  return segment === "kind" ? cloudMentionKind(mention.size) : mention.size;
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
      options.push({ value: "linux", label: "Linux", detail: "Standard or Full · choose a size" });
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
  const kinds = cloudSizeKinds(info.tiers);
  if (segment === "kind") {
    return kinds.map(({ type, label }) => ({
      value: type, label,
      detail: type === "vm" ? "Includes Docker and Android" : "Agents, builds and tests",
    }));
  }
  const type = cloudMentionKind(currentMention?.size ?? null);
  return info.tiers.filter(tier => !type || tier.type === type).map(tier => ({
    value: tier.id,
    label: (type ? "" : CLOUD_KIND_LABELS[tier.type] + " · ") + cloudMentionSizeLabel(tier.id),
    detail: isCloudTierId(tier.id) ? info.sizeDetails[tier.id] : info.rates[tier.id],
  }));
}

/** Pick the smallest offered size unless the draft already specified one. */
export function initialCloudMention(info: ComposerCloudInfo): CloudMention {
  if (info.hostCloudOs === "linux" && info.macAvailable) return { os: "mac", size: null };
  return { os: "linux", size: info.tiers[0]?.id ?? "small" };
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
  function part(segment: CloudChipSegment, text: string) {
    const node = document.createElement("span");
    node.textContent = text;
    node.className = SEGMENT_STATIC_CLASS;
    if (editableSegments.includes(segment)) {
      node.dataset.cloudSegment = segment;
      node.tabIndex = 0;
      node.setAttribute("role", "button");
      node.setAttribute("aria-label", `${BRAND.CLOUD_NAME} ${segment === "os" ? "OS" : segment}: ${text}`);
      node.className = activeSegment === segment ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS;
    }
    chip.appendChild(node);
  }
  const os = cloudMentionOsLabel(normalized.os);
  part("os", sameOs ? `${os} · this computer` : macUnavailable ? `${os} · unavailable` : os);
  if (normalized.os === "linux" && !sameOs) {
    const kind = cloudMentionKind(normalized.size);
    part("kind", kind ? CLOUD_KIND_LABELS[kind] : "Choose type");
    part("size", cloudMentionSizeLabel(normalized.size));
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
  const kind = cloudMentionKind(normalized.size);
  return [BRAND.CLOUD_NAME, "Linux", kind && CLOUD_KIND_LABELS[kind], cloudMentionSizeLabel(normalized.size), sizeDetail].filter(Boolean).join(" · ");
}

export function setCloudChipActiveSegment(chip: HTMLElement, activeSegment: CloudChipSegment | null): void {
  chip.querySelectorAll<HTMLElement>("[data-cloud-segment]").forEach((segmentNode) => {
    const seg = segmentNode.dataset.cloudSegment as CloudChipSegment | undefined;
    segmentNode.className = seg && seg === activeSegment ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS;
  });
}

/** A kind switch stays on the selected size when possible. Mac has no Linux size. */
export function applyCloudMentionSegment(
  mention: CloudMention,
  segment: CloudChipSegment,
  value: string,
  info: ComposerCloudInfo,
): CloudMention {
  if (segment === "os" && value === "mac") return { os: "mac", size: null };
  if (segment === "size") return normalizeCloudMention({ os: "linux", size: value });
  const sizes = info.tiers.filter(tier => segment === "os" || tier.type === value);
  const size = sizes.find(tier => tier.id === mention.size) ?? sizes[0];
  return size ? { os: "linux", size: size.id } : mention;
}
