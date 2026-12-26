/**
 * The colors of a model provider inside OpenCode (OpenAI, DigitalOcean,
 * GitLab...), so its sign-in sheet wears its maker's look like the sheets of
 * the agents themselves (`providerBrand`).
 *
 * A maker that is also an agent here keeps that agent's brand. Any other one
 * is its color and its mark: the mark stands on a banner of that color, and
 * the same mark, large and faint, is the banner's art. A maker with no mark
 * we know stands as its initial, on the theme's accent.
 */
import type { CSSProperties, ReactNode } from "react";
import { OpenCode } from "../../../../lib/lobeIcons";
import { lobeProviderIconSrc } from "../../../../lib/lobeProviderIconSrc";
import { GitLabMark, InkMark } from "../../../shared/ProviderLogos";
import { THEME_ACCENT, providerBrand, type ProviderBrand } from "../providerBrand";

export type OpenCodeProviderBrand = ProviderBrand & {
  /** The mark again, for the banner's art. Null when the brand has art of its own. */
  artMark: ((size: number) => ReactNode) | null;
};

/** Makers that already have a brand here, under another id. */
const AGENT_BRANDS: Record<string, string> = {
  opencode: "opencode",
  "opencode-go": "opencode",
  "github-copilot": "copilot",
  "github-copilot-enterprise": "copilot",
  xai: "grok",
  anthropic: "claude",
  moonshotai: "kimi",
  "moonshotai-cn": "kimi",
  "kimi-for-coding": "kimi",
  alibaba: "qwen",
  "alibaba-cn": "qwen",
};

/** Each maker's own color. */
const TINTS: Record<string, string> = {
  openai: "#10A37F",
  digitalocean: "#0080FF",
  gitlab: "#FC6D26",
  "gitlab-duo": "#FC6D26",
  "snowflake-cortex": "#29B5E8",
  snowflake: "#29B5E8",
  poe: "#6C4DF2",
  google: "#4285F4",
  "google-vertex": "#4285F4",
  "google-vertex-anthropic": "#4285F4",
  "google-ai-plan": "#4285F4",
  "amazon-bedrock": "#1E9C86",
  azure: "#0078D4",
  "azure-cognitive-services": "#0078D4",
  "cloudflare-ai-gateway": "#F38020",
  "cloudflare-workers-ai": "#F38020",
  openrouter: "#6566F1",
  groq: "#F55036",
  mistral: "#FA520F",
  deepseek: "#4D6BFE",
  cerebras: "#F15A29",
  togetherai: "#0F6FFF",
  fireworks: "#5F2BE0",
  "fireworks-ai": "#5F2BE0",
  perplexity: "#20808D",
  cohere: "#4C7A5E",
  huggingface: "#E8A300",
  nvidia: "#76B900",
  minimax: "#E8415C",
  deepinfra: "#3C6DF0",
  venice: "#C2573A",
};

/** Marks LobeHub files under another name than OpenCode's id. */
const MARK_IDS: Record<string, string> = {
  "google-ai-plan": "google",
  "azure-cognitive-services": "azure",
  "fireworks-ai": "fireworks",
};

function ownMark(providerId: string): ((size: number) => ReactNode) | null {
  if (providerId === "gitlab" || providerId === "gitlab-duo") return (size) => <GitLabMark size={size} />;
  const src = lobeProviderIconSrc(MARK_IDS[providerId] ?? providerId);
  return src ? (size) => <InkMark src={src} size={size} /> : null;
}

/** The first letter as a mark, for a maker with no logo here. */
function initialMark(name: string): (size: number) => ReactNode {
  const letter = (name.trim().charAt(0) || "?").toUpperCase();
  return (size) => (
    <span
      aria-hidden
      style={{ display: "grid", placeItems: "center", width: size, height: size, fontSize: size * 0.94, fontWeight: 760, lineHeight: 1, letterSpacing: "-0.04em" }}
    >
      {letter}
    </span>
  );
}

function tintBanner(tint: string): CSSProperties {
  return {
    background: [
      `radial-gradient(75% 170% at 96% -20%, color-mix(in oklab, ${tint} 62%, white), transparent 58%)`,
      `radial-gradient(60% 160% at 0% 130%, color-mix(in oklab, ${tint} 55%, black), transparent 70%)`,
      `linear-gradient(100deg, color-mix(in oklab, ${tint} 58%, black), color-mix(in oklab, ${tint} 82%, black) 58%, ${tint})`,
    ].join(", "),
  };
}

export function openCodeProviderBrand(providerId: string, providerName: string): OpenCodeProviderBrand {
  const agent = AGENT_BRANDS[providerId];
  if (agent) {
    const brand = providerBrand(agent);
    // OpenCode's wordmark sits where these longer titles end; its mark does not.
    if (agent === "opencode") return { ...brand, bannerArt: undefined, artMark: (size) => <OpenCode size={size} /> };
    return { ...brand, artMark: null };
  }
  const tint = TINTS[providerId] ?? THEME_ACCENT;
  const mark = ownMark(providerId) ?? initialMark(providerName);
  return {
    accent: tint,
    banner: tintBanner(tint),
    softShade: true,
    logo: { kind: "solid", mark, face: "#FFFFFF", side: `color-mix(in oklab, ${tint} 42%, black)` },
    artMark: mark,
  };
}
