import React from "react";
import * as Popover from "@radix-ui/react-popover";
import { AppleLogo, CaretUpDown, Check, Desktop, DesktopTower, Plus, Scales, Stack } from "@phosphor-icons/react";
import { usePortalContainer } from "../ui/portalContainer";
import { Z_LAYERS } from "../ui/zLayers";
import { formatBytes } from "../../lib/format";
import type { LaneTemplate } from "../../../shared/types";
import { cloudRateText, cloudTierRatePair, type CloudAdsView } from "../../../shared/cloudAdPriceWords";
import { capitalizeCloudPhrase } from "../../../shared/adeCloud";
import { cloudSizeShortLabel, cloudTierRateLabel, cloudTierShapeLabel, type CloudSizeId, type CloudTier } from "../../../shared/cloudTiers";
import type { CloudUnitWords } from "../../../shared/cloudUnitWords";
import { cloudMacRateText, cloudMacShapeText, type CloudComputerOs, type CloudMacOffer } from "../../../shared/cloudMac";
import { cloudMacKind } from "../cloudLane/CloudMacKindFacts";
import { CloudSizeStepper, type CloudSizesByKind } from "../cloudLane/CloudSizeStepper";
import { CloudSizePreviewActions } from "../cloudLane/CloudSizePreviewActions";
import { useCloudSizePreview } from "../cloudLane/useCloudSizePreview";
import { ADE_CLOUD_NAME, CloudMark, CloudSizeIcon } from "../remoteTargets/cloudBrand";
import type { AdeCloudLaneChoice } from "./useAdeCloudLaneTarget";
import type { CreateLaneMode } from "./CreateLaneDialog";
import {
  autoLaneMachine,
  canAutoPlaceOnMachine,
  canCreateLaneOnMachine,
  isLowLaneMachineDisk,
  laneMachineFreeBytes,
  THIS_MACHINE_ID,
  type LaneMachineOption,
} from "./laneMachines";
import { autoPickSummary, machineLoadSummary, placementTag } from "./machineLoadText";

/**
 * The popovers of the new-lane composer: the shared popover shell and row, and
 * the machine and template chips. The dialog owns which chip is open.
 */

type ComposerPopoverState = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog's mode, so the portaled popover keeps the mode colour. */
  mode: CreateLaneMode;
};

