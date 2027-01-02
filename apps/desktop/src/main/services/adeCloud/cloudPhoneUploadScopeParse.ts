/**
 * The readers `cloudPhoneUploadScope.ts` uses to see what a build refers to:
 * an Xcode project file, shell text, Ruby (a Podfile or podspec) and a few
 * small ones. Pure text in, values out. None of them runs anything, and each
 * throws `ScopeUnclear` for what it can't read: the planner then sends the
 * whole project.
 */

/** The narrow set can't be proven complete. `code` is safe to log; `detail` names files and is for people. */
export class ScopeUnclear extends Error {
  constructor(readonly code: string, readonly detail: string) {
    super(`${code}: ${detail}`);
    this.name = "ScopeUnclear";
  }
}

/** What a piece of a path stands for when its text isn't known here. Private-use characters, never in a real path. */
export const MARK = {
  /** The top of the project, as an absolute path: `<REPO>/apps/ios`. */
  REPO: "\uE001",
  /** A folder outside the project that the build machine makes or has (build products, the SDK, `node_modules`). */
  OUTSIDE: "\uE002",
  /** Not known here at all. */
  UNKNOWN: "\uE003",
  /** One name with no slash (a configuration's or a target's): only its folder is known. */
  NAME: "\uE004",
} as const;

export type Plist = string | Plist[] | PlistDict;
export type PlistDict = { [key: string]: Plist };

const PLIST_BARE = /[A-Za-z0-9_$./:@-]/;
const PLIST_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };

/** An OpenStep property list (`project.pbxproj`): dictionaries, arrays and strings, with its comments skipped. */
export function parseOpenStepPlist(text: string): Plist {
  let at = 0;
  const bad = (): never => { throw new ScopeUnclear("unreadable_project", `an Xcode project file can't be read at character ${at}`); };
  const skip = (): void => {
    for (;;) {
      while (at < text.length && /\s/.test(text[at]!)) at += 1;
      if (text.startsWith("//", at)) {
        const end = text.indexOf("\n", at);
        at = end < 0 ? text.length : end + 1;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        if (end < 0) bad();
        at = end + 2;
      } else return;
    }
  };
  const quoted = (quote: string): string => {
    let out = "";
    at += 1;
    while (at < text.length && text[at] !== quote) {
      if (text[at] !== "\\") {
        out += text[at];
        at += 1;
        continue;
      }
      const next = text[at + 1] ?? "";
      const code = next === "U" ? /^[0-9a-fA-F]{4}/.exec(text.slice(at + 2, at + 6))?.[0] : undefined;
      if (code) {
        out += String.fromCharCode(parseInt(code, 16));
        at += 6;
      } else {
        out += PLIST_ESCAPES[next] ?? next;
        at += 2;
      }
    }
    if (at >= text.length) bad();
    at += 1;
    return out;
  };
  const string = (): string => {
    const first = text[at];
    if (first === '"' || first === "'") return quoted(first);
    const start = at;
    while (at < text.length && PLIST_BARE.test(text[at]!) && !text.startsWith("//", at) && !text.startsWith("/*", at)) at += 1;
    return at === start ? bad() : text.slice(start, at);
  };
  const value = (depth: number): Plist => {
    if (depth > 64) bad();
    skip();
    if (text[at] === "{") {
      at += 1;
      const dict = Object.create(null) as PlistDict;
      for (;;) {
        skip();
        if (text[at] === "}") { at += 1; return dict; }
        const key = string();
        skip();
        if (text[at] !== "=") bad();
        at += 1;
        dict[key] = value(depth + 1);
        skip();
        if (text[at] === ";") at += 1;
        else if (text[at] !== "}") bad();
      }
    }
    if (text[at] === "(") {
      at += 1;
      const list: Plist[] = [];
      for (;;) {
        skip();
        if (text[at] === ")") { at += 1; return list; }
        list.push(value(depth + 1));
        skip();
        if (text[at] === ",") at += 1;
        else if (text[at] !== ")") bad();
      }
    }
    return string();
  };
  if (text.charCodeAt(0) === 0xfeff) at = 1;
  const result = value(0);
  skip();
  return at < text.length ? bad() : result;
}

