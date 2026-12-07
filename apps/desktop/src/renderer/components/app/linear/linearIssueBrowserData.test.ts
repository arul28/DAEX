import { afterEach, describe, expect, it, vi } from "vitest";
import type { CtoSearchLinearIssuesResult, NormalizedLinearIssue, OpenProjectBinding } from "../../../../shared/types";

/**
 * The Linear window's list cache against a create: a list read that Linear
 * answered from before an issue was made must not hide that issue, on screen
 * or in the cache the next open paints from.
 */

function issue(id: string, stateType: string): NormalizedLinearIssue {
  const fixture: NormalizedLinearIssue = {
    id, identifier: id.toUpperCase(), title: id, description: "", url: null, projectId: "p-1", projectSlug: "p",
    teamId: "t-1", teamKey: "ADE", stateId: `s-${stateType}`, stateName: stateType, stateType, priority: 0,
    priorityLabel: "none", labels: [], assigneeId: null, assigneeName: null, ownerId: null, blockerIssueIds: [],
    hasOpenBlockers: false, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", raw: {},
  };
  return fixture;
}

function page(issues: NormalizedLinearIssue[]): CtoSearchLinearIssuesResult {
  return { issues, pageInfo: { hasNextPage: false, endCursor: null }, totalCount: issues.length } as CtoSearchLinearIssuesResult;
}

const pin = { key: "local:proof", kind: "local" } as unknown as OpenProjectBinding;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("list reads overtaken by a create", () => {
  it.each([
    { name: "a backlog list keeps a new backlog issue", created: issue("new", "backlog"), readerKey: pin.key, joins: true },
    { name: "a backlog list leaves out a new started issue", created: issue("new", "started"), readerKey: pin.key, joins: false },
    { name: "another reader's issue is another workspace's", created: issue("new", "backlog"), readerKey: "remote:other:proj", joins: false },
  ])("$name", async ({ created, readerKey, joins }) => {
    vi.resetModules();
    let answer!: (result: CtoSearchLinearIssuesResult) => void;
    const searchLinearIssues = vi.fn(() => new Promise<CtoSearchLinearIssuesResult>((resolve) => { answer = resolve; }));
    vi.stubGlobal("window", { ade: { cto: { searchLinearIssues } } });
    const data = await import("./linearIssueBrowserData");
    const { announceIssueCreated } = await import("../../../lib/issueCreateRequests");

    const entry = data.getBrowserCacheEntry(data.browserCacheKey("/proof", pin.key));
    const args = { stateTypes: ["backlog"], first: 50, after: null };
    const read = data.readSearchPage(entry, args, pin);
    // The issue is made while Linear works on the read, and Linear answers from before it.
    announceIssueCreated({ provider: "linear", issue: created, readerKey });
    answer(page([issue("old", "backlog")]));
    const result = await read;

    const shown = result.issues.map((entry) => entry.id);
    const stored = entry.searches.get(data.searchCacheKey(args));
    expect(shown).toEqual(joins ? ["new", "old"] : ["old"]);
    expect(result.totalCount).toBe(joins ? 2 : 1);
    expect(stored?.result?.issues.map((entry) => entry.id)).toEqual(shown);
    // Either way the answer predates the create, so the next showing reads again.
    expect(stored?.fetchedAt).toBe(0);
    expect(searchLinearIssues).toHaveBeenCalledTimes(1);
  });
});
