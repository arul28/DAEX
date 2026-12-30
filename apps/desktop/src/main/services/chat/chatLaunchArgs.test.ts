import { describe, expect, it } from "vitest";
import { encodeConnectionRoute } from "../../../shared/connectionRoute";
import {
  parseAgentChatCreateFields,
  parseAgentChatFileRefs,
  parseAgentChatSendArgs,
  parseChatLaunchArgs,
  parseChatLaunchCompleteClientArgs,
  parseChatLaunchIdArgs,
  parseChatLaunchLaneConfig,
  parseChatLaunchQueueMessageArgs,
} from "./chatLaunchArgs";

const LAUNCH_ID = "6f1c2a4e-1b2c-4d5e-8f90-123456789abc";
const LINEAR_ISSUE = {
  id: "issue-1", identifier: "ADE-1", title: "Fix it", teamId: "team-1", teamKey: "ADE",
  stateId: "state-1", stateName: "Todo", stateType: "unstarted",
  createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
};

function rawLaunch(chat: Record<string, unknown>) {
  return { kind: "chat", mode: "foreground", launchId: LAUNCH_ID, prompt: "fix it", chat };
}

describe("chatLaunchArgs (desktop action + sync host share this parser)", () => {
  it("validates the original model and billing choice before normalizing a remote launch", () => {
    const model = "vendor/model:latest";
    const presetId = encodeConnectionRoute({ harness: "codex", id: LAUNCH_ID, revision: "r1", model });
    const create = { provider: "codex", model, presetId };
    const launch = (change: Record<string, unknown>) =>
      parseChatLaunchArgs(rawLaunch({ create: { ...create, ...change }, message: { text: "hello" } }));
    expect(launch({})).toMatchObject({ chat: { create } });
    for (const change of [
      { presetId: " " + presetId }, { presetId: presetId + " " }, { model: model + " " },
      { modelId: "other" }, { provider: "claude" }, { credentialId: "default" },
      { instanceId: "account" }, { presetSnapshot: {} }, { connectionKeyVersion: "r1" },
    ]) expect(() => launch(change)).toThrow(/API connection/);
  });

  it("keeps the selected saved key on remote chat creation", () => {
    expect(parseAgentChatCreateFields({ provider: "claude", credentialId: "  second " }).credentialId).toBe("second");
    expect(parseAgentChatCreateFields({ credentialId: " " }).credentialId).toBeUndefined();
  });

  it("requires the chat's provider and a string opening message", () => {
    expect(() => parseChatLaunchArgs(rawLaunch({ create: { model: "" }, message: { text: "x" } }))).toThrow(/provider/);
    expect(() => parseChatLaunchArgs(rawLaunch({ create: { provider: "codex" }, message: {} }))).toThrow(/message\.text/);
    expect(() => parseChatLaunchArgs(rawLaunch({ create: { provider: "codex" } }))).toThrow(/chat\.create and chat\.message/);
    expect(() => parseChatLaunchArgs(null)).toThrow(/object payload/);
  });

  it("preserves Cloud automation identity through the wire round trip and discards invalid ids", () => {
    const launch = (automationId: unknown, automationRunId: unknown) => rawLaunch({
      create: { provider: "claude", automationId, automationRunId },
      message: { text: "Run this rule" },
    });
    const parsed = parseChatLaunchArgs(launch(" rule-1 ", " run-1 "));
    const received = parseChatLaunchArgs(JSON.parse(JSON.stringify(parsed)));
    expect(received.chat?.create).toMatchObject({ automationId: "rule-1", automationRunId: "run-1" });
    const invalid = parseChatLaunchArgs(launch("  ", { id: "run" }));
    expect(invalid.chat?.create).not.toHaveProperty("automationId");
    expect(invalid.chat?.create).not.toHaveProperty("automationRunId");
  });

  it("keeps what the desktop composer sends: harness ids, context-only messages, cursor runtime", () => {
    const parsed = parseChatLaunchArgs(rawLaunch({
      create: {
        provider: "cursor",
        model: "",
        presetId: " preset-1 ",
        instanceId: " account-2 ",
        codexSandbox: "workspace-write",
        workGroup: { id: "grp_daex-cloud-machine-cards", name: "  DAEX Cloud Machine Cards ", icon: "cloud", color: "violet" },
        laneId: "ignored",
        identityKey: "cto",
      },
      message: {
        text: "",
        displayText: "Selected visual app context",
        // One real issue, then shapes a client must never see: no issue, a bare id, a string.
        contextAttachments: [
          { type: "linear_issue", issue: LINEAR_ISSUE },
          { type: "linear_issue" },
          { kind: "linear_issue", id: "ADE-2" },
          "junk",
        ],
        runtime: "local",
        attachments: [{ path: "/tmp/a.png", type: "image" }, { path: "", type: "file" }],
      },
    }));
    expect(parsed.chat?.create).toMatchObject({
      provider: "cursor",
      model: "",
      presetId: "preset-1",
      instanceId: "account-2",
      codexSandbox: "workspace-write",
      workGroup: { id: "grp_daex-cloud-machine-cards", name: "DAEX Cloud Machine Cards", icon: "cloud", color: "violet" },
    });
    // `null` asks for an ungrouped chat, so it has to survive; a malformed group is refused, not dropped.
    const grouped = (workGroup: unknown) => parseChatLaunchArgs(rawLaunch({
      create: { provider: "codex", workGroup },
      message: { text: "go" },
    })).chat?.create;
    expect(grouped(null)).toHaveProperty("workGroup", null);
    expect(grouped(undefined)).not.toHaveProperty("workGroup");
    expect(() => grouped({ id: "bad id with spaces", name: "Test" })).toThrow(/Invalid workGroup/);
    expect(() => grouped("invalid")).toThrow(/Invalid workGroup/);
    // Fields a launch must not set from outside are dropped.
    expect(parsed.chat?.create).not.toHaveProperty("laneId");
    expect(parsed.chat?.create).not.toHaveProperty("identityKey");
    const { contextAttachments, ...message } = parsed.chat?.message ?? {};
    expect(message).toEqual({
      text: "",
      displayText: "Selected visual app context",
      attachments: [{ path: "/tmp/a.png", type: "image" }],
      runtime: "local",
    });
    expect(contextAttachments?.map((attachment) => attachment.type === "linear_issue" && attachment.issue.identifier))
      .toEqual(["ADE-1"]);
  });

  it("CLI launches carry no chat", () => {
    const parsed = parseChatLaunchArgs({
      kind: "cli", provider: "codex", launchId: LAUNCH_ID, mode: "background", prompt: "p", laneId: " abc ",
      cli: { orchestrationParentSessionId: "forged", spawnKind: "peer", childReportMode: "immediate" },
    });
    expect(parsed.cli).not.toHaveProperty("orchestrationParentSessionId");
    expect(parsed.cli).not.toHaveProperty("spawnKind");
    expect(parsed.cli).not.toHaveProperty("childReportMode");
    expect(parsed).toMatchObject({ kind: "cli", mode: "background", laneId: "abc" });
    expect(parsed.chat).toBeUndefined();
  });

  it("parses the id, queue and complete-client payloads", () => {
    expect(parseChatLaunchIdArgs({ launchId: ` ${LAUNCH_ID} ` }, "chat.cancelLaunch")).toEqual({ launchId: LAUNCH_ID });
    expect(() => parseChatLaunchIdArgs({}, "chat.cancelLaunch")).toThrow("chat.cancelLaunch requires launchId.");
    expect(parseChatLaunchQueueMessageArgs({ launchId: LAUNCH_ID, text: 5, displayText: " shown ", attachments: [{ path: "/f", type: "file" }] }))
      .toEqual({ launchId: LAUNCH_ID, text: "", displayText: "shown", attachments: [{ path: "/f", type: "file" }] });
    expect(parseChatLaunchCompleteClientArgs({ launchId: LAUNCH_ID, sessionId: " pty-1 ", error: "" }))
      .toEqual({ launchId: LAUNCH_ID, sessionId: "pty-1" });
  });
});