/** One popover look for every chip in the composer. */
export function ComposerPopover({
  open,
  onOpenChange,
  mode,
  trigger,
  children,
  fit,
  restoreFocus = false,
  contentRef,
}: ComposerPopoverState & {
  trigger: React.ReactNode;
  children: React.ReactNode;
  /** "content" sizes the popover to its content instead of the trigger's width. */
  fit?: "content";
  /** Return keyboard focus to the trigger after choosing or dismissing. */
  restoreFocus?: boolean;
  contentRef?: React.Ref<HTMLDivElement>;
}) {
  // Inside the dialog, portal into it: a modal dialog blocks pointer events
  // and focus everywhere outside its own content.
  const portalContainer = usePortalContainer();
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal container={portalContainer ?? undefined}>
        <Popover.Content
          ref={contentRef}
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={10}
          // Stay below the field; long lists shrink to the room there instead
          // of flipping above the dialog and off the window.
          avoidCollisions={false}
          className="cl-pop"
          data-fit={fit}
          data-mode={mode}
          style={{ zIndex: Z_LAYERS.dialogPopover }}
          onCloseAutoFocus={(event) => { if (!restoreFocus) event.preventDefault(); }}
          // React events bubble through the portal: keep a popover's Enter from
          // reaching the composer's ⌘/Ctrl+Enter create shortcut.
          onKeyDown={(event) => {
            if (event.key === "Enter") event.stopPropagation();
          }}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** One row of a composer popover menu; Settings › New lanes reuses it so its menus match the dialog's. */
export function PopItem({
  icon,
  title,
  sub,
  subTone,
  selected,
  disabled,
  muted,
  hint,
  onSelect,
  radio = false,
}: {
  icon?: React.ReactNode;
  title: React.ReactNode;
  sub?: React.ReactNode;
  subTone?: "warn";
  selected?: boolean;
  /** A mutually exclusive choice rather than an independent toggle. */
  radio?: boolean;
  disabled?: boolean;
  muted?: boolean;
  hint?: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className="cl-item"
      // Action rows ("Connect another machine…") pass no `selected`: not a toggle.
      role={radio ? "radio" : undefined}
      aria-checked={radio ? selected : undefined}
      aria-pressed={radio ? undefined : selected}
      tabIndex={radio && !selected ? -1 : undefined}
      disabled={disabled}
      title={hint}
      data-muted={muted ? "true" : undefined}
      onClick={onSelect}
    >
      {icon}
      <span className="cl-item-text">
        <span className="cl-item-title">{title}</span>
        {sub ? <span className="cl-item-sub" data-tone={subTone}>{sub}</span> : null}
      </span>
      {selected ? <Check size={13} weight="bold" className="cl-item-check" /> : null}
    </button>
  );
}

function machineDetail(machine: LaneMachineOption): { text: string; short: string; path: string | null; warn: boolean } {
  const path = machine.project?.rootPath ?? machine.hostname ?? null;
  if (!canCreateLaneOnMachine(machine)) return { text: "This repo isn't here yet", short: "No repo", path, warn: false };
  const freeBytes = laneMachineFreeBytes(machine);
  const free = freeBytes !== null ? `${formatBytes(freeBytes)} disk free` : null;
  const load = machineLoadSummary(machine.stats);
  return {
    text: [placementTag(machine), load, free].filter(Boolean).join(" · ") || path || "Connected",
    short: free ?? "Connected",
    path,
    warn: isLowLaneMachineDisk(freeBytes),
  };
}

function MachineIcon({ machineId }: { machineId: string }) {
  return machineId === THIS_MACHINE_ID
    ? <Desktop size={13} weight="duotone" />
    : <DesktopTower size={13} weight="duotone" />;
}

/** The machine this lane (and its chats) will live on. */
export function LaneMachineChip({
  popover,
  machines,
  selectedMachineId,
  onSelectMachine,
  onConnectMachine,
  adeCloud = null,
}: {
  popover: ComposerPopoverState;
  machines: LaneMachineOption[];
  selectedMachineId: string;
  onSelectMachine: (machineId: string) => void;
  onConnectMachine?: () => void;
  /** ADE Cloud as one more place, after the machines; null when the account has no access. */
  adeCloud?: AdeCloudLaneChoice | null;
}) {
  const close = () => popover.onOpenChange(false);
  // Only machines automatic placement may choose: a Manual only one is not balanced across.
  const eligibleCount = machines.filter(canAutoPlaceOnMachine).length;
  const autoMachine = autoLaneMachine(machines);
  const cloudSelected = adeCloud?.selected === true;
  const selectedMachine = cloudSelected ? null : machines.find((machine) => machine.id === selectedMachineId) ?? null;
  const chosen = cloudSelected || selectedMachine != null;
  return (
    <ComposerPopover
      {...popover}
      trigger={(
        <button
          type="button"
          className="cl-field"
          data-tone={chosen ? undefined : "warn"}
          data-empty={chosen ? undefined : "true"}
          data-tour="lanes.createDialog.machine"
          data-testid={chosen ? undefined : "lane-machine-selector-required"}
          aria-label="Machine for this lane"
        >
          {cloudSelected ? (
            <>
              <span className="cl-tile" data-tone="cloud"><CloudMark size={14} bold /></span>
              <span className="cl-field-text">{ADE_CLOUD_NAME}</span>
              <span className="cl-field-meta">Its own new computer</span>
            </>
          ) : (
            <>
              <span className="cl-tile" data-tone={selectedMachine ? "machine" : "warn"}>
                <MachineIcon machineId={selectedMachine?.id ?? THIS_MACHINE_ID} />
              </span>
              <span className="cl-field-text">{selectedMachine?.name ?? "Choose a machine…"}</span>
              {selectedMachine ? <span className="cl-field-meta">{machineDetail(selectedMachine).short}</span> : null}
            </>
          )}
          <CaretUpDown size={12} className="cl-field-caret" />
        </button>
      )}
    >
      <div role="group" aria-label="Machine for this lane">
        {autoMachine ? (
          <>
            <PopItem
              icon={<span className="cl-tile" data-tone="machine"><Scales size={13} weight="duotone" /></span>}
              title="Least loaded"
              sub={autoPickSummary(autoMachine)}
              hint={`Balance across ${eligibleCount} connected machines`}
              onSelect={() => {
                onSelectMachine(autoMachine.id);
                close();
              }}
            />
            <div className="cl-pop-rule" />
          </>
        ) : null}
        {machines.map((machine) => {
          const detail = machineDetail(machine);
          const available = canCreateLaneOnMachine(machine);
          return (
            <PopItem
              key={machine.id}
              icon={<span className="cl-tile" data-tone="muted"><MachineIcon machineId={machine.id} /></span>}
              title={machine.name}
              sub={detail.text}
              subTone={detail.warn ? "warn" : undefined}
              selected={!cloudSelected && machine.id === selectedMachineId}
              disabled={!available}
              hint={available ? detail.path ?? undefined : `${machine.name} doesn't have this repo yet.`}
              onSelect={() => {
                onSelectMachine(machine.id);
                close();
              }}
            />
          );
        })}
        {adeCloud ? (
          <>
            <div className="cl-pop-rule" />
            <PopItem
              icon={<span className="cl-tile" data-tone="cloud"><CloudMark size={14} bold /></span>}
              title={ADE_CLOUD_NAME}
              sub={adeCloud.unavailableReason ? (adeCloud.onPublish ? "Publish to GitHub to use Cloud" : adeCloud.unavailableReason) : adeCloud.detail}
              subTone={adeCloud.unavailableReason ? "warn" : undefined}
              selected={cloudSelected}
              disabled={Boolean(adeCloud.unavailableReason) && !adeCloud.onPublish}
              hint={adeCloud.unavailableReason ?? "The lane gets a new computer of its own. It sleeps when idle."}
              onSelect={() => {
                // Not on GitHub: the row opens Publish to GitHub, its way through.
                if (adeCloud.unavailableReason) adeCloud.onPublish?.();
                else adeCloud.onSelect();
                close();
              }}
            />
          </>
        ) : null}
        {onConnectMachine ? (
          <>
            <div className="cl-pop-rule" />
            <PopItem
              icon={<span className="cl-tile" data-tone="muted"><Plus size={12} weight="bold" /></span>}
              title="Connect another machine…"
              muted
              onSelect={() => {
                close();
                onConnectMachine();
              }}
            />
          </>
        ) : null}
      </div>
    </ComposerPopover>
  );
}

/** The lane template: env files, installs and services set up in the new lane. */
export function LaneTemplateChip({
  popover,
  templates,
  selectedTemplateId,
  onSelectTemplate,
  onManageTemplates,
}: {
  popover: ComposerPopoverState;
  templates: LaneTemplate[];
  selectedTemplateId: string;
  onSelectTemplate: (templateId: string) => void;
  onManageTemplates?: () => void;
}) {
  const close = () => popover.onOpenChange(false);
  const selectedTemplate = templates.find((template) => template.id === selectedTemplateId) ?? null;
  return (
    <ComposerPopover
      {...popover}
      trigger={(
        <button
          type="button"
          className="cl-extra"
          data-set={selectedTemplate ? "true" : undefined}
          aria-label="Template"
          title={selectedTemplate?.description ?? "Set up env files, installs and services in the new lane"}
        >
          <span className="cl-tile" data-tone={selectedTemplate ? "machine" : "muted"}><Stack size={13} weight="duotone" /></span>
          <span className="cl-extra-text">
            <span className="cl-extra-title">{selectedTemplate ? selectedTemplate.name : "Use a template"}</span>
            {selectedTemplate ? <span className="cl-extra-sub">Template</span> : null}
          </span>
          {selectedTemplate ? <CaretUpDown size={12} className="cl-field-caret" /> : null}
        </button>
      )}
    >
      <div role="group" aria-label="Template">
        {templates.length > 0 ? (
          <>
            <PopItem
              title="No template"
              muted
              selected={!selectedTemplateId}
              onSelect={() => {
                onSelectTemplate("");
                close();
              }}
            />
            {templates.map((template) => (
              <PopItem
                key={template.id}
                icon={<span className="cl-tile" data-tone="muted"><Stack size={12} weight="duotone" /></span>}
                title={template.name}
                sub={template.description}
                selected={template.id === selectedTemplateId}
                onSelect={() => {
                  onSelectTemplate(template.id);
                  close();
                }}
              />
            ))}
          </>
        ) : (
          <div className="cl-pop-empty">No templates yet. A template sets up env files, installs and services in every new lane.</div>
        )}
        {onManageTemplates ? (
          <>
            <div className="cl-pop-rule" />
            <PopItem
              icon={<span className="cl-tile" data-tone="muted"><Plus size={12} weight="bold" /></span>}
              title={templates.length > 0 ? "Manage templates…" : "Create a template…"}
              muted
              onSelect={() => {
                close();
                onManageTemplates();
              }}
            />
          </>
        ) : null}
      </div>
    </ComposerPopover>
  );
}

/** "4 CPU · 8 GB · Uses 1 hour an hour" for a size row. */
function cloudTierDetail(tier: CloudTier, words: CloudUnitWords, priced: { view: CloudAdsView | null } | null): string {
  const rate = priced ? cloudRateText(cloudTierRatePair(tier), priced.view, words) : cloudTierRateLabel(tier, words);
  return `${cloudTierShapeLabel(tier)} · ${capitalizeCloudPhrase(rate)}`;
}

/**
 * The size of a lane's new DAEX Cloud computer, in the dialog's own field
 * look: the cloud mark filled to the size, its name, and its shape and rate.
 * It opens the size picker (`CloudSizeStepper`): "Use …" (or Enter) picks the
 * size it shows, and any other close keeps the one before. Outside batch work
 * a pick is also the saved size (`useAdeCloudDraft`).
 */
export function LaneCloudSizeChip({
  popover,
  tiers,
  tierId,
  onChoose,
  words,
  priced,
  fullPrice,
  hoursLeftMilli,
  macOffer = null,
  os = "linux",
  onChooseOs,
}: {
  popover: ComposerPopoverState;
  tiers: readonly CloudTier[];
  tierId: CloudSizeId;
  onChoose: (tier: CloudSizeId) => void;
  /** The account's words for each size's rate. */
  words: CloudUnitWords;
  priced: { view: CloudAdsView | null } | null;
  /** A lane started without a chat has no ad proof. */
  fullPrice: boolean;
  hoursLeftMilli: number | null;
  /** The DAEX Cloud Mac offer: the picker's third kind, and the chip says Linux or Mac. */
  macOffer?: CloudMacOffer | null;
  os?: CloudComputerOs;
  onChooseOs?: (os: CloudComputerOs) => void;
}) {
  const [byKind] = React.useState<CloudSizesByKind>(() => new Map());
  const macShown = Boolean(macOffer && onChooseOs);
  const onMac = macShown && os === "mac";
  const preview = useCloudSizePreview({ sizeId: tierId, mac: onMac }, (pick) => {
    if (pick.mac !== onMac) onChooseOs?.(pick.mac ? "mac" : "linux");
    if (!pick.mac && pick.sizeId) onChoose(pick.sizeId);
  }, { tiers, mac: macShown }, popover.open);
  const current = tiers.find((tier) => tier.id === preview.shown.sizeId) ?? null;
  const mac = preview.shown.mac ? macOffer : null;
  const view = fullPrice ? null : priced?.view ?? null;
  const macDetail = macOffer ? `${cloudMacShapeText(macOffer)} · ${cloudMacRateText(macOffer, words, view)}` : "";
  const shownLabel = current ? cloudSizeShortLabel(current) : "Small";
  const kept = tiers.find((tier) => tier.id === tierId) ?? null;
  const linuxLabel = `${macShown ? "Linux · " : ""}${kept ? cloudSizeShortLabel(kept) : "Small"}`;
  const pickShown = () => {
    preview.commit();
    popover.onOpenChange(false);
  };
  return (
    <ComposerPopover
      {...popover}
      contentRef={preview.popoverRef}
      trigger={(
        <button type="button" className="cl-field" data-mac={onMac ? "" : undefined} aria-label={onMac ? "Computer, Mac" : `Computer, ${linuxLabel}`}>
          <span className="cl-tile" data-tone="cloud">{onMac ? <AppleLogo size={15} weight="fill" /> : <CloudSizeIcon tier={kept?.id ?? "small"} size={16} />}</span>
          <span className="cl-field-text">{onMac ? "Mac" : linuxLabel}</span>
          {onMac ? <span className="cl-field-meta">{macDetail}</span> : kept ? <span className="cl-field-meta">{cloudTierDetail(kept, words, priced ? { view } : null)}</span> : null}
          <CaretUpDown size={12} className="cl-field-caret" />
        </button>
      )}
    >
      <div
        role="group"
        aria-label="Computer"
        className="cl-pop-size"
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.stopPropagation();
          if ((event.target as HTMLElement).getAttribute("role") === "spinbutton") {
            event.preventDefault();
            pickShown();
          }
        }}
      >
        <CloudSizeStepper
          tiers={tiers}
          value={preview.shown.sizeId}
          byKind={byKind}
          onPick={(id) => preview.show({ sizeId: id, mac: false })}
          leftMilli={hoursLeftMilli}
          priced={priced}
          fullPrice={fullPrice}
          words={words}
          extraKind={macShown && macOffer ? cloudMacKind({
            offer: macOffer,
            on: mac != null,
            onPick: () => preview.show({ ...preview.shown, mac: true }),
            leftMilli: hoursLeftMilli,
            words,
            view,
            fullPrice,
          }) : null}
        />
        {preview.changed ? (
          <CloudSizePreviewActions
            use={mac ? "the Mac" : shownLabel}
            keep={onMac ? "the Mac" : kept ? cloudSizeShortLabel(kept) : "Small"}
            onUse={pickShown}
            onKeep={() => {
              preview.discard();
              popover.onOpenChange(false);
            }}
          />
        ) : null}
      </div>
    </ComposerPopover>
  );
}
