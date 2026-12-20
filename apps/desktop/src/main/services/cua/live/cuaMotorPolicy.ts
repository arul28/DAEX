// ---------------------------------------------------------------------------
// Zero-Proxy CUA Motor Cortex Policy & 3-Mode Model Picker.
//
// Populated strictly from live cross-model vision grounding benchmarks
// (1280x800 tiny 12px toolbar button, 80% slider drag, Kanban drag,
// 1-batch 4-quadrant paint, 1-batch 4-window switch_tab — 100% official CLIs,
// ZERO CLIProxyAPI / OAuth borrowing):
//
//   1. claude      -> claude-haiku-5-5          (5/5, 2.3-3.2s, 1px err, $0 DAEX)
//   2. antigravity -> gemini-4-hydrogen-low     (5/5, 3.0s, 1.1s boot, $0 DAEX)
//   3. codex       -> gpt-6.1-terra (low)       (5/5, 3.1s, 0px err, $0 DAEX)
//   4. opencode    -> opencode-go/claude-haiku-5-5 (5/5, 2.6s warm, 0px err)
//   (Explicitly excludes proven-weak vision models: gpt-6-luna 1/5, glm-5.3-flash 2/5.)
//
// Three user-facing Model Picker modes:
//   - "same_provider" (DEFAULT): stays strictly inside the current chat's own
//     provider (zero quota/privacy surprises); falls back to `send_to_chat` if
//     that provider has no verified fast vision sidecar.
//   - "fastest_across_accounts" (OPT-IN Settings): picks the #1 globally ranked
//     verified vision motor already signed in on the user's account.
//   - "pinned" (POWER-USER Settings): pins one specific verified model.
// ---------------------------------------------------------------------------

export type CuaMotorProviderId = "claude" | "antigravity" | "codex" | "opencode" | "copilot" | "gemini";

export type CuaMotorPickerMode = "same_provider" | "fastest_across_accounts" | "pinned";

export type CuaMotorCatalogEntry = {
  /** Unique catalog identifier, e.g. `claude/claude-haiku-5-5`. */
  id: string;
  provider: CuaMotorProviderId;
  /** Exact CLI / API model token passed to the official provider binary/server. */
  modelId: string;
  /** Display name for Settings / Lab UI. */
  label: string;
  /** Optional reasoning effort parameter for the official CLI/server. */
  effort?: "low" | "medium" | "minimal";
  /** For multi-upstream aggregators (`opencode`), which upstream serves this model. */
  openCodeUpstream?: "opencode-go" | "opencode";
  /** Transport kind — zero proxy! */
  transport: "claude-stream-json" | "codex-app-server" | "agy-acp" | "opencode-http" | "gemini-rest";
  /** Global rank from empirical 5-task vision grounding benchmark (lower = faster/better). */
  globalRank: number;
  /** Measured benchmark stats for Settings tooltips & diagnostics. */
  benchSummary: string;
};

/**
 * Empirically verified fast vision motors ordered by global rank (speed + precision).
 * Models that failed visual coordinate grounding (`gpt-6-luna` 1/5, `glm-5.3-flash` 2/5)
 * are intentionally absent.
 */
