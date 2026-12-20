import type { OpenProjectBinding } from "../../../shared/types/core";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { ProofCitationFigure } from "../chat/ChatProofCitation";
import { Dialog } from "../ui/dialog";

export function SearchProofDialog({ id, pin, close }: { id: string; pin: OpenProjectBinding; close: () => void }) {
  return (
    <Dialog open title="Proof" size="lg" onOpenChange={(open) => { if (!open) close(); }}>
      <ChatRuntimeScopeProvider pin={pin} binding={pin} laneId={null} sessionId={null}>
        <ProofCitationFigure artifactId={id} caption={null} />
      </ChatRuntimeScopeProvider>
    </Dialog>
  );
}
