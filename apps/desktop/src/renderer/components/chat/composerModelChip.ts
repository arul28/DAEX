// The composer's model chip: one compact pill with up to three editable segments.
//
//   [ <maker logo> Claude Opus 4.7 │ arul │ High │ <permission icon> ]
//
// The name part carries the maker's logo. The payer (source/account/key or
// cross-machine badge), thinking level, and permission mode are editable
// segments: clicking or Tabbing walks payer → thinking → permission → out of
// the chip. The chip's `data-composer-chip-text` is always the canonical
// `@model:` token, so serialization, copy, and send need nothing special.
//
// Solo redundant labels (like "Google" on solo Antigravity or "Claude" repeated
// beside Claude Code) are omitted unless multiple payers exist. Full account
// email, source, harness, and machine availability live in the hover tooltip
// (respecting streamer/privacy mode).

import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  formatModelMentionToken,
  modelMentionHarnessLabel,
  modelMentionSubtitle,
  parseModelMentions,
  type ComposerModelSuggestion as ModelSuggestion,
  type ModelMention,
  type ParsedModelMention,
} from "../../../shared/modelMentions";
import { chipFromModelMention } from "../../../shared/chips";
import {
  decodeMentionConnection,
  decodeMentionModelRef,
  encodeMentionConnection,
  encodeMentionModelRef,
  isBoundMentionConnection,
  isMentionConnection,
  isMentionModelRef,
  mentionLaunchFields,
} from "../../../shared/mentionConnection";
import { isOpenCodeConnectionModel } from "../../../shared/connectionRoute";
import { isConnectionHarness } from "../../../shared/connectionPreferences";
import { directConnectionReason } from "../../../shared/connectionCompatibility";
import { isFreeModel } from "../../../shared/freeModels";
import {
  openCodeConsoleModelSource,
  OPENCODE_API_CONNECTION_PROVIDER_PREFIX,
  validConnectionModel,
} from "../../../shared/apiConnections";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "../../../shared/opencodeProviders";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { modelPermissionLabel, defaultModelPermission, resolveModelPermissionValue } from "../../../shared/modelPermissions";
import {
  MODEL_REGISTRY,
  getModelById,
  resolveProviderGroupForModel,
  selectSupportedReasoningEffort,
  usesCodexNamedEffortLabels,
  type ModelDescriptor,
  type ProviderFamily,
} from "../../../shared/modelRegistry";
import {
  apiConnectionModelRows,
  connectionHarnessFamily,
  consoleModelRows,
  pickerModelId,
  pickerRowBlock,
  withPickerConnection,
  type ModelPickerConnections,
  type PickerConnection,
  type PickerModelRow,
} from "../shared/ModelPicker/pickerConnections";
import { connectionModelOptions } from "../../lib/connectionModelLabel";
import type { AuthStatus } from "../shared/ModelPicker/ModelPickerRail";
import { subProviderKey, subProviderLabel } from "../shared/ModelPicker/modelFacts";
import { ensureRuntimeCatalogDescriptors, resolveModelDescriptorWithRuntimeCatalog } from "../shared/ModelPicker/modelCatalog";
import {
  reasoningEffortTierLabel,
  reasoningEffortToneColor,
} from "../shared/ModelPicker/ReasoningEffortPicker";
import { ModelRowLogo } from "../shared/ProviderLogos";
import {
  PermissionModeGlyph,
  type PermissionModeIconKind,
  type PermissionModeTone,
} from "../shared/PermissionModePicker";
import { modelPermissionChipOptions, permissionToneTextClass } from "../shared/permissionModePickerOptions";
import {
  formatCrossMachineBadge,
  formatCrossMachineTooltip,
  type CrossMachineAvailability,
  type CrossMachineTarget,
} from "../../hooks/useCrossMachineModelAvailability";
import type { ModelChipPayerOption } from "./ModelChipPayerMenu";
import { cn } from "../ui/cn";

export type ModelSuggestionAvailability = "ready" | "other-machine" | "not-signed-in";

export type ComposerModelSuggestion = ModelSuggestion & {
  /** Display and search only. The token carries the stable choice in modelId. */
  connectionLabel?: string;
  maskedKeyTail?: string;
  searchModelId?: string;
  /** Structured connection/source metadata for grouping & inline dropdowns. */
  sourceId?: string;
  sourceLabel?: string;
  sourceKind?: "account" | "key" | "api" | "free" | "other";
  /** True when this option is the harness's preferred/default connection. */
  isPreferred?: boolean;
  /** Availability on the current computer: ready here, on other machine(s), or sign-in needed. */
  availability?: ModelSuggestionAvailability;
  /** Other connected DAEX machines that have this provider (for cross-machine rows). */
  otherMachines?: readonly CrossMachineTarget[];
};

export type GroupedComposerModelSource = {
  sourceId: string;
  sourceLabel: string;
  sourceKind: NonNullable<ComposerModelSuggestion["sourceKind"]>;
  options: ComposerModelSuggestion[];
};

export type GroupedComposerModelRow = {
  /** Stable identity for (Model × Harness). */
  groupKey: string;
  canonicalModelId: string;
  harness: string;
  title: string;
  provider: string;
  modelFamily: string;
  cliCommand?: string;
  providerModelId?: string;
  openCodeProviderId?: string;
  availability: ModelSuggestionAvailability;
  otherMachines?: readonly CrossMachineTarget[];
  sources: GroupedComposerModelSource[];
  defaultOption: ComposerModelSuggestion;
  allOptions: ComposerModelSuggestion[];
};

export type ModelChipSegment = "payer" | "effort" | "perm";

export type ModelChipOption = {
  value: string;
  label: string;
  /** Footer tone/glyph for a permission option. Absent for thinking options. */
  tone?: PermissionModeTone;
  icon?: PermissionModeIconKind;
};

/** What the chip needs to know about its model. Null when the catalog lacks it. */
export type ComposerModelInfo = {
  title: string;
  /** "Harness · route", e.g. "OpenCode · OpenCode Go". */
  subtitle: string;
  /** Chat runtime provider: claude, codex, opencode, grok, … */
  provider: string;
  /** The harness's display label (Claude Code, OpenCode, …) for the hover title. */
  harness: string;
  /** Canonical underlying model id (never an opaque pick.* token). */
  canonicalModelId: string;
  /** A distinct sub-provider route, or null when the route repeats the harness. */
  routeKey: string | null;
  routeLabel: string | null;
  connectionLabel?: string;
  sourceId?: string;
  sourceLabel?: string;
  sourceKind?: ComposerModelSuggestion["sourceKind"];
  maskedKeyTail?: string;
  availability?: ModelSuggestionAvailability;
  otherMachines?: readonly CrossMachineTarget[];
  /** Compact text displayed inside the chip's payer segment (null when omitted). */
  payerChipLabel?: string | null;
  /** Whether clicking/Tabbing the payer segment opens a connection switcher. */
  payerEditable?: boolean;
  /** Note shown in the payer popover when re-binding a cross-machine or foreign chip. */
  crossMachineNote?: string | null;
  reasoningTiers: string[];
  // Descriptor fields the maker logo needs to pick its mark.
  modelFamily: string;
  cliCommand?: string;
  providerModelId?: string;
  openCodeProviderId?: string;
};

