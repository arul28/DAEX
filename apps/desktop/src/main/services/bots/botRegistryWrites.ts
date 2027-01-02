/**
 * DAEX Scouts (`bot` in code): turning one registry write into the account
 * settings rows it stands for, checked first.
 *
 * The registry is account data (scope `all`, `shared/botRegistry.ts`), so a
 * write takes no pin and wakes no computer. Desktop IPC, hosted web and
 * the brain's registry and action bus share this planner. Callers provide
 * account reads (including the non-secret Cloud key summary) and apply
 * rows in order only after all validation succeeds.
 */

import type { AccountSettingsResult } from "../../../shared/types/accountSettings";
import type { CloudAccountSignIn } from "../../../../../account-directory/src/cloud/contract";
import { botBrainRefusal } from "../../../shared/botBrain";
import { accountRepoScopeKey } from "../../../shared/accountSettingsScope";
import { BRAND } from "../../../shared/brand";
import { providerPlanRow } from "../../../shared/providerPlans";
import {
  BOT_SETTING_KEY_PREFIX,
  BOT_SETTING_SCOPE,
  botBrainNativeProvider,
  botHomeToCtoHomeRecord,
  botRegistryRowStamp,
  ctoBotIdFor,
  ctoBotScopeFor,
  isSameProject,
  botSettingKey,
  BOT_GROUPS_SETTING_KEY,
  BOT_PINS_SETTING_KEY,
  parseBotGroups,
  parseBotPins,
  parseBotRows,
  parseBotSettingKey,
  type BotRegistryRowInput,
} from "../../../shared/botRegistry";
import { CTO_HOME_SETTING_KEY } from "../../../shared/ctoHomeMachine";
import { AdeExpectedError } from "../../../shared/expectedError";
import {
  BOT_GROUPS_MAX,
  BOT_GROUPS_ROW_MAX_CHARS,
  BOT_GROUP_MEMBERS_MAX,
  BOT_PINS_MAX,
  BOT_REGISTRY_PARTS,
  BOTS_MAX_PER_ACCOUNT,
  isBotId,
  type BotGroupsWrite,
  type BotHome,
  type BotPinsWrite,
  type BotRecord,
  type BotRegistryChange,
  type BotRegistryParse,
  type BotRegistryPart,
  type BotRegistryWrite,
} from "../../../shared/types/bots";

/** One account settings row to write. */
export type BotRegistryRowWrite = { scope: string; key: string; value: unknown };

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** A record no one wrote, so a part row can be read the way every reader reads it. */
function probeRecord(botId: string): BotRecord {
  return {
    v: 1,
    id: botId,
    kind: botId.startsWith("cto_") ? "cto" : "bot",
    name: "probe",
    look: { animal: "lion", color: "indigo" },
    createdAt: "1970-01-01T00:00:00.000Z",
    createdBy: { kind: "person" },
  };
}

function refuse(message: string): never {
  throw new AdeExpectedError(message, "user");
}

/**
 * The write the caller sent, or a plain refusal. A value is accepted only
 * when `parseBotRows` (what every client reads with) would read it back, so
 * a write can never put a row on the account that the phone or the web
 * client drops.
 */
