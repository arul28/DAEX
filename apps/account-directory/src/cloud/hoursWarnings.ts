/**
 * The credits emails (80%, 95% and out), once each a period: the minute tick
 * sends them for accounts with computers (`cron.ts`), and the ten-minute
 * phone check for accounts with a running iPhone (`phones.ts`). One that
 * failed is tried again.
 */

import { freeSmallWayOut } from "./adPrice";
import type { CloudHoursState } from "./contract";
import type { GravityEnv } from "./gravity";
import { OPEN_CLOUD_SETTINGS_URL, OPEN_WEB_APP_URL, sendCloudEmail } from "./email";
import { smallUsesNoHours } from "./sponsoredSmall";
import { phoneAccess } from "./phones";
import { allowancePercentUsed, reportCloudFailure, takeRequest, type AccountRow, type CloudEnv } from "./store";
import { sha256Hex } from "../../../worker-common/src/crypto";

type WarningText = { all: string; small: string; ads: string };

/**
 * The emails. Small computers don't use credits, so the text says the
 * bigger sizes stop and Small keeps going (`small`); an account with no free
 * plan, which runs nothing once it is out, or whose Small uses credits (Free
 * without sponsored cards, `smallUsesNoHours`), reads the plain text (`all`).
 * Free under Pricing v3 with ads on reads `ads`: its Small still starts when
 * the person sends a message (`freeSmallWayOut`).
 * An account that can use the ADE Cloud iPhone reads `phone`: the iPhone
 * draws from the same credits and stops with them.
 */
const WARNINGS: Record<Exclude<CloudHoursState, "none">, {
  column: "warned_zero_at" | "warned_95_at" | "warned_80_at";
  subject: string;
  text: WarningText;
  phone: WarningText;
}> = {
  zero: {
    column: "warned_zero_at",
    subject: "You're out of DAEX Cloud credits",
    text: {
      all: "Your DAEX Cloud computers have stopped. You can add credits, or wait for your credits to reset.",
      small: "Your computers bigger than Small have stopped. Small computers don't use credits, so they keep working. You can add credits, or wait for your credits to reset.",
      ads: "Your computers bigger than Small have stopped. Small computers keep working in chats with ads: send a message to start one. You can add credits, or wait for your credits to reset.",
    },
    phone: {
      all: "Your DAEX Cloud computers and iPhone have stopped. You can add credits, or wait for your credits to reset.",
      small: "Your DAEX Cloud iPhone and computers bigger than Small have stopped. Small computers don't use credits, so they keep working. You can add credits, or wait for your credits to reset.",
      ads: "Your DAEX Cloud iPhone and computers bigger than Small have stopped. Small computers keep working in chats with ads: send a message to start one. You can add credits, or wait for your credits to reset.",
    },
  },
  warn95: {
    column: "warned_95_at",
    subject: "You've used 95% of your DAEX Cloud credits",
    text: {
      all: "You're almost out. When your credits run out, your computers stop until you add credits or they reset.",
      small: "You're almost out. When your credits run out, your computers bigger than Small stop until you add credits or they reset. Small computers keep working.",
      ads: "You're almost out. When your credits run out, your computers bigger than Small stop until you add credits or they reset. Small computers keep working in chats with ads: send a message to start one.",
    },
    phone: {
      all: "You're almost out. When your credits run out, your computers and iPhone stop until you add credits or they reset.",
      small: "You're almost out. When your credits run out, your iPhone and computers bigger than Small stop until you add credits or they reset. Small computers keep working.",
      ads: "You're almost out. When your credits run out, your iPhone and computers bigger than Small stop until you add credits or they reset. Small computers keep working in chats with ads: send a message to start one.",
    },
  },
  warn80: {
    column: "warned_80_at",
    subject: "You've used 80% of your DAEX Cloud credits",
    text: {
      all: "Your computers keep working for now. When your credits run out, they stop until you add credits or they reset.",
      small: "Your computers keep working for now. When your credits run out, the ones bigger than Small stop until you add credits or they reset. Small computers keep working.",
      ads: "Your computers keep working for now. When your credits run out, the ones bigger than Small stop until you add credits or they reset. Small computers keep working in chats with ads: send a message to start one.",
    },
    phone: {
      all: "Everything keeps working for now. When your credits run out, your computers and iPhone stop until you add credits or they reset.",
      small: "Everything keeps working for now. When your credits run out, your iPhone and computers bigger than Small stop until you add credits or they reset. Small computers keep working.",
      ads: "Everything keeps working for now. When your credits run out, your iPhone and computers bigger than Small stop until you add credits or they reset. Small computers keep working in chats with ads: send a message to start one.",
    },
  },
};