export const COMPOSER_MODEL_CHIP_CLASS =
  "mx-0.5 inline-flex max-w-[min(26rem,100%)] translate-y-px items-center overflow-hidden whitespace-nowrap rounded border border-amber-300/25 bg-amber-500/10 font-sans text-[length:calc(var(--chat-font-size)*11/14)] leading-4 text-amber-50/90 align-baseline";
const NAME_CLASS = "flex min-w-0 items-center gap-1 whitespace-nowrap px-1 py-px";
const SEGMENT_CLASS = "shrink-0 cursor-pointer border-l border-amber-300/20 px-1 py-px text-amber-100/70 hover:bg-amber-400/15";
const SEGMENT_STATIC_CLASS = "shrink-0 border-l border-amber-300/20 px-1 py-px text-amber-100/70";
const SEGMENT_ACTIVE_CLASS = "shrink-0 cursor-pointer border-l border-amber-300/20 px-1 py-px bg-amber-400/30 text-amber-50";
const LOGO_CLASSES = "ade-model-chip-logo inline-flex shrink-0 items-center gap-0.5 [&_img]:block [&_svg]:block";

/** Labels that merely echo a solo native sign-in source and carry no distinct account handle. */
const GENERIC_SOLO_ACCOUNT_LABELS = new Set([
  "google",
  "github",
  "claude",
  "chatgpt",
  "account",
  "signed in",
]);

/**
 * Stable grouping key for one `(Model × Harness)` row.
 * For OpenCode, API connection routes carry opaque per-connection prefixes
 * (`opencode/daex-<connId>/...`), so normalize by display title (or decoded
 * upstream model slug) to collapse multiple connections for the same model
 * into a single grouped row with inline dropdowns.
 */
export function modelGroupKey(harness: string, canonicalModelId: string, title?: string): string {
  if (harness === "opencode") {
    const trimmedTitle = title?.trim().toLowerCase();
    if (trimmedTitle) return `opencode::title:${trimmedTitle}`;
    const decoded = decodeOpenCodeRegistryId(canonicalModelId);
    if (decoded) {
      const slug = decoded.openCodeModelId.split("/").pop()?.trim().toLowerCase();
      if (slug) return `opencode::slug:${slug}`;
    }
  }
  return `${harness}::${canonicalModelId}`;
}

/** Resolve maker-first logo props so Copilot rows (e.g. Claude Sonnet 4.5 on Copilot)
 * display the model maker's logo consistently with Claude Code / OpenCode rows. */
export function modelMakerLogoProps(input: {
  modelFamily: string;
  cliCommand?: string;
  modelId?: string;
  providerModelId?: string;
  openCodeProviderId?: string;
  title?: string;
}): {
  modelFamily: string;
  cliCommand?: string;
  modelId?: string;
  providerModelId?: string;
  openCodeProviderId?: string;
} {
  if (input.modelFamily.trim().toLowerCase() === "github-copilot") {
    const hint = `${input.providerModelId ?? ""} ${input.modelId ?? ""} ${input.title ?? ""}`.toLowerCase();
    if (/\bclaude\b/.test(hint)) {
      return { modelFamily: "anthropic", providerModelId: input.providerModelId };
    }
    if (/\b(gpt|o[134]|codex)\b/.test(hint)) {
      return { modelFamily: "openai", providerModelId: input.providerModelId };
    }
    if (/\bgemini\b/.test(hint)) {
      return { modelFamily: "google", providerModelId: input.providerModelId };
    }
    if (/\bgrok\b/.test(hint)) {
      return { modelFamily: "xai", providerModelId: input.providerModelId };
    }
  }
  return {
    modelFamily: input.modelFamily,
    cliCommand: input.cliCommand,
    modelId: input.modelId,
    providerModelId: input.providerModelId,
    openCodeProviderId: input.openCodeProviderId,
  };
}

export function suggestionCanonicalModelId(row: ComposerModelSuggestion): string {
  return row.searchModelId ?? row.modelId;
}

/** Short, streamer-safe handle for an account email or API key name. */
export function shortPayerHandle(
  label: string | undefined,
  privateMode: boolean,
  sourceKind?: ComposerModelSuggestion["sourceKind"],
): string | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  const looksLikeEmail = trimmed.includes("@");
  if (privateMode && (looksLikeEmail || sourceKind === "account")) {
    // Keep anonymized labels like "Account 1" intact; hide raw emails.
    return /^Account\s+\d+$/i.test(trimmed) ? trimmed : "Account";
  }
  if (looksLikeEmail) {
    const localPart = trimmed.slice(0, trimmed.indexOf("@")).trim();
    if (localPart) return localPart.length > 18 ? `${localPart.slice(0, 17)}…` : localPart;
  }
  return trimmed.length > 20 ? `${trimmed.slice(0, 19)}…` : trimmed;
}

/** Full display label for tooltips and dropdowns, respecting streamer mode. */
export function displayPayerLabel(
  label: string | undefined,
  privateMode: boolean,
  sourceKind?: ComposerModelSuggestion["sourceKind"],
): string | null {
  const trimmed = label?.trim();
  if (!trimmed) return null;
  if (privateMode && (trimmed.includes("@") || sourceKind === "account")) {
    return /^Account\s+\d+$/i.test(trimmed) ? trimmed : "Account";
  }
  return trimmed;
}

/** True when a single account label just echoes the solo provider (e.g. "Google" on Antigravity). */
export function isRedundantSoloAccountLabel(
  row: Pick<ComposerModelSuggestion, "connectionLabel" | "sourceLabel" | "sourceKind" | "provider">,
  optionCount: number,
  sourceCount: number,
): boolean {
  if (optionCount > 1 || sourceCount > 1) return false;
  if (row.sourceKind !== "account") return false;
  const label = row.connectionLabel?.trim().toLowerCase() ?? "";
  if (!label) return true;
  if (GENERIC_SOLO_ACCOUNT_LABELS.has(label)) return true;
  const source = row.sourceLabel?.trim().toLowerCase() ?? "";
  const harness = row.provider ? modelMentionHarnessLabel(row.provider).toLowerCase() : "";
  return label === source || label === harness;
}

