import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { createRemarkCachedParse, remarkCachedParse } from "./remarkCachedParse";
import { remarkBareAdeLinks } from "./remarkBareAdeLinks";
import { remarkBareLinkSuffix } from "./remarkBareLinkSuffix";
import { Checks, Code, CopySimple, Eye } from "@phosphor-icons/react";
import { isSwarmBoardLink } from "./teamBoard/teamBoardModel";
import { SwarmBoardLink } from "./teamBoard/SwarmBoardLink";

import { openFence, SCENE_FENCE_LANGUAGE, sceneScopeKeyFor } from "../../../shared/chatScene";
import { MermaidDiagram } from "../shared/MermaidDiagram";
import {
  parseProofCitationUrl,
  parseProofCompareBlock,
  PROOF_COMPARE_FENCE_LANGUAGE,
} from "../../../shared/proofCitation";
import { cn } from "../ui/cn";
import { useChatChromeTint } from "./chatAppearance";
import { ChatExternalLink, RTL_FOLLOWS_FIRST_BLOCK_CLASS, RTL_TABLE_FOLLOWS_FIRST_CELL_CLASS, chatMarkdownUrlTransform } from "./chatMarkdown";
import {
  inlineCodeWorkspacePath,
  isExternalHref,
  resolveWorkspacePathFromHref,
  type WorkspacePathLocation,
} from "./chatWorkspacePaths";
import { HighlightedCode, type CodeHighlight } from "./CodeHighlighter";
import { MarkdownRenderBoundary } from "./ChatRenderBoundary";
import { MarkdownTableFrame } from "./MarkdownTable";
import { CODE_BLOCK_ACTION_BUTTON_CLASS, CODE_BLOCK_ACTION_BUTTON_STYLE } from "./codeBlockActionButton";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { showToast } from "../app/toast/toastStore";
import { keepWindowsPathBackslashes, normalizeMathDelimiters } from "./chatMath";
import { MathFormula } from "./MathFormula";
import { ProofCitationFigure, ProofCompareFigure } from "./ChatProofCitation";
import { ChatInlineMedia } from "./ChatInlineMedia";
import { SceneAnswerContext, SceneFrame } from "./SceneFrame";
import {
  peekChatImageDimensions,
  rememberChatImageDimensions,
  reservedChatImageStyle,
} from "./chatImageDimensions";
import { TranscriptChip } from "./ChipText";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { useChatLinkContextMenu } from "./useChatLinkContextMenu";
import { WorkspacePathLink } from "./WorkspacePathLink";
import { useChatLinkOpener } from "./useChatLinkOpener";
import { chipFromDeeplinkTarget, isKnownDeeplinkTarget } from "../../../shared/chips";
import { parseDeeplink } from "../../../shared/deeplinks";
import {
  remarkThreadEntities,
  ThreadEntityNode,
  THREAD_ENTITY_TAG,
  useThreadEntityLookup,
} from "./threadEntities";

/* ── Markdown renderer ── */

type MarkdownComponents = React.ComponentProps<typeof ReactMarkdown>["components"];

/**
 * Per-block runtime flags read inside the memoized `components.code` override.
 *
 * Keeping these in a context instead of `components`'s `useMemo` dependency
 * list lets `components` keep a stable object & function-component identity
 * when `sceneStreaming`, `sceneLive`, `sceneAnswer`, `runnableCode`, or
 * `sceneScopeKey` change — so React updates `<SceneFrame>` / `<HighlightedCode>`
 * in place instead of unmounting and reloading live scene iframes at turn end,
 * fence close, or scene reply.
 */
type MarkdownCodeRuntime = {
  sceneScopeKey?: string;
  sceneAnswer: string | null;
  sceneLive?: boolean;
  sceneStreaming: boolean;
  runnableCode: boolean;
  previewMarkdownFences: boolean;
  settledHasStreamingMermaid: boolean;
  streamingMermaidBodyRef: React.RefObject<string | null>;
  streamingHighlightRef?: React.MutableRefObject<CodeHighlight | null>;
  onOpenWorkspacePath?: (path: string | WorkspacePathLocation) => void;
};

const EMPTY_MERMAID_REF: React.RefObject<string | null> = { current: null };
const MarkdownCodeRuntimeContext = createContext<MarkdownCodeRuntime>({
  sceneAnswer: null,
  sceneStreaming: false,
  runnableCode: false,
  previewMarkdownFences: false,
  settledHasStreamingMermaid: false,
  streamingMermaidBodyRef: EMPTY_MERMAID_REF,
});

/**
 * The link that a code span sits in. Its file name must not become a second
 * link there: the outer link owns the click, the icon and the download.
 */
const EnclosingLinkContext = createContext<"file" | "site" | null>(null);

