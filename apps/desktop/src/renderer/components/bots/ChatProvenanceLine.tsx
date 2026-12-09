import React, { useCallback, useContext } from "react";
import { useLocation } from "react-router-dom";
import { Crown } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { readChatProvenance, type ChatProvenance } from "../../../shared/chatHandoff";
import { isBotId } from "../../../shared/types/bots";
import { useBot, useBotsLoad } from "../../state/botsStore";
import { useAccountMachines } from "../../lib/account";
import { useThisMachineKey } from "../../state/accountProjectListStore";
import { navigateToAppTarget } from "../../lib/openExternal";
import { cn } from "../ui/cn";
import { rememberHandoffReturn } from "./handoffReturn";
import { ScoutHandoffContext, useOpenScoutThread } from "./ScoutHandoffCard";

/**
 * Who sent a message another scout, chat, agent or the CTO sent, ready to
 * draw on that message's own row (no line of its own). The agent still reads
 * the host's sender note (`messageSourceNote`); a person reads this instead.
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
export type ChatProvenanceView = {
  provenance: ChatProvenance;
  name: string;
  /** "Asked by Release Scout", for labels and tooltips. */
  label: string;
  gone: boolean;
  remote: ChatProvenance["remote"];
  open: (() => void) | null;
};

export function useChatProvenanceView(metadata: unknown): ChatProvenanceView | null {
  // A chat's ask names its computer by account key; this computer's key says whether that is here.
  const thisMachineKey = useThisMachineKey(true);
  const provenance = readChatProvenance(metadata, thisMachineKey);
  const botId = provenance?.botId && isBotId(provenance.botId) ? provenance.botId : null;
  const bot = useBot(botId);
  const { load } = useBotsLoad();
  const openScout = useOpenScoutThread();
  const location = useLocation();
  const thread = useContext(ScoutHandoffContext);

  const openChat = useCallback((sessionId: string) => {
    rememberHandoffReturn({
      label: thread.title?.trim() || "the chat",
      path: `${location.pathname}${location.search}`,
      sessionId: location.pathname.startsWith("/bots") ? null : thread.sessionId,
      laneId: thread.laneId,
      openedPath: "",
    });
    navigateToAppTarget({ kind: "chat", sessionId });
  }, [location.pathname, location.search, thread.laneId, thread.sessionId, thread.title]);

  if (!provenance) return null;
  const gone = Boolean(botId) && load === "ready" && !bot;
  const raw = provenance.source === "bot"
    ? bot?.name ?? provenance.name ?? `a ${BRAND.BOT_NOUN}`
    : provenance.source === "cto"
      ? "your CTO"
      : provenance.source === "terminal"
        ? "a terminal"
        : provenance.name ?? "another chat";
  const name = provenance.source === "chat" || provenance.source === "agent" ? `“${raw}”` : raw;

  let open: (() => void) | null = null;
  // Not to the scout whose own page this already is.
  const onItsPage = Boolean(botId) && location.pathname.replace(/\/+$/, "") === `/bots/${encodeURIComponent(botId ?? "")}`;
  if (provenance.source === "bot" && botId && !gone && !onItsPage) open = () => openScout(botId);
  else if ((provenance.source === "chat" || provenance.source === "agent") && provenance.sessionId && !provenance.remote) {
    const sessionId = provenance.sessionId;
    open = () => openChat(sessionId);
  }
  return {
    provenance,
    name,
    label: `${provenance.verb} ${raw}`,
    gone,
    remote: provenance.remote,
    open,
  };
}

/** The name of the computer a remote sender is on, from the account's machine list: "(Mac mini)". */
export function RemoteMachineName({ remote, className }: { remote: NonNullable<ChatProvenance["remote"]>; className?: string }) {
  const { machines } = useAccountMachines(true);
  const machine = machines.find((entry) => (
    (remote.machineKey && entry.machineKey === remote.machineKey)
    || (remote.deviceId && (entry.deviceId === remote.deviceId || entry.machineKey === remote.deviceId))
  ));
  const name = machine?.customName?.trim() || machine?.name?.trim() || "another computer";
  // The computer's name keeps its room; a long sender title gives way first.
  return <span className={cn("max-w-[9rem] shrink-0 truncate", className)} title={`On ${name}`}>({name})</span>;
}

/**
 * Beside a message the CTO sent for the person: a small crown on the bubble's
 * row, so the bubble needs no line of its own above it.
 */
export function CtoSentBadge({ metadata }: { metadata: unknown }) {
  const sentBy = metadata && typeof metadata === "object" ? (metadata as { sentBy?: { kind?: unknown } }).sentBy : null;
  if (sentBy?.kind !== "cto") return null;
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
