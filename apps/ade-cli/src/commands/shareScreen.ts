import { getSharedAccountAuthService } from "../services/account/sharedAccountAuthService";
import { resolveMachineAdeLayout } from "../services/projects/machineLayout";

export function localScreenOwner(): string | null {
  const { secretsDir } = resolveMachineAdeLayout();
  const status = getSharedAccountAuthService({ secretsDir }).getStatus();
  return status.signedIn ? status.userId?.trim() || null : null;
}

export * from "../../../desktop/src/main/services/shared/shareScreen";
