import { describe, expect, it } from "vitest";
import { linearGithubSyncFrom } from "../../../shared/linearIssueNormalize";
import { assertLinearCommentNotMirrored } from "./linearGithubSyncGuard";

describe("Linear comment on a GitHub-synced issue", () => {
  // Linear's own `syncedWith` shape for an issue mirrored to a GitHub issue.
  const syncedWith = [
    { service: "github", metadata: { owner: "acme", repo: "app", number: 12 } },
    { service: "slack", metadata: null },
  ];

  it("is refused unless the caller opts in, and only GitHub syncs count", async () => {
    const synced = linearGithubSyncFrom(syncedWith);
    expect(synced).toEqual([{ repo: "acme/app", number: 12, url: "https://github.com/acme/app/issues/12" }]);
    await expect(assertLinearCommentNotMirrored(Promise.resolve(synced), undefined)).rejects.toThrow(/acme\/app#12.*--allow-public/);
    await expect(assertLinearCommentNotMirrored(Promise.resolve(synced), { allowPublic: "true" })).rejects.toThrow(/--allow-public/);
    await expect(assertLinearCommentNotMirrored(Promise.resolve(synced), { allowPublic: true })).resolves.toBeUndefined();
    await expect(assertLinearCommentNotMirrored(Promise.resolve(linearGithubSyncFrom([syncedWith[1]])), undefined)).resolves.toBeUndefined();
  });

  it("still refuses a GitHub sync Linear reports without its repo", async () => {
    const synced = linearGithubSyncFrom([{ service: "github", metadata: {} }]);
    await expect(assertLinearCommentNotMirrored(Promise.resolve(synced), null)).rejects.toThrow(/syncs to GitHub/);
  });
});