/** Compact label for the chip's payer segment (null when omitted as redundant solo). */
export function compactChipPayerLabel(
  info: Pick<
    ComposerModelInfo,
    | "availability"
    | "otherMachines"
    | "sourceKind"
    | "sourceLabel"
    | "connectionLabel"
    | "provider"
  >,
  options: { privateMode: boolean; multipleOptions: boolean },
): string | null {
  if (info.availability === "other-machine") {
    return formatCrossMachineBadge(info.otherMachines ?? []) ?? "Other machine";
  }
  if (info.availability === "not-signed-in") {
    return "Sign in";
  }
  const handle = shortPayerHandle(info.connectionLabel, options.privateMode, info.sourceKind);
  const redundantSolo = !options.multipleOptions && isRedundantSoloAccountLabel(
    {
      connectionLabel: info.connectionLabel,
      sourceLabel: info.sourceLabel,
      sourceKind: info.sourceKind,
      provider: info.provider,
    },
    1,
    1,
  );
  if (info.sourceKind === "key") {
    if (options.privateMode) return "API";
    const label = handle && !GENERIC_SOLO_ACCOUNT_LABELS.has(handle.toLowerCase())
      && !/api(\s+key)?$/i.test(handle)
      ? `${handle} · API`
      : "API";
    return label;
  }
  if (info.sourceKind === "api") {
    const source = info.sourceLabel?.trim();
    if (options.privateMode) {
      return source || "API";
    }
    // Prefer the user's connection/key name (e.g. "Work" / "Personal") so
    // multiple keys on the same source (e.g. OpenRouter) stay distinguishable
    // without truncating "OpenRouter · Work" to "OpenRout...".
    if (
      handle
      && !/api(\s+key)?$/i.test(handle)
      && (!source || handle.toLowerCase() !== `${source.toLowerCase()} key`)
    ) {
      return handle;
    }
    return source || handle || "API";
  }
  if (info.sourceKind === "account") {
    if (redundantSolo) return null;
    return handle ?? info.sourceLabel ?? null;
  }
  return options.multipleOptions ? (handle ?? info.sourceLabel ?? null) : null;
}

/** Availability badge for a suggestion option (shown on the right side of `@` / `@@` rows & popovers). */
export function suggestionBadge(
  row: Pick<ComposerModelSuggestion, "availability" | "otherMachines" | "sourceKind">,
): { text: string; tone: "api" | "machine" | "signin" } | null {
  if (row.availability === "other-machine") {
    const text = formatCrossMachineBadge(row.otherMachines ?? []) ?? "Other machine";
    return { text, tone: "machine" };
  }
  if (row.availability === "not-signed-in") {
    return { text: "Sign in", tone: "signin" };
  }
  if (row.sourceKind === "key" || row.sourceKind === "api") {
    return { text: "API", tone: "api" };
  }
  return null;
}

/** Collapse flat suggestions into 1 clean row per (Model × Harness). */
export function groupComposerModelSuggestions(
  suggestions: readonly ComposerModelSuggestion[],
): GroupedComposerModelRow[] {
  const byKey = new Map<string, ComposerModelSuggestion[]>();
  const keyOrder: string[] = [];
  for (const row of suggestions) {
    const harness = row.provider || "other";
    const canonical = suggestionCanonicalModelId(row);
    const key = modelGroupKey(harness, canonical, row.title);
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = [];
      byKey.set(key, bucket);
      keyOrder.push(key);
    }
    bucket.push(row);
  }

  const groups: GroupedComposerModelRow[] = [];
  for (const key of keyOrder) {
    const rawOptions = byKey.get(key)!;
    // If any ready option exists for this (Model × Harness), drop fallback other-machine/not-signed-in rows.
    const ready = rawOptions.filter((r) => (r.availability ?? "ready") === "ready");
    const options = ready.length > 0 ? ready : rawOptions;

    // Sort options so preferred/default leads, then accounts before keys before APIs.
    const kindRank = (kind: ComposerModelSuggestion["sourceKind"]) =>
      kind === "account" ? 0 : kind === "free" ? 1 : kind === "key" ? 2 : kind === "api" ? 3 : 4;
    const sorted = [...options].sort((a, b) => {
      if (Boolean(a.isPreferred) !== Boolean(b.isPreferred)) return a.isPreferred ? -1 : 1;
      const diff = kindRank(a.sourceKind) - kindRank(b.sourceKind);
      if (diff !== 0) return diff;
      return 0;
    });

    const sourceMap = new Map<string, GroupedComposerModelSource>();
    for (const opt of sorted) {
      const sourceId = opt.sourceId ?? (opt.sourceKind === "free" ? "free" : opt.provider ?? "default");
      const sourceLabel = opt.sourceLabel ?? opt.routeLabel ?? (opt.provider ? modelMentionHarnessLabel(opt.provider) : "Default");
      const sourceKind = opt.sourceKind ?? "other";
      let sourceGroup = sourceMap.get(sourceId);
      if (!sourceGroup) {
        sourceGroup = { sourceId, sourceLabel, sourceKind, options: [] };
        sourceMap.set(sourceId, sourceGroup);
      }
      sourceGroup.options.push(opt);
    }

    const sources = [...sourceMap.values()];
    const defaultOption = sorted[0]!;
    const harness = defaultOption.provider || "other";
    const canonicalModelId = suggestionCanonicalModelId(defaultOption);
    groups.push({
      groupKey: key,
      canonicalModelId,
      harness,
      title: defaultOption.title,
      provider: harness,
      modelFamily: defaultOption.modelFamily ?? "",
      cliCommand: defaultOption.cliCommand,
      providerModelId: defaultOption.providerModelId,
      openCodeProviderId: defaultOption.openCodeProviderId,
      availability: defaultOption.availability ?? "ready",
      otherMachines: defaultOption.otherMachines,
      sources,
      defaultOption,
      allOptions: sources.flatMap((s) => s.options),
    });
  }
  return groups;
}

/** Build the 2-level payer popover options for a chip's (Model × Harness). */
export function payerOptionsForModelGroup(
  suggestions: readonly ComposerModelSuggestion[],
  harness: string,
  canonicalModelId: string,
  privateMode: boolean,
  title?: string,
): ModelChipPayerOption[] {
  const targetKey = modelGroupKey(harness, canonicalModelId, title);
  const matching = suggestions.filter((row) =>
    (row.availability ?? "ready") === "ready"
    && modelGroupKey(row.provider || "other", suggestionCanonicalModelId(row), row.title) === targetKey,
  );
  if (!matching.length) return [];
  const grouped = groupComposerModelSuggestions(matching)[0];
  if (!grouped) return [];
  const out: ModelChipPayerOption[] = [];
  for (const source of grouped.sources) {
    for (const option of source.options) {
      const label = privateMode && (option.sourceKind === "key" || option.sourceKind === "api")
        ? source.sourceLabel
        : (displayPayerLabel(option.connectionLabel, privateMode, option.sourceKind)
          ?? source.sourceLabel);
      const badge = suggestionBadge(option);
      out.push({
        modelId: option.modelId,
        sourceId: source.sourceId,
        sourceLabel: source.sourceLabel,
        sourceKind: source.sourceKind,
        label,
        ...(option.maskedKeyTail && !privateMode ? { detail: option.maskedKeyTail } : {}),
        ...(badge ? { badge: badge.text } : {}),
      });
    }
  }
  return out;
}

