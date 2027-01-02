import { registerChatCacheCompactor } from "../../lib/chatCacheCompaction";
import React, { Suspense, useEffect, useMemo, useState, useRef, type CSSProperties } from "react";
import { CopySimple, Checks } from "@phosphor-icons/react";
import { useAppStore, type CodeBlockCopyButtonPosition } from "../../state/appStore";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import type { ShikiThemeData } from "../../theme/codeTheme";
import { codeThemeFingerprint, shikiThemeData, shikiThemeName, usesStockChatCodeColors } from "../../theme/codeTheme";
import { useActiveResolvedTheme } from "../../theme/useActiveTheme";
import { captureError } from "../../../shared/sentry/capture";
import { attachWorkerErrorHandlers, isOpaqueWorkerLoadError } from "../../lib/workerErrors";
import { isExpectedWebChunkNoise } from "../../lib/staleChunkReload";
import { isWebClientMode } from "../../lib/webClientMode";
import { createShikiHighlightEngine } from "./codeHighlighterEngine";
import type { CodeHighlightWorkerRequest, CodeHighlightWorkerResponse } from "./codeHighlighter.worker";
import { LRUCache } from "./lruCache";
import { ShellCodeBlockRunButton, ShellCodeBlockRunStatus, shellBlockHasRun } from "./ChatCodeBlockRun";
import { shellBlockDialect } from "./shellCodeBlockRun";
import { CODE_BLOCK_ACTION_BUTTON_CLASS, CODE_BLOCK_ACTION_BUTTON_STYLE } from "./codeBlockActionButton";

/* ── LRU cache for highlighted HTML ── */

const highlightCache = new LRUCache<string, string>(300);
export type CodeHighlight = { code: string; language: string; themeKey: string; html: string | null };
registerChatCacheCompactor(() => highlightCache.trimTo(32));

/**
 * The colours a block is highlighted with. Stock dark keeps Shiki's
 * `github-dark-dimmed`; every other theme (stock light included: the dark
 * token colours vanish on its light code box) brings its own, keyed by a string
 * that changes whenever its syntax colours do so a cached block never outlives
 * an edit to the theme.
 */
type CodeTheme = { key: string; data: ShikiThemeData | null };

const STOCK_CODE_THEME: CodeTheme = { key: "stock", data: null };
const codeThemeCache = new LRUCache<string, CodeTheme>(32);

/* ── Lazy module Web Worker (auto-terminates after 15 s idle) ── */

const WORKER_IDLE_TERMINATE_MS = 15_000;

let workerInstance: Worker | null = null;
let workerLoadPromise: Promise<Worker | null> | null = null;
let workerDisabled = false;
let workerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let workerReqSeq = 0;
const pendingWorkerRequests = new Map<number, (html: string) => void>();
const inFlightHighlights = new Map<string, Promise<string>>();

let fallbackEngine: ReturnType<typeof createShikiHighlightEngine> | null = null;
function getFallbackEngine() {
  if (!fallbackEngine) {
    fallbackEngine = createShikiHighlightEngine({
      onGrammarLoadError: (error, lang) => {
        if (!isExpectedWebChunkNoise(error)) {
          captureError(error, { fingerprint: ["code-highlighter", "grammar-load"], tags: { lang }, level: "warning", handled: true });
        }
      },
    });
  }
  return fallbackEngine;
}

function clearWorkerIdleTimer(): void {
  if (workerIdleTimer !== null) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
}

function terminateHighlightWorker(): void {
  clearWorkerIdleTimer();
  const active = workerInstance;
  workerInstance = null;
  workerLoadPromise = null;
  if (active) {
    active.onmessage = null;
    active.onerror = null;
    try {
      active.terminate();
    } catch {
      // ignore teardown errors
    }
  }
}

function scheduleWorkerIdleTerminate(): void {
  clearWorkerIdleTimer();
  if (!workerInstance || pendingWorkerRequests.size > 0) return;
  workerIdleTimer = setTimeout(() => {
    workerIdleTimer = null;
    if (pendingWorkerRequests.size === 0) {
      terminateHighlightWorker();
    }
  }, WORKER_IDLE_TERMINATE_MS);
}

