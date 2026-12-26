import { expect, it } from "vitest";
import { pickCtoCheckout } from "./crossMachineHandoff";
import { buildRepositoryCopies, repositoryTabFromAccountProject, resolveDefaultCopy, resolveStartOn, startOnDefault, type RepositoryTab } from "./repositoryTab";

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

const connected = (projects: unknown[]) => [{
  state: "connected",
  target: { id: "box-target", name: "Box", hostname: "box", pairedMachine: { machineKey: "box" } },
  projects,
}];
const build = (inputs: Record<string, unknown>, options?: Parameters<typeof buildRepositoryCopies>[2]) =>
  buildRepositoryCopies(tab, inputs as unknown as Parameters<typeof buildRepositoryCopies>[1], options);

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
  const copies = build({
    accountCopies: account,
    connections: connected(remoteProjects),
    thisMachine: { machineKey: "here", localProjects },
  }, { withCtoWorktree });
  expect(copies.map((copy) => copy.rootPath).sort()).toEqual(expected);
});

// The CLI goes to the live clone (`pickLiveCheckout`). The app must too, also
// while the account still lists the folder on the unplugged drive as main.
it.each<[string, "driveMissing" | "unknown", unknown[], string, string]>([
  ["the live clone while the main folder's drive is not plugged in", "driveMissing", [], "/work/clone", "/box/clone"],
  ["the same with the main folder from the account", "driveMissing", [published("here", "main", "/work/main"), published("box", "main", "/box/main")], "/work/clone", "/box/clone"],
  ["the main folder while its disk is only slow", "unknown", [], "/work/main", "/box/main"],
])("works in %s", (_label, folderState, account, local, remote) => {
  const main = { isMain: true, lastOpenedAt: 0, folderState };
  const localProjects = [here("/work/main", { ...main, lastOpenedAt: "" }), here("/work/clone")];
  const remoteProjects = [there("main", { ...main, exists: undefined }), there("clone")];
  for (const [expected, inputs] of [
    [local, { connections: [], thisMachine: { machineKey: "here", localProjects } }],
    [remote, { connections: connected(remoteProjects), thisMachine: null }],
  ] as const) {
    const copies = build({ accountCopies: account.length ? account : null, ...inputs });
    expect(resolveDefaultCopy({ copies })?.rootPath).toBe(expected);
    expect(pickCtoCheckout(copies.filter((copy) => copy.address))?.rootPath).toBe(expected);
  }
});

it("never starts new work in a folder whose drive is not plugged in, also on the computer used last", () => {
  const copies = build({
    accountCopies: null,
    connections: connected([there("main", { isMain: true, exists: undefined, folderState: "driveMissing" })]),
    thisMachine: { machineKey: "here", localProjects: [here("/work/repo-a")] },
  });
  const choices = resolveStartOn(tab, { copies, machines: [], lastUsedMachineKey: "box" });
  expect(startOnDefault(choices)).toMatchObject({ kind: "copy", copy: { rootPath: "/work/repo-a" } });
  expect(choices.find((choice) => choice.kind === "copy" && choice.copy.rootPath === "/box/main")?.available).toBe(false);
});

// The launch takes these addresses (`cloudLaneLaunchStartRefusal`), so a project
// with no computer online still has a place to start work.
const HOSTED = "repo:git.ade-app.dev/p/abcdefghijklmnopqrstuvwx";
it.each<[string, { host: string; repoKey: string; aliases?: string[] }, string[]]>([
  ["on GitHub", { host: "github.com", repoKey: "repo:github.com/acme/repo-a" }, ["cloud"]],
  ["hosted by DAEX", { host: "daex", repoKey: HOSTED }, ["cloud"]],
  ["hosted by DAEX, before the account list is read", { host: "git-dev.ade-app.dev", repoKey: HOSTED.replace("git.", "git-dev.") }, ["cloud"]],
  ["that moved from DAEX to another host", { host: "git.acme.test", repoKey: "repo:git.acme.test/acme/repo-a", aliases: [HOSTED] }, []],
])("offers DAEX Cloud with no computer online for a project %s", (_label, project, expected) => {
  const projectTab = repositoryTabFromAccountProject({ id: "ap_1", name: "repo-a", ...project });
  expect(resolveStartOn(projectTab, { copies: [], machines: [] }).map((choice) => choice.kind)).toEqual(expected);
});
