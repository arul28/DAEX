import { EnvelopeSink, isRecord, maybeParseJson, str, textOf, toIso, type JsonRecord, type JsonlConverter } from "./common";

/**
 * Grok opens every conversation with a `<user_info>` workspace-context block
 * written as an ordinary user row. It is not something the user typed; the
 * real prompt follows with a `prompt_index` and a `<user_query>` wrapper.
 */
export function isGrokContextBlock(text: string): boolean {
  return /^\s*<user_info>/u.test(text) && !/<user_query>/u.test(text);
}

/**
 * Grok Build chat history
 * (`~/.grok/sessions/<url-encoded cwd>/<id>/chat_history.jsonl`). Rows:
 * `user` (content blocks; `synthetic_reason` marks injected context),
 * `assistant` (`content` string + `tool_calls [{ id, name, arguments }]`),
 * `tool_result` (`tool_call_id`, `content`), `reasoning` (`summary` texts)
 * and `system`. Rows carry no timestamps.
 *
 * A compaction rewrites that file, so of a compacted session this reads
 * `updates.jsonl` instead (see `jsonlSourceFor`): the agent protocol's own log,
 * which keeps every turn.
 */
export const grokRecordsToEvents: JsonlConverter = (records, ctx) => {
  const sink = new EnvelopeSink(ctx.options);
  const toolNames = new Map<string, string>();
  records.forEach((record, index) => {
    if (!isRecord(record)) return;
    const key = `grok:${ctx.lineKeys[index] ?? index}`;
    if (isRecord(record.params)) {
      if (isRecord(record.params.update)) {
        grokUpdateToEvents(record.params.update, sink, toolNames, key, toIso(record.timestamp, ctx.fallbackMs(index)));
      }
      return;
    }
    const timestamp = new Date(ctx.fallbackMs(index)).toISOString();
    switch (str(record.type)) {
      case "user": {
        const text = textOf(record.content);
        if (isGrokContextBlock(text)) return;
        if (record.synthetic_reason === "compaction_meta") {
          sink.compaction(timestamp, key, { id: key, summary: text });
          return;
        }
        if (record.synthetic_reason != null) return;
        sink.user(text, timestamp, key);
        return;
      }
      case "assistant": {
        sink.text(textOf(record.content), timestamp, `${key}:text`);
        const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
        calls.forEach((call, callIndex) => {
          if (!isRecord(call)) return;
          const fn = isRecord(call.function) ? call.function : call;
          const name = str(fn.name) ?? "tool";
          const itemId = str(call.id) ?? `${key}:tool:${callIndex}`;
          toolNames.set(itemId, name);
          sink.toolCall(name, maybeParseJson(fn.arguments), timestamp, itemId);
        });
        return;
      }
      case "tool_result": {
        const itemId = str(record.tool_call_id) ?? `${key}:result`;
        sink.toolResult(toolNames.get(itemId) ?? "tool", textOf(record.content), timestamp, itemId, record.is_error === true);
        return;
      }
      case "reasoning": {
        const summary = Array.isArray(record.summary) ? record.summary : [];
        sink.reasoning(textOf(summary), timestamp, str(record.id) ?? `${key}:reasoning`);
        return;
      }
      default:
    }
  });
  return sink.out.filter(({ event }) => (event.type !== "text" && event.type !== "reasoning") || event.text.trim());
};

/** One `session/update` row of `updates.jsonl`. Its text rows are pieces of one message. */
function grokUpdateToEvents(
  update: JsonRecord,
  sink: EnvelopeSink,
  toolNames: Map<string, string>,
  key: string,
  timestamp: string,
): void {
  const piece = (type: "text" | "reasoning"): void => {
    const text = textOf(update.content);
    const last = sink.out.at(-1)?.event;
    if (last?.type === type) last.text += text;
    // Past the sink's own check for blank text: the first piece can be the indent of what follows.
    else if (text) sink.push({ type, text, itemId: `${key}:${type}` }, timestamp, `${key}:${type}`);
  };
  const itemId = str(update.toolCallId) ?? `${key}:tool`;
  switch (str(update.sessionUpdate)) {
    case "user_message_chunk": {
      const text = textOf(update.content);
      if (!isGrokContextBlock(text)) sink.user(text, timestamp, key);
      return;
    }
    case "agent_message_chunk":
      piece("text");
      return;
    case "agent_thought_chunk":
      piece("reasoning");
      return;
    case "tool_call": {
      const name = str(update.title) ?? "tool";
      toolNames.set(itemId, name);
      sink.toolCall(name, update.rawInput ?? {}, timestamp, itemId);
      return;
    }
    case "tool_call_update": {
      const failed = update.status === "failed";
      if (!failed && update.status !== "completed") return;
      const blocks = Array.isArray(update.content) ? update.content : [];
      const text = textOf(blocks.map((block) => (isRecord(block) ? block.content : null)));
      sink.toolResult(toolNames.get(itemId) ?? "tool", text || (update.rawOutput ?? ""), timestamp, itemId, failed);
      return;
    }
    case "auto_compact_completed":
      sink.compaction(timestamp, key, {
        id: key,
        preTokens: update.tokens_before,
        postTokens: update.tokens_after,
        summary: update.summary_preview,
      });
      return;
    default:
  }
}