export type ShellPart =
  | { kind: "text"; text: string }
  /** `$name` or `${name<op>}`: `op` is what follows the name inside the braces (`:-x`, `%/*`, …). */
  | { kind: "var"; name: string; op: string }
  /** `$(…)` or `` `…` ``. */
  | { kind: "command"; text: string };

export type ShellWord = {
  parts: ShellPart[];
  /** The word is where a command's name goes (assignments before it included). */
  first: boolean;
  /** A here-document's text as written (its `parts` have the variables the shell fills in), or `null` for an ordinary word. */
  heredoc: string | null;
  /** The number of the simple command it belongs to. */
  command: number;
  /** Where that command's output goes, when not to the log. */
  output?: "file" | "pipe";
  /** The file `>` writes. */
  written?: boolean;
};

/** Stands for `"` while a here-document is read as one quoted word. */
const QUOTE = "\uE020";

function heredocParts(text: string): ShellPart[] {
  const parts = shellWords(`"${text.replace(/"/g, QUOTE)}"`)[0]?.parts ?? [];
  const plain = (value: string): string => value.split(QUOTE).join('"');
  return parts.map((part) => (part.kind === "var" ? { ...part, op: plain(part.op) } : { ...part, text: plain(part.text) }));
}

/** After these a command starts. */
const SHELL_LEADS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "}", "time", "exec", "command", "builtin", "nohup", "fi", "done", "esac"]);
const ASSIGNMENT = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/;

/** The index just past the `)` that closes the `$(` whose body starts at `from`. */
function closingParen(text: string, from: number): number {
  let depth = 1;
  let at = from;
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === "\\") { at += 2; continue; }
    if (ch === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) break;
      at = end + 1;
      continue;
    }
    if (ch === '"') {
      at += 1;
      while (at < text.length && text[at] !== '"') {
        if (text[at] === "\\") at += 2;
        else if (text.startsWith("$(", at)) at = closingParen(text, at + 2);
        else at += 1;
      }
      at += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
    at += 1;
  }
  throw new ScopeUnclear("unreadable_script", "a build script's parentheses don't close");
}

