import { useEffect, useRef } from "react";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../../shared/types";
import { useAdeCloudInstanceIdForBinding } from "../../../state/adeCloudLaneIndex";
import { noteCloudAdsSent } from "../../../state/cloudAdsSent";
import { clearActiveSponsoredChatContext, setActiveSponsoredChatContext } from "./sponsoredPrefetch";
import { SponsoredReplySlot } from "./SponsoredReplySlot";
import { SponsoredDockOutlet, SponsoredOutletsContext, useNewSponsoredOutlets } from "./sponsoredOutlets";

const noMessages = [] as const;

/** A sibling of xterm, outside its fit calculations. Only the live PTY's turn metadata crosses this boundary. */
export function CliSponsoredOverlay({ session, pin, visible }: {
  session: Pick<TerminalSessionSummary, "id" | "cliAdTurn">;
  pin: OpenProjectBinding | null;
  visible: boolean;
}) {
  const instanceId = useAdeCloudInstanceIdForBinding(pin);
  const outlets = useNewSponsoredOutlets();
  const turn = session.cliAdTurn;
  useEffect(() => {
    if (!visible) return;
    // Exclude the pane's own machine from the background sidebar poll.
    setActiveSponsoredChatContext({ chatId: session.id, instanceId, phoneId: null, title: null, getMessages: () => [] });
    return () => clearActiveSponsoredChatContext(session.id);
  }, [instanceId, session.id, visible]);
  // Opening a pane on a running turn, or resuming after approval, is not a new send.
  const lastId = useRef(turn?.turnId === session.id ? undefined : turn?.turnId);
  useEffect(() => {
    if (!turn || turn.turnId === lastId.current) return;
    lastId.current = turn.turnId;
    if (visible && !document.hidden && Date.now() - turn.submittedAt < 30_000) {
      noteCloudAdsSent({ sessionId: session.id, instanceId, phoneId: null, cli: true }, session.id, turn.turnId);
    }
  }, [turn, visible, instanceId, session.id]);

  return (
    <SponsoredOutletsContext.Provider value={outlets}>
      <div className="pointer-events-none absolute inset-x-3 top-2 z-20 mx-auto max-w-2xl [&_.ade-sponsored]:pointer-events-auto [&_.ade-sponsored-gravity]:pointer-events-auto" hidden={!visible}>
        <SponsoredDockOutlet outlets={outlets} />
        <SponsoredReplySlot instanceId={instanceId} sessionId={session.id} events={noMessages} chatTitle="Interactive CLI"
          cliTurn={turn ?? null} turnActive={turn?.active === true} paneVisible={visible} />
      </div>
    </SponsoredOutletsContext.Provider>
  );
}
