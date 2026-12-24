import type { AdapterInfra } from "../types";

/** Runs `onReconnected` each time the connection to the computer is ready again after it was lost. */
export function whenReconnected(client: AdapterInfra["client"], onReconnected: () => void): () => void {
  const isReady = (): boolean => {
    const status = client.getStatus();
    return status.state === "connected" && status.readiness === "ready";
  };
  let ready = isReady();
  return client.subscribe(() => {
    const next = isReady();
    const reconnected = next && !ready;
    ready = next;
    if (reconnected) onReconnected();
  });
}
