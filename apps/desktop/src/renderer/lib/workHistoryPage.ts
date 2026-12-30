import type { ListSessionsArgs, TerminalSessionSummary } from "../../shared/types";

export type WorkHistoryCursor = { startedAt: string; id: string };

const PAGE_SIZE = 120;
// The 500-row local head overlaps at most four complete pages. Bound work
// per user action even if a host repeats rows or many are already hydrated.
const MAX_READS = 5;

export async function readWorkHistoryPage({
  before, knownIds, read,
}: {
  before: WorkHistoryCursor | null;
  knownIds: ReadonlySet<string>;
  read: (args: ListSessionsArgs) => Promise<TerminalSessionSummary[]>;
}): Promise<{ rows: TerminalSessionSummary[]; overlap: TerminalSessionSummary[]; repeated?: boolean; next: WorkHistoryCursor | null }> {
  let cursor = before;
  // A row in the activity-ranked head can slide off it after we pass its
  // creation cursor. Let the caller retain those rows across head refreshes.
  const overlap: TerminalSessionSummary[] = [];
  for (let i = 0; i < MAX_READS; i++) {
    const page = await read({
      limit: PAGE_SIZE, includeArchived: false, excludeSettledSubagents: true, rollUpFinishedSubagents: true,
      workPage: { rescueParents: true, ...(cursor ? { before: cursor } : {}) },
    });
    const rawPage = page.filter((row) => !row.rescuedSubagentParent);
    const last = rawPage.at(-1);
    // Older hosts ignore workPage and can send the same first page forever.
    if (!last || (cursor && (last.startedAt > cursor.startedAt
      || (last.startedAt === cursor.startedAt && last.id >= cursor.id)))) {
      return { rows: [], overlap, next: null, repeated: Boolean(last) };
    }
    cursor = { startedAt: last.startedAt, id: last.id };
    const rows: TerminalSessionSummary[] = [];
    for (const row of page) {
      if (!row.archivedAt) (knownIds.has(row.id) ? overlap : rows).push(row);
    }
    if (rawPage.length < PAGE_SIZE) return { rows, overlap, next: null };
    if (rows.length) return { rows, overlap, next: cursor };
  }
  return { rows: [], overlap, next: cursor };
}
