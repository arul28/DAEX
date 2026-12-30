import type { TerminalSessionSummary } from "../../../../shared/types";

/** A `work.listSessions` list and the name the host gave it (null from a host that names none). */
export type SignedSessionList = {
  rows: TerminalSessionSummary[];
  signature: string | null;
};

/**
 * The list a `work.listSessions` answer stands for: the bare array of an older
 * host, a full signed list, "not modified", or a delta on `base`. Null when the
 * answer cannot be turned into a list (it names a list this client does not
 * hold, or carries none), so the caller asks for the full one rather than read
 * it as "no sessions".
 */
export function readSessionListAnswer(raw: unknown, base: SignedSessionList | undefined): SignedSessionList | null {
  if (Array.isArray(raw)) return { rows: raw as TerminalSessionSummary[], signature: null };
  const answer = asRecord(raw);
  const signature = typeof answer.signature === "string" && answer.signature ? answer.signature : null;
  if (answer.notModified === true) {
    return base && signature === base.signature ? base : null;
  }
  if (answer.delta != null) {
    const delta = asRecord(answer.delta);
    if (!base?.signature || delta.baseSignature !== base.signature) return null;
    const rows = applySessionListDelta(base.rows, delta);
    return rows && { rows, signature };
  }
  return Array.isArray(answer.sessions) ? { rows: answer.sessions as TerminalSessionSummary[], signature } : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * `removedIds` leave the list, `upserted` rows replace theirs in place or join
 * at the end, and `order` (every id, sent when it moved) sets the order.
 */
function applySessionListDelta(
  base: readonly TerminalSessionSummary[],
  delta: Record<string, unknown>,
): TerminalSessionSummary[] | null {
  if (!Array.isArray(delta.upserted) || !Array.isArray(delta.removedIds)) return null;
  const byId = new Map(base.map((row) => [row.id, row] as const));
  for (const id of delta.removedIds) byId.delete(id as string);
  for (const row of delta.upserted as TerminalSessionSummary[]) {
    if (!row?.id) return null;
    byId.set(row.id, row);
  }
  if (!Array.isArray(delta.order)) return [...byId.values()];
  // An order that names a row twice, or leaves one out, is not this list's.
  const rows = [...new Set(delta.order as string[])].flatMap((id) => byId.get(id) ?? []);
  return rows.length === byId.size && rows.length === delta.order.length ? rows : null;
}
