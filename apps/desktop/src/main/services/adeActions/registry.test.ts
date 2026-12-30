import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { LaneSummary } from "../../../shared/types";
import {
  ADE_ACTION_ALLOWLIST,
  buildCloudChatApprovals,
  createAutomationAdeActionLookup,
  getAdeActionInputContract,
  getAdeActionDomainServices,
  getTurnFileDiffFromGit,
  isCtoOnlyAdeAction,
  isAllowedAdeAction,
  listAllowedAdeActionNames,
  scopeAccountStatusForRole,
  setCloudCardChatLocator,
} from "./registry";
import { runGit } from "../git/git";
import { createAccountSettingsStore } from "../../../../../ade-cli/src/services/account/accountSettingsStore";
import { createAccountVaultStore } from "../../../../../ade-cli/src/services/account/accountVaultStore";
import { symlinksSupported } from "../../../test/symlinks";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { projectAttachmentsDir } from "../../../shared/chatAttachmentStagingFs";

describe("work_tools runtime action domain", () => {

  it("binds the domain to the runtime's aggregator, and reports nothing without one", () => {
    const workToolsStateService = {
      getLaneState: async () => ({ laneId: "lane-1" }),
      setActiveTool: () => ({ ok: true }),
      readObservationPreview: async () => null,
    };
    const services = getAdeActionDomainServices({ workToolsStateService } as never);
    expect(listAllowedAdeActionNames(
      "work_tools",
      services.work_tools as Record<string, unknown>,
    )).toEqual(["getLaneState", "readObservationPreview", "setActiveTool"]);

    // A chat-only runtime builds no aggregator; the domain must be absent
    // rather than present-and-throwing.
    const without = getAdeActionDomainServices({} as never);
    expect(without.work_tools ?? null).toBeNull();
  });
});

describe("the automation action lookup", () => {
  it("an automation's action list hides every verb it would refuse", () => {
    const lookup = createAutomationAdeActionLookup(() => ({}));
    const apple = lookup.listActions("ios_simulator");
    // The user-only verb is in the domain allowlist, but an automation is not a
    // desktop client, so listing it would offer an action that always fails.
    expect(ADE_ACTION_ALLOWLIST.ios_simulator).toContain("deviceDeleteInstalled");
    expect(apple).not.toContain("deviceDeleteInstalled");
    expect(apple).toContain("deviceDelete");
    for (const domain of lookup.listDomains()) {
      for (const action of lookup.listActions(domain)) {
        expect(lookup.isAllowed(domain, action), `${domain}.${action}`).toBe(true);
      }
    }
  });
});

/**
 * The rest of what was filed under "ADE_ACTION_ALLOWLIST shape": tests that
 * assert an allowlisted name is actually implemented by the domain service a
 * runtime builds. They need the registry; the pure table assertions they grew
 * up next to do not, and live in `actionPolicy.test.ts`.
 */
