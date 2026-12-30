// The composer's model chip: one pill with three parts.
//
//   [ <maker logo> DeepSeek V4.1 Flash │ High │ <permission icon> ] <harness><route>
//
// The name part is fixed and carries the maker's logo. The thinking part and
// the permission part are "segments" the user edits in place: Tab walks name →
// thinking → permission → out of the chip, and each segment opens a small list
// of its values. The chip's `data-composer-chip-text` is always the canonical
// `@model:` token, so serialization, copy, and send need nothing special.
//
// The permission segment shows only the footer `PermissionModePicker`'s icon for
// the mode (a red shield for Claude "Bypass"); its word lives in the opened list
// and the hover title. Thinking stays text, coloured with the footer reasoning
// control's colour for that model's tiers.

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
import { encodeMentionConnection, isMentionConnection, mentionLaunchFields } from "../../../shared/mentionConnection";
import { isOpenCodeConnectionModel } from "../../../shared/connectionRoute";
import { isConnectionHarness } from "../../../shared/connectionPreferences";
import { directConnectionReason } from "../../../shared/connectionCompatibility";
import { isFreeModel } from "../../../shared/freeModels";
import {
  openCodeConsoleModelSource,
  OPENCODE_API_CONNECTION_PROVIDER_PREFIX, validConnectionModel,
} from "../../../shared/apiConnections";
import { decodeOpenCodeRegistryId, encodeOpenCodeRegistryId } from "../../../shared/opencodeProviders";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { modelPermissionLabel, defaultModelPermission, resolveModelPermissionValue } from "../../../shared/modelPermissions";
import {
  getModelById,
  resolveProviderGroupForModel,
  selectSupportedReasoningEffort,
  usesCodexNamedEffortLabels,
  type ModelDescriptor,
  type ProviderFamily,
} from "../../../shared/modelRegistry";
import {
  apiConnectionModelRows, connectionHarnessFamily, consoleModelRows,
  pickerModelId, pickerRowBlock, withPickerConnection,
  type ModelPickerConnections, type PickerConnection, type PickerModelRow,
} from "../shared/ModelPicker/pickerConnections";
import { connectionModelOptions } from "../../lib/connectionModelLabel";
import type { AuthStatus } from "../shared/ModelPicker/ModelPickerRail";
import { subProviderKey, subProviderLabel } from "../shared/ModelPicker/modelFacts";
import { resolveModelDescriptorWithRuntimeCatalog } from "../shared/ModelPicker/modelCatalog";
import {
  reasoningEffortTierLabel,
  reasoningEffortToneColor,
} from "../shared/ModelPicker/ReasoningEffortPicker";
import { ModelRowLogo } from "../shared/ProviderLogos";
import { PermissionModeGlyph } from "../shared/PermissionModePicker";
import { modelPermissionChipOptions, permissionToneTextClass } from "../shared/permissionModePickerOptions";
import { cn } from "../ui/cn";

export type ComposerModelSuggestion = ModelSuggestion & {
  /** Display and search only. The token carries the stable choice in modelId. */
  connectionLabel?: string;
  maskedKeyTail?: string;
  searchModelId?: string;
};

export type ModelChipSegment = "effort" | "perm";

export type ModelChipOption = {
  value: string;
  label: string;
  /** Footer tone/glyph for a permission option. Absent for thinking options. */
  tone?: import("../shared/PermissionModePicker").PermissionModeTone;
  icon?: import("../shared/PermissionModePicker").PermissionModeIconKind;
};

/** What the chip needs to know about its model. Null when the catalog lacks it. */
export type ComposerModelInfo = {
  title: string;
  /** "Harness · route", e.g. "OpenCode · OpenCode Go". */
  subtitle: string;
  /** Chat runtime provider: claude, codex, opencode, cursor, … */
  provider: string;
  /** The harness's display label (Claude Code, OpenCode, …) for the hover title. */
  harness: string;
  /** A distinct sub-provider route, or null when the route repeats the harness. */
  routeKey: string | null;
  routeLabel: string | null;
  connectionLabel?: string;
  reasoningTiers: string[];
  // Descriptor fields the maker logo needs to pick its mark.
  modelFamily: string;
  cliCommand?: string;
  providerModelId?: string;
  openCodeProviderId?: string;
};

