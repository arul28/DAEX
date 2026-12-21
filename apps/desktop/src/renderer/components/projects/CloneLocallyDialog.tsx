import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { CloneToMachineDialog } from "./CloneToMachineDialog";
import { repoKeyForUrl, type CopyOpenTarget } from "./projectCopies";

export type CloneLocallyTarget = {
  displayName: string;
  /** The machine the project runs on now. */
  machineName: string;
  gitOriginUrl: string;
  /** The binding key of the project's tab on the other machine. */
  remoteKey: string;
};

export function CloneLocallyDialog({
  target,
  onClose,
  onOpenProject,
}: {
  target: CloneLocallyTarget | null;
  onClose: () => void;
  onOpenProject: (target: CopyOpenTarget) => Promise<void>;
}) {
  if (!target) return null;
  return <CloneToMachineDialog open repoKey={repoKeyForUrl(target.gitOriginUrl) ?? target.gitOriginUrl}
    machine={{ name: "this computer", targetId: null, machineId: THIS_MACHINE_ID }}
    url={target.gitOriginUrl} repoName={target.displayName} otherProjectPaths={[]} sendsMessage={false}
    onCancel={onClose} confirmLabel="Add copy" onReady={(copy) => { onClose(); void onOpenProject(copy); }} />;
}