function MarkdownCodeElement({
  className,
  children,
  neu,
  bubble,
  thought,
  openWorkspacePath,
}: {
  className?: string;
  children?: React.ReactNode;
  neu: boolean;
  bubble: boolean;
  thought: boolean;
  openWorkspacePath: (path: WorkspacePathLocation) => void;
}) {
  const {
    sceneScopeKey,
    sceneAnswer,
    sceneLive,
    sceneStreaming,
    runnableCode,
    previewMarkdownFences,
    streamingMermaidBodyRef,
    streamingHighlightRef,
    onOpenWorkspacePath,
  } = useContext(MarkdownCodeRuntimeContext);
  const enclosingLink = useContext(EnclosingLinkContext);
  const text = String(children ?? "");
  // remark-math hands formulas over as code with these classes.
  const classes = typeof className === "string" ? className.split(/\s+/) : [];
  if (classes.includes("language-math")) {
    return <MathFormula tex={text} display={classes.includes("math-display")} />;
  }
  const isBlock = /\n/.test(text) || (typeof className === "string" && className.length > 0);
  const workspacePath = isBlock || enclosingLink ? null : inlineCodeWorkspacePath(text);
  const language = typeof className === "string"
    ? (className.match(/language-([^\s]+)/)?.[1] ?? "text")
    : "text";
  if (isBlock && language === PROOF_COMPARE_FENCE_LANGUAGE) {
    const block = parseProofCompareBlock(text);
    // A block that names no pair renders as the code it is.
    if (block) return <ProofCompareFigure block={block} />;
  }
  // Scenes are not gated on a render context: any agent may draw, and the
  // sandbox rather than the caller is what makes that safe.
  if (isBlock && language === SCENE_FENCE_LANGUAGE) {
    // Per FENCE, not per row: two scenes in one message are two pictures,
    // and a shared key made them overwrite each other's still.
    return (
      <SceneFrame
        source={text}
        scopeKey={sceneScopeKey ? sceneScopeKeyFor(sceneScopeKey, text) : null}
        answeredText={sceneAnswer}
        live={sceneLive}
        streaming={sceneStreaming}
      />
    );
  }
  // Replies draw their diagrams; a fence in the user's own message stays the
  // source they wrote (and a diagram has no background that suits the
  // accent bubble). Tool calls render elsewhere and are untouched.
  const isStreamingMermaid = isBlock && language === "mermaid" && !bubble && text.trimEnd() === streamingMermaidBodyRef.current;
  if (isBlock && language === "mermaid" && !bubble && !isStreamingMermaid) {
    return (
      <MermaidDiagram
        source={text}
        variant="chat"
        renderCode={(code) => <HighlightedCode code={code} language="mermaid" />}
      />
    );
  }
  if (isBlock && previewMarkdownFences && MARKDOWN_FENCE_LANGUAGE.test(language)) {
    return <MarkdownFenceBlock code={text} streaming={Boolean(sceneLive)} onOpenWorkspacePath={onOpenWorkspacePath} />;
  }
  return isBlock ? (
    <HighlightedCode
      code={text}
      language={language}
      streaming={isStreamingMermaid}
      streamingHighlightRef={streamingHighlightRef}
      runnable={runnableCode && !sceneLive && !bubble && !thought}
    />
  ) : workspacePath ? (
    <WorkspacePathLink code neutral={neu} copyText={text.trim()} workspacePath={workspacePath} onOpen={() => openWorkspacePath(workspacePath)}>
      {children}
    </WorkspacePathLink>
  ) : enclosingLink === "file" ? (
    <code dir="auto" className="font-mono text-[length:calc(var(--chat-font-size)*11/14)]">{children}</code>
  ) : (
    <code
      // Isolated, so an identifier inside a right-to-left sentence keeps
      // its own order and does not reorder the words around it.
      dir="auto"
      className={
        neu
          // Wrap at the token, not inside it: `break-all` split identifiers
          // mid-word ("technic|alDetail"). `anywhere` breaks only a token
          // too long for a line of its own.
          ? "whitespace-normal [overflow-wrap:anywhere] rounded-md border border-(color:--chat-ink)/[0.1] bg-(color:--chat-inline-code-bg) px-1.5 py-0.5 font-mono text-[length:calc(var(--chat-font-size)*11/14)] text-(color:--chat-ink)/90"
          : "whitespace-normal [overflow-wrap:anywhere] rounded-md border border-(color:--chat-ink)/[0.08] bg-(color:--chat-inline-code-bg) px-1.5 py-0.5 font-mono text-[length:calc(var(--chat-font-size)*11/14)] text-fg/90 [[data-theme=light]_&]:text-fg"
      }
    >
      {children}
    </code>
  );
}

/** A hast node, as react-markdown hands it to a component override. */
type MarkdownNode = { type?: string; tagName?: string; properties?: Record<string, unknown>; children?: MarkdownNode[] };

/**
 * True when a paragraph holds an `ade-proof://` image. The proof figure is
 * block content, and a paragraph cannot contain it.
 */
function paragraphHasProofCitation(node: MarkdownNode | undefined): boolean {
  return (node?.children ?? []).some((child) =>
    child.type === "element"
    && child.tagName === "img"
    && parseProofCitationUrl(typeof child.properties?.src === "string" ? child.properties.src : null) !== null);
}

/** The workspace file a code span names, or null. One rule for file chips and line follow-ups. */
function workspaceFilePathOf(code: string): string | null {
  return inlineCodeWorkspacePath(code)?.path ?? null;
}

