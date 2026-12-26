import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CaretDown, Check } from "@phosphor-icons/react";
import type { CSSProperties } from "react";
import type { DeviceKind } from "../../../shared/types/deviceSources";
import { sameMachineKey } from "../../../shared/machineAddress";
import { cn } from "../ui/cn";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from "../ui/paneMenuTokens";
import { Spinner } from "../ui/Spinner";
import { WORK_TOOL_CHROME_CHIP, WORK_TOOL_CHROME_ROW } from "./workToolChrome";
import { chatCloudKind, DEVICE_KINDS, machinesForKind, toolMachineInText, toolMachineLabel } from "./workToolCatalog";
import type { CatalogCardView } from "./useWorkToolCatalog";
import type { ToolMachine, ToolMachines } from "./useToolMachines";
import { MachineOsMark } from "./workToolTileMarks";
import { BRAND } from "../../../shared/brand";
import { cloudAdsViewOf, cloudPriceNowPair, cloudPricingOf, cloudRateCompactCounted, cloudRateText, type CloudRatePair } from "../../../shared/cloudAdPriceWords";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { useCloudAccount } from "../../state/cloudAccountStore";
import type { ToolHold } from "../../../shared/types/toolHolds";
import { holdKindForWorkTool } from "../../lib/toolHoldActions";
import { ToolHoldBar } from "./ToolHoldBar";
import type { HandBackHandler } from "./toolHoldUi";

/** The tool as a note to the agent names it. */
export function toolNoun(tile: Pick<CatalogCardView, "kind" | "label">): string {
  return tile.kind ? DEVICE_KINDS[tile.kind].noun : tile.label;
}

export type PanelBarMode = "agent" | "free";

/**
 * The rows above an open tool.
 *
 * - The agent is using it (`agent`): what it is doing, and Take over. The
 *   machine menu ASKS the agent: a pick sends it a note ("Please switch the
 *   Apple simulator to …") on the chat's own send path, and changes nothing
 *   itself. The agent keeps its turn.
 * - The agent handed it over or the person took it (`hold`): the hold row
 *   (`ToolHoldBar`). A hold lives on the brain that runs the chat,
 *   which refuses the agent's actions on the tool until the hand back,
 *   whichever provider runs the agent.
 * - Nobody is (`free`): for a device, the machine it runs on, switched in
 *   place. A switch is this chat's device choice (`chat.setDeviceSource`, the
 *   setting `ade devices use` writes), so the tile, this row and the agent's
 *   next command agree. When the chat's brain cannot keep a choice
 *   (`viewOnly`), a pick changes only what this panel shows.
 */
export function WorkToolPanelBar({
  tile,
  mode,
  hold,
  machines,
  cloudIphone,
  canChoose,
  viewOnly,
  chooseUnavailableReason,
  pendingMachineKey,
  onChooseMachine,
  onAskMachine,
  onTakeOver,
  onHandBack,
}: {
  tile: CatalogCardView;
  mode: PanelBarMode;
  /** The person holds the tool, or the agent handed it over: outranks `mode`. */
  hold: ToolHold | null;
  machines: readonly ToolMachine[];
  /** The account's ADE Cloud iPhone (`useToolMachines`): listed only when it is on; "update" says to update the chat's machine. */
  cloudIphone: ToolMachines["cloudIphone"];
  /** A machine can be picked here: kept for this chat, or for this view only (`viewOnly`). */
  canChoose: boolean;
  /** The chat's brain keeps no choice: a pick only changes what this panel shows. */
  viewOnly: boolean;
  /** Why no machine can be picked, or what a view-only pick means, in a sentence. */
  chooseUnavailableReason: string | null;
  /** The machine a switch of this tool is going to now: the menu shows it busy and takes no other pick. */
  pendingMachineKey: string | null;
  onChooseMachine: (kind: DeviceKind, machine: ToolMachine) => void;
  onAskMachine: (kind: DeviceKind, machine: ToolMachine) => void;
  onTakeOver: (() => void) | null;
  onHandBack: HandBackHandler;
}) {
  const noun = toolNoun(tile);
  // A hands-on tool offers Take over while it is open, idle or not: the
  // person may want it before the agent reaches for it.
  const holdable = holdKindForWorkTool(tile.tool) != null && onTakeOver != null;
  // Idle, the person can just use it: Take over is not needed for that.
  const idleLine = mode === "free" ? `not using the ${noun}. You can use it now.` : null;
  const head = !hold && mode === "free" && !holdable ? null : (
    <ToolHoldBar
      noun={noun}
      color={tile.color}
      hold={hold}
      agentActivity={hold ? null : mode === "agent" ? tile.activity?.text ?? `using the ${noun}` : idleLine}
      agentIdle={!hold && mode === "free"}
      onTakeOver={onTakeOver}
      onHandBack={onHandBack}
    />
  );
  const style = { ["--tool-color" as string]: tile.color } as CSSProperties;

  const kind = tile.kind;
  const machineRow = kind && hold?.phase !== "held" ? (
    <MachineRow
      tile={tile}
      kind={kind}
      machines={machines}
      cloudIphoneNeedsUpdate={cloudIphone === "update"}
      asking={mode === "agent"}
      canChoose={canChoose}
      viewOnly={viewOnly}
      chooseUnavailableReason={chooseUnavailableReason}
      pendingMachineKey={mode === "agent" ? null : pendingMachineKey}
      onPick={(machine) => (mode === "agent" ? onAskMachine(kind, machine) : onChooseMachine(kind, machine))}
    />
  ) : null;
  if (!head && !machineRow) return null;
  return (
    <div style={style} className="shrink-0">
      {head}
      {machineRow}
    </div>
  );
}

