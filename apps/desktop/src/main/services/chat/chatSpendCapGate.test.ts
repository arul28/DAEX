import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentChatEvent, AgentChatSession } from "../../../shared/types";
import { UNATTENDED_CLAUDE_NOTICE } from "../../../shared/unattendedModel";
import { createChatSpendCapGate, type RefusedSend } from "./chatSpendCapGate";

describe("unattended Claude turns without a spend cap", () => {
  function setup(env: NodeJS.ProcessEnv = {}, launchEnv?: NodeJS.ProcessEnv, laneWorktreePath?: string) {
    const events: AgentChatEvent[] = [];
    const gate = createChatSpendCapGate({
      check: null,
      logger: { info: vi.fn(), warn: vi.fn() },
      env: { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), "absent-claude-config"), ...env },
      resolveLaunchPlan: () => launchEnv ? { env: launchEnv } : null,
      lookupInstance: () => null,
      emitEvent: (_, event) => events.push(event),
      emitRefusedUserMessage: vi.fn(),
      persist: vi.fn(),
    });
    const turn = (fields: Partial<AgentChatSession>, sent: RefusedSend | null = null) => gate.refuse({
      laneWorktreePath,
      session: { id: "chat", model: "sonnet", provider: "claude", ...fields },
    }, sent);
    return { turn, events };
  }

  it("refuses standalone and Cloud automation runs and Scout retries before the provider starts", async () => {
    const { turn, events } = setup();
    for (const fields of [{ surface: "automation" }, { surface: "work", automationRunId: "run" }, { identityKey: "cto" }] as const) {
      expect(await turn(fields)).toBe(UNATTENDED_CLAUDE_NOTICE);
      expect(events.at(-1)).toMatchObject({ type: "done", status: "failed" });
    }
    expect(await turn({ surface: "work" })).toBeNull();
    expect(await turn({ identityKey: "cto", provider: "codex" })).toBeNull();
  });

  it("leaves a normal chat and its own waits, loops and cron turns on native Claude", async () => {
    const { turn, events } = setup();
    for (const kind of ["wakeup", "loop", "cron"] as const) {
      expect(await turn({ surface: "work" }, {
        text: "Continue",
        metadata: { scheduledWake: { scheduleId: "schedule", kind, firedAt: new Date().toISOString() } },
      })).toBeNull();
    }
    expect(events).toEqual([]);
  });

  it("uses the executing lane and launch config for Claude key helpers without running them or allowing explicit OAuth", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-helper-"));
    const config = path.join(root, ".claude");
    const scout = { identityKey: "cto" } as const;
    try {
      fs.mkdirSync(config);
      fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ apiKeyHelper: "get-work-key" }));
      expect(await setup({}, undefined, root).turn(scout)).toBeNull();
      expect(await setup({}, { CLAUDE_CONFIG_DIR: config }).turn({ surface: "automation" })).toBeNull();
      expect(await setup({ CLAUDE_CODE_OAUTH_TOKEN: "subscription" }, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);
      fs.writeFileSync(path.join(config, "settings.local.json"), JSON.stringify({ apiKeyHelper: " " }));
      expect(await setup({}, undefined, root).turn(scout)).toBe(UNATTENDED_CLAUDE_NOTICE);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows API and custom routes on the executing computer and rejects OAuth credentials", async () => {
    for (const env of [{ ANTHROPIC_API_KEY: "key" }, { CLAUDE_CODE_USE_BEDROCK: "1" }, { CLAUDE_CODE_USE_VERTEX: "true" }]) {
      expect(await setup(env).turn({ identityKey: "cto" })).toBeNull();
    }
    const custom = setup({ CLAUDE_CODE_OAUTH_TOKEN: "host-token" }, {
      ANTHROPIC_BASE_URL: "https://example.org",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    });
    expect(await custom.turn({ surface: "automation" })).toBeNull();
    expect(await setup({ ANTHROPIC_AUTH_TOKEN: "sk-ant-oat01-example" }).turn({ identityKey: "cto" })).toMatch(/Claude subscription/);
  });
});
