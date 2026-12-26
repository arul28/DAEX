import {
  ChatsCircle,
  Check,
  Code,
  Compass,
  Database,
  FileText,
  Flask,
  GitBranch,
  Globe,
  MagnifyingGlass,
  Pause,
  ShieldCheck,
  Sparkle,
  Square,
  Terminal,
  X,
  type Icon,
} from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { toneText } from "../lanes/laneDesignTokens";
import { deriveSubagentCardName } from "../../../shared/chatSubagents";
import { isBotId, type BotId } from "../../../shared/types/bots";
import { normalizeBotLook } from "../../../shared/botRegistry";
import { useBot } from "../../state/botsStore";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import {
  CHAT_TOOL_TYPE_BY_PROVIDER,
  chatToolTypeForProvider,
  providerFromChatToolType,
  type KnownChatProvider,
} from "../../lib/sessions";
import { ToolLogo } from "../terminals/ToolLogos";
import type { ChatSubagentSnapshot } from "./chatExecutionSummary";
import type { SubagentDisplayStatus } from "./chatPaneSelfHeal";

export type ChatSubagentIdentityInput = {
  agentType?: string | null;
  description?: string | null;
  label?: string | null;
  agentId?: string | null;
  taskId: string;
};

/**
 * The Chat Info subagents row name: the same rule the inline transcript cards
 * use (`deriveSubagentCardName` — task description, then label, then agent
 * type, with Codex `/root/...` paths humanized and placeholders skipped), so
 * one agent reads the same in both places.
 */
export function chatSubagentDisplayName(snapshot: ChatSubagentIdentityInput): string {
  return deriveSubagentCardName(snapshot);
}

const AGENT_IDENTITY_COLORS = [
  "#e9a6a6", "#a6cfe9", "#b6e0aa", "#e6cba0", "#c8b0e6", "#eebfdc", "#9fe0d6", "#e0d79f",
];

export function chatSubagentColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return AGENT_IDENTITY_COLORS[hash % AGENT_IDENTITY_COLORS.length]!;
}

const SUBAGENT_ROLE_ICONS: ReadonlyArray<{ pattern: RegExp; Icon: Icon }> = [
  { pattern: /\b(?:explor\w*|research\w*|search\w*|find\w*|grep|investigat\w*|discover\w*|scan\w*)\b/i, Icon: MagnifyingGlass },
  { pattern: /\b(?:plan\w*|architect\w*|design\w*|spec|strateg\w*|roadmap)\b/i, Icon: Compass },
  { pattern: /\b(?:review\w*|audit\w*|secur\w*|guard\w*|quality|lint\w*|inspect\w*)\b/i, Icon: ShieldCheck },
  { pattern: /\b(?:test\w*|qa|verif\w*|check\w*|perf|bench\w*|probe|eval\w*)\b/i, Icon: Flask },
  { pattern: /\b(?:bash|shell|terminal|cmd|exec\w*|cli)\b/i, Icon: Terminal },
  { pattern: /\b(?:browser|web|crawl\w*|scrap\w*|fetch\w*|http|site)\b/i, Icon: Globe },
  { pattern: /\b(?:db|database|sql|schema|migrat\w*|data|analytics)\b/i, Icon: Database },
  { pattern: /\b(?:git|pr|merge|branch|ship|release|deploy\w*)\b/i, Icon: GitBranch },
  { pattern: /\b(?:doc|docs|guide|readme|writ\w*|summar\w*|note\w*)\b/i, Icon: FileText },
  { pattern: /\b(?:code\w*|edit\w*|implement\w*|fix\w*|build\w*|dev|refactor\w*|engineer\w*|debug\w*)\b/i, Icon: Code },
];

const GENERIC_AGENT_TYPES = new Set([
  "default",
  "subagent",
  "agent",
  "worker",
  "general",
  "general-purpose",
  "general_purpose",
  "chat",
  "self",
  "claude",
  "codex",
  "cursor",
  "droid",
  "opencode",
  "pi",
  "muse",
  "qwen",
  "kimi",
  "grok",
  "copilot",
  "devin",
  "antigravity",
  "gemini",
]);

/** Pick a crisp Phosphor role glyph for a role-typed native subagent, or null for generic/provider names. */
export function subagentRoleIcon(agentType?: string | null): Icon | null {
  const raw = agentType?.trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase().replace(/^.*[/\\:]/, "");
  if (!normalized || GENERIC_AGENT_TYPES.has(normalized)) return null;
  // Normalize underscores/hyphens so names like `code_reviewer` or `repo-explorer` match word boundaries.
  const words = normalized.replace(/[_-]+/g, " ");
  for (const entry of SUBAGENT_ROLE_ICONS) {
    if (entry.pattern.test(words)) return entry.Icon;
  }
  return null;
}

