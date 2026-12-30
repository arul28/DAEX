import type { OpenProjectBinding } from "../../../shared/types/core";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { CitedProofSlot, ProofCitationProvider } from "../chat/ChatProofCitation";
import { ProofFilePlace } from "../chat/ProofFilePlace";
import { Dialog } from "../ui/dialog";

export function SearchProofDialog({ id, pin, close }: { id: string; pin: OpenProjectBinding; close: () => void }) {
  return (
    <Dialog open title="Proof" size="lg" onOpenChange={(open) => { if (!open) close(); }}>
      <ChatRuntimeScopeProvider pin={pin} binding={pin} laneId={null} sessionId={null}>
        <ProofCitationProvider artifacts={[]} allowLocalArtifactProtocol={pin.kind === "local"}>
          <CitedProofSlot artifactId={id} caption={null} renderNonMedia={(artifact, owner) => (
            <div className="flex flex-col items-start gap-3 break-words text-sm">
              <strong>{artifact.title}</strong>
              {artifact.description && <p>{artifact.description}</p>}
              {owner && <p>{`It is on ${owner.machineName}.`}</p>}
              <ProofFilePlace
                artifact={artifact}
                rootPath={(owner?.pin ?? pin).rootPath}
                unavailable={<span className="text-muted-fg">The proof file is unavailable in this project.</span>}
              />
            </div>
          )} />
        </ProofCitationProvider>
      </ChatRuntimeScopeProvider>
    </Dialog>
  );
}
