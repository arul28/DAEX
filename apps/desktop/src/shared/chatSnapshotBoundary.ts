import type { AgentChatEvent, AgentChatEventEnvelope } from "./types";

type TextFragment = Pick<Extract<AgentChatEvent, { type: "text" }>, "turnId" | "itemId" | "phase">;

/** A command can rotate DAEX's local message id while Codex is still
 * streaming a single provider item. Never stitch across phases or turns. */
export function samePhasedTextItem(a: TextFragment, b: TextFragment): boolean {
  return !!a.phase && a.phase === b.phase && !!a.turnId && a.turnId === b.turnId
    && !!a.itemId && a.itemId === b.itemId;
}

/**
 * Hard boundaries that separate distinct turns or terminal edges. Anything
 * else (tool calls, reasoning, commands, approvals, token/usage/diagnostic
 * telemetry, reactions, notices) can sit between or right before deltas of
 * one assistant reply without ending it.
 */
function isHardMessageBoundary(event: AgentChatEvent): boolean {
  if (event.type === "user_message" || event.type === "done" || event.type === "error") return true;
  return event.type === "status" && event.turnStatus === "started";
}

/**
 * Pure non-visual metadata/telemetry events that never create a visible bubble
 * or separate anonymous same-turn text deltas.
 */
function isNonVisualMetaEvent(event: AgentChatEvent): boolean {
  return event.type === "tokens"
    || event.type === "context_usage"
    || event.type === "turn_diagnostics"
    || event.type === "step_boundary"
    || event.type === "turn_health"
    || event.type === "session_meta_updated"
    || event.type === "turn_diff_summary"
    || event.type === "assistant_message_reaction";
}

const FENCE_LINE_RE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const SCENE_OR_HTML_CLOSER_RE = /<\/(?:script|style|div)\s*>|\bade\.ready\s*\(/i;
const OPEN_SCRIPT_RE = /<script\b/i;
const CLOSE_SCRIPT_RE = /<\/script\s*>/i;
const OPEN_STYLE_RE = /<style\b/i;
const CLOSE_STYLE_RE = /<\/style\s*>/i;
const MAY_BALANCE_FENCE_OR_TAG_RE = /```|~~~|<script\b|<style\b/i;

/**
 * Strip CommonMark inline backtick code spans (e.g. `` `</script>` `` or
 * `` `` `</div>` `` ``) from a single prose line so technical prose discussing
 * HTML/scene tags never triggers raw-HTML clipping heuristics.
 */
function stripInlineCodeSpans(line: string): string {
  if (!line.includes("`")) return line;
  let out = "";
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (line.charCodeAt(i) !== 0x60 /* ` */) {
      const nextTick = line.indexOf("`", i);
      if (nextTick < 0) {
        out += line.slice(i);
        break;
      }
      out += line.slice(i, nextTick);
      i = nextTick;
    }
    let tickCount = 0;
    while (i + tickCount < len && line.charCodeAt(i + tickCount) === 0x60) {
      tickCount += 1;
    }
    // Find a matching closing run of EXACTLY `tickCount` backticks.
    let search = i + tickCount;
    let closeAt = -1;
    while (search < len) {
      const candidate = line.indexOf("`", search);
      if (candidate < 0) break;
      let closeLen = 0;
      while (candidate + closeLen < len && line.charCodeAt(candidate + closeLen) === 0x60) {
        closeLen += 1;
      }
      if (closeLen === tickCount) {
        closeAt = candidate;
        break;
      }
      search = candidate + closeLen;
    }
    if (closeAt >= 0) {
      out += " ";
      i = closeAt + tickCount;
    } else {
      // Unmatched backtick run stays literal.
      out += line.slice(i, i + tickCount);
      i += tickCount;
    }
  }
  return out;
}

