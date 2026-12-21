import type { ModelDescriptor } from "../../../shared/modelRegistry";
import {
  buildSessionIntelligenceModelCandidates,
  hasModelControlMarkup,
  isNamingMetaReply,
} from "../chat/sessionNaming";

/**
 * Automatic project naming from an opening prompt (Home prompt box when 0 projects).
 *
 * Uses `sessionNaming.ts`'s provider-group candidate ladder (`buildSessionIntelligenceModelCandidates`),
 * with a deterministic sanitized fallback when Free Models have no helper route
 * or when a naming model call fails or times out.
 */

export const PROJECT_NAMING_SYSTEM_PROMPT = `You name a brand-new software project from the user's opening prompt.
Return ONLY a short lowercase kebab-case repository name (2 to 4 words, letters, digits, hyphens).
- Reflect the app, tool, or project being built (e.g. "habit-tracker", "invoice-cli", "recipe-vault").
- No quotes, no explanations, no punctuation other than hyphens, no markdown, no prefixes like "new-" or "project-".`;

const MAX_PROJECT_NAME_CHARS = 48;
const STOP_WORDS = new Set([
  "a", "an", "and", "app", "application", "build", "can", "code", "create", "for",
  "from", "help", "i", "in", "into", "is", "it", "let", "lets", "make", "me", "my",
  "new", "of", "on", "or", "please", "project", "simple", "small", "some", "start",
  "that", "the", "this", "to", "want", "we", "with", "would", "you",
]);

/** Sanitize any candidate string into a valid, clean kebab-case project folder / repo name. */
export function sanitizeProjectNameSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!trimmed || hasModelControlMarkup(trimmed) || isNamingMetaReply(trimmed)) return null;
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? "";
  const slug = firstLine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, MAX_PROJECT_NAME_CHARS)
    .replace(/-+$/g, "");
  if (!slug || slug.startsWith(".") || slug === "untitled" || slug === "project" || slug === "new-project") {
    return null;
  }
  return slug;
}

/**
 * Deterministic fallback project name from the user's opening prompt when no
 * helper model route is available (e.g. Free Models) or the helper call fails.
 */
export function deriveDeterministicProjectName(prompt: string | null | undefined): string {
  const raw = typeof prompt === "string" ? prompt : "";
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[^A-Za-z0-9\s-]/g, " ");
  const words = cleaned
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/^-+|-+$/g, ""))
    .filter((word) => word.length >= 2 && /[a-z]/.test(word));

  const meaningful = words.filter((word) => !STOP_WORDS.has(word));
  const chosen = (meaningful.length >= 2 ? meaningful : words).slice(0, 4);
  const candidate = sanitizeProjectNameSlug(chosen.join("-"));
  return candidate ?? "new-project";
}

export type ResolveProjectNameArgs = {
  prompt: string;
  availableModels?: ModelDescriptor[];
  provider?: string | null;
  sessionModelId?: string | null;
  sessionModel?: string | null;
  /** Optional one-shot helper model invoker. When omitted or failing, falls back deterministically. */
  generateWithModel?: (args: {
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
  }) => Promise<string | null>;
};

export type ResolvedProjectName = {
  name: string;
  source: "model" | "fallback";
  modelId: string | null;
};

/**
 * Resolve a clean project name from an opening prompt using `sessionNaming.ts`
 * provider-group candidates, falling back deterministically whenever Free Models
 * have no helper route or model calls fail.
 */
export async function resolveProjectNameFromPrompt(
  args: ResolveProjectNameArgs,
): Promise<ResolvedProjectName> {
  const prompt = (args.prompt ?? "").trim();
  const fallback = deriveDeterministicProjectName(prompt);
  if (!prompt || !args.generateWithModel) {
    return { name: fallback, source: "fallback", modelId: null };
  }

  const candidates = buildSessionIntelligenceModelCandidates({
    availableModels: args.availableModels ?? [],
    provider: args.provider,
    sessionModelId: args.sessionModelId,
    sessionModel: args.sessionModel,
  });

  if (candidates.length === 0) {
    return { name: fallback, source: "fallback", modelId: null };
  }

  const boundedPrompt = prompt.slice(0, 1_500);
  for (const modelId of candidates) {
    try {
      const reply = await args.generateWithModel({
        modelId,
        systemPrompt: PROJECT_NAMING_SYSTEM_PROMPT,
        userPrompt: boundedPrompt,
      });
      if (!reply || isNamingMetaReply(reply, prompt)) continue;
      const sanitized = sanitizeProjectNameSlug(reply);
      if (sanitized) {
        return { name: sanitized, source: "model", modelId };
      }
    } catch {
      // Try next candidate; fall back deterministically if all fail.
    }
  }

  return { name: fallback, source: "fallback", modelId: null };
}
