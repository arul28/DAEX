import { expect, it } from "vitest";
import { buildRepositoryCopies, type RepositoryTab } from "./repositoryTab";

/**
 * Which folders count as copies of the repository. A Git worktree is none, and
 * the account can still list one that an older DAEX published, also as main.
 */

const origin = "git@github.com:acme/repo-a.git";
const tab: RepositoryTab = { kind: "account", id: "ap_1", displayName: "repo-a", iconDataUrl: null, host: "github.com", repoKeys: ["repo:github.com/acme/repo-a"] };
const worktreeOf = { rootPath: "/work/repo-a", displayName: "repo-a" };
const here = (rootPath: string, extra: Record<string, unknown> = {}) =>
  ({ rootPath, displayName: "repo-a", lastOpenedAt: "", exists: true, kind: "local", gitOriginUrl: origin, ...extra });
const there = (projectId: string, extra: Record<string, unknown> = {}) =>
  ({ projectId, rootPath: `/box/${projectId}`, displayName: "repo-a", gitOriginUrl: origin, exists: true, ...extra });
const published = (machineKey: string, checkoutId: string, rootPath: string) =>
  ({ projectId: "ap_1", machineKey, checkoutId, rootPath, isMain: true, displayName: "repo-a", lastSeenAt: 1 });

it.each<[string, { account?: unknown[]; localProjects?: unknown[]; remoteProjects?: unknown[]; withCtoWorktree?: boolean }, string[]]>([
  ["this computer's, which the account lists as main", {
    account: [published("here", "wt", "/work/wt")],
    localProjects: [here("/work/wt", { isMain: true, worktreeOf }), here("/work/repo-a")],
  }, ["/work/repo-a"]],
  ["another computer's, which the account lists as main", {
    account: [published("box", "wt", "/box/wt")],
    remoteProjects: [there("wt", { isMain: true, worktreeOf }), there("clone")],
  }, ["/box/clone"]],
  ["one on each computer that the account does not list", {
    localProjects: [here("/work/repo-a"), here("/work/wt", { worktreeOf })],
    remoteProjects: [there("clone"), there("wt", { worktreeOf })],
  }, ["/box/clone", "/work/repo-a"]],
  ["also the one that holds the CTO", {
    localProjects: [here("/work/repo-a"), here("/work/wt", { worktreeOf, holdsCto: true })],
    remoteProjects: [there("clone"), there("wt", { worktreeOf, holdsCto: true })],
  }, ["/box/clone", "/work/repo-a"]],
  ["but the one that holds the CTO, for a caller that looks for the CTO's folder", {
    withCtoWorktree: true,
    account: [published("here", "wt", "/work/wt"), published("box", "wt", "/box/wt")],
    localProjects: [here("/work/repo-a"), here("/work/wt", { worktreeOf, holdsCto: true }), here("/work/other", { worktreeOf })],
    remoteProjects: [there("clone"), there("wt", { worktreeOf, holdsCto: true }), there("other", { worktreeOf })],
  }, ["/box/clone", "/box/wt", "/work/repo-a", "/work/wt"]],
])("leaves out a Git worktree: %s", (_label, { account = [], localProjects = [], remoteProjects = [], withCtoWorktree }, expected) => {
  const copies = buildRepositoryCopies(tab, {
    accountCopies: account,
    withCtoWorktree,
    connections: [{
      state: "connected",
      target: { id: "box-target", name: "Box", hostname: "box", pairedMachine: { machineKey: "box" } },
      projects: remoteProjects,
    }],
    thisMachine: { machineKey: "here", localProjects },
  } as unknown as Parameters<typeof buildRepositoryCopies>[1]);
  expect(copies.map((copy) => copy.rootPath).sort()).toEqual(expected);
});
