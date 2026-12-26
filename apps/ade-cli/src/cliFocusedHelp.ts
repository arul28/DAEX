/**
 * The part of a command's help page about one subcommand: its example lines
 * (a prefix counts, so `resolve` finds `resolve-thread`) and the paragraphs
 * that name it, then how to print the whole page. Null when the page names no
 * such subcommand, so the caller prints the page.
 */
export function focusedSubcommandHelp(page: string, command: string, subcommand: string): string | null {
  const wanted = subcommand.trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]*$/.test(wanted)) return null;
  const example = /^(\s*)\$ (?:.*\| )?daex\s+(.+)$/;
  const verbOf = (line: string): string | null => {
    const typed = example.exec(line)?.[2];
    if (!typed?.startsWith(`${command} `)) return null;
    return /^[a-z][a-z0-9-]*/.exec(typed.slice(command.length).trimStart())?.[0] ?? null;
  };
  const paragraphs = page.split(/\n[ \t]*\n/).map((paragraph) => paragraph.split("\n"));
  const verbs = new Set(paragraphs.flat().map(verbOf).filter((verb): verb is string => verb != null));
  const exact = verbs.has(wanted);
  const matched = new Set([...verbs].filter((verb) => verb === wanted || verb.startsWith(exact ? `${wanted}-` : wanted)));
  if (matched.size === 0) return null;
  const examples: string[] = [];
  const notes: string[] = [];
  const names = [...matched].join("|");
  const mentions = new RegExp(`(?:\\b${command} (?:${names})|["'](?:${names})["'])(?![\\w-])`);
  const opens = new RegExp(`^\\s*(?:(?:${names})\\b(?!-)|[^.]*\\((?:${names})\\b[^)]*\\):)`, "i");
  for (const lines of paragraphs) {
    let indent: number | null = null;
    let hasExample = false;
    for (const line of lines) {
      const typed = /^(\s*)\$ /.exec(line);
      if (typed) {
        hasExample = true;
        const verb = verbOf(line);
        indent = verb != null && matched.has(verb) ? typed[1]!.length : null;
      }
      // An example's own notes are indented past it.
      if (indent != null && (typed || /^\s*/.exec(line)![0].length > indent)) examples.push(line);
      else indent = null;
    }
    const text = lines.join("\n");
    if (!hasExample && (mentions.test(text) || opens.test(text))) notes.push(text.trimEnd());
  }
  return [
    `  daex ${command} ${exact ? wanted : [...matched].join(", ")}`,
    examples.join("\n"),
    ...notes,
    `  Every ${command} command: daex help ${command}`,
  ].join("\n\n") + "\n";
}
