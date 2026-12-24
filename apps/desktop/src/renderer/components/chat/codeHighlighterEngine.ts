import type { Element as HastElement, Root as HastRoot } from "hast";
import type { BundledLanguage, GrammarState as ShikiGrammarState } from "shiki";
import type { ShikiThemeData } from "../../theme/codeTheme";

export const SUPPORTED_LANGUAGES: readonly BundledLanguage[] = [
  "typescript", "javascript", "jsx", "tsx", "python", "rust", "go",
  "java", "bash", "shell", "json", "yaml", "html", "css", "sql",
  "markdown", "diff", "c", "cpp", "ruby", "php", "swift", "kotlin",
];

/** The short names agents write after a fence. */
const LANGUAGE_ALIASES: Readonly<Record<string, BundledLanguage>> = {
  ts: "typescript", mts: "typescript", cts: "typescript", js: "javascript", mjs: "javascript", cjs: "javascript",
  py: "python", rs: "rust", golang: "go", sh: "bash", zsh: "bash", console: "bash", yml: "yaml", jsonc: "json",
  md: "markdown", patch: "diff", "c++": "cpp", rb: "ruby", kt: "kotlin",
};

export const DEFAULT_SHIKI_THEME = "github-dark-dimmed";

type ShikiHighlighter = {
  codeToHtml(code: string, options: { lang: string; theme: string }): string;
  codeToHast(code: string, options: { lang: string; theme: string; grammarState?: ShikiGrammarState }): HastRoot;
  getLastGrammarState(element: HastRoot): ShikiGrammarState | undefined;
  loadTheme(theme: ShikiThemeData): Promise<void>;
  loadLanguage(...langs: BundledLanguage[]): Promise<void>;
  hastToHtml(node: HastRoot | HastElement): string;
};

type StreamingHighlight = {
  lang: string;
  themeName: string;
  settled: string;
  settledHtml: string;
  state: ShikiGrammarState | undefined;
};

const MAX_STREAMING_HIGHLIGHTS = 4;

export function isSupportedShikiLanguage(language: string): language is BundledLanguage {
  return (SUPPORTED_LANGUAGES as readonly string[]).includes(language);
}

function findCodeElement(root: HastRoot): HastElement | null {
  const pre = root.children.find((node): node is HastElement => node.type === "element" && node.tagName === "pre");
  const code = pre?.children.find((node): node is HastElement => node.type === "element" && node.tagName === "code");
  return code ?? null;
}

function lineElements(root: HastRoot): HastElement[] | null {
  const code = findCodeElement(root);
  return code ? code.children.filter((node): node is HastElement => node.type === "element") : null;
}

export type HighlightEngineOptions = {
  onGrammarLoadError?: (error: unknown, lang: BundledLanguage) => void;
};