/** Whether `state` has a warning this period hasn't sent yet: a new one, or one whose email failed. */
export const hoursWarningDue = (account: AccountRow, state: CloudHoursState): boolean => state !== "none" && (account[WARNINGS[state].column] ?? -1) < 0;

/**
 * Sends the account's warning for `state` once a period. The thresholds count
 * the one balance (`credits.ts`), the iPhone's use included. One that didn't go
 * out is tried again, a few times an hour (`credit_warnings`). Its stamp stays
 * set meanwhile, only negated: credits that come back look for it to restart
 * the idle clock (`hours_restored_at`).
 */
export async function warnHours(env: CloudEnv, account: AccountRow, state: CloudHoursState, used: number, now: number, allStop: boolean): Promise<void> {
  if (state === "none" || !hoursWarningDue(account, state)) return;
  const warning = WARNINGS[state];
  const stamp = account[warning.column];
  if (stamp != null && !(await takeRequest(env, account.user_id, "credit_warnings", now))) return;
  const reachedAt = stamp == null ? now : -stamp;
  const smallFree = !allStop && (await smallUsesNoHours(env, account));
  const smallWithAds = !allStop && !smallFree && (await freeSmallWayOut(env as GravityEnv, account)) === "ads_on";
  // Claimed in the write: the minute tick and the phone check may both reach it, and only one sends.
  const claimed = await env.DB.prepare(`update cloud_accounts set ${warning.column} = ?, updated_at = ? where user_id = ? and ${warning.column} is ?`).bind(reachedAt, now, account.user_id, stamp).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return;
  // Of everything the period may use (plan and earned hours), as the warning itself counts.
  const percent = state === "zero" ? 100 : allowancePercentUsed(account, used);
  // The iPhone is named only to someone who can use it; a failed read leaves it out, never the email.
  const phoneOn = await phoneAccess(env, account.user_id).then((read) => read.access === "on", (error: unknown) => {
    reportCloudFailure("cloud.hours_warning_phone_read_failed", { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" });
    return false;
  });
  const text = phoneOn ? warning.phone : warning.text;
  const badge = state === "zero"
    ? { label: "OUT OF CREDITS", tone: "red" as const }
    : state === "warn95"
      ? { label: "LOW CREDITS", tone: "amber" as const }
      : { label: "CREDITS", tone: "violet" as const };
  const sent = await sendCloudEmail(env, {
    userId: account.user_id,
    subject: warning.subject,
    text: smallFree ? text.small : smallWithAds ? text.ads : text.all,
    percentUsed: percent,
    badge,
    action: { label: state === "zero" ? "Add credits or upgrade" : "Manage credits & plan", url: OPEN_CLOUD_SETTINGS_URL },
    secondary: { label: "Open DAEX in browser", url: OPEN_WEB_APP_URL },
    kind: `credits_${state}`,
    // Every try at this warning is one email, also when Resend took one and its answer was lost. The next warning is another.
    idempotencyKey: `credits-${state}/${(await sha256Hex(`${account.user_id}:${reachedAt}`)).slice(0, 32)}`,
    failure: { event: "cloud.hours_warning_not_sent", meta: { userId: account.user_id, step: state } },
  });
  if (sent !== "failed") return;
  await env.DB.prepare(`update cloud_accounts set ${warning.column} = ? where user_id = ? and ${warning.column} = ?`).bind(-reachedAt, account.user_id, reachedAt).run();
}

