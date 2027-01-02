/** A CLI reads file references from text. Keep whitespace inside one token. */
export function cliPathMention(path: string): string {
  if (!path.trim() || Array.from(path).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new Error("Invalid attachment path.");
  return /[\s"]/.test(path) ? `@"${path.replaceAll('"', '\\"')}"` : `@${path}`;
}

export function cliPromptWithFiles(text: string, paths: readonly string[]): string {
  return [text, ...paths.map((path) => /^https?:\/\//i.test(path) ? path : cliPathMention(path))].filter(Boolean).join("\n");
}