/**
 * Resolve a provider string (or chat/CLI tool type like `"claude-chat"`,
 * `"cursor-cli"`, `"codex-orchestrated"`) to a known provider with a real logo.
 * Returns `null` for custom or unknown providers so callers never fall back to
 * `chatToolTypeForProvider`'s `"opencode-chat"` default and draw the wrong logo.
 */
export function resolveKnownSubagentProvider(provider?: string | null): KnownChatProvider | null {
  const raw = provider?.trim().toLowerCase();
  if (!raw) return null;
  if (Object.hasOwn(CHAT_TOOL_TYPE_BY_PROVIDER, raw)) {
    return raw as KnownChatProvider;
  }
  const fromTool = providerFromChatToolType(raw);
  if (fromTool && Object.hasOwn(CHAT_TOOL_TYPE_BY_PROVIDER, fromTool)) {
    return fromTool as KnownChatProvider;
  }
  const base = raw.replace(/-(?:cli|chat|orchestrated)$/, "");
  if (base && Object.hasOwn(CHAT_TOOL_TYPE_BY_PROVIDER, base)) {
    return base as KnownChatProvider;
  }
  return null;
}

/**
 * Whether `ChatSubagentGlyph` renders the provider logo as its main mark (so a
 * card does not draw the provider logo a second time on line 2).
 */
export function subagentGlyphShowsProvider(opts: {
  id: string;
  provider?: string | null;
  agentType?: string | null;
  botId?: string | null;
  spawnedChat?: boolean;
}): boolean {
  if (resolveSubagentBotId(opts.botId, opts.id)) return false;
  if (!opts.spawnedChat && subagentRoleIcon(opts.agentType)) return false;
  return resolveKnownSubagentProvider(opts.provider) !== null;
}

function resolveSubagentBotId(botId?: string | null, id?: string | null): BotId | null {
  const explicit = botId?.trim();
  if (explicit && isBotId(explicit)) return explicit;
  const fromId = id?.trim();
  if (fromId && isBotId(fromId)) return fromId;
  return null;
}

function ScoutGlyphFace({ botId, size, dimmed }: { botId: BotId; size: number; dimmed: boolean }) {
  const bot = useBot(botId);
  return (
    <BotAvatar
      look={bot?.look ?? normalizeBotLook(null, botId)}
      size={size}
      className={cn("shrink-0", dimmed && "opacity-65")}
    />
  );
}

