import type { ComputerUseArtifactView } from "../../../shared/types";
import { projectRelativeArtifactPath } from "../../../shared/artifactStreamUrl";
import { Button } from "../ui/Button";
import { externalArtifactUrl } from "./useArtifactPreview";

/**
 * Where a proof that is no picture or video (a log, a trace) is: its web page, or its path in the project at
 * `rootPath`. Files and the media reads refuse text in the proof folder, so the path is text to copy, not a link.
 */
export function ProofFilePlace({ artifact, rootPath, unavailable = null }: {
  artifact: ComputerUseArtifactView;
  rootPath: string | null;
  unavailable?: React.ReactNode;
}) {
  const url = externalArtifactUrl(artifact.uri);
  if (url) {
    return <Button type="button" casing="sentence" className="shrink-0" onClick={() => void window.ade.app.openExternal(url)}>Open source</Button>;
  }
  const path = projectRelativeArtifactPath(artifact.uri, rootPath);
  if (!path || artifact.availability === "missing_file") return <>{unavailable}</>;
  return <code className="select-text break-all">{path}</code>;
}
