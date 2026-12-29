import { projectRelativeArtifactPath } from "../../../shared/artifactStreamUrl";
import { isValidRepoRelativePath } from "../../../shared/deeplinks";
import type { OpenProjectBinding } from "../../../shared/types/core";
import { navigateToAppTarget } from "../../lib/openExternal";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { CitedProofSlot, ProofCitationProvider } from "../chat/ChatProofCitation";
import { externalArtifactUrl } from "../chat/useArtifactPreview";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/dialog";

export function SearchProofDialog({ id, pin, close }: { id: string; pin: OpenProjectBinding; close: () => void }) {
  return (
    <Dialog open title="Proof" size="lg" onOpenChange={(open) => { if (!open) close(); }}>
      <ChatRuntimeScopeProvider pin={pin} binding={pin} laneId={null} sessionId={null}>
        <ProofCitationProvider artifacts={[]} allowLocalArtifactProtocol={pin.kind === "local"}>
          <CitedProofSlot artifactId={id} caption={null} renderNonMedia={(artifact, holder) => {
            const at = holder ?? pin;
            const url = externalArtifactUrl(artifact.uri);
            const path = projectRelativeArtifactPath(artifact.uri, at.rootPath);
            const file = path && /^(?:\.ade|\.daex)\/artifacts\//.test(path) && isValidRepoRelativePath(path) ? path : null;
            return (
              <div className="flex flex-col items-start gap-3 break-words text-sm">
                <strong>{artifact.title}</strong>
                {artifact.description && <p>{artifact.description}</p>}
                {url ? (
                  <Button casing="sentence" onClick={() => void window.ade.app.openExternal(url)}>Open source</Button>
                ) : file && artifact.availability !== "missing_file" ? (
                  <Button casing="sentence" onClick={() => {
                    navigateToAppTarget({ kind: "file", path: file, filesPin: at });
                    close();
                  }}>Open in Files</Button>
                ) : <span className="text-muted-fg">The proof file is unavailable in this project.</span>}
              </div>
            );
          }} />
        </ProofCitationProvider>
      </ChatRuntimeScopeProvider>
    </Dialog>
  );
}