/**
 * A single markdown parse+render, memoized on `(markdown, components)`.
 *
 * Split out of `MarkdownBlock` for the paced reveal: while a message streams,
 * the settled prefix and the growing tail render as two bodies inside ONE
 * prose container. The settled body's props are unchanged frame to frame, so
 * this memo bails out and only the short tail is re-parsed at 60 Hz — the
 * whole-message re-parse per paint is what made pacing unaffordable.
 */
/** A link target written as a path: absolute, home or dot relative, or shortened with `...`. */
function isPathShapedHref(href: string): boolean {
  const trimmed = href.trim();
  return /^(?:\/|\.{1,2}\/|~(?:\/|$))/.test(trimmed) || /\/(?:\.\.\.|…)(?:\/|$)/.test(trimmed);
}

const OPEN_CODE_FENCE = /^(`{3,}|~{3,})([^\n]*)\n/;
/** A Markdown link reference or footnote definition line: `[label]: destination`. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*\S/;
/** A fence line; a backtick fence's info string may not hold a backtick. */
const FENCE_LINE = /^ {0,3}(?:(`{3,})[^`]*$|(~{3,}))/;

/** Whether `markdown` defines a reference outside its code fences. */
function hasReferenceDefinition(markdown: string): boolean {
  if (!markdown.includes("]:")) return false;
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const match = FENCE_LINE.exec(line);
    const marker = match?.[1] ?? match?.[2];
    if (fence) {
      // A fence closes on a run of its own character at least as long.
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    } else if (marker) {
      fence = marker;
    } else if (REFERENCE_DEFINITION.test(line)) {
      return true;
    }
  }
  return false;
}
/** Fences drawn by their own components, never through the plain code path. */
const SPECIAL_FENCE_LANGUAGES = new Set(["math", "mermaid", SCENE_FENCE_LANGUAGE, PROOF_COMPARE_FENCE_LANGUAGE]);

/**
 * The code block a markdown tail draws when the whole tail is one fenced code
 * block that has not closed yet: the same text and language the parser hands
 * the `code` component (the body, ending in one line break). Null for anything
 * else, which parses as usual.
 */
export function streamingOpenCodeFence(tail: string): { code: string; language: string } | null {
  const opening = OPEN_CODE_FENCE.exec(tail);
  if (!opening) return null;
  const fence = opening[1]!;
  const info = opening[2]!;
  if (fence[0] === "`" && info.includes("`")) return null;
  const language = info.trim().split(/\s+/)[0] ?? "";
  if (SPECIAL_FENCE_LANGUAGES.has(language)) return null;
  const body = tail.slice(opening[0].length);
  const closing = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*\\r?$`);
  for (const line of body.split("\n")) {
    if (closing.test(line)) return null;
  }
  return { code: `${body.replace(/\n$/, "")}\n`, language: language || "text" };
}

/** An inline workspace image, on the chat's own machine and lane. */
function ScopedChatInlineMedia({ src, alt, onOpen }: { src: string; alt: string; onOpen: (path: string) => void }) {
  const scope = useChatRuntimeScope();
  const { sceneScopeKey } = useContext(MarkdownCodeRuntimeContext);
  return <ChatInlineMedia src={src} alt={alt} pin={scope.pin} laneId={scope.laneId} cacheVersion={sceneScopeKey} onOpen={onOpen} />;
}

/** A `markdown` / `md` fence, which a settled reply can show rendered. */
const MARKDOWN_FENCE_LANGUAGE = /^(?:markdown|md)$/i;

/**
 * A Markdown fence in an agent reply, with a Code / Preview toggle. It opens
 * as code and stays code while its turn streams: half a document previews as
 * the wrong one. Copy always copies the fence's source, in either view.
 *
 * The preview renders through `MarkdownBlock` with fence previews off, so a
 * Markdown fence inside the preview is drawn as code and nesting stops at one
 * level.
 */
function MarkdownFenceBlock({
  code,
  streaming,
  onOpenWorkspacePath,
}: {
  code: string;
  streaming: boolean;
  onOpenWorkspacePath?: (path: string | WorkspacePathLocation) => void;
}) {
  const [preview, setPreview] = useState(false);
  const rendered = preview && !streaming;
  const source = code.replace(/\n$/, "");
  const label = rendered ? "Show Markdown source" : "Show rendered Markdown";
  return (
    <div className="my-3" data-markdown-fence="">
      <div
        className="flex h-6 items-center justify-between gap-2 ps-1"
        // Controls, not reply text: a thread comment's quote must not read "Preview".
        data-thread-comment-ignore=""
      >
        <span className="font-mono text-[10px] text-(color:--chat-ink)/45">markdown</span>
        {streaming ? null : (
          <button
            type="button"
            className={CODE_BLOCK_ACTION_BUTTON_CLASS}
            style={CODE_BLOCK_ACTION_BUTTON_STYLE}
            onClick={() => setPreview((value) => !value)}
            aria-pressed={rendered}
            aria-label={label}
            title={label}
          >
            {rendered ? <Code size={10} weight="regular" /> : <Eye size={10} weight="regular" />}
            <span>{rendered ? "Code" : "Preview"}</span>
          </button>
        )}
      </div>
      {rendered ? (
        <MarkdownFencePreview source={source} onOpenWorkspacePath={onOpenWorkspacePath} />
      ) : (
        // The fence's own row carries the gap above; the code block keeps the one below.
        <div className="[&>div]:mt-1 [&>div]:mb-0">
          <HighlightedCode code={code} language="markdown" streaming={streaming} />
        </div>
      )}
    </div>
  );
}

