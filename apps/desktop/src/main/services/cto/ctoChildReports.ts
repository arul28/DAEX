import { readSpawnCompletedNotice, type AgentChatEventEnvelope, type SpawnCompletedNotice } from "../../../shared/types/chat";

/**
 * Whether a CTO child's last turn already reached the CTO as a report, read
 * from the CTO's in-memory event ring. The stall judge stays quiet about an
 * idle child only when this is true.
 *
 * A `spawn_completed` notice alone does not show the CTO was told: a peer
 * child's notice, a quietly routed subagent's, and the one left on a CTO that
 * moved to another machine all come with no wake. So a report counts only
 * when the same ring holds both the `cto_child_report` wake for that child
 * turn and its notice, and the notice says a `subagent` turn that completed.
 *
 * One quiet notice counts with no wake: a chat relinked to the CTO because
 * the chat that started it is gone, whose turn neither failed nor carried a
 * PR event (`ctoQuiet: "orphan"`, `ctoOrphanReports.ts`). That line is all
 * the CTO is meant to get for such a turn, so its idle chat is not nudged for
 * it either. Its PR, card and hung-turn stalls are still nudged.
 */

type ChildReportIndex = {
  /** The newest `spawn_completed` notice per child, and when it was written. */
  notices: Map<string, { notice: SpawnCompletedNotice; atMs: number }>;
  /** Child turns a `cto_child_report` wake carried, as `child\0turn`. */
  wakes: Set<string>;
};

const wakeKey = (childSessionId: string, childTurnId: string): string => `${childSessionId}\0${childTurnId}`;

/**
 * Built in one walk of a ring and kept until the ring changes: a push grows
 * the same array, a trim replaces it. So a judge pass reads each CTO's ring at
 * most once. Weak, so a released ring is not kept alive.
 */
const indexByRing = new WeakMap<readonly AgentChatEventEnvelope[], { length: number; index: ChildReportIndex }>();

function indexRing(ring: readonly AgentChatEventEnvelope[]): ChildReportIndex {
  const cached = indexByRing.get(ring);
  if (cached && cached.length === ring.length) return cached.index;
  const index: ChildReportIndex = { notices: new Map(), wakes: new Set() };
  for (const envelope of ring) {
    const event = envelope.event;
    if (event.type === "user_message") {
      const continuation = event.metadata?.hostContinuation;
      const childSessionId = continuation?.childSessionId?.trim();
      const childTurnId = continuation?.childTurnId?.trim();
      if (continuation?.reason === "cto_child_report" && childSessionId && childTurnId) {
        index.wakes.add(wakeKey(childSessionId, childTurnId));
      }
      continue;
    }
    const notice = readSpawnCompletedNotice(event);
    if (notice?.childSessionId && notice.childTurnId) {
      index.notices.set(notice.childSessionId, { notice, atMs: Date.parse(envelope.timestamp) });
    }
  }
  indexByRing.set(ring, { length: ring.length, index });
  return index;
}

/**
 * True when the CTO's ring shows the child's report for `childTurnId` reached
 * the CTO: the child's newest notice there is for that turn, of a `subagent`,
 * with status `completed`, written no earlier than `movedAt` (an older one is
 * about an earlier state), and the ring also holds the wake that carried it,
 * or the notice is a quiet orphan line. False whenever that cannot be shown
 * (no ring, no turn id, a ring trimmed past the report, a brain restart);
 * the stall judge host then reads the kv markers below
 * (`ctoChildReportRecorded`).
 */
export function ctoChildReportDelivered(args: {
  ring: readonly AgentChatEventEnvelope[] | null | undefined;
  childSessionId: string;
  childTurnId: string | null | undefined;
  movedAt: string;
}): boolean {
  const turnId = args.childTurnId?.trim();
  if (!args.ring || !turnId) return false;
  const index = indexRing(args.ring);
  const report = index.notices.get(args.childSessionId);
  return Boolean(
    report
      && report.notice.childTurnId === turnId
      && report.notice.spawnKind === "subagent"
      && report.notice.status === "completed"
      && report.atMs >= Date.parse(args.movedAt)
      && (report.notice.ctoQuiet === "orphan" || index.wakes.has(wakeKey(args.childSessionId, turnId))),
  );
}

/**
 * Delivered reports, kept in the kv store (`cto:delivered-reports:v1` with the
 * scout's `kvSuffix`), so a brain restart or a ring trimmed past the report
 * does not make every idle child read as never reported (and nudged).
 * Child id -> the CTO it reported to, the turn, and the time the report
 * covers up to. Newest last; the oldest drop past `DELIVERED_REPORTS_CAP`.
 */
const DELIVERED_REPORTS_KEY = "cto:delivered-reports:v1";
export const DELIVERED_REPORTS_CAP = 500;

type DeliveredReport = { ctoSessionId: string; turnId: string | null; reportedAtMs: number };
type ReportKv = { getJson: (key: string) => unknown; setJson: (key: string, value: unknown) => void };

function readDelivered(db: ReportKv, kvSuffix: string | null | undefined): Record<string, DeliveredReport> {
  const raw = db.getJson(`${DELIVERED_REPORTS_KEY}${kvSuffix ?? ""}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, DeliveredReport> = {};
  for (const [child, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = value as Partial<DeliveredReport> | null;
    if (entry && typeof entry.ctoSessionId === "string" && typeof entry.reportedAtMs === "number") {
      out[child] = { ctoSessionId: entry.ctoSessionId, turnId: typeof entry.turnId === "string" ? entry.turnId : null, reportedAtMs: entry.reportedAtMs };
    }
  }
  return out;
}

/**
 * A child's report reached the CTO (the `cto_child_report` wake was sent, or
 * the ring showed it). `reportedAtMs` is the time the report covers up to: a
 * child that moves after it has news again. Never throws.
 */
export function recordCtoChildReportDelivered(
  db: ReportKv | null | undefined,
  kvSuffix: string | null | undefined,
  args: { ctoSessionId: string; childSessionId: string; childTurnId?: string | null; reportedAtMs: number },
): void {
  const child = args.childSessionId.trim();
  if (!db || !child || !Number.isFinite(args.reportedAtMs)) return;
  try {
    const all = readDelivered(db, kvSuffix);
    delete all[child];
    all[child] = { ctoSessionId: args.ctoSessionId, turnId: args.childTurnId?.trim() || null, reportedAtMs: args.reportedAtMs };
    const entries = Object.entries(all);
    db.setJson(`${DELIVERED_REPORTS_KEY}${kvSuffix ?? ""}`, Object.fromEntries(entries.slice(-DELIVERED_REPORTS_CAP)));
  } catch {
    // A marker that is not saved only means the ring is asked next time.
  }
}

/**
 * True when the kv store holds a delivered report from this child to this
 * CTO that covers its last move (`movedAt`), for the same turn when both turn
 * ids are known.
 */
export function ctoChildReportRecorded(
  db: ReportKv | null | undefined,
  kvSuffix: string | null | undefined,
  args: { ctoSessionId: string; childSessionId: string; childTurnId?: string | null; movedAt: string },
): boolean {
  if (!db) return false;
  let marker: DeliveredReport | undefined;
  try {
    marker = readDelivered(db, kvSuffix)[args.childSessionId];
  } catch {
    return false;
  }
  const movedMs = Date.parse(args.movedAt);
  const turnId = args.childTurnId?.trim();
  return Boolean(
    marker
      && marker.ctoSessionId === args.ctoSessionId
      && Number.isFinite(movedMs)
      && marker.reportedAtMs >= movedMs
      && (!turnId || !marker.turnId || marker.turnId === turnId),
  );
}
