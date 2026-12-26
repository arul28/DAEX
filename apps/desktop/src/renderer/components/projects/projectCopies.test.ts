import { expect, it } from "vitest";
import { repoCopyMayRemain } from "./projectCopies";

/**
 * Whether removing the folders in `gone` leaves the account project with no
 * copy. A wrong "no" removes a project another computer still holds; a wrong
 * "yes" keeps one nobody has.
 */

const repoKey = "github.com/acme/app";
const gitOriginUrl = "https://github.com/acme/app.git";
const worktreeOf = { rootPath: "/work/app", displayName: "app" };
const here = (rootPath: string, extra: Record<string, unknown> = {}) => ({ rootPath, kind: "local", exists: true, gitOriginUrl, ...extra });
const box = (state: string, projects: unknown[]) => [{ state, target: { id: "box" }, projects }];

it.each<[string, { recents: unknown[]; connections?: unknown[]; gone: string[] }, boolean]>([
  ["only a worktree of the removed clone", { recents: [here("/work/app"), here("/work/wt", { worktreeOf })], gone: ["/work/app"] }, false],
  ["nothing, when the removal spells the folder another way", { recents: [here("/work/app/")], gone: ["/work/app"] }, false],
  ["only another computer's worktree", { recents: [here("/work/app")], connections: box("connected", [{ projectId: "wt", gitOriginUrl, worktreeOf }]), gone: ["/work/app"] }, false],
  ["nothing, when both computers' clones are removed", { recents: [here("/work/app")], connections: box("connected", [{ projectId: "p", gitOriginUrl }]), gone: ["/work/app", "remote:box:p"] }, false],
  ["a second clone here", { recents: [here("/work/app"), here("/work/app-2")], gone: ["/work/app"] }, true],
  ["a clone whose folder is missing", { recents: [here("/work/app"), here("/work/old", { exists: false })], gone: ["/work/app"] }, true],
  ["a computer whose projects are not known", { recents: [here("/work/app")], connections: box("disconnected", []), gone: ["/work/app"] }, true],
])("after a removal leaves %s", (_label, { recents, connections = [], gone }, expected) => {
  expect(repoCopyMayRemain(repoKey, { recents, snapshot: { connections } } as unknown as Parameters<typeof repoCopyMayRemain>[1], new Set(gone))).toBe(expected);
});