describe("runtime domain services behind the allowlist", () => {
  it("documents every public device action and checks install arguments before dispatch", () => {
    for (const domain of ["ios_simulator", "android_emulator"] as const) {
      for (const action of ADE_ACTION_ALLOWLIST[domain] ?? []) {
        expect(getAdeActionInputContract(domain, action)?.input, `${domain}.${action}`).toBeTruthy();
      }
      expect(getAdeActionInputContract(domain, "installApp")?.publicKeys).toBeDefined();
    }
  });


  it("never lets an action read or write ADE MCP's own account rows", () => {
    // Its vault rows hold the connections' token hashes and the account
    // secret; its settings say where the account's calls go. A caller that
    // could write them could mint itself a permanent token.
    const adeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-mcp-guard-"));
    try {
      const account = { adeDir, relay: null, getAccountUserId: () => "user_owner", getDeviceId: () => "this-machine" };
      const vault = createAccountVaultStore(account);
      const settings = createAccountSettingsStore(account);
      expect(vault.set("all", "ade_mcp", "account-secret", "s3cret"), "setup").toBe(true);
      expect(vault.set("all", "provider_key", "anthropic", "sk-1"), "setup").toBe(true);
      expect(settings.set("all", "ade_mcp.enabled", true), "setup").toBe(true);
      const services = getAdeActionDomainServices({ accountVaultStore: vault, accountSettingsStore: settings } as never);
      const vaultDomain = services.account_vault as Record<string, (...args: unknown[]) => unknown>;
      const settingsDomain = services.account_settings as Record<string, (...args: unknown[]) => unknown>;

      expect((vaultDomain.list!() as Array<{ kind: string }>).map((row) => row.kind)).toEqual(["provider_key"]);
      for (const call of [
        () => vaultDomain.get!("all", "ade_mcp", "account-secret"),
        () => vaultDomain.set!("all", "ade_mcp", "connection:0123456789abcdef", "{}"),
        () => vaultDomain.remove!("all", "ade_mcp", "account-secret"),
        () => settingsDomain.set!("all", "ade_mcp.enabled", false),
        () => settingsDomain.set!("all", "ade_mcp.machine.abc", { endpointKey: "x" }),
      ]) {
        expect(call).toThrow(/Settings → DAEX MCP/);
      }
      expect(vault.get("all", "ade_mcp", "account-secret")).toBe("s3cret");
      expect(settings.get("all", "ade_mcp.enabled")).toBe(true);
      // Everything else is untouched.
      expect(vaultDomain.get!("all", "provider_key", "anthropic")).toBe("sk-1");
      expect(settingsDomain.set!("all", "theme", "dark")).toBe(true);
      expect(settingsDomain.get!("all", "ade_mcp.enabled")).toBe(true);
    } finally {
      fs.rmSync(adeDir, { recursive: true, force: true });
    }
  });

  it("reads and writes scout groups as account data, and keeps deleting a scout off registryWrite", async () => {
    const adeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-bots-groups-"));
    try {
      const account = { adeDir, relay: null, getAccountUserId: () => "user_owner", getDeviceId: () => "this-machine" };
      const settings = createAccountSettingsStore(account);
      const services = getAdeActionDomainServices({ accountSettingsStore: settings } as never);
      const bots = services.bots as Record<string, (...args: unknown[]) => unknown>;
      const botId = "bot_aaaaaaaaaaaaaaaaaaaaaaaaaa";
      const createdAt = "2026-12-15T00:00:00.000Z";
      expect(await bots.registryWrite!({ write: {
        part: "bot",
        botId,
        value: { v: 1, id: botId, kind: "bot", name: "Release", look: { animal: "fox", color: "orange" }, createdAt, createdBy: { kind: "person" } },
      } })).toEqual({ saved: true });
      const groups = { v: 1, groups: [{ id: "grp_release01", name: "Release", members: [botId] }] };

      expect(await bots.registryWrite!({ write: { part: "groups", value: groups } })).toEqual({ saved: true });
      expect((bots.list!() as { groups: unknown }).groups).toEqual(groups.groups);
      expect(settings.get("all", "bots.groups")).toEqual(groups);

      // A delete write through the agent-facing registryWrite refuses and writes nothing.
      const deletedAt = createdAt;
      const recordBefore = settings.get("all", `bots.bot.${botId}`);
      for (const write of [
        { part: "deleted", botId, value: { v: 1, deletedAt } },
        { part: "bot", botId, value: { v: 1, id: botId, kind: "bot", name: "Gone", look: { animal: "fox", color: "orange" }, createdAt: deletedAt, createdBy: { kind: "person" }, deletedAt } },
      ]) {
        expect(() => bots.registryWrite!({ write })).toThrow(/Only the user deletes/);
      }
      expect(settings.get("all", `bots.deleted.${botId}`)).toBeUndefined();
      expect(settings.get("all", `bots.bot.${botId}`)).toEqual(recordBefore);
    } finally {
      fs.rmSync(adeDir, { recursive: true, force: true });
    }
  });

  it("keeps proof ingestion off the action domain so owner and caller-root validation cannot be skipped", () => {
    // `ade actions call computer_use_artifacts.ingest` used to reach the broker
    // directly, past `validateComputerUseOwnerClaims` and the authorized
    // import-root check that live on the RPC tool path.
    expect(ADE_ACTION_ALLOWLIST.computer_use_artifacts ?? []).not.toContain("ingest");
    expect(isAllowedAdeAction("computer_use_artifacts", "ingest")).toBe(false);

    const broker = {
      getBackendStatus: vi.fn(),
      ingest: vi.fn(),
      listArtifacts: vi.fn(),
      readArtifactPreview: vi.fn(),
      updateArtifactReview: vi.fn(),
    };
    const runtime = {
      computerUseArtifactBrokerService: broker,
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const artifactService = getAdeActionDomainServices(runtime)
      .computer_use_artifacts as Record<string, unknown>;

    expect(artifactService.ingest).toBeUndefined();
    expect(listAllowedAdeActionNames("computer_use_artifacts", artifactService)).not.toContain("ingest");
  });

  it("requires exact reclaim confirmation at the action boundary", async () => {
    const archiveAndReclaim = vi.fn(async (args: unknown) => ({ args }));
    const onLaneArchived = vi.fn();
    const services = getAdeActionDomainServices({
      laneService: { archiveAndReclaim },
      automationService: { onLaneArchived },
    } as never);
    const laneActions = services.lane as {
      archiveAndReclaim: (args?: {
        laneId?: string;
        confirmation?: string;
        forceDirty?: boolean;
      }) => Promise<unknown>;
    };

    await expect(laneActions.archiveAndReclaim({ laneId: "lane-1" })).rejects.toThrow(
      /requires confirmation: "RECLAIM"/i,
    );
    await expect(laneActions.archiveAndReclaim({
      laneId: "lane-1",
      confirmation: "reclaim",
    })).rejects.toThrow(/requires confirmation: "RECLAIM"/i);
    expect(archiveAndReclaim).not.toHaveBeenCalled();
    expect(onLaneArchived).not.toHaveBeenCalled();

    await laneActions.archiveAndReclaim({
      laneId: "lane-1",
      confirmation: "RECLAIM",
      forceDirty: true,
    });
    expect(archiveAndReclaim).toHaveBeenCalledWith(
      { laneId: "lane-1", confirmation: "RECLAIM", forceDirty: true },
      {
        onArchived: expect.any(Function),
        teardownEnv: undefined,
      },
    );
  });

  it("releases lane runtime resources after archive even when reclaim later fails", async () => {
    const removeRoute = vi.fn();
    const release = vi.fn();
    const lane = {
      id: "lane-1",
      name: "Feature",
      branchRef: "refs/heads/feature",
      folder: "feature",
    };
    const archiveAndReclaim = vi.fn(async (
      _args: unknown,
      options?: { onArchived?: () => void },
    ) => {
      options?.onArchived?.();
      throw new Error("disk is busy");
    });
    const services = getAdeActionDomainServices({
      laneService: {
        archiveAndReclaim,
        list: vi.fn(async () => [lane]),
      },
      laneProxyService: { removeRoute },
      portAllocationService: {
        getLease: () => ({ status: "active" }),
        release,
      },
    } as never);
    const laneActions = services.lane as {
      archiveAndReclaim: (args: {
        laneId: string;
        confirmation: "RECLAIM";
      }) => Promise<unknown>;
    };

    await expect(laneActions.archiveAndReclaim({
      laneId: "lane-1",
      confirmation: "RECLAIM",
    })).rejects.toThrow(/disk is busy/i);

    expect(removeRoute).toHaveBeenCalledWith("lane-1");
    expect(release).toHaveBeenCalledWith("lane-1");
  });

  it("reads chat images from the project, its lanes, temp and the user's drop folders, and nowhere else", async () => {
    const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-chat-preview-")));
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
    const write = async (file: string, data: Buffer | string = png) => {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, data);
      return file;
    };
    const projectRoot = path.join(base, "project");
    vi.spyOn(os, "tmpdir").mockReturnValue(path.join(base, "tmp"));
    vi.spyOn(os, "homedir").mockReturnValue(path.join(base, "home"));
    try {
      const attachment = await write(path.join(projectRoot, ".ade", "attachments", "image.png"));
      const textPath = await write(path.join(projectRoot, "not-image.txt"), "not an image");
      const lane = await write(path.join(base, "lanes", "feature", "shot.png"));
      const temp = await write(path.join(base, "tmp", "screenshot.png"));
      const desktop = await write(path.join(base, "home", "Desktop", "Screenshot.png"));
      const homeSecret = await write(path.join(base, "home", ".ssh", "key.png"));
      const outside = await write(path.join(base, "outside", "secret.png"));

      const runtime = {
        projectRoot,
        agentChatService: {},
        fileService: { listWorkspaces: () => [{ rootPath: path.join(base, "lanes", "feature") }] },
      } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
      const chat = getAdeActionDomainServices(runtime).chat as {
        getImageDataUrl: (args: { path: string }) => Promise<{ dataUrl: string }>;
      } & Record<string, unknown>;

      expect(listAllowedAdeActionNames("chat", chat)).toContain("getImageDataUrl");
      for (const allowed of [attachment, ".ade/attachments/image.png", ".ade\\attachments\\image.png", lane, temp, desktop]) {
        await expect(chat.getImageDataUrl({ path: allowed }), allowed).resolves.toEqual(
          expect.objectContaining({ dataUrl: expect.stringMatching(/^data:image\/png;base64,/) }),
        );
      }
      await expect(chat.getImageDataUrl({ path: textPath })).rejects.toThrow(/not an image/i);
      for (const refused of [outside, homeSecret, "..\\outside\\secret.png"]) {
        await expect(chat.getImageDataUrl({ path: refused }), refused).rejects.toThrow(/outside the folders DAEX shows chat images from/);
      }
    } finally {
      vi.restoreAllMocks();
      await fs.promises.rm(base, { recursive: true, force: true });
    }
  });

  it("stages CLI draft image bytes in the target project and cleans up a rejected draft", async () => {
    const scratch = path.join(process.cwd(), ".cache");
    await fs.promises.mkdir(scratch, { recursive: true });
    const base = await fs.promises.mkdtemp(path.join(scratch, "ade-cli-draft-image-"));
    const projectRoot = path.join(base, "project", "subfolder");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
    const outside = path.join(base, "outside.png");
    await fs.promises.mkdir(projectRoot, { recursive: true });
    await fs.promises.writeFile(outside, png);
    const db = await openFreshKvDb(path.join(base, "drafts.db"), {
      debug() {}, info() {}, warn() {}, error() {},
    } as never);
    try {
      const chat = getAdeActionDomainServices({ projectRoot, db, agentChatService: {} } as never).chat as {
        createDraftWithImages: (args: { text: string; images: Array<{ data: string; filename: string }> }) => Promise<{ attachments?: Array<{ path: string }> }>;
        getImageDataUrl: (args: { path: string }) => Promise<{ dataUrl: string }>;
      };
      const images = [{ data: png.toString("base64"), filename: "outside.png" }];
      const created = await chat.createDraftWithImages({ text: "look", images });
      const saved = created.attachments?.[0]?.path ?? "";
      expect(saved.startsWith(projectAttachmentsDir(projectRoot) + path.sep)).toBe(true);
      await expect(chat.getImageDataUrl({ path: saved })).resolves.toMatchObject({
        dataUrl: expect.stringMatching(/^data:image\/png;base64,/),
      });
      const before = await fs.promises.readdir(projectAttachmentsDir(projectRoot));
      await expect(chat.createDraftWithImages({ text: "too many", images: Array(11).fill(images[0]) }))
        .rejects.toThrow(/1 to 10 images/);
      expect(await fs.promises.readdir(projectAttachmentsDir(projectRoot))).toEqual(before);
      await expect(chat.createDraftWithImages({ text: "x".repeat(200_001), images })).rejects.toThrow(/too large/i);
      expect(await fs.promises.readdir(projectAttachmentsDir(projectRoot))).toEqual(before);
      expect(await fs.promises.readFile(outside)).toEqual(png);
    } finally {
      db.close();
      await fs.promises.rm(base, { recursive: true, force: true });
    }
  });

  // Windows refuses a file symlink without Developer Mode or an elevated token.
  it.skipIf(!symlinksSupported)("refuses a chat image that arrives through a link out of the allowed folders", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
    const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), "ade-chat-preview-link-")));
    const projectRoot = path.join(base, "project");
    vi.spyOn(os, "tmpdir").mockReturnValue(path.join(base, "tmp"));
    vi.spyOn(os, "homedir").mockReturnValue(path.join(base, "home"));
    try {
      const outside = path.join(base, "outside", "secret.png");
      await fs.promises.mkdir(path.dirname(outside), { recursive: true });
      await fs.promises.writeFile(outside, png);
      // The NAME clears the lexical jail; the target it resolves to does not.
      const symlinkPath = path.join(projectRoot, ".ade", "attachments", "outside-link.png");
      await fs.promises.mkdir(path.dirname(symlinkPath), { recursive: true });
      await fs.promises.symlink(outside, symlinkPath);

      const runtime = {
        projectRoot,
        agentChatService: {},
        fileService: { listWorkspaces: () => [] },
      } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
      const chat = getAdeActionDomainServices(runtime).chat as {
        getImageDataUrl: (args: { path: string }) => Promise<{ dataUrl: string }>;
      };

      await expect(chat.getImageDataUrl({ path: symlinkPath }))
        .rejects.toThrow(/outside the folders DAEX shows chat images from/);
    } finally {
      vi.restoreAllMocks();
      await fs.promises.rm(base, { recursive: true, force: true });
    }
  });

});

