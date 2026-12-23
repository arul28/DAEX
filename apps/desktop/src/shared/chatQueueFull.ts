/** What a chat with a full queue answers a message with: it dropped the message, so the person gets it back. */
export const CHAT_QUEUE_FULL_MESSAGE = "Message not sent — the queue is full. Wait for the current turn to finish, then resend.";

/**
 * An ordinary send that found a running turn joins its queue, and a full queue
 * drops it. The call still answers, so an API that returns nothing for a send
 * asks here first, or the message reads as sent.
 */
export function assertSendTaken(answer: unknown): void {
  if (answer && typeof answer === "object" && (answer as { reason?: unknown }).reason === "queue_full") {
    throw new Error(CHAT_QUEUE_FULL_MESSAGE);
  }
}
