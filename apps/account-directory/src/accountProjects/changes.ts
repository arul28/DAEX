import type { CloudWaitUntil } from "../cloud/analytics";
import { reportCloudFailure } from "../cloud/store";
import { fetchDurableObject } from "../../../worker-common/src/cloudflareTransient";
import { readAccountProjectsCursor } from "./store";

const WAIT_MS = 45_000;
// An account has 500 computers at most: two waits for each (old and new ones overlap after a deploy), and as many again for phones and browser tabs.
const MAX_WAITS = 2_000;

/**
 * One notification channel per account. A waiting request is one hibernating
 * WebSocket from the Worker, so the object is not billed while it only waits:
 * keep timers, pending promises and `socket.accept()` out of this class. Only
 * the cursor travels here, and D1 stays the authority.
 */
export class ProjectChanges {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method === "POST") {
      const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
      for (const socket of this.state.getWebSockets()) {
        try {
          socket.send(cursor);
        } catch {
          // Its request just ended.
        }
      }
      return new Response(null, { status: 204 });
    }
    // A limit on open waits, and the Worker code from before the sockets (a
    // rollback). A 503: the iPhone app stops asking after a 4xx, and after a 200
    // every app asks again at once.
    if (request.headers.get("upgrade") !== "websocket" || this.state.getWebSockets().length >= MAX_WAITS) {
      return new Response(null, { status: 503 });
    }
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketClose(socket: WebSocket): void {
    socket.close();
  }
}

/**
 * Waits until the account's cursor moves past `cursor`, for 45 s at most, and
 * answers the cursor then. The Worker holds the request and the timer: waiting
 * is free there. When the object refuses or goes away it throws words that
 * `cloudflareTransient.ts` knows, so the app gets a 503 and asks again after
 * its usual pause.
 */
export async function waitForProjectChange(
  channel: DurableObjectNamespace, db: D1Database, userId: string, cursor: number, signal: AbortSignal,
): Promise<number> {
  const response = await channel.get(channel.idFromName(userId))
    .fetch("https://projects/changes?cursor=" + cursor, { headers: { upgrade: "websocket" } });
  const socket = response.webSocket;
  if (!socket) {
    if (!response.ok) throw new Error("Network connection lost: the project change channel refused the wait.");
    // For some minutes after a deploy, a busy object still runs the code that
    // held the request itself and answered the cursor.
    return (await response.json<{ cursor: number }>()).cursor;
  }

  let settle!: (next: number | null) => void;
  const settled = new Promise<number | null>((resolve) => { settle = resolve; });
  const unchanged = () => settle(cursor);
  const lost = () => settle(null);
  const timer = setTimeout(unchanged, WAIT_MS);
  signal.addEventListener("abort", unchanged, { once: true });
  if (signal.aborted) unchanged();
  socket.addEventListener("message", (event) => {
    const next = Number(event.data);
    if (next > cursor) settle(next);
  });
  socket.addEventListener("close", lost);
  socket.addEventListener("error", lost);
  socket.accept();
  try {
    // A change from before the socket opened sent nothing to it.
    const now = await readAccountProjectsCursor(db, userId);
    if (now !== cursor) return now;
    const next = await settled;
    if (next === null) throw new Error("Network connection lost: the project change channel closed.");
    return next;
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

/** Wakes the account's open waits, with one more try. With `waitUntil`, the caller's answer does not wait for it. */
export async function notifyProjectChanges(
  env: { PROJECT_CHANGES?: DurableObjectNamespace }, userId: string, cursor: number, waitUntil?: CloudWaitUntil,
): Promise<void> {
  const channel = env.PROJECT_CHANGES;
  if (!channel) return;
  const wake = async () => {
    try {
      const request = new Request("https://projects/changes?cursor=" + cursor, { method: "POST" });
      const response = await fetchDurableObject(() => channel.get(channel.idFromName(userId)), request, { retry: "replayable" });
      if (response.ok) return;
    } catch {
      // The committed cursor remains authoritative if the wake-up fails.
    }
    reportCloudFailure("account_project.notify_failed", { surface: "worker", component: "project-changes" }, "account_projects");
  };
  if (waitUntil) waitUntil(wake());
  else await wake();
}