function failHighlightWorker(error?: unknown): void {
  const firstFailure = !workerDisabled;
  workerDisabled = true;
  terminateHighlightWorker();
  if (
    firstFailure
    && error !== undefined
    && !(isWebClientMode() && isOpaqueWorkerLoadError(error))
    && !isExpectedWebChunkNoise(error)
  ) {
    captureError(error, {
      fingerprint: ["code-highlighter", "worker-init"],
      tags: { area: "code_highlighter" },
      level: "warning",
      handled: true,
    });
  }
  const waiters = Array.from(pendingWorkerRequests.values());
  pendingWorkerRequests.clear();
  for (const resolve of waiters) resolve("");
}

function canUseHighlightWorker(): boolean {
  return !workerDisabled
    && import.meta.env.MODE !== "test"
    && typeof window !== "undefined"
    && typeof Worker !== "undefined";
}

function acquireHighlightWorker(): Promise<Worker | null> {
  if (!canUseHighlightWorker()) return Promise.resolve(null);
  if (workerInstance) {
    clearWorkerIdleTimer();
    return Promise.resolve(workerInstance);
  }
  if (!workerLoadPromise) {
    workerLoadPromise = import("./codeHighlighter.worker?worker")
      .then(({ default: CodeHighlighterWorker }) => {
        if (!canUseHighlightWorker()) return null;
        const worker = new CodeHighlighterWorker();
        worker.onmessage = (event: MessageEvent<CodeHighlightWorkerResponse>) => {
          const { id, html } = event.data;
          const resolve = pendingWorkerRequests.get(id);
          if (resolve) {
            pendingWorkerRequests.delete(id);
            resolve(html);
          }
          if (pendingWorkerRequests.size === 0) scheduleWorkerIdleTerminate();
        };
        attachWorkerErrorHandlers(worker, "Code highlighter worker", (error) => {
          failHighlightWorker(error);
        });
        workerInstance = worker;
        return worker;
      })
      .catch((error: unknown) => {
        failHighlightWorker(error);
        return null;
      });
  }
  return workerLoadPromise;
}

async function runHighlightInWorkerOrFallback(
  code: string,
  language: string,
  themeData: ShikiThemeData | null,
): Promise<string> {
  const worker = await acquireHighlightWorker();
  if (worker && workerInstance === worker) {
    clearWorkerIdleTimer();
    const id = ++workerReqSeq;
    const html = await new Promise<string>((resolve) => {
      pendingWorkerRequests.set(id, resolve);
      const request: CodeHighlightWorkerRequest = { id, code, language, themeData };
      try {
        worker.postMessage(request);
      } catch (error: unknown) {
        pendingWorkerRequests.delete(id);
        failHighlightWorker(error);
        resolve("");
      }
    });
    if (html || !workerDisabled) return html;
  }
  return getFallbackEngine().highlight(code, language, themeData);
}

/* ── Highlight function ── */

function highlightCacheKey(code: string, language: string, themeKey: string): string {
  return `${themeKey}::${language}::${code}`;
}

/** Cached highlight for this exact block, if one was produced before; synchronous. */
function readCachedHighlight(code: string, language: string, themeKey: string): string | undefined {
  return highlightCache.get(highlightCacheKey(code, language, themeKey));
}

const STREAM_HIGHLIGHT_THROTTLE_MS = 120;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Append newly streamed plain text right before `</code>` inside the previous
 * Shiki HTML so the user sees every streamed character immediately with zero
 * `<PlainCodeFallback>` DOM swap flash while Shiki highlighting coalesces.
 */
function splicePlainSuffix(html: string, suffix: string): string | null {
  if (!suffix) return html;
  const closeAt = html.lastIndexOf("</code>");
  if (closeAt < 0) return null;
  return `${html.slice(0, closeAt)}${escapeHtml(suffix)}${html.slice(closeAt)}`;
}

