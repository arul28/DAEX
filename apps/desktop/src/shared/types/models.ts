// ---------------------------------------------------------------------------
// Model configuration types
// ---------------------------------------------------------------------------

export type ModelProvider = "claude" | "codex" | "cursor" | "droid" | "opencode" | "muse" | (string & {});

export const THINKING_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
  "persistent",
] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type ModelConfig = {
  /** Optional provider hint; routing is resolved from modelId via model registry. */
  provider?: ModelProvider;
  /** Canonical registry model id (for example: anthropic/claude-sonnet-5, openai/gpt-5.3-codex). */
  modelId: string;
  /** The selected launch route. Only its id is stored, never its environment. */
  presetId?: string;
  credentialId?: string;
  thinkingLevel?: ThinkingLevel;
};

/** Per-provider tier ceiling — users set these based on their plan limits */
export type ProviderBudgetLimits = {
  fiveHourTokenLimit: number;
  weeklyTokenLimit: number;
};

export type ModelCapabilityProfile = {
  provider: ModelProvider;
  modelId: string;
  displayName: string;
  strengths: string[];
  weaknesses: string[];
  costTier: "low" | "medium" | "high" | "very_high";
  bestFor: import("./config").AiTaskRoutingKey[];
  parallelCapable: boolean;
  reasoningTiers?: string[];
};

export type GetModelCapabilitiesResult = {
  profiles: ModelCapabilityProfile[];
};
