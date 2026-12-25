/** What a `(`, a `${` or a backtick opened, and the quote that goes on after it. */
type OpenGroup = { close: ")" | "}" | "`"; quote: string; at: number };

/** Deeper nesting is not a command that a person or an agent writes, and it would take long to read. */
const MAX_OPEN_GROUPS = 40;

/** A POSIX shell joins two lines at a backslash. */
export function withJoinedShellLines(command: string): string {
  return process.platform === "win32" ? command : command.replace(/(?<!\\)((?:\\\\)*)\\\n/gu, "$1");
}

/** Moves past the bodies of here-documents. Returns the place of the last line end. */
function markHereDocuments(command: string, marks: boolean[], from: number, documents: ReadonlyArray<string | null>): number {
  let at = from;
  for (const lastLine of documents) {
    let line: string | null = null;
    while (at < command.length && (lastLine === null || line !== lastLine)) {
      const next = command.indexOf("\n", at + 1);
      const to = next < 0 ? command.length : next;
      line = command.slice(at + 1, to).replace(/^\t+/u, "");
      marks.fill(true, at + 1, to);
      at = to;
    }
  }
  return at;
}

/** Marks what a POSIX shell reads as text. From a place that this function cannot read for certain, all is text. */
function markPosixText(command: string, marks: boolean[]): void {
  const open: OpenGroup[] = [];
  let quote = "";
  let braces = 0;
  let dollarAt = -1;
  /** The words that end the here-documents of this line. `null`: a word that is not plain. */
  let documents: Array<string | null> = [];
  const enter = (close: OpenGroup["close"], at: number) => {
    open.push({ close, quote, at });
    quote = "";
    if (close === "}") braces += 1;
  };
  for (let at = 0; at <= command.length; at += 1) {
    const char = command[at] ?? "";
    const next = command[at + 1] ?? "";
    const group = open.at(-1);
    if (quote !== "" || braces > 0) marks[at] = true;
    // A backtick ends the text of the backtick before it, also in quotes.
    if (open.length > MAX_OPEN_GROUPS || (char === "`" && quote !== "" && open.some(({ close }) => close === "`"))) return void marks.fill(true, at);
    if (quote === "'" || quote === "$'") {
      if (quote === "$'" && char === "\\") at += 1;
      else if (char === "'") quote = "";
    } else if (char === "\\") {
      // In backticks, a shell takes one level of escapes out first.
      if (open.some(({ close }) => close === "`")) return void marks.fill(true, at);
      at += 1;
      marks[Math.min(at, command.length)] = true;
    } else if (char === "$" && next === "$") {
      at += 1;
    } else if (char === "$" && next === "{") {
      enter("}", at);
      at += 1;
      marks[at] = true;
    } else if (char === "$" && next === "(") {
      enter(")", at);
      at += 1;
    } else if (char === "`" && group?.close === "`" && quote === "") {
      quote = group.quote;
      open.pop();
    } else if (char === "`") {
      enter("`", at);
    } else if (quote === "\"") {
      if (char === "\"") quote = "";
    } else if (char === "$") {
      dollarAt = at;
    } else if (char === "\"") {
      quote = char;
    } else if (char === "'") {
      // In `"${x:-'}"` it is a quote for some expansions only.
      if (open.some((outer) => outer.close === "}" && outer.quote !== "")) return void marks.fill(true, at);
      quote = dollarAt === at - 1 && at > 0 ? "$'" : char;
    } else if (group && char === group.close) {
      // `$(case x in a) …`: the first `)` does not close it.
      if (char === ")" && /\bcase\s/u.test(command.slice(group.at, at))) return void marks.fill(true, at);
      if (char === "}") braces -= 1;
      quote = group.quote;
      open.pop();
    } else if (braces > 0) {
      continue;
    } else if (char === "(") {
      enter(")", at);
    } else if (char === "#" && /^[\s;&|()]?$/u.test(command[at - 1] ?? "")) {
      const end = command.indexOf("\n", at);
      const to = end < 0 ? command.length : end;
      marks.fill(true, at + 1, to);
      at = to - 1;
    } else if (command.startsWith("<<<", at)) {
      at += 2;
    } else if (command.startsWith("<<", at)) {
      documents.push(/^<<-?[ \t]*(["']?)([\w.-]+)\1(?=[\s;&|<>()]|$)/u.exec(command.slice(at, at + 200))?.[2] ?? null);
      at += 1;
    } else if (char === "\n" && documents.length > 0) {
      const end = markHereDocuments(command, marks, at, documents);
      documents = [];
      // Read the last line end again: a command can follow it.
      at = end > at ? end - 1 : at;
    }
  }
}

/** The same for cmd and PowerShell, which nest less. */
function markWindowsText(command: string, marks: boolean[], quotes: string, escape: string): void {
  let quote = "";
  for (let at = 0; at <= command.length; at += 1) {
    const char = command[at] ?? "";
    if (quote !== "") marks[at] = true;
    if (char === escape && quote !== "'" && !(escape === "^" && quote !== "")) {
      at += 1;
      marks[Math.min(at, command.length)] = true;
    } else if (quote !== "") {
      if (char === quote) quote = "";
    } else if (char && quotes.includes(char)) {
      quote = char;
    }
  }
}

/**
 * For each character of a command line, whether the shell reads it as text and not as its own grammar: in quotes, after
 * an escape, in `${…}`, in a comment or in a here-document. The last item is the state at the end. On Windows the shell
 * can be Git Bash, cmd or PowerShell, so a character is text when one of them reads it so.
 */
export function shellTextMarks(command: string): boolean[] {
  const marks = new Array<boolean>(command.length + 1).fill(false);
  markPosixText(command, marks);
  if (process.platform === "win32") {
    markWindowsText(command, marks, "\"", "^");
    markWindowsText(command, marks, "\"'", "`");
  }
  return marks;
}