export const CUA_VISION_HELPER_CATALOG: readonly CuaMotorCatalogEntry[] = [
  {
    id: "antigravity/gemini-helium-low",
    provider: "antigravity",
    modelId: "gemini-helium-low",
    label: "Gemini Helium Low (+Medium esc)",
    transport: "agy-acp",
    globalRank: 1,
    benchSummary: "11/11 Head-to-Head · 0 px chart err · ~2.5–3.2 s/turn · $0 DAEX",
  },
  {
    id: "antigravity/gemini-helium-medium",
    provider: "antigravity",
    modelId: "gemini-helium-medium",
    label: "Gemini Helium Medium (Antigravity)",
    transport: "agy-acp",
    globalRank: 2,
    benchSummary: "11/11 Head-to-Head · 0 px chart err · 2.77 s med · deep escalation · $0 DAEX",
  },
  {
    id: "claude/claude-haiku-5-5",
    provider: "claude",
    modelId: "claude-haiku-5-5",
    label: "Claude Haiku 5.5 (+Sonnet esc)",
    effort: "low",
    transport: "claude-stream-json",
    globalRank: 3,
    benchSummary: "9/11 Head-to-Head · 2.34 s med · $0 DAEX",
  },
  {
    id: "claude/claude-sonnet-5-5",
    provider: "claude",
    modelId: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5 Low (Claude CLI)",
    effort: "low",
    transport: "claude-stream-json",
    globalRank: 4,
    benchSummary: "10/11 Head-to-Head · 3.35 s med · deep escalation · $0 DAEX",
  },
  {
    id: "codex/gpt-6.1-terra",
    provider: "codex",
    modelId: "gpt-6.1-terra",
    label: "GPT-6.1 Terra Low (Codex)",
    effort: "low",
    transport: "codex-app-server",
    globalRank: 5,
    benchSummary: "6/6 Detective · 2.44 s/turn · 0 px err · $0 DAEX",
  },
  {
    id: "antigravity/gemini-4-hydrogen-low",
    provider: "antigravity",
    modelId: "gemini-4-hydrogen-low",
    label: "Gemini 4 Hydrogen Low (Antigravity)",
    transport: "agy-acp",
    globalRank: 6,
    benchSummary: "6/6 Detective · 2.46 s/turn · 1.1 s boot · $0 DAEX",
  },
  {
    id: "codex/gpt-6.1-terra-medium",
    provider: "codex",
    modelId: "gpt-6.1-terra",
    label: "GPT-6.1 Terra Medium (Codex)",
    effort: "medium",
    transport: "codex-app-server",
    globalRank: 5,
    benchSummary: "6/6 Detective · 2.43 s/turn · medium effort · $0 DAEX",
  },
  {
    id: "codex/gpt-6.3-astra-low",
    provider: "codex",
    modelId: "gpt-6.3-astra",
    label: "GPT-6.3 Astra Low (Codex)",
    effort: "low",
    transport: "codex-app-server",
    globalRank: 6,
    benchSummary: "6/6 Detective · 3.72 s/turn · frontier · $0 DAEX",
  },
  {
    id: "opencode/opencode-go:claude-haiku-5-5",
    provider: "opencode",
    modelId: "claude-haiku-5-5",
    openCodeUpstream: "opencode-go",
    label: "Claude Haiku 5.5 (OpenCode Go)",
    transport: "opencode-http",
    globalRank: 7,
    benchSummary: "5/5 · 2.6 s warm · 0 px err",
  },
  {
    id: "antigravity/gemini-4-neon-low",
    provider: "antigravity",
    modelId: "gemini-4-neon-low",
    label: "Gemini 4 Neon Low (Antigravity)",
    transport: "agy-acp",
    globalRank: 8,
    benchSummary: "6/6 Detective · 5.17 s/turn · frontier · $0 DAEX",
  },
  {
    id: "antigravity/gemini-4-neon-medium",
    provider: "antigravity",
    modelId: "gemini-4-neon-medium",
    label: "Gemini 4 Neon Medium (Antigravity)",
    transport: "agy-acp",
    globalRank: 9,
    benchSummary: "Frontier Gemini 4 · medium thinking · $0 DAEX",
  },
  {
    id: "antigravity/claude-sonnet-5-5-low",
    provider: "antigravity",
    modelId: "claude-sonnet-5-5-low",
    label: "Claude Sonnet 5.5 Low (Antigravity)",
    transport: "agy-acp",
    globalRank: 10,
    benchSummary: "5/5 · 3.6 s · 1.1 s boot",
  },
  {
    id: "codex/gpt-5.6-sol",
    provider: "codex",
    modelId: "gpt-5.6-sol",
    label: "GPT-5.6 Sol Low (Codex)",
    effort: "low",
    transport: "codex-app-server",
    globalRank: 11,
    benchSummary: "5/5 · 3.9 s · 1 px err",
  },
  {
    id: "claude/claude-sonnet-5-5-medium",
    provider: "claude",
    modelId: "claude-sonnet-5-5",
    label: "Claude Sonnet 5.5 Medium (Claude CLI)",
    effort: "medium",
    transport: "claude-stream-json",
    globalRank: 12,
    benchSummary: "Reasoning · medium effort · $0 DAEX",
  },
  {
    id: "antigravity/gemini-4-carbon-low",
    provider: "antigravity",
    modelId: "gemini-4-carbon-low",
    label: "Gemini 4 Carbon Low (Antigravity)",
    transport: "agy-acp",
    globalRank: 8,
    benchSummary: "5/5 · 4.4 s · 1.1 s boot",
  },
  {
    id: "codex/gpt-5.6-terra",
    provider: "codex",
    modelId: "gpt-5.6-terra",
    label: "GPT-5.6 Terra Low (Codex)",
    effort: "low",
    transport: "codex-app-server",
    globalRank: 9,
    benchSummary: "5/5 · 5.7 s · 6 px err",
  },
  {
    id: "opencode/opencode:nemotron-3.5-super-vl-free",
    provider: "opencode",
    modelId: "nemotron-3.5-super-vl-free",
    openCodeUpstream: "opencode",
    label: "Nemotron 3.5 Super VL Free (OpenCode Zen)",
    transport: "opencode-http",
    globalRank: 10,
    benchSummary: "5/5 · 11.9 s · free",
  },
  {
    id: "opencode/opencode-go:kimi-k3.1-pro",
    provider: "opencode",
    modelId: "kimi-k3.1-pro",
    openCodeUpstream: "opencode-go",
    label: "Kimi K3.1 Pro (OpenCode Go)",
    transport: "opencode-http",
    globalRank: 11,
    benchSummary: "5/5 · 13.3 s · 0 px err",
  },
  {
    id: "opencode/opencode-go:qwen3.8-flash",
    provider: "opencode",
    modelId: "qwen3.8-flash",
    openCodeUpstream: "opencode-go",
    label: "Qwen 3.8 Flash (OpenCode Go)",
    transport: "opencode-http",
    globalRank: 12,
    benchSummary: "5/5 · 14.0 s · 2 px err",
  },
  {
    id: "antigravity/gemini-helium-high",
    provider: "antigravity",
    modelId: "gemini-helium-high",
    label: "Gemini Helium High (Antigravity)",
    transport: "agy-acp",
    globalRank: 13,
    benchSummary: "11/11 Head-to-Head · deep high reasoning · $0 DAEX",
  },
  {
    id: "gemini/gemini-3.8-flash",
    provider: "gemini",
    modelId: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash (Gemini API)",
    transport: "gemini-rest",
    globalRank: 20,
    benchSummary: "4/5 · 2.8 s · 1 px err · uses Gemini key",
  },
  {
    id: "gemini/gemini-4-carbon",
    provider: "gemini",
    modelId: "gemini-4-carbon",
    label: "Gemini 4 Carbon Low (Gemini API)",
    effort: "low",
    transport: "gemini-rest",
    globalRank: 21,
    benchSummary: "5/5 · 5.3 s · 1 px err · uses Gemini key",
  },
];