async function highlightCode(
  code: string,
  language: string,
  codeTheme: CodeTheme,
  options: { skipCacheWrite?: boolean } = {},
): Promise<string> {
  const skipCacheWrite = Boolean(options.skipCacheWrite);
  const cacheKey = highlightCacheKey(code, language, codeTheme.key);
  const cached = highlightCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const existing = inFlightHighlights.get(cacheKey);
  if (existing) {
    const html = await existing;
    if (html && !skipCacheWrite) highlightCache.set(cacheKey, html);
    return html;
  }

  const job = runHighlightInWorkerOrFallback(code, language, codeTheme.data)
    .finally(() => {
      if (inFlightHighlights.get(cacheKey) === job) {
        inFlightHighlights.delete(cacheKey);
      }
    });
  inFlightHighlights.set(cacheKey, job);

  const html = await job;
  if (html && !skipCacheWrite) {
    highlightCache.set(cacheKey, html);
  }
  return html;
}

/* ── Diff preview (inline, for language-diff blocks) ── */

function DiffCodeBlock({ code }: { code: string }) {
  const lines = code.split(/\r?\n/);
  return (
    <div className="overflow-x-auto whitespace-pre font-mono text-[11px] leading-[1.6] text-[var(--chat-code-fg,var(--chat-code-fg-light))]">
      {lines.map((line, index) => {
        let style: CSSProperties = { color: "var(--chat-code-fg-light, color-mix(in srgb, var(--chat-code-fg) 70%, transparent))" };
        if (line.startsWith("+")) {
          style = {
            color: "var(--chat-code-fg-light, var(--color-diff-add))",
            background: "color-mix(in srgb, var(--color-diff-add) 8%, transparent)",
          };
        } else if (line.startsWith("-")) {
          style = {
            color: "var(--chat-code-fg-light, var(--color-diff-del))",
            background: "color-mix(in srgb, var(--color-diff-del) 8%, transparent)",
          };
        } else if (line.startsWith("@@")) {
          style = { color: "var(--chat-code-fg-light, color-mix(in srgb, var(--color-accent) 70%, transparent))" };
        }
        return (
          <div key={`${index}:${line}`} className="px-1 -mx-1" style={style}>
            {line}
          </div>
        );
      })}
    </div>
  );
}

/* ── Copy button ── */

/**
 * The block's controls: Copy, and Run when the block is a runnable shell
 * block (`leading`, drawn before Copy). Run mounts when the block takes focus,
 * which for a keyboard is Copy, so it sits after Copy in the DOM (forward Tab
 * reaches it) and before it on screen.
 */
