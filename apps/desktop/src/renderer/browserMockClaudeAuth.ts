import { createChatLaunchSnapshot } from "../shared/chatLaunch";
import { newCloudLaunchState } from "../shared/cloudLaunchCard";
import type { AuthTerminalRequest, ChatLaunchSnapshot } from "../shared/types";

// Capture before Work rewrites its route. All terminal data lives in this tab.
const address = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
const mode = address.get("mockClaudeAuth");
/** `?mockCloudLaunch=claude-sign-in` or `codex-sign-in`: a launch that waits for that sign-in. */
const launchCodex = address.get("mockCloudLaunch") === "codex-sign-in";
export const mockClaudeLaunch = launchCodex || address.get("mockCloudLaunch") === "claude-sign-in";
export const mockClaudeCard = address.get("mockCard") ?? (mode && !mockClaudeLaunch ? "claude-expired" : null);
export const mockClaudePreview = mockClaudeLaunch || mockClaudeCard === "claude-cloud-sign-in" || mockClaudeCard === "claude-expired";
// Work retains pending input per session across reloads. Give each scenario
// its own chat so moving between preview URLs never stacks unrelated cards.
export const mockClaudeChatId = address.get("mockCardChat") ?? `mock-${mockClaudeLaunch ? "claude-setup" : mockClaudeCard}-${Date.now()}`;
export const mockClaudeInstance = "k3j9x0a1";
const expected = "alex@example.com";

export function mockClaudeQuestion(launch: boolean) {
  const question = launch ? "Claude needs a sign-in on the new cloud computer." : "Your Claude sign-in expired on this cloud computer.";
  return {
    metadata: { claude_cloud_sign_in: {
      instanceId: mockClaudeInstance, expectedEmail: expected,
      ...(launch ? { launchId: "mock-claude-launch" } : {}),
    } },
    questions: [{ id: "login", header: "Sign in to Claude", question, allowsFreeform: false,
      options: [{ label: "Sign in to Claude", value: "verified" }] }],
    request: { title: "Sign in to Claude", description: question, allowsFreeform: false,
      ...(launch ? { subagent: { key: "mock-child", name: "Checkout redesign", background: true } } : {}) },
  };
}

export function mockClaudeLaunchSnapshot(): ChatLaunchSnapshot {
  const now = new Date().toISOString();
  const snapshot = createChatLaunchSnapshot({
    launch: {
      launchId: "mock-claude-launch", mode: "foreground", kind: "cli",
      provider: launchCodex ? "codex" : "claude", modelId: launchCodex ? "gpt-5.5" : "claude-sonnet-5-5", prompt: "Review the checkout flow on mobile.",
    },
    laneId: "cloud-lane-checkout", laneName: "checkout-redesign",
    includeCloud: true, includeFetch: false, includeEnvironment: true, nowIso: now,
  });
  snapshot.cloud = {
    ...newCloudLaunchState({ sizeId: "medium" }, "github.com/acme-labs/browser-preview"),
    instanceId: mockClaudeInstance, machineKey: "mock-" + mockClaudeInstance,
    signIn: {
      provider: launchCodex ? "codex" : "claude", label: launchCodex ? "Codex" : "Claude", kind: "terminal", jobId: null,
      needsPastedCode: false, userCode: null, reason: null, url: null, expiresAt: Date.now() + 15 * 60_000,
      charge: { free: true, sentence: "Nothing is charged if you cancel here." },
    },
  };
  for (const stage of snapshot.stages) {
    if (stage.id === "computer" || stage.id === "join") Object.assign(stage, { status: "done", startedAt: now, endedAt: now });
    if (stage.id === "clone") Object.assign(stage, { status: "running", startedAt: now });
  }
  return snapshot;
}

const intro = [
  "\x1b[38;5;173mClaude Code\x1b[0m  ·  Sign in",
  "",
  "Open this link in your browser to sign in:",
  "",
  "\x1b[36mhttps://claude.ai/oauth/authorize?code=true&client_id=demo&redirect_uri=",
  "https%3A%2F%2Fconsole.anthropic.com%2Foauth%2Fcode%2Fcallback&state=demo-state-1234\x1b[0m",
  "",
  "Paste the code here if prompted > ",
].join("\r\n");

export function mockClaudeAuthTerminals() {
  let nextTerminal = 0;
  const terminals = new Map<string, { output: string; started: number; submitted: boolean }>();
  return {
    createAuthTerminal: async () => {
      const ptyId = "mock-auth-" + ++nextTerminal;
      terminals.set(ptyId, { output: intro, started: Date.now(), submitted: false });
      return { ptyId, sessionId: ptyId, pid: null };
    },
    authTerminal: async ({ ptyId, offset, data, dispose, verify }: AuthTerminalRequest) => {
      if (dispose) terminals.delete(ptyId);
      const terminal = terminals.get(ptyId);
      if (!terminal) return { output: "", offset: 0, exitCode: -1 };
      if (data) {
        terminal.output += data;
        if (/[\r\n]/.test(data)) terminal.submitted = true;
      }
      const elapsed = Date.now() - terminal.started;
      const done = terminal.submitted || (elapsed >= 1500 && (mode === "verified" || mode === "mismatch" || mode === "failed"));
      const verified = done && mode !== "failed";
      return {
        output: terminal.output.slice(offset ?? terminal.output.length), offset: terminal.output.length,
        exitCode: done ? verified ? 0 : 1 : null,
        ...(verify ? { verified, email: verified ? mode === "mismatch" ? "sam@example.com" : expected : null } : {}),
      };
    },
  };
}
