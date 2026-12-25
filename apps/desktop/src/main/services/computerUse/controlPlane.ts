import { PROOF_LISTING_ARTIFACT_FILTER } from "../../../shared/types";
import type {
  ComputerUseArtifactOwner,
  ComputerUseOwnerSnapshot,
} from "../../../shared/types";
import { snapshotFromArtifacts } from "../../../shared/computerUseSnapshot";
import type { ComputerUseArtifactBrokerService } from "./computerUseArtifactBrokerService";

export function buildComputerUseOwnerSnapshot(args: {
  broker: ComputerUseArtifactBrokerService;
  owner: ComputerUseArtifactOwner;
  limit?: number;
}): ComputerUseOwnerSnapshot {
  return snapshotFromArtifacts({
    owner: args.owner,
    backendStatus: args.broker.getBackendStatus(),
    artifacts: args.broker.listArtifacts({
      owner: args.owner,
      limit: args.limit ?? 50,
      // This snapshot IS the proof drawer — its rows, its counts, its activity
      // feed all come from this one list. A scene still is the picture a
      // generated view left behind, shown inline in the transcript; the broker
      // holds the record because it owns the bytes, not because anybody chose to
      // keep it as evidence. Every settled scene filing a drawer row buried real
      // proof under pictures nobody asked to save.
      ...PROOF_LISTING_ARTIFACT_FILTER,
    }),
  });
}
