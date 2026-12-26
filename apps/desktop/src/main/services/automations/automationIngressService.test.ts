import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, type ClientOptions } from "ws";
import type { AutomationIngressEventRecord } from "../../../shared/types";
import { createAutomationIngressService, type AutomationIngressService } from "./automationIngressService";

const renamed = vi.hoisted(() => ({ to: null as { owner: string; name: string } | null }));
vi.mock("../../../../../ade-cli/src/services/projects/accountProjectAliases", async (importOriginal) => {
  const actual = await importOriginal<{ canonicalGithubRepoHere: (repo: { owner: string; name: string }) => { owner: string; name: string } }>();
  return {
    ...actual,
    canonicalGithubRepoHere: (repo: { owner: string; name: string }) => renamed.to ?? actual.canonicalGithubRepoHere(repo),
  };
});

const receivedAt = "2026-06-02T00:00:00.000Z";

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

class MockRelayWebSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  close = vi.fn(() => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1000, Buffer.alloc(0));
  });
  terminate = vi.fn(() => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006, Buffer.alloc(0));
  });

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receive(frame: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(frame)));
  }

  serverClose(code = 4401): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", code, Buffer.from("subscription expired"));
  }
}

function makeWebSocketHarness() {
  const sockets: MockRelayWebSocket[] = [];
  const factory = vi.fn((_: string, _options: ClientOptions) => {
    const socket = new MockRelayWebSocket();
    sockets.push(socket);
    return socket as unknown as WebSocket;
  });
  return { sockets, factory };
}

/**
 * A project that has drained the relay before: these tests are about later
 * drains. A first drain's history skip is the subject of the test "starts a
 * project's first drain at the newest event and still ingests …".
 */
const DRAINED_BEFORE = { get: () => "seq:1", set: () => {} };