export function createShikiHighlightEngine(options: HighlightEngineOptions = {}) {
  const loadedThemeNames = new Set<string>();
  const languageLoads = new Map<string, Promise<void>>();
  const streamingHighlights: StreamingHighlight[] = [];
  let highlighterPromise: Promise<ShikiHighlighter> | null = null;

  function getHighlighter(): Promise<ShikiHighlighter> {
    if (!highlighterPromise) {
      highlighterPromise = import("shiki").then(async (shiki) => {
        const highlighter = await shiki.createHighlighter({
          themes: [DEFAULT_SHIKI_THEME],
          langs: [],
          engine: shiki.createJavaScriptRegexEngine(),
        });
        return Object.assign(highlighter, { hastToHtml: shiki.hastToHtml });
      }).catch((error) => {
        highlighterPromise = null;
        throw error;
      });
    }
    return highlighterPromise;
  }

  function ensureLanguage(highlighter: ShikiHighlighter, lang: BundledLanguage): Promise<void> {
    let load = languageLoads.get(lang);
    if (!load) {
      load = highlighter.loadLanguage(lang).catch((error: unknown) => {
        languageLoads.delete(lang);
        options.onGrammarLoadError?.(error, lang);
        throw error;
      });
      languageLoads.set(lang, load);
    }
    return load;
  }

  function renderIncrementally(highlighter: ShikiHighlighter, code: string, lang: string, themeName: string): string | null {
    const lastNewline = code.lastIndexOf("\n");
    const settled = code.slice(0, lastNewline + 1);
    const tail = code.slice(lastNewline + 1);

    let base: StreamingHighlight | null = null;
    for (const entry of streamingHighlights) {
      if (entry.lang !== lang || entry.themeName !== themeName || !settled.startsWith(entry.settled)) continue;
      if (!base || entry.settled.length > base.settled.length) base = entry;
    }

    let settledHtml = base?.settledHtml ?? "";
    let state = base?.state;
    const fresh = settled.slice(base?.settled.length ?? 0);
    if (fresh) {
      // Strip exactly one Shiki line delimiter. Keep the raw prefix for
      // matching, including CRLF, and leave any incomplete CR in the tail.
      const linesToRender = fresh.slice(0, fresh.endsWith("\r\n") ? -2 : -1);
      const hast = highlighter.codeToHast(linesToRender, { lang, theme: themeName, grammarState: state });
      const lines = lineElements(hast);
      if (!lines) return null;
      if (lang !== "text") state = highlighter.getLastGrammarState(hast);
      const freshHtml = lines.map((line) => highlighter.hastToHtml(line)).join("\n");
      settledHtml = settledHtml ? `${settledHtml}\n${freshHtml}` : freshHtml;
    }

    if (base) streamingHighlights.splice(streamingHighlights.indexOf(base), 1);
    streamingHighlights.push({ lang, themeName, settled, settledHtml, state });
    if (streamingHighlights.length > MAX_STREAMING_HIGHLIGHTS) streamingHighlights.shift();

    const tailHast = highlighter.codeToHast(tail, { lang, theme: themeName, grammarState: state });
    const tailLine = lineElements(tailHast)?.[0];
    const codeElement = findCodeElement(tailHast);
    if (!tailLine || !codeElement) return null;
    const tailLineHtml = highlighter.hastToHtml(tailLine);
    codeElement.children = [];
    const shell = highlighter.hastToHtml(tailHast);
    const closeAt = shell.lastIndexOf("</code>");
    if (closeAt < 0) return null;
    const bodyHtml = settledHtml ? `${settledHtml}\n${tailLineHtml}` : tailLineHtml;
    return `${shell.slice(0, closeAt)}${bodyHtml}${shell.slice(closeAt)}`;
  }

  function renderHighlightedHtml(highlighter: ShikiHighlighter, code: string, lang: string, themeName: string): string {
    try {
      const html = renderIncrementally(highlighter, code, lang, themeName);
      if (html !== null) return html;
    } catch {
      streamingHighlights.length = 0;
    }
    return highlighter.codeToHtml(code, { lang, theme: themeName });
  }

  async function highlight(code: string, language: string, themeData: ShikiThemeData | null): Promise<string> {
    let highlighter: ShikiHighlighter;
    try {
      highlighter = await getHighlighter();
    } catch {
      return "";
    }
    const named = LANGUAGE_ALIASES[language.toLowerCase()] ?? language.toLowerCase();
    const lang = isSupportedShikiLanguage(named) ? named : "text";
    if (lang !== "text") {
      try {
        await ensureLanguage(highlighter, lang);
      } catch {
        return "";
      }
    }

    let themeName = DEFAULT_SHIKI_THEME;
    if (themeData) {
      themeName = themeData.name;
      if (!loadedThemeNames.has(themeName)) {
        try {
          await highlighter.loadTheme(themeData);
          loadedThemeNames.add(themeName);
        } catch {
          return "";
        }
      }
    }

    try {
      return renderHighlightedHtml(highlighter, code, lang, themeName);
    } catch {
      return "";
    }
  }

  return { highlight };
}
