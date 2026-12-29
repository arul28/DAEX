import React, { useMemo, useRef, useState } from "react";
import { BRAND } from "../../../shared/brand";
import type { CloudAccountState } from "../../../shared/adeCloud";
import { cloudAccountComputers } from "../../../shared/cloudComputerLimit";
import type { CloudSizeId } from "../../../shared/cloudTiers";
import { defaultBotLookFor, newBotId, normalizeBotName } from "../../../shared/botRegistry";
import {
  BOTS_MAX_PER_ACCOUNT,
  type BotId,
  type BotLook,
  type BotProjectNote,
  type BotRecord,
  type BotSummary,
} from "../../../shared/types/bots";
import { botsSnapshot, noteBotMade, refreshBots, useBotIds } from "../../state/botsStore";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { retryCloudAccountRead, useCloudAccount, useCloudAccountReadFailed } from "../../state/cloudAccountStore";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice/Banner";
import { unattendedProviderOf, useUnattendedKey } from "../shared/UnattendedSignIn";
import { BotBrainPicker, useBotHomeModelOptions } from "./BotBrainPicker";
import { useBotWhereOptions, type BotWhereOption } from "./botWhereOptions";
import { SCOUT_CLOUD_SIZE_DEFAULT, ScoutCloudSizePick, scoutCloudSizeBlock, withScoutCloudSize } from "./ScoutCloudSize";

export type CloudPlanState = "off" | "reading" | "failed" | "known";
export type BrainPick = { useApiKey?: true; whereId: string; modelId: string; reasoningEffort: string | null };

/** The cloud cost line: how many of the plan's computers are in use, from the account as already read. */
export function botCloudComputersLine(
  computers: { total: number; limit: number } | null,
): { text: string; full: boolean } | null {
  if (!computers) return null;
  const { total, limit } = computers;
  if (limit <= 0) return { text: "Gets its own cloud computer · your plan has none", full: true };
  if (total >= limit) return { text: `Needs its own cloud computer · all ${limit} of yours are in use`, full: true };
  return { text: `Gets its own cloud computer · ${total} of your ${limit} in use`, full: false };
}

/** Resolves whether DAEX Cloud home readiness is known before allowing creation. Never fails open. */
export function resolveCloudPlanState(args: {
  cloudPicked: boolean;
  cloudOn: boolean;
  hasCloudLine: boolean;
  cloudReadFailed: boolean;
}): CloudPlanState {
  if (!args.cloudPicked) return "known";
  if (!args.cloudOn) return "off";
  if (args.hasCloudLine) return "known";
  return args.cloudReadFailed ? "failed" : "reading";
}

/**
 * Writes a new scout's sub-rows (`home`, `project`, `brain`) BEFORE its `bot`
 * record so a dropped connection mid-setup never leaves a half-created "No home
 * yet" scout in the list (`parseBotRows` ignores sub-rows until `bot` exists).
 */
export async function createScoutInRegistry(args: {
  id: BotId;
  isRetry: boolean;
  cleanName: string;
  look: BotLook;
  where: BotWhereOption;
  /** The size of its DAEX Cloud computer; unused for a home on a person's computer. */
  cloudSizeId: CloudSizeId;
  projectNote: BotProjectNote;
  brain: BrainPick | null;
}): Promise<BotSummary> {
  const api = window.ade?.bots;
  if (!api) throw new Error(`This build can't make ${BRAND.BOTS_NOUN} yet.`);
  const createdAt = new Date().toISOString();
  const record: BotRecord = {
    v: 1,
    id: args.id,
    kind: "bot",
    name: args.cleanName,
    look: args.look,
    createdAt,
    createdBy: { kind: "person" },
    deletedAt: null,
  };
  const picked = args.where.home();
  const home = picked.kind === "cloud" ? withScoutCloudSize(picked, args.cloudSizeId) : picked;
  const homeWrite = await api.registryWrite({ part: "home", botId: args.id, value: home });
  if (!homeWrite.ok) throw new Error(homeWrite.message ?? `Couldn't save where the ${BRAND.BOT_NOUN} lives.`);
  if (args.projectNote || args.isRetry) {
    const projectWrite = await api.registryWrite({ part: "project", botId: args.id, value: args.projectNote ?? null });
    if (!projectWrite.ok) throw new Error(projectWrite.message ?? "Couldn't save its project.");
  }
  if (args.brain || args.isRetry) {
    const brainWrite = await api.registryWrite({
      part: "brain",
      botId: args.id,
      value: args.brain
        ? { modelId: args.brain.modelId, reasoningEffort: args.brain.reasoningEffort, ...(args.brain.useApiKey ? { useApiKey: true as const } : {}) }
        : { modelId: null, reasoningEffort: null },
    });
    if (!brainWrite.ok) throw new Error(brainWrite.message ?? "Couldn't save its model.");
  }
  const wrote = await api.registryWrite({ part: "bot", botId: args.id, value: record });
  if (!wrote.ok) throw new Error(wrote.message ?? `Couldn't make the ${BRAND.BOT_NOUN}.`);
  const summary: BotSummary = {
    ...record,
    project: args.projectNote,
    home,
    brain: args.brain ? { modelId: args.brain.modelId, reasoningEffort: args.brain.reasoningEffort, ...(args.brain.useApiKey ? { useApiKey: true as const } : {}) } : null,
    muted: false,
    status: null,
    readSeq: 0,
  };
  noteBotMade(summary);
  void refreshBots();
  return summary;
}

