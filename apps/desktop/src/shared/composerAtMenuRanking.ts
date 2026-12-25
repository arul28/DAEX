// The name and folder a file row shows and ranks by in the composer's `@` menu.

export function composerAtFileRankFields(path: string): { title: string; subtitle: string } {
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (separator < 0) return { title: path, subtitle: "" };
  return { title: path.slice(separator + 1), subtitle: path.slice(0, separator + 1) };
}