export function readBotRegistryWrite(raw: unknown): BotRegistryWrite {
  if (!isRecordObject(raw)) refuse(`That isn't a change to a ${BRAND.BOT_NOUN}.`);
  const { part, botId, value } = raw;
  if (typeof part !== "string" || !(BOT_REGISTRY_PARTS as readonly string[]).includes(part)) {
    refuse(`That isn't a part of a ${BRAND.BOT_NOUN} ${BRAND.NAME} can change.`);
  }
  if (!isBotId(botId)) refuse(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
  const key = botSettingKey(part as BotRegistryWrite["part"], botId);
  const stamp = "1970-01-01T00:00:01.000Z";
  if (part === "deleted") {
    if (!isRecordObject(value) || value.v !== 1 || typeof value.deletedAt !== "string" || !value.deletedAt.trim()) {
      refuse(`A ${BRAND.BOT_NOUN}'s delete needs the time it was deleted.`);
    }
    return { part, botId, value: { v: 1, deletedAt: value.deletedAt } };
  }
  if (part === "bot") {
    const parsed = parseBotRows([{ scope: BOT_SETTING_SCOPE, key, value, updatedAt: stamp }]);
    const readable = parsed.bots.some((bot) => bot.id === botId) || parsed.deleted.some((bot) => bot.id === botId);
    if (!readable) refuse(`That ${BRAND.BOT_NOUN} can't be saved: its name, look or id isn't one ${BRAND.NAME} can read.`);
    return { part, botId, value: value as BotRecord };
  }
  const parsed = parseBotRows([
    { scope: BOT_SETTING_SCOPE, key: botSettingKey("bot", botId), value: probeRecord(botId), updatedAt: stamp },
    { scope: BOT_SETTING_SCOPE, key, value, updatedAt: stamp },
  ]);
  if (parsed.skipped.some((skip) => skip.key === key)) {
    refuse(`That ${part} can't be saved for a ${BRAND.BOT_NOUN}: ${BRAND.NAME} can't read it back.`);
  }
  if (part === "brain") {
    const brain = value as Record<string, unknown>;
    const extra = Object.keys(brain).filter((key) => key !== "modelId" && key !== "reasoningEffort" && key !== "useApiKey" && key !== "cloudOnly");
    if (extra.length) refuse(`That model setting can't be saved for a ${BRAND.BOT_NOUN}: it holds more than a model, effort and API-key choice.`);
    if (brain.useApiKey !== undefined && brain.useApiKey !== true && brain.useApiKey !== false) {
      refuse(`That API-key setting can't be saved for a ${BRAND.BOT_NOUN}.`);
    }
    if (brain.cloudOnly !== undefined && (brain.cloudOnly !== true || brain.useApiKey !== true)) {
      refuse(`Choose a Cloud API key for this ${BRAND.BOT_NOUN}.`);
    }
    if (brain.useApiKey === true && botBrainNativeProvider(brain.modelId as string | null | undefined) === null) {
      refuse(`That API-key setting can't be saved for a ${BRAND.BOT_NOUN}: it is only for a native Claude or Codex model.`);
    }
    return {
      part,
      botId,
      value: {
        modelId: (brain.modelId as string | null | undefined) ?? null,
        reasoningEffort: (brain.reasoningEffort as string | null | undefined) ?? null,
        ...(brain.useApiKey === true ? { useApiKey: true as const } : {}),
        ...(brain.cloudOnly === true ? { cloudOnly: true as const } : {}),
      },
    } as BotRegistryWrite;
  }
  return { part, botId, value } as BotRegistryWrite;
}

/** Whether this write deletes a scout (a tombstone, or a record with `deletedAt`). */
export function isBotDeleteWrite(write: BotRegistryWrite): boolean {
  if (write.part === "deleted") return true;
  return write.part === "bot" && typeof write.value.deletedAt === "string" && write.value.deletedAt.trim().length > 0;
}

/**
 * Whether `planBotRegistryWrite` needs the current registry for this write.
 * Everything a person edits does, so a deleted scout is never written again.
 * `read` (every open) and `status` (the home brain, on change) skip the read:
 * they are frequent, and readers ignore such a row for a deleted scout.
 */
export function botRegistryWriteNeedsRegistry(write: BotRegistryWrite): boolean {
  return write.part !== "read" && write.part !== "status";
}

/** The refusal for a new scout past the account's cap, from this check or the account's own. */
export const BOTS_LIMIT_SENTENCE = `Your account has ${BOTS_MAX_PER_ACCOUNT} ${BRAND.BOTS_NOUN}, the most it can have. Delete one to make another.`;
/** The account's code for that refusal (push relay `SCOUTS_LIMIT_CODE`; keep the two the same). */
export const BOTS_LIMIT_CODE = "scouts_limit";

/**
 * The rows one write puts on the account, in the order to write them.
 *
 * - A renamed repository's CTO named by another address's id is that one CTO.
 * - A delete writes the tombstone first (final on its own), then the record
 *   with `deletedAt` when the record is known (W0's rule: both, never a remove).
 * - A new scout is refused past `BOTS_MAX_PER_ACCOUNT` live scouts.
 * - A deleted scout is never written again: readers would ignore it anyway,
 *   and saying so beats a write that seems to do nothing.
 * - A model no scout can run on (one that can't take a new message
 *   mid-turn, `botBrainRefusal`) is refused, from every screen and the CLI.
 * - A project's CTO stays with its project: only `mainAt` changes in its note.
 * - A project CTO's home also writes the old `cto.homeMachine` record in its
 *   repository's scope (each address of a renamed one), so the CTO's home
 *   check and an older desktop or phone see the move.
 *
 * `registry` is required when `botRegistryWriteNeedsRegistry(write)`.
 */
export function planBotRegistryWrite(
  named: BotRegistryWrite,
  registry: BotRegistryParse | null,
  now: () => string = () => new Date().toISOString(),
  linkingLocalScope?: string | null,
): BotRegistryRowWrite[] {
  const botId = registry?.merged?.[named.botId];
  const write = !botId ? named : named.part === "bot" ? { ...named, botId, value: { ...named.value, id: botId } } : { ...named, botId };
  const key = botSettingKey(write.part, write.botId);
  const deleted = registry?.deleted.some((bot) => bot.id === write.botId) ?? false;
  const live = registry?.bots.find((bot) => bot.id === write.botId) ?? null;

  if (isBotDeleteWrite(write)) {
    const deletedAt = write.part === "deleted" ? write.value.deletedAt : (write.value as BotRecord).deletedAt ?? now();
    const rows: BotRegistryRowWrite[] = [
      { scope: BOT_SETTING_SCOPE, key: botSettingKey("deleted", write.botId), value: { v: 1, deletedAt } },
    ];
    const record: BotRecord | null = write.part === "bot"
      ? write.value
      : live
        ? {
            v: 1,
            id: live.id,
            kind: live.kind,
            name: live.name,
            look: live.look,
            ...(live.personality ? { personality: live.personality } : {}),
            createdAt: live.createdAt,
            createdBy: live.createdBy,
          }
        : null;
    if (record) rows.push({ scope: BOT_SETTING_SCOPE, key: botSettingKey("bot", write.botId), value: { ...record, deletedAt } });
    // A renamed repository's CTO goes at every address, or the next one would show again.
    for (const [id, into] of Object.entries(registry?.merged ?? {})) {
      if (into === write.botId) rows.push({ scope: BOT_SETTING_SCOPE, key: botSettingKey("deleted", id), value: { v: 1, deletedAt } });
    }
    return rows;
  }

  if (deleted) refuse(`That ${BRAND.BOT_NOUN} was deleted, so it can't be changed.`);

  // The quick sentence; the account's own write holds the cap when two creates race (push relay `accountSettings.ts`).
  if (write.part === "bot" && !live && registry && registry.bots.length >= BOTS_MAX_PER_ACCOUNT) refuse(BOTS_LIMIT_SENTENCE);

  if (write.part === "brain") {
    const refusal = botBrainRefusal(write.value.modelId);
    if (refusal) refuse(refusal);
  }

  let value: unknown = write.value;
  if (write.part === "brain" && write.value.cloudOnly) {
    // Older hosts reject the extra field rather than applying Cloud consent
    // to a Scout that has since moved back to a personal computer.
    if (live?.home?.kind !== "cloud") refuse(`This ${BRAND.BOT_NOUN} isn't on ${BRAND.CLOUD_NAME}. Check its computer before choosing a key.`);
    const { cloudOnly: _condition, ...brain } = write.value;
    value = brain;
  }
  if (write.part === "project" && live?.kind === "cto" && live.project) {
    // Only project-open migration supplies the folder's device + project
    // scope. An ordinary registry edit cannot move a CTO to another project.
    const linkingThisCtoToItsRepo = Boolean(
      linkingLocalScope?.startsWith("local:")
      && ctoBotIdFor(linkingLocalScope) === live.id
      && !live.project.origin
      && !live.project.addresses?.length
      && accountRepoScopeKey(write.value?.origin),
    );
    if (!linkingThisCtoToItsRepo && !isSameProject(write.value, live.project)) {
      refuse(`${live.name} is ${live.project.name}'s CTO and stays with it. It can still work in other projects: ask it to.`);
    }
    // The addresses a brain proved are only ever added to (an edit may hold older ones).
    const addresses = [...new Set([...(live.project.addresses ?? []), ...(write.value?.addresses ?? [])])].sort();
    value = { ...live.project, ...write.value, ...(addresses.length ? { addresses } : {}) };
  }

  const rows: BotRegistryRowWrite[] = [{ scope: BOT_SETTING_SCOPE, key, value }];
  if (write.part === "home" && write.botId.startsWith("cto_")) {
    const scopes = new Set([accountRepoScopeKey(live?.project?.origin ?? null), ...(live?.project?.addresses ?? [])]);
    const legacy = botHomeToCtoHomeRecord(write.value as BotHome);
    for (const scope of scopes) if (scope && legacy) rows.push({ scope, key: CTO_HOME_SETTING_KEY, value: legacy });
  }
  return rows;
}

/** The registry rows out of an account settings list (any scope mix): `parseBotRows` ignores the rest. */
export function botRegistryRowsOf(rows: readonly BotRegistryRowInput[]): BotRegistryRowInput[] {
  return rows.filter((row) => row.scope === BOT_SETTING_SCOPE && typeof row.key === "string" && row.key.startsWith(BOT_SETTING_KEY_PREFIX));
}

/**
 * The `cto*` calls act on a project's CTO, which stays in its project runtime.
 * A scout id passed to one must be that project's own CTO scout; any other
 * scout lives in its home's scouts scope and is refused here with a plain
 * sentence, so an old-style call never lands on the wrong chat.
 */
export function assertProjectCtoScout(
  botId: unknown,
  project: { origin: string | null | undefined; deviceId?: string | null; projectId?: string | null },
): void {
  if (botId === undefined || botId === null || botId === "") return;
  if (!isBotId(botId)) refuse(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
  const scope = ctoBotScopeFor(project);
  // No scope to check against (no origin, device unknown): the call still
  // reaches only this project's CTO, since the id is never passed on.
  if (!scope || ctoBotIdFor(scope) === botId) return;
  refuse(`That ${BRAND.BOT_NOUN} isn't this project's CTO. Open it from ${BRAND.BOTS_TAB_LABEL}.`);
}

/* ── The account's pins (`bots.pins`) and groups (`bots.groups`) ── */

/**
 * `bots.registryWrite`'s whole input: one part of one scout
 * (`readBotRegistryWrite`), the account's pins or the account's groups. Pins
 * are accepted only when `parseBotPins` reads every id back, and groups only
 * when `parseBotGroups` reads every group and member back, so no client
 * writes a row the phone or another machine would shorten.
 */
export function readBotRegistryChange(raw: unknown): BotRegistryChange {
  if (isRecordObject(raw) && raw.part === "groups") {
    const value = raw.value;
    if (!isRecordObject(value) || value.v !== 1 || !Array.isArray(value.groups)) refuse("That isn't a list of groups.");
    const entries = value.groups as unknown[];
    if (entries.length > BOT_GROUPS_MAX) refuse(`You can have up to ${BOT_GROUPS_MAX} groups. Delete one to make another.`);
    if (entries.some((entry) => isRecordObject(entry) && Array.isArray(entry.members) && entry.members.length > BOT_GROUP_MEMBERS_MAX)) {
      refuse(`A group can hold up to ${BOT_GROUP_MEMBERS_MAX} items. Remove one to add another.`);
    }
    const readable = parseBotGroups(value);
    const matches = readable.length === entries.length && entries.every((entry, index) => {
      const group = readable[index];
      if (!isRecordObject(entry) || !group) return false;
      return entry.id === group.id
        && entry.name === group.name
        && (entry.collapsed === true) === (group.collapsed === true)
        && Array.isArray(entry.members)
        && entry.members.length === group.members.length
        && entry.members.every((member, memberIndex) => member === group.members[memberIndex]);
    });
    if (!matches) refuse(`That group can't be saved: ${BRAND.NAME} can't read it back.`);
    const groups = { v: 1 as const, groups: readable };
    if (JSON.stringify(groups).length > BOT_GROUPS_ROW_MAX_CHARS) {
      refuse("Your groups are too large to sync. Remove some items or groups and try again.");
    }
    return { part: "groups", value: groups } satisfies BotGroupsWrite;
  }
  if (!isRecordObject(raw) || raw.part !== "pins") return readBotRegistryWrite(raw);
  const value = raw.value;
  if (!isRecordObject(value) || value.v !== 1 || !Array.isArray(value.ids)) refuse("That isn't a list of pins.");
  const ids = value.ids as unknown[];
  if (ids.length > BOT_PINS_MAX) refuse(`You can pin up to ${BOT_PINS_MAX}. Unpin one to pin another.`);
  const readable = parseBotPins(value);
  if (readable.length !== ids.length) refuse(`That pin can't be saved: ${BRAND.NAME} can't read it back.`);
  return { part: "pins", value: { v: 1, ids: readable } } satisfies BotPinsWrite;
}

/** A creation always publishes the record last. No generic caller can supply unchecked rows. */
function readBotRegistryRequest(raw: unknown): BotRegistryChange[] {
  if (!isRecordObject(raw) || raw.part !== "create") return [readBotRegistryChange(raw)];
  const { botId, value } = raw;
  if (!isRecordObject(value) || !isRecordObject(value.record) || value.record.kind !== "bot"
    || value.record.deletedAt || value.record.id !== botId) refuse(`That isn't a new ${BRAND.BOT_NOUN}.`);
  const writes = [readBotRegistryWrite({ part: "home", botId, value: value.home })];
  if (value.project !== undefined) writes.push(readBotRegistryWrite({ part: "project", botId, value: value.project }));
  if (value.brain !== undefined) writes.push(readBotRegistryWrite({ part: "brain", botId, value: value.brain }));
  writes.push(readBotRegistryWrite({ part: "bot", botId, value: value.record }));
  return writes;
}

/** Whether a change is one scout's part (not the account's pins or groups). */
export function isBotScoutRegistryWrite(change: BotRegistryChange): change is BotRegistryWrite {
  return change.part !== "pins" && change.part !== "groups";
}

/** Whether `planBotRegistryChange` needs the current registry: pins and groups never do. */
export function botRegistryChangeNeedsRegistry(change: BotRegistryChange): boolean {
  return isBotScoutRegistryWrite(change) && botRegistryWriteNeedsRegistry(change);
}

/** The rows one change puts on the account (`planBotRegistryWrite` for a scout's part). */
export function planBotRegistryChange(change: BotRegistryChange, registry: BotRegistryParse | null, linkingLocalScope?: string | null): BotRegistryRowWrite[] {
  if (change.part === "pins") return [{ scope: BOT_SETTING_SCOPE, key: BOT_PINS_SETTING_KEY, value: change.value }];
  if (change.part === "groups") return [{ scope: BOT_SETTING_SCOPE, key: BOT_GROUPS_SETTING_KEY, value: change.value }];
  return planBotRegistryWrite(change, registry, undefined, linkingLocalScope);
}

/* ── A batch: every row checked before the first one is written ── */

/**
 * How a batch is written. `cloudTransfer`: a cloud-to-cloud recovery or
 * transfer (`cloudScoutHandoff`, a legacy scout of a removed computer) moves a
 * scout's home onto DAEX Cloud without a choice of its own, so that home move
 * is not checked (see `planBotRegistryBatch`).
 */
export type BotRegistryWriteOptions = { cloudTransfer?: boolean };

/** On a Cloud brain a local device id (including `scouts home this`) still
 * names a Cloud home. Older records can name the machine key instead. */
export type ScoutCloudMachine = { deviceId: string | null; machineKey: string | null; instanceId: string | null };

type NativeProvider = NonNullable<ReturnType<typeof botBrainNativeProvider>>;
type CloudKeyStatus = Pick<CloudAccountSignIn, "id" | "saved" | "method" | "eligibleForExplicitUse" | "rejectedAt" | "enabled">;
export type ReadScoutCloudKeys = () => Promise<{ unknown: boolean; signIns: CloudKeyStatus[] } | null>;

/** `plans`: the scouts that run on a subscription, each with its refusal while the plan switch is off (`providerPlans.ts`). */
async function checkCloudSignIns(providers: Set<NativeProvider>, plans: ReadonlyMap<NativeProvider, string>, read: ReadScoutCloudKeys): Promise<void> {
  // Account Cloud sign-ins include dedicated slots, scope exclusions and rejection
  // of this key revision. An explicit Scout choice needs no automatic billing consent.
  const answer = await read().catch(() => null);
  if (!answer || answer.unknown !== false || !Array.isArray(answer.signIns)) {
    throw new AdeExpectedError(`Couldn't confirm the ${providers.size ? "API key" : "sign-in"} on ${BRAND.CLOUD_NAME}. Try again.`, "network");
  }
  for (const [provider, refusal] of plans) if (providerPlanRow(answer.signIns, provider)?.enabled !== true) refuse(refusal);
  for (const provider of providers) {
    const key = answer.signIns.find((entry) => entry?.id === provider);
    if (key?.method !== "key" || key.saved !== true || key.rejectedAt || key.eligibleForExplicitUse !== true) {
      const vendor = provider === "claude" ? "Anthropic" : "OpenAI";
      refuse(`This ${BRAND.BOT_NOUN} needs an available ${vendor} API key on ${BRAND.CLOUD_NAME}. Check the key in Settings or choose another model.`);
    }
  }
}

/** The refusal for a Cloud scout on a native subscription while that provider's plan switch is off: then subscriptions run only in CLI sessions there. */
function cloudSubscriptionRefusal(modelId: string | null, moving = false): string {
  const subscription = botBrainNativeProvider(modelId) === "codex" ? "ChatGPT or Codex subscription" : "Claude subscription";
  const reason = `A ${BRAND.BOT_NOUN} on ${BRAND.CLOUD_NAME} can't use a ${subscription}.`;
  return moving
    ? `${reason} Choose another provider’s model first. After moving, select this model and its API key in General under Model.`
    : `${reason} Turn on its API key for this model, or pick another model or a computer of your own.`;
}

/**
 * The rows one batch puts on the account, planned as one. Each change is
 * planned against the registry the earlier ones leave (the store writes them
 * one after another), so the result is what a sequence of single writes would
 * leave. Nothing is returned unless the whole batch passes, so a refusal from
 * any change, or the check below, writes none of it.
 *
 * Cloud check (the CLI-only rule): a scout whose final home is DAEX Cloud may
 * keep a native Claude or Codex model without a usable Cloud key only while that
 * provider's plan switch is on (`providerPlans.ts`).
 * The check runs only for a scout the batch
 * (a) sets a model on, (b) creates, or (c) moves onto Cloud from another home.
 * A scout already on Cloud whose home a batch leaves alone is not checked, and
 * neither is a personal or remote personal home, a non-native model, or a home
 * with no model yet (a Cloud computer's default there is never a native
 * subscription, see `defaultBackgroundModelId`). The creation order (`home`, then `brain`, then `bot`) is
 * covered: the model step sees the home row the earlier step wrote.
 */
export function planBotRegistryBatch(
  changes: readonly BotRegistryChange[],
  rows: readonly BotRegistryRowInput[],
  options: BotRegistryWriteOptions & {
    linkingLocalScope?: string | null;
    readCloudKeys?: ReadScoutCloudKeys;
    localCloud?: () => ScoutCloudMachine;
  } = {},
): BotRegistryRowWrite[] | Promise<BotRegistryRowWrite[]> {
  if (!changes.some(botRegistryChangeNeedsRegistry)) return changes.flatMap((change) => planBotRegistryChange(change, null));
  const keyOf = (row: { scope: string; key: string }) => `${row.scope}\u0000${row.key}`;
  // The newest row of each key, as `parseBotRows` picks it.
  const current = new Map<string, BotRegistryRowInput>();
  for (const row of rows) {
    const held = current.get(keyOf(row));
    if (!held || botRegistryRowStamp(row) >= botRegistryRowStamp(held)) current.set(keyOf(row), row);
  }
  const prior = new Map(current);
  const liveBefore = parseBotRows([...prior.values()]);
  const planned: BotRegistryRowWrite[] = [];
  let local: ScoutCloudMachine | undefined;
  const matchingLocalCloud = (deviceId: unknown): ScoutCloudMachine | null => {
    if (!options.localCloud || typeof deviceId !== "string" || !deviceId) return null;
    local ??= options.localCloud();
    return deviceId === local.deviceId || deviceId.toLowerCase() === local.machineKey?.toLowerCase() ? local : null;
  };
  for (let change of changes) {
    const registry = planned.length ? parseBotRows([...current.values()]) : liveBefore;
    if (change.part === "home" && change.value.kind === "machine") {
      // Persist the Cloud identity so a later edit from another computer sees it too.
      const { deviceId, name, chosenAt } = change.value;
      const cloud = matchingLocalCloud(deviceId);
      if (cloud) change = { ...change, value: { kind: "cloud", ...cloud, name, chosenAt } };
    }
    for (const row of planBotRegistryChange(change, registry, options.linkingLocalScope)) {
      planned.push(row);
      // Replaces the key's row: this row is the newest one now.
      current.set(keyOf(row), { scope: row.scope, key: row.key, value: row.value });
    }
  }

  const moved = new Set<string>();
  const brained = new Set<string>();
  const made = new Set<string>();
  for (const row of planned) {
    const named = row.scope === BOT_SETTING_SCOPE ? parseBotSettingKey(row.key) : null;
    if (!named?.part) continue;
    if (named.part === "home") moved.add(named.id);
    else if (named.part === "brain") brained.add(named.id);
    else if (named.part === "bot" && !(isRecordObject(row.value) && row.value.deletedAt) && !liveBefore.bots.some((bot) => bot.id === named.id)
      && !liveBefore.deleted.some((gone) => gone.id === named.id)) made.add(named.id);
  }
  const valueOf = (values: ReadonlyMap<string, BotRegistryRowInput>, part: BotRegistryPart, id: string): unknown => {
    const row = values.get(keyOf({ scope: BOT_SETTING_SCOPE, key: botSettingKey(part, id) }));
    return row?.deleted ? undefined : row?.value;
  };
  const required = new Set<NativeProvider>();
  const plans = new Map<NativeProvider, string>();
  for (const id of new Set([...moved, ...brained, ...made])) {
    const home = valueOf(current, "home", id);
    const priorHome = valueOf(prior, "home", id);
    const live = liveBefore.bots.find((bot) => bot.id === id);
    if (!isRecordObject(home) || (home.kind !== "cloud" && !(home.kind === "machine" && matchingLocalCloud(home.deviceId)))) continue;
    const wasCloud = isRecordObject(priorHome) && priorHome.kind === "cloud";
    // A size edit or clearing a dead computer's ids leaves it on Cloud.
    // Choosing a different computer is a move, except during recovery.
    const replacesCloud = wasCloud && ["instanceId", "machineKey", "deviceId"].some((key) => home[key] && home[key] !== priorHome[key]);
    const changesCloud = brained.has(id) || made.has(id) || (moved.has(id) && !options.cloudTransfer && (!wasCloud || replacesCloud));
    if (!changesCloud) continue;
    const brain = valueOf(current, "brain", id);
    const modelId = isRecordObject(brain) && typeof brain.modelId === "string" ? brain.modelId : null;
    const provider = botBrainNativeProvider(modelId);
    if (!provider) continue;
    if (isRecordObject(brain) && brain.useApiKey === true) required.add(provider);
    else plans.set(provider, cloudSubscriptionRefusal(modelId, !!live && moved.has(id) && !wasCloud));
  }
  // Personal homes, non-native models and unrelated writes remain synchronous.
  if (!required.size && !plans.size) return planned;
  if (!options.readCloudKeys) refuse([...plans.values()][0] ?? `Couldn't confirm the API key on ${BRAND.CLOUD_NAME}. Try again.`);
  return checkCloudSignIns(required, plans, options.readCloudKeys).then(() => planned);
}

/** Desktop IPC and hosted web share the same preflight and structured refusals.
 * The renderer rolls an optimistic home/model edit back on a rejected result. */
export async function prepareBotRegistryRequest(
  raw: unknown,
  readRows: () => Promise<AccountSettingsResult<readonly BotRegistryRowInput[]>>,
  readCloudKeys: ReadScoutCloudKeys,
): Promise<AccountSettingsResult<{ rows: BotRegistryRowWrite[]; createdId?: string }>> {
  try {
    const changes = readBotRegistryRequest(raw);
    if (!changes.some(botRegistryChangeNeedsRegistry)) {
      return { ok: true, value: { rows: planBotRegistryChange(changes[0], null) } };
    }
    const before = await readRows();
    if (!before.ok) return before;
    // Desktop and web persist rows individually. Only an unpublished Scout
    // can stage a home and a key this way, even when retrying a creation.
    if (isRecordObject(raw) && raw.part === "create" && parseBotRows(before.value).bots.some((bot) => bot.id === raw.botId)) {
      refuse(`This ${BRAND.BOT_NOUN} already exists. Change its model and computer separately.`);
    }
    const writes = planBotRegistryBatch(changes, before.value, { readCloudKeys });
    const rows = await writes;
    if (!Array.isArray(writes)) {
      // The key lookup crossed the network. Don't apply a stale plan after a
      // delete, move or model change. Ignore frequent status and read updates.
      const current = await readRows();
      if (!current.ok) return current;
      assertBotRegistryUnchanged(before.value, current.value);
    }
    const bot = changes.find((change) => change.part === "bot");
    const createdId = bot && !bot.value.deletedAt && !parseBotRows(before.value).bots.some((entry) => entry.id === bot.botId)
      ? bot.botId : undefined;
    return { ok: true, value: { rows, createdId } };
  } catch (error) {
    if (error instanceof AdeExpectedError) return { ok: false, rejected: true, message: error.message };
    throw error;
  }
}

export function assertBotRegistryUnchanged(before: readonly BotRegistryRowInput[], current: readonly BotRegistryRowInput[]): void {
  const relevant = (rows: readonly BotRegistryRowInput[]) => botRegistryRowsOf(rows)
    .filter((row) => /^bots\.(bot|project|home|brain|deleted)\./.test(row.key))
    .map((row) => JSON.stringify([row.key, row.deleted, row.value]))
    .sort();
  if (JSON.stringify(relevant(before)) !== JSON.stringify(relevant(current))) {
    refuse(`Your ${BRAND.BOTS_NOUN} changed while checking the sign-in. Try again.`);
  }
}
