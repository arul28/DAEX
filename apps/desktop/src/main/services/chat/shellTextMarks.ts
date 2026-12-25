/**
 * What a `(`, a `${` or a backtick opened, and the quote that goes on after it. `isText`: `${…}` and the words of an
 * array, `a=(…)`. `isCaptured`: `$(…)`, `<(…)` and backticks, whose output another command gets.
 */
type OpenGroup = {
  close: ")" | "}" | "`";
  quote: string;
  at: number;
  isText: boolean;
  isCaptured: boolean;
  /** The word that a `$(…)` or backticks are a part of: `"$(pwd)/dist"` is one word. */
  word: ShellWord | null;
  /** The lines that a `cat <<E` in it prints. They are a part of that word. */
  printed: string;
};

/** For each character. The last item of each list is the state at the end. */
export type ShellTextMarks = { text: boolean[]; captured: boolean[] };

/**
 * An operator, or a word as the shell gives it to a program: whole, without its quotes and escapes. `$()` stands for the
 * output of a command, whose own words come after this word.
 */
export type ShellWord = { text: string; begin: number; end: number; isOperator: boolean };

/** `command` has the lines joined that its shell joins. The marks and the places of the words are in that text. */
export type ShellText = ShellTextMarks & { command: string; words: ShellWord[] };

/** `files`: the lines that `cat > run.sh <<E` writes. They are no text here, but only another shell can run them. */
export type ExecutableText = ShellText & { files: Array<{ begin: number; end: number }> };

/** `isWhole`: DAEX read it to the end, and nothing in it by guess. */
type PosixText = ExecutableText & { isWhole: boolean };

/** Deeper nesting is not a command that a person or an agent writes, and it would take long to read. */
const MAX_OPEN_GROUPS = 40;

/** Takes every backslash at a line end out, also where a shell keeps it (`# x\`). `readShellText` joins as the shell does. */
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
 * in a file, and can be an argument for each other program (`xargs rm <<E`). `isPrinted`: `cat` prints only them.
 */
type HereDocument = { lastLine: string | null; dropsTabs: boolean; isLiteral: boolean; isPrinted: boolean; goesTo: "file" | "shell" | "program" };

function readHereDocument(command: string, at: number): HereDocument {
  const word = /^<<(-?)[ \t]*(["']?)([\w.-]+)\2(?=[\s;&|<>()]|$)/u.exec(command.slice(at, at + 200));
  const before = at > MAX_SCRIPT_START ? `(${command.slice(at - MAX_SCRIPT_START, at)}` : command.slice(0, at);
  const after = /^(?:\\\n|[^\n])*/u.exec(command.slice(at + 2, at + 2 + MAX_SCRIPT_START))?.[0] ?? "";
  // Not `tee`: it prints the lines too, so they can go on to any program.
  const program = /(?:^|[;&|\n])[ \t]*(cat|bash|sh|zsh)[ \t]([^;&|()`\n]*)$/u.exec(before);
  const isAlone = /(?:^|[;&|\n]|\$\()[ \t]*cat[ \t]+(?:-[ \t]*)?$/u.test(before) && !/[<>]/u.test(after.slice(Math.max(0, (word?.[0].length ?? 0) - 2)));
  const isPiped = after.length >= MAX_SCRIPT_START || /(?<!\|)\|(?!\|)/u.test(after);
  // The words of `cat` itself: in `cat <<E; : > f` and `cat <<E 2> f` it prints the lines.
  const own = `${program?.[2] ?? ""} ${/^[^;&|]*/u.exec(after)?.[0] ?? ""}`;
  const writesFile = program?.[1] === "cat" && /(?<![\w&<>])1?>>?(?![>&|(])/u.test(own) && !own.includes("/dev/");
  return {
    lastLine: word?.[3] ?? null,
    dropsTabs: word?.[1] === "-",
    isLiteral: Boolean(word?.[2]),
    isPrinted: isAlone && !isPiped,
    goesTo: !program || isPiped ? "program" : writesFile ? "file" : /sh$/u.test(program[1] ?? "") ? "shell" : "program",
  };
}

/** `xargs`, also as `x\args` and `x"arg"s`. */
function namesXargs(command: string): boolean {
  return /\bxargs\b/u.test(command.replace(/["'\\\n]/gu, "")) || /\bxargs\b/u.test(command);
}

/** Whether a command line can take the lines of a file as a part of a command: `rm $(cat f)`, `xargs rm < f`. */
function canReadFileAsWords(command: string): boolean {
  return /\$\(|`|(?<!<)<(?!<)/u.test(command) || namesXargs(command);
}

const OPERATOR = /&&|\|\||>>|<<|>&|&>|[;&|><]/uy;

function operatorAt(command: string, at: number): string {
  OPERATOR.lastIndex = at;
  return OPERATOR.exec(command)?.[0] ?? "";
}

/** `"…"`, `'…'`, an operator, line ends, a run without quotes, or a quote that nothing closes. */
const LOOSE_PIECE = /"(?:\\.|[^"\\])*"|'[^']*'|&&|\|\||>>|<<|>&|&>|[;&|><]|\n+|(?:\\\n|[^\s;&|()<>"'`])+|["']/gsu;
const LOOSE_WINDOWS_PIECE = /"[^"]*"|'[^']*'|&&|\|\||>>|<<|>&|&>|[;&|><]|\n+|[^\s;&|()<>"']+|["']/gsu;