export const COMPOSER_MODEL_CHIP_CLASS =
  "mx-0.5 inline-flex max-w-[min(24rem,100%)] translate-y-px items-center overflow-hidden whitespace-nowrap rounded border border-amber-300/25 bg-amber-500/10 font-sans text-[length:calc(var(--chat-font-size)*11/14)] leading-4 text-amber-50/90 align-baseline";
const NAME_CLASS = "flex min-w-0 items-center gap-1 whitespace-nowrap px-1 py-px";
const SEGMENT_CLASS = "shrink-0 cursor-pointer border-l border-amber-300/20 px-1 py-px text-amber-100/70 hover:bg-amber-400/15";
const SEGMENT_ACTIVE_CLASS = "shrink-0 cursor-pointer border-l border-amber-300/20 px-1 py-px bg-amber-400/30 text-amber-50";
const LOGO_CLASSES = "ade-model-chip-logo inline-flex shrink-0 items-center gap-0.5 [&_img]:block [&_svg]:block";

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
  return markHtml(createElement(ModelRowLogo, {
    modelFamily: info.modelFamily,
    cliCommand: info.cliCommand,
    modelId: undefined,
    providerModelId: info.providerModelId,
    openCodeProviderId: info.openCodeProviderId,
    size: 12,
  }));
}

export function modelChipOptions(segment: ModelChipSegment, info: ComposerModelInfo | null): ModelChipOption[] {
  if (segment === "perm") {
    return info ? modelPermissionChipOptions(info.provider) : [];
  }
  const tiers = info?.reasoningTiers ?? [];
  const codexLabels = usesCodexNamedEffortLabels(info?.providerModelId);
  return tiers.map((value) => ({ value, label: reasoningEffortTierLabel(value, codexLabels) }));
}

/** Segments this chip can edit, in Tab order. A model without levels skips thinking. */
export function modelChipSegments(info: ComposerModelInfo | null): ModelChipSegment[] {
  if (!info) return [];
  return info.reasoningTiers.length > 0 ? ["effort", "perm"] : ["perm"];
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
    detached.push({ token, start, end: start + token.length, detached: true as const,
      modelId: "pick.", effort: null, permission: null });
  }
  return detached.length ? [...mentions, ...detached].sort((a, b) => a.start - b.start) : mentions;
}

/** Build a model chip node. `info` null draws a plain "unavailable" chip. */
export function createModelChipNode(mention: ModelMention & { detached?: true; token?: string }, info: ComposerModelInfo | null): HTMLElement {
  const chip = document.createElement("span");
  chip.contentEditable = "false";
  chip.dataset.composerChip = "model";
  chip.className = COMPOSER_MODEL_CHIP_CLASS;
  renderModelChip(chip, mention, info, null);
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
): void {
  const token = formatModelMentionToken(mention);
  chip.dataset.composerChipText = token;
  chip.dataset.modelId = mention.modelId;
  chip.title = modelChipHoverTitle(mention, info);
  chip.setAttribute("aria-label", chip.title);
  chip.replaceChildren();

  const makerMark = modelChipMakerMark(info);
  const name = document.createElement("span");
  // Preserve short model names even when the account label is very long.
  name.className = cn(NAME_CLASS, info?.connectionLabel && "max-w-[32%] shrink-0");
  if (makerMark) {
    name.appendChild(logoGroup(makerMark));
  }
  const label = document.createElement("span");
  label.dataset.composerChipLabel = "true";
  label.className = "truncate";
  label.textContent = info?.title ?? chip.title;
  name.append(label);
  chip.appendChild(name);
  if (info?.connectionLabel) {
    // The key name yields first. Keep its source and the agent separate so
    // "Personal" on two services never reads like the same connection.
    const source = info.routeLabel;
    if (source) {
      const service = document.createElement("span");
      service.className = "max-w-[28%] shrink-0 truncate border-l border-amber-300/20 pl-1 text-amber-100/75";
      service.textContent = `${source} ·`;
      chip.appendChild(service);
    }
    const account = document.createElement("span");
    account.className = cn(
      "min-w-[min(3em,10%)] max-w-[35%] shrink-[4] truncate px-1 text-amber-50/90",
      !source && "border-l border-amber-300/20",
    );
    account.textContent = info.connectionLabel;
    const agent = document.createElement("span");
    agent.className = "shrink-0 border-l border-amber-300/20 px-1 text-amber-100/75";
    agent.textContent = info.harness;
    chip.append(account, agent);
  }

  const segments = modelChipSegments(info);
  for (const segment of segments) {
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
      part.title = `Permissions: ${modelPermissionLabel(info?.provider, mention.permission)}`;
      if (selected?.icon) {
        part.appendChild(logoGroup(markHtml(createElement(PermissionModeGlyph, {
          icon: selected.icon,
          size: 11,
          className: cn(permissionToneTextClass(selected.tone ?? "green")),
        }))));
      } else {
        part.textContent = modelPermissionLabel(info?.provider, mention.permission);
      }
    }
    chip.appendChild(part);
  }
}