describe("runtime session actions", () => {

  // The sync remote-command path honours `dismissPendingInput` for a single
  // session. This bulk action never has, and used to drop the key silently — so
  // the same argument meant "dismiss the prompt" over sync and nothing at all
  // here. Settling while quietly ignoring half the request is the failure mode.
  it("refuses a bulk settle that asks to dismiss pending input", () => {
    const settleSessions = vi.fn(() => ["session-1"]);
    const runtime = {
      sessionService: {
        get: vi.fn(),
        list: vi.fn(),
        settleSessions,
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const sessionService = getAdeActionDomainServices(runtime).session as {
      settleSessions: (args: unknown) => unknown;
    } & Record<string, unknown>;

    expect(() => sessionService.settleSessions({
      sessionIds: ["session-1"],
      dismissPendingInput: true,
    })).toThrow(/does not dismiss pending input/);
    expect(settleSessions).not.toHaveBeenCalled();

    // Without the flag the bulk path is untouched.
    expect(sessionService.settleSessions({ sessionIds: ["session-1", "session-2"] }))
      .toEqual(["session-1"]);
    expect(settleSessions).toHaveBeenCalledWith(["session-1", "session-2"]);
  });

  it("exposes caller note/ask writes but no caller-scoped settle action", async () => {
    const requestAttention = vi.fn(() => true);
    const setStatusNote = vi.fn(() => true);
    const setSessionActivity = vi.fn(() => true);
    const settleSession = vi.fn(() => true);
    const settleSessionReportingAbort = vi.fn(() => ({ found: true, settled: true }));
    const unsettleSession = vi.fn(() => true);
    const markSessionAttentionRequested = vi.fn();
    const setSessionRuntimeState = vi.fn(() => true);
    const handleSessionAttentionRequested = vi.fn();
    const runtime = {
      projectId: "project-1",
      sessionService: {
        get: vi.fn(() => ({
          id: "session-1",
          laneId: "lane-1",
          title: "Fix auth race",
          toolType: "codex",
          attentionRequestedAt: "2026-07-23T12:00:00.000Z",
        })),
        list: vi.fn(),
        requestAttention,
        setStatusNote,
        setSessionActivity,
        settleSession,
        settleSessionReportingAbort,
        unsettleSession,
      },
      ptyService: {
        hasLivePty: vi.fn(() => true),
        markSessionAttentionRequested,
        setSessionRuntimeState,
      },
      pushPublisherService: {
        handleSessionAttentionRequested,
      },
      agentChatService: null,
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const sessionActions = getAdeActionDomainServices(runtime).session as {
      requestSessionAttention: (args: { sessionId: string; message: string }) => unknown;
      setSessionActivity: (args: { sessionId: string; value: string | null }) => unknown;
      setSessionStatusNote: (args: { sessionId: string; note: string }) => unknown;
      unsettleSession: (args: { sessionId: string }) => unknown;
    } & Record<string, unknown>;

    const allowed = listAllowedAdeActionNames("session", sessionActions);
    expect(allowed).toEqual(
      expect.arrayContaining([
        "requestSessionAttention",
        "setSessionActivity",
        "setSessionStatusNote",
      ]),
    );
    // The caller-scoped settle pair is gone for good — an agent declares its
    // outcome in prose, it does not file its own row into the quiet tier.
    expect(allowed).not.toContain("settleSelfSession");
    expect(allowed).not.toContain("unsettleSelfSession");
    expect(sessionActions.requestSessionAttention({
      sessionId: "session-1",
      message: "Which account should I use?",
    })).toEqual({ ok: true, sessionId: "session-1" });
    // No source: sessionService defaults it to `agent_explicit`.
    expect(requestAttention).toHaveBeenCalledWith("session-1", "Which account should I use?", undefined);
    expect(markSessionAttentionRequested).toHaveBeenCalledWith("session-1");
    expect(setSessionRuntimeState).toHaveBeenCalledWith("session-1", "waiting-input");
    expect(handleSessionAttentionRequested).toHaveBeenCalledWith("project-1", {
      sessionId: "session-1",
      kind: "cli",
      title: "Fix auth race",
      message: "Which account should I use?",
      laneId: "lane-1",
      // A plain `chat ask` overrides neither alert line; only asks whose subject
      // is the ask itself (browser login handoff) set these.
      alertTitle: null,
      alertBody: null,
    });

    expect(sessionActions.setSessionStatusNote({ sessionId: "session-1", note: "" }))
      .toEqual({ ok: true, sessionId: "session-1" });
    expect(setStatusNote).toHaveBeenCalledWith("session-1", null);

    expect(sessionActions.setSessionActivity({ sessionId: "session-1", value: "testing" }))
      .toEqual({ ok: true, sessionId: "session-1", value: "testing" });
    expect(setSessionActivity).toHaveBeenCalledWith("session-1", "testing");
    expect(() => sessionActions.setSessionActivity({ sessionId: "session-1", value: 3 as never }))
      .toThrow(/supported string `value` or null/i);

    expect(sessionActions.settleSelfSession).toBeUndefined();
    expect(sessionActions.unsettleSelfSession).toBeUndefined();
    expect(settleSession).not.toHaveBeenCalled();

    // The user-driven single-row unsettle (desktop row menu on a remote-bound
    // project) survives under a cto-gated name.
    // Still synchronous: resuming the scheduled work settle paused is driven by
    // sessionService's onSettleCleared hook at the column write, not by each
    // caller — so the action itself stays a plain lifecycle call.
    expect(sessionActions.unsettleSession({ sessionId: "session-1" }))
      .toEqual({ ok: true, sessionId: "session-1" });
    expect(unsettleSession).toHaveBeenCalledWith("session-1");
  });

  it("holds a chat's status reports to that chat, and lets it settle its own agent's question", () => {
    const written: string[] = [];
    const wrote = (value: string | { sessionId: string }) => {
      written.push(typeof value === "string" ? value : value.sessionId);
      return true;
    };
    const services = getAdeActionDomainServices({
      sessionService: {
        get: (id: string) => ({ id, laneId: "lane-1", toolType: "codex", ...(id === "my-terminal" ? { chatSessionId: "me" } : {}) }),
        requestAttention: wrote, setStatusNote: wrote, setSessionActivity: wrote,
      },
      agentChatService: {
        isSideChat: () => false,
        getChatParentSessionId: (id: string) => (id === "my-agent" ? "me" : null),
        clearAsk: wrote, postLeadUserUpdate: wrote, markLeadTurnSilent: wrote,
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0]);
    const report = (action: string, sessionId: string) => {
      const [domain, name] = action.split(".") as ["chat" | "session", string];
      return (services[domain] as Record<string, (args: unknown) => unknown>)[name]!({
        sessionId, callerSessionId: "me", note: "x", message: "x", text: "x", value: "testing", alertParent: action.endsWith("Note"),
      });
    };

    for (const action of ["session.requestSessionAttention", "session.setSessionStatusNote", "session.setSessionActivity", "chat.leadUpdate", "chat.leadSilent", "chat.clearAsk"]) {
      expect(() => report(action, "other"), action).toThrow(/only report on itself/);
    }
    expect(() => report("chat.leadUpdate", "my-agent")).toThrow(/only report on itself/);
    expect(written).toEqual([]);
    report("chat.clearAsk", "my-agent");
    report("session.setSessionActivity", "my-terminal");
    report("chat.leadSilent", "me");
    expect(written).toEqual(["my-agent", "my-terminal", "me"]);
  });

  it("does not pretend a native CLI prompt was dismissed while its process is still blocked", async () => {
    const settleSession = vi.fn(() => true);
    const setSessionRuntimeState = vi.fn(() => true);
    const runtime = {
      sessionService: {
        get: vi.fn(() => ({
          id: "cli-1",
          toolType: "codex",
          attentionRequestedAt: null,
        })),
        list: vi.fn(),
        settleSession,
      },
      ptyService: {
        setSessionRuntimeState,
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const sessionActions = getAdeActionDomainServices(runtime).session as {
      settleSession: (args: {
        sessionId: string;
        dismissPendingInput?: boolean;
      }) => Promise<unknown>;
    };

    await expect(sessionActions.settleSession({
      sessionId: "cli-1",
      dismissPendingInput: true,
    })).rejects.toThrow("Resolve the terminal input before settling this session.");
    expect(setSessionRuntimeState).not.toHaveBeenCalled();
    expect(settleSession).not.toHaveBeenCalled();
  });

  it("disposes a live terminal before deleting through the runtime action service", async () => {
    const terminalSession = {
      id: "terminal-1",
      toolType: "shell",
      status: "running",
      ptyId: null,
    };
    const disposedSession = {
      ...terminalSession,
      status: "disposed",
      ptyId: null,
    };
    const deleteSession = vi.fn(() => true);
    const dispose = vi.fn();
    const runtime = {
      sessionService: {
        get: vi.fn()
          .mockReturnValueOnce(terminalSession)
          .mockReturnValueOnce(disposedSession),
        list: vi.fn(),
        deleteSession,
      },
      ptyService: {
        enrichSessions: vi.fn((sessions: any[]) => {
          const session = sessions[0];
          if (session.status === "running") {
            return [{
              ...session,
              status: "running",
              ptyId: "pty-1",
            }];
          }
          return sessions;
        }),
        isSessionOwnedByLivePeerRuntime: vi.fn(() => false),
        dispose,
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const sessionService = getAdeActionDomainServices(runtime).session as {
      deleteSession: (sessionId: string) => boolean;
    } & Record<string, unknown>;

    expect(sessionService.deleteSession(" terminal-1 ")).toBe(true);
    expect(dispose).toHaveBeenCalledWith({ ptyId: "pty-1", sessionId: "terminal-1" });
    expect(deleteSession).toHaveBeenCalledWith("terminal-1");
  });

  it("refuses to delete a terminal owned by another runtime through the runtime action service", () => {
    const terminalSession = {
      id: "terminal-1",
      toolType: "shell",
      status: "running",
      ptyId: null,
      ownerPid: 12345,
    };
    const deleteSession = vi.fn(() => true);
    const dispose = vi.fn();
    const runtime = {
      sessionService: {
        get: vi.fn(() => terminalSession),
        list: vi.fn(),
        deleteSession,
      },
      ptyService: {
        enrichSessions: vi.fn((sessions: any[]) => [
          {
            ...sessions[0],
            status: "detached",
            ptyId: null,
          },
        ]),
        isSessionOwnedByLivePeerRuntime: vi.fn(() => true),
        dispose,
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const sessionService = getAdeActionDomainServices(runtime).session as {
      deleteSession: (sessionId: string) => boolean;
    } & Record<string, unknown>;

    expect(() => sessionService.deleteSession("terminal-1")).toThrow("still owned by another DAEX runtime");
    expect(dispose).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
  });
});

describe("runtime computer-use artifact actions", () => {

  /**
   * The scene Proof button's only route home in a runtime-backed build, where
   * the desktop process has no broker and no chat service at all. It is a
   * deliberately narrow exception to "ingestion never rides the action bus":
   * CTO-only, no bytes on the wire, and a path that must already be inside this
   * project's artifact store.
   */
  describe("ingestSceneSnapshot", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-scene-proof-"));
    const artifactsDir = path.join(projectRoot, ".ade", "artifacts", "computer-use");
    fs.mkdirSync(artifactsDir, { recursive: true });
    const snapshotPath = path.join(artifactsDir, "scene.png");
    fs.writeFileSync(snapshotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const buildService = (agentChatService: unknown) => {
      const broker = { ingest: vi.fn(), listArtifacts: vi.fn() };
      const runtime = {
        projectRoot,
        computerUseArtifactBrokerService: broker,
        agentChatService,
      } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
      const service = getAdeActionDomainServices(runtime).computer_use_artifacts as Record<
        string,
        (args?: unknown) => Promise<{ filed: boolean; ownerSessionId: string | null }>
      >;
      return { broker, service };
    };

    it("is exposed on the domain but reserved to the CTO role", () => {
      expect(isAllowedAdeAction("computer_use_artifacts", "ingestSceneSnapshot")).toBe(true);
      expect(isCtoOnlyAdeAction("computer_use_artifacts", "ingestSceneSnapshot")).toBe(true);
      // The general ingestion path is still closed.
      expect(isAllowedAdeAction("computer_use_artifacts", "ingest")).toBe(false);
      expect(getAdeActionInputContract("computer_use_artifacts", "ingestSceneSnapshot")).toBeTruthy();
    });

    it("files a snapshot and attributes it to a chat this project owns", async () => {
      const { broker, service } = buildService({
        getSessionSummary: vi.fn(async (id: string) => (id === "chat-1" ? { id } : null)),
      });
      await expect(service.ingestSceneSnapshot({
        path: snapshotPath,
        title: "Merged pull requests",
        sessionId: "chat-1",
      })).resolves.toEqual({ filed: true, ownerSessionId: "chat-1", artifactId: null });
      expect(broker.ingest).toHaveBeenCalledTimes(1);
      const payload = broker.ingest.mock.calls[0][0] as {
        owners?: { kind: string; id: string }[];
        inputs: { path: string }[];
      };
      expect(payload.owners).toEqual([{ kind: "chat_session", id: "chat-1" }]);
      // The REAL path: the jail resolves links before it checks them, so the
      // broker records the file that was actually read.
      expect(payload.inputs[0].path).toBe(fs.realpathSync(snapshotPath));
    });

    it("drops an unownable chat id rather than the artifact", async () => {
      const { broker, service } = buildService({
        getSessionSummary: vi.fn(async () => null),
      });
      await expect(service.ingestSceneSnapshot({ path: snapshotPath, sessionId: "other-project-chat" }))
        .resolves.toEqual({ filed: true, ownerSessionId: null, artifactId: null });
      expect((broker.ingest.mock.calls[0][0] as { owners?: unknown }).owners).toBeUndefined();
    });

    /**
     * The jail has to agree with the read. A string-only containment check
     * passes a symlink that merely SITS under the artifact store, and the
     * stat/ingest that follow resolve it — filing any file this runtime can
     * read into the proof drawer.
     */
    it.skipIf(!symlinksSupported)("refuses a symlink under the artifact store that escapes it", async () => {
      const secret = path.join(projectRoot, "secret.png");
      fs.writeFileSync(secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const link = path.join(artifactsDir, "innocent.png");
      fs.symlinkSync(secret, link);
      const { broker, service } = buildService(null);
      await expect(service.ingestSceneSnapshot({ path: link })).rejects.toThrow(/artifact store/);
      expect(broker.ingest).not.toHaveBeenCalled();
    });

    it("refuses a snapshot that is not there at all", async () => {
      const { broker, service } = buildService(null);
      await expect(service.ingestSceneSnapshot({ path: path.join(artifactsDir, "gone.png") }))
        .rejects.toThrow(/missing/);
      expect(broker.ingest).not.toHaveBeenCalled();
    });

    it("refuses a path outside this project's artifact store", async () => {
      const { broker, service } = buildService(null);
      await expect(service.ingestSceneSnapshot({ path: path.join(projectRoot, "escape.png") }))
        .rejects.toThrow(/artifact store/);
      await expect(service.ingestSceneSnapshot({})).rejects.toThrow(/path is required/);
      expect(broker.ingest).not.toHaveBeenCalled();
    });
  });
});

const TEST_NOW = "2026-05-10T00:00:00.000Z";

function makeLane(overrides: Partial<LaneSummary> & Pick<LaneSummary, "id" | "name">): LaneSummary {
  return {
    description: null,
    laneType: "worktree",
    baseRef: "main",
    branchRef: `feature/${overrides.id}`,
    worktreePath: `/tmp/${overrides.id}`,
    attachedRootPath: null,
    isEditProtected: false,
    status: {
      dirty: false,
      ahead: 0,
      behind: 0,
      remoteBehind: 0,
      rebaseInProgress: false,
    },
    color: null,
    icon: null,
    tags: [],
    folder: null,
    createdAt: TEST_NOW,
    archivedAt: null,
    ...overrides,
  };
}

describe("runtime lane snapshot actions", () => {
  it("runs lane delete with env teardown and port release in the runtime action domain", async () => {
    const lane = makeLane({ id: "lane-delete", name: "Delete me" });
    // Set up from a lane template alone: no env-init config names its steps, and
    // the delete must still stop a setup that runs.
    const cleanupLaneEnvironment = vi.fn(async () => undefined);
    const release = vi.fn();
    const deleteLane = vi.fn(async (_args, opts?: { teardownEnv?: () => Promise<void> }) => {
      await opts?.teardownEnv?.();
    });
    const runtime = {
      laneService: {
        list: vi.fn(async () => [lane]),
        delete: deleteLane,
      },
      projectConfigService: {
        getEffective: vi.fn(() => ({
          laneEnvInit: null,
          laneOverlayPolicies: [],
        })),
      },
      laneEnvironmentService: {
        resolveEnvInitConfig: vi.fn(() => undefined),
        cleanupLaneEnvironment,
      },
      portAllocationService: {
        getLease: vi.fn(() => ({
          laneId: lane.id,
          rangeStart: 4100,
          rangeEnd: 4199,
          status: "active",
          leasedAt: TEST_NOW,
        })),
        release,
      },
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const laneService = getAdeActionDomainServices(runtime).lane as {
      delete?: (args: { laneId: string; force?: boolean; deleteBranch?: boolean }) => Promise<void>;
    };

    await laneService.delete?.({ laneId: lane.id, force: true, deleteBranch: false });

    expect(deleteLane).toHaveBeenCalledWith(
      { laneId: lane.id, force: true, deleteBranch: false },
      { teardownEnv: expect.any(Function) },
    );
    expect(cleanupLaneEnvironment).toHaveBeenCalledWith(lane, undefined);
    expect(release).toHaveBeenCalledWith(lane.id);
  });

});

describe("runtime AI actions", () => {

  it("exposes Cursor Cloud stream subscription tokens through the runtime AI service", () => {
    const runtime = {
      aiIntegrationService: {
        getDailyUsageBatch: vi.fn(() => new Map()),
        getFeatureFlag: vi.fn(),
        getDailyBudgetLimit: vi.fn(),
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const aiService = getAdeActionDomainServices(runtime).ai as {
      cursorCloudStreamRun(args?: { agentId?: string; runId?: string }): {
        subscriptionId: string;
      };
    };

    expect(
      aiService.cursorCloudStreamRun({ agentId: "agent-1", runId: "run-1" }),
    ).toEqual({ subscriptionId: "cursor-cloud-stream-agent-1-run-1" });
  });

  it("delegates AI key mutations to the runtime service", () => {
    const storeApiKey = vi.fn();
    const deleteApiKey = vi.fn();
    const listApiKeys = vi.fn(() => ["cursor"]);
    const runtime = {
      aiIntegrationService: {
        verifyApiKeyConnection: vi.fn(),
        storeApiKey,
        deleteApiKey,
        listApiKeys,
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];
    const aiService = getAdeActionDomainServices(runtime).ai as {
      storeApiKey(args?: { provider?: string; key?: string }): void;
      deleteApiKey(args?: { provider?: string }): void;
      listApiKeys(): string[];
    };

    aiService.storeApiKey({ provider: " Cursor ", key: " key " });
    aiService.deleteApiKey({ provider: " Cursor " });

    expect(aiService.listApiKeys()).toEqual(["cursor"]);
    expect(storeApiKey).toHaveBeenCalledWith("Cursor", "key");
    expect(deleteApiKey).toHaveBeenCalledWith("Cursor");
  });
});

describe("runtime account actions", () => {
  it("registers the account domain and delegates every allowlisted action", async () => {
    const accountAuthService = {
      startLogin: vi.fn(async () => ({
        sessionId: "account-session",
        authorizeUrl: "https://clerk.example.test/oauth/authorize",
        expiresAt: "2026-07-14T12:05:00.000Z",
      })),
      pollLogin: vi.fn(async (sessionId: string) => ({
        status: "signed_in" as const,
        message: null,
        authStatus: { signedIn: true, userId: "account-user", email: null, name: null, expiresAt: null },
        sessionId,
      })),
      startDeviceLogin: vi.fn(async () => ({
        sessionId: "account-device-session",
        userCode: "ABCD-EFGH",
        verificationUri: "https://directory.example.test/device",
        verificationUriComplete: "https://directory.example.test/device?user_code=ABCD-EFGH",
        expiresAt: "2026-07-14T12:10:00.000Z",
        intervalSec: 5,
      })),
      pollDeviceLogin: vi.fn(async (sessionId: string) => ({
        status: "pending" as const,
        message: null,
        intervalSec: 5,
        authStatus: { signedIn: false, userId: null, email: null, name: null, expiresAt: null },
        sessionId,
      })),
      getStatus: vi.fn(() => ({
        signedIn: true,
        userId: "account-user",
        email: null,
        name: null,
        expiresAt: null,
      })),
      cancelLogin: vi.fn(),
      signOut: vi.fn(() => ({
        signedIn: false,
        userId: null,
        email: null,
        name: null,
        expiresAt: null,
      })),
      getAccessToken: vi.fn(async () => "account-token"),
      createToken: vi.fn(async () => ({
        token: "account-refresh-token",
        source: "refresh_token" as const,
        guidance: "Set ADE_ACCOUNT_TOKEN.",
      })),
      dispose: vi.fn(),
    };
    const productAnalyticsService = {
      identifyAccount: vi.fn(),
      resetAccountIdentity: vi.fn(),
    };
    const service = getAdeActionDomainServices({
      accountAuthService,
      productAnalyticsService,
    } as never).account as {
      startLogin(): Promise<unknown>;
      pollLogin(args: { sessionId: string }): Promise<unknown>;
      startDeviceLogin(): Promise<unknown>;
      pollDeviceLogin(args: { sessionId: string }): Promise<unknown>;
      status(): unknown;
      cancelLogin(args: { sessionId?: string }): void;
      signOut(): unknown;
      getToken(): Promise<string>;
      createToken(): Promise<{ token: string; source: string; guidance: string }>;
    };

    expect(listAllowedAdeActionNames("account", service as unknown as Record<string, unknown>)).toEqual([
      "cancelLogin",
      "createToken",
      "getToken",
      "pollDeviceLogin",
      "pollLogin",
      "signOut",
      "startDeviceLogin",
      "startLogin",
      "status",
    ]);
    await service.startLogin();
    await service.pollLogin({ sessionId: "account-session" });
    await service.startDeviceLogin();
    await service.pollDeviceLogin({ sessionId: "account-device-session" });
    service.status();
    service.cancelLogin({ sessionId: "account-session" });
    service.signOut();
    await expect(service.getToken()).resolves.toBe("account-token");
    await expect(service.createToken()).resolves.toEqual({
      token: "account-refresh-token",
      source: "refresh_token",
      guidance: "Set ADE_ACCOUNT_TOKEN.",
    });

    expect(accountAuthService.startLogin).toHaveBeenCalledTimes(1);
    expect(accountAuthService.pollLogin).toHaveBeenCalledWith("account-session");
    expect(accountAuthService.startDeviceLogin).toHaveBeenCalledTimes(1);
    expect(accountAuthService.pollDeviceLogin).toHaveBeenCalledWith("account-device-session");
    expect(accountAuthService.getStatus).toHaveBeenCalledTimes(1);
    expect(accountAuthService.cancelLogin).toHaveBeenCalledWith("account-session");
    expect(accountAuthService.signOut).toHaveBeenCalledTimes(1);
    expect(accountAuthService.getAccessToken).toHaveBeenCalledTimes(1);
    expect(accountAuthService.createToken).toHaveBeenCalledTimes(1);
    expect(productAnalyticsService.identifyAccount).toHaveBeenCalledTimes(2);
    expect(productAnalyticsService.identifyAccount).toHaveBeenCalledWith("account-user");
    expect(productAnalyticsService.resetAccountIdentity).toHaveBeenCalledTimes(2);
    expect(isCtoOnlyAdeAction("account", "startLogin")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "pollLogin")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "startDeviceLogin")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "pollDeviceLogin")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "cancelLogin")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "signOut")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "getToken")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "createToken")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "listMachines")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "pairMachine")).toBe(true);
    expect(isCtoOnlyAdeAction("account", "status")).toBe(false);
    expect(isCtoOnlyAdeAction("attention", "getSnapshot")).toBe(true);
    expect(isCtoOnlyAdeAction("attention", "acknowledge")).toBe(true);
    expect(isCtoOnlyAdeAction("attention", "reportPresence")).toBe(true);
    expect(isCtoOnlyAdeAction("attention", "getPreferences")).toBe(true);
    expect(isCtoOnlyAdeAction("attention", "putPreferences")).toBe(true);
    const fullStatus = {
      signedIn: true,
      userId: "user_123",
      email: "person@example.com",
      name: "Person",
      expiresAt: "2026-07-15T10:00:00.000Z",
      source: "env-token",
      futureIdentityField: "must-not-leak",
    };
    expect(scopeAccountStatusForRole(fullStatus, "agent")).toEqual({
      signedIn: true,
      userId: null,
      email: null,
      name: null,
      expiresAt: "2026-07-15T10:00:00.000Z",
      source: "env-token",
    });
    expect(scopeAccountStatusForRole(fullStatus, "cto")).toBe(fullStatus);
    expect(scopeAccountStatusForRole("unexpected upstream value", "agent")).toEqual({
      signedIn: false,
      userId: null,
      email: null,
      name: null,
      expiresAt: null,
    });
  });
});

describe("runtime file actions", () => {
  it("uses the runtime client id as the file watcher sender without leaking metadata to file args", async () => {
    const pushedEvents: unknown[] = [];
    const watchWorkspace = vi.fn(async (args, callback, senderId) => {
      callback({
        workspaceId: "ws-1",
        type: "modified",
        path: "src/App.tsx",
        ts: "2026-05-10T00:00:00.000Z",
      });
      return { args, senderId };
    });
    const stopWatching = vi.fn();
    const runtime = {
      fileService: {
        watchWorkspace,
        stopWatching,
      },
      eventBuffer: {
        push(event: unknown) {
          pushedEvents.push(event);
        },
      },
    } as unknown as Parameters<typeof getAdeActionDomainServices>[0];

    const fileService = getAdeActionDomainServices(runtime).file as {
      watchWorkspace(args?: unknown): Promise<{ ok: true }>;
      stopWatching(args?: unknown): { ok: true };
    };

    await fileService.watchWorkspace({
      workspaceId: "ws-1",
      includeIgnored: true,
      __adeRuntimeClientId: 42,
    });
    fileService.stopWatching({
      workspaceId: "ws-1",
      includeIgnored: true,
      __adeRuntimeClientId: 42,
    });

    expect(watchWorkspace).toHaveBeenCalledWith(
      { workspaceId: "ws-1", includeIgnored: true },
      expect.any(Function),
      42,
    );
    expect(stopWatching).toHaveBeenCalledWith(
      { workspaceId: "ws-1", includeIgnored: true },
      42,
    );
    expect(pushedEvents).toEqual([
      expect.objectContaining({
        category: "runtime",
        payload: {
          type: "file_change",
          event: expect.objectContaining({ path: "src/App.tsx" }),
        },
      }),
    ]);
  });
});

describe("search domain", () => {

  it("keeps query and indexStatus readable by every role while rebuildIndex stays CTO-only", () => {
    expect(isCtoOnlyAdeAction("search", "query")).toBe(false);
    expect(isCtoOnlyAdeAction("search", "indexStatus")).toBe(false);
    expect(isCtoOnlyAdeAction("search", "rebuildIndex")).toBe(true);
  });

  it("lists exactly the implemented allowlisted action names", () => {
    const services = getAdeActionDomainServices({
      searchService: {
        query: () => undefined,
        indexStatus: () => undefined,
        rebuildIndex: () => undefined,
      },
    } as never);
    expect(listAllowedAdeActionNames("search", services.search as Record<string, unknown>)).toEqual([
      "indexStatus",
      "query",
      "rebuildIndex",
    ]);
  });
});

describe("getTurnFileDiffFromGit", () => {
  const repos: string[] = [];

  const git = async (cwd: string, args: string[]): Promise<void> => {
    const result = await runGit(args, { cwd, timeoutMs: 20_000 });
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
    }
  };

  const headSha = async (cwd: string): Promise<string> => {
    const result = await runGit(["rev-parse", "HEAD"], { cwd, timeoutMs: 20_000 });
    return result.stdout.trim();
  };

  const makeRepo = async (): Promise<string> => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ade-turn-file-diff-"));
    repos.push(cwd);
    await git(cwd, ["init", "--initial-branch=main"]);
    await git(cwd, ["config", "user.email", "test@example.com"]);
    await git(cwd, ["config", "user.name", "ADE Test"]);
    await git(cwd, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(cwd, "app.ts"), "before\n", "utf8");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "base"]);
    return cwd;
  };

  afterAll(() => {
    for (const cwd of repos.splice(0)) {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses a worktree path that escapes the project", async () => {
    const repo = await makeRepo();
    const head = await headSha(repo);

    const diff = await getTurnFileDiffFromGit(repo, {
      sessionId: "s1",
      beforeSha: head,
      afterSha: head,
      filePath: "../outside.ts",
    });

    expect(diff.modified.exists).toBe(false);
  });
});

describe("buildCloudChatApprovals Workstream Group planning", () => {
  const dirs: string[] = [];

  const makeGitDir = async (originUrl: string | null): Promise<string> => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-wg-"));
    dirs.push(cwd);
    if (originUrl) {
      await runGit(["init", "--initial-branch=main"], { cwd, timeoutMs: 20_000 });
      await runGit(["remote", "add", "origin", originUrl], { cwd, timeoutMs: 20_000 });
    }
    return cwd;
  };

  afterAll(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("matches same-repo callers, rejects different-repo and non-git personal roots, and skips unknown chats", async () => {
    const repoA = await makeGitDir("git@github.com:acme/widgets.git");
    const repoB = await makeGitDir("https://github.com/acme/other.git");
    const nonGitRoot = await makeGitDir(null);
    const group = { id: "grp_widgets", name: "Widgets", icon: "layers" as const };
    const rows = new Map<string, { id: string; workGroup?: typeof group | null }>([
      ["chat_same", { id: "chat_same", workGroup: null }],
    ]);
    const setCalls: Array<{ id: string; group: unknown }> = [];
    const makeApprovals = (holderRoot: string, runtimeRoot: string) =>
      buildCloudChatApprovals({
        logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
        projectRoot: runtimeRoot,
        projectId: runtimeRoot === holderRoot ? "proj_same" : "proj_other",
        agentChatService: {
          requestChatInput: async () => ({ decision: "accept", answers: {} }),
          permissionLevelOf: (id: string) => (id === "chat_same" ? "full-auto" : null),
          planWorkGroupForRemoteChild: (id: string) => (rows.has(id) ? { group, createdForParent: true } : null),
        },
        sessionService: {
          get: (id: string) => rows.get(id) ?? null,
          setWorkGroup: (id: string, next: typeof group | null) => {
            setCalls.push({ id, group: next });
            const row = rows.get(id);
            if (row) row.workGroup = next;
          },
          isManuallyUngrouped: () => false,
        },
      } as never)!;

    // Same repo (SSH origin on disk vs HTTPS origin on launch) plans the group.
    const sameRepo = makeApprovals(repoA, repoA);
    expect(await sameRepo.planWorkGroup!("chat_same", { originUrl: "https://github.com/acme/widgets.git" }))
      .toEqual({ group, createdForParent: true });

    // Different repo is refused.
    const diffRepo = makeApprovals(repoB, repoB);
    expect(await diffRepo.planWorkGroup!("chat_same", { originUrl: "https://github.com/acme/widgets.git" }))
      .toBeNull();

    // A runtime with no repository of its own (personal chats, a plain folder) is refused too, also for its own chat.
    const nonGitRuntime = makeApprovals(nonGitRoot, nonGitRoot);
    expect(await nonGitRuntime.planWorkGroup!("chat_same", { originUrl: "https://github.com/acme/widgets.git" }))
      .toBeNull();

    // Non-git folder (e.g. personal chat state root located across scopes) is refused when launching a repo.
    const clearLocator = setCloudCardChatLocator(async (id) => (id === "chat_personal"
      ? {
          chat: {
            requestChatInput: async () => ({ decision: "accept", answers: {} }),
            permissionLevelOf: () => "full-auto",
            planWorkGroupForRemoteChild: () => ({ group, createdForParent: true }),
          } as never,
          sessions: { get: () => ({ workGroup: null }), setWorkGroup: () => {} },
          projectRoot: nonGitRoot,
          projectId: "proj_personal",
        }
      : null));
    try {
      expect(await sameRepo.planWorkGroup!("chat_personal", { originUrl: "https://github.com/acme/widgets.git" }))
        .toBeNull();
      expect(await sameRepo.planWorkGroup!("chat_unknown", { originUrl: "https://github.com/acme/widgets.git" }))
        .toBeNull();
    } finally {
      clearLocator();
    }
    // Unknown chat never writes via setParentWorkGroup; real chat writes once and respects existing group.
    await sameRepo.setParentWorkGroup!("chat_missing", group);
    expect(setCalls).toEqual([]);
    await sameRepo.setParentWorkGroup!("chat_same", group);
    expect(setCalls).toEqual([{ id: "chat_same", group }]);
    await sameRepo.setParentWorkGroup!("chat_same", { id: "grp_other", name: "Other" });
    expect(setCalls).toHaveLength(1);
  });
});