/**
 * The words of a text that DAEX cannot read for certain, or that a shell reads which it does not know (cmd, PowerShell,
 * Git Bash, `sudo bash <<E`). Words with nothing between them are one word, and all quotes and escapes go. The words of
 * a `$(…)` in quotes come too.
 */
function looseShellWords(command: string, from: number, to: number): ShellWord[] {
  const isWindows = process.platform === "win32";
  const words: ShellWord[] = [];
  for (const match of command.slice(from, to).matchAll(isWindows ? LOOSE_WINDOWS_PIECE : LOOSE_PIECE)) {
    const [piece] = match;
    const begin = from + (match.index ?? 0);
    const end = begin + piece.length;
    if (/^(?:[;&|<>]+|\n+)$/u.test(piece)) {
      words.push({ text: piece.startsWith("\n") ? "\n" : piece, begin, end, isOperator: true });
      continue;
    }
    // On Windows a backslash is a part of a path, and `^` (cmd, not in `"…"`) and a backtick (PowerShell) are the escapes.
    const text = isWindows ? piece.replace(piece.length > 1 && piece.startsWith('"') ? /["'`]/gu : /["'^`]/gu, "") : piece.replace(/\\\n|["']|\\(?=.)/gsu, "");
    const last = words.at(-1);
    if (last && !last.isOperator && last.end === begin) {
      last.text += text;
      last.end = end;
    } else {
      words.push({ text, begin, end, isOperator: false });
    }
    if (!isWindows && /^["'].*(?:\$\(|`)/su.test(piece)) words.push(...looseShellWords(command, begin + 1, end - 1));
  }
  return words;
}

/** `$((x / 2))`: a number, and no command, but a `$(…)` in it is one. `$((a) | b)` is a command, and one with a quote stays out. */
const ARITHMETIC = /\$\(\((?:\$(?!\()|[^()$`"'\\;#\n]|\$?\((?:\$(?!\()|[^()$`"'\\;#\n])*\))*\)\)/uy;

function arithmeticAt(command: string, at: number): string {
  if (!command.startsWith("$((", at)) return "";
  ARITHMETIC.lastIndex = 0;
  return ARITHMETIC.exec(command.slice(at, at + 500))?.[0] ?? "";
}

/** What runs its arguments as a command, so the lines of a here-document in them are one too. */
const RUNS_ARGUMENTS = /^(?:eval|exec|env|sudo|doas|xargs|ssh|source|\.|(?:[\w./-]*\/)?(?:ba|z|da|k)?sh)$/u;

/** One escape in `$'…'`: `\x6f` and `\157` are both `o`. */
function readAnsiEscape(command: string, at: number): { text: string; length: number } {
  const escape = command.slice(at, at + 10);
  const octal = /^\\([0-7]{1,3})/u.exec(escape);
  const hex = /^\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8}))/u.exec(escape);
  if (octal) return { text: String.fromCharCode(Number.parseInt(octal[1]!, 8) & 0xff), length: octal[0].length };
  const code = hex ? Number.parseInt((hex[1] ?? hex[2] ?? hex[3])!, 16) : Number.NaN;
  if (hex && code <= 0x10ffff) return { text: String.fromCodePoint(code), length: hex[0].length };
  return { text: command[at + 1] ?? "", length: 2 };
}

/**
 * Reads a command as a POSIX shell does. From a place that this function cannot read for certain, all is text. `joins`:
 * a backslash at a line end joins the lines, except in a comment, in `'…'` and in a here-document that the shell keeps
 * as it is. `within` is `<<` for the lines of a here-document, which are one word as in `"…"`.
 */
function readPosixText(source: string, joins: boolean, depth = 0, within: "" | "<<" = ""): PosixText {
  let command = source;
  const hasXargs = namesXargs(command);
  const isReadAsWords = canReadFileAsWords(command);
  const marks: ShellTextMarks = {
    text: new Array<boolean>(command.length + 1).fill(false),
    captured: new Array<boolean>(command.length + 1).fill(false),
  };
  const words: ShellWord[] = [];
  const files: ExecutableText["files"] = [];
  const open: OpenGroup[] = [];
  /** The word at this place. `goesOn`: it began with a `<(…)`, so no comment starts here (`<(x)#y`). */
  const now: { word: ShellWord | null; goesOn: boolean } = { word: null, goesOn: false };
  let quote: string = within;
  let dollarAt = -1;
  let documents: HereDocument[] = [];
  const add = (text: string, at: number): void => {
    if (!now.word) {
      now.word = { text: "", begin: at, end: -1, isOperator: false };
      words.push(now.word);
    }
    now.word.text += text;
  };
  const endWord = (at: number): void => {
    if (now.word) now.word.end = at;
    now.word = null;
    now.goesOn = false;
  };
  const addOperator = (text: string, at: number): void => {
    endWord(at);
    words.push({ text, begin: at, end: at + text.length, isOperator: true });
  };
  const joinAt = (at: number): void => {
    while (joins && command.startsWith("\\\n", at)) command = command.slice(0, at) + command.slice(at + 2);
  };
  const enter = (close: OpenGroup["close"], at: number, kind: { isText?: boolean; isCaptured?: boolean }) => {
    const outer = open.at(-1);
    const isPartOfWord = close === "`" || command[at] === "$" && close === ")";
    if (isPartOfWord) add("", at);
    const word = isPartOfWord ? now.word : null;
    // The shell runs a `$(…)` as a command, also in `${…}` and in an array.
    if (isPartOfWord) now.word = null;
    open.push({ close, quote, at, word, printed: "", isText: kind.isText === true || (!isPartOfWord && outer?.isText === true), isCaptured: kind.isCaptured === true || outer?.isCaptured === true });
    quote = "";
  };
  const leave = (group: OpenGroup, at: number): void => {
    if (group.close !== "}") endWord(at);
    if (group.word) {
      now.word = group.word;
      now.word.text += group.printed.replace(/\n+$/u, "") || "$()";
    }
    quote = group.quote;
    open.pop();
  };
  const finish = (isWhole = true): PosixText => {
    for (const word of words) if (word.end < 0) word.end = command.length;
    marks.text.length = command.length + 1;
    marks.captured.length = command.length + 1;
    return { command, words, files, isWhole, ...marks };
  };
  const restIsUnknown = (at: number): PosixText => {
    marks.text.fill(true, at);
    marks.captured.fill(true, at);
    const from = now.word?.begin ?? at;
    if (now.word) words.splice(words.lastIndexOf(now.word), 1);
    now.word = null;
    words.push(...looseShellWords(command, from, command.length));
    return finish(false);
  };
  /** Whether the lines that `cat` prints go to a program as one word that it only reads: `git commit -m "$(cat <<E`. */
  const isOneArgument = (group: OpenGroup | undefined): group is OpenGroup => {
    if (!group?.word || !/^["<]/u.test(group.quote)) return false;
    for (let index = words.lastIndexOf(group.word) - 1; index >= 0; index -= 1) {
      const { text, isOperator } = words[index]!;
      if (isOperator && /^(?:&&|\|\||[;&|]|\n)$/u.test(text)) break;
      if (RUNS_ARGUMENTS.test(text)) return false;
    }
    return true;
  };
  /** Reads the lines of the here-documents after the line end at `from`. Returns the place of the last line end. */
  const readDocumentLines = (from: number): number => {
    const outer = { isText: open.at(-1)?.isText === true, isCaptured: open.at(-1)?.isCaptured === true };
    let at = from;
    for (const { lastLine, dropsTabs, isLiteral, isPrinted, goesTo } of documents) {
      const start = at + 1;
      let bodyEnd = start;
      let line: string | null = null;
      while (at < command.length && (lastLine === null || line !== lastLine)) {
        let to = command.indexOf("\n", at + 1);
        while (joins && !isLiteral && to >= 0 && /(?<!\\)(?:\\\\)*\\$/u.test(command.slice(at + 1, to))) {
          joinAt(to - 1);
          to = command.indexOf("\n", to - 1);
        }
        if (to < 0) to = command.length;
        line = command.slice(at + 1, to);
        if (dropsTabs) line = line.replace(/^\t+/u, "");
        bodyEnd = at + 1;
        at = to;
      }
      marks.text.fill(true, start, at);
      marks.captured.fill(true, start, at);
      const lines = command.slice(start, bodyEnd);
      const isWhole = line === lastLine && !hasXargs && depth < MAX_SCRIPT_DEPTH;
      if (isWhole && goesTo === "file" && !outer.isCaptured && !isReadAsWords) {
        marks.text.fill(outer.isText, start, bodyEnd);
        marks.captured.fill(false, start, bodyEnd);
        files.push({ begin: start, end: bodyEnd });
      } else if (isWhole && goesTo === "shell" && isLiteral) {
        const body = readPosixText(lines, joins, depth + 1);
        command = command.slice(0, start) + body.command + command.slice(bodyEnd);
        const longEnd = at;
        at += body.command.length - lines.length;
        // What follows is not read yet.
        marks.text.fill(false, at, longEnd);
        marks.captured.fill(false, at, longEnd);
        bodyEnd = start + body.command.length;
        for (let index = start; index < bodyEnd; index += 1) {
          marks.text[index] = outer.isText || (body.text[index - start] ?? true);
          marks.captured[index] = outer.isCaptured || (body.captured[index - start] ?? true);
        }
        files.push(...body.files.map(({ begin, end }) => ({ begin: begin + start, end: end + start })));
        words.push(...body.words.map((found) => ({ ...found, begin: found.begin + start, end: found.end + start })));
      } else {
        // The shell runs each `$(…)` in the lines, whatever gets them.
        const body = !isLiteral && line === lastLine && depth < MAX_SCRIPT_DEPTH ? readPosixText(lines, false, depth + 1, "<<") : null;
        const inner = open.at(-1);
        const printed = isLiteral ? lines : body?.isWhole ? body.words[0]?.text ?? "" : null;
        if (isPrinted && line === lastLine && printed !== null && isOneArgument(inner)) inner.printed += printed;
        else words.push(...looseShellWords(command, start, line === lastLine ? bodyEnd : at));
        for (const found of body?.words.slice(body.isWhole ? 1 : 0) ?? []) words.push({ ...found, begin: found.begin + start, end: found.end + start });
      }
      if (line !== null && line === lastLine) words.push({ text: line, begin: bodyEnd, end: at, isOperator: false });
    }
    documents = [];
    return at;
  };
  for (let at = 0; at <= command.length; at += 1) {
    const isLiteral = quote === "'" || quote === "$'";
    if (!isLiteral) {
      joinAt(at);
      // `$` and `(`, or two `>`, can be on two lines.
      if (/^[$<>&|]/u.test(command[at] ?? "")) joinAt(at + 1);
    }
    const char = command[at] ?? "";
    const next = command[at + 1] ?? "";
    const group = open.at(-1);
    const isText = quote !== "" || group?.isText === true;
    const arithmetic = arithmeticAt(command, at);
    if (isText) marks.text[at] = true;
    if (group?.isCaptured) marks.captured[at] = true;
    // A backtick ends the text of the backtick before it, also in quotes.
    if (open.length > MAX_OPEN_GROUPS || (char === "`" && quote !== "" && open.some(({ close }) => close === "`"))) return restIsUnknown(at);
    if (isLiteral) {
      if (quote === "$'" && char === "\\") {
        const escape = readAnsiEscape(command, at);
        add(escape.text, at);
        marks.text.fill(true, at, at + escape.length);
        at += escape.length - 1;
      } else if (char === "'") {
        quote = "";
      } else {
        add(char, at);
      }
    } else if (char === "\\") {
      // In backticks, a shell takes one level of escapes out first.
      if (open.some(({ close }) => close === "`")) return restIsUnknown(at);
      const isKept = quote === "\"" ? !/[$`"\\]/u.test(next) : quote === "<<" && !/[$`\\]/u.test(next);
      add(next === "" || isKept ? `\\${next}` : next, at);
      at += 1;
      marks.text[Math.min(at, command.length)] = true;
    } else if (char === "$" && next === "$") {
      add("$$", at);
      at += 1;
    } else if (char === "$" && next === "{") {
      add("${", at);
      enter("}", at, { isText: true });
      at += 1;
      marks.text[at] = true;
    } else if (arithmetic) {
      add("$()", at);
      const inner = depth < MAX_SCRIPT_DEPTH ? readPosixText(arithmetic.slice(3), false, depth + 1, "<<").words.slice(1) : looseShellWords(arithmetic, 3, arithmetic.length);
      words.push(...inner.map((found) => ({ ...found, begin: found.begin + at + 3, end: found.end + at + 3 })));
      marks.text.fill(true, at, at + arithmetic.length);
      marks.captured.fill(true, at, at + arithmetic.length);
      at += arithmetic.length - 1;
    } else if (char === "$" && next === "(") {
      enter(")", at, { isCaptured: true });
      at += 1;
    } else if (char === "`" && group?.close === "`" && quote === "") {
      leave(group, at);
    } else if (char === "`") {
      enter("`", at, { isCaptured: true });
    } else if (quote === "\"" || quote === "<<") {
      if (char === quote) quote = "";
      else add(char, at);
    } else if (char === "$") {
      add(char, at);
      dollarAt = at;
    } else if (char === "\"" || char === "'") {
      // In `"${x:-'}"` it is a quote for some expansions only.
      if (char === "'" && open.some((outer) => outer.close === "}" && outer.quote !== "")) return restIsUnknown(at);
      const isAfterDollar = dollarAt === at - 1 && at > 0;
      add("", at);
      if (isAfterDollar && now.word) now.word.text = now.word.text.slice(0, -1);
      quote = char === "'" && isAfterDollar ? "$'" : char;
    } else if (group && char === group.close) {
      // `$(case x in a) …`: the first `)` does not close it.
      if (char === ")" && /\bcase\s/u.test(command.slice(group.at, at))) return restIsUnknown(at);
      if (char === "}") add(char, at);
      leave(group, at);
      now.goesOn = char === ")" && /[<>=]/u.test(command[group.at - 1] ?? "");
    } else if (isText) {
      if (group?.close === "}" || !/^[ \t\n;&|<>()]?$/u.test(char)) add(char, at);
      else endWord(at);
    } else if (char === "(") {
      endWord(at);
      const before = command[at - 1] ?? "";
      enter(")", at, { isText: before === "=", isCaptured: /[<>]/u.test(before) });
    } else if (char === "#" && !now.word && !now.goesOn) {
      const end = command.indexOf("\n", at);
      const to = end < 0 ? command.length : end;
      marks.text.fill(true, at + 1, to);
      at = to - 1;
    } else if (char === "<" && next === "<") {
      joinAt(at + 2);
      addOperator("<<", at);
      if (command[at + 2] === "<") {
        addOperator("<", at + 2);
        at += 2;
      } else {
        documents.push(readHereDocument(command, at));
        at += 1;
      }
    } else if (char === "\n") {
      addOperator(char, at);
      if (documents.length > 0) {
        const end = readDocumentLines(at);
        // Read the last line end again: a command can follow it.
        at = end > at ? end - 1 : at;
      }
    } else if (operatorAt(command, at)) {
      const operator = operatorAt(command, at);
      addOperator(operator, at);
      at += operator.length - 1;
    } else if (/^[ \t)]?$/u.test(char)) {
      endWord(at);
    } else {
      add(char, at);
    }
  }
  return finish();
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
 * a character is text when one of them reads it so. The places are those of `command`, whose lines stay as they are.
 */
export function shellTextMarks(command: string): ShellTextMarks {
  const { text, captured } = readPosixText(command, false);
  if (process.platform === "win32") {
    markWindowsText(command, text, "\"", "^");
    markWindowsText(command, text, "\"'", "`");
  }
  return { text, captured };
}

/** A command line with its lines joined, what of it is text, and its words. */
export function readShellText(command: string): ShellText {
  if (process.platform !== "win32") return readPosixText(command, true);
  return { command, ...shellTextMarks(command), words: looseShellWords(command, 0, command.length) };
}

/**
 * The same for each shell that can run the command line and that can give a command a new meaning. On Windows a quote
 * can be open in one shell and not in the other, so what is text for one of them can be a command for the other.
 */
export function readShellTextOfEachShell(command: string): ExecutableText[] {
  if (process.platform !== "win32") return [readPosixText(command, true)];
  const posix = readPosixText(command, false);
  const text = new Array<boolean>(command.length + 1).fill(false);
  markWindowsText(command, text, "\"'", "`");
  // PowerShell has no `<<`, and runs nothing of a command with one.
  if ([...command.matchAll(/<</gu)].some(({ index }) => !text[index] && !posix.text[index])) return [posix];
  // The words without the quotes that a backtick or a `^` escapes: they open nothing.
  const plain = command.replace(/[`^\\]["']/gu, "  ");
  return [posix, { command, text, captured: posix.captured, files: [], words: looseShellWords(plain, 0, plain.length) }];
}
