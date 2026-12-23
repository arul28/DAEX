import { reportCloudFailure } from "../cloud/store";
import { readAccountProjectsCursor } from "./store";

const WAIT_MS = 45_000;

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
    // The Worker code from before the sockets, for some minutes around a deploy
    // or a rollback. A 503, because the iPhone app stops asking after a 4xx.
    if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 503 });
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
 * is free there. When the object goes away it throws words that
 * `cloudflareTransient.ts` knows, so the app gets a 503 and asks again after
 * its usual pause.
 */
export async function waitForProjectChange(
  channel: DurableObjectNamespace, db: D1Database, userId: string, cursor: number, signal: AbortSignal,
): Promise<number> {
  const response = await channel.get(channel.idFromName(userId))
    .fetch("https://projects/changes?cursor=" + cursor, { headers: { upgrade: "websocket" } });
  const socket = response.webSocket;
  // For some minutes after a deploy, a busy object still runs the code that
  // held the request itself and answered the cursor.
  if (!socket) return (await response.json<{ cursor: number }>()).cursor;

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

export async function notifyProjectChanges(env: { PROJECT_CHANGES?: DurableObjectNamespace }, userId: string, cursor: number) {
  const channel = env.PROJECT_CHANGES;
  if (!channel) return;
  try {
    const response = await channel.get(channel.idFromName(userId)).fetch("https://projects/changes?cursor=" + cursor, { method: "POST" });
    if (response.ok) return;
  } catch {
    // The committed cursor remains authoritative if the wake-up fails.
  }
  reportCloudFailure("account_project.notify_failed", { surface: "worker", component: "project-changes" }, "account_projects");
}