function chatMachineName(machines: readonly ToolMachine[]): string {
  const chat = machines.find((machine) => machine.isChat);
  return chat ? toolMachineInText(chat) : "this chat's computer";
}

/** Why the ADE Cloud iPhone isn't offered: the chat's machine runs an older ADE. */
export function cloudIphoneUpdateLine(machines: readonly ToolMachine[]): string {
  return `The ${BRAND.CLOUD_NAME} iPhone needs a newer ${BRAND.NAME} on ${chatMachineName(machines)}. Update ${BRAND.NAME} there, then open this again.`;
}

/** The menu's heading: what a pick in it does. */
function menuHeading(noun: string, asking: boolean, viewOnly: boolean): string {
  if (asking) return "Ask the agent to use";
  return viewOnly ? `Show the ${noun} of` : `Run the ${noun} on`;
}

/**
 * The DAEX Cloud iPhone's price, from the server's numbers: short for its
 * menu line, whole for its tooltip. A running phone's own price now
 * (`pricing.phone`), else the catalog's. Null until the account is read.
 */
function useCloudIphonePrice(listed: boolean): { short: string; full: string } | null {
  const account = useCloudAccount(listed);
  if (!listed || !account) return null;
  const words = cloudUnitWords(account);
  const view = cloudPricingOf(account) ? cloudAdsViewOf(account) : null;
  // A running phone: what it costs now (its ad time may have ended while ads stay on).
  const live = cloudPricingOf(account)?.phone ?? null;
  if (live) {
    const now = cloudPriceNowPair(live);
    const leadAd = live.now === "ad";
    return { short: cloudRateCompactCounted(now, view, words, "minute", leadAd), full: cloudRateText(now, view, words, "minute", leadAd) };
  }
  const phone = account.catalog?.phone ?? null;
  const fullMilli = phone?.milliPerMinute ?? account.credits?.phoneMilliPerMinute ?? null;
  if (fullMilli == null || !Number.isFinite(fullMilli) || fullMilli < 0) return null;
  const pair: CloudRatePair = { fullMilli, adMilli: view ? phone?.adMilliPerMinute ?? null : null };
  return { short: cloudRateCompactCounted(pair, view, words, "minute"), full: cloudRateText(pair, view, words, "minute") };
}

/**
 * Whose screen the open tool shows: one menu, named for that computer. A pick
 * moves the device there, or asks the agent to (`asking`). Reasons and prices
 * are lines in the menu, so none of them is cut off in a narrow pane.
 */
