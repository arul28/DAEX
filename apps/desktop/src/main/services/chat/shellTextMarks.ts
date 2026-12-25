/**
 * What a `(`, a `${` or a backtick opened, and the quote that goes on after it. `isText`: `${…}` and the words of an
 * array, `a=(…)`. `isCaptured`: `$(…)`, `<(…)` and backticks, whose output another command gets.
 */
type OpenGroup = { close: ")" | "}" | "`"; quote: string; at: number; isText: boolean; isCaptured: boolean };

/** For each character. The last item of each list is the state at the end. */
export type ShellTextMarks = { text: boolean[]; captured: boolean[] };

/** Deeper nesting is not a command that a person or an agent writes, and it would take long to read. */
const MAX_OPEN_GROUPS = 40;

/** A POSIX shell joins two lines at a backslash. */
export function withJoinedShellLines(command: string): string {
  return process.platform === "win32" ? command : command.replace(/(?<!\\)((?:\\\\)*)\\\n/gu, "$1");
}

/** A line of this length is not one that starts a script (`cat > run.sh <<'EOF'`). */
const MAX_SCRIPT_START = 1_000;
/** Scripts in scripts: `bash <<'A'` with `bash <<'B'` in it. */
const MAX_SCRIPT_DEPTH = 3;

/**
 * A here-document that starts on this line. `lastLine` is null when its word is not plain. `isLiteral`: that word is in
 * quotes, so the shell expands nothing in the lines. `goesTo`: a command in the lines runs in a shell, runs not at all
 * in a file, and can be an argument for each other program (`xargs rm <<E`).
 */
type HereDocument = { lastLine: string | null; dropsTabs: boolean; isLiteral: boolean; goesTo: "file" | "shell" | "program" };

