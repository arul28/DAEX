import { EnvelopeSink, isRecord, maybeParseJson, str, textOf, toIso, type JsonRecord, type JsonlConverter } from "./common";
import { isKimiUserOrigin } from "../discoverKimi";

/**
 * Kimi Code wire log (`~/.kimi-code/sessions/.../agents/main/wire.jsonl`, or
 * legacy `context.jsonl`). It accepts persisted `context.append_message` and
 * `turn_begin` rows, `context.append_loop_event` rows (all of the agent's own
 * output in the current format), the streamed `{ message: { type, payload } }`
 * protocol, and OpenAI-style role messages. `context.undo` takes back the turns
 * it names. An empty result falls back to sampled text.
 */
export const kimiRecordsToEvents: JsonlConverter = (records, ctx) => {
  const sink = new EnvelopeSink(ctx.options);
  const toolNames = new Map<string, string>();
  let textBuffer = "";
  let thinkBuffer = "";
  let bufferStep = "";
  let bufferKey = "";
  let bufferTimestamp = "";
  // Where each prompt since the last compaction starts in `sink.out`, for undo.
  let promptStarts: number[] = [];
  let lastCall: { id: string; name: string; args: string; timestamp: string } | null = null;
  const hasAppendUser = records.some((record) => (
    isRecord(record)
      && record.type === "context.append_message"
      && isRecord(record.message)
      && str(record.message.role) === "user"
  ));

  const flushText = () => {
    if (thinkBuffer) sink.reasoning(thinkBuffer, bufferTimestamp, `${bufferKey}:think`);
    if (textBuffer) sink.text(textBuffer, bufferTimestamp, `${bufferKey}:text`);
    textBuffer = "";
    thinkBuffer = "";
  };
  const flushCall = () => {
    if (!lastCall) return;
    sink.toolCall(lastCall.name, maybeParseJson(lastCall.args), lastCall.timestamp, lastCall.id);
    lastCall = null;
  };

  records.forEach((record, index) => {
    if (!isRecord(record)) return;
    const key = `kimi:${ctx.lineKeys[index] ?? index}`;
    const timestamp = toIso(record.timestamp ?? record.time ?? record.created_at, ctx.fallbackMs(index));
    const appendedMessage = record.type === "context.append_message" && isRecord(record.message)
      ? record.message
      : null;

    if (appendedMessage) {
      flushCall();
      flushText();
      if (str(appendedMessage.role) === "user") {
        if (!isKimiUserOrigin(appendedMessage)) return;
        promptStarts.push(sink.out.length);
      }
      openAiRow(sink, appendedMessage, key, timestamp, toolNames);
      return;
    }
    if (record.type === "context.append_loop_event" && isRecord(record.event)) {
      const event = record.event;
      if (event.type === "content.part" && isRecord(event.part)) {
        const step = `kimi:${str(event.stepUuid) ?? key}`;
        if ((textBuffer || thinkBuffer) && bufferStep !== step) flushText();
        if (!textBuffer && !thinkBuffer) {
          bufferStep = step;
          bufferKey = key;
          bufferTimestamp = timestamp;
        }
        if (str(event.part.type) === "think") thinkBuffer += typeof event.part.think === "string" ? event.part.think : "";
        else textBuffer += textOf(event.part);
        return;
      }
      flushText();
      const id = str(event.toolCallId) ?? `${key}:tool`;
      if (event.type === "tool.call") {
        const name = str(event.name) ?? "tool";
        toolNames.set(id, name);
        sink.toolCall(name, event.args ?? {}, timestamp, id);
      } else if (event.type === "tool.result") {
        const result = isRecord(event.result) ? event.result : {};
        sink.toolResult(toolNames.get(id) ?? "tool", textOf(result.output) || (result.output ?? ""), timestamp, id, result.isError === true);
      }
      return;
    }
    if (record.type === "context.undo") {
      flushCall();
      flushText();
      const count = typeof record.count === "number" ? record.count : 0;
      const kept = Math.max(0, promptStarts.length - count);
      if (count > 0 && kept < promptStarts.length) {
        sink.out.length = promptStarts[kept]!;
        promptStarts = promptStarts.slice(0, kept);
      }
      return;
    }
    if (record.type === "context.apply_compaction") {
      flushCall();
      flushText();
      sink.compaction(timestamp, key, {
        id: key,
        preTokens: record.tokensBefore,
        postTokens: record.tokensAfter,
        summary: record.contextSummary ?? record.summary,
      });
      promptStarts = [];
      return;
    }
    if (record.type === "turn_begin") {
      flushCall();
      flushText();
      if (!hasAppendUser && typeof record.userInput === "string") {
        sink.user(record.userInput, timestamp, key);
      }
      return;
    }

    const message = isRecord(record.message) && str(record.message.type) ? record.message : null;

    if (!message) {
      flushCall();
      flushText();
      openAiRow(sink, record, key, timestamp, toolNames);
      return;
    }
    const type = str(message.type);
    const payload = isRecord(message.payload) ? message.payload : message;
    if (type === "ContentPart") {
      flushCall();
      if (!textBuffer && !thinkBuffer) {
        bufferKey = key;
        bufferTimestamp = timestamp;
      }
      if (str(payload.type) === "think") thinkBuffer += typeof payload.think === "string" ? payload.think : "";
      else textBuffer += typeof payload.text === "string" ? payload.text : "";
      return;
    }
    if (type === "ToolCallPart") {
      if (lastCall && typeof payload.arguments_part === "string") lastCall.args += payload.arguments_part;
      return;
    }
    flushCall();
    flushText();
    if (type === "TurnBegin") {
      const input = payload.user_input;
      if (!hasAppendUser) sink.user(typeof input === "string" ? input : textOf(input), timestamp, key);
    } else if (type === "ToolCall") {
      const fn = isRecord(payload.function) ? payload.function : payload;
      const id = str(payload.id) ?? `${key}:tool`;
      const name = str(fn.name) ?? "tool";
      toolNames.set(id, name);
      lastCall = { id, name, args: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {}), timestamp };
    } else if (type === "ToolResult") {
      const id = str(payload.tool_call_id) ?? `${key}:result`;
      const value = isRecord(payload.return_value) ? payload.return_value : payload;
      const failed = value.is_error === true;
      const result = textOf(value.output) || str(value.message) || value.output || "";
      sink.toolResult(toolNames.get(id) ?? "tool", result, timestamp, id, failed);
    }
  });
  flushCall();
  flushText();
  return sink.out;
};