function textHasClippedFenceOrScene(
  text: string,
  options: { ended: boolean; allowStreamingUnclosedTail: boolean },
): boolean {
  // Fast exit when there are no code fences and no raw HTML/scene markers.
  if (
    !text.includes("```")
    && !text.includes("~~~")
    && !text.includes("</script")
    && !text.includes("</style")
    && !text.includes("</div>")
  ) {
    return false;
  }
  const lines = text.split(/\r?\n/);
  let openFence: { char: string; len: number; bare: boolean; sawSameLenTagged: boolean } | null = null;
  let seenSceneOrHtmlCloserOutsideFence = false;
  let seenOpenScriptOutside = false;
  let seenOpenStyleOutside = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = FENCE_LINE_RE.exec(line);
    if (match) {
      const marker = match[1]!;
      const char = marker[0]!;
      const len = marker.length;
      const rawInfo = match[2]!;
      // CommonMark §4.5: info strings for backtick code blocks cannot contain backticks.
      if (!(char === "`" && rawInfo.includes("`"))) {
        const info = rawInfo.trim();
        const isBare = info.length === 0;
        if (!openFence) {
          // A bare closing fence appearing right after raw scene/HTML closing
          // tags outside any open fence is the tail of a clipped ```scene block.
          if (isBare && seenSceneOrHtmlCloserOutsideFence) return true;
          openFence = { char, len, bare: isBare, sawSameLenTagged: false };
        } else if (char === openFence.char && len >= openFence.len && isBare) {
          // Bare ``` -> tagged ```lang (same length) -> bare ``` is impossible
          // in valid CommonMark unless the first bare ``` was a stray closer.
          if (openFence.bare && openFence.sawSameLenTagged) return true;
          openFence = null;
        } else if (openFence.bare && char === openFence.char && len === openFence.len && !isBare) {
          openFence.sawSameLenTagged = true;
        }
        continue;
      }
    }

    if (!openFence) {
      const prose = stripInlineCodeSpans(line);
      if (OPEN_SCRIPT_RE.test(prose)) seenOpenScriptOutside = true;
      if (OPEN_STYLE_RE.test(prose)) seenOpenStyleOutside = true;
      if (CLOSE_SCRIPT_RE.test(prose) && !seenOpenScriptOutside) return true;
      if (CLOSE_STYLE_RE.test(prose) && !seenOpenStyleOutside) return true;
      if (SCENE_OR_HTML_CLOSER_RE.test(prose)) seenSceneOrHtmlCloserOutsideFence = true;
    }
  }

  if (openFence && openFence.bare) {
    if (options.ended || !options.allowStreamingUnclosedTail || seenSceneOrHtmlCloserOutsideFence) {
      return true;
    }
  }
  return false;
}

function hasClippedLeadingAssistantMessageFrom(
  events: readonly AgentChatEventEnvelope[],
  startIndex: number,
  options?: { allowStreamingUnclosedTail?: boolean },
): boolean {
  if (startIndex >= events.length) return false;
  let firstTextIndex = -1;
  for (let i = startIndex; i < events.length; i += 1) {
    const event = events[i]!.event;
    if (event.type === "approval_request" || isNonVisualMetaEvent(event)) continue;
    if (event.type === "user_message" || (event.type === "status" && event.turnStatus === "started")) {
      return false;
    }
    if (event.type === "text") {
      firstTextIndex = i;
      break;
    }
    if (event.type === "done" || event.type === "error") return false;
  }
  if (firstTextIndex < 0) return false;

  const first = events[firstTextIndex]!.event as Extract<AgentChatEvent, { type: "text" }>;
  const parts: string[] = [first.text];
  let ended = false;
  for (let i = firstTextIndex + 1; i < events.length; i += 1) {
    const candidate = events[i]!.event;
    if (isHardMessageBoundary(candidate)) {
      ended = true;
      break;
    }
    if (candidate.type !== "text") continue;
    const sameIdentity = first.messageId
      ? candidate.messageId === first.messageId || samePhasedTextItem(candidate, first)
      : first.itemId
        ? !candidate.messageId && candidate.itemId === first.itemId
        : first.turnId
          ? !candidate.messageId && !candidate.itemId && candidate.turnId === first.turnId
          : !candidate.messageId && !candidate.itemId && !candidate.turnId;
    if (!sameIdentity || candidate.phase !== first.phase) {
      ended = true;
      break;
    }
    parts.push(candidate.text);
  }

  return textHasClippedFenceOrScene(parts.join(""), {
    ended,
    allowStreamingUnclosedTail: options?.allowStreamingUnclosedTail === true,
  });
}

/**
 * True when the window opens mid-reply on a clipped fenced block or scene
 * (missing opening ```` ``` ```` / ```` ```scene ```` fence or unmatched raw
 * `</script>`/`</style>` tail), with no preceding `user_message` or turn
 * `status: started` inside the window.
 *
 * Used both on the host (to extend snapshot lookbehind) and in the renderer
 * (to suppress clipped disk-cache flashes and trigger immediate older-page
 * healing against older brains).
 */
export function hasClippedLeadingAssistantMessage(
  events: readonly AgentChatEventEnvelope[],
  options?: { allowStreamingUnclosedTail?: boolean },
): boolean {
  return hasClippedLeadingAssistantMessageFrom(events, 0, options);
}

function sameMessageText(
  candidate: Extract<AgentChatEvent, { type: "text" }>,
  anchor: Extract<AgentChatEvent, { type: "text" }>,
): boolean {
  if (candidate.turnId !== anchor.turnId || candidate.phase !== anchor.phase) return false;
  if (anchor.messageId) {
    return candidate.messageId === anchor.messageId || samePhasedTextItem(candidate, anchor);
  }
  if (anchor.itemId) {
    return !candidate.messageId && candidate.itemId === anchor.itemId;
  }
  // Anonymous text within a named turn (no messageId/itemId).
  if (anchor.turnId) {
    return !candidate.messageId && !candidate.itemId;
  }
  return false;
}

/** A count/byte limit can land on a delta or on a tool/approval/telemetry row
 * between deltas. Use the first visible text as the anchor. Extend the bounded
 * window backward to the start of that message, and if the leading text still
 * has a clipped fence/scene, walk back until the fence balances or the turn
 * starts. */
