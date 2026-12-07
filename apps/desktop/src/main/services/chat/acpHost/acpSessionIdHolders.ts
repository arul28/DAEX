/**
 * Which DAEX sessions hold each agent session id, per agent process.
 *
 * `AcpSession` holds its id while it rejoins and while it is open, so its
 * `close` can tell whether another DAEX session still uses that agent session.
 */

import type { AcpConnection } from "./acpConnection";

/**
 * The DAEX sessions that hold each agent session id, per process: the ones
 * open on it and the ones rejoining it. More than one means a chat's runtime
 * was replaced while the agent kept its session, so closing the older one
 * must leave that session alone (`AcpSession.close`).
 */
const acpSessionIdHolders = new WeakMap<AcpConnection, Map<string, Set<symbol>>>();

export function holdAcpSessionId(connection: AcpConnection, sessionId: string, holder: symbol): () => void {
  let byId = acpSessionIdHolders.get(connection);
  if (!byId) {
    byId = new Map();
    acpSessionIdHolders.set(connection, byId);
  }
  const holders = byId.get(sessionId) ?? new Set<symbol>();
  holders.add(holder);
  byId.set(sessionId, holders);
  return () => {
    holders.delete(holder);
    if (!holders.size && byId.get(sessionId) === holders) byId.delete(sessionId);
  };
}

export function acpSessionIdHeldByAnother(connection: AcpConnection, sessionId: string, holder: symbol): boolean {
  const holders = acpSessionIdHolders.get(connection)?.get(sessionId);
  return Boolean(holders && [...holders].some((other) => other !== holder));
}