/** Render a React mark to static markup so it can live inside the chip's DOM node. */
function markHtml(node: ReactElement): string {
  try {
    return renderToStaticMarkup(node);
  } catch {
    return "";
  }
}

function logoGroup(innerHtml: string): HTMLSpanElement {
  const group = document.createElement("span");
  group.className = LOGO_CLASSES;
  group.setAttribute("aria-hidden", "true");
  group.innerHTML = innerHtml;
  return group;
}

/** The maker mark for a chip. The harness/route marks live in the `@` menu only. */
export function modelChipMakerMark(info: ComposerModelInfo | null): string {
  if (!info) return "";
  const logoProps = modelMakerLogoProps({
    modelFamily: info.modelFamily,
    cliCommand: info.cliCommand,
    modelId: undefined,
    providerModelId: info.providerModelId,
    openCodeProviderId: info.openCodeProviderId,
    title: info.title,
  });
  return markHtml(createElement(ModelRowLogo, {
    ...logoProps,
    size: 12,
  }));
}

export function modelChipOptions(
  segment: ModelChipSegment,
  info: ComposerModelInfo | null,
): ModelChipOption[] {
  if (segment === "payer") return [];
  if (segment === "perm") {
    return info ? modelPermissionChipOptions(info.provider) : [];
  }
  const tiers = info?.reasoningTiers ?? [];
  const codexLabels = usesCodexNamedEffortLabels(info?.providerModelId);
  return tiers.map((value) => ({ value, label: reasoningEffortTierLabel(value, codexLabels) }));
}

/** Segments this chip can edit, in Tab order. */
export function modelChipSegments(info: ComposerModelInfo | null): ModelChipSegment[] {
  if (!info) return [];
  const segments: ModelChipSegment[] = [];
  if (info.payerEditable) segments.push("payer");
  if (info.reasoningTiers.length > 0) segments.push("effort");
  segments.push("perm");
  return segments;
}

/** Segment to auto-open right after inserting a fresh chip (skips payer since user just picked it). */
export function initialOpenModelChipSegment(info: ComposerModelInfo | null): ModelChipSegment | null {
  if (!info) return null;
  if (info.reasoningTiers.length > 0) return "effort";
  return "perm";
}

/** The token a fresh chip starts with: the model's default level and mode. */
export function initialModelMention(suggestion: ComposerModelSuggestion): ModelMention {
  return {
    modelId: suggestion.modelId,
    effort: suggestion.defaultEffort,
    permission: suggestion.defaultPermission ?? defaultModelPermission(suggestion.provider),
  };
}

/** Pasting or deleting a separator can leave an opaque ID inside a word.
 * Hide it without turning it into a launchable token or rewriting the text. */
export function composerModelMentions(text: string): (ParsedModelMention & { detached?: true })[] {
  const mentions = parseModelMentions(text);
  if (!text.includes("@model:pick.")) return mentions;
  const starts = new Set(mentions.map(mention => mention.start));
  const detached = [];
  for (const match of text.matchAll(/@model:pick\.[^\s@]*/g)) {
    const start = match.index;
    if (starts.has(start)) continue;
    const token = match[0];
    detached.push({
      token, start, end: start + token.length, detached: true as const,
      modelId: "pick.", effort: null, permission: null,
    });
  }
  return detached.length ? [...mentions, ...detached].sort((a, b) => a.start - b.start) : mentions;
}

/** Build a model chip node. `info` null draws a plain "unavailable" chip. */
export function createModelChipNode(
  mention: ModelMention & { detached?: true; token?: string },
  info: ComposerModelInfo | null,
  privateMode = false,
): HTMLElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.composerChip = "model";
  chip.className = COMPOSER_MODEL_CHIP_CLASS;
  renderModelChip(chip, mention, info, null, privateMode);
  if (mention.detached && mention.token) {
    chip.dataset.composerChip = "unavailable-model";
    chip.dataset.composerChipText = mention.token;
  }
  return chip;
}

/**
 * Redraw a chip for a new mention and active segment. The chip node stays the
 * same, so the caret and the editor selection around it are not disturbed.
 */
export function renderModelChip(
  chip: HTMLElement,
  mention: ModelMention,
  info: ComposerModelInfo | null,
  activeSegment: ModelChipSegment | null,
  privateMode = false,
): void {
  const token = formatModelMentionToken(mention);
  chip.dataset.composerChipText = token;
  chip.dataset.modelId = mention.modelId;
  chip.title = modelChipHoverTitle(mention, info, privateMode);
  chip.setAttribute("aria-label", chip.title);
  chip.replaceChildren();

  const payerText = info
    ? (info.payerChipLabel
      || (info.payerEditable
        ? (shortPayerHandle(info.connectionLabel, privateMode, info.sourceKind) || info.sourceLabel || info.harness)
        : null))
    : null;
  const showSeparatePayerSegment = Boolean(info && payerText);

  const makerMark = modelChipMakerMark(info);
  const name = document.createElement("span");
  name.className = cn(NAME_CLASS, showSeparatePayerSegment && "max-w-[12rem]");
  if (makerMark) {
    name.appendChild(logoGroup(makerMark));
  }
  const label = document.createElement("span");
  label.dataset.composerChipLabel = "true";
  label.className = "truncate";
  label.textContent = info?.title ?? chip.title;
  name.append(label);
  chip.appendChild(name);

  // Compact payer / availability segment (clickable & Tabbable when editable).
  if (info && showSeparatePayerSegment) {
    const payer = document.createElement("span");
    if (info.payerEditable) {
      payer.dataset.modelSegment = "payer";
    }
    const toneClass = info.availability === "other-machine"
      ? "text-sky-200/85"
      : info.availability === "not-signed-in"
        ? "text-amber-200/80"
        : "text-amber-50/85";
    payer.className = cn(
      info.payerEditable
        ? (activeSegment === "payer" ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS)
        : SEGMENT_STATIC_CLASS,
      "inline-flex max-w-[10.5rem] items-center gap-1",
      activeSegment !== "payer" && toneClass,
    );
    const payerLabelNode = document.createElement("span");
    payerLabelNode.className = "min-w-0 truncate";
    payerLabelNode.textContent = payerText;
    payer.appendChild(payerLabelNode);
    chip.appendChild(payer);
  }

  for (const segment of modelChipSegments(info)) {
    if (segment === "payer") continue;
    const part = document.createElement("span");
    part.dataset.modelSegment = segment;
    part.className = segment === activeSegment ? SEGMENT_ACTIVE_CLASS : SEGMENT_CLASS;
    if (segment === "effort") {
      part.textContent = mention.effort
        ? reasoningEffortTierLabel(mention.effort, usesCodexNamedEffortLabels(info?.providerModelId))
        : "Default";
      if (info) part.style.color = reasoningEffortToneColor(mention.effort, info.reasoningTiers);
    } else {
      const options = modelChipOptions("perm", info);
      const resolvedPermission = resolveModelPermissionValue(info?.provider, mention.permission);
      const selected = options.find((option) => option.value === resolvedPermission) ?? options[0];
      part.title = `Permissions: ${modelPermissionLabel(info?.provider, resolvedPermission ?? mention.permission)}`;
      if (selected?.icon) {
        part.appendChild(logoGroup(markHtml(createElement(PermissionModeGlyph, {
          icon: selected.icon,
          size: 11,
          className: cn(permissionToneTextClass(selected.tone ?? "green")),
        }))));
      } else {
        part.textContent = modelPermissionLabel(info?.provider, resolvedPermission ?? mention.permission);
      }
    }
    chip.appendChild(part);
  }
}

