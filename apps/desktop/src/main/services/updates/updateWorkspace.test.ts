import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { RemoteOpenProjectBinding } from "../../../shared/types";
import {
  buildUpdateWorkspaceWindowSnapshot,
  MAX_RESTORED_UPDATE_WINDOWS,
  selectUpdateWorkspaceRestore,
  type UpdateWorkspaceState,
} from "./updateWorkspace";

const normalize = (value: string): string => path.resolve(value);

function makeRemote(overrides: Partial<RemoteOpenProjectBinding> = {}): RemoteOpenProjectBinding {
  return {
    kind: "remote",
    key: "remote:ssh-mac-studio:proj-1",
    targetId: "ssh-mac-studio",
    projectId: "proj-1",
    rootPath: "/Users/dev/remote-repo",
    displayName: "remote-repo",
    runtimeName: "Mac Studio",
    transport: "ssh",
    hostname: "mac-studio.local",
    iconDataUrl: "data:image/png;base64,AAA",
    gitOriginUrl: "https://github.com/org/remote-repo.git",
    ...overrides,
  };
}

describe("updateWorkspace multi-window and remote/SSH restart continuity", () => {
  it("round-trips multiple windows with bounds, local tabs, remote/SSH tabs, and focused ordering", () => {
    const repoA = normalize("/workspace/repo-a");
    const repoB = normalize("/workspace/repo-b");
    const remotePrimary = makeRemote();
    const remoteSecondary = makeRemote({
      key: "remote:ssh-linux-box:proj-2",
      targetId: "ssh-linux-box",
      projectId: "proj-2",
      rootPath: "/srv/linux-repo",
      displayName: "linux-repo",
      runtimeName: "Linux Box",
      hostname: "linux-box.internal",
    });

    const firstWin = buildUpdateWorkspaceWindowSnapshot({
      windowState: { bounds: { x: 40, y: 60, width: 1400, height: 900 }, maximized: true },
      focused: false,
      repositoryTabs: {
        tabs: [
          { id: "repo:a", displayName: "repo-a", copy: { kind: "local", rootPath: repoA } },
          { id: "repo:remote-1", displayName: "remote-repo", copy: { kind: "remote", binding: remotePrimary } },
        ],
        activeId: "repo:remote-1",
      },
      localTabRoots: [repoA],
      activeLocalRoot: null,
      activeRemoteBinding: remotePrimary,
      normalizeProjectPath: normalize,
    });

    const secondWin = buildUpdateWorkspaceWindowSnapshot({
      windowState: { bounds: { x: 1500, y: 120, width: 1280, height: 820 }, fullScreen: true },
      focused: true,
      repositoryTabs: {
        tabs: [
          { id: "repo:b", displayName: "repo-b", copy: { kind: "local", rootPath: repoB } },
          { id: "repo:remote-2", displayName: "linux-repo", copy: { kind: "remote", binding: remoteSecondary } },
          { id: "repo:cloud-1", displayName: "cloud-only", copy: null },
        ],
        activeId: "repo:b",
      },
      localTabRoots: [repoB],
      activeLocalRoot: repoB,
      activeRemoteBinding: null,
      normalizeProjectPath: normalize,
    });

    const saved: UpdateWorkspaceState = {
      localRoots: [repoA, repoB],
      activeLocalRoot: repoB,
      windows: [firstWin, secondWin],
    };

    const restored = selectUpdateWorkspaceRestore({
      restoreRequested: true,
      explicitLaunch: false,
      saved,
      normalizeProjectPath: normalize,
      isLikelyRepoRoot: (root) => root === repoA || root === repoB,
    });

    expect(restored.windows).toHaveLength(2);
    // Focused window moves to index 0 (initialWindow) while preserving secondary window.
    expect(restored.windows[0]).toMatchObject({
      focused: true,
      windowState: { bounds: { x: 1500, y: 120, width: 1280, height: 820 }, fullScreen: true },
      localRoots: [repoB],
      activeLocalRoot: repoB,
      activeRemoteBinding: null,
      activeTabIndex: 0,
    });
    expect(restored.windows[0]?.tabs.map((tab) => tab.kind)).toEqual(["local", "remote", "cloud"]);
    expect(restored.windows[0]?.repositoryTabs?.activeId).toBe("repo:b");

    // Secondary window preserves its bounds, local tab, and active SSH remote tab (with iconDataUrl stripped).
    expect(restored.windows[1]).toMatchObject({
      focused: false,
      windowState: { bounds: { x: 40, y: 60, width: 1400, height: 900 }, maximized: true },
      localRoots: [repoA],
      activeLocalRoot: null,
      activeTabIndex: 1,
      activeRemoteBinding: {
        kind: "remote",
        key: "remote:ssh-mac-studio:proj-1",
        targetId: "ssh-mac-studio",
        projectId: "proj-1",
        transport: "ssh",
        hostname: "mac-studio.local",
        iconDataUrl: null,
      },
    });
    expect(restored.windows[1]?.repositoryTabs?.activeId).toBe("repo:remote-1");
    expect(restored.localRoots).toEqual([repoA, repoB]);
    expect(restored.activeLocalRoot).toBe(repoB);

    // Explicit `repositoryTabs.activeId: null` (Home/New Tab) stays active even when a project remained bound.
    const homeWindow = buildUpdateWorkspaceWindowSnapshot({
      windowState: { bounds: { x: 0, y: 0, width: 1280, height: 820 } },
      focused: true,
      repositoryTabs: {
        tabs: [{ id: "repo:a", displayName: "repo-a", copy: { kind: "local", rootPath: repoA } }],
        activeId: null,
      },
      localTabRoots: [repoA],
      activeLocalRoot: repoA,
      activeRemoteBinding: null,
      normalizeProjectPath: normalize,
    });
    expect(homeWindow.activeTabIndex).toBeNull();
    expect(homeWindow.repositoryTabs?.activeId).toBeNull();
  });

  it("drops vanished local checkouts except the one in front, which no other project replaces", () => {
    const goneRepo = normalize("/workspace/deleted-repo");
    const goneFront = normalize("/unplugged/front-repo");
    const remote = makeRemote();
    const onParseWarning = vi.fn();

    const restored = selectUpdateWorkspaceRestore({
      restoreRequested: true,
      explicitLaunch: false,
      saved: {
        localRoots: [goneRepo, goneFront],
        activeLocalRoot: goneFront,
        windows: [
          {
            windowState: { bounds: { x: 100, y: 100, width: 1200, height: 800 } },
            tabs: [
              { kind: "local", rootPath: goneRepo },
              { kind: "remote", binding: remote },
              { kind: "local", rootPath: goneFront },
            ],
            activeTabIndex: 2,
            focused: true,
          },
          // Malformed entry should emit warning and be skipped cleanly.
          null as unknown as NonNullable<UpdateWorkspaceState["windows"]>[number],
        ],
      },
      normalizeProjectPath: normalize,
      isLikelyRepoRoot: () => false,
      onParseWarning,
    });

    expect(onParseWarning).toHaveBeenCalledWith("malformed_window_entry");
    expect(restored.windows).toHaveLength(1);
    expect(restored.windows[0]?.tabs.map((tab) => tab.kind)).toEqual(["remote", "local"]);
    expect(restored.windows[0]?.activeTabIndex).toBe(1);
    expect(restored.windows[0]?.activeLocalRoot).toBe(goneFront);
    expect(restored.localRoots).toEqual([goneFront]);
  });

  it("restores legacy localRoots-only snapshots cleanly for backward compatibility", () => {
    const repoA = normalize("/workspace/legacy-a");
    const repoB = normalize("/workspace/legacy-b");

    const restored = selectUpdateWorkspaceRestore({
      restoreRequested: true,
      explicitLaunch: false,
      saved: {
        localRoots: [repoA, repoB],
        activeLocalRoot: repoB,
      },
      normalizeProjectPath: normalize,
      isLikelyRepoRoot: (root) => root === repoA || root === repoB,
    });

    expect(restored.localRoots).toEqual([repoA, repoB]);
    expect(restored.activeLocalRoot).toBe(repoB);
    expect(restored.windows).toHaveLength(1);
    expect(restored.windows[0]).toMatchObject({
      windowState: null,
      localRoots: [repoA, repoB],
      activeLocalRoot: repoB,
      activeRemoteBinding: null,
      activeTabIndex: 1,
      focused: true,
      repositoryTabs: null,
    });
  });

  it("caps restored window count and skips restore when explicitLaunch or restoreRequested is false", () => {
    const remote = makeRemote();
    const manyWindows = Array.from({ length: MAX_RESTORED_UPDATE_WINDOWS + 5 }, (_, idx) => ({
      windowState: { bounds: { x: idx * 20, y: 40, width: 1200, height: 800 } },
      tabs: [{ kind: "remote" as const, binding: { ...remote, key: `remote:t:${idx}`, projectId: `p-${idx}` } }],
      activeTabIndex: 0,
    }));

    const capped = selectUpdateWorkspaceRestore({
      restoreRequested: true,
      explicitLaunch: false,
      saved: { localRoots: [], windows: manyWindows },
      normalizeProjectPath: normalize,
      isLikelyRepoRoot: () => false,
    });
    expect(capped.windows).toHaveLength(MAX_RESTORED_UPDATE_WINDOWS);

    const skippedExplicit = selectUpdateWorkspaceRestore({
      restoreRequested: true,
      explicitLaunch: true,
      saved: { localRoots: [], windows: manyWindows },
      normalizeProjectPath: normalize,
      isLikelyRepoRoot: () => false,
    });
    expect(skippedExplicit).toEqual({ localRoots: [], activeLocalRoot: null, windows: [] });
  });
});
