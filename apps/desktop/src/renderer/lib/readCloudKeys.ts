import { isWebClientMode } from "./webClientMode";

export async function readCloudKeys() {
  if (isWebClientMode()) {
    const answer = await window.ade.cloudLaunches?.signIns?.();
    return !answer || answer.unknown ? null : answer.signIns;
  }
  const answer = await window.ade.cloud?.cloudSignInStatus?.();
  return !answer || answer.unknown ? null : answer.saved;
}
