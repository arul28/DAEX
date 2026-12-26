import { describe, expect, it, vi } from "vitest";
import type { GitHubRepoRef } from "../../../shared/types";
import { createPrGithubReadCache } from "./prGithubReadCache";
import { GitHubRateLimitError } from "../github/githubRateLimit";
import { recordGithubCredentialSuccess, recordGithubOperationFailure } from "../github/githubCredentialHealth";

const REPO: GitHubRepoRef = { owner: "acme", name: "app" };

/** A settled pull: it fingerprints the quiet reuse without hiding it. */
const PULL = {
  updated_at: "2026-01-02T00:00:00Z",
  head: { sha: "head-sha" },
  base: { sha: "base-sha" },
  mergeable: true,
  mergeable_state: "clean",
};

describe("createPrGithubReadCache quiet reuse", () => {
  it("does not keep a read that started before a write cleared its repo", async () => {
    const cache = createPrGithubReadCache(() => 1_000);
    let answer: (value: { mergeStateStatus: string }) => void = () => {};
    const loaded = new Promise<{ mergeStateStatus: string }>((resolve) => {
      answer = resolve;
    });
    const inFlight = cache.whileQuiet(REPO, "merge:42", PULL, () => loaded);

    // A write lands while GitHub is still answering a read that began before it.
    cache.forgetRepo(REPO);
    answer({ mergeStateStatus: "STALE" });
    // The read that was already on the wire still answers its caller.
    await expect(inFlight).resolves.toEqual({ mergeStateStatus: "STALE" });

    // ...but its pre-write answer must not be kept: the next read asks GitHub.
    let loads = 0;
    const fresh = await cache.whileQuiet(REPO, "merge:42", PULL, async () => {
      loads += 1;
      return { mergeStateStatus: "FRESH" };
    });
    expect(loads).toBe(1);
    expect(fresh).toEqual({ mergeStateStatus: "FRESH" });
  });

  /** Two GitHub users signed in on this brain, one after the other. */
  type User = { source: "pat" | "gh"; token: string; capabilities: ["read"]; userLogin: string; id: number };
  const ALICE: User = { source: "pat", token: "read-cache-alice", capabilities: ["read"], userLogin: "alice", id: 1 };
  const BOB: User = { source: "gh", token: "read-cache-bob", capabilities: ["read"], userLogin: "bob", id: 2 };
  /** A read GitHub answers for `user`, as the GitHub service records it. */
  const answeredAs = <T,>(user: User, value: T) => async () => {
    recordGithubCredentialSuccess(user, new Headers());
    return value;
  };
  /** A read GitHub refuses for `user`'s spent quota, as the GitHub service records and throws it. */
  const refusal = (user: User) => {
    const message = `API rate limit exceeded for user ID ${user.id}.`;
    recordGithubOperationFailure(user, { kind: "rate_limited", message, retryAt: null }, null);
    return new GitHubRateLimitError(message, null);
  };
  /** A pull record at `head`: its head and base are the PR's version. */
  const pullAt = (head: string) => ({ ...PULL, head: { sha: head }, base: { sha: "base-sha" } });
  type Cache = ReturnType<typeof createPrGithubReadCache>;

  it.each<{ name: string; during?: (cache: Cache) => void; forget: (cache: Cache) => void; laterMs: number; answered: boolean }>([
    { name: "keeps the last answer", forget: () => {}, laterMs: 60_000, answered: true },
    { name: "never across a PR write or snapshot invalidation", forget: (cache: Cache) => cache.clearLive(), laterMs: 60_000, answered: false },
    { name: "never across a write or a Refresh of the repo", forget: (cache: Cache) => cache.forgetRepo(REPO), laterMs: 60_000, answered: false },
    { name: "never once the PR has a new head", forget: (cache: Cache) => cache.notePull(REPO, 42, pullAt("head-2")), laterMs: 60_000, answered: false },
    { name: "never once it is over an hour old", forget: () => {}, laterMs: 61 * 60_000, answered: false },
    // Another read learns of a new head while this one is still reading the old one.
    { name: "never under a head the read did not see", during: (cache: Cache) => cache.notePull(REPO, 42, pullAt("head-2")), forget: () => {}, laterMs: 60_000, answered: false },
  ])("answers a refused read from saved state: $name", async ({ during, forget, laterMs, answered }) => {
    let nowMs = 1_000;
    const warn = vi.fn();
    const cache = createPrGithubReadCache(() => nowMs, { logger: { warn } });
    cache.notePull(REPO, 42, pullAt("head-1"));
    await cache.readShared(REPO, 42, "files", async () => {
      const answer = await answeredAs(ALICE, ["a.ts"])();
      during?.(cache);
      return answer;
    });
    forget(cache);
    nowMs += laterMs;

    const read = cache.readShared(REPO, 42, "files", async () => { throw refusal(ALICE); });
    if (answered) {
      await expect(read).resolves.toEqual(["a.ts"]);
      expect(warn).toHaveBeenCalledWith("prs.github_read_answered_from_saved", expect.objectContaining({ read: "files:42" }));
    } else {
      await expect(read).rejects.toThrow(/rate limit/);
    }
  });

  it("never replays one GitHub user's answer to another", async () => {
    let nowMs = 1_000;
    const cache = createPrGithubReadCache(() => nowMs);
    cache.notePull(REPO, 42, pullAt("head-1"));
    await cache.readShared(REPO, 42, "files", answeredAs(ALICE, ["private.ts"]));
    nowMs += 60_000;

    // The person switched to Bob, whose quota is spent: Alice's answer stays hers.
    await expect(cache.readShared(REPO, 42, "files", async () => { throw refusal(BOB); })).rejects.toThrow(/user ID 2/);
    // Back on Alice, refused again: her own last answer stands.
    await expect(cache.readShared(REPO, 42, "files", async () => { throw refusal(ALICE); })).resolves.toEqual(["private.ts"]);
  });

  it("never keeps an answer a refusal degraded", async () => {
    let nowMs = 1_000;
    const cache = createPrGithubReadCache(() => nowMs);
    cache.notePull(REPO, 42, pullAt("head-1"));
    await cache.readShared(REPO, 42, "commits", answeredAs(ALICE, [{ sha: "c1", checkStatus: "success" }]));
    nowMs += 60_000;

    // Resolves, but a best-effort step inside it was refused and read the checks as "none".
    const degraded = await cache.readShared(REPO, 42, "commits", async () => {
      void refusal(ALICE);
      return [{ sha: "c1", checkStatus: "none" }];
    });
    expect(degraded).toEqual([{ sha: "c1", checkStatus: "success" }]);

    // Refused outright later: the last good answer stands, not the degraded one.
    nowMs += 6_000;
    const later = await cache.readShared(REPO, 42, "commits", async () => { throw refusal(ALICE); });
    expect(later).toEqual([{ sha: "c1", checkStatus: "success" }]);
  });

  it("sends one read for callers that ask about the same pull while it is in flight", async () => {
    const cache = createPrGithubReadCache(() => 1_000);
    let loads = 0;
    let answer: (value: string[]) => void = () => {};
    const load = () => {
      loads += 1;
      return new Promise<string[]>((resolve) => { answer = resolve; });
    };
    // A pane that mounts again and again while GitHub is answering the first read.
    const callers = Array.from({ length: 5 }, () => cache.whileQuiet(REPO, "files:42", PULL, load));
    answer(["a.ts"]);
    const answers = await Promise.all(callers);

    expect(loads).toBe(1);
    expect(answers).toEqual(Array.from({ length: 5 }, () => ["a.ts"]));
    // Every caller gets its own copy.
    answers[0]!.push("changed.ts");
    expect(answers[1]).toEqual(["a.ts"]);
  });
});

