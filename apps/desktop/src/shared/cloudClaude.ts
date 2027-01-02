// Release switches. Enable each only for deployments cleared for that use.
// Keep the corresponding Swift flags in CloudSignInSteps.swift in sync.
const release = { interactiveChat: false, sharedSetupToken: false };
export const cloudClaudeChat = release.interactiveChat;
export const cloudClaudeSetup = cloudClaudeChat && release.sharedSetupToken;

export const CLAUDE_SETUP_ID = "claude-setup";
export const CLAUDE_SETUP_VAULT_KEY = "cloud-claude-setup-v1";

export function isClaudeSetupToken(value: unknown): value is string {
  return typeof value === "string" && /^sk-ant-oat01-[A-Za-z0-9_-]{32,4096}$/.test(value);
}
