import { describe, expect, it } from "vitest";
import { linearGithubSyncFrom } from "../../../shared/linearIssueNormalize";
import { allowPublicFrom, assertLinearCommentNotMirrored } from "./linearGithubSyncGuard";

describe("Linear comment on a GitHub-synced issue", () => {
  // Linear's own `syncedWith` shape for an issue mirrored to a GitHub issue.
  const syncedWith = [
    { service: "github", metadata: { owner: "acme", repo: "app", number: 12 } },
    { service: "slack", metadata: null },
  ];

  it("is refused unless the caller opts in, and only GitHub syncs count", async () => {
    const synced = linearGithubSyncFrom(syncedWith);
    expect(synced).toEqual([{ repo: "acme/app", number: 12, url: "https://github.com/acme/app/issues/12" }]);
    await expect(assertLinearCommentNotMirrored(async () => synced, false)).rejects.toThrow(/acme\/app#12.*--allow-public/);
    // Only a real `true` from an untyped caller opts in.
    expect(allowPublicFrom({ allowPublic: "true" })).toBe(false);
    expect(allowPublicFrom({ allowPublic: true })).toBe(true);
    // Opted in: no lookup, so a Linear outage never blocks the person's own comment.
    await expect(assertLinearCommentNotMirrored(() => Promise.reject(new Error("Linear down")), true)).resolves.toBeUndefined();
    await expect(assertLinearCommentNotMirrored(async () => linearGithubSyncFrom([syncedWith[1]]), false)).resolves.toBeUndefined();
  });

  it("still refuses a GitHub sync Linear reports without its repo", async () => {
    const synced = linearGithubSyncFrom([{ service: "github", metadata: {} }]);
    await expect(assertLinearCommentNotMirrored(async () => synced, false)).rejects.toThrow(/syncs to GitHub/);
  });
});