export function ChatSubagentGlyph({
  id,
  color,
  status,
  size = 18,
  needsYou = false,
  emphasis = false,
  provider,
  agentType,
  botId,
  spawnedChat = false,
  animateSpawn = false,
}: {
  id: string;
  color: string;
  // When omitted, renders the plain mark: no spinner ring, no
  // completed/failed corner badge, no dimming. Used for compact lineage cues
  // (e.g. the Work sidebar card) where only the identity mark matters.
  status?: ChatSubagentSnapshot["status"] | SubagentDisplayStatus;
  /** Overall glyph size in px (wrapper). Defaults to 18. */
  size?: number;
  /** Waiting on the user: a still amber ring replaces the running spinner. */
  needsYou?: boolean;
  /**
   * The glyph is the row's only status mark (the actions pane): a bolder,
   * faster running ring and larger check / x badges.
   */
  emphasis?: boolean;
  /** Provider running this agent: shown as the main mark for spawned chats & general agents. */
  provider?: string | null;
  /** Native subagent role (Explore, Plan, Code Review, etc.): shown as a crisp Phosphor glyph. */
  agentType?: string | null;
  /** When this agent is a DAEX Scout, renders its animal avatar. */
  botId?: string | null;
  /** True for spawned DAEX chats so provider mark takes precedence over agentType. */
  spawnedChat?: boolean;
  /** One-shot subtle halo ripple when a running card first mounts. */
  animateSpawn?: boolean;
}) {
  const ink = toneText(color);
  const isRunning = status === "running";
  const dimmed = status === "completed" || status === "stopped" || status === "standby" || status === "paused" || status === "last_seen_running";
  const resolvedBotId = resolveSubagentBotId(botId, id);
  const RoleIcon = !resolvedBotId && !spawnedChat ? subagentRoleIcon(agentType) : null;
  const knownProvider = resolveKnownSubagentProvider(provider);
  const showProvider = !resolvedBotId && !RoleIcon && knownProvider !== null;
  const innerIconSize = Math.max(8, Math.round(size * (showProvider ? 0.62 : 0.56)));
  const badgeBoxSize = size >= 22 ? (status === "failed" ? 13 : 12) : emphasis ? 11 : 9;
  const badgeIconSize = size >= 22 ? (status === "failed" ? 8 : 7) : emphasis ? 7 : 6;

  return (
    <span
      className="relative flex shrink-0 items-center justify-center"
      style={{ height: size, width: size }}
    >
      {animateSpawn && isRunning ? (
        <span
          aria-hidden
          className="ade-subagent-spawn-ring pointer-events-none absolute -inset-[2px] rounded-full border"
          style={{ borderColor: ink }}
        />
      ) : null}
      {needsYou ? (
        <span
          aria-hidden
          className="absolute -inset-[2px] rounded-full border border-amber-300/80"
        />
      ) : isRunning ? (
        // Transform-only spin (compositor), off under reduced motion.
        <span
          aria-hidden
          className={cn(
            "absolute -inset-[2px] rounded-full motion-safe:animate-spin",
            emphasis || size >= 22
              ? "border-[1.5px] [animation-duration:2.2s]"
              : "border [animation-duration:3.6s]",
          )}
          style={{
            borderColor: "transparent",
            borderTopColor: ink,
            borderRightColor: `color-mix(in srgb, ${ink} 42%, transparent)`,
            opacity: emphasis ? 0.9 : 0.8,
          }}
        />
      ) : null}
      {resolvedBotId ? (
        <ScoutGlyphFace botId={resolvedBotId} size={size} dimmed={dimmed} />
      ) : (
        <span
          aria-hidden
          className={cn(
            "flex h-full w-full items-center justify-center rounded-full",
            dimmed && "opacity-60",
          )}
          style={showProvider
            ? {
              backgroundColor: "color-mix(in srgb, var(--color-fg, #ffffff) 6%, transparent)",
              boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--color-fg, #ffffff) 8%, transparent)",
            }
            : {
              backgroundColor: `color-mix(in srgb, ${color} 15%, transparent)`,
              boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 22%, transparent)`,
            }}
        >
          {showProvider && knownProvider ? (
            <ToolLogo
              toolType={chatToolTypeForProvider(knownProvider)}
              size={innerIconSize}
              appearance="provider-mark"
              className="block shrink-0"
            />
          ) : RoleIcon ? (
            <RoleIcon size={innerIconSize} weight="bold" style={{ color: ink }} />
          ) : spawnedChat ? (
            <ChatsCircle size={innerIconSize} weight="bold" style={{ color: ink }} />
          ) : (
            <Sparkle size={innerIconSize} weight="fill" style={{ color: ink }} />
          )}
        </span>
      )}
      {status === "completed" ? (
        <span
          aria-hidden
          style={{ width: badgeBoxSize, height: badgeBoxSize }}
          className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-emerald-500 text-white ring-[1.5px] ring-[color:var(--color-bg,#0c0b10)]"
        >
          <Check size={badgeIconSize} weight="bold" />
        </span>
      ) : null}
      {status === "failed" ? (
        <span
          aria-hidden
          style={{ width: badgeBoxSize, height: badgeBoxSize }}
          className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-rose-500 text-white ring-[1.5px] ring-[color:var(--color-bg,#0c0b10)]"
        >
          <X size={badgeIconSize} weight="bold" />
        </span>
      ) : null}
      {status === "stopped" ? (
        <span
          aria-hidden
          style={{ width: badgeBoxSize, height: badgeBoxSize }}
          className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-zinc-500 text-white ring-[1.5px] ring-[color:var(--color-bg,#0c0b10)]"
        >
          <Square size={Math.max(5, badgeIconSize - 1)} weight="fill" />
        </span>
      ) : null}
      {status === "paused" ? (
        <span
          aria-hidden
          style={{ width: badgeBoxSize, height: badgeBoxSize }}
          className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center rounded-full bg-amber-500/90 text-white ring-[1.5px] ring-[color:var(--color-bg,#0c0b10)]"
        >
          <Pause size={Math.max(5, badgeIconSize - 1)} weight="fill" />
        </span>
      ) : null}
    </span>
  );
}
