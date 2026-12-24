import React, { useMemo, useState } from "react";
import { cloudCatalogOf, cloudHoursLeftMilli, type CloudAccountState } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { cloudAdsViewOf, cloudPricingOf, cloudRateText, cloudTierRatePair } from "../../../shared/cloudAdPriceWords";
import { cloudLaneStartBlock } from "../../../shared/cloudLaneLaunch";
import { cloudTierOfMachine, cloudTierRank, cloudTiers, type CloudTier, type CloudTierId } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { sameMachineKey } from "../../../shared/machineAddress";
import type { BotHome, BotSummary } from "../../../shared/types/bots";
import { ipcErrorMessage } from "../../lib/format";
import { writeBotPart } from "../../state/botsStore";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { CloudSizeButton } from "../chat/AdeCloudComposerParts";
import { CloudTierChangeDialog } from "../cloudLane/CloudTierChangeDialog";
import { useCloudMachines } from "../remoteTargets/useCloudMachines";
import { MachinePlatformLogo } from "../remoteTargets/MachineIdentity";
import { ModernRow, ModernRows } from "../settings/primitives";

/**
 * The size of a scout's own DAEX Cloud computer: picked before the computer
 * exists (the new-scout and Move sheets, its Computer settings), then read
 * from the computer and changed with the lanes' size dialog.
 */

/** A scout's computer starts Small unless the person picks another size: the big work goes to lanes. */
export const SCOUT_CLOUD_SIZE_DEFAULT: CloudTierId = "small";

/** The size a scout's next computer starts at. */
export function scoutCloudSizeOf(home: BotHome | null): CloudTierId {
  return (home?.kind === "cloud" ? home.sizeId : null) ?? SCOUT_CLOUD_SIZE_DEFAULT;
}

/** Why a computer of this size can't start now, in a few words; null when it can. */
export function scoutCloudSizeBlock(account: CloudAccountState | null, sizeId: CloudTierId): string | null {
  return cloudLaneStartBlock(account, { newLane: false, sizeId, personMessage: true })?.short ?? null;
}

function useSizeFacts(account: CloudAccountState | null) {
  const tiers = useMemo(() => cloudTiers(cloudCatalogOf(account)), [account]);
  const words = useMemo(() => cloudUnitWords(account), [account]);
  const priced = useMemo(() => (cloudPricingOf(account) ? { view: cloudAdsViewOf(account) } : null), [account]);
  const price = (tier: CloudTier) => cloudRateText(cloudTierRatePair(tier), priced?.view ?? null, words);
  return { tiers, words, priced, price };
}

/** A scout's computer keeps its kind for life (`bot_move_unsupported`), so the size it can change to later is said up front. */
function laterLine(tier: CloudTier, tiers: readonly CloudTier[]): string | null {
  const other = tiers.find((entry) => entry.type === tier.type && entry.id !== tier.id);
  if (!other) return null;
  return `Can ${cloudTierRank(other.id) > cloudTierRank(tier.id) ? "grow" : "shrink"} to ${other.label} later`;
}

/** The size of a scout's computer that isn't made yet: what it is, what it costs, and the lanes' size menu. */
export function ScoutCloudSizePick({ account, sizeId, onChoose, disabled = false, testId }: {
  account: CloudAccountState | null;
  sizeId: CloudTierId;
  onChoose: (sizeId: CloudTierId) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const { tiers, words, priced, price } = useSizeFacts(account);
  const tier = tiers.find((entry) => entry.id === sizeId) ?? null;
  if (!tier) return null;
  const block = scoutCloudSizeBlock(account, sizeId);
  return (
    <div className="ade-scout-size" data-testid={testId}>
      <MachinePlatformLogo platform="linux" size={18} />
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium text-fg">{`Linux · ${tier.cpu} CPU · ${tier.memoryGb} GB`}</div>
        <div className="text-[11px] text-[var(--kit-text-3)]">
          {block
            ? <span className="text-[var(--kit-warn)]">{block}</span>
            : [price(tier), laterLine(tier, tiers)].filter(Boolean).join(". ")}
        </div>
      </div>
      <span className="ade-scout-size-button">
        <CloudSizeButton
          tiers={tiers}
          tierId={sizeId}
          onChoose={onChoose}
          disabled={disabled}
          hoursLeftMilli={account ? cloudHoursLeftMilli(account) : null}
          words={words}
          priced={priced}
        />
      </span>
    </div>
  );
}

/** The Size row of a scout's Computer settings: the pick before its computer exists, else what it runs on now. */
export function ScoutCloudSizeRow({ bot, starting }: { bot: BotSummary; starting: boolean }) {
  const home = bot.home?.kind === "cloud" ? bot.home : null;
  const made = Boolean(home?.instanceId || home?.machineKey);
  const account = useCloudAccount(home != null);
  const { result } = useCloudMachines(made);
  const { tiers, words, priced, price } = useSizeFacts(account);
  const [error, setError] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  if (!home) return null;

  const machine = made && result?.state === "ok"
    ? result.machines.find((entry) => entry.instanceId === home.instanceId || sameMachineKey(entry.machineKey ?? null, home.machineKey)) ?? null
    : null;
  const tier = made
    ? machine ? cloudTierOfMachine(machine, tiers) : null
    : tiers.find((entry) => entry.id === scoutCloudSizeOf(home)) ?? null;
  const specs = tier ? `Linux · ${tier.cpu} CPU · ${tier.memoryGb} GB · ${price(tier)}` : null;
  const hint = error
    ? <span style={{ color: "var(--kit-crit)" }}>{error}</span>
    : specs ?? (made && result && !machine ? `Couldn't read its size from ${BRAND.CLOUD_NAME}.` : "Reading its size…");

  const pick = (sizeId: CloudTierId) => {
    setError(null);
    void writeBotPart({ part: "home", botId: bot.id, value: { ...home, sizeId } })
      .catch((err) => setError(ipcErrorMessage(err) || "Couldn't save."));
  };

  return (
    <>
      <ModernRows>
        <ModernRow
          leading={<MachinePlatformLogo platform="linux" size={20} />}
          title={tier ? `${tier.label} computer` : "Size"}
          hint={hint}
          control={made ? (
            <button
              type="button"
              className="kit-btn"
              data-size="sm"
              disabled={!machine}
              onClick={() => setChanging(true)}
              data-testid="bot-settings-size-button"
            >
              Change size…
            </button>
          ) : tiers.length > 0 ? (
            <span className="ade-scout-size-button">
              <CloudSizeButton
                tiers={tiers}
                tierId={scoutCloudSizeOf(home)}
                onChoose={pick}
                disabled={starting}
                hoursLeftMilli={account ? cloudHoursLeftMilli(account) : null}
                words={words}
                priced={priced}
              />
            </span>
          ) : null}
        />
      </ModernRows>
      {changing && machine ? (
        <CloudTierChangeDialog instanceId={machine.instanceId} laneName={bot.name} sameKindOnly onClose={() => setChanging(false)} />
      ) : null}
    </>
  );
}