function readHereDocument(command: string, at: number): HereDocument {
  const word = /^<<(-?)[ \t]*(["']?)([\w.-]+)\2(?=[\s;&|<>()]|$)/u.exec(command.slice(at, at + 200));
  const before = at > MAX_SCRIPT_START ? `(${command.slice(at - MAX_SCRIPT_START, at)}` : command.slice(0, at);
  const after = /^[^\n]*/u.exec(command.slice(at + 2, at + 2 + MAX_SCRIPT_START))?.[0] ?? "";
  const program = /(?:^|[;&|\n])[ \t]*(cat|tee|bash|sh|zsh)[ \t]([^;&|()`\n]*)$/u.exec(before);
  const isPiped = after.length >= MAX_SCRIPT_START || /(?<!\|)\|(?!\|)/u.test(after);
  const writesFile = program?.[1] === "tee" || (program?.[1] === "cat" && `${program[2]}${after}`.includes(">"));
  return {
    lastLine: word?.[3] ?? null,
    dropsTabs: word?.[1] === "-",
    isLiteral: Boolean(word?.[2]),
    goesTo: !program || isPiped ? "program" : writesFile ? "file" : /sh$/u.test(program[1] ?? "") ? "shell" : "program",
  };
}

/** Moves past the bodies of here-documents. Returns the place of the last line end. */
function markHereDocuments(command: string, marks: ShellTextMarks, from: number, documents: readonly HereDocument[], depth: number): number {
  let at = from;
  for (const { lastLine, dropsTabs, isLiteral, goesTo } of documents) {
    const start = at + 1;
    let bodyEnd = start;
    let line: string | null = null;
    while (at < command.length && (lastLine === null || line !== lastLine)) {
      const next = command.indexOf("\n", at + 1);
      const to = next < 0 ? command.length : next;
      line = command.slice(at + 1, to);
      if (dropsTabs) line = line.replace(/^\t+/u, "");
      bodyEnd = at + 1;
      at = to;
    }
    marks.text.fill(true, start, at);
    marks.captured.fill(true, start, at);
    if (goesTo === "program" || line !== lastLine || depth >= MAX_SCRIPT_DEPTH) continue;
    const lines = command.slice(start, bodyEnd);
    if (!isLiteral && (goesTo === "shell" || /`|\$\(/u.test(lines))) continue;
    if (goesTo === "file") {
      marks.text.fill(false, start, bodyEnd);
      marks.captured.fill(false, start, bodyEnd);
      continue;
    }
    const body = readPosixText(lines, depth + 1);
    for (let index = start; index < bodyEnd; index += 1) {
      marks.text[index] = body.text[index - start] ?? true;
      marks.captured[index] = body.captured[index - start] ?? true;
    }
  }
  return at;
}

/** Marks what a POSIX shell reads as text. From a place that this function cannot read for certain, all is text. */
function readPosixText(command: string, depth = 0): ShellTextMarks {
  // `xargs` runs text as a part of a command, wherever the text comes from.
  const hasXargs = /\bxargs\b/u.test(command);
  const marks: ShellTextMarks = {
    text: new Array<boolean>(command.length + 1).fill(false),
    captured: new Array<boolean>(command.length + 1).fill(false),
  };
  const open: OpenGroup[] = [];
  let quote = "";
  let dollarAt = -1;
  let documents: HereDocument[] = [];
  const enter = (close: OpenGroup["close"], at: number, kind: { isText?: boolean; isCaptured?: boolean }) => {
    const outer = open.at(-1);
    open.push({ close, quote, at, isText: kind.isText === true || outer?.isText === true, isCaptured: kind.isCaptured === true || outer?.isCaptured === true });
    quote = "";
  };
  const restIsUnknown = (at: number): ShellTextMarks => {
    marks.text.fill(true, at);
    marks.captured.fill(true, at);
    return marks;
  };
  for (let at = 0; at <= command.length; at += 1) {
    const char = command[at] ?? "";
    const next = command[at + 1] ?? "";
    const group = open.at(-1);
    const isText = quote !== "" || group?.isText === true;
    if (isText) marks.text[at] = true;
    if (group?.isCaptured) marks.captured[at] = true;
    // A backtick ends the text of the backtick before it, also in quotes.
    if (open.length > MAX_OPEN_GROUPS || (char === "`" && quote !== "" && open.some(({ close }) => close === "`"))) return restIsUnknown(at);
    if (quote === "'" || quote === "$'") {
      if (quote === "$'" && char === "\\") at += 1;
      else if (char === "'") quote = "";
    } else if (char === "\\") {
      // In backticks, a shell takes one level of escapes out first.
      if (open.some(({ close }) => close === "`")) return restIsUnknown(at);
      at += 1;
      marks.text[Math.min(at, command.length)] = true;
    } else if (char === "$" && next === "$") {
      at += 1;
    } else if (char === "$" && next === "{") {
      enter("}", at, { isText: true });
      at += 1;
      marks.text[at] = true;
    } else if (char === "$" && next === "(") {
      enter(")", at, { isCaptured: true });
      at += 1;
    } else if (char === "`" && group?.close === "`" && quote === "") {
      quote = group.quote;
      open.pop();
    } else if (char === "`") {
      enter("`", at, { isCaptured: true });
    } else if (quote === "\"") {
      if (char === "\"") quote = "";
    } else if (char === "$") {
      dollarAt = at;
    } else if (char === "\"") {
      quote = char;
    } else if (char === "'") {
      // In `"${x:-'}"` it is a quote for some expansions only.
      if (open.some((outer) => outer.close === "}" && outer.quote !== "")) return restIsUnknown(at);
      quote = dollarAt === at - 1 && at > 0 ? "$'" : char;
    } else if (group && char === group.close) {
      // `$(case x in a) …`: the first `)` does not close it.
      if (char === ")" && /\bcase\s/u.test(command.slice(group.at, at))) return restIsUnknown(at);
      quote = group.quote;
      open.pop();
    } else if (isText) {
      continue;
    } else if (char === "(") {
      const before = command[at - 1] ?? "";
      enter(")", at, { isText: before === "=", isCaptured: /[<>]/u.test(before) });
    } else if (char === "#" && /^[\s;&|()]?$/u.test(command[at - 1] ?? "")) {
      const end = command.indexOf("\n", at);
      const to = end < 0 ? command.length : end;
      marks.text.fill(true, at + 1, to);
      at = to - 1;
    } else if (command.startsWith("<<<", at)) {
      at += 2;
    } else if (command.startsWith("<<", at)) {
      documents.push(readHereDocument(command, at));
      at += 1;
    } else if (char === "\n" && documents.length > 0) {
      const end = markHereDocuments(command, marks, at, documents, hasXargs ? MAX_SCRIPT_DEPTH : depth);
      documents = [];
      // Read the last line end again: a command can follow it.
      at = end > at ? end - 1 : at;
    }
  }
  return marks;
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
 * Whether a shell reads each character of a command line as text and not as its own grammar: in quotes, after an escape,
 * in `${…}`, in an array, in a comment or in a here-document. On Windows the shell can be Git Bash, cmd or PowerShell, so
 * a character is text when one of them reads it so.
 */
export function shellTextMarks(command: string): ShellTextMarks {
  const marks = readPosixText(command);
  if (process.platform === "win32") {
    markWindowsText(command, marks.text, "\"", "^");
    markWindowsText(command, marks.text, "\"'", "`");
  }
  return marks;
}
