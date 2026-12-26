import type { Icon } from "@phosphor-icons/react";
import { ArrowsLeftRight, ChatCircle, CloudArrowUp, CloudCheck, CloudSlash } from "@phosphor-icons/react";
import type { AutomationRuleSummary } from "../../../shared/types";
import { AUTOMATION_HOME_LEASE_MINUTES, isAdeCloudHome } from "../../../shared/automationHome";
import { BRAND } from "../../../shared/brand";
import type { LaneMachine } from "../../state/laneMachineRouting";

/**
 * Where a rule lives and who runs it, in one short line, for the rule row's
 * tooltip and the "Runs on" field. Every rule that follows the account shows
 * on each computer with the repository and runs on one; a rule kept on this
 * computer says why.
 */
export type RuleSyncLine = {
  icon: Icon;
  /** One short line. */
  label: string;
  /** The longer explanation, for a tooltip. */
  detail: string;
  /** `quiet` is the normal state; `notice` is worth a glance (it is not syncing). */
  tone: "quiet" | "notice";
};

type SyncFields = Pick<AutomationRuleSummary, "source" | "home" | "localReason" | "homeStartsAt" | "runsHere" | "homeOutOfTouch">;

/** True for a rule that follows the account: every machine with the repository lists it. */
export function followsAccount(rule: Pick<AutomationRuleSummary, "source" | "home">): boolean {
  return rule.source === "account" && Boolean(rule.home);
}

function shortTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/**
 * The computer a listed rule was read from, for the lines below: its
 * `runsHere` and `localReason` are that computer's answers. Null when it is
 * the computer this window runs on, which reads "this computer".
 */
export function ruleReadFrom(machine: Pick<LaneMachine, "machineName" | "isThisMachine"> | null | undefined): string | null {
  return machine && !machine.isThisMachine ? machine.machineName : null;
}

/**
 * The line for a saved rule, or null when there is nothing to say (an ordinary
 * rule on a host with no account). `readFrom` is `ruleReadFrom` of its machine.
 */
export function ruleSyncLine(rule: SyncFields, readFrom: string | null, now = Date.now()): RuleSyncLine | null {
  const answered = readFrom ?? "this computer";
  const home = rule.runsHere ? answered : rule.home?.name ?? "another computer";
  // A copy kept there (saved while signed out, too large) says so first, even
  // when the account holds an older version.
  const local = rule.localReason ? localLine(rule.localReason, readFrom) : null;
  if (local) return local;
  if (followsAccount(rule) && rule.runsHere && rule.homeOutOfTouch) {
    return {
      icon: CloudSlash,
      label: `Paused ${readFrom ? `on ${readFrom}` : "here"} · can't reach your ${BRAND.NAME} account`,
      detail: `Synced automations start on their own only while ${answered} has reached your ${BRAND.NAME} account in the last ${AUTOMATION_HOME_LEASE_MINUTES} minutes, so another computer can't run them at the same time. Sign in or reconnect${readFrom ? ` ${readFrom}` : ""} to resume. Run now still works.`,
      tone: "notice",
    };
  }
  if (followsAccount(rule)) {
    const startsAt = rule.homeStartsAt ? Date.parse(rule.homeStartsAt) : Number.NaN;
    if (rule.runsHere && Number.isFinite(startsAt) && startsAt > now) {
      return {
        icon: ArrowsLeftRight,
        label: `Moving ${readFrom ? `to ${readFrom}` : "here"} · starts by ${shortTime(rule.homeStartsAt!)}`,
        detail: `${readFrom ?? "This computer"} waits until the computer that ran it before has surely stopped, so the two never run it at once. Run now works already.`,
        tone: "quiet",
      };
    }
    return {
      icon: CloudCheck,
      label: `Synced · runs only on ${home}`,
      detail: `Saved in your ${BRAND.NAME} account, so every computer with this repository shows it. Only ${home} runs it.${rule.runsHere ? "" : " Change \"Runs on\" to move it."}`,
      tone: "quiet",
    };
  }
  return null;
}

function localLine(reason: NonNullable<AutomationRuleSummary["localReason"]>, readFrom: string | null): RuleSyncLine | null {
  const computer = readFrom ?? "this computer";
  switch (reason) {
    case "chat":
      return {
        icon: ChatCircle,
        label: `Kept with its chat on ${computer}`,
        detail: `It belongs to one chat, and that chat lives on ${computer}.`,
        tone: "quiet",
      };
    case "no-remote":
      return {
        icon: CloudSlash,
        label: `Only on ${computer} · no Git remote`,
        detail: "Automations sync per repository. Add a remote so other computers can match this project.",
        tone: "notice",
      };
    case "too-large":
      return {
        icon: CloudSlash,
        label: `Only on ${computer} · too large to sync`,
        detail: "A synced automation can hold 16 KB. Shorten its prompt or steps to sync it.",
        tone: "notice",
      };
    case "signed-out":
      return {
        icon: CloudArrowUp,
        label: readFrom ? `Saved on ${readFrom} · syncs when you sign in there` : "Saved here · syncs when you sign in",
        detail: `Changed while signed out of ${BRAND.NAME}. It goes to your account when you sign in${readFrom ? ` on ${readFrom}` : ""}.`,
        tone: "notice",
      };
    case "other-account":
      return {
        icon: CloudArrowUp,
        label: `Saved for another ${BRAND.NAME} account`,
        detail: "Changed while another account was signed in. It syncs when that account signs in again.",
        tone: "notice",
      };
    case "pending":
      return {
        icon: CloudArrowUp,
        label: `Syncing to your ${BRAND.NAME} account…`,
        detail: `It shows on your other computers once ${readFrom ?? "this one"} has synced.`,
        tone: "quiet",
      };
    default:
      return null;
  }
}

/** Why a rule its computer can't read in full is view-only. `purpose` ends the sentence ("test it"). */
export function needsNewerAdeReason(readFrom: string | null, purpose: string): string {
  return `Made with a newer ${BRAND.NAME}. Update ${BRAND.NAME} on ${readFrom ?? "this computer"} to ${purpose}.`;
}

/** The same, in full: under "Made with a newer DAEX". */
export function needsNewerAdeDetail(readFrom: string | null): string {
  const reader = readFrom ? `${BRAND.NAME} on ${readFrom}` : `This ${BRAND.NAME}`;
  return `${reader} can't read all of it, so it's view-only here and left as it is in your account. Update ${BRAND.NAME}${readFrom ? " there" : ""} to edit or run it.`;
}

/**
 * Why Run now and History cannot reach a rule from this window, or null.
 * History lives on the computer that runs the rule.
 */
export function ruleElsewhereReason(
  rule: Pick<AutomationRuleSummary, "runsHere" | "home" | "needsNewerAde" | "source">,
  readFrom: string | null,
): string | null {
  if (rule.needsNewerAde) return needsNewerAdeReason(readFrom, readFrom ? "run it there" : "run it here");
  // ADE Cloud's server runs it; Run now asks the server from any window.
  if (isAdeCloudHome(rule.home)) return null;
  if (followsAccount(rule) && rule.runsHere === false) {
    return `Runs on ${rule.home!.name}, which this window isn't connected to.`;
  }
  return null;
}