/** Shell text as words, each split into its text, variables and command substitutions. Not a shell: enough to see every path in it. */
export function shellWords(text: string): ShellWord[] {
  const words: ShellWord[] = [];
  const src = text.replace(/\r\n/g, "\n");
  let at = 0;
  let first = true;
  let command = 0;
  let parts: ShellPart[] | null = null;
  const heredocs: Array<{ end: string; tabs: boolean; quoted: boolean }> = [];
  const outputs = new Map<number, "file" | "pipe">();
  let written = false;
  const push = (chunk: string): void => {
    parts ??= [];
    const last = parts[parts.length - 1];
    if (last?.kind === "text") last.text += chunk;
    else parts.push({ kind: "text", text: chunk });
  };
  const add = (part: ShellPart): void => { (parts ??= []).push(part); };
  /** Each open `case`: at its word, at a pattern (`a|b)`, text that is no command and no path), or in what a pattern runs. */
  const cases: Array<"word" | "pattern" | "body"> = [];
  const endWord = (): void => {
    if (!parts) return;
    const text = parts.length === 1 && parts[0]!.kind === "text" ? parts[0]!.text : null;
    const state = cases.at(-1);
    if (state === "pattern" && text !== "esac") {
      parts = null;
      return;
    }
    if (state === "word" && !first && text === "in") cases[cases.length - 1] = "pattern";
    else if (text === "esac" && (state === "pattern" || (state === "body" && first))) cases.pop();
    else if (first && text === "case") cases.push("word");
    words.push({ parts, first, heredoc: null, command, ...(written ? { written } : {}) });
    written = false;
    const only = parts.length === 1 && parts[0]!.kind === "text" ? parts[0]!.text : null;
    const lead = parts[0]!.kind === "text" ? parts[0]!.text : "";
    if (first) first = (only !== null && SHELL_LEADS.has(only)) || ASSIGNMENT.test(lead);
    parts = null;
  };
  const endCommand = (): void => {
    endWord();
    first = true;
    command += 1;
  };
  /** At a `$`: a variable, a substitution, or a plain `$`. */
  const dollar = (): void => {
    const next = src[at + 1] ?? "";
    if (src.startsWith("$((", at)) {
      at = closingParen(src, at + 2);
      push("0");
    } else if (next === "(") {
      const end = closingParen(src, at + 2);
      add({ kind: "command", text: src.slice(at + 2, end - 1) });
      at = end;
    } else if (next === "{") {
      let end = at + 2;
      let depth = 1;
      while (end < src.length && depth > 0) {
        if (src[end] === "\\") end += 1;
        else if (src.startsWith("${", end)) { depth += 1; end += 1; }
        else if (src[end] === "}") depth -= 1;
        end += 1;
      }
      if (depth > 0) throw new ScopeUnclear("unreadable_script", "a build script's braces don't close");
      const body = src.slice(at + 2, end - 1);
      const name = /^[#!]?(?:[A-Za-z_]\w*|\d+|[@*#?$!-])/.exec(body)?.[0] ?? "";
      add({ kind: "var", name: name || "?", op: name ? body.slice(name.length) : body });
      at = end;
    } else {
      const name = /^(?:[A-Za-z_]\w*|\d|[@*#?$!-])/.exec(src.slice(at + 1, at + 200))?.[0];
      if (name) add({ kind: "var", name, op: "" });
      else push("$");
      at += 1 + (name?.length ?? 0);
    }
  };
  const backtick = (): void => {
    let end = at + 1;
    while (end < src.length && src[end] !== "`") end += src[end] === "\\" ? 2 : 1;
    if (end >= src.length) throw new ScopeUnclear("unreadable_script", "a build script's backquotes don't close");
    add({ kind: "command", text: src.slice(at + 1, end).replace(/\\([`\\$])/g, "$1") });
    at = end + 1;
  };
  while (at < src.length) {
    const ch = src[at]!;
    if (ch === "\n") {
      endCommand();
      at += 1;
      for (const { end, tabs, quoted } of heredocs.splice(0)) {
        const lines: string[] = [];
        for (;;) {
          if (at >= src.length) throw new ScopeUnclear("unreadable_script", "a build script's here-document doesn't end");
          const eol = src.indexOf("\n", at);
          const line = src.slice(at, eol < 0 ? src.length : eol);
          at = eol < 0 ? src.length : eol + 1;
          if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
          lines.push(line);
        }
        const body = lines.join("\n");
        words.push({ parts: quoted ? [{ kind: "text", text: body }] : heredocParts(body), first: false, heredoc: body, command: command - 1 });
      }
    } else if (ch === " " || ch === "\t") {
      endWord();
      at += 1;
    } else if (ch === "\\") {
      if (src[at + 1] !== "\n") push(src[at + 1] ?? "");
      at += 2;
    } else if (ch === "#" && !parts) {
      const end = src.indexOf("\n", at);
      at = end < 0 ? src.length : end;
    } else if (ch === "'") {
      const end = src.indexOf("'", at + 1);
      if (end < 0) throw new ScopeUnclear("unreadable_script", "a build script's quotes don't close");
      push(src.slice(at + 1, end));
      at = end + 1;
    } else if (ch === '"') {
      push("");
      at += 1;
      while (at < src.length && src[at] !== '"') {
        if (src[at] === "\\") {
          const next = src[at + 1] ?? "";
          push('"\\$`'.includes(next) ? next : next === "\n" ? "" : `\\${next}`);
          at += 2;
        } else if (src[at] === "$") dollar();
        else if (src[at] === "`") backtick();
        else {
          push(src[at]!);
          at += 1;
        }
      }
      if (at >= src.length) throw new ScopeUnclear("unreadable_script", "a build script's quotes don't close");
      at += 1;
    } else if (ch === "$") {
      if (src[at + 1] === "'" || src[at + 1] === '"') at += 1; // `$'…'`: read as its quotes.
      else dollar();
    } else if (ch === "`") {
      backtick();
    } else if (src.startsWith("<<", at) && src[at + 2] !== "<") {
      endWord();
      const named = /^<<(-?)[ \t]*(["']?)([\w.-]+)\2/.exec(src.slice(at, at + 200));
      if (!named) throw new ScopeUnclear("unreadable_script", "a build script's here-document can't be read");
      heredocs.push({ end: named[3]!, tabs: named[1] === "-", quoted: named[2] !== "" });
      at += named[0].length;
    } else if (";&|()".includes(ch)) {
      if (ch === "|" && src[at + 1] !== "|" && src[at - 1] !== "|" && cases.at(-1) !== "pattern") outputs.set(command, "pipe");
      // `2>&1` and `&>file` join a redirection, not two commands.
      if (ch === "&" && (src[at - 1] === ">" || src[at + 1] === ">")) endWord();
      else {
        const pattern = cases.at(-1) === "pattern";
        endCommand();
        if (ch === ")" && pattern) cases[cases.length - 1] = "body";
        else if (ch === ";" && cases.at(-1) === "body" && /^;(?:;|&)/.test(src.slice(at, at + 2))) {
          cases[cases.length - 1] = "pattern";
          at += src.startsWith(";;&", at) ? 2 : 1;
        }
      }
      at += 1;
    } else if (ch === "<" || ch === ">") {
      endWord();
      if (ch === ">" && !/^>+\s*(?:&|["']?\/dev\/)/.test(src.slice(at, at + 40))) {
        outputs.set(command, "file");
        written = true;
      }
      at += 1;
    } else {
      push(ch);
      at += 1;
    }
  }
  endWord();
  for (const word of words) {
    const output = outputs.get(word.command);
    if (output) word.output = output;
  }
  return words;
}

/** A setting's value as the separate arguments Xcode splits it into (quotes and backslashes honoured). */
export function splitArguments(value: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let quote = "";
  for (let at = 0; at < value.length; at += 1) {
    const ch = value[at]!;
    if (ch === "\\" && quote !== "'" && at + 1 < value.length) {
      word = (word ?? "") + value[at + 1];
      at += 1;
    } else if (quote) {
      if (ch === quote) quote = "";
      else word = (word ?? "") + ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= "";
    } else if (/\s/.test(ch)) {
      if (word) out.push(word);
      word = null;
    } else word = (word ?? "") + ch;
  }
  if (word) out.push(word);
  return out;
}

export type RubyString = { value: string; interpolated: boolean; command: boolean };

/** Where a Ruby string was taken out of the code (`rubyCode`): its number between two marks. */
export const RUBY_STRING = "\uE010(\\d+)\uE011";
export const rubyString = (index: number): string => `\uE010${index}\uE011`;

/** Ruby code with its comments gone and each string replaced by a numbered mark. */
export function rubyCode(source: string): { code: string; strings: RubyString[] } {
  const text = source.replace(/\r\n/g, "\n").replace(/^=begin\b[\s\S]*?^=end\b.*$/gm, "");
  const strings: RubyString[] = [];
  let code = "";
  let at = 0;
  const unreadable = (): never => { throw new ScopeUnclear("unreadable_ruby", "a Podfile or podspec can't be read"); };
  while (at < text.length) {
    const ch = text[at]!;
    if (ch === "#") {
      const end = text.indexOf("\n", at);
      at = end < 0 ? text.length : end;
      continue;
    }
    // `%w[a b]`: a list of strings.
    const list = /^%[wWiI]([[({<|!/])/.exec(text.slice(at, at + 3));
    if (list) {
      const end = text.indexOf({ "[": "]", "(": ")", "{": "}", "<": ">" }[list[1]!] ?? list[1]!, at + 3);
      const body = end < 0 ? unreadable() : text.slice(at + 3, end);
      if (/#\{|\\/.test(body)) throw new ScopeUnclear("dynamic_ruby", "a Podfile or podspec writes a list in a way that isn't followed");
      code += `[${body.split(/\s+/).filter(Boolean).map((value) => rubyString(strings.push({ value, interpolated: false, command: false }) - 1)).join(", ")}]`;
      at = end + 1;
      continue;
    }
    if (/^<<(?:[~-]["'`]?\w|["'`]\w|[A-Z_])/.test(text.slice(at, at + 5)) || /^%[qQxrs]?[[({|!<]/.test(text.slice(at, at + 3))) {
      throw new ScopeUnclear("dynamic_ruby", "a Podfile or podspec writes text in a way that isn't followed");
    }
    const regex = ch === "/" && /(?:[(,=~|&!{;]|\b(?:if|when|and|or|unless))\s*$/.test(code.slice(-24));
    if (ch !== "'" && ch !== '"' && ch !== "`" && !regex) {
      code += ch;
      at += 1;
      continue;
    }
    let value = "";
    let interpolated = false;
    at += 1;
    for (;;) {
      if (at >= text.length || (regex && text[at] === "\n")) unreadable();
      if (text[at] === "\\") {
        const next = text[at + 1] ?? "";
        value += next === ch || next === "\\" ? next : `\\${next}`;
        at += 2;
      } else if (text[at] === ch) {
        at += 1;
        break;
      } else if (ch !== "'" && text.startsWith("#{", at)) {
        // Kept whole: `#{…}`, its own quotes included.
        let depth = 1;
        let end = at + 2;
        while (end < text.length && depth > 0) {
          if (text[end] === "{") depth += 1;
          else if (text[end] === "}") depth -= 1;
          end += 1;
        }
        if (depth > 0) unreadable();
        value += text.slice(at, end);
        interpolated = true;
        at = end;
      } else {
        value += text[at];
        at += 1;
      }
    }
    if (regex) {
      code += "nil";
      continue;
    }
    code += rubyString(strings.push({ value, interpolated, command: ch === "`" }) - 1);
  }
  return { code, strings };
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export const xmlText = (text: string): string =>
  text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));/g, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (hex || dec) {
      const code = parseInt((hex ?? dec)!, hex ? 16 : 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return XML_ENTITIES[name!] ?? whole;
  });

export type XmlTag = { name: string; open: boolean; close: boolean; attributes: Map<string, string> };

/** The tags of a small XML file, in order (a workspace's or a scheme's). */
export function xmlTags(text: string): XmlTag[] {
  const tags: XmlTag[] = [];
  const body = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?[\s\S]*?\?>/g, "");
  const tag = /<(\/?)([A-Za-z][\w.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  for (const match of body.matchAll(tag)) {
    const attributes = new Map<string, string>();
    for (const pair of match[3]!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attributes.set(pair[1]!, xmlText(pair[2] ?? pair[3] ?? ""));
    tags.push({ name: match[2]!, open: !match[1], close: Boolean(match[1] || match[4]), attributes });
  }
  if (body.replace(tag, "").includes("<")) throw new ScopeUnclear("unreadable_xml", "a workspace or scheme file can't be read");
  return tags;
}

/** JSON as `tsconfig.json` allows it: comments and trailing commas. */
export function parseJsonc(text: string): unknown {
  const plain = text
    .replace(/^\uFEFF/, "")
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string: string | undefined) => string ?? "")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string: string | undefined) => string ?? "");
  return JSON.parse(plain);
}

/** A workspace's folder pattern (`packages/*`, `apps/**`, `{a,b}/x`), or null for one with syntax not read here. */
export function folderPattern(pattern: string): RegExp | null {
  const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  if (/[[\]()!+@\\]/.test(clean.replace(/(^|\/)@/g, "$1"))) return null;
  let out = "";
  let braces = 0;
  for (let at = 0; at < clean.length; at += 1) {
    const ch = clean[at]!;
    if (clean.startsWith("**/", at)) { out += "(?:.*/)?"; at += 2; }
    else if (clean.startsWith("**", at)) { out += ".*"; at += 1; }
    else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "{") { out += "(?:"; braces += 1; }
    else if (ch === "}" && braces) { out += ")"; braces -= 1; }
    else if (ch === "," && braces) out += "|";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return braces ? null : new RegExp(`^${out}$`);
}