function CodeCopyButton({ code, position, leading }: { code: string; position: CodeBlockCopyButtonPosition; leading?: React.ReactNode }) {
  const { copy, copied } = useCopyToClipboard();

  // "auto" wraps the button in a sticky row so it tracks the transcript scroll; top/bottom stay absolute.
  if (position === "auto") {
    return (
      <div
        className="pointer-events-none sticky top-2 z-10 flex justify-end gap-1 pr-2"
        // Controls, not reply text: a thread comment's quote must not read "Copy".
        data-thread-comment-ignore=""
        // -mb keeps the sticky row from pushing the code text down on its first line.
        style={{ marginBottom: -24 }}
      >
        <button
          type="button"
          className={`${CODE_BLOCK_ACTION_BUTTON_CLASS} opacity-0 group-hover/code:opacity-100 group-hover/code:backdrop-blur-sm [@media(hover:none)]:opacity-100`}
          style={CODE_BLOCK_ACTION_BUTTON_STYLE}
          onClick={() => void copy(code)}
          title={copied ? "Copied" : "Copy code"}
          aria-label={copied ? "Copied" : "Copy code"}
        >
          {copied ? <Checks size={10} weight="bold" /> : <CopySimple size={10} weight="regular" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
        {leading ? <div className="order-first flex empty:hidden">{leading}</div> : null}
      </div>
    );
  }

  const posClass = position === "bottom" ? "bottom-2 top-auto" : "top-2";

  const button = (
    <button
      type="button"
      data-thread-comment-ignore=""
      className={`${CODE_BLOCK_ACTION_BUTTON_CLASS} ${leading ? "" : `absolute right-2 z-10 ${posClass} `}opacity-0 group-hover/code:opacity-100 group-hover/code:backdrop-blur-sm [@media(hover:none)]:opacity-100`}
      style={CODE_BLOCK_ACTION_BUTTON_STYLE}
      onClick={() => void copy(code)}
      title={copied ? "Copied" : "Copy code"}
      aria-label={copied ? "Copied" : "Copy code"}
    >
      {copied ? <Checks size={10} weight="bold" /> : <CopySimple size={10} weight="regular" />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
  if (!leading) return button;
  return (
    <div className={`pointer-events-none absolute right-2 z-10 flex gap-1 ${posClass}`} data-thread-comment-ignore="">
      {button}
      <div className="order-first flex empty:hidden">{leading}</div>
    </div>
  );
}

/* ── Error boundary ── */

class CodeErrorBoundary extends React.Component<
  { fallback: React.ReactNode; children: React.ReactNode },
  { hasError: boolean }
> {
  constructor(props: { fallback: React.ReactNode; children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) return this.props.fallback;
    return this.props.children;
  }
}

/* ── Inner highlighted code (async state) ── */

/*
 * The plain fallback and shiki's output lay out identically: both are a <pre>
 * with the same font, size, line height, and wrapping around a <code>. Shiki
 * emits `<pre class="shiki"><code>…</code></pre>`; a bare <pre> would not wrap
 * (and takes the UA monospace size for its line boxes), so swapping the plain
 * block for the highlighted one used to change the block's height after the
 * row had been measured — the transcript moved under the reader. Same box,
 * only the colours change.
 */
const CODE_PRE_CLASS = "m-0 whitespace-pre-wrap break-words bg-transparent p-0 font-mono text-[11px] leading-[1.6]";
const HIGHLIGHTED_PRE_CLASS = [
  "shiki-highlighted",
  "[&_pre]:!m-0 [&_pre]:!p-0 [&_pre]:!bg-transparent [&_pre]:whitespace-pre-wrap [&_pre]:break-words",
  "[&_pre]:font-mono [&_pre]:text-[11px] [&_pre]:leading-[1.6]",
  "[&_code]:!bg-transparent [&_code]:!p-0 [&_code]:font-mono [&_code]:text-[11px] [&_code]:leading-[1.6]",
  "[&_.shiki]:!bg-transparent",
].join(" ");

const ShikiHtmlBlock = React.memo(function ShikiHtmlBlock({ html }: { html: string }) {
  return (
    <div
      className={HIGHLIGHTED_PRE_CLASS}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

function streamingHighlightPrefix(code: string): string {
  const lastNewline = code.lastIndexOf("\n");
  return lastNewline > 0 ? code.slice(0, lastNewline) : code;
}

function HighlightedCodeInner({
  code,
  language,
  codeTheme,
  streaming = false,
  streamingHighlightRef,
}: {
  code: string;
  language: string;
  codeTheme: CodeTheme;
  streaming?: boolean;
  streamingHighlightRef?: React.MutableRefObject<CodeHighlight | null>;
}) {
  // A cache hit renders highlighted on the first frame: a remounted row (a
  // virtualized row scrolling back in, a reopened chat) must not flash plain
  // code and then re-highlight at a different height.
  const [state, setState] = useState<CodeHighlight>(() => {
    const html = readCachedHighlight(code, language, codeTheme.key);
    const prefix = streamingHighlightRef?.current;
    if (html === undefined && !streaming && prefix && prefix.language === language
      && prefix.themeKey === codeTheme.key && code.slice(0, prefix.code.length) === prefix.code) return prefix;
    return { code, language, themeKey: codeTheme.key, html: html ?? null };
  });
  const mountedRef = useRef(true);
  const stateRef = useRef(state);
  stateRef.current = state;
  const latestRef = useRef({ code, language, codeTheme, streaming });
  latestRef.current = { code, language, codeTheme, streaming };
  const lastHighlightAtRef = useRef(0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSeqRef = useRef(0);

  const clearThrottle = () => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
  };

  const cachedHtml = readCachedHighlight(code, language, codeTheme.key);
  const exactStateHtml =
    state.code === code && state.language === language && state.themeKey === codeTheme.key
      ? state.html
      : null;

  // During streaming — and on the settled transition frame before the final
  // Shiki pass resolves — keep the settled highlighted HTML completely intact
  // in `ShikiHtmlBlock` (so the browser never re-parses `innerHTML` on every
  // token or flashes `<PlainCodeFallback>` when a fence closes) and render only
  // the trailing unhighlighted lines as a plain sibling `<pre><code>` text
  // node. For single-line growth before the first newline, splice the short
  // suffix inline.
  const hasHighlightedPrefix = Boolean(
    cachedHtml === undefined
    && !exactStateHtml
    && state.html
    && state.language === language
    && state.themeKey === codeTheme.key
    && state.code.length > 0
    && code.slice(0, state.code.length) === state.code,
  );
  const canAppendStreamingLines = Boolean(
    hasHighlightedPrefix
    && code[state.code.length] === "\n",
  );
  const streamingTailLines = canAppendStreamingLines ? code.slice(state.code.length + 1) : null;

  let displayHtml: string | null = null;
  if (cachedHtml !== undefined) {
    displayHtml = cachedHtml || null;
  } else if (exactStateHtml) {
    displayHtml = exactStateHtml;
  } else if (canAppendStreamingLines) {
    displayHtml = state.html;
  } else if (hasHighlightedPrefix && state.html) {
    displayHtml = splicePlainSuffix(state.html, code.slice(state.code.length));
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearThrottle();
    };
  }, []);

  useEffect(() => {
    const runHighlight = (
      reqCode: string,
      reqLang: string,
      reqTheme: CodeTheme,
      skipCacheWrite: boolean,
    ) => {
      const seq = ++requestSeqRef.current;
      lastHighlightAtRef.current = Date.now();
      void highlightCode(reqCode, reqLang, reqTheme, { skipCacheWrite }).then((result) => {
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        const next = { code: reqCode, language: reqLang, themeKey: reqTheme.key, html: result || null };
        if (streamingHighlightRef && result) {
          if (skipCacheWrite) streamingHighlightRef.current = next;
          else if (streamingHighlightRef.current === stateRef.current) streamingHighlightRef.current = null;
        }
        setState((previous) => (
          previous.code === reqCode
          && previous.language === reqLang
          && previous.themeKey === reqTheme.key
          && previous.html === (result || null)
            ? previous
            : next
        ));
      });
    };

    if (cachedHtml !== undefined) {
      // Invalidate any earlier uncached promise so it cannot overwrite state.
      requestSeqRef.current += 1;
      clearThrottle();
      return;
    }

    if (!streaming) {
      clearThrottle();
      runHighlight(code, language, codeTheme, false);
      return;
    }

    const targetCode = streamingHighlightPrefix(code);
    const currentState = stateRef.current;
    if (
      currentState.code === targetCode
      && currentState.language === language
      && currentState.themeKey === codeTheme.key
      && currentState.html !== null
    ) {
      return;
    }

    const elapsed = Date.now() - lastHighlightAtRef.current;
    if (lastHighlightAtRef.current === 0 || elapsed >= STREAM_HIGHLIGHT_THROTTLE_MS) {
      clearThrottle();
      runHighlight(targetCode, language, codeTheme, true);
      return;
    }

    if (throttleTimerRef.current === null) {
      throttleTimerRef.current = setTimeout(() => {
        throttleTimerRef.current = null;
        if (!mountedRef.current) return;
        const latest = latestRef.current;
        if (readCachedHighlight(latest.code, latest.language, latest.codeTheme.key) !== undefined) return;
        const nextTarget = latest.streaming ? streamingHighlightPrefix(latest.code) : latest.code;
        runHighlight(nextTarget, latest.language, latest.codeTheme, latest.streaming);
      }, Math.max(16, STREAM_HIGHLIGHT_THROTTLE_MS - elapsed));
    }
  }, [cachedHtml, code, language, codeTheme, streaming, streamingHighlightRef]);

  if (!displayHtml) {
    return <PlainCodeFallback code={code} />;
  }

  if (streamingTailLines !== null) {
    return (
      <>
        <ShikiHtmlBlock html={displayHtml} />
        <PlainCodeFallback code={streamingTailLines || "\n"} />
      </>
    );
  }

  return <ShikiHtmlBlock html={displayHtml} />;
}

/* ── Plain code fallback ── */

function PlainCodeFallback({ code }: { code: string }) {
  return (
    <pre className={CODE_PRE_CLASS}>
      <code className="font-mono text-[11px] leading-[1.6] text-[var(--chat-code-fg,var(--chat-code-fg-light))]">
        {code}
      </code>
    </pre>
  );
}

/* ── Exported component ── */

export const HighlightedCode = React.memo(function HighlightedCode({
  code,
  language,
  runnable = false,
  streaming = false,
  streamingHighlightRef,
}: {
  code: string;
  language: string;
  /**
   * A settled block of a chat reply: a shell block may offer Run. The Run
   * control mounts only once the block is pointed at or focused, so an
   * untouched block costs nothing beyond this flag.
   */
  runnable?: boolean;
  /**
   * True while this block's fence is still streaming tokens. Coalesces Shiki
   * passes, keeps the previous highlighted DOM alive with the live suffix
   * instead of flashing `<PlainCodeFallback>`, and skips global LRU writes so
   * intermediate prefixes never evict settled blocks across other chats.
   */
  streaming?: boolean;
  streamingHighlightRef?: React.MutableRefObject<CodeHighlight | null>;
}) {
  const copyButtonPosition = useAppStore((s) => s.codeBlockCopyButtonPosition);
  const resolvedTheme = useActiveResolvedTheme();
  const codeTheme = useMemo<CodeTheme>(() => {
    if (usesStockChatCodeColors(resolvedTheme)) return STOCK_CODE_THEME;
    // A transcript can mount many code blocks together. Reuse the contrast
    // calculation for the same palette and invalidate it when the theme changes.
    const key = codeThemeFingerprint(resolvedTheme);
    const cached = codeThemeCache.get(key);
    if (cached) return cached;
    const theme = { key, data: { ...shikiThemeData(resolvedTheme), name: shikiThemeName(resolvedTheme) } };
    codeThemeCache.set(key, theme);
    return theme;
  }, [resolvedTheme]);
  const trimmedCode = code.replace(/\n$/, "");
  const isDiff = language === "diff";
  const shellBlock = runnable && shellBlockDialect(language) !== null;
  // A block already run (it scrolled away, or the chat was switched) comes back armed.
  const [runArmed, setRunArmed] = useState(() => shellBlock && shellBlockHasRun(language, trimmedCode));
  const armRun = shellBlock && !runArmed ? () => setRunArmed(true) : undefined;
  const showRun = shellBlock && runArmed;
  // `overflow-hidden` traps `position: sticky` inside the block, so drop it when the copy button
  // needs to track the transcript scroll. The border + border-radius still render the rounded corners;
  // content naturally pads within the block so nothing visibly bleeds past them.
  const outerOverflowClass = copyButtonPosition === "auto" ? "" : "overflow-hidden";

  return (
    // Code reads left to right even inside a right-to-left list or quote.
    <div
      dir="ltr"
      className={`group/code relative my-3 rounded-[10px] border border-[color:var(--chat-code-border)] bg-[var(--chat-code-bg,var(--chat-code-bg-light))] ${outerOverflowClass}`.trim()}
      onPointerEnter={armRun}
      onFocus={armRun}
    >
      <CodeCopyButton
        code={trimmedCode}
        position={copyButtonPosition}
        leading={showRun ? <ShellCodeBlockRunButton code={trimmedCode} language={language} /> : undefined}
      />
      <div className="overflow-x-auto whitespace-pre-wrap break-words px-4 py-3">
        {isDiff ? (
          <DiffCodeBlock code={trimmedCode} />
        ) : (
          <CodeErrorBoundary fallback={<PlainCodeFallback code={trimmedCode} />}>
            <Suspense fallback={<PlainCodeFallback code={trimmedCode} />}>
              <HighlightedCodeInner code={trimmedCode} language={language} codeTheme={codeTheme} streaming={streaming} streamingHighlightRef={streamingHighlightRef} />
            </Suspense>
          </CodeErrorBoundary>
        )}
      </div>
      {showRun ? <ShellCodeBlockRunStatus code={trimmedCode} language={language} /> : null}
    </div>
  );
});