/** Rich hover tooltip with full email/source/harness/machine status (respecting streamer mode). */
export function modelChipHoverTitle(
  mention: ModelMention,
  info: ComposerModelInfo | null,
  privateMode = false,
): string {
  if (!info) return isMentionConnection(mention.modelId) ? "Model unavailable" : `${mention.modelId} (unavailable)`;
  const parts: string[] = [info.title];
  if (info.availability === "other-machine") {
    const machineText = formatCrossMachineTooltip(info.otherMachines ?? []);
    if (machineText) parts.push(machineText);
    parts.push(info.harness);
  } else if (info.availability === "not-signed-in") {
    parts.push("Not signed in on this computer", info.harness);
  } else if (info.connectionLabel || info.sourceLabel) {
    const fullAccount = displayPayerLabel(info.connectionLabel, privateMode, info.sourceKind);
    const tail = !privateMode && info.maskedKeyTail ? info.maskedKeyTail : null;
    const source = info.sourceLabel && info.sourceLabel !== fullAccount ? info.sourceLabel : null;
    const payerDesc = [source, fullAccount, tail].filter(Boolean).join(" · ");
    if (payerDesc) parts.push(payerDesc);
    parts.push(info.harness);
  } else {
    parts.push(info.subtitle);
  }
  if (mention.effort) parts.push(reasoningEffortTierLabel(mention.effort, usesCodexNamedEffortLabels(info.providerModelId)));
  parts.push(modelPermissionLabel(info.provider, mention.permission));
  return parts.filter(Boolean).join(" · ");
}

/** "Harness · route" for a model, e.g. "OpenCode · OpenCode Go". */
export function composerModelSubtitle(descriptor: ModelDescriptor): string {
  const harness = modelMentionHarnessLabel(resolveProviderGroupForModel(descriptor));
  return modelMentionSubtitle(harness, subProviderLabel(descriptor));
}

/** A distinct route key for the right-hand marks, or null when it repeats the harness. */
function composerModelRoute(descriptor: ModelDescriptor): { routeKey: string | null; routeLabel: string | null } {
  const label = subProviderLabel(descriptor);
  if (!label) return { routeKey: null, routeLabel: null };
  const key = subProviderKey(descriptor);
  const trimmedKey = key && key !== "__default__" ? key : null;
  if (!trimmedKey) return { routeKey: null, routeLabel: null };
  return { routeKey: trimmedKey, routeLabel: label };
}

export function composerModelInfo(descriptor: ModelDescriptor | null | undefined): ComposerModelInfo | null {
  if (!descriptor) return null;
  const harness = resolveProviderGroupForModel(descriptor);
  const { routeKey, routeLabel } = composerModelRoute(descriptor);
  return {
    title: descriptor.displayName,
    subtitle: composerModelSubtitle(descriptor),
    provider: harness,
    harness: modelMentionHarnessLabel(harness),
    canonicalModelId: descriptor.id,
    routeKey,
    routeLabel,
    availability: "ready",
    reasoningTiers: descriptor.reasoningTiers ?? [],
    modelFamily: descriptor.family,
    cliCommand: descriptor.cliCommand,
    providerModelId: descriptor.providerModelId,
    openCodeProviderId: descriptor.openCodeProviderId,
  };
}

/**
 * Resolve full chip metadata for a ready bound choice (`pick.v1.*`).
 * Computes the compact payer label and whether the payer segment is editable.
 */
export function connectionChipInfo(
  row: ComposerModelSuggestion | undefined,
  options?: {
    privateMode?: boolean;
    allSuggestions?: readonly ComposerModelSuggestion[];
  },
): ComposerModelInfo | null {
  if (!row || !row.provider || !row.modelFamily) return null;
  const privateMode = options?.privateMode === true;
  const canonicalModelId = suggestionCanonicalModelId(row);
  const readyOptions = options?.allSuggestions
    ? payerOptionsForModelGroup(options.allSuggestions, row.provider, canonicalModelId, privateMode, row.title)
    : [];
  const multipleOptions = readyOptions.length > 1;
  const base: ComposerModelInfo = {
    title: row.title,
    subtitle: row.subtitle,
    provider: row.provider,
    harness: modelMentionHarnessLabel(row.provider),
    canonicalModelId,
    routeKey: row.routeKey ?? null,
    routeLabel: row.routeLabel ?? null,
    connectionLabel: row.connectionLabel,
    sourceId: row.sourceId,
    sourceLabel: row.sourceLabel,
    sourceKind: row.sourceKind,
    maskedKeyTail: row.maskedKeyTail,
    availability: row.availability ?? "ready",
    otherMachines: row.otherMachines,
    reasoningTiers: row.reasoningTiers,
    modelFamily: row.modelFamily,
    cliCommand: row.cliCommand,
    providerModelId: row.providerModelId,
    openCodeProviderId: row.openCodeProviderId,
  };
  base.payerChipLabel = compactChipPayerLabel(base, { privateMode, multipleOptions });
  base.payerEditable = multipleOptions || (base.availability !== "ready" && readyOptions.length > 0);
  if (base.availability === "other-machine" && readyOptions.length > 0) {
    base.crossMachineNote = "Pick a connection here to run locally";
  }
  return base;
}

/**
 * Resolve chip metadata for ANY `@model:` token:
 * - Ready local/Cloud `pick.v1.*` (matched in `pickedModels`)
 * - Cross-machine / not-signed-in `pick.ref.v1.*` (decoded via `decodeMentionModelRef`)
 * - Pasted foreign-machine `pick.v1.*` (decoded via `decodeMentionConnection`, allows re-binding!)
 * - Plain/free model IDs (resolved from runtime/static catalog)
 */