function MarkdownFencePreview({
  source,
  onOpenWorkspacePath,
}: {
  source: string;
  onOpenWorkspacePath?: (path: string | WorkspacePathLocation) => void;
}) {
  const { copy, copied } = useCopyToClipboard();
  return (
    <div
      data-markdown-fence-preview=""
      className="group/code relative mt-1 rounded-[10px] border border-[color:var(--chat-code-border)] px-4 py-3"
    >
      <button
        type="button"
        data-thread-comment-ignore=""
        className={`${CODE_BLOCK_ACTION_BUTTON_CLASS} absolute right-2 top-2 z-10 opacity-0 group-hover/code:opacity-100 group-focus-within/code:opacity-100 [@media(hover:none)]:opacity-100`}
        style={CODE_BLOCK_ACTION_BUTTON_STYLE}
        onClick={() => {
          void copy(source).then((ok) => {
            if (ok) return;
            showToast({
              tone: "error",
              title: "Couldn't copy the Markdown",
              message: "The clipboard didn't take it. Click the window and try again.",
              report: { surface: "chat_markdown_fence_copy", code: "chat_markdown_fence_copy_failed" },
            });
          });
        }}
        title={copied ? "Copied" : "Copy code"}
        aria-label={copied ? "Copied" : "Copy code"}
      >
        {copied ? <Checks size={10} weight="bold" /> : <CopySimple size={10} weight="regular" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
      <MarkdownBlock markdown={source} onOpenWorkspacePath={onOpenWorkspacePath} markdownFencePreview={false} />
    </div>
  );
}

const MarkdownBody = React.memo(function MarkdownBody({
  markdown,
  source,
  components,
  remarkPlugins,
}: {
  /** Parser input (`prepareMarkdown` output). */
  markdown: string;
  /** The text as written; the fallback shows this, without the doubled path backslashes. */
  source: string;
  components: MarkdownComponents;
  remarkPlugins: React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"];
}) {
  if (markdown.length === 0) return null;
  // A plugin or component that throws on this text shows the text plain,
  // instead of taking the row, the chat and the Work route down with it.
  return (
    <MarkdownRenderBoundary markdown={source}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        urlTransform={chatMarkdownUrlTransform}
        components={components}
      >
        {markdown}
      </ReactMarkdown>
    </MarkdownRenderBoundary>
  );
});

/**
 * The parse cache is keyed by text alone, so a body parsed without math (a
 * user's bubble) keeps its own: a reply with the same text would otherwise
 * hand it a tree with the math already in it.
 */
// Smaller than the replies' cache: only user bubbles that read as markdown parse here.
const remarkCachedParseNoMath = createRemarkCachedParse({ maxTrees: 200 });

/** Windows paths keep their backslashes; `math` also rewrites the `$` that are math to `$$`. */
function prepareMarkdown(markdown: string, math: boolean): string {
  const withPaths = keepWindowsPathBackslashes(markdown);
  return math ? normalizeMathDelimiters(withPaths) : withPaths;
}

/** One settled piece of a streaming reply: rewritten and parsed when it settles, then memoized. */
const SettledMarkdownSegment = React.memo(function SettledMarkdownSegment({
  markdown,
  components,
  remarkPlugins,
  math,
}: {
  markdown: string;
  components: MarkdownComponents;
  remarkPlugins: React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"];
  math: boolean;
}) {
  const mathMarkdown = useMemo(() => prepareMarkdown(markdown, math), [markdown, math]);
  return <MarkdownBody markdown={mathMarkdown} source={markdown} components={components} remarkPlugins={remarkPlugins} />;
});

export const MarkdownBlock = React.memo(function MarkdownBlock({
  markdown,
  settledSegments,
  tailMarkdown,
  onOpenWorkspacePath,
  sceneScopeKey,
  sceneLive,
  runnableCode = false,
  markdownFencePreview = true,
  tone,
}: {
  markdown: string;
  /**
   * `markdown` cut into pieces that each parse on their own (a paced row's
   * settled blocks, `useSplitRevealed`). When given, each piece renders as its
   * own memoized body, so a newly settled block parses alone instead of the
   * whole reply again.
   */
  settledSegments?: readonly string[];
  /**
   * Growing tail of a paced reveal, rendered as a second body in the same
   * prose flow. Absent on every settled row — which then renders exactly one
   * body, identical to the pre-pacing output.
   */
  tailMarkdown?: string;
  onOpenWorkspacePath?: (path: string | WorkspacePathLocation) => void;
  /**
   * What names the ROW a scene in this body belongs to, on disk.
   *
   * Not the render key: a scene's still is a file in the project, looked up
   * again on every reopen, and the render key moves when the transcript is
   * rebuilt from a different window of events. See `sceneRowIdentity`.
   *
   * Absent means this body's scenes leave no picture behind — the honest answer
   * for a caller with no row identity.
   */
  sceneScopeKey?: string;
  /**
   * True while the turn that produced this body is still streaming. A scene
   * runs only while its own turn is live; afterwards it is snapshotted so
   * scrollback never re-executes generated code.
   */
  sceneLive?: boolean;
  /**
   * The body of a settled assistant reply: its shell code blocks may offer
   * Run (`ChatCodeBlockRun`). Off for everything else, including a reply
   * whose turn is still streaming.
   */
  runnableCode?: boolean;
  /**
   * Offer a Code / Preview toggle on `markdown` / `md` fences (agent replies;
   * never a user's own message or reasoning). The preview turns it off for
   * the body it renders, so previews never nest.
   */
  markdownFencePreview?: boolean;
  /**
   * `thought`: reasoning text (Thought rows, the live thinking block). Smaller
   * and muted, and a thematic break draws as a paragraph gap rather than a
   * rule: reasoning fragments are joined with `---`
   * (`mergeReasoningTextFragments`), and a full-width rule between each one
   * read as a divider instead of one continuous thought.
   *
   * `bubble`: a markdown brief inside the user's message bubble. Always the
   * neutral white palette (the bubble is the accent colour), body-sized. Never
   * typeset as math: a person's `$5 and $10` or `$HOME/$PATH` is what they
   * typed, so `$…$` and `$$…$$` stay as source.
   */
  tone?: "thought" | "bubble";
}) {
  const thought = tone === "thought";
  const bubble = tone === "bubble";
  const previewMarkdownFences = markdownFencePreview && !thought && !bubble;
  const math = !bubble;
  // This component knows both halves of "still arriving", so it answers the
  // question once instead of handing the frame two flags to combine. Fence
  // state is read over the WHOLE body — settled prose plus the growing tail —
  // so a fence that opens in one and closes in the other is read as one fence.
  // Every scene in the body is held while the last one is open; a message with
  // two scenes mounts both a tick later rather than mounting one against a
  // document that is still arriving.
  //
  // The settled half keeps its identity between reveal frames, so its scan is
  // memoized. When it ends on a line break with no fence open, the open fence
  // of the whole body is the tail's alone, and a frame reads only the tail
  // rather than the whole reply.
  const settledOpenFence = useMemo(() => (sceneLive ? openFence(markdown) : null), [markdown, sceneLive]);
  const openTail = !sceneLive
    ? null
    : !tailMarkdown
      ? settledOpenFence
      : settledOpenFence === null && (markdown.length === 0 || markdown.endsWith("\n"))
        ? openFence(tailMarkdown)
        : openFence(`${markdown}${tailMarkdown}`);
  const sceneStreaming = openTail?.language === SCENE_FENCE_LANGUAGE;
  // The reader's message that followed this row, when its scene was answered.
  const sceneAnswers = useContext(SceneAnswerContext);
  const sceneAnswer = (sceneScopeKey && sceneAnswers?.get(sceneScopeKey)) || null;
  // A mermaid fence still arriving is shown as its source: half a diagram
  // either fails to parse or draws the wrong graph. Only that fence holds;
  // the diagrams above it, already closed, stay drawn. Read through a ref so
  // `components` keeps its identity across 60 Hz reveal frames instead of
  // unmounting and remounting every earlier block in the reply.
  const streamingMermaidBody = openTail?.language === "mermaid" ? openTail.body.trimEnd() : null;
  const streamingMermaidBodyRef = useRef(streamingMermaidBody);
  streamingMermaidBodyRef.current = streamingMermaidBody;
  // Closing a fence remounts its code block. Keep its colored prefix with
  // this reply so another chat streaming at the same time cannot replace it.
  const streamingHighlightRef = useRef<CodeHighlight | null>(null);
  // Always false under paced `useSplitRevealed` (which never splits an open
  // fence); only flips when a caller passes an unclosed mermaid fence in
  // `markdown` that closes via `tailMarkdown`, ensuring `MarkdownBody` updates.
  const settledHasStreamingMermaid = Boolean(settledOpenFence?.language === "mermaid" && streamingMermaidBody !== null);
  const chromeTint = useChatChromeTint();
  const neu = bubble || chromeTint === "neutral";
  const onOpenWorkspacePathRef = useRef(onOpenWorkspacePath);
  onOpenWorkspacePathRef.current = onOpenWorkspacePath;
  const openWorkspacePath = useCallback((path: WorkspacePathLocation) => {
    onOpenWorkspacePathRef.current?.(path);
  }, []);
  // A `localhost` link in this reply means the chat's machine.
  const runtimePin = useChatRuntimeScope().homePin;
  // The map below must not depend on the chat's scope. Its entries are
  // component types, so a new map remounts every element of the body; a chat
  // switch settles the lane one render after the rows mount, and that remounted
  // every reply it had just drawn. A link reads the pin when clicked, an inline
  // image reads the scope itself (`ScopedChatInlineMedia`).
  // `openChatLink` keeps its identity, so the map below may hold it.
  const openChatLink = useChatLinkOpener();
  // Right-click on a link: copy it, or send it to a browser of your choosing.
  const { onContextMenu: onLinkContextMenu, menu: linkContextMenu } = useChatLinkContextMenu(runtimePin);
  const onLinkContextMenuRef = useRef(onLinkContextMenu);
  onLinkContextMenuRef.current = onLinkContextMenu;
  const codeRuntime = useMemo<MarkdownCodeRuntime>(() => ({
    sceneScopeKey,
    sceneAnswer,
    sceneLive,
    sceneStreaming,
    runnableCode,
    previewMarkdownFences,
    settledHasStreamingMermaid,
    streamingMermaidBodyRef,
    streamingHighlightRef,
    onOpenWorkspacePath,
  }), [
    sceneScopeKey,
    sceneAnswer,
    sceneLive,
    sceneStreaming,
    runnableCode,
    previewMarkdownFences,
    settledHasStreamingMermaid,
    onOpenWorkspacePath,
  ]);
  // Lanes, chats, models and the rest that this reply names. The lookup only
  // changes identity when an id or name changes, so settled bodies stay memoized.
  const entityLookup = useThreadEntityLookup();
  const parseCache = math ? remarkCachedParse : remarkCachedParseNoMath;
  const remarkPlugins = useMemo(
    // Single-dollar math stays off: `normalizeMathDelimiters` decides which `$`
    // are math (money is not) and rewrites those to `$$`.
    () => [parseCache, remarkGfm, remarkBareLinkSuffix, remarkBareAdeLinks, ...(math ? [[remarkMath, { singleDollarTextMath: false }]] : []), [remarkThreadEntities, { lookup: entityLookup, filePathOf: workspaceFilePathOf }]] as React.ComponentProps<typeof ReactMarkdown>["remarkPlugins"],
    [entityLookup, math, parseCache],
  );
  // The growing tail is new text on every reveal frame and is never read
  // again, so it stays out of the parse cache: stored, it cost a tree clone
  // per frame, and a few seconds of streaming pushed every other chat's
  // settled trees out.
  const tailRemarkPlugins = useMemo(
    () => remarkPlugins?.filter((plugin) => plugin !== parseCache),
    [remarkPlugins, parseCache],
  );

  // A reference definition (`[docs]: https://…`) serves the whole document, but
  // each piece parses alone, so a link and its definition in different pieces
  // would stay unlinked until the reply finished. A reply that defines one
  // parses its settled text as one body, as it did before the pieces.
  const pieces = useMemo(
    () => (settledSegments && !hasReferenceDefinition(markdown) ? settledSegments : undefined),
    [markdown, settledSegments],
  );
  // Memoized per body, so the settled half is rewritten once, not per tick.
  const mathMarkdown = useMemo(() => (pieces ? "" : prepareMarkdown(markdown, math)), [markdown, pieces, math]);
  const mathTail = useMemo(() => (tailMarkdown ? prepareMarkdown(tailMarkdown, math) : tailMarkdown), [tailMarkdown, math]);
  // A tail that is one code fence still open draws the code block the parser
  // would, without parsing it on every reveal frame (a 300-line fence costs
  // about 1 ms a frame to parse).
  const openFenceTail = useMemo(() => (tailMarkdown ? streamingOpenCodeFence(tailMarkdown) : null), [tailMarkdown]);

  const components: MarkdownComponents = useMemo(() => ({
    // The `prose-hr:` classes below never applied (no typography plugin), so a
    // divider sat flush against the text above and below it, drawn in full
    // text colour. It gets its room and a faint rule here.
    hr: thought
      ? () => <div aria-hidden data-thought-fragment-gap="" className="h-[0.6lh]" />
      : () => <hr className="my-5 border-0 border-t border-(color:--chat-ink)/[0.1]" />,
    p: ({ children, node }) => (
      paragraphHasProofCitation(node as MarkdownNode | undefined)
        ? <div data-proof-citation-paragraph="" className="my-3">{children}</div>
        : <p dir="auto">{children}</p>
    ),
    img: ({ src, alt }) => {
      const artifactId = parseProofCitationUrl(typeof src === "string" ? src : null);
      if (artifactId) return <ProofCitationFigure artifactId={artifactId} caption={alt ?? null} />;
      const href = typeof src === "string" ? src : "";
      const localPath = resolveWorkspacePathFromHref(href);
      if (localPath && !/^(?:https?:|data:)/i.test(href)) {
        return (
          <ScopedChatInlineMedia
            src={href}
            alt={alt ?? ""}
            onOpen={() => openWorkspacePath(localPath)}
          />
        );
      }
      const rawSrc = typeof src === "string" ? src : undefined;
      const dimsKey = rawSrc && !rawSrc.startsWith("data:") ? `md:${rawSrc}` : null;
      const reservedStyle = reservedChatImageStyle(peekChatImageDimensions(dimsKey), { maxHeightPx: 440 });
      return (
        <img
          src={rawSrc}
          alt={alt ?? ""}
          className="h-auto max-h-[440px] max-w-full object-contain"
          style={reservedStyle}
          onLoad={dimsKey
            ? (event) => rememberChatImageDimensions(dimsKey, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)
            : undefined}
        />
      );
    },
    // Sized from the chat font, not the root font, and spaced here rather than
    // by `prose-headings:*`: a section heading must read as one at every chat
    // font size, and must never sit flush against the paragraph above it.
    h1: ({ children }) => (
      <h1 dir="auto" className="mb-2.5 mt-7 font-sans text-[length:calc(var(--chat-font-size)*17/14)] font-semibold leading-snug tracking-[-0.015em] first:mt-0">{children}</h1>
    ),
    h2: ({ children }) => (
      <h2 dir="auto" className="mb-2 mt-6 font-sans text-[length:calc(var(--chat-font-size)*15.5/14)] font-semibold leading-snug tracking-[-0.012em] first:mt-0">{children}</h2>
    ),
    h3: ({ children }) => (
      <h3 dir="auto" className="mb-1.5 mt-5 font-sans text-[length:calc(var(--chat-font-size)*14.5/14)] font-semibold leading-snug first:mt-0">{children}</h3>
    ),
    h4: ({ children }) => (
      <h4 dir="auto" className="mb-1.5 mt-4 font-sans text-[length:calc(var(--chat-font-size)*13.5/14)] font-semibold leading-snug first:mt-0">{children}</h4>
    ),
    h5: ({ children }) => (
      <h5 dir="auto" className="mb-1 mt-3.5 font-sans text-[length:calc(var(--chat-font-size)*13/14)] font-semibold leading-snug first:mt-0">{children}</h5>
    ),
    h6: ({ children }) => (
      <h6 dir="auto" className="mb-1 mt-3 font-sans text-[length:calc(var(--chat-font-size)*12.5/14)] font-semibold leading-snug first:mt-0">{children}</h6>
    ),
    ul: ({ children }) => <ul className={`my-3 list-disc space-y-1.5 ps-5 first:mt-0 last:mb-0 ${RTL_FOLLOWS_FIRST_BLOCK_CLASS}`}>{children}</ul>,
    ol: ({ children }) => <ol className={`my-3 list-decimal space-y-1.5 ps-5 first:mt-0 last:mb-0 ${RTL_FOLLOWS_FIRST_BLOCK_CLASS}`}>{children}</ol>,
    li: ({ children }) => (
      <li dir="auto" className={neu ? "ps-1 text-(color:--chat-ink)/86" : "ps-1 text-fg/88"}>{children}</li>
    ),
    blockquote: ({ children }) => (
      <blockquote
        className={cn(
          "my-3 first:mt-0 last:mb-0",
          neu ? "border-s-2 border-(color:--chat-ink)/20 ps-4 italic text-(color:--chat-ink)/74" : "border-s-2 border-(color:--chat-ink)/20 ps-4 italic text-fg/72",
          RTL_FOLLOWS_FIRST_BLOCK_CLASS,
        )}
      >
        {children}
      </blockquote>
    ),
    table: ({ children }) => (
      <MarkdownTableFrame
        className="my-4"
        scrollClassName="chat-table-scroll overflow-x-auto rounded-xl border border-(color:--chat-ink)/[0.06] bg-(color:--chat-table-bg) shadow-[inset_0_1px_0_rgba(255,255,255,0.02)]"
      >
        <table className={`${RTL_TABLE_FOLLOWS_FIRST_CELL_CLASS} min-w-full border-separate border-spacing-0 text-[length:calc(var(--chat-font-size)*12/14)]`}>{children}</table>
      </MarkdownTableFrame>
    ),
    thead: ({ children, node: _, ...props }) => <thead className="bg-(color:--chat-ink)/[0.04]" {...props}>{children}</thead>,
    tbody: ({ children, node: _, ...props }) => <tbody {...props}>{children}</tbody>,
    tr: ({ children, node: _, ...props }) => <tr className="align-top" {...props}>{children}</tr>,
    th: ({ children, node: _, ...props }) => (
      <th
        dir="auto"
        className={
          neu
            ? "break-words border-b border-(color:--chat-ink)/[0.06] px-3 py-2 text-start font-medium text-(color:--chat-ink)/88 first:rounded-ss-xl last:rounded-se-xl"
            : "break-words border-b border-(color:--chat-ink)/[0.06] px-3 py-2 text-start font-medium text-fg/82 first:rounded-ss-xl last:rounded-se-xl"
        }
        {...props}
      >
        {children}
      </th>
    ),
    td: ({ children, node: _, ...props }) => (
      <td
        dir="auto"
        className={
          neu
            ? "break-words border-b border-(color:--chat-ink)/[0.05] px-3 py-2 align-top text-(color:--chat-ink)/82 last:border-e-0"
            : "break-words border-b border-(color:--chat-ink)/[0.05] px-3 py-2 align-top text-fg/76 last:border-e-0"
        }
        {...props}
      >
        {children}
      </td>
    ),
    pre: ({ children }) => (
      <>{children}</>
    ),
    code: ({ className, children }) => (
      <MarkdownCodeElement
        className={className}
        neu={neu}
        bubble={bubble}
        thought={thought}
        openWorkspacePath={openWorkspacePath}
      >
        {children}
      </MarkdownCodeElement>
    ),
    [THREAD_ENTITY_TAG]: ({ node, children }: { node?: unknown; children?: React.ReactNode }) => (
      <ThreadEntityNode
        node={node}
        fallback={children}
        renderFileLine={(entity) => (
          <WorkspacePathLink
            code
            lineRef
            neutral={neu}
            title={`Open ${entity.path.split("/").pop() ?? entity.path} at line ${entity.line}`}
            onOpen={() => openWorkspacePath({ path: entity.path, startLine: entity.line })}
          >
            {entity.raw}
          </WorkspacePathLink>
        )}
      />
    ),
    a: ({ children, href }) => {
      // Antigravity's own Swarm UI link: DAEX draws the swarm as its team board.
      if (isSwarmBoardLink(href)) {
        return <SwarmBoardLink><EnclosingLinkContext.Provider value="site">{children}</EnclosingLinkContext.Provider></SwarmBoardLink>;
      }
      // An `ade://` link is a typed pointer (a lane, a PR, a chat). Draw it as
      // the same chip the composer and the sent bubble use.
      const deeplink = typeof href === "string" ? parseDeeplink(href) : null;
      if (deeplink?.ok && typeof href === "string") {
        // A setting or page this build does not know stays the agent's words,
        // not a chip that points nowhere.
        if (!isKnownDeeplinkTarget(deeplink.target)) return <span>{children}</span>;
        return <TranscriptChip chip={chipFromDeeplinkTarget(href, deeplink.target)} />;
      }
      const workspacePath = resolveWorkspacePathFromHref(href);
      if (workspacePath) {
        return (
          <WorkspacePathLink code={false} neutral={neu} copyText={workspacePath.path} workspacePath={workspacePath} onOpen={() => openWorkspacePath(workspacePath)}>
            <EnclosingLinkContext.Provider value="file">{children}</EnclosingLinkContext.Provider>
          </WorkspacePathLink>
        );
      }
      // A path that is not one of the workspace's (`~/x`, `../x`, a shortened
      // `/tmp/.../out.txt`) is not a site: the browser would make one of it.
      // A bare host (`example.com`, `localhost:3000`) still opens.
      if (typeof href === "string" && !isExternalHref(href) && isPathShapedHref(href)) {
        return <span>{children}</span>;
      }
      return (
        <ChatExternalLink
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            event.preventDefault();
            openChatLink(href, event);
          }}
          onContextMenu={(event) => onLinkContextMenuRef.current(event, href)}
          className={
            neu
              ? "text-(color:--chat-ink)/85 underline decoration-(color:--chat-ink)/28 underline-offset-2 transition-colors hover:text-(color:--chat-ink) hover:decoration-(color:--chat-ink)/45"
              : "text-accent underline decoration-accent/30 underline-offset-2 transition-colors hover:text-accent/80 hover:decoration-accent/50"
          }
        >
          <EnclosingLinkContext.Provider value="site">{children}</EnclosingLinkContext.Provider>
        </ChatExternalLink>
      );
    },
  }), [neu, openWorkspacePath, bubble, thought, openChatLink]);

  return (
    <MarkdownCodeRuntimeContext.Provider value={codeRuntime}>
      <div
        className={cn(
          "ade-prose-themed min-w-0 max-w-full break-words",
          thought
            ? "ade-thought-text text-[length:calc(var(--chat-font-size)*12/14)] leading-[1.65]"
            : bubble
              ? "ade-bubble-prose text-[length:var(--chat-font-size)] leading-[1.7]"
              : "text-[length:calc(var(--chat-font-size)*13/14)] leading-[1.8]",
          neu ? "text-(color:--chat-ink)/92" : "text-fg/96",
        )}
      >
        {pieces
          // Keyed by position: pieces are only ever appended. They skip the parse
          // cache like the tail: each mounts once, and a long reply's pieces
          // would push other chats' trees out of it.
          ? pieces.map((segment, index) => (
            <SettledMarkdownSegment key={index} markdown={segment} components={components} remarkPlugins={tailRemarkPlugins} math={math} />
          ))
          : <MarkdownBody markdown={mathMarkdown} source={markdown} components={components} remarkPlugins={remarkPlugins} />}
        {openFenceTail
          ? <HighlightedCode code={openFenceTail.code} language={openFenceTail.language} streaming streamingHighlightRef={streamingHighlightRef} />
          : mathTail ? <MarkdownBody markdown={mathTail} source={tailMarkdown ?? ""} components={components} remarkPlugins={tailRemarkPlugins} /> : null}
        {linkContextMenu}
      </div>
    </MarkdownCodeRuntimeContext.Provider>
  );
});
