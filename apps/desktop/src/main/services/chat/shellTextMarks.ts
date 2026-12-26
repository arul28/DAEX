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

/** The lines of a here-document as another shell gets them. `isRun`: this command gives them to it, and not only to a file. */
export type DocumentScript = { begin: number; end: number; script: string; isRun: boolean };

/** `files`: the lines that `cat > run.sh <<E` writes. They are no text here, but only another shell can run them. */
export type ExecutableText = ShellText & { files: Array<{ begin: number; end: number }>; scripts: DocumentScript[] };

/** PowerShell has a backtick for its escapes, and it runs a `$(…)` in `"…"` as a POSIX shell does. */
type ShellGrammar = "posix" | "powershell";

/** `isWhole`: DAEX read it to the end, and nothing in it by guess. `unclosedAt`: the place of a backtick that nothing closes. */
type PosixText = ExecutableText & { isWhole: boolean; unclosedAt: number };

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
 * `isRun`: the line names a shell (`cat <<E | bash`). `isScript`: that, or it can write a file.
 */
type HereDocument = { lastLine: string | null; dropsTabs: boolean; isLiteral: boolean; isPrinted: boolean; isRun: boolean; isScript: boolean; goesTo: "file" | "shell" | "program" };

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
  const line = withoutTextEscapes(`${before.slice(before.lastIndexOf("\n") + 1)} ${after}`);
  const isRun = /(?<![\w.-])(?:ba|z|da|k)?sh(?![\w.-])/u.test(line);
  return {
    isRun,
    isScript: isRun || writesFile || /(?<![\w.-])tee(?![\w.-])/u.test(line),
    lastLine: word?.[3] ?? null,
    dropsTabs: word?.[1] === "-",
    isLiteral: Boolean(word?.[2]),
    isPrinted: isAlone && !isPiped,
    goesTo: !program || isPiped ? "program" : writesFile ? "file" : /sh$/u.test(program[1] ?? "") ? "shell" : "program",
  };
}

