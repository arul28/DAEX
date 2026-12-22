import { leftBranchEntries } from "../../chat/sessionEntryChain";
import { EnvelopeSink, isRecord, str, textOf, toIso, type JsonRecord, type JsonlConverter } from "./common";

/**
 * Pi session JSONL (`~/.pi/agent/sessions/--<cwd slug>--/<ts>_<id>.jsonl`).
 * Conversation rows are `{ type: "message", id, timestamp, message }` where
 * `message.role` is `user` (text blocks), `assistant` (`text`, `thinking`,
 * `toolCall { id, name, arguments }` blocks) or `toolResult`
 * (`toolCallId`, `toolName`, `content`, `isError`), or `bashExecution` (a `!`
 * command the person ran). `compaction` and `branch_summary` rows carry the
 * summary Pi went on from, and `custom_message` rows what an extension said.
 *
 * Rows form a tree (`id`, `parentId`); the turns of a branch the person left
 * stay in the file and are not part of the conversation.
 */
export const piRecordsToEvents: JsonlConverter = (records, ctx) => {
  const sink = new EnvelopeSink(ctx.options);
  const left = leftBranchEntries(
    records.filter((record): record is JsonRecord => isRecord(record) && str(record.id) !== null && record.type !== "session"),
    (record) => record.id as string,
    (record) => str(record.parentId),
  );
  records.forEach((record, index) => {
    if (!isRecord(record) || left.has(record)) return;
    if (record.type !== "message") {
      const id = str(record.id) ?? `pi:${ctx.lineKeys[index] ?? index}`;
      const at = toIso(record.timestamp, ctx.fallbackMs(index));
      if (record.type === "compaction") {
        sink.compaction(at, id, { id, preTokens: record.tokensBefore, summary: record.summary });
      } else if (record.type === "branch_summary") {
        sink.notice("Pi summarized the branch you left", at, id, str(record.summary));
      } else if (record.type === "custom_message" && record.display !== false) {
        sink.notice(textOf(record.content), at, id);
      }
      return;
    }
    if (!isRecord(record.message)) return;
    const message = record.message;
    const role = str(message.role);
    const rowId = str(record.id) ?? `pi:${ctx.lineKeys[index] ?? index}`;
    const timestamp = toIso(record.timestamp ?? message.timestamp, ctx.fallbackMs(index));
    const blocks = Array.isArray(message.content) ? message.content : [message.content];

    if (role === "user") {
      sink.user(textOf(blocks), timestamp, rowId);
      return;
    }
    if (role === "assistant") {
      blocks.forEach((block, blockIndex) => {
        if (typeof block === "string") {
          sink.text(block, timestamp, `${rowId}:text:${blockIndex}`);
          return;
        }
        if (!isRecord(block)) return;
        const type = str(block.type);
        if (type === "thinking") {
          sink.reasoning(str(block.thinking) ?? "", timestamp, `${rowId}:thinking:${blockIndex}`);
        } else if (type === "toolCall") {
          const itemId = str(block.id) ?? `${rowId}:tool:${blockIndex}`;
          sink.toolCall(str(block.name) ?? "tool", block.arguments ?? block.input ?? {}, timestamp, itemId);
        } else if (type === "text") {
          sink.text(str(block.text) ?? "", timestamp, `${rowId}:text:${blockIndex}`);
        }
      });
      return;
    }
    if (role === "bashExecution") {
      sink.toolCall("bash", { command: str(message.command) ?? "" }, timestamp, rowId);
      const failed = message.cancelled === true || (typeof message.exitCode === "number" && message.exitCode !== 0);
      sink.toolResult("bash", str(message.output) ?? "", timestamp, rowId, failed);
      return;
    }
    if (role === "toolResult") {
      const itemId = str(message.toolCallId) ?? `${rowId}:result`;
      sink.toolResult(
        str(message.toolName) ?? "tool",
        textOf(blocks) || (message.details ?? ""),
        timestamp,
        itemId,
        message.isError === true,
      );
    }
  });
  return sink.out;
};