describe("automationIngressService", () => {
  let service: AutomationIngressService | null = null;

  afterEach(() => {
    service?.dispose();
    service = null;
    renamed.to = null;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("accepts signed GitHub issue label webhooks and dispatches canonical issue triggers", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const ingestGithubWebhook = vi.fn(async () => ({
      processed: true,
      duplicate: false,
      repoOwner: "arul28",
      repoName: "ADE",
      githubPrNumber: null,
      linkedPrIds: [],
      reason: null,
    }));
    const dispatchIngressTrigger = vi.fn(async (args: Record<string, unknown>): Promise<AutomationIngressEventRecord> => ({
      id: "ingress-event-1",
      source: "local-webhook",
      eventKey: String(args.eventKey),
      automationIds: ["smoke-github-label-webhook-gate"],
      triggerType: "github.issue_labeled",
      eventName: "issues",
      status: "dispatched",
      summary: typeof args.summary === "string" ? args.summary : null,
      errorMessage: null,
      cursor: null,
      receivedAt,
    }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: (patch: Record<string, unknown>) => updates.push(patch),
        dispatchIngressTrigger,
        getIngressStatus: () => ({}),
      } as never,
      prService: { ingestGithubWebhook } as never,
      secretService: {
        getSecret: (ref: string) => ref === "automations.githubWebhook.secret" ? "github-secret" : null,
      } as never,
      listRules: () => [],
    });

    await service.start();
    const localStatus = updates
      .map((entry) => entry.localWebhook)
      .find((entry): entry is { port: number } => Boolean(entry && typeof (entry as { port?: unknown }).port === "number"));
    expect(localStatus?.port).toBeGreaterThan(0);

    const body = JSON.stringify({
      action: "labeled",
      repository: { full_name: "arul28/ADE" },
      sender: { login: "octocat" },
      label: { name: "ade-webhook-smoke" },
      issue: {
        number: 75,
        title: "Smoke webhook issue",
        body: "Webhook body",
        html_url: "https://github.com/arul28/ADE/issues/75",
        user: { login: "octocat" },
        labels: [{ name: "ade-webhook-smoke" }],
      },
    });
    const signature = `sha256=${createHmac("sha256", "github-secret").update(Buffer.from(body)).digest("hex")}`;

    const response = await fetch(`http://127.0.0.1:${localStatus!.port}/github-webhooks`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "delivery-1",
        "x-hub-signature-256": signature,
      },
      body,
    });

    expect(response.status).toBe(202);
    expect(ingestGithubWebhook).toHaveBeenCalledWith(expect.objectContaining({
      eventName: "issues",
      deliveryId: "delivery-1",
      payload: expect.objectContaining({
        repository: expect.objectContaining({ full_name: "arul28/ADE" }),
      }),
    }));
    expect(dispatchIngressTrigger).toHaveBeenCalledWith(expect.objectContaining({
      source: "local-webhook",
      eventKey: "github:delivery-1:github.issue_labeled",
      triggerType: "github.issue_labeled",
      eventName: "issues",
      repo: "arul28/ADE",
      labels: ["ade-webhook-smoke"],
      author: "octocat",
      issue: expect.objectContaining({
        number: 75,
        title: "Smoke webhook issue",
        repo: "arul28/ADE",
        labels: ["ade-webhook-smoke"],
      }),
    }));
  });

  it.each([
    ["only the raw event where a GitHub poller runs beside it", false, false],
    ["the typed event too where no poller runs (the brain)", true, false],
    ["the typed event even when the raw dispatch fails", true, true],
  ] as const)("polls GitHub relay events with the stored cursor, fills the PR cache, and dispatches %s", async (_label, typed, rawFails) => {
    const updates: Array<Record<string, unknown>> = [];
    const cursors = new Map<string, string | null>([["github-relay", "delivery-1"]]);
    const ingestGithubWebhook = vi.fn(async () => ({
      processed: true,
      duplicate: false,
      repoOwner: "arul28",
      repoName: "ADE",
      githubPrNumber: 42,
      linkedPrIds: [],
      reason: null,
    }));
    const dispatchIngressTrigger = vi.fn(async (args: Record<string, unknown>): Promise<AutomationIngressEventRecord> => {
      // A failed raw dispatch must not drop the typed one, nor stall the drain.
      if (rawFails && args.triggerType === "github-webhook") throw new Error("raw dispatch failed");
      return {
      id: "ingress-event-2",
      source: "github-relay",
      eventKey: String(args.eventKey),
      automationIds: [],
      triggerType: "github-webhook",
      eventName: "pull_request",
      status: "dispatched",
      summary: typeof args.summary === "string" ? args.summary : null,
      errorMessage: null,
      cursor: typeof args.cursor === "string" ? args.cursor : null,
      receivedAt,
      };
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      events: [
        {
          cursor: "seq:2",
          eventId: "delivery-2",
          githubEvent: "pull_request",
          summary: "GitHub pull_request · synchronize · arul28/ADE · #42",
          createdAt: receivedAt,
          payload: {
            action: "synchronize",
            repository: { full_name: "arul28/ADE" },
            pull_request: {
              number: 42,
              title: "Wire webhook relay",
              html_url: "https://github.com/arul28/ADE/pull/42",
              head: { ref: "feature/webhooks" },
              base: { ref: "main" },
            },
          },
        },
        {
          cursor: "seq:2",
          eventId: "delivery-2c",
          githubEvent: "issue_comment",
          summary: "GitHub issue_comment · created · arul28/ADE · #42",
          createdAt: receivedAt,
          payload: {
            action: "created",
            repository: { full_name: "arul28/ADE" },
            sender: { login: "dependabot[bot]" },
            issue: {
              number: 42,
              title: "Wire webhook relay",
              body: "The PR description",
              pull_request: { url: "https://api.github.com/repos/arul28/ADE/pulls/42" },
            },
            comment: { body: "@dependabot rebase", user: { login: "dependabot[bot]" } },
          },
        },
        {
          cursor: "seq:2",
          eventId: "delivery-2r",
          githubEvent: "pull_request_review",
          summary: "GitHub pull_request_review · submitted · arul28/ADE · #42",
          createdAt: receivedAt,
          payload: {
            action: "submitted",
            repository: { full_name: "arul28/ADE" },
            sender: { login: "octocat" },
            review: { body: "Looks good, ship it", user: { login: "octocat" } },
            pull_request: {
              number: 42,
              title: "Wire webhook relay",
              body: "The PR description",
              html_url: "https://github.com/arul28/ADE/pull/42",
              head: { ref: "feature/webhooks" },
              base: { ref: "main" },
            },
          },
        },
      ],
      nextCursor: "seq:2",
    }), { headers: { "content-type": "application/json" } }));

    const waitSignal = vi.fn();
    vi.stubEnv("ADE_GITHUB_RELAY_API_BASE_URL", "https://relay.example.com/");
    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: (patch: Record<string, unknown>) => updates.push(patch),
        eventWaits: { has: () => true, start() {}, signal: waitSignal },
        dispatchIngressTrigger,
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor: ({ source, cursor }: { source: string; cursor: string | null }) => {
          cursors.set(source, cursor);
        },
        getIngressStatus: () => ({}),
      } as never,
      // The comment's PR is tracked, so its branches come from the local row.
      prService: {
        ingestGithubWebhook,
        listAll: () => [{ githubPrNumber: 42, repoOwner: "arul28", repoName: "ADE", headBranch: "feature/webhooks", baseBranch: "main" }],
      } as never,
      secretService: {
        getSecret: (ref: string) => {
          if (ref === "automations.githubRelay.remoteProjectId") return "project 1";
          if (ref === "automations.githubRelay.accessToken") return "relay-token";
          return null;
        },
      } as never,
      getAccountAccessToken: vi.fn(async () => "clerk-account-token"),
      listRules: () => [],
      ...(typed ? { relayDispatchesTypedGithubEvents: true } : {}),
    });

    await service.pollNow();

    expect(waitSignal).toHaveBeenCalledWith(expect.objectContaining({
      event: "github.pr_review_submitted", number: 42, repo: "arul28/ADE", targetBranch: "main", at: receivedAt,
    }));
    // `github.pr_*` rules match only the typed event. Sending it where a poller
    // also does would start one rule twice for one PR.
    const typedCalls = dispatchIngressTrigger.mock.calls.filter(([args]) => args.triggerType !== "github-webhook");
    if (typed) {
      expect(typedCalls).toHaveLength(3);
      // A review rule's bodyRegex reads the review, not the PR description.
      expect(typedCalls.find(([args]) => args.triggerType === "github.pr_review_submitted")?.[0]).toMatchObject({
        pr: expect.objectContaining({ number: 42, body: "Looks good, ship it" }),
      });
      // A comment rule's bodyRegex reads the new comment, not the PR description.
      expect(typedCalls.find(([args]) => args.triggerType === "github.pr_commented")?.[0]).toMatchObject({
        author: "dependabot[bot]",
        // A comment webhook names no branch; a branch-filtered comment rule
        // needs the tracked PR's branches to match at all.
        branch: "feature/webhooks",
        targetBranch: "main",
        pr: expect.objectContaining({ number: 42, body: "@dependabot rebase", headBranch: "feature/webhooks" }),
      });
      expect(typedCalls.find(([args]) => args.triggerType === "github.pr_updated")?.[0]).toMatchObject({
        source: "github-relay",
        eventKey: "delivery-2:github.pr_updated",
        triggerType: "github.pr_updated",
        cursor: "seq:2",
        repo: "arul28/ADE",
        draftState: "ready",
        pr: expect.objectContaining({ number: 42, headBranch: "feature/webhooks", baseBranch: "main" }),
      });
    } else {
      expect(typedCalls).toHaveLength(0);
    }

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://relay.example.com/projects/project%201/github/events?after=delivery-1",
      expect.objectContaining({
        headers: expect.objectContaining({
          authorization: expect.stringMatching(/^Bearer ade_proj_[0-9a-f]{64}$/),
        }),
      }),
    );
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get("x-ade-account-token")).toBeNull();
    expect(ingestGithubWebhook).toHaveBeenCalledWith(expect.objectContaining({
      eventName: "pull_request",
      deliveryId: "delivery-2",
      payload: expect.objectContaining({
        repository: expect.objectContaining({ full_name: "arul28/ADE" }),
      }),
    }));
    expect(dispatchIngressTrigger).toHaveBeenCalledWith(expect.objectContaining({
      source: "github-relay",
      eventKey: "delivery-2",
      triggerType: "github-webhook",
      cursor: "seq:2",
      rawPayload: expect.objectContaining({
        pull_request: expect.objectContaining({ number: 42 }),
      }),
    }));
    expect(cursors.get("github-relay")).toBe("seq:2");
    expect(updates).toContainEqual(expect.objectContaining({
      githubRelay: expect.objectContaining({
        healthy: true,
        status: "ready",
        lastCursor: "seq:2",
      }),
    }));
  });

  it("refuses construction without cursor persistence when automations are unavailable", () => {
    expect(() => createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: null,
      prService: { ingestGithubWebhook: vi.fn() } as never,
      secretService: { getSecret: () => null } as never,
      listRules: () => [],
    })).toThrowError(/ingressCursorStore/);
  });

  it("refuses to poll the hosted repo relay without GitHub App user authorization", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      events: [],
      nextCursor: null,
    }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: (patch: Record<string, unknown>) => updates.push(patch),
        dispatchIngressTrigger: vi.fn(),
        getIngressCursor: () => null,
        setIngressCursor: vi.fn(),
        getIngressStatus: () => ({}),
      } as never,
      secretService: {
        getSecret: () => null,
      } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => {
          throw new Error("Authorize the ADE GitHub App with GitHub before using the hosted relay.");
        }),
      },
      listRules: () => [],
    });

    await service.pollNow();

    expect(fetchSpy).not.toHaveBeenCalled();
    // Missing authorization is an idle "disabled" state (quiet auth-pending
    // cooldown), not a recurring error.
    expect(updates).toContainEqual(expect.objectContaining({
      githubRelay: expect.objectContaining({
        healthy: false,
        status: "disabled",
        lastError: "Authorize the ADE GitHub App with GitHub before using the hosted relay.",
      }),
    }));
  });

  it("polls the hosted repo relay with only the signed-in account credential", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      events: [],
      nextCursor: null,
    }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(),
        getIngressCursor: () => null,
        setIngressCursor: vi.fn(),
        getIngressStatus: () => ({}),
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => {
          throw new Error("GitHub App user auth is absent on this machine.");
        }),
      },
      getAccountAccessToken: vi.fn(async () => "clerk-account-token"),
      listRules: () => [],
    });

    await service.pollNow();

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://ade-github-webhook-relay.arulsharma1028.workers.dev/github/repos/arul28/ADE/events?order=asc&limit=100",
      expect.objectContaining({
        headers: expect.objectContaining({
          "x-ade-account-token": "clerk-account-token",
        }),
      }),
    );
    const headers = (fetchSpy.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it("drains hosted repo pages oldest-first and persists each completed page cursor", async () => {
    const cursors = new Map<string, string | null>([["github-relay", "seq:2"]]);
    const setIngressCursor = vi.fn(({ source, cursor }: { source: string; cursor: string | null }) => {
      cursors.set(source, cursor);
    });
    const dispatchOrder: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:3", eventId: "delivery-3", githubEvent: "pull_request", payload: {} },
          { cursor: "seq:4", eventId: "delivery-4", githubEvent: "pull_request", payload: {} },
        ],
        nextCursor: "seq:4",
        hasMore: true,
      }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:5", eventId: "delivery-5", githubEvent: "pull_request", payload: {} },
        ],
        nextCursor: "seq:5",
        hasMore: false,
      }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(async ({ eventKey }: { eventKey: string }) => {
          dispatchOrder.push(eventKey);
        }),
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      "https://ade-github-webhook-relay.arulsharma1028.workers.dev/github/repos/arul28/ADE/events?order=asc&limit=100&after=seq%3A2",
      expect.any(Object),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      "https://ade-github-webhook-relay.arulsharma1028.workers.dev/github/repos/arul28/ADE/events?order=asc&limit=100&after=seq%3A4",
      expect.any(Object),
    );
    expect(dispatchOrder).toEqual(["delivery-3", "delivery-4", "delivery-5"]);
    expect(setIngressCursor.mock.calls.map(([entry]) => entry.cursor)).toEqual(["seq:4", "seq:5"]);
    expect(cursors.get("github-relay")).toBe("seq:5");
  });

  it("reconciles PRs from committed pages when a later relay page fails", async () => {
    const logger = makeLogger();
    const cursors = new Map<string, string | null>([["github-relay", "seq:2"]]);
    const onPrStateIngested = vi.fn();
    const ingestGithubWebhook = vi.fn(async () => ({
      processed: true,
      duplicate: false,
      repoOwner: "arul28",
      repoName: "ADE",
      githubPrNumber: 3,
      linkedPrIds: ["pr-3"],
      reason: null,
    }));
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:3", eventId: "delivery-3", githubEvent: "pull_request", payload: {} },
        ],
        nextCursor: "seq:3",
        hasMore: true,
      }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response("upstream error", { status: 500 }));

    service = createAutomationIngressService({
      logger: logger as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(),
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor: ({ source, cursor }: { source: string; cursor: string | null }) => {
          cursors.set(source, cursor);
        },
        getIngressStatus: () => ({}),
      } as never,
      prService: { ingestGithubWebhook } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      onPrStateIngested,
      listRules: () => [],
    });

    await service.pollNow();

    expect(cursors.get("github-relay")).toBe("seq:3");
    expect(onPrStateIngested).toHaveBeenCalledOnce();
    expect(onPrStateIngested).toHaveBeenCalledWith(["pr-3"]);
    expect(logger.warn).toHaveBeenCalledWith(
      "automations.github_relay_poll_failed",
      expect.objectContaining({ error: "GitHub relay poll failed (500): upstream error" }),
    );
  });

  it("repairs repository stack state after an expired relay cursor is committed", async () => {
    const setIngressCursor = vi.fn();
    const reconcileGithubStacks = vi.fn(async () => []);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      events: [],
      nextCursor: "seq:9",
      cursorExpired: true,
      hasMore: false,
    }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(),
        getIngressCursor: () => "seq:2",
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      prService: {
        ingestGithubWebhook: vi.fn(),
        reconcileGithubStacks,
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    expect(setIngressCursor).toHaveBeenCalledWith({
      source: "github-relay",
      cursor: "seq:9",
    });
    expect(reconcileGithubStacks).toHaveBeenCalledWith({
      owner: "arul28",
      name: "ADE",
    });
    expect(reconcileGithubStacks.mock.invocationCallOrder[0]).toBeLessThan(
      setIngressCursor.mock.invocationCallOrder[0]!,
    );
  });

  it("retries cursor-expiry stack repair before committing the replacement cursor", async () => {
    const cursors = new Map<string, string | null>([["github-relay", "seq:2"]]);
    const setIngressCursor = vi.fn(({ source, cursor }: { source: string; cursor: string | null }) => {
      cursors.set(source, cursor);
    });
    const reconcileGithubStacks = vi.fn()
      .mockRejectedValueOnce(new Error("stack list timed out"))
      .mockResolvedValueOnce([]);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({
      events: [],
      nextCursor: "seq:9",
      cursorExpired: true,
      hasMore: false,
    }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(),
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      prService: {
        ingestGithubWebhook: vi.fn(),
        reconcileGithubStacks,
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();
    expect(cursors.get("github-relay")).toBe("seq:2");
    expect(setIngressCursor).not.toHaveBeenCalled();

    await service.pollNow();
    expect(reconcileGithubStacks).toHaveBeenCalledTimes(2);
    expect(cursors.get("github-relay")).toBe("seq:9");
    expect(setIngressCursor).toHaveBeenCalledWith({
      source: "github-relay",
      cursor: "seq:9",
    });
  });

  it("skips a failing event and still advances the relay cursor (poison-event guard)", async () => {
    const logger = makeLogger();
    const setIngressCursor = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      events: [
        { cursor: "seq:3", eventId: "delivery-3", githubEvent: "pull_request", payload: {} },
        { cursor: "seq:4", eventId: "delivery-4", githubEvent: "pull_request", payload: {} },
      ],
      nextCursor: "seq:4",
      hasMore: false,
    }), { headers: { "content-type": "application/json" } }));
    const dispatchIngressTrigger = vi.fn(async ({ eventKey }: { eventKey: string }) => {
      if (eventKey === "delivery-4") throw new Error("dispatch failed");
    });

    service = createAutomationIngressService({
      logger: logger as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger,
        getIngressCursor: () => "seq:2",
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    // A deterministically-failing event must not stall ingest for the repo:
    // it is logged and skipped, and the durable cursor moves past it so the
    // next drain does not replay the same poisoned page forever.
    expect(dispatchIngressTrigger).toHaveBeenCalledTimes(2);
    expect(setIngressCursor).toHaveBeenCalledWith({ source: "github-relay", cursor: "seq:4" });
    expect(logger.warn).toHaveBeenCalledWith("automations.github_relay_dispatch_failed", expect.objectContaining({
      eventId: "delivery-4",
      error: "dispatch failed",
    }));
  });

  it("skips a failing PR ingest and still advances the relay cursor", async () => {
    const logger = makeLogger();
    const setIngressCursor = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
      events: [
        { cursor: "seq:3", eventId: "delivery-3", githubEvent: "pull_request", payload: {} },
        { cursor: "seq:4", eventId: "delivery-4", githubEvent: "pull_request", payload: {} },
      ],
      nextCursor: "seq:4",
      hasMore: false,
    }), { headers: { "content-type": "application/json" } }));
    const ingestGithubWebhook = vi.fn(async ({ deliveryId }: { deliveryId: string }) => {
      if (deliveryId === "delivery-3") throw new Error("ingest failed");
      return { processed: true, duplicate: false, linkedPrIds: [] };
    });

    service = createAutomationIngressService({
      logger: logger as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(async () => {}),
        getIngressCursor: () => "seq:2",
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      prService: { ingestGithubWebhook } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    expect(ingestGithubWebhook).toHaveBeenCalledTimes(2);
    expect(setIngressCursor).toHaveBeenCalledWith({ source: "github-relay", cursor: "seq:4" });
    expect(logger.warn).toHaveBeenCalledWith("automations.github_relay_pr_ingest_failed", expect.objectContaining({
      eventId: "delivery-3",
      error: "ingest failed",
    }));
  });

  it("does not advance the relay cursor when the page fetch fails", async () => {
    const logger = makeLogger();
    const setIngressCursor = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("upstream unavailable", { status: 503 }));

    service = createAutomationIngressService({
      logger: logger as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(async () => {}),
        getIngressCursor: () => "seq:2",
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    // Transport/page failures must abort the drain without moving the durable
    // cursor — only per-event processing failures are skip-and-advance.
    expect(setIngressCursor).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("automations.github_relay_poll_failed", expect.objectContaining({
      error: expect.stringContaining("503"),
    }));
  });

  it("preserves committed reconciliation when a later relay page is superseded", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const logger = makeLogger();
    const cursors = new Map<string, string | null>([["github-relay", "seq:2"]]);
    const onPrStateIngested = vi.fn();
    let resolveOldSecondPage: ((response: Response) => void) | null = null;
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:3", eventId: "delivery-3", githubEvent: "pull_request", payload: {} },
        ],
        nextCursor: "seq:3",
        hasMore: true,
      }), { headers: { "content-type": "application/json" } }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => {
        resolveOldSecondPage = resolve;
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [],
        nextCursor: "seq:3",
        hasMore: false,
      }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: logger as never,
      automationService: {
        updateIngressStatus: (patch: Record<string, unknown>) => updates.push(patch),
        dispatchIngressTrigger: vi.fn(),
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor: ({ source, cursor }: { source: string; cursor: string | null }) => {
          cursors.set(source, cursor);
        },
        getIngressStatus: () => ({}),
      } as never,
      prService: {
        ingestGithubWebhook: vi.fn(async () => ({
          processed: true,
          duplicate: false,
          repoOwner: "arul28",
          repoName: "ADE",
          githubPrNumber: 3,
          linkedPrIds: ["pr-3"],
          reason: null,
        })),
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      onPrStateIngested,
      listRules: () => [],
    });

    const firstStart = service.start();
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(cursors.get("github-relay")).toBe("seq:3");
    expect(onPrStateIngested).toHaveBeenCalledOnce();
    expect(onPrStateIngested).toHaveBeenCalledWith(["pr-3"]);

    service.stop();
    const secondStart = service.start();
    const resolveStalePage = resolveOldSecondPage as ((response: Response) => void) | null;
    if (!resolveStalePage) throw new Error("Expected the old second page to be in flight");
    resolveStalePage(new Response("stale failure", { status: 500 }));
    await Promise.all([firstStart, secondStart]);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(onPrStateIngested).toHaveBeenCalledOnce();
    expect(logger.warn).not.toHaveBeenCalledWith(
      "automations.github_relay_poll_failed",
      expect.anything(),
    );
    expect(updates).not.toContainEqual(expect.objectContaining({
      githubRelay: expect.objectContaining({ status: "error" }),
    }));
    expect(updates.at(-1)).toEqual(expect.objectContaining({
      githubRelay: expect.objectContaining({ healthy: true, status: "ready" }),
    }));
  });

  it("opens the repo subscription with the signed-in account credential", async () => {
    const webSockets = makeWebSocketHarness();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ events: [], nextCursor: null, hasMore: false }), {
        headers: { "content-type": "application/json" },
      }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: null,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => {
          throw new Error("GitHub App user auth is absent on this machine.");
        }),
      },
      getAccountAccessToken: vi.fn(async () => "clerk-account-token"),
      listRules: () => [],
      ingressCursorStore: DRAINED_BEFORE,
      webSocketFactory: webSockets.factory,
    });

    await service.start();

    expect(webSockets.sockets).toHaveLength(1);
    expect(webSockets.factory).toHaveBeenCalledWith(
      "wss://ade-github-webhook-relay.arulsharma1028.workers.dev/github/repos/arul28/ADE/subscribe",
      expect.objectContaining({
        headers: expect.objectContaining({ "x-ade-account-token": "clerk-account-token" }),
      }),
    );
    const options = webSockets.factory.mock.calls[0]?.[1];
    expect(options?.headers).not.toHaveProperty("authorization");
  });

  it("captures head before syncing PRs, jumps past a stale multi-page wake backlog when no GitHub automation rules are enabled, reconciles linked PRs, and drains events arriving mid-sync", async () => {
    const cursors = new Map<string, string | null>([["github-relay", "seq:100"]]);
    const setIngressCursor = vi.fn(({ source, cursor }: { source: string; cursor: string | null }) => {
      cursors.set(source, cursor);
    });
    const staleAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const freshAt = new Date().toISOString();
    const order: string[] = [];
    const readPullsChangedSince = vi.fn(async () => {
      order.push("readPullsChangedSince");
      return { completed: true, linkedPrIds: ["pr-open-1"] };
    });
    const reconcileGithubStacks = vi.fn(async () => {
      order.push("reconcileGithubStacks");
    });
    const onPrStateIngested = vi.fn();
    const ingestGithubWebhook = vi.fn(async ({ deliveryId }: { deliveryId: string }) => ({
      processed: true,
      duplicate: false,
      repoOwner: "arul28",
      repoName: "ADE",
      githubPrNumber: 1,
      linkedPrIds: deliveryId === "delivery-1000" ? ["pr-fresh-2"] : [],
      reason: null,
    }));
    const dispatchIngressTrigger = vi.fn(async () => null);
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        order.push("fetch:page1");
        return new Response(JSON.stringify({
          events: [
            { cursor: "seq:101", eventId: "delivery-101", githubEvent: "check_run", createdAt: staleAt, payload: {} },
          ],
          nextCursor: "seq:101",
          hasMore: true,
        }), { headers: { "content-type": "application/json" } });
      })
      .mockImplementationOnce(async () => {
        order.push("fetch:head");
        return new Response(JSON.stringify({
          events: [],
          nextCursor: "seq:999",
          hasMore: false,
        }), { headers: { "content-type": "application/json" } });
      })
      .mockImplementationOnce(async () => {
        order.push("fetch:afterHead");
        return new Response(JSON.stringify({
          events: [
            { cursor: "seq:1000", eventId: "delivery-1000", githubEvent: "pull_request", createdAt: freshAt, payload: {} },
          ],
          nextCursor: "seq:1000",
          hasMore: false,
        }), { headers: { "content-type": "application/json" } });
      });

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger,
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      prService: {
        readPullsChangedSince,
        reconcileGithubStacks,
        ingestGithubWebhook,
      } as never,
      onPrStateIngested,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    expect(order).toEqual([
      "fetch:page1",
      "fetch:head",
      "readPullsChangedSince",
      "reconcileGithubStacks",
      "fetch:afterHead",
    ]);
    expect(String(fetchSpy.mock.calls[1]?.[0])).toContain("limit=1");
    expect(String(fetchSpy.mock.calls[2]?.[0])).toContain("after=seq%3A999");
    expect(ingestGithubWebhook).toHaveBeenCalledTimes(1);
    expect(ingestGithubWebhook).toHaveBeenCalledWith(expect.objectContaining({ deliveryId: "delivery-1000" }));
    expect(onPrStateIngested).toHaveBeenNthCalledWith(1, ["pr-open-1"], { late: true });
    expect(onPrStateIngested).toHaveBeenNthCalledWith(2, ["pr-fresh-2"]);
    expect(cursors.get("github-relay")).toBe("seq:1000");
  });

  it("replays stale pages instead of skipping when readPullsChangedSince is incomplete (paused or page-capped)", async () => {
    const cursors = new Map<string, string | null>([["github-relay", "seq:100"]]);
    const setIngressCursor = vi.fn(({ source, cursor }: { source: string; cursor: string | null }) => {
      cursors.set(source, cursor);
    });
    const staleAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const ingestGithubWebhook = vi.fn(async () => ({
      processed: true,
      duplicate: false,
      repoOwner: "arul28",
      repoName: "ADE",
      githubPrNumber: 1,
      linkedPrIds: [],
      reason: null,
    }));
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:101", eventId: "delivery-101", githubEvent: "pull_request", createdAt: staleAt, payload: {} },
        ],
        nextCursor: "seq:101",
        hasMore: true,
      }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [],
        nextCursor: "seq:999",
        hasMore: false,
      }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:102", eventId: "delivery-102", githubEvent: "pull_request", createdAt: staleAt, payload: {} },
        ],
        nextCursor: "seq:102",
        hasMore: false,
      }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger: vi.fn(async () => null),
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      prService: {
        readPullsChangedSince: vi.fn(async () => ({ completed: false, linkedPrIds: [] })),
        reconcileGithubStacks: vi.fn(async () => {}),
        ingestGithubWebhook,
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [],
    });

    await service.pollNow();

    expect(ingestGithubWebhook).toHaveBeenCalledTimes(2);
    expect(cursors.get("github-relay")).toBe("seq:102");
  });

  it("shows a first drain's skipped history to armed waits, but never to saved rules, across a repository rename", async () => {
    renamed.to = { owner: "arul28", name: "DAEX" };
    let cursor: string | null = null;
    const closed = (seq: number, number: number, merged: boolean) => ({
      cursor: `seq:${seq}`, eventId: `delivery-${seq}`, githubEvent: "pull_request", createdAt: receivedAt,
      payload: {
        action: "closed", repository: { full_name: "arul28/DAEX" },
        pull_request: { number, title: "PR", merged, head: { ref: "topic" }, base: { ref: "main" } },
      },
    });
    const history = [closed(1, 41, true), closed(2, 42, false), closed(3, 43, true)];
    let failSecondPage = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const query = new URL(String(input)).searchParams;
      const after = Number(query.get("after")?.slice(4) ?? 0);
      if (query.get("order") !== "asc") return Response.json({ events: history.slice(-1), nextCursor: `seq:${history.length}` });
      if (after === 2 && failSecondPage) {
        failSecondPage = false;
        return new Response("offline", { status: 503 });
      }
      const events = history.slice(after, after + 2);
      return Response.json({
        events, nextCursor: events.at(-1)?.cursor ?? `seq:${after}`, hasMore: after + 2 < history.length,
      });
    });
    const signal = vi.fn();
    const dispatchIngressTrigger = vi.fn(async (_: Record<string, unknown>) => null);
    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        eventWaits: { has: () => true, start() {}, signal },
        dispatchIngressTrigger,
        getIngressCursor: () => cursor,
        setIngressCursor: (entry: { cursor: string | null }) => { cursor = entry.cursor; },
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: async () => ({ owner: "arul28", name: "ADE" }),
        getAppUserTokenForRelay: async () => "ghu_app_user_token",
      },
      listRules: () => [],
      relayDispatchesTypedGithubEvents: true,
    });

    await service.pollNow();
    expect(cursor).toBeNull();
    await service.pollNow();
    expect(cursor).toBe("seq:3");
    expect(dispatchIngressTrigger).not.toHaveBeenCalled();
    // The wait was armed under the origin's old name.
    for (const [number, event] of [[41, "github.pr_merged"], [42, "github.pr_closed"], [43, "github.pr_merged"]]) {
      expect(signal).toHaveBeenCalledWith({ event, number, repo: "arul28/ADE", targetBranch: "main", at: receivedAt });
    }

    signal.mockClear();
    history.push(closed(4, 44, true));
    await service.pollNow();
    expect(dispatchIngressTrigger.mock.calls.map(([args]) => args.eventKey)).toEqual(["delivery-4", "delivery-4:github.pr_merged"]);
    expect(signal).toHaveBeenCalledWith(expect.objectContaining({ number: 44, repo: "arul28/ADE" }));
  });

  it("shows skipped history to a wait that an earlier event can satisfy, and only then", async () => {
    const run = {
      cursor: "seq:1", eventId: "delivery-1", githubEvent: "workflow_run", createdAt: receivedAt,
      payload: {
        action: "completed", repository: { full_name: "arul28/ADE" },
        workflow_run: {
          id: 900, run_attempt: 1, name: "CI", status: "completed", conclusion: "success", event: "push",
          head_branch: "main", head_repository: { full_name: "arul28/ADE" },
        },
      },
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ events: [run], nextCursor: "seq:1", hasMore: false }));
    const armedAfter = (ms: number, selector: object) => ({
      status: "waiting", event: "github.workflow_run_completed", createdAt: new Date(Date.parse(receivedAt) + ms).toISOString(), ...selector,
    });
    const signalled = async (wait: object, arming = false) => {
      const signal = vi.fn();
      let cursor: string | null = null;
      service = createAutomationIngressService({
        logger: makeLogger() as never,
        automationService: {
          updateIngressStatus: vi.fn(),
          eventWaits: { has: () => true, start() {}, signal, list: () => [wait], hasArmingWorkflow: () => arming },
          getIngressCursor: () => cursor,
          setIngressCursor: (entry: { cursor: string | null }) => { cursor = entry.cursor; },
        } as never,
        secretService: { getSecret: () => null } as never,
        githubService: {
          detectRepo: async () => ({ owner: "arul28", name: "ADE" }),
          getAppUserTokenForRelay: async () => "ghu_app_user_token",
        },
        listRules: () => [],
      });
      await service.pollNow();
      service.dispose();
      return signal.mock.calls.length;
    };
    expect(await signalled(armedAfter(60_000, { branch: "main" })), "a branch wait armed well after").toBe(0);
    expect(await signalled(armedAfter(60_000, { runId: "900" })), "a named run stays finished").toBe(1);
    expect(await signalled(armedAfter(2_000, { branch: "main" })), "within the clocks' difference").toBe(1);
    expect(await signalled(armedAfter(60_000, { branch: "main" }), true), "a run wait still being set up").toBe(1);
  });

  it("repairs waits after an absence longer than the history the relay still holds, also when that is under a day", async () => {
    const HOUR_MS = 60 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(receivedAt) });
    let held: Record<string, number> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ events: [], nextCursor: "seq:1", hasMore: false, ...held }));
    const reconcile = vi.fn(async (_repo: string, _cursor: string | null, _createdBefore?: number) => {});
    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        eventWaits: { has: () => true, start() {}, signal: vi.fn(), reconcile },
        getIngressCursor: DRAINED_BEFORE.get,
        setIngressCursor: DRAINED_BEFORE.set,
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: async () => ({ owner: "arul28", name: "ADE" }),
        getAppUserTokenForRelay: async () => "ghu_app_user_token",
      },
      listRules: () => [],
    });
    /** Whether a drain after `hours` away repairs the waits, and those older than how many hours. */
    const drainAfter = async (hours: number, answer: Record<string, number>) => {
      vi.setSystemTime(Date.now() + hours * HOUR_MS);
      held = answer;
      reconcile.mockClear();
      await service!.pollNow();
      return reconcile.mock.calls.map(([, , createdBefore]) => (Date.now() - createdBefore!) / HOUR_MS);
    };
    // A full database left four hours of history.
    const fourHours = { retentionDays: 1, retentionMs: 4 * HOUR_MS };

    expect(await drainAfter(0, fourHours), "a cold start").toEqual([4]);
    expect(await drainAfter(3, fourHours)).toEqual([]);
    expect(await drainAfter(6, fourHours)).toEqual([4]);
    expect(await drainAfter(6, { retentionDays: 2 }), "a relay without retentionMs").toEqual([]);
    expect(await drainAfter(49, { retentionDays: 2 })).toEqual([48]);
  });

  it("replays stale pages when a GitHub automation rule is enabled and keeps cursor writes page-scoped", async () => {
    const cursors = new Map<string, string | null>([["github-relay", "seq:100"]]);
    const setIngressCursor = vi.fn(({ source, cursor }: { source: string; cursor: string | null }) => {
      cursors.set(source, cursor);
    });
    const staleAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const dispatchIngressTrigger = vi.fn(async () => null);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:101", eventId: "delivery-101", githubEvent: "pull_request", createdAt: staleAt, payload: {} },
        ],
        nextCursor: "seq:101",
        hasMore: true,
      }), { headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        events: [
          { cursor: "seq:102", eventId: "delivery-102", githubEvent: "pull_request", createdAt: staleAt, payload: {} },
        ],
        nextCursor: "seq:102",
        hasMore: false,
      }), { headers: { "content-type": "application/json" } }));

    service = createAutomationIngressService({
      logger: makeLogger() as never,
      automationService: {
        updateIngressStatus: vi.fn(),
        dispatchIngressTrigger,
        getIngressCursor: (source: string) => cursors.get(source) ?? null,
        setIngressCursor,
        getIngressStatus: () => ({}),
      } as never,
      prService: {
        readPullsChangedSince: vi.fn(async () => ({ completed: true, linkedPrIds: [] })),
        reconcileGithubStacks: vi.fn(async () => {}),
        ingestGithubWebhook: vi.fn(async () => ({
          processed: true,
          duplicate: false,
          repoOwner: "arul28",
          repoName: "ADE",
          githubPrNumber: 1,
          linkedPrIds: [],
          reason: null,
        })),
      } as never,
      secretService: { getSecret: () => null } as never,
      githubService: {
        detectRepo: vi.fn(async () => ({ owner: "arul28", name: "ADE" })),
        getAppUserTokenForRelay: vi.fn(async () => "ghu_app_user_token"),
      },
      listRules: () => [{
        id: "rule-gh",
        name: "PR Watch",
        enabled: true,
        triggers: [{ type: "github-webhook" }],
      } as never],
    });

    await service.pollNow();

    expect(dispatchIngressTrigger).toHaveBeenCalledTimes(2);
    expect(dispatchIngressTrigger).toHaveBeenNthCalledWith(1, expect.objectContaining({
      eventKey: "delivery-101",
      advanceCursor: false,
    }));
    expect(dispatchIngressTrigger).toHaveBeenNthCalledWith(2, expect.objectContaining({
      eventKey: "delivery-102",
      advanceCursor: false,
    }));
    expect(setIngressCursor).toHaveBeenCalledTimes(2);
    expect(cursors.get("github-relay")).toBe("seq:102");
  });

});