export type ResolveCuaMotorInput = {
  mode: CuaMotorPickerMode;
  /** Owning provider of the active chat/Scout thread (e.g. "claude", "codex", "antigravity", "opencode", "copilot", "cursor"). */
  chatProvider: string;
  /** For OpenCode chats, restrict same-provider helpers to the chat's exact OpenCode upstream ("opencode-go" | "opencode"). */
  chatOpenCodeUpstream?: "opencode-go" | "opencode" | null;
  /** Signed-in official providers available on this machine (e.g. ["claude", "codex", "antigravity", "opencode"]). */
  signedInProviders: ReadonlyArray<string>;
  /** For mode === "pinned": catalog ID (e.g. "claude/claude-haiku-5-5"). */
  pinnedCatalogId?: string | null;
  /** Whether Gemini REST fallback is explicitly permitted (default false so zero Gemini API key is spent on Motor unless requested). */
  allowGeminiApiFallback?: boolean;
};

export type ResolvedCuaMotorRoute =
  | { kind: "sidecar"; entry: CuaMotorCatalogEntry; reason: string }
  | { kind: "gemini_rest"; entry: CuaMotorCatalogEntry; reason: string }
  | { kind: "send_to_chat"; reason: string };

/** Explicit Tier-1 motor authorization passed to `runHybridCuaGoal`. */
export type AuthorizedCuaMotorMode = "client" | "gemini-flash" | "none";

/** Passive stall/audit escalation fallback per primary motor ID (lazy-spawned only on real stalls/rejections). */
export const CUA_ESCALATION_FALLBACK_BY_PRIMARY: Readonly<Record<string, string>> = {
  "antigravity/gemini-helium-low": "antigravity/gemini-helium-medium",
  "claude/claude-haiku-5-5": "claude/claude-sonnet-5-5",
};

/** Maps a resolved motor route to the explicit Tier-1 motor authorization mode. */
export function authorizedMotorModeForRoute(route: ResolvedCuaMotorRoute): AuthorizedCuaMotorMode {
  switch (route.kind) {
    case "sidecar":
      return "client";
    case "gemini_rest":
      return "gemini-flash";
    case "send_to_chat":
      return "none";
  }
}

