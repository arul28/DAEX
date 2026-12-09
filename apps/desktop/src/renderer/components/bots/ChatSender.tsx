import React, { useContext } from "react";
import { Crown } from "@phosphor-icons/react";
import { accountMachineDisplayName } from "../../../shared/accountDirectory";
import { BRAND } from "../../../shared/brand";
import { readChatProvenance, type ChatProvenance } from "../../../shared/chatHandoff";
import { isBotId } from "../../../shared/types/bots";
import { useBot, useBotsLoad } from "../../state/botsStore";
import { useAccountMachines } from "../../lib/account";
import { isWebClientMode } from "../../lib/webClientMode";
import { useThisMachineKeyRead } from "../../state/accountProjectListStore";
import { cn } from "../ui/cn";
import { ScoutHandoffContext, useOpenChatThread, useOpenScoutThread } from "./handoffNavigation";

/**
 * Who sent a message another scout, chat, agent or the CTO sent, ready to
 * draw on that message's own row. The agent still reads the host's sender
 * note (`messageSourceNote`); a person reads this instead.
 *
 * - `name`: the sender as a person calls it ("Release Scout", "your CTO", a
 *   chat's title in quotes).
 * - `open`: one click to the sender's thread, with the way back
 *   (`HandoffBackPill`). Null for a sender on another computer (its thread is
 *   not here), a deleted scout, a terminal, and the scout whose page this is.
 * - `remote`: the sender's computer, for `RemoteMachineName`.
 *
 * Reads only what the host stamped on the message and the stores the app
 * already follows: nothing is sent, loaded or polled.
 */
export type ChatSenderView = {
  name: string;
  /** "Asked by Release Scout", for labels and tooltips. */
  label: string;
  gone: boolean;
  remote: ChatProvenance["remote"];
  open: (() => void) | null;
};

function senderName(provenance: ChatProvenance, botName: string | null): string {
  switch (provenance.source) {
    case "bot":
      return botName ?? provenance.name ?? `a ${BRAND.BOT_NOUN}`;
    case "cto":
      return "your CTO";
    case "terminal":
      return "a terminal";
    case "chat":
    case "agent":
      return provenance.name ?? "another chat";
  }
}

export function useChatSender(metadata: unknown): ChatSenderView | null {
  // A chat's ask names its computer by account key; this computer's key says
  // whether that is here. No key (the hosted web client, or this computer has
  // none): the chat is treated as another computer's, so no link goes nowhere.
  // Not read yet: neither here nor elsewhere, so it does not flash "remote".
  const webMode = isWebClientMode();
  const { machineKey: thisMachineKey, settled } = useThisMachineKeyRead(!webMode);
  const keyPending = !webMode && !settled;
  const read = readChatProvenance(metadata, thisMachineKey);
  const provenance = read && keyPending && read.remote && !read.remote.deviceId ? { ...read, remote: null } : read;
  const botId = provenance?.botId && isBotId(provenance.botId) ? provenance.botId : null;
  const bot = useBot(botId);
  const { load } = useBotsLoad();
  const { pageBotId } = useContext(ScoutHandoffContext);
  const openScout = useOpenScoutThread();
  const openChat = useOpenChatThread();

  if (!provenance) return null;
  const gone = Boolean(botId) && load === "ready" && !bot;
  const raw = senderName(provenance, bot?.name ?? null);
  const name = provenance.source === "chat" || provenance.source === "agent" ? `“${raw}”` : raw;

  let open: (() => void) | null = null;
  // Not to the scout whose own page this already is.
  if (provenance.source === "bot" && botId && !gone && botId !== pageBotId) open = () => openScout(botId);
  else if ((provenance.source === "chat" || provenance.source === "agent") && provenance.sessionId && !provenance.remote && !keyPending) {
    const sessionId = provenance.sessionId;
    open = () => openChat(sessionId);
  }
  return { name, label: `${provenance.verb} ${raw}`, gone, remote: provenance.remote, open };
}

/** The name of the computer a remote sender is on, from the account's machine list: "(Mac mini)". */
export function RemoteMachineName({ remote, className }: { remote: NonNullable<ChatProvenance["remote"]>; className?: string }) {
  const { machines } = useAccountMachines(true);
  const machine = machines.find((entry) => (
    (remote.machineKey && entry.machineKey === remote.machineKey)
    || (remote.deviceId && (entry.deviceId === remote.deviceId || entry.machineKey === remote.deviceId))
  ));
  const name = (machine ? accountMachineDisplayName(machine) : null) ?? "another computer";
  // The computer's name keeps its room; a long sender title gives way first.
  return <span className={cn("max-w-[9rem] shrink-0 truncate", className)} title={`On ${name}`}>({name})</span>;
}

/**
 * Beside a message the CTO sent for the person: a small crown on the bubble's
 * row, so the bubble needs no line of its own above it.
 */
export function CtoSentBadge({ metadata }: { metadata: unknown }) {
  if (readChatProvenance(metadata, null)?.source !== "cto") return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 self-center font-sans text-[length:calc(var(--chat-font-size)*10.5/14)] text-fg/40"
      title="Sent by your CTO"
      data-testid="chat-provenance-cto"
    >
      <Crown size={11} weight="duotone" aria-hidden />
      CTO
    </span>
  );
}
