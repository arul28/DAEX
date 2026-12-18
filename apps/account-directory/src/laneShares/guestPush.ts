import { logLaneShare } from "../logging";
import { trustedHttpsOrigin } from "../trustedOrigin";
import type { LaneShareEnv } from "./shareRows";

const GUEST_NOTIFY_TIMEOUT_MS = 5_000;

/**
 * Runs a best-effort guest push in the background via Cloudflare's `waitUntil`
 * so invite and approval responses never block on Clerk lookups or relay I/O
 * (eliminating both latency and an account-existence timing oracle).
 */
export function scheduleGuestPush(
  options: { waitUntil?: (promise: Promise<unknown>) => void } | undefined,
  task: () => Promise<unknown>,
  context?: { userId: string; grantId?: string },
): void {
  const promise = Promise.resolve().then(task).catch(() => {
    if (context) {
      logLaneShare({
        event: "lane_share.guest_push_failed",
        userId: context.userId,
        grantId: context.grantId,
        code: "unexpected",
      });
    }
  });
  if (options?.waitUntil) {
    options.waitUntil(promise);
  }
}

/** True when the Worker has the push-relay service binding and shared auth secret to notify a guest account. */
export function hasGuestPushRelay(env: LaneShareEnv): boolean {
  return Boolean(
    trustedHttpsOrigin(env.PUSH_RELAY_URL)
    && env.ACTIVITY_RELAY
    && env.DIRECTORY_AUTH_SECRET?.trim(),
  );
}

/**
 * Best-effort account push to a lane-share guest through `ade-push-relay`
 * (`POST /directory/accounts/<userId>/notify`). Degrades gracefully when the
 * relay is unconfigured, unreachable, or returns a non-2xx status; logs
 * failures without PII or lane labels.
 */
export async function notifyLaneShareGuest(
  env: LaneShareEnv,
  receiverUserId: string,
  note: { title: string; body: string; grantId: string },
): Promise<void> {
  const base = trustedHttpsOrigin(env.PUSH_RELAY_URL);
  const relay = env.ACTIVITY_RELAY;
  const secret = env.DIRECTORY_AUTH_SECRET?.trim();
  const targetUserId = receiverUserId.trim();
  if (!base || !relay || !secret || !targetUserId) return;
  try {
    const response = await relay.fetch(`${base}/directory/accounts/${encodeURIComponent(targetUserId)}/notify`, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-ade-directory-auth": secret,
      },
      body: JSON.stringify({
        title: note.title.slice(0, 120),
        body: note.body.slice(0, 400),
        deepLink: `daex://lane-share/${encodeURIComponent(note.grantId)}`,
        kind: "needs_you",
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(GUEST_NOTIFY_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      logLaneShare({
        event: "lane_share.guest_push_failed",
        userId: targetUserId,
        grantId: note.grantId,
        code: `http_${response.status}`,
      });
    }
  } catch (error) {
    const code = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network";
    logLaneShare({
      event: "lane_share.guest_push_failed",
      userId: targetUserId,
      grantId: note.grantId,
      code,
    });
  }
}
