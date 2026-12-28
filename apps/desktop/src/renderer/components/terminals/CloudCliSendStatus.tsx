import { useSyncExternalStore } from "react";
import { newClientSendId } from "../../../shared/adeCloud/chatQueue";
import { BRAND } from "../../../shared/brand";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { noteAdeCloudQueuedSend, type useAdeCloudChatQueue } from "../../state/adeCloudChatQueue";
import { CloudQueuedMessages, draftWithPutBack } from "../chat/CloudQueuedMessages";
import { Button } from "../ui/Button";
import { readCliInputDraft, writeCliInputDraft } from "./cliInputBoxState";

type Pending = {
  machineKey: string;
  rows: Array<{ text: string; messageId: string }>;
  sending: boolean;
  error: string | null;
};

// The saved row can disappear before HTTP returns. Both panes follow the same
// flight, including the original id of a send whose response may have been lost.
const pending = new Map<string, Pending>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(sessionId: string, next: Pending | null) {
  if (next) pending.set(sessionId, next);
  else pending.delete(sessionId);
  for (const listener of listeners) listener();
}
registerAccountOwnedCache("cloud: pending CLI sends", () => {
  pending.clear();
  for (const listener of listeners) listener();
});

export function usePendingCliSend(sessionId: string) {
  return useSyncExternalStore(subscribe, () => pending.get(sessionId));
}

async function flush(sessionId: string) {
  const current = pending.get(sessionId);
  if (!current || current.sending) return;
  const { machineKey, rows } = current;
  const flight = { machineKey, rows, sending: true, error: null };
  publish(sessionId, flight);
  try {
    while (rows.length) {
      const { messageId, text } = rows[0]!;
      const answer = await window.ade?.cloud?.sendChatMessage?.({ machineKey, chatId: sessionId, messageId, text });
      if (pending.get(sessionId) !== flight) return;
      if (!answer || answer.state === "unsupported") {
        throw new Error(`This ${BRAND.CLOUD_NAME} can't take a message for a CLI yet. Put it back and wake the computer.`);
      }
      if (answer.state === "refused") throw new Error(answer.message);
      rows.shift();
      noteAdeCloudQueuedSend({ machineKey, chatId: sessionId }, answer, { text });
    }
    publish(sessionId, null);
  } catch (error) {
    if (pending.get(sessionId) !== flight) return;
    publish(sessionId, { machineKey, rows, sending: false,
      error: error instanceof Error && error.message ? error.message : BRAND.NAME + " couldn't send that. Try again." });
  }
}

export function sendSavedCliMessage(machineKey: string, sessionId: string, text: string) {
  const current = pending.get(sessionId) ?? { machineKey, rows: [], sending: false, error: null };
  current.rows.push({ messageId: newClientSendId(), text });
  pending.set(sessionId, current);
  void flush(sessionId);
}

export function putBackCliMessage(sessionId: string, text: string) {
  writeCliInputDraft(sessionId, draftWithPutBack(readCliInputDraft(sessionId), text));
}

export function CloudCliSendStatus({ sessionId, queue, onPutBack }: {
  sessionId: string;
  queue: ReturnType<typeof useAdeCloudChatQueue>;
  onPutBack?: (text: string) => void;
}) {
  const current = usePendingCliSend(sessionId);
  const putBack = onPutBack ?? ((text: string) => putBackCliMessage(sessionId, text));
  return (
    <>
      <CloudQueuedMessages
        failed={queue.failed}
        onPutBack={(message) => {
          putBack(message.text);
          queue.dismiss(message.messageId);
        }}
        onDismiss={queue.dismiss}
      />
      {current?.error ? (
        <div className="mb-1 px-2 text-xs">
          <div role="alert" className="text-red-300">{current.error}</div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate" data-ph-mask="">{current.rows[0]?.text}</span>
            <Button size="sm" variant="ghost" onClick={() => void flush(sessionId)}>Retry</Button>
            <Button size="sm" variant="ghost" onClick={() => {
              putBack(current.rows.map((row) => row.text).join("\n\n"));
              publish(sessionId, null);
            }}>Put back</Button>
          </div>
        </div>
      ) : null}
    </>
  );
}