export function resolveComposerChipModelInfo(args: {
  modelId: string;
  scopeKey: string;
  preferAccount: boolean;
  pickedModels: ReadonlyMap<string, ComposerModelSuggestion>;
  allSuggestions: readonly ComposerModelSuggestion[];
  crossMachine?: CrossMachineAvailability;
  currentMachineKey?: string | null;
  privateMode?: boolean;
}): ComposerModelInfo | null {
  const {
    modelId, scopeKey, preferAccount, pickedModels, allSuggestions,
    crossMachine, currentMachineKey, privateMode = false,
  } = args;

  // 1. Direct match in current machine's ready or synthesized choices.
  const direct = pickedModels.get(modelId);
  if (direct) {
    return connectionChipInfo(direct, { privateMode, allSuggestions });
  }

  // 2. Unbound cross-machine or not-signed-in reference (`pick.ref.v1.*`).
  if (isMentionModelRef(modelId)) {
    const ref = decodeMentionModelRef(modelId);
    if (!ref) return null;
    const descriptor = resolveModelDescriptorWithRuntimeCatalog(ref.modelId, scopeKey, preferAccount)
      ?? getModelById(ref.modelId);
    const liveMachines = crossMachine?.machinesForProvider(ref.harness, ref.modelId) ?? [];
    const machines: CrossMachineTarget[] = ref.reason === "other-machine"
      ? (ref.machines ?? []).map((m) => {
          const live = m.machineKey ? crossMachine?.machineByKey(m.machineKey) : null;
          return {
            machineKey: m.machineKey ?? "",
            name: live?.name ?? m.name,
            online: live ? live.online : m.online,
            lastSeenAt: live?.lastSeenAt ?? null,
            isCloud: m.machineKey === DAEX_CLOUD_WHERE_KEY,
          };
        })
      : [...liveMachines];
    const effectiveAvailability: ModelSuggestionAvailability = ref.reason === "other-machine"
      ? "other-machine"
      : machines.length > 0 ? "other-machine" : "not-signed-in";
    const localOptions = payerOptionsForModelGroup(allSuggestions, ref.harness, ref.modelId, privateMode, descriptor?.displayName ?? ref.modelId);
    const base: ComposerModelInfo = {
      title: descriptor?.displayName ?? ref.modelId,
      subtitle: modelMentionHarnessLabel(ref.harness),
      provider: ref.harness,
      harness: modelMentionHarnessLabel(ref.harness),
      canonicalModelId: ref.modelId,
      routeKey: null,
      routeLabel: null,
      availability: effectiveAvailability,
      otherMachines: machines,
      reasoningTiers: descriptor?.reasoningTiers ?? [],
      modelFamily: descriptor?.family ?? ref.harness,
      cliCommand: descriptor?.cliCommand,
      providerModelId: descriptor?.providerModelId ?? ref.modelId,
      openCodeProviderId: descriptor?.openCodeProviderId,
    };
    base.payerChipLabel = compactChipPayerLabel(base, { privateMode, multipleOptions: localOptions.length > 0 });
    base.payerEditable = localOptions.length > 0;
    if (localOptions.length > 0) {
      const originLabel = formatCrossMachineBadge(machines);
      base.crossMachineNote = originLabel
        ? `Tagged ${originLabel} — pick a connection here to re-bind`
        : "Pick a connection here to re-bind";
    }
    return base;
  }

  // 3. Pasted foreign-machine `pick.v1.*` (belongs to another computer or stale key).
  if (isBoundMentionConnection(modelId)) {
    const pick = decodeMentionConnection(modelId);
    if (!pick) return null;
    const descriptor = resolveModelDescriptorWithRuntimeCatalog(pick.modelId, scopeKey, preferAccount)
      ?? getModelById(pick.modelId);
    const foreign = Boolean(currentMachineKey && pick.machineKey !== currentMachineKey);
    const originMachine = crossMachine?.machineByKey(pick.machineKey);
    const fallbackTargets: CrossMachineTarget[] = originMachine
      ? [originMachine]
      : foreign
        ? [{
            machineKey: pick.machineKey,
            name: pick.machineKey === DAEX_CLOUD_WHERE_KEY ? "DAEX Cloud" : "another computer",
            online: false,
            lastSeenAt: null,
            isCloud: pick.machineKey === DAEX_CLOUD_WHERE_KEY,
          }]
        : [];
    const localOptions = payerOptionsForModelGroup(allSuggestions, pick.harness, pick.modelId, privateMode, descriptor?.displayName ?? pick.modelId);
    const base: ComposerModelInfo = {
      title: descriptor?.displayName ?? pick.modelId,
      subtitle: modelMentionHarnessLabel(pick.harness),
      provider: pick.harness,
      harness: modelMentionHarnessLabel(pick.harness),
      canonicalModelId: pick.modelId,
      routeKey: null,
      routeLabel: null,
      availability: foreign ? "other-machine" : "not-signed-in",
      otherMachines: fallbackTargets,
      reasoningTiers: descriptor?.reasoningTiers ?? [],
      modelFamily: descriptor?.family ?? pick.harness,
      cliCommand: descriptor?.cliCommand,
      providerModelId: descriptor?.providerModelId ?? pick.modelId,
      openCodeProviderId: descriptor?.openCodeProviderId,
    };
    base.payerChipLabel = foreign
      ? (formatCrossMachineBadge(fallbackTargets) ?? "Other machine")
      : "Re-bind";
    base.payerEditable = localOptions.length > 0;
    if (localOptions.length > 0) {
      base.crossMachineNote = originMachine
        ? `From ${originMachine.name} — pick a connection here to re-bind`
        : "Connection unavailable here — pick a connection to re-bind";
    }
    return base;
  }

  // 4. Plain / free model ID.
  ensureRuntimeCatalogDescriptors(scopeKey);
  const info = composerModelInfo(
    resolveModelDescriptorWithRuntimeCatalog(modelId, scopeKey, preferAccount) ?? getModelById(modelId),
  );
  if (!info) return null;
  const localOptions = payerOptionsForModelGroup(allSuggestions, info.provider, info.canonicalModelId, privateMode, info.title);
  if (localOptions.length > 1) {
    info.payerEditable = true;
    info.payerChipLabel = compactChipPayerLabel(info, { privateMode, multipleOptions: true });
  }
  return info;
}

/** Plain prompt previews and CLI textareas display a label, but keep the
 * original token (including effort and permission) for copy, edit and send.
 * Never infer an identity from a label, even if just one row matches it. */
export function modelMentionPreview(
  text: string,
  choices?: ReadonlyMap<string, ComposerModelSuggestion>,
  privateMode = false,
) {
  const spans: { start: number; end: number; from: number; to: number }[] = [];
  if (!text.includes("@model:pick.")) return { text, spans };
  let preview = "";
  let offset = 0;
  for (const mention of composerModelMentions(text)) {
    if (!isMentionConnection(mention.modelId)) continue;
    preview += text.slice(offset, mention.start);
    const matched = choices?.get(mention.modelId);
    const info = matched ? connectionChipInfo(matched, { privateMode }) : null;
    const from = preview.length;
    const label = info
      ? modelChipHoverTitle(mention, info, privateMode)
      : chipFromModelMention(mention, mention.token).label;
    preview += `[${label.replace(/\s+/g, " ")}]`;
    spans.push({ start: mention.start, end: mention.end, from, to: preview.length });
    offset = mention.end;
  }
  return { text: preview + text.slice(offset), spans };
}

/** OpenCode uses its own registry spelling, even for a model with slashes.
 * A saved model need not be in the running computer's catalog yet. */