/** `DeepSeek V4.1 Flash · OpenCode · OpenCode Go · High · Bypass`. */
export function modelChipHoverTitle(mention: ModelMention, info: ComposerModelInfo | null): string {
  if (!info) return isMentionConnection(mention.modelId) ? "Model unavailable" : `${mention.modelId} (unavailable)`;
  const parts: string[] = [info.title, info.subtitle];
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
  const harness = resolveProviderGroupForModel(descriptor);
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
    routeKey,
    routeLabel,
    reasoningTiers: descriptor.reasoningTiers ?? [],
    modelFamily: descriptor.family,
    cliCommand: descriptor.cliCommand,
    providerModelId: descriptor.providerModelId,
    openCodeProviderId: descriptor.openCodeProviderId,
  };
}

/** Look up a canonical token only among the choices this target can start now.
 * Decoding and looking up just the underlying model would lose the payer. */
export function connectionChipInfo(row: ComposerModelSuggestion | undefined): ComposerModelInfo | null {
  if (!row?.connectionLabel || !row.provider || !row.modelFamily) return null;
  return {
    ...row,
    provider: row.provider,
    modelFamily: row.modelFamily,
    harness: modelMentionHarnessLabel(row.provider),
    routeKey: row.routeKey ?? null,
    routeLabel: row.routeLabel ?? null,
  };
}

/** Plain prompt previews and CLI textareas display a label, but keep the
 * original token (including effort and permission) for copy, edit and send.
 * Never infer an identity from a label, even if just one row matches it. */