function normalizeProvider(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "agy") return "antigravity";
  if (s === "github-copilot") return "copilot";
  return s;
}

function isEntryAvailable(
  entry: CuaMotorCatalogEntry,
  signedInSet: Set<string>,
  allowGemini: boolean,
): boolean {
  if (entry.transport === "gemini-rest") return allowGemini;
  return signedInSet.has(entry.provider);
}

/**
 * Pure deterministic resolver for the 3-mode CUA Motor Cortex picker:
 *  - `pinned`: honor user's explicit verified model if signed in (else fall back to `same_provider`).
 *  - `same_provider` (DEFAULT): stay strictly inside `chatProvider` (and `chatOpenCodeUpstream` for OpenCode);
 *    if that provider has no verified fast vision sidecar (e.g. ScreenControl Free / Cursor), return `send_to_chat`!
 *  - `fastest_across_accounts` (OPT-IN): pick the #1 globally benchmark-ranked verified vision sidecar
 *    across all providers signed in on the user's machine.
 */
export function resolveCuaMotorRoute(input: ResolveCuaMotorInput): ResolvedCuaMotorRoute {
  const signedInSet = new Set(input.signedInProviders.map(normalizeProvider).filter(Boolean));
  const chatProvider = normalizeProvider(input.chatProvider);
  const allowGemini = input.allowGeminiApiFallback === true;

  const toRoute = (entry: CuaMotorCatalogEntry, reason: string): ResolvedCuaMotorRoute =>
    entry.transport === "gemini-rest"
      ? { kind: "gemini_rest", entry, reason }
      : { kind: "sidecar", entry, reason };

  if (input.mode === "pinned" && input.pinnedCatalogId) {
    const pinned = CUA_VISION_HELPER_CATALOG.find((e) => e.id === input.pinnedCatalogId);
    if (pinned && isEntryAvailable(pinned, signedInSet, allowGemini || pinned.transport === "gemini-rest")) {
      return toRoute(pinned, `Pinned motor model: ${pinned.label}`);
    }
  }

  if (input.mode === "fastest_across_accounts") {
    const best = [...CUA_VISION_HELPER_CATALOG]
      .filter((e) => e.transport !== "gemini-rest" && isEntryAvailable(e, signedInSet, false))
      .sort((a, b) => a.globalRank - b.globalRank)[0];
    if (best) {
      return toRoute(best, `Fastest verified vision motor across signed-in accounts (${best.benchSummary})`);
    }
  }

  // Default: `same_provider` (also fallback when pinned model isn't signed in)
  if (chatProvider && signedInSet.has(chatProvider)) {
    const sameProviderBest = [...CUA_VISION_HELPER_CATALOG]
      .filter((e) => {
        if (e.provider !== chatProvider || e.transport === "gemini-rest") return false;
        if (chatProvider === "opencode" && input.chatOpenCodeUpstream) {
          return e.openCodeUpstream === input.chatOpenCodeUpstream;
        }
        return true;
      })
      .sort((a, b) => a.globalRank - b.globalRank)[0];
    if (sameProviderBest) {
      return toRoute(sameProviderBest, `Fastest verified ${chatProvider} vision helper (${sameProviderBest.benchSummary})`);
    }
  }

  if (allowGemini) {
    const gem = CUA_VISION_HELPER_CATALOG.find((e) => e.id === "gemini/gemini-3.8-flash");
    if (gem) return toRoute(gem, "Gemini API motor fallback (explicitly enabled)");
  }

  return {
    kind: "send_to_chat",
    reason: chatProvider
      ? `No warm vision sidecar designated for "${chatProvider}"; delegating to backing chat thread.`
      : "No signed-in vision sidecar available; delegating to backing chat thread.",
  };
}

/** List all verified motor options currently selectable in Settings / Lab for this machine. */
export function listAvailableCuaMotorOptions(
  signedInProviders: ReadonlyArray<string>,
  includeGeminiApi = false,
): CuaMotorCatalogEntry[] {
  const signedInSet = new Set(signedInProviders.map(normalizeProvider).filter(Boolean));
  return CUA_VISION_HELPER_CATALOG.filter((e) => isEntryAvailable(e, signedInSet, includeGeminiApi)).sort(
    (a, b) => a.globalRank - b.globalRank,
  );
}