function savedModelRows(entry: PickerConnection, catalog: Map<string, ModelDescriptor>): PickerModelRow[] {
  const { api } = entry;
  if (!api) return [];
  if (entry.harness !== "opencode") return apiConnectionModelRows(entry);
  return connectionModelOptions(api.models, api.modelNicknames).flatMap(({ value: raw, label }) => {
    if (!validConnectionModel(raw)) return [];
    const id = encodeOpenCodeRegistryId(OPENCODE_API_CONNECTION_PROVIDER_PREFIX + api.id, raw);
    const model = catalog.get(id) ?? getModelById(id);
    if (!model || model.id !== id) return [];
    return [withPickerConnection({ ...model, displayName: label }, entry)];
  });
}

/**
 * List each eligible payer, independent of the current chat or source tab.
 * Unblocks Antigravity, Copilot, Cloud native API keys, and Cloud Claude/Codex
 * CLI subscriptions, and appends cross-machine & not-signed-in `pick.ref.v1.*`
 * candidates for models not ready on this computer.
 */
export function composerModelSuggestionsFor(
  ids: readonly string[],
  scopeKey: string,
  preferAccount = false,
  connections?: ModelPickerConnections,
  auth?: Partial<Record<ProviderFamily, AuthStatus>>,
  missing?: Partial<Record<ProviderFamily, true>>,
  crossMachine?: CrossMachineAvailability,
): ComposerModelSuggestion[] {
  const catalog = new Map<string, ModelDescriptor>();
  for (const id of ids) {
    if (isMentionConnection(id)) continue;
    const descriptor = resolveModelDescriptorWithRuntimeCatalog(id, scopeKey, preferAccount) ?? getModelById(id);
    if (descriptor && !descriptor.deprecated && !isMentionConnection(descriptor.id)) catalog.set(descriptor.id, descriptor);
  }
  const out = new Map<string, ComposerModelSuggestion>();
  const native = new Map<string, ModelDescriptor[]>();
  const readyGroupKeys = new Set<string>();

  for (const model of catalog.values()) {
    // These IDs can only be used with a pinned key, even on a surface with
    // no connection picker. Keep the descriptors to build the bound rows.
    if (isOpenCodeConnectionModel(model.id) || openCodeConsoleModelSource(model.id)) continue;
    const provider = resolveProviderGroupForModel(model);
    const family = model.family;
    const view = isConnectionHarness(provider) ? connections?.harnesses[provider] : null;
    const integration = provider === "opencode" ? decodeOpenCodeRegistryId(model.id)?.openCodeProviderId : null;
    if (provider === "opencode" && connections?.openCodeAccountBlock && !isFreeModel(model) && !model.authTypes.includes("local")) continue;
    if (!view || isFreeModel(model) || (provider === "opencode" && !view.sources.some(s => s.id === integration && s.kind === "account"))) {
      const free = isFreeModel(model);
      const familyUnauthed = !free && (auth?.[family] === "unauthed" || missing?.[family] === true);
      if (familyUnauthed) continue;
      const suggestion: ComposerModelSuggestion = {
        ...composerModelSuggestion(model),
        sourceId: free ? "free" : provider,
        sourceLabel: free ? "Free" : modelMentionHarnessLabel(provider),
        sourceKind: free ? "free" : "other",
        availability: "ready",
      };
      out.set(model.id, suggestion);
      readyGroupKeys.add(modelGroupKey(provider, model.id, model.displayName));
      continue;
    }
    const group = native.get(provider) ?? [];
    group.push(model);
    native.set(provider, group);
  }

  const disabledHarnesses = new Set<string>();
  const canBuildBound = Boolean(
    connections
    && !connections.loading
    && !connections.error
    && connections.supportsConnectionRoutes !== false
    && connections.supportsConnectionRoutes !== null,
  );

  if (canBuildBound && connections) {
    const { machineKey, harnesses } = connections;
    const isCloud = machineKey === DAEX_CLOUD_WHERE_KEY;
    // Group by the visible source, including custom endpoints whose internal
    // source IDs differ. Count each eligible payer once across all its models.
    type BoundSuggestion = ComposerModelSuggestion & { provider: string; connectionLabel: string };
    const names = new Map<string, Map<string, BoundSuggestion[]>>();
    const add = (row: PickerModelRow, preferred: boolean) => {
      const entry = row.pickerConnection;
      if (!entry || row.deprecated) return;
      const block = pickerRowBlock(row, "chat");
      if (block) return;
      const { harness, source, id, keyVersion, label } = entry;
      const pick = { machineKey, harness, source, id, keyVersion, modelId: pickerModelId(row) };
      const modelId = encodeMentionConnection(pick);
      if (!modelId || !mentionLaunchFields(pick)) return;
      const sourceLabel = entry.api?.openCodeConsole && source === "opencode" ? "Zen" : entry.sourceLabel;
      const connectionLabel = label || sourceLabel;
      const routeLabel = sourceLabel === connectionLabel || connectionLabel === `${sourceLabel} key` ? null : sourceLabel;
      const suggestion: BoundSuggestion = {
        ...composerModelSuggestion(row),
        modelId,
        connectionLabel,
        searchModelId: pick.modelId,
        sourceId: source,
        sourceLabel,
        sourceKind: entry.kind,
        isPreferred: preferred,
        availability: "ready",
        ...(entry.kind === "api" && entry.detail && /^••••\S{4}$/u.test(entry.detail) ? { maskedKeyTail: entry.detail } : {}),
        // A direct row has no CLI wrapper in the registry. Its picker harness
        // still determines the agent, defaults and permission vocabulary.
        provider: harness,
        defaultPermission: defaultModelPermission(harness),
        routeLabel,
        routeKey: source.startsWith("custom:") ? null : source,
      };
      out.set(modelId, suggestion);
      readyGroupKeys.add(modelGroupKey(harness, pick.modelId, suggestion.title));
      const name = JSON.stringify([harness, routeLabel, connectionLabel]);
      const group = names.get(name) ?? new Map<string, BoundSuggestion[]>();
      const rows = group.get(id) ?? [];
      rows.push(suggestion);
      group.set(id, rows);
      names.set(name, group);
    };

    const nativeModelsForHarness = (harness: string): ModelDescriptor[] => {
      const fromCatalog = native.get(harness) ?? [];
      // On DAEX Cloud (or whenever a ready native key/account harness was not
      // pre-listed in `ids`, e.g. manual Cloud OpenAI/Anthropic key or Cloud
      // Claude/ChatGPT CLI subscription), expand from MODEL_REGISTRY just like
      // ModelPickerContent so every ready native Cloud model appears in @ / @@.
      if (harness === "opencode" || (!isCloud && fromCatalog.length > 0)) {
        return fromCatalog;
      }
      const merged = new Map<string, ModelDescriptor>();
      for (const model of fromCatalog) merged.set(model.id, model);
      for (const model of MODEL_REGISTRY) {
        if (model.deprecated || model.credentialId || isMentionConnection(model.id)) continue;
        if (resolveProviderGroupForModel(model) !== harness) continue;
        if (!merged.has(model.id)) {
          const resolved = resolveModelDescriptorWithRuntimeCatalog(model.id, scopeKey, preferAccount) ?? model;
          merged.set(resolved.id, resolved);
        }
      }
      return [...merged.values()];
    };

    for (const view of Object.values(harnesses)) {
      const family = connectionHarnessFamily(view.harness);
      if (missing?.[family]) continue;
      const defaultId = view.defaultSelection?.id;
      const entries = view.sources.flatMap(source => source.connections);
      for (const original of entries) {
        if (original.disabledForNewChats) {
          disabledHarnesses.add(original.harness);
          continue;
        }
        if (original.needsSignIn) continue;
        let entry = original;
        const isCloudCliAccount = isCloud
          && original.kind === "account"
          && (!original.blocked || original.blocked.kind === "mode")
          && (original.harness === "claude" || original.harness === "codex");
        if (original.blocked) {
          // Keep Cloud Claude and ChatGPT subscriptions, which a launch can run
          // in the CLI while their plan switch is off (`providerPlans.ts`), and
          // Copilot external chat keys that are only blocked in CLI mode.
          const isCopilotChatKey = original.blocked.kind === "unsupported"
            && original.harness === "copilot"
            && Boolean(original.api)
            && !directConnectionReason(original.api!, "copilot", "chat");
          if (!isCloudCliAccount && !isCopilotChatKey) continue;
          entry = { ...original, blocked: null };
        }
        const preferred = defaultId
          ? defaultId === entry.id
          : view.preferred?.[entry.source]?.id === entry.id || entry.isDefaultAccount === true;
        if (entry.kind === "api") {
          const rows = entry.api?.openCodeConsole
            ? consoleModelRows(entry, connections.consoleModels ?? [])
            : savedModelRows(entry, catalog);
          rows.forEach((row) => add(row, preferred));
          continue;
        }
        // On DAEX Cloud Chat, `adeCloudDraftAuthStatus` marks openai/anthropic as
        // unauthed for Cloud Chat even when a synced ChatGPT/Claude CLI account is
        // present in `connections`; never drop those Cloud accounts here.
        if (entry.kind === "account" && !isCloudCliAccount && entry.needsSignIn !== false && auth?.[family] === "unauthed") continue;
        for (const model of nativeModelsForHarness(entry.harness)) {
          if (model.credentialId && (entry.kind !== "key" || entry.id !== `key:${entry.source}:${model.credentialId}`)) continue;
          if (entry.harness === "opencode" && decodeOpenCodeRegistryId(model.id)?.openCodeProviderId !== entry.source) continue;
          add(withPickerConnection(model, entry), preferred);
        }
      }
    }
    for (const group of names.values()) {
      let number = 0;
      for (const rows of group.values()) {
        number++;
        for (const row of rows) {
          if (group.size > 1) row.connectionLabel = `${number} · ${row.connectionLabel}`;
          row.subtitle = [row.routeLabel, row.connectionLabel, modelMentionHarnessLabel(row.provider)].filter(Boolean).join(" · ");
        }
      }
    }
  }

  // Append cross-machine and not-signed-in `pick.ref.v1.*` candidates for models
  // not ready on this computer, using ONLY cached metadata (never wakes machines).
  // Skip emitting unauthed/cross-machine refs for connection harnesses while
  // connections or machine accounts are still loading to avoid transient flashes.
  const connectionsSettled = !connections || (canBuildBound && connections.machineRead?.status !== "pending");
  const candidateDescriptors = new Map<string, ModelDescriptor>(catalog);
  for (const model of MODEL_REGISTRY) {
    if (model.deprecated || isMentionConnection(model.id)) continue;
    if (isOpenCodeConnectionModel(model.id) || openCodeConsoleModelSource(model.id)) continue;
    if (!candidateDescriptors.has(model.id)) candidateDescriptors.set(model.id, model);
  }
  const addedRefs = new Set<string>();
  for (const model of candidateDescriptors.values()) {
    if (isOpenCodeConnectionModel(model.id) || openCodeConsoleModelSource(model.id)) continue;
    const provider = resolveProviderGroupForModel(model);
    if (!connectionsSettled && isConnectionHarness(provider)) continue;
    const key = modelGroupKey(provider, model.id, model.displayName);
    if (readyGroupKeys.has(key) || addedRefs.has(key)) continue;
    const machines = crossMachine?.machinesForProvider(provider, model.id) ?? [];
    if (machines.length === 0 && (missing?.[model.family] === true || disabledHarnesses.has(provider))) {
      // Never mislabel a missing local CLI runtime or an intentionally disabled
      // connection as "Not signed in" when no other connected machine has it.
      continue;
    }
    const reason = machines.length > 0 ? "other-machine" : "not-signed-in";
    const refToken = encodeMentionModelRef({
      reason,
      harness: provider,
      modelId: model.id,
      machines: reason === "other-machine"
        ? machines.slice(0, 16).map((m) => ({
            ...(m.machineKey ? { machineKey: m.machineKey } : {}),
            name: m.name,
            online: m.online,
          }))
        : [],
    });
    if (!refToken) continue;
    addedRefs.add(key);
    const base = composerModelSuggestion(model);
    const machineBadge = reason === "other-machine" ? formatCrossMachineBadge(machines) : null;
    out.set(refToken, {
      ...base,
      modelId: refToken,
      searchModelId: model.id,
      provider,
      sourceId: reason,
      sourceLabel: machineBadge ?? "Sign in",
      sourceKind: "other",
      availability: reason,
      ...(reason === "other-machine" ? { otherMachines: machines } : {}),
      subtitle: [machineBadge ?? "Not signed in", modelMentionHarnessLabel(provider)].filter(Boolean).join(" · "),
    });
  }

  return [...out.values()];
}

export function composerModelSuggestion(descriptor: ModelDescriptor): ComposerModelSuggestion {
  const tiers = descriptor.reasoningTiers ?? [];
  const harness = resolveProviderGroupForModel(descriptor);
  const { routeKey, routeLabel } = composerModelRoute(descriptor);
  return {
    modelId: descriptor.id,
    title: descriptor.displayName,
    subtitle: modelMentionSubtitle(modelMentionHarnessLabel(harness), subProviderLabel(descriptor)),
    provider: harness,
    reasoningTiers: tiers,
    defaultEffort: selectSupportedReasoningEffort({ tiers, advertisedDefault: descriptor.defaultReasoningEffort ?? null }),
    defaultPermission: defaultModelPermission(harness),
    modelFamily: descriptor.family,
    cliCommand: descriptor.cliCommand,
    providerModelId: descriptor.providerModelId,
    openCodeProviderId: descriptor.openCodeProviderId,
    routeKey,
    routeLabel,
  };
}