function openAiRow(
  sink: EnvelopeSink,
  record: JsonRecord,
  key: string,
  timestamp: string,
  toolNames: Map<string, string>,
): void {
  const role = str(record.role);
  if (role === "user") {
    sink.user(textOf(record.content), timestamp, key);
  } else if (role === "assistant") {
    const content = Array.isArray(record.content) ? record.content : [record.content];
    const text: string[] = [];
    const reasoning: string[] = [];
    content.forEach((part) => {
      if (isRecord(part)) {
        const type = str(part.type);
        if (type === "think" || type === "thinking" || type === "reasoning" || part.thought === true) {
          const value = str(part.think) ?? str(part.thinking) ?? textOf(part);
          if (value) reasoning.push(value);
          return;
        }
      }
      const value = textOf(part);
      if (value) text.push(value);
    });
    const explicitReasoning = textOf(record.reasoning) || textOf(record.reasoningText);
    if (explicitReasoning) reasoning.unshift(explicitReasoning);
    sink.reasoning(reasoning.join("\n"), timestamp, `${key}:reasoning`);
    sink.text(text.join("\n"), timestamp, `${key}:text`);
    const calls = Array.isArray(record.tool_calls) ? record.tool_calls : [];
    calls.forEach((call, callIndex) => {
      if (!isRecord(call)) return;
      const fn = isRecord(call.function) ? call.function : call;
      const id = str(call.id) ?? `${key}:tool:${callIndex}`;
      const name = str(fn.name) ?? "tool";
      toolNames.set(id, name);
      sink.toolCall(name, maybeParseJson(fn.arguments), timestamp, id);
    });
  } else if (role === "tool") {
    const id = str(record.tool_call_id) ?? str(record.toolCallId) ?? `${key}:result`;
    const name = toolNames.get(id) ?? str(record.name) ?? "tool";
    const failed = record.is_error === true || record.isError === true || record.error != null;
    const result = failed && record.error != null ? record.error : record.content ?? record.output ?? "";
    sink.toolResult(name, textOf(result) || result, timestamp, id, failed);
  }
}