/** Shared look, home, model, cloud-limit, and retry-safe creation state for scout setup surfaces. */
export function useScoutSetupForm({
  name,
  disabledHome = false,
}: {
  name: string;
  /** True when adopting an existing chat whose home is fixed. */
  disabledHome?: boolean;
}) {
  const { options: whereOptions, localDeviceId, web } = useBotWhereOptions();
  const count = useBotIds().length;
  const [pickedLook, setPickedLook] = useState<BotLook | null>(null);
  const [whereId, setWhereId] = useState<string | null>(null);
  const [brainPick, setBrainPick] = useState<BrainPick | null>(null);
  const [cloudSizeId, setCloudSizeId] = useState<CloudSizeId>(SCOUT_CLOUD_SIZE_DEFAULT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<BotId | null>(null);
  const pendingIdRef = useRef<BotId | null>(null);

  const takenLooks = useMemo(() => [...botsSnapshot().byId.values()].map((bot) => bot.look), []);
  const look = pickedLook ?? defaultBotLookFor(name.trim().toLowerCase() || "scout", takenLooks);

  const defaultWhere = whereOptions.find((option) => option.id === (web ? "cloud" : "this"))?.id ?? whereOptions[0]?.id ?? null;
  const where = whereOptions.find((option) => option.id === (whereId ?? defaultWhere)) ?? null;
  const brainModels = useBotHomeModelOptions(disabledHome ? null : where?.models ?? null);
  const brain = brainPick && where && brainPick.whereId === where.id && brainModels.availableModelIds.includes(brainPick.modelId)
    ? brainPick
    : null;

  const full = count >= BOTS_MAX_PER_ACCOUNT;
  const cleanName = normalizeBotName(name);
  const cloudPicked = !disabledHome && where?.id === "cloud";
  const cloudAccount = useCloudAccount(cloudPicked);
  const cloudOn = useAdeCloudEnabled(cloudPicked);
  const cloudReadFailed = useCloudAccountReadFailed(cloudPicked);
  const cloudLine = cloudPicked ? botCloudComputersLine(cloudAccountComputers(cloudAccount)) : null;
  const cloudState = resolveCloudPlanState({
    cloudPicked,
    cloudOn,
    hasCloudLine: Boolean(cloudLine),
    cloudReadFailed,
  });
  const cloudFull = cloudLine?.full ?? false;
  // A Cloud Scout cannot open the subscription CLI. Resolve the selected
  // key before provisioning its computer, even if the key was since removed.
  const keyProvider = cloudPicked && brain ? unattendedProviderOf(brain.modelId) : null;
  const cloudKey = useUnattendedKey(keyProvider ?? "codex", "cloud", Boolean(keyProvider && brain?.useApiKey));
  const needsKey = keyProvider !== null && (!brain?.useApiKey || cloudKey.status !== "ready");
  const homeBlocked = !disabledHome && (needsKey || !where || cloudFull || cloudState !== "known" || (cloudPicked && scoutCloudSizeBlock(cloudAccount, cloudSizeId) != null));

  const createScout = async (projectNote: BotProjectNote): Promise<BotSummary | null> => {
    if (!where || !cleanName || homeBlocked) return null;
    setBusy(true);
    setError(null);
    const isRetry = Boolean(pendingIdRef.current);
    const id = pendingIdRef.current ?? newBotId();
    pendingIdRef.current = id;
    setPendingId(id);
    try {
      const summary = await createScoutInRegistry({
        id,
        isRetry,
        cleanName,
        look,
        where,
        cloudSizeId,
        projectNote,
        brain,
      });
      pendingIdRef.current = null;
      setPendingId(null);
      return summary;
    } catch (err) {
      setError(err instanceof Error ? err.message : `Couldn't make the ${BRAND.BOT_NOUN}.`);
      void refreshBots();
      setBusy(false);
      return null;
    }
  };

  return {
    whereOptions,
    localDeviceId,
    look,
    setPickedLook,
    where,
    setWhereId,
    brainModels,
    brain,
    setBrainPick,
    full,
    cleanName,
    cloudState,
    cloudLine,
    cloudFull,
    cloudSize: { account: cloudAccount, sizeId: cloudSizeId, onChoose: setCloudSizeId },
    homeBlocked,
    busy,
    setBusy,
    error,
    setError,
    pendingId,
    createScout,
  };
}

export function ScoutWhereAndBrainFields({
  whereOptions,
  where,
  onSelectWhere,
  cloudState,
  cloudLine,
  cloudFull,
  cloudSize,
  onUpgradeCloud,
  brain,
  brainModels,
  busy,
  onChangeBrain,
  showUnreadHint = false,
  testIdPrefix,
}: {
  whereOptions: BotWhereOption[];
  where: BotWhereOption | null;
  onSelectWhere: (id: string) => void;
  cloudState: CloudPlanState;
  cloudLine: { text: string; full: boolean } | null;
  cloudFull: boolean;
  /** The size its DAEX Cloud computer starts at, shown while that home is picked. */
  cloudSize: { account: CloudAccountState | null; sizeId: CloudSizeId; onChoose: (sizeId: CloudSizeId) => void };
  onUpgradeCloud: () => void;
  brain: BrainPick | null;
  brainModels: ReturnType<typeof useBotHomeModelOptions>;
  busy: boolean;
  onChangeBrain: (pick: BrainPick) => void;
  showUnreadHint?: boolean;
  testIdPrefix?: string;
}) {
  const tid = (suffix: string) => (testIdPrefix ? `${testIdPrefix}-${suffix}` : undefined);
  return (
    <>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="ade-bot-field-label mb-1.5">Where it lives</legend>
        <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Where it lives">
          {whereOptions.map((option) => {
            const selected = option.id === where?.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={busy}
                tabIndex={selected || (!where && option === whereOptions[0]) ? 0 : -1}
                onKeyDown={(event) => {
                  const delta = ["ArrowRight", "ArrowDown"].includes(event.key) ? 1
                    : ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 0;
                  if (!delta) return;
                  event.preventDefault();
                  const index = (whereOptions.indexOf(option) + delta + whereOptions.length) % whereOptions.length;
                  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
                  onSelectWhere(whereOptions[index]!.id);
                }}
                onClick={() => onSelectWhere(option.id)}
                className={cn("ade-bot-where disabled:opacity-50", selected && "is-selected")}
              >
                <span className="ade-bot-where-icon">{option.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-medium text-fg">{option.label}</span>
                    {option.id === "cloud" ? (
                      <span className="ade-bot-pill">Always on</span>
                    ) : option.id === "this" ? (
                      <span className="ade-bot-pill">Instant</span>
                    ) : null}
                  </span>
                  {option.detail ? <span className="block truncate text-[11px] text-[var(--kit-text-3)]">{option.detail}</span> : null}
                </span>
                <span className="ade-bot-where-dot" aria-hidden />
              </button>
            );
          })}
        </div>
        {cloudState === "reading" ? (
          <div className="ade-bot-cloud-note" role="status" data-testid={tid("cloud-reading")}>
            {`Reading your ${BRAND.CLOUD_NAME} plan…`}
          </div>
        ) : cloudState === "failed" || cloudState === "off" ? (
          <Banner
            layout="inline"
            testId={tid("cloud-failed")}
            model={{
              id: `${testIdPrefix ?? "scout"}-cloud-plan-error`,
              tone: "error",
              title: cloudState === "off"
                ? `${BRAND.CLOUD_NAME} isn't available in this window.`
                : `Couldn't read your ${BRAND.CLOUD_NAME} plan.`,
              ...(cloudState === "failed"
                ? { actions: [{ label: "Retry", onClick: retryCloudAccountRead }] }
                : {}),
              report: cloudState === "off" ? false : undefined,
            }}
          />
        ) : null}
        {where?.id === "cloud" && cloudState === "known" && !cloudFull ? (
          <ScoutCloudSizePick {...cloudSize} disabled={busy} testId={tid("cloud-size")} />
        ) : null}
        {cloudLine ? (
          <div className={cn("ade-bot-cloud-note", cloudFull && "ade-bot-cloud-note--warn")} data-testid={tid("cloud-line")}>
            <span className="min-w-0 flex-1">{cloudLine.text}</span>
            {cloudFull ? (
              <button type="button" className="ade-bot-inline-btn" onClick={onUpgradeCloud}>
                Upgrade
              </button>
            ) : null}
          </div>
        ) : null}
      </fieldset>

      {where ? (
        <div className="flex flex-col gap-1.5" data-testid={tid("brain")}>
          <span className="ade-bot-field-label">Brain <span className="ade-bot-field-opt">optional</span></span>
          <BotBrainPicker
            modelId={brain?.modelId ?? ""}
            reasoningEffort={brain?.reasoningEffort ?? null}
            availableModelIds={brainModels.availableModelIds}
            signInHome={where.models?.kind === "cloud" ? "cloud" : where.models?.pin ?? null}
            useApiKey={brain?.useApiKey}
            modelsFromAccount={where.models?.kind === "cloud" || brainModels.machineUnread}
            disabled={busy || brainModels.loadingModels || brainModels.availableModelIds.length === 0}
            emptyLabel={brainModels.loadingModels ? "Reading its models…" : brainModels.availableModelIds.length ? "Choose automatically" : "No models signed in there"}
            onChange={(modelId, reasoningEffort, useKey) => onChangeBrain({ whereId: where.id, modelId, reasoningEffort, ...(useKey ? { useApiKey: true } : {}) })}
          />
          {showUnreadHint && brainModels.machineUnread ? (
            <span className="px-0.5 text-[11px] text-[var(--kit-text-3)]" data-testid={tid("brain-unread")}>
              {`Couldn't read ${where.label}'s sign-ins. Showing ${BRAND.CLOUD_NAME}'s models instead.`}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
