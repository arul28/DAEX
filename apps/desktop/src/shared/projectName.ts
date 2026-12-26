const MAX_PROJECT_NAME_CHARS = 48;
const STOP_WORDS = new Set([
  "a", "an", "and", "app", "application", "build", "can", "code", "create", "for",
  "from", "help", "i", "in", "into", "is", "it", "let", "lets", "make", "me", "my",
  "new", "of", "on", "or", "please", "project", "simple", "small", "some", "start",
  "that", "the", "this", "to", "want", "we", "with", "would", "you",
]);

/** Sanitize any candidate string into a valid, clean kebab-case project folder / repo name. */
function sanitizeProjectNameSlug(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!trimmed) return null;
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

export type ResolvedProjectName = {
  name: string;
  source: "model" | "fallback";
  modelId: string | null;
};
