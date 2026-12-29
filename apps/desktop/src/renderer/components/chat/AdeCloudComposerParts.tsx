import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { openExternalUrl } from "../../lib/openExternal";
import { ProviderLogo } from "../shared/ProviderLogos";
import { providerColor } from "../usage/providerColors";
import { AppleLogo, ArrowsLeftRight, ArrowSquareOut, CaretDown, Info, Key, Laptop, Question, SlidersHorizontal, TerminalWindow, Warning } from "@phosphor-icons/react";
import { MachinePlatformLogo } from "../remoteTargets/MachineIdentity";
import { useSponsoredCardOnScreen } from "./sponsored/sponsoredOnScreen";
import * as Popover from "@radix-ui/react-popover";
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";

import { cloudSizeShortLabel, cloudTierFacts, type CloudSizeId, type CloudTier } from "../../../shared/cloudTiers";
import { CLOUD_CREDIT_WORDS, type CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudRateText, cloudTierRatePair, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import type { CloudLaneWithoutComputer } from "../../../shared/cloudLaneLife";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { useAdeCloudLaneForBinding } from "../../state/adeCloudLaneIndex";
import { ADE_CLOUD_NAME } from "../../../shared/adeCloudMachine";
import { cloudMacKind } from "../cloudLane/CloudMacKindFacts";
import { CloudSizeStepper, type CloudSizesByKind } from "../cloudLane/CloudSizeStepper";
import { CloudSizePreviewActions } from "../cloudLane/CloudSizePreviewActions";
import { useCloudSizePreview } from "../cloudLane/useCloudSizePreview";
import { CloudTierChangeDialog } from "../cloudLane/CloudTierChangeDialog";
import { cloudLaneChangesAvailable, cloudLaneLifeAvailable, cloudLaneMovesAvailable } from "../cloudLane/cloudLaneActions";
import { cloudLaneWithoutComputerForBinding, useCloudLanesWithoutComputer } from "../cloudLane/cloudLaneStores";
import { CloudMark, CloudSizeIcon } from "../remoteTargets/cloudBrand";
import { cn } from "../ui/cn";
import { noticeTone } from "../ui/notice/noticeTones";
import { ComposerStrip } from "./ProviderSignInSlot";
import { MENU_SCROLL_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { usePortalContainer } from "../ui/portalContainer";
import { SmartTooltip } from "../ui/SmartTooltip";
import { Z_LAYERS } from "../ui/zLayers";
import type { AdeCloudTrayAction, AdeCloudTrayNotice } from "./useAdeCloudDraft";
import type { GithubConnectEntrySurface } from "../../../shared/githubConnectFunnel";
import { GitHubAccessCard } from "../projects/GitHubAccessCard";
import {
  CloudFreeGithubHold,
  cloudFreeCreditsHoldActions,
  useCloudFreeUnlock,
  type CloudFreeGithubHoldFacts,
} from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { refreshCloudAccount, useCloudAccount } from "../../state/cloudAccountStore";
import { LaneMoveControl } from "../laneMove/LaneMoveControl";
import type { LaneMoveSource } from "../laneMove/laneMoveModel";
import { BRAND } from "../../../shared/brand";
import { capitalizeCloudPhrase } from "../../../shared/adeCloud";
import { CLOUD_MAC_UNSUPPORTED } from "../../../../../account-directory/src/cloud/contract";
import { CLOUD_MAC_NAME, cloudMachineAllows, cloudMacRateText, cloudMacShapeText, type CloudComputerOs, type CloudMacOffer } from "../../../shared/cloudMac";


/**
 * The size of a new DAEX Cloud computer, on the launch shelf beside the lane
 * picker: the size icon (the cloud mark filled a quarter to full) and its
 * name, in the same chip as the machine picker. It opens the size picker
 * (`CloudSizeStepper`): Standard or Full (or a Mac, where one is offered),
 * then left and right through its sizes. A step only shows a size: "Use …" (or
 * Enter) picks it, and "Keep …", Escape or a click outside keeps the one
 * before. Outside batch work a pick is also the saved size
 * (`useAdeCloudDraft`), so the next new lane starts on it.
 *
 * The trigger keeps one element across sizes, so the fill moves in place.
 */
export function CloudSizeButton({
  tiers,
  tierId,
  onChoose,
  disabled = false,
  hoursLeftMilli = null,
  words = CLOUD_CREDIT_WORDS,
  priced = null,
  macOffer = null,
  os = "linux",
  onChooseOs,
}: {
  tiers: readonly CloudTier[];
  tierId: CloudSizeId;
  onChoose: (tier: CloudSizeId) => void;
  disabled?: boolean;
  /** The account's hours left (plan and earned), for "lasts N h here"; null before the account is read. */
  hoursLeftMilli?: number | null;
  /** The account's words (`cloudUnitWords`). */
  words?: CloudUnitWords;
  /** Pricing v3 (the account has `pricing`): each size's two prices under its row. Null shows today's menu. */
  priced?: { view: CloudAdsView | null } | null;
  /** The DAEX Cloud Mac offer: with it, the picker has a third kind and the button says which computer. */
  macOffer?: CloudMacOffer | null;
  os?: CloudComputerOs;
  onChooseOs?: (os: CloudComputerOs) => void;
}) {
  const [open, setOpen] = useState(false);
  const [byKind] = useState<CloudSizesByKind>(() => new Map());
  const macShown = Boolean(macOffer && onChooseOs);
  const onMac = macShown && os === "mac";
  const preview = useCloudSizePreview({ sizeId: tierId, mac: onMac }, (pick) => {
    if (pick.mac !== onMac) onChooseOs?.(pick.mac ? "mac" : "linux");
    // From the Mac, also the size that was picked before it: the pick is that size, not only Linux.
    if (!pick.mac && pick.sizeId) onChoose(pick.sizeId);
  }, { tiers, mac: macShown }, open);
  // Keep the trigger anchored on the saved size while the person browses.
  const mac = onMac ? macOffer : null;
  const previewMac = preview.shown.mac && macShown;
  const view = priced?.view ?? null;
  const portalContainer = usePortalContainer();
  const current = tiers.find((tier) => tier.id === tierId) ?? null;
  const label = current ? cloudSizeShortLabel(current) : "Small";
  const currentFacts = current ? cloudTierFacts(current, words) : null;
  const openChange = (next: boolean) => {
    if (!next) preview.discard();
    setOpen(next);
  };
  const pickShown = () => {
    preview.commit();
    setOpen(false);
  };
  const shown = tiers.find((tier) => tier.id === preview.shown.sizeId);
  return (
    <Popover.Root open={open} onOpenChange={openChange}>
      <SmartTooltip
        forceEnabled
        content={mac ? {
          label: "Computer: Mac",
          description: `${cloudMacShapeText(mac)}. ${capitalizeCloudPhrase(cloudMacRateText(mac, words, view))}. ${mac.keeps}`,
        } : {
          label: macShown ? `Computer: Linux · ${label}` : `Computer size: ${label}`,
          description: current && currentFacts
            ? `${currentFacts.specs.join(", ")}. ${priced ? cloudRateText(cloudTierRatePair(current), view, words) : currentFacts.rateLine}.`
            : `The size of the new ${BRAND.CLOUD_NAME} computer.`,
        }}
      >
        <Popover.Trigger asChild>
          <button
            type="button"
            data-ade-cloud-size
            aria-label={mac ? "Computer, Mac" : macShown ? `Computer, Linux ${label}` : `Computer size, ${label}`}
            disabled={disabled}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2",
              "font-sans text-[11px] font-medium transition-colors",
              open
                ? "border-fg/[0.12] bg-fg/[0.06] text-fg/85"
                : "border-fg/[0.07] bg-fg/[0.03] text-muted-fg/75 hover:bg-fg/[0.06] hover:text-fg/85",
              disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {mac ? <AppleLogo size={14} weight="fill" aria-hidden /> : <CloudSizeIcon tier={current?.id ?? "small"} size={15} />}
            {/* While a Mac is offered the button says what the computer is, not only its size. */}
            <span className="whitespace-nowrap">{mac ? "Mac" : macShown ? `Linux · ${label}` : label}</span>
            <CaretDown size={9} weight="bold" className={cn("shrink-0 transition-transform duration-150", open && "rotate-180")} aria-hidden />
          </button>
        </Popover.Trigger>
      </SmartTooltip>
      <Popover.Portal container={portalContainer ?? undefined}>
        <Popover.Content
          ref={preview.popoverRef}
          aria-label={macShown ? "The new computer" : "Size of the new computer"}
          className={cn(POPOVER_SURFACE_CLASS, MENU_SCROLL_CLASS, "p-2 font-sans text-fg/82", "w-[354px] max-w-[calc(100vw-16px)]")}
          style={{ zIndex: portalContainer ? Z_LAYERS.dialogPopover : Z_LAYERS.popover }}
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            // Never the prompt box's send; on the size itself, Enter picks it and closes.
            event.stopPropagation();
            if ((event.target as HTMLElement).getAttribute("role") === "spinbutton") {
              event.preventDefault();
              pickShown();
            }
          }}
        >
          <CloudSizeStepper
            compact
            tiers={tiers}
            value={preview.shown.sizeId}
            byKind={byKind}
            disabled={disabled}
            onPick={(id) => preview.show({ sizeId: id, mac: false })}
            leftMilli={hoursLeftMilli}
            words={words}
            priced={priced}
            extraKind={macShown && macOffer ? cloudMacKind({
              compact: true,
              offer: macOffer,
              on: previewMac,
              onPick: () => preview.show({ ...preview.shown, mac: true }),
              leftMilli: hoursLeftMilli,
              words,
              view: priced?.view ?? null,
            }) : null}
          />
          {/* One height with the buttons and without: over a prompt box at the foot of the window the arrows should stay in place. */}
          <div className="adecs-confirm mt-1.5 flex min-h-[37px] items-center justify-center border-t border-fg/[0.06] pt-1.5 text-center text-[10.5px] leading-snug text-muted-fg">
            {preview.changed ? (
              <CloudSizePreviewActions
                use={previewMac ? "the Mac" : shown ? cloudSizeShortLabel(shown) : label}
                keep={onMac ? "the Mac" : label}
                onUse={pickShown}
                onKeep={() => openChange(false)}
              />
            ) : `${words.Noun} count only while the computer is awake.`}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** The tray's icon size and flex gap, in px (cloudBrand.css .adec-tray). */
const TRAY_ICON_PX = 14;
const TRAY_GAP_PX = 8;

/** Each tray action's button label; the deleted-computer banner offers the same fixes. */
export const TRAY_ACTION_LABEL: Record<AdeCloudTrayAction, string> = {
  upgrade: "Upgrade",
  "free-space": "Free up space",
  settings: "Open settings",
  github: "Connect GitHub",
  "computer-limit": "See your options",
  "ads-on": "Turn on ads",
  publish: "Publish to GitHub",
  retry: "Try again",
};

/**
 * The label on top of the prompt box while ADE Cloud is picked and Send can't
 * go. The typed text stays in the box; Send is off until the reason goes.
 * Tray and sign-in strip can both show: the tray is nearest the box.
 */
export function AdeCloudTray({
  notice,
  entry,
  onAction,
}: {
  notice: AdeCloudTrayNotice;
  /** Where a GitHub fix was clicked, for the connect funnel. */
  entry: GithubConnectEntrySurface;
  onAction: (action: AdeCloudTrayAction) => void;
}) {
  if (notice.hold) return <AdeCloudGithubHoldTray hold={notice.hold} onAction={onAction} />;
  // DAEX for GitHub can't reach this repository: its one-click fix, never "Connect GitHub".
  if (notice.githubAccess) {
    return (
      <GitHubAccessCard
        compact
        state={notice.githubAccess.state}
        entry={entry}
        repo={notice.githubAccess.repo}
        owner={notice.githubAccess.owner}
        manageUrl={notice.githubAccess.manageUrl}
        className="adec-tray px-3 py-2"
        testId="cloud-github-access"
      />
    );
  }
  return <AdeCloudTrayLine notice={notice} onAction={onAction} />;
}

/**
 * A held free plan where ADE Cloud is used: the GitHub rule is why its hours
 * are 0, so the prompt box shows that hold (Settings' look and wording) with
 * its way out, never "out of credits". Send stays off until it lifts.
 */
function AdeCloudGithubHoldTray({ hold, onAction }: { hold: CloudFreeGithubHoldFacts; onAction: (action: AdeCloudTrayAction) => void }) {
  const plusIncludedMilli = useCloudAccount(true)?.catalog?.plans?.plus?.includedMilli ?? null;
  const { busy, addCard } = useCloudFreeUnlock({ purpose: "credits" });
  const { connecting } = useGithubAccountApp();
  return (
    <div className="adec-hold-tray" data-ade-cloud-tray data-ade-cloud-hold={hold.reason}>
      <CloudFreeGithubHold
        hold={hold}
        purpose="credits"
        plusIncludedMilli={plusIncludedMilli}
        actions={cloudFreeCreditsHoldActions(hold, {
          addCard: () => void addCard(),
          cardBusy: busy,
          connectGithub: () => onAction("github"),
          connecting,
          seePlans: () => onAction("upgrade"),
          checkAgain: refreshCloudAccount,
        })}
      />
    </div>
  );
}

function AdeCloudTrayLine({
  notice,
  onAction,
}: {
  notice: AdeCloudTrayNotice;
  onAction: (action: AdeCloudTrayAction) => void;
}) {
  const longRef = useRef<HTMLSpanElement | null>(null);
  const primaryRef = useRef<HTMLButtonElement | null>(null);
  const moreRef = useRef<HTMLSpanElement | null>(null);
  const [need, setNeed] = useState<string | null>(null);
  // No ADE upgrade button beside a sponsored card: Settings holds the plan instead.
  const sponsoredOnScreen = useSponsoredCardOnScreen();
  const actions = sponsoredOnScreen && notice.actions.includes("upgrade")
    ? [...new Set(notice.actions.map((action): AdeCloudTrayAction => (action === "upgrade" ? "settings" : action)))]
    : notice.actions;
  const [primaryAction, ...moreActions] = actions;
  const actionsKey = actions.join(" ");
  // The width the long line needs: icon, sentence and every action. Read once
  // per notice; the CSS (cloudBrand.css .adec-tray-long) compares it with the
  // tray's width on every resize. The sentence is kept in em, so a change of
  // the chat text size needs no new read.
  useLayoutEffect(() => {
    const long = longRef.current;
    if (!long) return;
    const longPx = long.scrollWidth;
    const fontPx = Number.parseFloat(getComputedStyle(long).fontSize);
    if (!(longPx > 0) || !(fontPx > 0)) return;
    const restPx = TRAY_ICON_PX + TRAY_GAP_PX
      + (primaryRef.current ? TRAY_GAP_PX + primaryRef.current.offsetWidth : 0)
      + (moreRef.current ? moreRef.current.scrollWidth : 0);
    const next = `calc(${(longPx / fontPx).toFixed(3)}em + ${Math.ceil(restPx) + 1}px)`;
    setNeed((current) => (current === next ? current : next));
  }, [notice.message, actionsKey]);
  const actionButton = (action: AdeCloudTrayAction, primary: boolean) => (
    <button
      key={action}
      ref={primary ? primaryRef : undefined}
      type="button"
      className="adec-tray-action"
      data-primary={primary ? "true" : undefined}
      data-upgrade={action === "upgrade" ? "true" : undefined}
      onClick={() => onAction(action)}
    >
      {TRAY_ACTION_LABEL[action]}
    </button>
  );
  return (
    <div
      className="adec-tray"
      data-tone={notice.tone}
      data-ade-cloud-tray
      role="status"
      style={need ? ({ "--adec-tray-need": need } as CSSProperties) : undefined}
    >
      {notice.tone === "blocked" ? (
        <Warning size={TRAY_ICON_PX} weight="fill" className="adec-tray-icon" aria-hidden />
      ) : (
        <Info size={TRAY_ICON_PX} weight="fill" className="adec-tray-icon" aria-hidden />
      )}
      {/* The sentence while it fits on one line with every action, else its
          short form and only the first action (cloudBrand.css). */}
      <span className="adec-tray-text">
        <span ref={longRef} className="adec-tray-long">{notice.message}</span>
        <span className="adec-tray-short" title={notice.message}>{notice.short}</span>
      </span>
      {primaryAction ? actionButton(primaryAction, true) : null}
      {moreActions.length > 0 ? (
        <span ref={moreRef} className="adec-tray-more">
          {moreActions.map((action) => actionButton(action, false))}
        </span>
      ) : null}
    </div>
  );
}

/** A chat's ADE Cloud lane for the composer's machine chip. */
export type ComposerAdeCloudLane = {
  laneName: string;
  /** The lane computer's ADE Cloud id, once known: the chip then opens the size change. */
  instanceId: string | null;
  /** The lane has no computer now (freed or removed): the next send makes one. */
  noComputer: boolean;
  /** Its computer is a DAEX Cloud Mac. */
  mac: boolean;
  /** The server lets its computer change size / move (`unsupported`); a Mac does neither. */
  canChangeSize: boolean;
  canMove: boolean;
};

/**
 * The ADE Cloud lane a chat's machine binding points at, or null: its lane
 * computer from the index, else (once freed) the shared list of lanes without
 * a computer, which the strip above the prompt box reads too.
 */
function useChatAdeCloudLane(binding: OpenProjectBinding | null | undefined, enabled: boolean) {
  const withComputer = useAdeCloudLaneForBinding(enabled ? binding : null);
  const withoutComputer = useCloudLanesWithoutComputer(
    enabled && !withComputer && binding?.kind === "remote" && cloudLaneLifeAvailable(),
  );
  const without = !withComputer && enabled ? cloudLaneWithoutComputerForBinding(binding, withoutComputer.lanes) : null;
  return { withComputer, without };
}

/**
 * The lane without a computer a chat ran on, or null: a send in that chat
 * makes the lane a new computer and starts a new chat there (the pane).
 */
export function useCloudLaneWithoutComputerForChat(
  binding: OpenProjectBinding | null | undefined,
  enabled: boolean,
): CloudLaneWithoutComputer | null {
  return useChatAdeCloudLane(binding, enabled).without;
}

export function useComposerAdeCloudLane(
  binding: OpenProjectBinding | null | undefined,
  enabled: boolean,
): ComposerAdeCloudLane | null {
  const { withComputer, without } = useChatAdeCloudLane(binding, enabled);
  const laneName = withComputer?.laneName ?? without?.laneName ?? null;
  const instanceId = withComputer?.instanceId ?? null;
  const noComputer = !withComputer && without != null;
  const mac = withComputer?.os === "mac";
  // A Mac the launch is still making has no list read yet: the contract's Mac list stands in until it does.
  const refused = withComputer?.unsupported ?? (mac ? CLOUD_MAC_UNSUPPORTED : null);
  const canChangeSize = cloudMachineAllows({ unsupported: refused }, "resize");
  const canMove = cloudMachineAllows({ unsupported: refused }, "move");
  return useMemo(
    () => (laneName ? { laneName, instanceId, noComputer, mac, canChangeSize, canMove } : null),
    [laneName, instanceId, noComputer, mac, canChangeSize, canMove],
  );
}

/**
 * The composer's machine chip for a chat on an ADE Cloud lane: the cloud
 * mark. With a lane to move, it opens "Move this lane to" (and the size
 * change, when the lane has a computer); else it opens the size change alone.
 */
export function AdeCloudMachineChip({
  machineName,
  lane,
  laneMove: laneMoveSource = null,
  wrapperClassName,
}: {
  machineName: string;
  lane: ComposerAdeCloudLane;
  laneMove?: LaneMoveSource | null;
  wrapperClassName: string;
}) {
  const [sizing, setSizing] = useState(false);
  // A person changes the lane's size here; the change is account level (no pin), by the computer's id.
  // ADE Web opens the same picker: a move to the other kind runs on the server there.
  const canResize = !lane.noComputer && lane.canChangeSize && Boolean(lane.instanceId) && (cloudLaneChangesAvailable() || cloudLaneMovesAvailable());
  // A computer the server won't move (a Mac) offers no move.
  const laneMove = lane.canMove ? laneMoveSource : null;
  const computerNoun = lane.mac ? CLOUD_MAC_NAME : `${BRAND.CLOUD_NAME} computer`;
  const wakes = lane.mac ? "It starts when you send." : "It wakes when you send.";
  const pressable = canResize || Boolean(laneMove);
  // The same chip as every other machine: plain text and its icon, no box.
  const chipClass = cn(
    "inline-flex h-6 min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-md px-1",
    "font-sans text-[9px] font-medium text-muted-fg/60",
    pressable && "cursor-pointer transition-colors hover:bg-fg/[0.05] hover:text-fg/85 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent/60",
  );
  const chipBody = (
    <>
      <CloudMark size={11} brand />
      {/* What the chat runs on, as the new-chat pane shows it: an Apple mark for a Mac, the Linux mark for Linux. */}
      {lane.noComputer ? null : <MachinePlatformLogo platform={lane.mac ? "mac" : "linux"} size={10} title={lane.mac ? "macOS" : "Linux"} />}
      {lane.noComputer ? (
        <span className="min-w-0 max-w-40 truncate">{ADE_CLOUD_NAME}</span>
      ) : (
        <span className="min-w-0 max-w-24 truncate">{machineName}</span>
      )}
    </>
  );
  const tooltip = {
    label: ADE_CLOUD_NAME,
    description: lane.noComputer
      ? laneMove
        ? `This lane has no computer now. ${BRAND.NAME} makes a new one when you send. Click to move the lane to one of your computers.`
        : `This lane has no computer now. ${BRAND.NAME} makes a new one when you send.`
      : laneMove
        ? `This chat runs on its lane's own ${computerNoun}. ${wakes} Click to move the lane${canResize ? " or change its size" : ""}.`
        : canResize
          ? `This chat runs on its lane's own ${computerNoun}. ${wakes} Click to change its size.`
          : `This chat runs on its lane's own ${computerNoun}. ${wakes}`,
  };
  const sizeDialog = sizing && lane.instanceId ? (
    <CloudTierChangeDialog instanceId={lane.instanceId} laneName={lane.laneName} onClose={() => setSizing(false)} />
  ) : null;
  if (laneMove) {
    return (
      <>
        <LaneMoveControl
          source={laneMove}
          extras={canResize ? [{ key: "size", label: "Change size…", icon: SlidersHorizontal, onSelect: () => setSizing(true) }] : []}
        >
          {(trigger) => (
            <SmartTooltip forceEnabled wrapperClassName={wrapperClassName} content={tooltip}>
              <button
                ref={trigger.ref}
                type="button"
                data-chat-composer-machine-chip="ade-cloud"
                aria-haspopup="menu"
                aria-expanded={trigger.open}
                aria-label={`Running on ${ADE_CLOUD_NAME}. Move this lane${canResize ? " or change its size" : ""}`}
                className={cn(chipClass, trigger.open && "bg-fg/[0.05] text-fg/85")}
                style={{ whiteSpace: "nowrap" }}
                onClick={trigger.onClick}
              >
                {chipBody}
              </button>
            </SmartTooltip>
          )}
        </LaneMoveControl>
        {sizeDialog}
      </>
    );
  }
  return (
    <>
      <SmartTooltip forceEnabled wrapperClassName={wrapperClassName} content={tooltip}>
        {canResize ? (
          <button
            type="button"
            data-chat-composer-machine-chip="ade-cloud"
            aria-label={`Running on ${ADE_CLOUD_NAME}. Change its size`}
            className={chipClass}
            style={{ whiteSpace: "nowrap" }}
            onClick={() => setSizing(true)}
          >
            {chipBody}
          </button>
        ) : (
          <span
            data-chat-composer-machine-chip="ade-cloud"
            aria-label={lane.noComputer
              ? `${ADE_CLOUD_NAME}. It has no computer now`
              : `Running on ${ADE_CLOUD_NAME}`}
            className={chipClass}
            style={{ whiteSpace: "nowrap" }}
          >
            {chipBody}
          </span>
        )}
      </SmartTooltip>
      {sizeDialog}
    </>
  );
}

/**
 * Calm warning strip above the composer when a cloud chat's last reply ended
 * mid-turn without a terminal event (its computer slept or restarted mid-turn).
 */
export function CloudTurnCutShortStrip({ kind }: { kind: "slept" | "stopped" }) {
  const tone = noticeTone("warning");
  return (
    <ComposerStrip
      accent={tone.color}
      logo={<Warning size={13} weight="fill" style={{ color: tone.color }} />}
      long={kind === "slept"
        ? "This computer went to sleep before the last reply finished. Send a message to continue."
        : "The last reply stopped before finishing. Send a message to continue."}
      short={kind === "slept"
        ? "Computer slept mid-reply. Send a message to continue."
        : "Last reply stopped early. Send a message to continue."}
      testId="cloud-turn-cut-short-note"
      announce
    />
  );
}

export function ClaudeCloudCliNote({ provider = "claude", paused, onCli, onOffload, onSwitchModel, onKey, keyStatus }: {
  keyStatus?: import("../../lib/readCloudKeys").CloudKeyStatus;
  onKey?: () => void;
  provider?: "claude" | "codex";
  paused: boolean;
  onCli: () => void;
  onOffload: () => void;
  onSwitchModel: () => void;
}) {
  const isCodex = provider === "codex";
  const label = isCodex ? "Codex" : "Claude";
  const key = isCodex ? "OpenAI" : "Anthropic";
  const plan = isCodex ? "ChatGPT" : "Claude";
  const hasKey = keyStatus === "manual" || keyStatus === "saved";
  const headline = keyStatus === "rejected" ? `${key} rejected the saved API key`
    : keyStatus === "elsewhere" ? `Your ${key} key isn’t enabled for ${BRAND.CLOUD_NAME}`
    : keyStatus === "unknown" ? `Couldn’t check the ${key} API key`
    : hasKey ? `Use a separately billed ${key} API key for Chat`
    : `${plan} subscriptions use CLI on ${BRAND.CLOUD_NAME}`;
  const details = `Use your ${plan} subscription in the official CLI. For Chat, ${key} bills API usage separately.`;
  const [explaining, setExplaining] = useState(false);
  return (
    <ComposerStrip
      accent={providerColor(provider)}
      logo={<ProviderLogo family={provider} size={13} />}
      long={headline}
      short={headline}
      dataAttributes={{ "data-cloud-cli": paused ? "paused" : "active" }}
      testId={isCodex ? "codex-cloud-cli" : "claude-cloud-cli"}
      announce
    >
      <Popover.Root open={explaining} onOpenChange={setExplaining}>
        <SmartTooltip forceEnabled={!explaining} content={{ label: `${label} on Cloud`, description: details }} wrapperClassName="mr-auto shrink-0">
          <Popover.Trigger asChild>
            <button type="button" aria-label={`Why does ${label} run as CLI on Cloud?`} className="ade-psi-dismiss ade-psi-why">
              <Question size={13} />
            </button>
          </Popover.Trigger>
        </SmartTooltip>
        <Popover.Portal>
          <Popover.Content side="top" sideOffset={6} collisionPadding={10} style={{ zIndex: Z_LAYERS.dialogPopover }} className={cn(POPOVER_SURFACE_CLASS, "max-w-72 p-3 text-xs leading-relaxed text-fg")}>
            {details}
            {!isCodex && (
              <button type="button" className="mt-2 flex items-center gap-1 font-medium text-accent hover:underline"
                onClick={() => void openExternalUrl("https://code.claude.com/docs/en/legal-and-compliance")}>
                Anthropic Legal &amp; Compliance <ArrowSquareOut size={12} />
              </button>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <div className="ade-psi-cloud-actions">
        {onKey && <button type="button" className="ade-psi-action" data-primary={keyStatus !== "absent" || undefined} aria-haspopup={hasKey ? undefined : "dialog"} onClick={onKey}>
          <Key />{hasKey ? "Use API key" : keyStatus === "absent" ? "Add API key" : "Manage API key"}
        </button>}
        {paused && <button type="button" className="ade-psi-action" data-primary={!onKey || keyStatus === "absent" || undefined} onClick={onCli}><TerminalWindow />Switch to CLI</button>}
        <button type="button" className="ade-psi-action" onClick={onOffload}><Laptop />Run locally + Cloud</button>
        <button type="button" className="ade-psi-action" onClick={onSwitchModel}><ArrowsLeftRight />Switch model</button>
      </div>
    </ComposerStrip>
  );
}
