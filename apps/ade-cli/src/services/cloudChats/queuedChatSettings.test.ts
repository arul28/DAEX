import { describe, expect, it } from "vitest";
import {
  applyPickedChatSettings,
  cloudChatSessionUpdate,
  modelNotAppliedSentence,
} from "./queuedChatSettings";

/**
 * The computer applies a kept message's picked settings before it sends it. A
 * setting the chat refuses never loses the message, unless the message's
 * controls change the chat's access level or it explicitly changes the model
 * or custom provider: then the message is not sent, so it never runs at a
 * level or on an agent/model the person did not pick.
 */
describe("a queued message's picked settings on its computer", () => {
  const LOWERED = { controls: { claudePermissionMode: "default" }, controlsRequired: true };
  const SAME = { controls: { claudePermissionMode: "bypassPermissions" } };
  const refuses = async () => { throw new Error("no such mode"); };

  it("propagates a refused model change before a continue sends on the wrong route", async () => {
    await expect(applyPickedChatSettings({
      apply: refuses, projectId: "p1", sessionId: "c1", settings: undefined,
      modelId: "openai/gpt-5.4", requireRoute: true, logger: { warn: () => {} }, logEvent: "test",
    })).rejects.toThrow("no such mode");
  });

  it.each([
    { label: "a lowered level the chat applies", settings: LOWERED, apply: async () => {}, sent: true },
    { label: "a lowered level the chat refuses", settings: LOWERED, apply: refuses, sent: false },
    { label: "a lowered level on a computer that can't apply settings", settings: LOWERED, apply: undefined, sent: false },
    { label: "the same level the chat refuses", settings: SAME, apply: refuses, sent: true },
    { label: "no settings at all", settings: undefined, apply: refuses, sent: true },
  ])("$label: sent $sent", async ({ settings, apply, sent }) => {
    const outcome = applyPickedChatSettings({
      apply,
      projectId: "p1",
      sessionId: "c1",
      settings,
      modelId: null,
      logger: { warn: () => {} },
      logEvent: "test",
    });
    if (sent) await expect(outcome).resolves.toEqual({});
    else await expect(outcome).rejects.toThrow(/access level/);
  });
});

/**
 * An explicit model or custom-provider pick is a refusal, not a setting to
 * drop silently: the message must not run on the chat's old model/provider.
 * Optional settings still fall back to the chat's current settings.
 */
describe("explicit model and custom provider changes in a queued message", () => {
  const REFUSAL = "ChatGPT and Codex subscriptions on DAEX Cloud can only run in a CLI session.";
  const CANNOT_APPLY = "this computer can't change a chat's settings";
  const refuses = async () => { throw new Error(REFUSAL); };
  const base = {
    projectId: "p1",
    sessionId: "c1",
    logger: { warn: () => {} },
    logEvent: "test",
  };

  it.each([
    {
      label: "an explicit model change the chat refuses",
      settings: undefined,
      modelId: "openai/gpt-6.2-sol",
      apply: refuses,
      reason: REFUSAL,
    },
    {
      label: "an explicit model change on a computer that can't apply settings",
      settings: undefined,
      modelId: "openai/gpt-6.2-sol",
      apply: undefined,
      reason: CANNOT_APPLY,
    },
    {
      label: "an explicit custom provider the chat refuses",
      settings: { presetId: "preset-1" },
      modelId: null,
      apply: refuses,
      reason: REFUSAL,
    },
    {
      label: "leaving a custom provider the chat refuses",
      settings: { presetId: null },
      modelId: null,
      apply: refuses,
      reason: REFUSAL,
    },
    {
      label: "an explicit model change carrying another setting the chat refuses",
      settings: { reasoningEffort: "high" },
      modelId: "openai/gpt-6.2-sol",
      apply: refuses,
      reason: REFUSAL,
    },
  ])("$label: not sent", async ({ settings, modelId, apply, reason }) => {
    await expect(applyPickedChatSettings({
      ...base,
      apply,
      settings,
      modelId,
    })).rejects.toThrow(modelNotAppliedSentence(reason));
  });

  it("sends an explicit model change the chat applies", async () => {
    await expect(applyPickedChatSettings({
      ...base,
      apply: async () => {},
      settings: undefined,
      modelId: "openai/gpt-6.2-sol",
    })).resolves.toEqual({});
  });

  it("does not apply a continue chat's model alone when modelAloneApplies is false", async () => {
    await expect(applyPickedChatSettings({
      ...base,
      apply: refuses,
      settings: undefined,
      modelId: "openai/gpt-6.2-sol",
      modelAloneApplies: false,
    })).resolves.toEqual({});
  });

  it("still sends a message whose optional setting the chat refuses", async () => {
    await expect(applyPickedChatSettings({
      ...base,
      apply: refuses,
      settings: { reasoningEffort: "high" },
      modelId: null,
    })).resolves.toEqual({});
  });

  it("keeps the required-controls refusal wording when the pick also names a model", async () => {
    await expect(applyPickedChatSettings({
      ...base,
      apply: refuses,
      settings: { controls: { claudePermissionMode: "default" }, controlsRequired: true },
      modelId: "anthropic/claude-opus-5-5",
    })).rejects.toThrow(/access level/);
  });
});

/**
 * What the computer changes on the chat for a kept message's settings: only
 * what differs from the chat now (every queued send carries all the picks the
 * person still sees), except that a model switch takes every control with it,
 * so the switch keeps the picked access instead of capping it.
 */
describe("the chat update for a queued message's settings", () => {
  const CODEX_FULL = { modelId: "openai/gpt-6.2-sol", permissionMode: "full-auto", codexSandbox: "danger-full-access", reasoningEffort: "high" };
  const CLAUDE = "anthropic/claude-opus-5-5";

  it.each([
    {
      label: "a model switch takes its controls, even ones the chat already has",
      settings: { modelId: CLAUDE, controls: { permissionMode: "full-auto", claudePermissionMode: "default" } },
      now: CODEX_FULL,
      update: { sessionId: "c1", modelId: CLAUDE, permissionMode: "full-auto", claudePermissionMode: "default" },
    },
    {
      label: "the same model: only the control that differs",
      settings: { modelId: CODEX_FULL.modelId, reasoningEffort: "high", controls: { permissionMode: "default", codexSandbox: "danger-full-access" } },
      now: CODEX_FULL,
      update: { sessionId: "c1", permissionMode: "default" },
    },
    {
      label: "Fast off for a chat whose summary leaves Fast out: nothing",
      settings: { modelId: CODEX_FULL.modelId, fastMode: false, controls: { permissionMode: "full-auto" } },
      now: CODEX_FULL,
      update: null,
    },
    {
      label: "a chat it couldn't read: everything",
      settings: { modelId: CLAUDE, reasoningEffort: null, fastMode: false, controls: { claudePermissionMode: "default" } },
      now: null,
      update: { sessionId: "c1", modelId: CLAUDE, reasoningEffort: null, fastMode: false, claudePermissionMode: "default" },
    },
  ])("$label", ({ settings, now, update }) => {
    expect(cloudChatSessionUpdate("c1", settings, now)).toEqual(update);
  });
});