export function modelMentionPreview(text: string, choices?: ReadonlyMap<string, ComposerModelSuggestion>) {
  const spans: { start: number; end: number; from: number; to: number }[] = [];
  if (!text.includes("@model:pick.")) return { text, spans };
  let preview = "";
  let offset = 0;
  for (const mention of composerModelMentions(text)) {
    if (!isMentionConnection(mention.modelId)) continue;
    preview += text.slice(offset, mention.start);
    const info = connectionChipInfo(choices?.get(mention.modelId));
    const from = preview.length;
    const label = choices ? modelChipHoverTitle(mention, info) : chipFromModelMention(mention, mention.token).label;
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

/** List each eligible payer, independent of the current chat or source tab.
 * Free models and providers outside the connection picker keep their old IDs. */
export function composerModelSuggestionsFor(
  ids: readonly string[],
  scopeKey: string,
  preferAccount = false,
  connections?: ModelPickerConnections,
  auth?: Partial<Record<ProviderFamily, AuthStatus>>,
  missing?: Partial<Record<ProviderFamily, true>>,
): ComposerModelSuggestion[] {
  const catalog = new Map<string, ModelDescriptor>();
  for (const id of ids) {
    if (isMentionConnection(id)) continue;
    const descriptor = resolveModelDescriptorWithRuntimeCatalog(id, scopeKey, preferAccount) ?? getModelById(id);
    if (descriptor && !descriptor.deprecated && !isMentionConnection(descriptor.id)) catalog.set(descriptor.id, descriptor);
  }
  const out = new Map<string, ComposerModelSuggestion>();
  const native = new Map<string, ModelDescriptor[]>();
  for (const model of catalog.values()) {
    // These IDs can only be used with a pinned key, even on a surface with
    // no connection picker. Keep the descriptors to build the bound rows.
    if (isOpenCodeConnectionModel(model.id) || openCodeConsoleModelSource(model.id)) continue;
    const provider = resolveProviderGroupForModel(model);
    const view = isConnectionHarness(provider) ? connections?.harnesses[provider] : null;
    const integration = provider === "opencode" ? decodeOpenCodeRegistryId(model.id)?.openCodeProviderId : null;
    if (provider === "opencode" && connections?.openCodeAccountBlock && !isFreeModel(model) && !model.authTypes.includes("local")) continue;
    if (!view || isFreeModel(model) || (provider === "opencode" && !view.sources.some(s => s.id === integration && s.kind === "account"))) {
      out.set(model.id, composerModelSuggestion(model));
      continue;
    }
    const group = native.get(provider) ?? [];
    group.push(model);
    native.set(provider, group);
  }
  // A bound mention starts a new chat, even from a session the host can
  // continue. Keep unbound suggestions (including free models) available.
  if (!connections || connections.loading || connections.error
    || connections.supportsConnectionRoutes === false || connections.supportsConnectionRoutes === null) return [...out.values()];

  const { machineKey, harnesses } = connections;
  // Group by the visible source, including custom endpoints whose internal
  // source IDs differ. Count each eligible payer once across all its models.
  type BoundSuggestion = ComposerModelSuggestion & { provider: string; connectionLabel: string };
  const names = new Map<string, Map<string, BoundSuggestion[]>>();
  const add = (row: PickerModelRow) => {
    const entry = row.pickerConnection;
    if (!entry || row.deprecated || pickerRowBlock(row, "chat")) return;
    const { harness, source, id, keyVersion, label } = entry;
    // Grok's xAI key is a picker payer. Mentions still name a Settings connection harness.
    if (!isConnectionHarness(harness)) return;
    const pick = { machineKey, harness, source, id, keyVersion, modelId: pickerModelId(row) };
    const modelId = encodeMentionConnection(pick);
    if (!modelId || !mentionLaunchFields(pick)) return;
    const sourceLabel = entry.api?.openCodeConsole && source === "opencode" ? "Zen" : entry.sourceLabel;
    const connectionLabel = label || sourceLabel;
    const routeLabel = sourceLabel === connectionLabel || connectionLabel === `${sourceLabel} key` ? null : sourceLabel;
    const suggestion: BoundSuggestion = {
      ...composerModelSuggestion(row),
      modelId, connectionLabel, searchModelId: pick.modelId,
      ...(entry.kind === "api" && entry.detail && /^••••\S{4}$/u.test(entry.detail) ? { maskedKeyTail: entry.detail } : {}),
      // A direct row has no CLI wrapper in the registry. Its picker harness
      // still determines the agent, defaults and permission vocabulary.
      provider: harness, defaultPermission: defaultModelPermission(harness),
      routeLabel, routeKey: source.startsWith("custom:") ? null : source,
    };
    out.set(modelId, suggestion);
    const name = JSON.stringify([harness, routeLabel, connectionLabel]);
    const group = names.get(name) ?? new Map<string, BoundSuggestion[]>();
    const rows = group.get(id) ?? [];
    rows.push(suggestion);
    group.set(id, rows);
    names.set(name, group);
  };

  for (const view of Object.values(harnesses)) {
    const family = connectionHarnessFamily(view.harness);
    if (missing?.[family]) continue;
    const entries = view.sources.flatMap(source => source.connections);
    for (const original of entries) {
      if (original.disabledForNewChats || original.needsSignIn) continue;
      // A CLI draft's picker blocks external Copilot keys in CLI mode. A
      // mention starts a chat, so recheck only that mode-specific restriction.
      let entry = original;
      if (original.blocked) {
        if (original.blocked.kind !== "unsupported" || original.harness !== "copilot"
          || !original.api || directConnectionReason(original.api, "copilot", "chat")) continue;
        entry = { ...original, blocked: null };
      }
      if (entry.kind === "api") {
        // A mention starts a new chat. A model remembered by this computer
        // or saved on the key alone cannot establish current plan availability.
        const rows = entry.api?.openCodeConsole
          ? consoleModelRows(entry, connections.consoleModels ?? [])
          : savedModelRows(entry, catalog);
        rows.forEach(add);
        continue;
      }
      if (entry.kind === "account" && (auth?.[family] === "unauthed" || machineKey === DAEX_CLOUD_WHERE_KEY)) continue;
      for (const model of native.get(entry.harness) ?? []) {
        if (model.credentialId && (entry.kind !== "key" || entry.id !== `key:${entry.source}:${model.credentialId}`)) continue;
        if (entry.harness === "opencode" && decodeOpenCodeRegistryId(model.id)?.openCodeProviderId !== entry.source) continue;
        add(withPickerConnection(model, entry));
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