describe("PR security & resilience contracts", () => {
  it("redacts secrets and local host paths before publishing a PR transcript gist", async () => {
    const os = await import("node:os");
    const { formatPrTranscriptGistMarkdown, transcriptGistDescription } = await import("./prTranscriptGists");
    const home = os.homedir();
    const projectRoot = `${home}/secret-workspace/my-repo`;
    const worktreePath = `${projectRoot}/.ade/worktrees/lane-1`;
    const ghToken = ["ghp", "1234567890abcdefghijklmnopqrstuvwxyz"].join("_");
    const openaiKey = ["sk", "proj", "abcdefghijklmnopqrstuvwxyz1234567890"].join("-");

    const context = {
      repoOwner: "acme",
      repoName: "app",
      prNumber: 42,
      githubUrl: "https://github.com/acme/app/pull/42",
      laneId: "lane-1",
      laneName: "lane-1",
      projectRoot,
      worktreePath,
      exportedAt: "2026-12-12T00:00:00.000Z",
      session: {
        sessionId: "sess-1",
        title: `Fix auth token ${ghToken} in ${worktreePath}/src/auth.ts`,
        provider: "codex",
        model: "gpt-5",
      } as any,
      entries: [
        {
          id: "e1",
          kind: "message",
          role: "user",
          text: `Read ${worktreePath}/src/app.ts with Authorization: Bearer ${openaiKey}`,
          timestamp: "2026-12-12T00:00:00.000Z",
        },
        {
          id: "e2",
          kind: "message",
          role: "assistant",
          text: `Checked ${projectRoot}/.env and ${home}/.ssh/config using ${ghToken}`,
          timestamp: "2026-12-12T00:00:01.000Z",
        },
      ] as any[],
    };

    const md = formatPrTranscriptGistMarkdown(context);

    expect(md).not.toContain(ghToken);
    expect(md).not.toContain(openaiKey);
    expect(md).not.toContain(worktreePath);
    expect(md).not.toContain(projectRoot);
    expect(md).not.toContain(home);
    expect(md).toContain("<workspace>/src/app.ts");
    expect(md).toContain("<workspace>/.env");
    expect(md).toContain("~/.ssh/config");

    const desc = transcriptGistDescription(context);
    expect(desc).not.toContain(ghToken);
    expect(desc).not.toContain(openaiKey);
    expect(desc).not.toContain(worktreePath);
    expect(desc).not.toContain(projectRoot);
    expect(desc).not.toContain(home);
    expect(desc).toContain("<workspace>/src/auth.ts");
  });

  it("engages Tier 3 merge_state / unavailable when rulesets are empty and classic branch protection returns 403", async () => {
    const { createRequiredChecksResolver } = await import("./requiredChecks");
    const calledPaths: string[] = [];
    const apiRequest = async (req: { path: string }) => {
      calledPaths.push(req.path);
      if (req.path.includes("/rules/branches/")) return { status: 200, data: [] };
      if (req.path.includes("/protection")) {
        throw Object.assign(new Error("Forbidden"), { status: 403 });
      }
      return { status: 200, data: {} };
    };
    const resolver = createRequiredChecksResolver({
      apiRequest: apiRequest as any,
      logger: { debug() {}, info() {}, warn() {}, error() {} } as any,
    });
    expect(await resolver.resolve(REPO, "main", true)).toEqual({ contexts: null, source: "merge_state" });
    expect(await resolver.resolve(REPO, "main", false)).toEqual({ contexts: null, source: "unavailable" });
    expect(calledPaths.some((p) => p.includes("/rules/branches/main"))).toBe(true);
    expect(calledPaths.some((p) => p.includes("/branches/main/protection"))).toBe(true);

    const resolver404 = createRequiredChecksResolver({
      apiRequest: (async (req: { path: string }) => {
        if (req.path.includes("/rules/branches/")) return { status: 200, data: [] };
        throw Object.assign(new Error("Not Found"), { status: 404 });
      }) as any,
      logger: { debug() {}, info() {}, warn() {}, error() {} } as any,
    });
    expect(await resolver404.resolve(REPO, "main", true)).toEqual({ contexts: [], source: "rulesets" });
  });

  it("escalates githubReadBackoff exponentially across cooldown boundaries instead of pinning at rung 1", async () => {
    const { createGithubReadBackoff } = await import("./githubReadBackoff");
    const backoff = createGithubReadBackoff();
    const baseMs = 10_000;
    const t0 = 1_000_000;
    const err = new Error("transient 502");

    const first = backoff.record("pr:1", err, baseMs, t0);
    expect(first.attempts).toBe(1);
    expect(first.cooldownMs).toBeGreaterThanOrEqual(baseMs);
    // Cooldown expires; consecutive failures shortly after must climb the ladder instead of resetting to rung 1.
    const t1 = t0 + first.cooldownMs + 5_000;
    expect(backoff.isBackedOff("pr:1", t1)).toBe(false);
    const second = backoff.record("pr:1", err, baseMs, t1);
    expect(second.attempts).toBe(2);
    expect(second.cooldownMs).toBeGreaterThan(first.cooldownMs);

    const t2 = t1 + second.cooldownMs + 5_000;
    expect(backoff.isBackedOff("pr:1", t2)).toBe(false);
    const third = backoff.record("pr:1", err, baseMs, t2);
    expect(third.attempts).toBe(3);
    expect(third.cooldownMs).toBeGreaterThan(second.cooldownMs);
  });

  it("keeps prPollingService polling on the last good interval when reading project config throws", async () => {
    const { createPrPollingService } = await import("./prPollingService");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-24T12:00:00.000Z"));
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const summary = {
      id: "pr-1",
      laneId: "lane-1",
      projectId: "proj-1",
      repoOwner: "acme",
      repoName: "app",
      githubPrNumber: 101,
      githubUrl: "https://github.com/acme/app/pull/101",
      githubNodeId: "node-101",
      title: "Test PR",
      state: "open" as const,
      baseBranch: "main",
      headBranch: "feature/pr-1",
      checksStatus: "passing" as const,
      reviewStatus: "approved" as const,
      additions: 1,
      deletions: 0,
      lastSyncedAt: "2026-03-24T11:59:00.000Z",
      createdAt: "2026-03-24T11:59:00.000Z",
      updatedAt: "2026-03-24T11:59:00.000Z",
    };
    let configThrows = false;
    const refresh = vi.fn(async () => [summary]);
    const warn = vi.fn();
    const prService = {
      listAll: () => [summary],
      discoverLanePullRequests: vi.fn(async () => [summary]),
      refresh,
      getHotRefreshDelayMs: () => null,
      getHotRefreshPrIds: () => [],
    } as any;
    const service = createPrPollingService({
      logger: { debug() {}, info() {}, warn, error() {} } as any,
      prService,
      projectConfigService: {
        get: () => {
          if (configThrows) throw Object.assign(new Error("ENOENT: broken symlink"), { code: "ENOENT" });
          return { effective: { github: { prPollingIntervalSeconds: 20 } } };
        },
      } as any,
      onEvent: () => {},
    });
    try {
      service.start();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(prService.discoverLanePullRequests).toHaveBeenCalledTimes(1);
      const refreshesAfterStart = refresh.mock.calls.length;

      configThrows = true;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(refresh).toHaveBeenCalledTimes(refreshesAfterStart + 1);
      expect(warn).toHaveBeenCalledWith(
        "pr.poll.config_read_failed",
        expect.objectContaining({ fallbackIntervalMs: 20_000 }),
      );

      await vi.advanceTimersByTimeAsync(20_000);
      expect(refresh).toHaveBeenCalledTimes(refreshesAfterStart + 2);
      // Warning is throttled to once per 5 minutes even when config keeps throwing.
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      service.dispose();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});