function MachineRow({
  tile,
  kind,
  machines,
  cloudIphoneNeedsUpdate,
  asking,
  canChoose,
  viewOnly,
  chooseUnavailableReason,
  pendingMachineKey,
  onPick,
}: {
  tile: CatalogCardView;
  kind: DeviceKind;
  machines: readonly ToolMachine[];
  /** The chat's machine runs an ADE from before the cloud iPhone: the menu says to update it. */
  cloudIphoneNeedsUpdate: boolean;
  /** The agent is using it: a pick asks the agent instead of switching. */
  asking: boolean;
  canChoose: boolean;
  viewOnly: boolean;
  chooseUnavailableReason: string | null;
  pendingMachineKey: string | null;
  onPick: (machine: ToolMachine) => void;
}) {
  // Only the machines that can run it: a machine that can't is not a choice.
  const able = machinesForKind(kind, machines, tile.machine);
  const cloudIphonePrice = useCloudIphonePrice(able.some((machine) => machine.isCloudIphone));
  if (!able.length) return null;
  const enabled = asking || canChoose;
  const noun = toolNoun(tile);
  const onCloudMac = kind === "ios" && chatCloudKind(machines) === "mac";
  const find = (key: string | null | undefined) => (key ? able.find((machine) => sameMachineKey(machine.key, key)) ?? null : null);
  const chosen = find(tile.machine?.key);
  // From every machine: one that went offline during the switch is no choice any more, and is still named.
  const going = pendingMachineKey ? machines.find((machine) => sameMachineKey(machine.key, pendingMachineKey)) ?? null : null;
  const shown = going ?? chosen;
  const notes = [
    !enabled || (viewOnly && !asking) ? chooseUnavailableReason : null,
    onCloudMac && tile.machine?.isChat ? "This chat's Mac runs the simulator. No extra cost." : null,
    kind === "ios" && cloudIphoneNeedsUpdate && !onCloudMac ? cloudIphoneUpdateLine(machines) : null,
  ].filter((note): note is string => Boolean(note));
  const label = shown ? toolMachineLabel(shown) : "Pick a computer";
  return (
    <div className={cn(WORK_TOOL_CHROME_ROW, "px-2")} data-testid="work-tool-machine-bar">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            aria-label={going ? `Switching the ${noun} to ${toolMachineInText(going)}` : shown ? `${tile.label} on ${toolMachineInText(shown)}. Change computer` : label}
            aria-busy={pendingMachineKey ? true : undefined}
            className={cn(WORK_TOOL_CHROME_CHIP, "data-[state=open]:bg-fg/[0.09] data-[state=open]:text-fg")}
            data-testid="work-tool-machine-menu"
          >
            {pendingMachineKey ? <Spinner /> : shown ? <MachineOsMark machine={shown} size={12} /> : null}
            <span className="min-w-0 truncate">{label}</span>
            {shown && !shown.online ? <span className="shrink-0 text-[11px] font-normal text-muted-fg">offline</span> : null}
            <CaretDown size={10} weight="bold" aria-hidden="true" className="shrink-0 text-muted-fg" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="start" sideOffset={4} className={MENU_CONTENT_CLASS}>
            <DropdownMenu.Label className="px-2 pb-1 pt-1.5 text-[11.5px] text-muted-fg">{menuHeading(noun, asking, viewOnly)}</DropdownMenu.Label>
            <DropdownMenu.RadioGroup
              value={chosen?.key ?? ""}
              onValueChange={(key) => {
                const machine = find(key);
                if (machine && machine !== chosen) onPick(machine);
              }}
            >
              {able.map((machine) => (
                <DropdownMenu.RadioItem
                  key={machine.key}
                  value={machine.key}
                  className={MENU_ITEM_CLASS}
                  // A switch still out holds the menu: one answer, not one per click.
                  disabled={machine !== chosen && (!enabled || Boolean(pendingMachineKey))}
                  title={machine.isCloudIphone && cloudIphonePrice ? `It uses ${cloudIphonePrice.full}.` : undefined}
                  data-machine-key={machine.key}
                >
                  <MachineOsMark machine={machine} size={12} />
                  <span className="min-w-0 flex-1 truncate">{toolMachineLabel(machine)}</span>
                  {machine.isCloudIphone && cloudIphonePrice ? <span className="shrink-0 text-muted-fg">{cloudIphonePrice.short}</span> : null}
                  {!machine.online ? <span className="shrink-0 text-muted-fg">offline</span> : null}
                  <span className="inline-flex w-3 shrink-0 justify-center">
                    <DropdownMenu.ItemIndicator><Check size={11} weight="bold" /></DropdownMenu.ItemIndicator>
                  </span>
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
            {notes.length ? <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} /> : null}
            {notes.map((note) => (
              <p key={note} className="px-2 py-1 leading-[16px] text-muted-fg">{note}</p>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
}
