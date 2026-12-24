import React, { useMemo, useState } from "react";
import { cloudCatalogOf, cloudHoursLeftMilli, cloudStatusCharged, type CloudAccountState, type CloudMachine } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import {
  cloudAdsViewOf,
  cloudComputerPriceOf,
  cloudFullPriceReasonLine,
  cloudPriceNowRate,
  cloudPriceNowText,
  cloudPricingOf,
  cloudRateText,
  cloudTierRatePair,
} from "../../../shared/cloudAdPriceWords";
import { cloudLaneStartBlock } from "../../../shared/cloudLaneLaunch";
import { cloudTierOfMachine, cloudTierRank, cloudTiers, type CloudTier, type CloudTierId } from "../../../shared/cloudTiers";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { sameMachineKey } from "../../../shared/machineAddress";
import type { BotHome, BotSummary } from "../../../shared/types/bots";
import { ipcErrorMessage } from "../../lib/format";
import { botsSnapshot, writeBotPart } from "../../state/botsStore";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { CloudSizeButton } from "../chat/AdeCloudComposerParts";
import { CloudTierChangeDialog } from "../cloudLane/CloudTierChangeDialog";
import { refreshCloudMachines, useCloudMachines } from "../remoteTargets/useCloudMachines";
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

/** A DAEX Cloud home that names no computer yet. */
export function isUnmadeCloudHome(home: BotHome | null): boolean {
  return home?.kind === "cloud" && !home.instanceId && !home.machineKey;
}

/**
 * The scout's own DAEX Cloud computer: the one its home names, else the one
 * made for it (its home doesn't name it yet, or it moved away and the computer
 * is still there; the server hands that one back instead of making another).
 * No `machine` means there is none only once the list was `read`: one that
 * failed (the last refresh too), or came back without the computers, says
 * nothing about them.
 */
export function useScoutCloudComputer(bot: BotSummary, on: boolean): { machine: CloudMachine | null; list: "reading" | "failed" | "read" } {
  const { result, loading, loadError } = useCloudMachines(on);
  if (!on) return { machine: null, list: "read" };
  const answered = result?.state === "ok" && !result.computersUnread;
  const home = bot.home?.kind === "cloud" && !isUnmadeCloudHome(bot.home) ? bot.home : null;
  const machine = (answered ? result.machines : []).find((entry) => home
    ? entry.instanceId === home.instanceId || sameMachineKey(entry.machineKey ?? null, home.machineKey)
    : entry.botId === bot.id) ?? null;
  if (machine || (answered && !loadError)) return { machine, list: "read" };
  return { machine: null, list: loading || (!result && !loadError) ? "reading" : "failed" };
}

/** Whether DAEX Cloud is making this scout's computer now, from any of the person's devices. */
async function scoutComputerStarting(botId: string): Promise<boolean> {
  const listed = await window.ade?.adeCloud?.accountCall?.({ call: "activeLaunches", botId });
  if (!listed?.ok) throw new Error(`Couldn't reach ${BRAND.CLOUD_NAME}. Try again.`);
  return (listed.result?.launches ?? []).some((launch) => launch.bot?.botId === botId && launch.state !== "failed" && launch.state !== "cancelled");
}

function useSizeFacts(account: CloudAccountState | null) {
  const tiers = useMemo(() => cloudTiers(cloudCatalogOf(account)), [account]);
  const words = useMemo(() => cloudUnitWords(account), [account]);
  const priced = useMemo(() => (cloudPricingOf(account) ? { view: cloudAdsViewOf(account) } : null), [account]);
  const price = (tier: CloudTier) => cloudRateText(cloudTierRatePair(tier), priced?.view ?? null, words);
  // Using credits: the server's price for this computer, which can be the full one while ads are on, and why. Else its size's.
  const priceOf = (machine: CloudMachine | null, tier: CloudTier): { text: string; reason: string | null } => {
    const listed = machine && cloudStatusCharged(machine.status) ? cloudComputerPriceOf(account, machine.instanceId) : null;
    if (!listed) return { text: price(tier), reason: null };
    const view = priced?.view ?? null;
    const reason = cloudFullPriceReasonLine(listed, view);
    return { text: reason ? cloudPriceNowRate(listed, words) : cloudPriceNowText(listed, view, words), reason };
  };
  return { tiers, words, priced, price, priceOf };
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

/** The scout's kept computer in the Move sheet: it goes back to that one, so there is no size to pick. */
export function ScoutCloudSizeKept({ account, machine }: { account: CloudAccountState | null; machine: CloudMachine }) {
  const { tiers, priceOf } = useSizeFacts(account);
  const tier = cloudTierOfMachine(machine, tiers);
  const cost = tier ? priceOf(machine, tier) : null;
  return (
    <div className="ade-scout-size" data-testid="bot-move-cloud-kept">
      <MachinePlatformLogo platform="linux" size={18} />
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium text-fg">{tier ? `${tier.label} · ${tier.cpu} CPU · ${tier.memoryGb} GB` : "Its cloud computer"}</div>
        <div className="text-[11px] text-[var(--kit-text-3)]">
          {["Goes back to its computer", cost?.text].filter(Boolean).join(". ")}
        </div>
        {cost?.reason ? <div className="text-[11px] text-[var(--kit-text-3)]">{cost.reason}</div> : null}
      </div>
    </div>
  );
}

/** The Size row of a scout's Computer settings: the pick before its computer exists, else what it runs on now. */
export function ScoutCloudSizeRow({ bot, starting }: { bot: BotSummary; starting: boolean }) {
  const home = bot.home?.kind === "cloud" ? bot.home : null;
  const account = useCloudAccount(home != null);
  const { machine, list } = useScoutCloudComputer(bot, home != null);
  const { tiers, words, priced, priceOf } = useSizeFacts(account);
  const [error, setError] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [saving, setSaving] = useState(false);
  if (!home) return null;

  // A list that failed can hide the scout's computer, so no size is offered then either.
  const made = machine != null || !isUnmadeCloudHome(home) || list === "failed";
  const tier = made
    ? machine ? cloudTierOfMachine(machine, tiers) : null
    : tiers.find((entry) => entry.id === scoutCloudSizeOf(home)) ?? null;
  const cost = tier ? priceOf(machine, tier) : null;
  const specs = tier && cost
    ? [`Linux · ${tier.cpu} CPU · ${tier.memoryGb} GB · ${cost.text}`, cost.reason].filter(Boolean).join(". ")
    : null;
  const hint = error
    ? <span style={{ color: "var(--kit-crit)" }}>{error}</span>
    : specs ?? (made && !machine && list !== "reading" ? `Couldn't read its size from ${BRAND.CLOUD_NAME}.` : "Reading its size…");

  const pick = async (sizeId: CloudTierId) => {
    setError(null);
    setSaving(true);
    try {
      // Asked now: another device may have started it, and a size saved then would name one it doesn't have.
      if (await scoutComputerStarting(bot.id)) {
        void refreshCloudMachines();
        setError("Its computer is already starting. Change the size once it's ready.");
        return;
      }
      const latest = botsSnapshot().byId.get(bot.id)?.home ?? null;
      if (latest?.kind !== "cloud" || !isUnmadeCloudHome(latest)) return;
      await writeBotPart({ part: "home", botId: bot.id, value: { ...latest, sizeId } });
    } catch (err) {
      setError(ipcErrorMessage(err) || "Couldn't save.");
    } finally {
      setSaving(false);
    }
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
              disabled={!machine || starting}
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
                onChoose={(sizeId) => void pick(sizeId)}
                disabled={starting || saving || list === "reading"}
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
