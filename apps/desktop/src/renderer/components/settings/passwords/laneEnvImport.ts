import type { OpenProjectBinding } from "../../../../shared/types";

/**
 * A `.env` file in a project's main checkout that the `.env` tip asked
 * Settings › Passwords & Secrets to import. The page reads it when it opens,
 * previews the file on the pin's machine (names and lengths only), and the
 * import runs there: no value reaches this window.
 */
export type LaneEnvImportRequest = { path: string; pin: OpenProjectBinding };

const pendingByKey = new Map<string, LaneEnvImportRequest>();
const listeners = new Set<() => void>();

export function requestLaneEnvImport(request: LaneEnvImportRequest): void {
  pendingByKey.set(request.pin.key, request);
  for (const listener of listeners) listener();
}

/**
 * Takes a pending request once; null when there is none.
 * When `matches` is provided, only drains a matching project's request so
 * parked Settings surfaces never steal another project's import prompt.
 */
export function takeLaneEnvImport(
  matches?: (request: LaneEnvImportRequest) => boolean,
): LaneEnvImportRequest | null {
  for (const [key, request] of pendingByKey) {
    if (!matches || matches(request)) {
      pendingByKey.delete(key);
      return request;
    }
  }
  return null;
}

export function subscribeLaneEnvImport(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