describe("parseChatLaunchLaneConfig (composer's configured new lane)", () => {
  it("keeps a valid recipe, trimming strings and dropping empty ones", () => {
    expect(parseChatLaunchLaneConfig({
      mode: "new",
      start: { from: "branch", branch: " origin/develop ", on: "local" },
      templateId: " tpl-1 ",
      color: "#abcdef",
      branchRef: "   ",
      branchVars: { version: " v1.6.0 ", type: "fix", BadName: "x", empty: "   " },
    })).toEqual({
      mode: "new",
      start: { from: "branch", branch: "develop", on: "local" },
      templateId: "tpl-1",
      color: "#abcdef",
      branchVars: { version: "v1.6.0", type: "fix" },
    });
    // Explicit branch name or existing-branch mode drops branchVars.
    expect(parseChatLaunchLaneConfig({
      mode: "new",
      branchName: "custom/branch",
      branchVars: { version: "v1.6.0" },
    })).toEqual({ mode: "new", branchName: "custom/branch" });
    expect(parseChatLaunchLaneConfig({
      mode: "existing",
      branchRef: "main",
      branchVars: { version: "v1.6.0" },
    })).toEqual({ mode: "existing", branchRef: "main" });
  });

  it("keeps a well-formed Linear issue but drops a malformed one", () => {
    const validIssue = {
      id: "issue-1",
      identifier: "ADE-1",
      title: "Ship it",
      teamId: "team-1",
      teamKey: "ADE",
      stateId: "state-1",
      stateName: "In Progress",
      stateType: "started",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(parseChatLaunchLaneConfig({ mode: "new", linearIssue: validIssue })?.linearIssue)
      .toMatchObject({ id: "issue-1", identifier: "ADE-1", title: "Ship it" });
    // Only an id: the canonical parser rejects it, so it never reaches lane creation.
    expect(parseChatLaunchLaneConfig({ mode: "new", linearIssue: { id: "issue-1" } })).toEqual({ mode: "new" });
  });

  it("rejects an unknown mode", () => {
    expect(parseChatLaunchLaneConfig({ mode: "nope", branchRef: "feature" })).toBeUndefined();
    expect(parseChatLaunchLaneConfig("not-an-object")).toBeUndefined();
  });
});

describe("parseAgentChatFileRefs", () => {
  it("keeps pasted image links (image-url) alongside local files", () => {
    expect(parseAgentChatFileRefs([
      { type: "image", path: "/tmp/a.png" },
      { type: "image-url", url: "https://example.com/b.png" },
      { type: "image-url", url: "javascript:alert(1)" },
      { type: "file", path: "" },
    ])).toEqual([
      { type: "image", path: "/tmp/a.png" },
      { type: "image-url", path: "https://example.com/b.png", url: "https://example.com/b.png" },
    ]);
  });

  it("preserves folded-paste intent through send and new-chat launch payloads", () => {
    const foldedPaste = { path: "/tmp/pasted-text.txt", type: "file", intent: "user_prompt" };
    const sent = parseAgentChatSendArgs({
      sessionId: "chat-1",
      text: "",
      attachments: [foldedPaste],
    });
    expect(sent).toMatchObject({ sessionId: "chat-1", text: "", attachments: [foldedPaste] });
    expect(() => parseAgentChatSendArgs({ sessionId: "chat-1", text: "" }))
      .toThrow("chat.send requires text.");

    const launched = parseChatLaunchArgs(rawLaunch({
      create: { provider: "codex" },
      message: { text: "", attachments: [foldedPaste] },
    }));
    expect(launched.chat?.message).toMatchObject({ text: "", attachments: [foldedPaste] });

    expect(parseAgentChatFileRefs([
      { path: "/tmp/ordinary.txt", type: "file", intent: "other" },
    ])).toEqual([{ path: "/tmp/ordinary.txt", type: "file" }]);
  });
});