function withoutTextEscapes(command: string): string {
  return command.replace(/["'\\\n]/gu, "");
}

/** `xargs`, also as `x\args` and `x"arg"s`. */
function namesXargs(command: string): boolean {
  return /\bxargs\b/u.test(withoutTextEscapes(command)) || /\bxargs\b/u.test(command);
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
 * The words of a text that DAEX cannot read for certain, or that a shell reads which it does not know (`cmd`,
 * `sudo bash <<E`). Words with nothing between them are one word, and all quotes and escapes go. The words of a `$(…)` in
 * quotes come too, but not for `cmd`, which runs none of them.
 */
function looseShellWords(command: string, from: number, to: number, grammar: ShellGrammar | "cmd"): ShellWord[] {
  const isWindows = grammar !== "posix";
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
    if (grammar !== "cmd" && /^["'].*(?:\$\(|`)/su.test(piece)) words.push(...looseShellWords(command, begin + 1, end - 1, grammar));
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

/** Stands for the rest of a word that DAEX cannot know. `cursorSdkPolicy` refuses each word that has it before its end. */
const UNKNOWN_TEXT = "\u0000";

const ANSI_LETTERS: Readonly<Record<string, string>> = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
/** Bytes in a row are one text: `\xc3\xa9` is `é`. */
const ANSI_BYTES = /(?:\\(?:[0-7]{1,3}|x[0-9A-Fa-f]{1,2}))+/uy;

/**
 * One escape in `$'…'`: `\x6f` and `\157` are both `o`. After a NUL, bash leaves out the rest of the quote and zsh the
 * rest of the word, and the two do not agree on `\cx`, `\C-x`, `\M-x`, `\x{…}` and a `\x` without a number.
 */
function readAnsiEscape(command: string, at: number): { text: string; length: number } {
  ANSI_BYTES.lastIndex = at;
  const bytes = ANSI_BYTES.exec(command)?.[0];
  if (bytes) {
    const codes = [...bytes.matchAll(/\\(?:x([0-9A-Fa-f]+)|([0-7]+))/gu)].map(([, hex, octal]) => hex ? Number.parseInt(hex, 16) : Number.parseInt(octal!, 8) & 0xff);
    const text = Buffer.from(codes).toString("utf8");
    // The other bytes of the letter can be in the next quote: `$'\xc3'$'\xa9'`.
    return { text: text.includes("\ufffd") ? `${UNKNOWN_TEXT}${text}` : text, length: bytes.length };
  }
  const point = /^\\(?:u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8}))/u.exec(command.slice(at, at + 10));
  if (point) {
    const code = Number.parseInt((point[1] ?? point[2])!, 16);
    return { text: code <= 0x10ffff ? String.fromCodePoint(code) : UNKNOWN_TEXT, length: point[0].length };
  }
  const letter = command[at + 1] ?? "";
  return { text: /[cCMxuU]/u.test(letter) ? UNKNOWN_TEXT : ANSI_LETTERS[letter] ?? letter, length: 2 };
}

/** One escape in PowerShell. Outside quotes, a backtick at a line end is a space. */
function readBacktickEscape(command: string, at: number, isQuoted: boolean): { text: string | null; length: number } {
  const next = command[at + 1] ?? "";
  const point = /^`u\{([0-9A-Fa-f]{1,6})\}/u.exec(command.slice(at, at + 10));
  const code = point ? Number.parseInt(point[1]!, 16) : 0;
  if (point) return { text: code <= 0x10ffff ? String.fromCodePoint(code) : UNKNOWN_TEXT, length: point[0].length };
  if (!isQuoted && /[\r\n]/u.test(next)) return { text: null, length: command.startsWith("\r\n", at + 1) ? 3 : 2 };
  return { text: next === "0" ? UNKNOWN_TEXT : next === "E" ? next : ANSI_LETTERS[next] ?? next, length: 2 };
}

/** What a file gets of the lines of a here-document. */
function withoutDocumentEscapes(lines: string): string {
  return lines.replace(/\\([$`\\])/gu, "$1");
}

/** A program gets a word up to its first NUL. One that is only at the end changes nothing: `read -d $'\0'`. */
function withoutNulAtEnd(text: string): string {
  let end = text.length;
  while (text[end - 1] === "\u0000") end -= 1;
  return text.slice(0, end);
}

/**
 * Reads a command as a POSIX shell does. From a place that this function cannot read for certain, all is text. `joins`:
 * a backslash at a line end joins the lines, except in a comment, in `'…'` and in a here-document that the shell keeps
 * as it is. `within` is `<<` for the lines of a here-document, which are one word as in `"…"`.
 *
 * PowerShell reads most of this in the same way. It has here-strings (`@"`), block comments and other escapes, and no
 * here-documents, arithmetic or backticks around a command.
 */
function readPosixText(source: string, joins: boolean, depth = 0, within: "" | "<<" = "", grammar: ShellGrammar = "posix"): PosixText {
  const isPowerShell = grammar === "powershell";
  // PowerShell takes the quotes of a text editor for its own.
  let command = isPowerShell ? source.replace(/[\u2018-\u201b]/gu, "'").replace(/[\u201c-\u201e]/gu, "\"") : source;
  const hasXargs = namesXargs(command);
  const isReadAsWords = canReadFileAsWords(command);
  const marks: ShellTextMarks = {
    text: new Array<boolean>(command.length + 1).fill(false),
    captured: new Array<boolean>(command.length + 1).fill(false),
  };
  const words: ShellWord[] = [];
  const files: ExecutableText["files"] = [];
  const scripts: DocumentScript[] = [];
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
    for (const word of words) {
      if (word.end < 0) word.end = command.length;
      word.text = withoutNulAtEnd(word.text);
    }
    marks.text.length = command.length + 1;
    marks.captured.length = command.length + 1;
    const unclosed = isWhole ? open.find(({ close }) => close === "`") : undefined;
    return { command, words, files, scripts, isWhole, unclosedAt: unclosed?.at ?? Number.POSITIVE_INFINITY, ...marks };
  };
  const restIsUnknown = (at: number): PosixText => {
    marks.text.fill(true, at);
    marks.captured.fill(true, at);
    const from = now.word?.begin ?? at;
    if (now.word) words.splice(words.lastIndexOf(now.word), 1);
    now.word = null;
    words.push(...looseShellWords(command, from, command.length, grammar));
    return finish(false);
  };
  /** On Windows, `$s / 1MB` is a number. In `$x = rm /` and in `rm $x /` it is a folder. */
  const isDivision = (at: number): boolean => {
    if (process.platform !== "win32" || quote !== "" || now.word || !/^\/\s/u.test(command.slice(at, at + 2))) return false;
    const group = open.at(-1);
    const from = group ? group.at + (command[group.at] === "$" ? 2 : 1) : 0;
    return at - from <= 500 && /^\s*[$\d(][^={}]*$/u.test(command.slice(from, at).replace(/^[\s\S]*[;|&\n]/u, ""));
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
    for (const { lastLine, dropsTabs, isLiteral, isPrinted, isRun, isScript, goesTo } of documents) {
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
      if (isScript && !(isWhole && isLiteral && goesTo === "shell")) {
        // Without its last line, a here-document goes to the end.
        const script = line === lastLine ? lines : command.slice(start, at);
        scripts.push({ begin: start, end: bodyEnd, script: isLiteral ? script : withoutDocumentEscapes(script), isRun });
      }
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
        // The shell of these lines has other commands around the script.
        scripts.push(...body.scripts.map((found) => ({ ...found, begin: found.begin + start, end: found.end + start, isRun: true })));
        words.push(...body.words.map((found) => ({ ...found, begin: found.begin + start, end: found.end + start })));
      } else {
        // The shell runs each `$(…)` in the lines, whatever gets them.
        const body = !isLiteral && line === lastLine && depth < MAX_SCRIPT_DEPTH ? readPosixText(lines, false, depth + 1, "<<") : null;
        // Those are commands and no text.
        for (let index = 0; body && index < lines.length; index += 1) marks.text[start + index] = body.text[index] ?? true;
        const inner = open.at(-1);
        const printed = isLiteral ? lines : body?.isWhole ? body.words[0]?.text ?? "" : null;
        if (isPrinted && line === lastLine && printed !== null && isOneArgument(inner)) inner.printed += printed;
        else words.push(...looseShellWords(command, start, line === lastLine ? bodyEnd : at, grammar));
        for (const found of body?.words.slice(body.isWhole ? 1 : 0) ?? []) words.push({ ...found, begin: found.begin + start, end: found.end + start });
      }
      if (line !== null && line === lastLine) words.push({ text: line, begin: bodyEnd, end: at, isOperator: false });
    }
    documents = [];
    return at;
  };
  for (let at = 0; at <= command.length; at += 1) {
    const isLiteral = quote === "'" || quote === "$'";
    const isHereString = quote === "@'";
    if (!isLiteral) {
      joinAt(at);
      // `$` and `(`, or two `>`, can be on two lines.
      if (/^[$<>&|]/u.test(command[at] ?? "")) joinAt(at + 1);
    }
    const char = command[at] ?? "";
    const next = command[at + 1] ?? "";
    const group = open.at(-1);
    const isText = quote !== "" || group?.isText === true;
    const arithmetic = isPowerShell ? "" : arithmeticAt(command, at);
    if (isText) marks.text[at] = true;
    if (group?.isCaptured) marks.captured[at] = true;
    // A backtick ends the text of the backtick before it, also in quotes.
    if (open.length > MAX_OPEN_GROUPS || (char === "`" && quote !== "" && open.some(({ close }) => close === "`"))) return restIsUnknown(at);
    if (isHereString && !(char === "\n" && command.startsWith("'@", at + 1))) {
      add(char, at);
    } else if (isLiteral) {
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
    } else if (isPowerShell && char === "`") {
      const escape = readBacktickEscape(command, at, quote !== "");
      if (escape.text === null) endWord(at);
      else add(escape.text, at);
      marks.text.fill(true, at, Math.min(at + escape.length, command.length));
      at += escape.length - 1;
    } else if (isPowerShell && quote === "" && (command.startsWith("--%", at) || (char === "#" && /["')}]/u.test(command[at - 1] ?? "")))) {
      // `--%` gives the rest of the line to the program as it is, and a `#` after a quote can start a comment.
      return restIsUnknown(at);
    } else if (isPowerShell && !isText && char === "<" && next !== "#") {
      // PowerShell has no `<` and no `<<`, and runs nothing of a command with one.
      words.length = 0;
      now.word = null;
      marks.text.fill(true);
      return finish();
    } else if (isDivision(at)) {
      endWord(at);
    } else if (isPowerShell && quote === "" && char === "<" && next === "#") {
      endWord(at);
      const end = command.indexOf("#>", at + 2);
      const to = end < 0 ? command.length : end + 2;
      marks.text.fill(true, at, to);
      at = to - 1;
    } else if (isPowerShell && quote === "" && char === "@" && /^@["'][ \t]*\r?\n/u.test(command.slice(at, at + MAX_SCRIPT_START))) {
      add("", at);
      quote = `@${next}`;
      at += 1;
      marks.text[at] = true;
    } else if (quote.startsWith("@") && char === "\n" && command.startsWith(`${quote[1]}@`, at + 1)) {
      marks.text.fill(true, at, at + 3);
      quote = "";
      at += 2;
    } else if (char === "\\" && !isPowerShell) {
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
      // It has no quotes and no lines, so it cannot nest again.
      const inner = readPosixText(arithmetic.slice(3), false, depth + 1, "<<");
      words.push(...inner.words.slice(1).map((found) => ({ ...found, begin: found.begin + at + 3, end: found.end + at + 3 })));
      // A `$(…)` in it is a command and no text.
      for (let index = 0; index < arithmetic.length; index += 1) marks.text[at + index] = index < 3 || (inner.text[index - 3] ?? true);
      marks.captured.fill(true, at, at + arithmetic.length);
      at += arithmetic.length - 1;
    } else if (char === "$" && next === "(") {
      enter(")", at, { isCaptured: true });
      at += 1;
    } else if (char === "`" && group?.close === "`" && quote === "") {
      leave(group, at);
    } else if (char === "`") {
      enter("`", at, { isCaptured: true });
    } else if (quote === "\"" || quote === "<<" || quote === "@\"") {
      if (char === quote) quote = "";
      else add(char, at);
    } else if (char === "$") {
      add(char, at);
      dollarAt = at;
    } else if (char === "\"" || char === "'") {
      // In `"${x:-'}"` it is a quote for some expansions only.
      if (char === "'" && open.some((outer) => outer.close === "}" && outer.quote !== "")) return restIsUnknown(at);
      const isAfterDollar = !isPowerShell && dollarAt === at - 1 && at > 0;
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
      // In PowerShell, `$x = (…)` runs a command, and each `(…)` gives its output to another one.
      enter(")", at, { isText: before === "=" && !isPowerShell, isCaptured: isPowerShell || /[<>]/u.test(before) });
    } else if (char === "#" && !now.word && !now.goesOn) {
      const end = command.indexOf("\n", at);
      const to = end < 0 ? command.length : end;
      marks.text.fill(true, at + 1, to);
      at = to - 1;
    } else if (char === "<" && next === "<" && !isPowerShell) {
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
  return { command, ...shellTextMarks(command), words: looseShellWords(command, 0, command.length, "cmd") };
}

/**
 * What each shell can run of a command line. On Windows `readShellText` has the words of `cmd`, and Git Bash and
 * PowerShell also run the `$(…)` in a `"…"`.
 */
export function readShellTexts(command: string): ExecutableText[] {
  if (process.platform !== "win32") return [readPosixText(command, true)];
  const posix = readPosixText(command, true);
  const others = [
    // Git Bash runs nothing after a backtick that nothing closes. In PowerShell it is a "`n" in a message.
    { ...posix, words: posix.words.filter(({ begin }) => begin < posix.unclosedAt) },
    readPosixText(command, false, 0, "", "powershell"),
  ];
  // In `"$(tr '\n' ' ' < f)"` it is a line end and no file, unless something writes to it.
  const isLineEnd = ({ text }: ShellWord, before: ShellWord | undefined) => /^\\[abfnrtv0]$/u.test(text) && !before?.isOperator;
  return [{ ...readShellText(command), files: [], scripts: [] }, ...others.map((read) => ({ ...read, words: read.words.filter((word, index) => !isLineEnd(word, read.words[index - 1])) }))];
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
  return [posix, { command, text, captured: posix.captured, files: [], scripts: [], words: looseShellWords(plain, 0, plain.length, "cmd") }, readPosixText(command, false, 0, "", "powershell")];
}