export function messageAlignedSnapshotStart(
  events: readonly AgentChatEventEnvelope[],
  start: number,
  maxExtraBytes: number,
  sizeOf: (index: number) => number,
): number {
  if (start <= 0 || start >= events.length) return start;
  let anchor = start;
  while (anchor < events.length) {
    const ev = events[anchor]!.event;
    if (ev.type === "text" || isHardMessageBoundary(ev)) break;
    anchor += 1;
  }
  const first = events[anchor]?.event;
  if (first?.type !== "text") return start;

  let remainingExtraBytes = maxExtraBytes;
  let result = start;
  const hasExplicitId = Boolean(first.messageId || first.itemId);
  const hasTurnOnly = !hasExplicitId && Boolean(first.turnId);

  if (hasExplicitId || hasTurnOnly) {
    for (let index = start - 1; index >= 0; index -= 1) {
      const candidate = events[index]!.event;
      if (candidate.type === "text") {
        if (!sameMessageText(candidate, first)) break;
      } else if (isHardMessageBoundary(candidate)) {
        break;
      } else if (hasTurnOnly && !isNonVisualMetaEvent(candidate)) {
        // Without a messageId/itemId, don't cross visual tool/reasoning rows
        // unless the clipped-fence fallback below needs to.
        break;
      }
      remainingExtraBytes -= Math.max(0, sizeOf(index));
      if (remainingExtraBytes < 0) break;
      if (candidate.type === "text") result = index;
    }
  }

  // Defense-in-depth: if the leading assistant message STILL opens mid-fence
  // or mid-scene (e.g. provider rotated messageId mid-scene, or anonymous text),
  // keep extending backward within remaining budget until balanced or turn start.
  // Re-evaluate balance ONLY when stepping over a chunk that can introduce an
  // opening fence or `<script`/`<style` tag (preserving O(N) scan cost).
  if (
    result > 0
    && remainingExtraBytes > 0
    && hasClippedLeadingAssistantMessageFrom(events, result, { allowStreamingUnclosedTail: true })
  ) {
    let nextTextHead = "";
    for (let i = result; i < events.length; i += 1) {
      const ev = events[i]!.event;
      if (ev.type === "text") {
        nextTextHead = ev.text.slice(0, 8);
        break;
      }
      if (isHardMessageBoundary(ev)) break;
    }
    for (let index = result - 1; index >= 0; index -= 1) {
      const candidate = events[index]!.event;
      remainingExtraBytes -= Math.max(0, sizeOf(index));
      if (remainingExtraBytes < 0) break;
      if (isChatTurnBoundaryEnvelope(events[index])) {
        result = index;
        break;
      }
      if (candidate.type === "done" || candidate.type === "error") break;
      if (candidate.type === "text") {
        result = index;
        const seam = `${candidate.text}${nextTextHead}`;
        nextTextHead = seam.slice(0, 8);
        if (
          MAY_BALANCE_FENCE_OR_TAG_RE.test(seam)
          && !hasClippedLeadingAssistantMessageFrom(events, result, { allowStreamingUnclosedTail: true })
        ) {
          break;
        }
      }
    }
  }

  return result;
}

/**
 * Turn-boundary alignment for byte-capped chat snapshots (`chatLogV2`).
 *
 * A snapshot is the newest N bytes of a transcript, so its first event is
 * usually in the middle of a turn: the reply's opening deltas, the tool call it
 * belongs to, or the user message that started it sit just outside the window.
 * A client can only render that correctly by fetching an older page first.
 *
 * Moving the cut back to the nearest `user_message` or turn `status: started`
 * gives the client a window that starts where a turn starts. The move is
 * bounded: at most `maxExtraBytes` more than the natural cut. If no boundary
 * lies within that span the natural cut stands (a single turn larger than the
 * budget cannot be aligned without unbounded snapshots).
 */
export function isChatTurnBoundaryEnvelope(envelope: AgentChatEventEnvelope | null | undefined): boolean {
  const event = envelope?.event as { type?: unknown; turnStatus?: unknown } | undefined;
  if (!event || typeof event !== "object") return false;
  if (event.type === "user_message") return true;
  return event.type === "status" && event.turnStatus === "started";
}

/**
 * Index of the first event to keep once the cut at `naturalStart` is moved back
 * to a turn boundary. `sizeOf(i)` is the byte cost of `events[i]`. Returns
 * `naturalStart` when it is already a boundary, when it is 0, or when no
 * boundary exists within `maxExtraBytes` before it.
 */
export function turnAlignedSnapshotStart(
  events: readonly AgentChatEventEnvelope[],
  naturalStart: number,
  maxExtraBytes: number,
  sizeOf: (index: number) => number,
): number {
  const start = Math.max(0, Math.min(events.length, Math.floor(naturalStart)));
  if (start <= 0 || start >= events.length) return start;
  if (isChatTurnBoundaryEnvelope(events[start])) return start;
  let extra = 0;
  for (let index = start - 1; index >= 0; index -= 1) {
    extra += Math.max(0, sizeOf(index));
    if (extra > maxExtraBytes) break;
    if (isChatTurnBoundaryEnvelope(events[index])) return index;
  }
  return start;
}
