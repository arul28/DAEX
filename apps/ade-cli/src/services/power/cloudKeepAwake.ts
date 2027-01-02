/**
 * Keeps a cloud machine awake exactly while ADE is doing something on it, and
 * puts it to sleep three minutes after that stops. At that idle moment it
 * first moves to its channel's newer image when it is behind (the server's
 * `updates.ts`), and each brain start reports in, which settles an update.
 *
 * The one busy list lives here (`decideCloudBusy`). Unknown is busy.
 *
 * the provider sleeps a machine with auto-sleep once nothing has moved through any
 * of its URLs for the idle timeout, 5 minutes at its shortest. It counts only that
 * traffic, so a brain working through its outbound relay connection looks idle to it.
 * While this brain has work (a chat turn, a running command, an agent CLI working,
 * setup, a scheduled wake-up due soon), it requests its own wake URL once a minute:
 * a public port ADE made for the machine, which counts as traffic. Measured on a
 * real box (2026-11-05): pings kept it awake past the timer, and it slept 312 s
 * after they stopped with a 300 s timeout. Sleep comes sooner, at three minutes
 * idle: this brain asks ADE's server to sleep it (`/cloud/instances/:id/idle`).
 *
 * The backstop sleeping is the provider's, so it happens even when every ADE window
 * on the account is closed and this brain can't reach the server. ADE writes the URL to `$ADE_HOME/cloud/wake.json`
 * when it makes the machine (with the machine's id: a copy of the disk on
 * another machine must not keep this one awake), and turns auto-sleep on only once this brain has
 * written `keep-awake.json`, so an older brain that never pings is never put
 * to sleep under its work.
 */

import fs from "node:fs";
import path from "node:path";
import { createCloudPowerFailures, idleSleepFailure } from "./cloudPowerFailures";
import { isAdeCloudComputer, isAdeCloudMac } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { BOTS_CALL_NON_WAKING_METHODS } from "../../../../desktop/src/main/services/adeActions/actionPolicy";
import { actionWakesCloudComputer } from "../../../../desktop/src/shared/adeActionAccess";
import { CLOUD_MAC_WAKE_LEAD_MS, CLOUD_WAKE_LEAD_MS } from "../../../../account-directory/src/cloud/contract";
import { cloudFreezeHolds, cloudFreezeRefusal, freezeCloudComputerForIdleSleep, liftCloudIdleSleepFreeze } from "./cloudDeleteFreeze";

/**
 * Every busy reason, and whether a move waits for it before it deletes this
 * computer (`readComputerWorkForDelete`). True: it writes files or a chat, or
 * carries something for one, so the delete would lose it. A new reason, a new
 * hold's name too, picks its side here. One that is not here counts as work.
 */
export const MOVE_DELETE_WAITS_FOR = {
  // Agents, and what sets a lane up for them.
  chat: true,
  agent_cli: true,
  shell_agent_cli: true,
  setup: true,
  lane_setup: true,
  lane_launch: true,
  first_clone: true,
  provider_sign_in: true,
  // Something on its way to a chat, or from one.
  chat_messages: true,
  chat_message_sign_in: true,
  outbox_delivery: true,
  // This computer is being copied or moved, or its work is on its way to GitHub.
  move: true,
  copy: true,
  push_work: true,
  // A write another machine asked for that still runs.
  remote_action: true,
  // A read that failed, or a project still opening.
  unknown: true,
  // A command in a terminal: a dev server left running must not keep a computer whose work moved.
  terminal: false,
  terminal_watch: false,
  // It makes room on a disk that goes away.
  disk_grow_command: false,
  // Copies for reading while the computer rests; the check reads the work itself.
  save_for_rest: false,
  // A person looking, or a timer: no work of its own. The check itself is use.
  in_use: false,
  cloud_phone: false,
  waiting_on_person: false,
  schedule: false,
} as const satisfies Record<string, boolean>;

export type CloudBusyReason = keyof typeof MOVE_DELETE_WAITS_FOR;

/** Keeps the computer awake for one named step while `run` runs, up to `ttlMs`. */
export type HoldCloudWork = <T>(
  reason: CloudBusyReason,
  ttlMs: number,
  run: () => Promise<T>,
  options?: { noteUse?: boolean | ((result: T) => boolean) },
) => Promise<T>;

/** Busy reason while the cross-scope outbox is actively delivering a child or scout completion. */
export const CLOUD_OUTBOX_DELIVERY_BUSY_REASON = "outbox_delivery" satisfies CloudBusyReason;

/**
 * Reasons that cleanly resume across a `disk_grow` restart (`chatAutoResume.ts`),
 * plus passive `in_use` / `chat_messages` so a user messaging an exhausted box
 * does not starve its own recovery grow. Un-resumable work (interactive terminals,
 * lane setups, moves/copies, or chats waiting on a person's approval card) still
 * blocks an automatic restart.
 */
const RESUMABLE_ON_EXHAUSTED_DISK_GROW: ReadonlySet<string> = new Set<CloudBusyReason>([
  "chat",
  "agent_cli",
  "in_use",
  "chat_messages",
  "disk_grow_command",
]);

const CACHE_PRUNE_BLOCKING_REASONS: ReadonlySet<string> = new Set<CloudBusyReason>([
  "terminal",
  "shell_agent_cli",
  "setup",
  "lane_setup",
  "move",
  "copy",
  "first_clone",
  "lane_launch",
]);

/** One ping a minute: a 5-minute timeout (the provider's shortest) survives four missed pings. */
export const CLOUD_KEEP_AWAKE_INTERVAL_MS = 60_000;
/**
 * The steps before the idle sleep (the rest save, above all) start four minutes
 * after the last ping and can take longer than the one the provider's own timer
 * has left, so they ping too, or the machine is cut off in the middle of its
 * save. Only this long after the last ping that work asked for: a save that
 * hangs, or a sleep the server keeps refusing, must not keep a paid computer
 * awake.
 */
export const CLOUD_REST_STEPS_PING_MS = 10 * 60_000;
/** Debounce window for lightweight live `keep-awake.json` refreshes on chat/PTY/hold transitions. */
export const CLOUD_KEEP_AWAKE_REFRESH_DEBOUNCE_MS = 200;
/**
 * A timer (a scheduled wake-up, an automation) this close keeps the machine
 * awake. A later one is sent to ADE's account server, which wakes the machine
 * two minutes before it; while that can't be sent, the machine stays awake for
 * any timer within the hour instead.
 */
export const CLOUD_KEEP_AWAKE_SCHEDULE_WINDOW_MS = 5 * 60_000;
/**
 * The same window on a DAEX Cloud Mac, whose timed wake starts a new Mac
 * session `CLOUD_MAC_WAKE_LEAD_MS` before the timer. Two minutes more, so a
 * Mac never stops just before a timer only to start again for it.
 */
export const CLOUD_MAC_KEEP_AWAKE_SCHEDULE_WINDOW_MS = CLOUD_MAC_WAKE_LEAD_MS + 2 * 60_000;
export const CLOUD_KEEP_AWAKE_UNSENT_SCHEDULE_WINDOW_MS = 10 * 60_000;
/**
 * Consecutive `readBusy()` failures before the keep-awake stops treating an
 * unreadable state as busy (so a broken busy reader cannot bill forever).
 */
export const CLOUD_READ_BUSY_MAX_CONSECUTIVE_ERRORS = 3;
/**
 * A timer this far past due is stuck (a send that keeps retrying, a wait on
 * a chat that moved away), not about to fire: it holds the machine awake no
 * more, or one such timer would keep a paid computer running for good.
 */
export const CLOUD_OVERDUE_TIMER_IGNORE_MS = 10 * 60_000;
const PING_TIMEOUT_MS = 10_000;

/**
 * The busy reason while a live cloud iPhone this brain drives runs: a
 * person's taps go to the phone, so the brain sees no use of its own. The
 * account server counts it as a person's use, not the agent's work.
 */
export const CLOUD_PHONE_BUSY_REASON = "cloud_phone" satisfies CloudBusyReason;

/** Idle this long and the brain asks the server to sleep it; matches the chat process timer `SESSION_INACTIVITY_TIMEOUT_MS`. */
export const CLOUD_IDLE_SLEEP_AFTER_MS = 3 * 60_000;
/**
 * Typing keeps an awake machine awake only this long after its last real work
 * (a send, a turn, a command). A client that keeps sending typing pings (a
 * stuck key, a bug) can't hold a machine awake past it.
 */
export const CLOUD_TYPING_KEEPS_AWAKE_MS = 5 * 60_000;
/**
 * One busy reason that held at every check this long is reported once
 * (`cloud.long_hold`), and once more when it ends. Reporting only: no limit.
 */
const CLOUD_LONG_HOLD_MS = 3 * 60 * 60_000;
/** A long hold by someone's use names this many of the calls that came most. */
const LONG_HOLD_USES_NAMED = 3;
/** `chat.sendMessage`, `terminal_input`: a name of DAEX's, never an id, a path or text. */
const USE_NAME = /^(?=.{1,64}$)[A-Za-z_]+(?:\.[A-Za-z_]+)?$/;
/** A command or turn this silent, with nothing typed, counts as idle. */
export const CLOUD_UNTOUCHED_IDLE_MS = 60 * 60_000;
/**
 * The early disk grow (it restarts the computer) waits this long after
 * someone last used the computer, and for as long as a chat waits on them.
 */
export const CLOUD_EARLY_GROW_QUIET_MS = 5 * 60_000;
/** A gap this many intervals long between checks means the machine was asleep. */
const SLEEP_GAP_INTERVALS = 2.5;
/** First retry wait after a startup boot report fails (before doubling up to {@link BOOT_REPORT_RETRY_MAX_MS}). */
const BOOT_REPORT_INITIAL_RETRY_MS = 5_000;
/** The longest wait between boot report tries after failures. */
const BOOT_REPORT_RETRY_MAX_MS = 30 * 60_000;

/**
 * The idle sleep's freeze (`cloudDeleteFreeze.ts`), counted in time awake
 * from the ask on a Linux computer, which the server sleeps within seconds of
 * its yes. Still awake then: the brain asks the server (`readSleepState`) and
 * lifts only when it reads the computer running with no sleep under way.
 */
export const CLOUD_IDLE_SLEEP_FREEZE_LIMIT_MS = 90_000;
/**
 * The same on a DAEX Cloud Mac, whose idle "sleep" is a stop: NoMac ends the
 * session (saving its drive) and the brain answers, frozen, until then.
 */
export const CLOUD_MAC_IDLE_STOP_FREEZE_LIMIT_MS = 5 * 60_000;
/**
 * While frozen, a look every few seconds. Two signs say the brain was not
 * running between two looks, and either one makes the server say whether the
 * computer slept (`readSleepState`):
 * - a late look: the monotonic clock moved more than {@link FREEZE_WATCH_MS}
 *   plus {@link FREEZE_WAKE_DRIFT_MS} since the last one. The DAEX Cloud Linux
 *   provider has paused the VM with its clocks still counting: measured live
 *   (2026-11-29, a dev computer), a 34 s sleep read wallStep 33.964 s and
 *   monoStep 33.964 s, and a 92 s sleep wallStep 91.628 s and monoStep
 *   91.628 s. Then the late look is what shows the wake. It has also stopped
 *   the monotonic clock (2026-12-10: wallStep 170 s, monoStep 17 s); then the
 *   drift below shows it. A long stall of the event loop is late too, and
 *   costs one server read, never a lift into a stop.
 * - a drift: the wall clock ran ahead of the monotonic one by more than
 *   {@link FREEZE_WAKE_DRIFT_MS}, as a sleep that stops the monotonic clock
 *   or a step of the wall clock (a time correction) does.
 */
const FREEZE_WATCH_MS = 2_000;
const FREEZE_WAKE_DRIFT_MS = 2_000;
/**
 * After the server's yes, a drift is asked about once the container has been
 * awake this long (past the few seconds where the provider may still report
 * `running` before freezing), or once {@link FREEZE_DRIFT_SETTLE_WALL_MS} has
 * passed by the wall clock.
 */
const FREEZE_DRIFT_SETTLE_AWAKE_MS = 10_000;
const FREEZE_DRIFT_SETTLE_WALL_MS = 60_000;
/**
 * With the ask still open, a drift (or a late look) on a Linux computer is
 * asked about once awake this long since the ask, or
 * {@link FREEZE_DRIFT_SETTLE_WALL_MS} by the wall clock since it. The server
 * can sleep the computer before its yes arrives: the answer is lost, and the
 * dead connection holds the ask open until its timeout (minutes after the
 * wake, with the relay link closed). The server takes seconds to sleep it, so
 * an ask open this long awake is one the sleep already cut off.
 */
const FREEZE_OPEN_ASK_SETTLE_AWAKE_MS = 25_000;
/** Progressive recheck backoff while the server still reports a sleep/stop under way. */
const FREEZE_RECHECK_BACKOFF_MS = [5_000, 10_000, 15_000] as const;
const FREEZE_RECHECK_MAX_MS = FREEZE_RECHECK_BACKOFF_MS[FREEZE_RECHECK_BACKOFF_MS.length - 1];
/** The freeze's wall-clock end, past its limit: a backstop the watch never needs. */
const FREEZE_BACKSTOP_SLACK_MS = 60_000;
/** The longest the ask may stay open (the account client's lifecycle timeout): the backstop waits for its answer. */
const FREEZE_ASK_TIMEOUT_MS = 3 * 60_000;
/** The monotonic clock, in milliseconds. A DAEX Cloud Linux computer's sleep may or may not stop it (see {@link FREEZE_WATCH_MS}). */
const monotonicNow = (): number => performance.now();
/**
 * A DAEX Cloud Mac's idle stop ends its session, and with it a chat's live
 * approval or question card. While a chat waits on the person, a Mac stays up
 * this long for their answer, then stops as usual so an abandoned card never
 * keeps it running overnight. A Linux computer's sleep keeps the card in
 * memory, so it needs no such hold.
 */
export const CLOUD_MAC_WAITING_ON_PERSON_GRACE_MS = 15 * 60_000;
/** A busy Mac's use report goes this often (the server runs a command at most every 10 minutes; NoMac waits an hour). */
export const CLOUD_MAC_BUSY_REPORT_MS = 5 * 60_000;

/** What the busy list reads, per runtime on this brain. */
export type CloudBusyTerminal = {
  /** Private provider sign-in PTY. Never agent work or an ad surface. */
  authOnly?: boolean;
  /** A tracked agent CLI session, or a terminal (a shell, or a command run in one). */
  kind: "agent_cli" | "shell";
  state: "running" | "idle" | "waiting-input" | string;
  /** The shell itself is in the foreground, so it sits at its prompt. Null when ADE can't tell. */
  atPrompt: boolean | null;
  /** The foreground process's name, or null. */
  foreground: string | null;
  /** The foreground process's command line, or null (an older brain, or `/proc` hides it). */
  foregroundArgs?: readonly string[] | null;
  lastOutputAt: number;
  lastInputAt: number;
};

export type CloudBusyChat = {
  /** The turn is stopped on a person's approval or question. */
  waitingOnPerson: boolean;
  /** Its subagents, workflows or background shells still run behind that card. Older runtimes leave it out. */
  backgroundWork?: boolean;
  /** An automation's chat (a scheduled, webhook or rule run): full-price work under Pricing v3. Older runtimes leave it out. */
  automation?: boolean;
  /** Last event, send or answer in the chat. */
  lastActivityAt: number;
};

export type CloudBusyFacts = {
  chats: CloudBusyChat[];
  terminals: CloudBusyTerminal[];
  setupRunning: boolean;
  /**
   * New-lane launches still setting up (fetch, checkout, environment). They
   * run git and setup commands outside any terminal or chat turn.
   */
  laneSetups?: number;
  /** A move, copy, resize or first clone in progress (`holdCloudBusy`). */
  holds: string[];
  /**
   * Live terminals a chat watches (`daex terminal watch`): the chat waits on
   * their output, at a prompt or quiet as they may be. The watch ends on its
   * own (2 hours by default, 24 at most), so this never holds a computer
   * awake past it.
   */
  watchedTerminals?: number;
};

/**
 * Personal-chat actions that change nothing (reads, a terminal's size) or are
 * the chat's own agent reporting its row: every other action is a write the
 * idle sleep's freeze refuses (`isPersonalChatWrite`), as the chat domain's are.
 */
const PERSONAL_CHAT_PASS: ReadonlySet<string> = new Set([
  "list", "getSummary", "read", "pendingInputs", "models", "modelCatalog", "slashCommands",
  "getEventHistory", "getEventHistoryPage", "getImageDataUrl", "streamEvents", "terminalResize",
  "setSessionActivity", "setSessionStatusNote", "requestSessionAttention", "clearAsk",
]);

/** A personal-chat action that changes something (a delete, a rename, an archive, an interrupt, a turn): behind the freeze's door. */
export function isPersonalChatWrite(action: string | null | undefined): boolean {
  return Boolean(action) && !PERSONAL_CHAT_PASS.has(action!);
}

/** Of those, a person's actions that start, steer or answer a turn, or run its terminal: use. */
const PERSONAL_CHAT_WORK: ReadonlySet<string> = new Set([
  "create", "send", "steer", "editSteer", "moveSteer", "dispatchSteer", "respondToInput", "approve",
  "rerunLastTurn", "recoverTurn", "resumeUsageLimitNow", "continueUsageLimitOnAlternate",
  "createScheduledWork", "terminalCreate", "terminalWrite",
]);

/**
 * Tools whose live interactive screen/preview stream keeps an already-awake
 * cloud computer awake while the person is actively driving it. Static/read
 * tools (`files`, `git`, `terminal`, `side-chat`, or unnamed tools) never hold
 * a cloud computer awake.
 */
export const LIVE_INTERACTIVE_WATCH_TOOLS: ReadonlySet<string> = new Set([
  "mac-desktop", "windows-desktop", "linux-desktop", "desktop",
  "android", "ios", "app-control", "browser",
]);

/** "Still watching": `work_tools` from a desktop, `workTools` from the phone or DAEX on the web. */
export function isStillWatchingCall(domain: unknown, action: unknown): boolean {
  return (domain === "work_tools" || domain === "workTools") && action === "noteWatching";
}

function isAntigravitySignInWrite(domain: unknown, action: unknown): boolean {
  return domain === "ai" && (action === "antigravitySignInStart" || action === "antigravitySignInComplete");
}

/** Sign-in work keeps the computer awake without ending a launch's free sign-in wait. */
export function isRemoteSignInWrite(method: string | undefined, params?: unknown): boolean {
  if (method === "providers.remoteSignInStart" || method === "providers.remoteSignInCode") return true;
  if (method !== "ade/actions/call") return false;
  const call = params as { name?: unknown; arguments?: { domain?: unknown; action?: unknown } } | null;
  return call?.name === "run_ade_action" && isAntigravitySignInWrite(call.arguments?.domain, call.arguments?.action);
}

/**
 * What a call from another machine is to the keep-awake: `work` (a write a
 * person asked for), `typing` (a composer keystroke, `noteTyping`), or null
 * (a read, a status poll, a background write). Desktop's RPC and the phone's
 * sync commands use the same rule, so every client keeps a machine awake the
 * same way. Typing pings are background writes: they never wake a sleeping
 * computer, they only travel over a live link.
 */
export function cloudRemoteUseKind(domain: string | null | undefined, action: string | null | undefined, args?: unknown): "work" | "typing" | null {
  if (!domain || !action) return null;
  // A personal chat (`personalChats.call`, or the phone's `personalChats.<action>`): a turn,
  // a steer, an answer or its terminal is work; its reads and the agent's own reports are not.
  if (domain === "personalChats") return PERSONAL_CHAT_WORK.has(action) ? "work" : null;
  // A scout call (`bots.call`, over paired RPC or sync): asks and writes are work; reads are not.
  if (domain === "bots" && action === "call") {
    const method = args && typeof args === "object" && typeof (args as { method?: unknown }).method === "string"
      ? (args as { method: string }).method.trim()
      : "";
    if (!method || BOTS_CALL_NON_WAKING_METHODS.has(method)) return null;
    return "work";
  }
  // A scout's tool from the phone or the web (`bots.toolCall`): the lane command it carries, by that command's rule.
  if (domain === "bots" && action === "toolCall") {
    const call = args && typeof args === "object" ? args as { action?: unknown; args?: unknown } : {};
    const dot = typeof call.action === "string" ? call.action.indexOf(".") : -1;
    return dot > 0 ? cloudRemoteUseKind((call.action as string).slice(0, dot), (call.action as string).slice(dot + 1), call.args) : null;
  }
  // Only active interaction inside a live interactive stream keeps an awake computer awake.
  if (isStillWatchingCall(domain, action)) {
    const tool = args && typeof args === "object" && typeof (args as { tool?: unknown }).tool === "string"
      ? (args as { tool: string }).tool.trim()
      : "";
    if (tool === "ios" && process.platform !== "darwin") return null;
    return LIVE_INTERACTIVE_WATCH_TOOLS.has(tool) ? "work" : null;
  }
  // A draft's keystrokes (`prewarmDraft`), or a keystroke in an open chat
  // (`warmupModel` with `sdkOnly`, which a composer repeats while the person
  // types). Any other warmup (Cursor's, when its tile is only viewed) is not use.
  if (domain === "chat" && action === "prewarmDraft") return "typing";
  // A live ChatGPT voice call: this read is its only heartbeat, and it stops when the call ends.
  if (domain === "chat" && action === "getCodexRealtimeState") return "work";
  // Regenerating a Lead avatar runs an LLM draw (up to 45 s) on an already-awake
  // cloud computer: keep the computer awake so it finishes and uploads the new
  // avatar before idle sleep, without waking a sleeping computer.
  if ((domain === "session" || domain === "work") && action === "generateLeadAvatar") return "work";
  // A sign-in can keep an awake computer busy without waking a sleeping one.
  if (domain === "providers" && action.startsWith("remoteSignIn")) return isRemoteSignInWrite(`providers.${action}`) ? "work" : null;
  if (isAntigravitySignInWrite(domain, action)) return "work";
  if (domain === "chat" && action === "warmupModel") {
    return args && typeof args === "object" && (args as { sdkOnly?: unknown }).sdkOnly === true ? "typing" : null;
  }
  return actionWakesCloudComputer(domain, action) !== null ? "work" : null;
}

/** Names an agent CLI runs under when someone starts it by hand in a shell. */
export const AGENT_CLI_PROCESS_NAMES: ReadonlySet<string> = new Set(["claude", "codex", "agent", "droid", "opencode", "muse"]);

/**
 * An `ade` command that grows the disk itself and waits on it: `ade cloud
 * resize --free|--disk`, or `ade android start` (its first boot grows a full
 * disk). The grow must not wait on the terminal that asked for it.
 */
function isAdeDiskGrowCommand(args: readonly string[] | null | undefined): boolean {
  if (!args?.length) return false;
  // Either name: `daex` is the command, `ade` its permanent alias.
  const at = args.findIndex((arg) => /(?:^|[\\/])(?:daex|ade|cli\.c?js)$/.test(arg));
  if (at < 0) return false;
  const rest = args.slice(at + 1);
  const has = (domain: string, verb: string) => rest.some((arg, index) => arg === domain && rest[index + 1] === verb);
  if (has("cloud", "resize")) return rest.some((arg) => /^--(?:free|need-free|disk)(?:=|$)/.test(arg));
  return has("android", "start");
}

function terminalBusyReason(terminal: CloudBusyTerminal, now: number): "provider_sign_in" | "agent_cli" | "shell_agent_cli" | "disk_grow_command" | "terminal" | null {
  const untouched = now - Math.max(terminal.lastOutputAt, terminal.lastInputAt) >= CLOUD_UNTOUCHED_IDLE_MS;
  if (terminal.authOnly) return untouched || terminal.state !== "running" ? null : "provider_sign_in";
  if (terminal.kind === "agent_cli" || (terminal.foreground != null && AGENT_CLI_PROCESS_NAMES.has(terminal.foreground))) {
    // An agent CLI's own screen moves (a spinner, a timer) while it works, and
    // stops at its prompt. `waiting-input` is it asking the person: idle.
    if (terminal.state !== "running" || untouched) return null;
    // ADE reopens only the agent CLI sessions it tracks after a restart; one
    // started by hand in a shell is a command that a restart would cut.
    return terminal.kind === "agent_cli" ? "agent_cli" : "shell_agent_cli";
  }
  // A plain shell: its pty's output-based state reads idle under a quiet
  // command (`sleep 300`, a slow build), so what's in the foreground decides.
  // Not knowing is a command running; only 60 silent minutes make that idle.
  if (terminal.atPrompt === true) return null;
  if (untouched) return null;
  return isAdeDiskGrowCommand(terminal.foregroundArgs) ? "disk_grow_command" : "terminal";
}

/**
 * A chat with agents at work: its turn runs, or its subagents do behind a card
 * the person has not answered. An hour with nothing new is idle.
 */
export function cloudChatWorks(chat: CloudBusyChat, now: number): boolean {
  return (!chat.waitingOnPerson || chat.backgroundWork === true) && now - chat.lastActivityAt < CLOUD_UNTOUCHED_IDLE_MS;
}

/**
 * The busy list. Busy: a running chat turn, a real running command, an agent CLI
 * actually working, setup, a new lane setting up, first clone, move, copy, resize. Idle: a shell at its
 * prompt, an agent CLI at its prompt, a chat waiting on approval (answering wakes
 * it) with no subagent still at work, and a command or turn with no output and
 * no touch for an hour. A
 * terminal a chat watches is busy however quiet it is (`terminal_watch`). Someone
 * watching a tool (`noteUse`) and a timer due soon are added by the keep-awake.
 */
export function decideCloudBusy(
  facts: CloudBusyFacts,
  now: number,
): { busy: boolean; reasons: string[]; waitingOnPerson: boolean } {
  const reasons = new Set<string>();
  for (const chat of facts.chats) {
    if (cloudChatWorks(chat, now)) reasons.add("chat");
  }
  for (const terminal of facts.terminals) {
    const reason = terminalBusyReason(terminal, now);
    if (reason) reasons.add(reason);
  }
  if (facts.setupRunning) reasons.add("setup");
  if ((facts.laneSetups ?? 0) > 0) reasons.add("lane_setup");
  if ((facts.watchedTerminals ?? 0) > 0) reasons.add("terminal_watch");
  for (const hold of facts.holds) reasons.add(hold);
  return { busy: reasons.size > 0, reasons: [...reasons], waitingOnPerson: facts.chats.some((chat) => chat.waitingOnPerson) };
}

export type CloudKeepAwakeBusy = {
  busy: boolean;
  /** What is running, for the state file and logs: "chat", "terminal", "agent_cli", "shell_agent_cli" (one started by hand in a shell), "disk_grow_command" (an `ade` command waiting on its own disk grow), "terminal_watch" (a live terminal a chat watches), "waiting_on_person" (a DAEX Cloud Mac holding a chat's approval card, {@link CLOUD_MAC_WAITING_ON_PERSON_GRACE_MS}), "setup", "lane_setup", "move", "copy", "first_clone", "lane_launch", "schedule", "in_use", "cloud_phone" (a live cloud iPhone this brain drives), "unknown" (a read that failed, or a project still opening at the brain's start). */
  reasons: string[];
  /** When the machine's next timer is due (a scheduled wake-up, an automation), or null. */
  nextWakeAt?: number | null;
  /** A chat's turn is stopped on the person's approval or question (idle, but they'd lose the card to a restart). */
  waitingOnPerson?: boolean;
};

/**
 * What the account server is asked to do: wake this machine at `at`, or
 * nothing. A Linux computer sends its wake URL; a DAEX Cloud Mac has none and
 * sends no `url` (the server starts a new Mac session for it instead).
 */
export type CloudTimedWake = { instanceId: string; url?: string; at: number } | { instanceId: string; clear: true };

/** The keep-awake's own idle clock after a check, for the status menu (`cloudActivityReporter.ts`). */
export type CloudIdleFacts = {
  /** What this check counted as work: the busy list, someone's use, a timer due soon. */
  busy: boolean;
  /** When the machine last had work, while it is idle; null while busy. */
  idleSince: number | null;
  /** The check that will ask the server to sleep it, unless work comes first; null while busy or with no sleep ask. */
  sleepsAt: number | null;
  /** The first check of this stretch awake (the brain's start, or the check after a wake). */
  awakeSince: number;
  /** True when the brain sees genuine work running (agents, active shell build, dev server, git/setup), not passive holds. */
  activeWork?: boolean;
};

export type CloudKeepAwakeOptions = {
  env?: NodeJS.ProcessEnv;
  adeHome: string;
  readBusy: () => Promise<CloudKeepAwakeBusy>;
  /** Sends the next timer to ADE's account server (it wakes the machine then). Rejects when it couldn't. */
  sendTimedWake?: (wake: CloudTimedWake) => Promise<{ capped?: boolean } | void>;
  /** Asks ADE's server to sleep this machine now (three minutes idle). Rejects when it couldn't; the provider's timer is the backstop. */
  /** `backupReportId`: the save just before said every lane is saved; the computer rests with it. */
  requestIdleSleep?: (instanceId: string, extras?: { backupReportId: string | null; signal?: AbortSignal }) => Promise<void>;
  /** Grows the disk if it's near full (it restarts the machine). True when it did, so sleep waits for the restart. */
  growDiskIfNeeded?: (stillIdle: () => boolean | Promise<boolean>) => Promise<boolean>;
  /**
   * The disk is close to the storage guard's stop line (a local read, no
   * server call): grow at the next check that finds nothing really running,
   * not at the three-minute idle point, so the grow comes before the guard
   * refuses a turn. Someone's use alone (`in_use`, a refused send, a watched
   * tool) doesn't keep it busy, but a use in the last
   * {@link CLOUD_EARLY_GROW_QUIET_MS} or a chat waiting on the person holds
   * the restart back.
   */
  diskGrowDueNow?: () => boolean;
  /**
   * Finer urgency signal for `growDiskEarlyIfDue`:
   * - `"exhausted"`: at/below the storage guard's stop line (<= 5% free). Grow
   *   immediately even when auto-resumable chat turns (`chat`, `agent_cli`,
   *   `in_use`, `chat_messages`) are active — DAEX resumes chats after a
   *   `disk_grow` restart, avoiding a permanent disk-full deadlock while busy.
   * - `"critical"`: near the stop line (<= 10% free). Grow once quiet.
   */
  diskGrowUrgency?: () => "none" | "critical" | "exhausted";
  /**
   * Non-disruptive safe cache cleanup run proactively under disk pressure when
   * no setup/install/move is running, freeing rebuildable package/build caches
   * before a restart-grow is needed.
   */
  pruneDiskCachesIfNeeded?: () => Promise<boolean>;
  /**
   * Moves the machine to its channel's newer image when the server says it is
   * behind (it restarts the machine). True when an update started, so sleep
   * waits for the restart. Runs before the disk grow, at the same idle moment.
   */
  updateIfBehind?: (stillIdle: () => boolean) => Promise<boolean>;
  /**
   * Sends the server when the machine last had work and, now and then, what
   * uses its disk (the dashboard reads both without a wake). Runs at the idle
   * moment, after the disk grow and before the sleep; a failure never holds
   * the sleep back. `lastWorkAt` is null when nothing ran since this brain started.
   */
  reportUse?: (lastWorkAt: number | null, stillIdle: () => boolean) => Promise<void>;
  /**
   * Saves what a client reads while the machine rests (`cloudRestSave.ts`:
   * the lane backups, the chats' last parts, shell and CLI copies, Git
   * summaries). Runs at the idle moment, before `reportUse`; it stops early
   * once someone uses the machine, and a failure never holds the sleep back.
   * Answers the backup report id when every lane is saved, for the sleep.
   */
  saveForRest?: (stillIdle: () => boolean) => Promise<string | null | void>;
  /**
   * Read at the idle moment, right after `saveForRest`: how long after it
   * rests this computer should wake on its own, or null. For work nobody
   * else wakes it for (a PR watch the account server can't watch). Sent to
   * the server with the sleep, never as a timer: it keeps no awake computer
   * awake. A failed send holds this sleep back to the next idle check.
   */
  restWakeAfterMs?: () => Promise<number | null>;
  /**
   * The machine woke from a sleep (or the brain's checks stopped for a long
   * gap), or the idle sleep it asked for did not happen. Called once each
   * time, at the first check after it or when the idle sleep's freeze lifts.
   * Never throws.
   */
  onWoke?: () => void;
  /**
   * The first sign of a wake, before `onWoke`: a late look or a clock drift in
   * the idle sleep's freeze (which can be only a stall), a gap between
   * checks, and always just before `onWoke` (also after an idle sleep that
   * did not happen). The freeze lifts only after the server confirms, which a
   * slow first minute awake can delay; what must wait for a wake waits from
   * here. Never throws.
   */
  onWakeSign?: () => void;
  /**
   * This computer's relay link (`syncTunnelClientService.ts`): closed once
   * the idle sleep's freeze holds and nothing came, just before the ask, so
   * other devices stop reaching it directly and use the account (its queue,
   * its wake); opened again when the freeze lifts.
   */
  relayLink?: { pause(reason: string): void; resume(reason: string): void };
  /**
   * The server's read of this computer, asked once the freeze passed its
   * limit after a yes: `running` when it reads this computer running with no
   * sleep (or stop) under way, so the sleep failed and the freeze lifts;
   * `sleeping` when the sleep is under way or done, so the freeze holds (on a
   * Mac, until NoMac ends the session). Rejects when it couldn't read: the
   * freeze holds and it asks again. Without it, the freeze lifts at the limit.
   */
  readSleepState?: () => Promise<"running" | "sleeping">;
  /**
   * Tells the server this brain started, which settles a waiting update.
   * `sleepWhenIdle`: the machine woke only for that update, so it sleeps at
   * its first idle check instead of after three minutes. `idleMinutes`: this
   * computer's own idle wait (a DAEX Cloud Mac's, 5 by default), in place of
   * the three minutes. Rejects to retry on a dedicated exponential backoff
   * timer starting at 5 s (capped at 30 min).
   */
  reportBooted?: () => Promise<{ sleepWhenIdle: boolean; idleMinutes?: number }>;
  /**
   * A DAEX Cloud Mac has no wake URL: while busy, the brain reports use to the
   * server every {@link CLOUD_MAC_BUSY_REPORT_MS} instead, and the server runs
   * a command NoMac's idle clock counts. Never awaited by a check.
   */
  reportBusy?: () => Promise<void>;
  /** The idle clock after each check (and after a boot report moves it). Never throws. */
  onIdleFacts?: (facts: CloudIdleFacts) => void;
  /** Each check's moment and busy reasons, for the sustained-CPU watch (`cloudSustainedCpu.ts`). Never throws. */
  sampleCpu?: (at: number, reasons: readonly string[]) => void;
  /**
   * A DAEX Cloud Mac's drive care (`cloudMacDriveCare.ts`): each check's busy
   * reasons, outside the idle sleep's freeze. It starts its own run when the
   * drive is low; the check never waits for it.
   */
  careForDrive?: (reasons: readonly string[]) => unknown;
  fetch?: (url: string, init: { method: string; signal: AbortSignal }) => Promise<{ status: number }>;
  logger?: {
    info(event: string, data?: unknown): void;
    warn(event: string, data?: unknown): void;
  };
  intervalMs?: number;
  /** Debounce window for `refreshState()` file updates (default {@link CLOUD_KEEP_AWAKE_REFRESH_DEBOUNCE_MS}). */
  refreshDebounceMs?: number;
  now?: () => number;
};

export type CloudKeepAwake = {
  start(): void;
  dispose(): void;
  /**
   * Another machine just did work here (a command, a chat send, a file copied
   * in; never a read). Short commands finish between pings, so without this a
   * machine someone works on through the relay looked idle and slept under
   * them. Pings at once unless one went out within the interval. `what` names
   * the call (`chat.sendMessage`), so a long hold can say what kept it awake.
   */
  noteUse(what?: string): Promise<void>;
  /** Lift an unasked idle-sleep freeze before the door without resetting idle clocks until the call succeeds. */
  liftIdleFreezeBeforeAsk(): void;
  /**
   * Someone is typing in a chat of this machine. Counts as use (the machine
   * sleeps three minutes after the last keystroke) only within
   * {@link CLOUD_TYPING_KEEPS_AWAKE_MS} of the last real work. False when it
   * didn't count.
   */
  noteTyping(): boolean;
  /**
   * Lightweight debounced refresh of `keep-awake.json` from live `readBusy()`,
   * with no pings, disk prune, or idle-sleep side effects (safe even while a
   * full `tick()` awaits maintenance). Wired to chat/PTY/hold transitions so
   * wait-for-idle readers see busy↔idle changes within ~200 ms instead of 60 s.
   */
  refreshState(): void;
  /**
   * Live in-memory busy snapshot for the `cloud.busyState` RPC, applying the
   * exact same Mac `waiting_on_person` grace rules as `keep-awake.json`.
   */
  readBusyState(): Promise<{
    busy: boolean;
    reasons: string[];
    waitingOnPerson?: boolean;
    updatedAt: number;
  }>;
  /**
   * The person's Sleep comes: no new ping for `ms`, and it ends when none is out any more (at most
   * `PING_TIMEOUT_MS`). A late one wakes the computer again. Also when its prepare fails and lifts
   * the freeze: the server sleeps the computer all the same.
   */
  holdPings(ms: number): Promise<void>;
  /**
   * The person's Sleep comes next: its prepare is done and the server sleeps the computer within seconds. The
   * watch of the idle sleep's freeze takes over: it holds the door until the wake (one too short for the checks to
   * see, too), or until the server says the computer runs on, then `onWoke`.
   */
  watchPersonSleep(): void;
  /** The server keeps the computer after all (`ade cloud unfreeze`): the Sleep or the delete it prepared does not come. */
  noteKept(): void;
  /**
   * The server read this computer asleep at `sleptAt` and woke it. A sleep's freeze from before that ends, one whose
   * ask lost its answer to the sleep too: a pause of a few seconds looks like none to the watch. A later one holds.
   */
  noteSlept(sleptAt: number): void;
  /** One check now (tests, and a host that knows work just started). */
  tick(): Promise<void>;
};

/** The files this brain and ADE share under `$ADE_HOME/cloud`. */
export function cloudKeepAwakePaths(adeHome: string) {
  const dir = path.join(adeHome, "cloud");
  return { dir, wakeUrl: path.join(dir, "wake.json"), state: path.join(dir, "keep-awake.json") };
}

/** The machine's wake URL, only when it was written for this machine (a forked disk carries its source's). */
function readWakeUrl(file: string, instanceId: string): string | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as { instanceId?: unknown; url?: unknown };
    if (value?.instanceId !== instanceId || typeof value.url !== "string") return null;
    return /^https:\/\/[a-z0-9-]+\.agent37\.app\/?$/i.test(value.url) ? value.url : null;
  } catch {
    return null;
  }
}

export function createCloudKeepAwake(options: CloudKeepAwakeOptions): CloudKeepAwake {
  const env = options.env ?? process.env;
  const enabled = isAdeCloudComputer(env);
  const instanceId = env.ADE_CLOUD_INSTANCE_ID?.trim() ?? "";
  const paths = cloudKeepAwakePaths(options.adeHome);
  const intervalMs = Math.max(1_000, options.intervalMs ?? CLOUD_KEEP_AWAKE_INTERVAL_MS);
  const refreshDebounceMs = Math.max(0, options.refreshDebounceMs ?? CLOUD_KEEP_AWAKE_REFRESH_DEBOUNCE_MS);
  const now = options.now ?? Date.now;
  const fetcher = options.fetch ?? ((url, init) => fetch(url, { ...init, redirect: "manual" }));
  let timer: ReturnType<typeof setInterval> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshing = false;
  let refreshPending = false;
  let ticking = false;
  let disposed = false;
  /** busy, reasons, wake-URL presence, and waitingOnPerson as last written. */
  let lastState: string | null = null;
  /** Wall time `keep-awake.json` was last written, so continuous work still refreshes `updatedAt`. */
  let lastWrittenAt: number | null = null;
  /** Monotonic sequence incremented before each `readBusy()` call so an older `tick()` never overwrites a newer `refreshState()`. */
  let busyReadSeq = 0;
  let latestPersistedSeq = 0;
  let lastPingAt: number | null = null;
  /** The last ping that work asked for (the boot and each wake count as one), for `CLOUD_REST_STEPS_PING_MS`. */
  let lastWorkPingAt = now();
  /** The pings still out, and until when no new one starts, for `holdPings`. */
  const pingsOut = new Set<Promise<boolean>>();
  let pingsHeldUntil = 0;
  /** Work noted since the last check took it. Kept until one does, however late it runs. */
  let usedSinceTick = false;
  /** Real use since the last check (`noteUse`), as opposed to typing alone (`noteTyping`). */
  let workedSinceTick = false;
  let lastPingOk: boolean | null = null;
  let warnedNoUrl = false;
  /** What the account server holds for this machine, as last sent: `none`, `<url>|<at>`, or null before the first send. */
  let sentWake: string | null = null;
  /** Timer explicitly capped by the server (`capped: true`): suppresses retry storms while idle and clears on real work so unchanged timers re-register. */
  let cappedWake: string | null = null;
  /** The last moment the machine had work. Starts at boot: a fresh machine gets the full three minutes. */
  let lastBusyAt = now();
  /** The last moment someone used the machine (`noteUse`), for the early grow. */
  let lastUseAt: number | null = null;
  /** The last moment real work ran (never the boot itself), for `reportUse`. */
  let lastWorkAt: number | null = null;
  /** The last work that wasn't typing (boot, a noted use, a busy check): the typing guard's start. */
  let lastNonTypingActivityAt = lastBusyAt;
  let lastTickAt: number | null = null;
  /** The timer the last check read (and sent, when it could). */
  let checkedWakeAt: number | null = null;
  /** The stuck timer `liveWakeAt` last logged, so each is logged once. */
  let loggedStuckWakeAt: number | null = null;
  /** The first check of this stretch awake, for `onIdleFacts`. */
  let awakeSince = lastBusyAt;
  /** The last check found work. */
  let wasBusy = false;
  /** The last check found genuine work (excluding passive holds like `in_use`, `schedule`, `waiting_on_person`). */
  let wasActiveWork = false;
  /** Asked the server to sleep this machine; the next check runs after a wake, or a failed ask. */
  let askedToSleep = false;
  /** When the open idle-sleep ask went out; a wake long after it means the ask worked. */
  let sleepAskedAt: number | null = null;
  /** The boot report reached the server (or there is none to send); one in flight at a time. */
  let bootReported = !options.reportBooted;
  let bootReporting = false;
  /** After a failure the next try waits, doubling up to half an hour. */
  let bootReportFailures = 0;
  let bootReportRetryAt = 0;
  let bootReportRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearBootReportRetryTimer = (): void => {
    if (!bootReportRetryTimer) return;
    clearTimeout(bootReportRetryTimer);
    bootReportRetryTimer = null;
  };
  /** Idle this long and the brain asks for the sleep: three minutes, or the computer's own wait from its boot report. */
  let idleSleepAfterMs = CLOUD_IDLE_SLEEP_AFTER_MS;
  /** A DAEX Cloud Mac: no wake URL, a busy report to the server instead. */
  const onMac = isAdeCloudMac(env);
  const sleepFailures = createCloudPowerFailures("cloud_idle_sleep");
  let lastBusyReportAt: number | null = null;
  /** A Mac: when the current wait on the person began (null while none, or once real work ran since). */
  let waitingOnPersonSince: number | null = null;
  /** Consecutive `readBusy` failures; capped so a permanently broken reader cannot keep a box billing forever. */
  let consecutiveReadBusyErrors = 0;
  /** The idle sleep's freeze, while this brain holds it: when the ask went out (null before it), and its watch. */
  let freeze: {
    askedAt: number | null;
    /** The server answered the ask with a yes; when (wall clock), and the time awake then. */
    answered: boolean;
    answeredAt: number;
    answeredAwakeMs: number;
    relayPaused: boolean;
    watch: ReturnType<typeof setInterval> | null;
    lastLookAt: number;
    lastLookMono: number;
    awakeMs: number;
    /** When the server may be asked again, and whether a read is in flight. */
    nextReadAt: number;
    recheckAttempts: number;
    reading: boolean;
    /** A late look or a drift of the clocks (a wake, a stall, or a step of the wall clock): the server confirms which before the freeze lifts. */
    driftSeen: boolean;
    /** The ask still open, and the server read a drift as a sleep still coming: the time awake when it is asked again. */
    openAskRecheckAt: number | null;
    /** Stops the check's wait on the open ask when the freeze ends first (its answer lost to a sleep). */
    leaveAsk: (() => void) | null;
    /** The person's Sleep holds it (`watchPersonSleep`), not an idle sleep of its own. */
    person: boolean;
  } | null = null;
  const freezeLimitMs = onMac ? CLOUD_MAC_IDLE_STOP_FREEZE_LIMIT_MS : CLOUD_IDLE_SLEEP_FREEZE_LIMIT_MS;
  const newFreeze = (): NonNullable<typeof freeze> => ({
    askedAt: null, answered: false, answeredAt: 0, answeredAwakeMs: 0, relayPaused: false, watch: null, lastLookAt: now(), lastLookMono: monotonicNow(), awakeMs: 0,
    nextReadAt: freezeLimitMs, recheckAttempts: 0, reading: false, driftSeen: false, openAskRecheckAt: null, leaveAsk: null, person: false,
  });

  /** The busy reasons of the last check: since when each has held, and whether its long hold was reported. */
  const heldReasons = new Map<string, { since: number; lastSeenAt: number; reported: boolean }>();
  /** The calls counted as use while `in_use` holds, with how often each came. */
  const usesInHold = new Map<string, number>();
  const topUses = (): string => [...usesInHold].sort((a, b) => b[1] - a[1]).slice(0, LONG_HOLD_USES_NAMED)
    .map(([what, count]) => `${what} ${count}`).join(", ");
  /** One check's reasons (none at a wake: every hold ended with the sleep). */
  const noteHeldReasons = (reasons: readonly string[], at: number): void => {
    // A hold file can hold any text, so the line names only the reasons DAEX knows.
    const named = (reason: string): string => (Object.hasOwn(MOVE_DELETE_WAITS_FOR, reason) ? reason : "other");
    const report = (reason: string, held: { since: number; lastSeenAt: number }, ended: boolean): void => {
      options.logger?.warn("cloud.long_hold", {
        reason: named(reason),
        since: new Date(held.since).toISOString(),
        minutes: Math.round((held.lastSeenAt - held.since) / 60_000),
        ended,
        otherReasons: reasons.filter((other) => other !== reason).map(named),
        ...(reason === "in_use" && usesInHold.size > 0 ? { uses: topUses() } : {}),
      });
    };
    for (const [reason, held] of heldReasons) {
      if (reasons.includes(reason)) continue;
      heldReasons.delete(reason);
      if (held.reported) report(reason, held, true);
      if (reason === "in_use") usesInHold.clear();
    }
    for (const reason of reasons) {
      const held = heldReasons.get(reason);
      if (held) held.lastSeenAt = at;
      else heldReasons.set(reason, { since: at, lastSeenAt: at, reported: false });
    }
    for (const [reason, held] of heldReasons) {
      if (held.reported || at - held.since < CLOUD_LONG_HOLD_MS) continue;
      held.reported = true;
      report(reason, held, false);
    }
  };

  const wakeSign = (): void => {
    try {
      options.onWakeSign?.();
    } catch (error) {
      options.logger?.warn("cloud.on_wake_sign_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  /**
   * A wake (or the end of an idle sleep that did not happen): a fresh stretch
   * awake with its full idle wait, and `onWoke` (messages queued meanwhile, timers).
   * `slept`: it did sleep, so the next rest save gets its pings again. A refused
   * sleep gets none, or the pings would hold a paid computer awake for good.
   */
  const woke = (at: number, slept: boolean): void => {
    if (slept) {
      sleepFailures.reset();
      // A fresh wake after sleeping (e.g. human Start or after the 24h rolling window) should re-check capped timers.
      cappedWake = null;
    }
    wakeSign();
    if (slept) lastWorkPingAt = at;
    noteHeldReasons([], at);
    lastBusyAt = at;
    awakeSince = at;
    askedToSleep = false;
    // This is the wake: the next check sees no gap and does not count it again.
    if (lastTickAt != null) lastTickAt = at;
    try {
      options.onWoke?.();
    } catch (error) {
      options.logger?.warn("cloud.on_woke_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  /** The person's Sleep runs: its save of the chats, then the server's sleep. */
  const personSleepHolds = (): boolean => cloudFreezeHolds("sleep", now());
  /** `woke` would open the door in the middle of that: a check after it counts the wake, and no idle sleep starts before. */
  const wokeDuringPersonSleep = (at: number): void => {
    askedToSleep = true;
    lastBusyAt = at;
  };

  /**
   * Someone's use while the freeze holds and the ask has not gone out: the
   * last look would cancel the sleep for it anyway, so the freeze ends now,
   * before the door that runs right after the use is noted refuses that same
   * work. Once the ask went out, the door keeps refusing.
   */
  const useEndsFreezeBeforeAsk = (): void => {
    if (freeze && freeze.askedAt == null) endFreeze("came_work");
  };

  /**
   * Ends the idle sleep's freeze, once: lifted, the relay link open again.
   * `came_work`: work came before the ask, which never went out. Every other
   * end is after the ask (refused, failed, did not sleep, woke) and counts
   * as a wake. While the person's Sleep saves the chats, an idle sleep's freeze
   * ends alone, or the door opens in the middle of that save: a check after it
   * counts the wake.
   */
  const endFreeze = (why: "came_work" | "refused" | "did_not_sleep" | "woke"): void => {
    const current = freeze;
    if (!current) return;
    freeze = null;
    if (current.watch) clearInterval(current.watch);
    // An ask still open (its answer lost to the sleep) no longer holds the checks back.
    current.leaveAsk?.();
    liftCloudIdleSleepFreeze(now());
    const leavesPersonSleep = !current.person && personSleepHolds();
    if (current.answered && !leavesPersonSleep) pingsHeldUntil = 0;
    if (current.relayPaused) options.relayLink?.resume(why);
    const askedMsAgo = current.askedAt == null ? null : now() - current.askedAt;
    options.logger?.info("cloud.idle_sleep_freeze_lifted", { why, askedMsAgo });
    if (why === "came_work" || why === "woke" || current.person || leavesPersonSleep) sleepFailures.reset();
    if (why === "did_not_sleep") {
      const verified = Boolean(options.readSleepState);
      const consecutiveFailures = verified && !current.person && !leavesPersonSleep ? sleepFailures.record("still_running", now()) : 0;
      options.logger?.warn("cloud.idle_sleep_did_not_happen", {
        askedMsAgo, askOpen: sleepAskedAt != null, phase: "verify", operation: current.person ? "person_sleep" : "idle_sleep",
        reason: verified ? "still_running" : "unverified", outcome: "awake", consecutiveFailures,
      });
    }
    if (why === "came_work") return;
    if (leavesPersonSleep) wokeDuringPersonSleep(now());
    else woke(now(), why === "woke");
  };

  /**
   * Asks the server whether this computer runs (`readSleepState`). Past the
   * limit after its yes: running means the sleep failed (lift), sleeping means
   * it is still coming (hold, and ask again). After a late look or a drift of
   * the clocks: running means it woke (lift), sleeping means the brain only
   * stalled or the wall clock only stepped (a time correction) and the sleep
   * is still coming (hold).
   */
  const nextFreezeRecheckDelayMs = (current: NonNullable<typeof freeze>): number => {
    const index = Math.min(current.recheckAttempts, FREEZE_RECHECK_BACKOFF_MS.length - 1);
    current.recheckAttempts += 1;
    return FREEZE_RECHECK_BACKOFF_MS[index] ?? FREEZE_RECHECK_MAX_MS;
  };

  const askServer = (current: NonNullable<typeof freeze>, why: "limit" | "drift"): void => {
    if (current.reading) return;
    current.reading = true;
    const recheckMs = why === "limit" ? nextFreezeRecheckDelayMs(current) : FREEZE_RECHECK_MAX_MS;
    if (why === "limit") current.nextReadAt = current.awakeMs + recheckMs;
    // The door's wall-clock backstop must not open it while the answer is out or the sleep is coming.
    freezeCloudComputerForIdleSleep(now(), recheckMs + FREEZE_BACKSTOP_SLACK_MS);
    void options.readSleepState!().then(
      (state) => {
        if (freeze !== current) return;
        if (state === "running") {
          endFreeze(why === "drift" ? "woke" : "did_not_sleep");
          return;
        }
        if (why === "drift") {
          current.driftSeen = false;
          // The ask still open: a provider that reads the wake late is asked again, until the ask ends.
          if (!current.answered) current.openAskRecheckAt = current.awakeMs + nextFreezeRecheckDelayMs(current);
          options.logger?.info("cloud.idle_sleep_clock_step", { awakeMs: current.awakeMs, askOpen: !current.answered });
          return;
        }
        options.logger?.info("cloud.idle_sleep_still_coming", { awakeMs: current.awakeMs });
      },
      (error: unknown) => {
        if (freeze !== current) return;
        options.logger?.warn("cloud.idle_sleep_state_read_failed", { why, phase: "verify", ...idleSleepFailure(error), outcome: "retry" });
      },
    ).finally(() => {
      current.reading = false;
    });
  };

  /**
   * From the ask on: a late look or the wall clock running ahead of the
   * monotonic one (see {@link FREEZE_WATCH_MS}) is a wake, confirmed by the
   * server, as a stalled event loop or a step of the wall clock alone would
   * read the same. Time awake past the
   * limit asks the server once the ask was answered: an open ask ends in its
   * own answer or timeout. Without a server read, each lifts at once.
   */
  const watchFreeze = (): void => {
    const current = freeze;
    if (!current || current.watch) return;
    current.askedAt = now();
    current.lastLookAt = current.askedAt;
    current.lastLookMono = monotonicNow();
    current.watch = setInterval(() => {
      if (freeze !== current) return;
      const at = now();
      const mono = monotonicNow();
      const monoStep = Math.max(0, mono - current.lastLookMono);
      const wallStep = at - current.lastLookAt;
      const drift = wallStep - monoStep;
      // A late look: the brain did not run for most of the step (a sleep with
      // the clocks counting, or a stalled event loop), so only one look's worth
      // counts as awake, and the settle rule below waits for real time awake.
      const late = monoStep > FREEZE_WATCH_MS + FREEZE_WAKE_DRIFT_MS;
      current.lastLookAt = at;
      current.lastLookMono = mono;
      current.awakeMs += late ? FREEZE_WATCH_MS : monoStep;
      if (late || drift > FREEZE_WAKE_DRIFT_MS) {
        options.logger?.info(late ? "cloud.idle_sleep_late_look" : "cloud.idle_sleep_clock_drift", { wallStepMs: wallStep, monoStepMs: monoStep });
        wakeSign();
        if (!options.readSleepState) {
          endFreeze("woke");
          return;
        }
        current.driftSeen = true;
      }
      // A drift is asked about at every look until the server answers.
      // Right after the yes the provider can still read running for a few seconds before
      // the computer freezes: a drift is asked about only after
      // {@link FREEZE_DRIFT_SETTLE_AWAKE_MS} awake since the yes (a short sleep, seen
      // within seconds of its wake), or after {@link FREEZE_DRIFT_SETTLE_WALL_MS} by the
      // wall clock (a long one, seen at once).
      // While the ask is open the server still reads the computer running until it sleeps
      // it, so the wait counts from the ask and is longer
      // ({@link FREEZE_OPEN_ASK_SETTLE_AWAKE_MS}). A Mac's idle stop ends this brain, so
      // a drift there with the ask open is a stall or a step: the ask's own end decides.
      if (current.driftSeen) {
        const settled = current.answered
          ? current.awakeMs - current.answeredAwakeMs >= FREEZE_DRIFT_SETTLE_AWAKE_MS
            || at - current.answeredAt >= FREEZE_DRIFT_SETTLE_WALL_MS
          : !onMac && current.askedAt != null && (
            current.awakeMs >= FREEZE_OPEN_ASK_SETTLE_AWAKE_MS
            || at - current.askedAt >= FREEZE_DRIFT_SETTLE_WALL_MS
          );
        if (settled) askServer(current, "drift");
        return;
      }
      if (!current.answered) {
        if (current.openAskRecheckAt != null && current.awakeMs >= current.openAskRecheckAt) askServer(current, "drift");
        return;
      }
      if (current.awakeMs < freezeLimitMs) return;
      if (!options.readSleepState) {
        endFreeze("did_not_sleep");
        return;
      }
      if (current.awakeMs >= current.nextReadAt) askServer(current, "limit");
    }, FREEZE_WATCH_MS);
    current.watch.unref?.();
  };

  /** Once per brain start, beside the checks: a slow server must not hold a busy machine's ping back. */
  const reportBoot = (fromRetryTimer = false): void => {
    if (bootReported || bootReporting || !options.reportBooted) return;
    if (fromRetryTimer) {
      bootReportRetryAt = 0;
    } else if (now() < bootReportRetryAt) {
      return;
    }
    clearBootReportRetryTimer();
    bootReporting = true;
    void options.reportBooted().then(
      ({ sleepWhenIdle, idleMinutes }) => {
        if (disposed) return;
        bootReported = true;
        clearBootReportRetryTimer();
        // A whole number of minutes from 1 to 60; anything else keeps three minutes.
        if (typeof idleMinutes === "number" && Number.isInteger(idleMinutes) && idleMinutes >= 1 && idleMinutes <= 60) idleSleepAfterMs = idleMinutes * 60_000;
        options.logger?.info("cloud.boot_reported", { sleepWhenIdle, idleMinutes: idleSleepAfterMs / 60_000 });
        // Woken only for an update: the next idle check may sleep it at once.
        if (sleepWhenIdle && !wasBusy) {
          lastBusyAt = Math.min(lastBusyAt, now() - idleSleepAfterMs);
          emitIdleFacts();
        }
      },
      (error: unknown) => {
        // A server without the boot report (404) never gets one: stop for this brain's life.
        if ((error as { status?: unknown } | null)?.status === 404) {
          bootReported = true;
          clearBootReportRetryTimer();
          options.logger?.info("cloud.boot_report_unsupported", {});
          return;
        }
        bootReportFailures += 1;
        const retryBaseMs = Math.min(intervalMs, BOOT_REPORT_INITIAL_RETRY_MS);
        const delayMs = Math.min(BOOT_REPORT_RETRY_MAX_MS, retryBaseMs * 2 ** (bootReportFailures - 1));
        bootReportRetryAt = now() + delayMs;
        if (!disposed) {
          clearBootReportRetryTimer();
          bootReportRetryTimer = setTimeout(() => {
            bootReportRetryTimer = null;
            if (!disposed) reportBoot(true);
          }, delayMs);
          bootReportRetryTimer.unref?.();
        }
        if (bootReportFailures === 1 || bootReportFailures % 10 === 0) {
          options.logger?.warn("cloud.boot_report_failed", { error: error instanceof Error ? error.message : String(error), failures: bootReportFailures });
        }
      },
    ).finally(() => {
      bootReporting = false;
    });
  };

  /**
   * The idle clock as `sleepIfIdleLongEnough` reads it: it asks for the sleep
   * at the first check (one every interval after the last) at least
   * {@link CLOUD_IDLE_SLEEP_AFTER_MS} (or the boot report's own wait, less its 5 s slack) after the last work.
   */
  const emitIdleFacts = (): void => {
    if (!options.onIdleFacts || lastTickAt == null) return;
    const idleSince = wasBusy ? null : lastBusyAt;
    let sleepsAt: number | null = null;
    if (idleSince != null && options.requestIdleSleep) {
      const due = idleSince + idleSleepAfterMs - 5_000;
      sleepsAt = lastTickAt + Math.max(0, Math.ceil((due - lastTickAt) / intervalMs)) * intervalMs;
      // Sent between checks (a boot report after one): a check that already
      // passed asks nothing more, so the next one is when it sleeps.
      const at = now();
      if (sleepsAt < at - 1_000) sleepsAt += Math.ceil((at - sleepsAt) / intervalMs) * intervalMs;
    }
    try {
      options.onIdleFacts({ busy: wasBusy, idleSince, sleepsAt, awakeSince, activeWork: wasActiveWork });
    } catch (error) {
      options.logger?.warn("cloud.idle_facts_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  /**
   * The next timer, or null when it is more than
   * {@link CLOUD_OVERDUE_TIMER_IGNORE_MS} past due: a timer that late keeps
   * failing to fire, and must not hold the machine awake. Logged once per timer.
   */
  const liveWakeAt = (at: number | null | undefined): number | null => {
    if (at == null) return null;
    if (at >= now() - CLOUD_OVERDUE_TIMER_IGNORE_MS) return at;
    if (at !== loggedStuckWakeAt) {
      loggedStuckWakeAt = at;
      options.logger?.warn("cloud.overdue_timer_ignored", { overdueMs: now() - at });
    }
    return null;
  };

  /**
   * Sends the next timer when it changed. Answers `"held"` when the server
   * holds the timer, `"capped"` when the server intentionally capped a runaway
   * loop (suppresses retries without stretching the keep-awake window until
   * real work clears `cappedWake`), or `"unsent"` on failure/clear.
   */
  const syncTimedWake = async (url: string | null, nextWakeAt: number | null): Promise<"held" | "capped" | "unsent"> => {
    if (!options.sendTimedWake) return "unsent";
    let wake: CloudTimedWake = { instanceId, clear: true };
    if (nextWakeAt != null && onMac) wake = { instanceId, at: nextWakeAt };
    else if (nextWakeAt != null && url != null) wake = { instanceId, url, at: nextWakeAt };
    const holds = !("clear" in wake);
    const wanted = "clear" in wake ? "none" : `${wake.url ?? "mac"}|${wake.at}`;
    if (wanted === sentWake) return holds ? "held" : "unsent";
    if (holds && wanted === cappedWake) return "capped";
    try {
      const answer = await options.sendTimedWake(wake);
      if (holds && answer && answer.capped === true) {
        cappedWake = wanted;
        sentWake = null;
        return "capped";
      }
      cappedWake = null;
      sentWake = wanted;
      return holds ? "held" : "unsent";
    } catch (error) {
      // Tried again next tick; meanwhile the machine stays awake for it (the hour window).
      options.logger?.warn("cloud.timed_wake_send_failed", { error: error instanceof Error ? error.message : String(error) });
      return "unsent";
    }
  };

  /**
   * The rest wake (`restWakeAfterMs`), sent so the computer wakes that long
   * after it rests: the server's lead is added, as it wakes a computer that
   * much before `at`. Kept when a timer the server holds comes sooner. False
   * only when the send failed: the sleep waits for the next idle check.
   */
  const sendRestWake = async (url: string | null): Promise<boolean> => {
    if (!options.restWakeAfterMs || !options.sendTimedWake || (!onMac && !url)) return true;
    let afterMs: number | null;
    try {
      afterMs = await options.restWakeAfterMs();
    } catch (error) {
      options.logger?.warn("cloud.rest_wake_read_failed", { error: error instanceof Error ? error.message : String(error) });
      return true;
    }
    if (afterMs == null || !Number.isFinite(afterMs) || afterMs < 0) return true;
    const restAt = now() + afterMs + (onMac ? CLOUD_MAC_WAKE_LEAD_MS : CLOUD_WAKE_LEAD_MS);
    if (checkedWakeAt != null && checkedWakeAt > now() && checkedWakeAt <= restAt) return true;
    // The next check (after a wake, or a refused sleep) sends its own timer again: `sentWake` no longer matches.
    const status = await syncTimedWake(url, restAt);
    if (status === "held") options.logger?.info("cloud.rest_wake_sent", { afterMs });
    return status === "held" || status === "capped";
  };

  /** Written on every change (and periodically while steady), so ADE can read fresh busy state. */
  const writeState = (busy: boolean, reasons: string[], hasWakeUrl: boolean, waitingOnPerson = false) => {
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      const tmp = `${paths.state}.${process.pid}.tmp`;
      const updatedAt = now();
      fs.writeFileSync(tmp, `${JSON.stringify({
        v: 1,
        pid: process.pid,
        busy,
        reasons,
        hasWakeUrl,
        ...(waitingOnPerson ? { waitingOnPerson: true } : {}),
        lastPingAt,
        lastPingOk,
        updatedAt,
      })}\n`, { mode: 0o600 });
      fs.renameSync(tmp, paths.state);
      lastWrittenAt = updatedAt;
    } catch (error) {
      options.logger?.warn("cloud.keep_awake_state_write_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const persistState = (
    busy: boolean,
    reasons: string[],
    hasWakeUrl: boolean,
    waitingOnPerson = false,
    forceTimestamp = false,
    readSeq?: number,
  ): void => {
    if (readSeq != null) {
      if (readSeq < latestPersistedSeq) return;
      latestPersistedSeq = readSeq;
    }
    const key = `${busy}|${reasons.join(",")}|${hasWakeUrl}|${waitingOnPerson}`;
    if (key !== lastState) {
      options.logger?.info("cloud.keep_awake_state", {
        busy,
        reasons,
        hasWakeUrl,
        ...(waitingOnPerson ? { waitingOnPerson: true } : {}),
      });
      lastState = key;
      writeState(busy, reasons, hasWakeUrl, waitingOnPerson);
      return;
    }
    if (forceTimestamp || lastWrittenAt == null || now() - lastWrittenAt >= intervalMs) {
      writeState(busy, reasons, hasWakeUrl, waitingOnPerson);
    }
  };

  const ping = (url: string): Promise<boolean> => {
    const sent = sendPing(url);
    pingsOut.add(sent);
    void sent.finally(() => pingsOut.delete(sent));
    return sent;
  };
  const sendPing = async (url: string): Promise<boolean> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
    try {
      // Any answer counts: nothing listens on the port, so the provider's edge
      // answers 502, and the request still reaches the machine and resets its
      // idle timer.
      await fetcher(url, { method: "GET", signal: controller.signal });
      return true;
    } catch (error) {
      options.logger?.warn("cloud.keep_awake_ping_failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      clearTimeout(timeout);
    }
  };

  /**
   * Pings while the steps before the idle sleep run, and notices a sleep that
   * came in the middle of them anyway: that is a wake, so the machine must not
   * go straight back to sleep.
   */
  const pingThroughRestSteps = (url: string | null): { slept: () => boolean; end: () => Promise<void>; stop: () => void } => {
    let beatAt = now();
    let slept = false;
    let pinging: Promise<void> = Promise.resolve();
    const look = (): void => {
      const at = now();
      if (!slept && at - beatAt > intervalMs * SLEEP_GAP_INTERVALS) {
        slept = true;
        wakeSign();
      }
      beatAt = at;
    };
    const beat = (): void => {
      look();
      // Nor under a freeze: the person's own Sleep can come while these steps run, or while this ping waits for the last one.
      const held = (): boolean => disposed || now() < pingsHeldUntil || cloudFreezeRefusal(now()) !== null;
      if (!url || held() || now() - lastWorkPingAt >= CLOUD_REST_STEPS_PING_MS) return;
      pinging = pinging.then(async () => {
        if (held()) return;
        lastPingOk = await ping(url);
        lastPingAt = now();
      });
    };
    beat();
    const beats = setInterval(beat, intervalMs);
    beats.unref?.();
    return {
      slept: () => slept,
      // A ping that lands after the sleep would wake the machine again, so the last one is waited for.
      end: async () => {
        clearInterval(beats);
        await pinging;
        look();
      },
      stop: () => clearInterval(beats),
    };
  };

  /**
   * Three minutes with no work: an update or a grow if one is due, else ask
   * the server to sleep the machine. Both restart the machine, so neither
   * starts while a chat waits on the person (a restart would lose their
   * approval card or question); the sleep still goes ahead.
   */
  const sleepIfIdleLongEnough = async (at: number, waitingOnPerson: boolean, url: string | null): Promise<void> => {
    // Checks land a few milliseconds around each minute; that shouldn't cost a whole extra minute.
    if (!options.requestIdleSleep || at - lastBusyAt < idleSleepAfterMs - 5_000 || personSleepHolds()) return;
    askedToSleep = true;
    const rest = pingThroughRestSteps(url);
    const stillIdle = (): boolean => !usedSinceTick && !rest.slept();
    // This ask's own freeze. The person's Sleep can come at any step and takes the door over (`watchPersonSleep`):
    // from then on nothing here ends a freeze, or the computer takes work after the backups of that Sleep.
    let mine: typeof freeze = null;
    let phase = "update";
    try {
      // An image behind its channel's goes first: the update restarts the
      // machine, and the new brain sleeps it once it is idle again. A failed
      // check (an older server) never stands in the way of the sleep.
      const updating = waitingOnPerson ? false : await options.updateIfBehind?.(stillIdle).catch((error: unknown) => {
        options.logger?.warn("cloud.idle_update_check_failed", { error: error instanceof Error ? error.message : String(error) });
        return false;
      });
      if (updating) {
        sleepFailures.reset();
        options.logger?.info("cloud.idle_update_started", { idleMs: at - lastBusyAt });
        return;
      }
      phase = "grow_disk";
      if (!waitingOnPerson && await options.growDiskIfNeeded?.(stillIdle)) {
        sleepFailures.reset();
        return;
      }
      phase = "save";
      const backupReportId = await options.saveForRest?.(stillIdle).catch((error: unknown) => {
        options.logger?.warn("cloud.idle_rest_save_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      }) ?? null;
      await options.reportUse?.(lastWorkAt, stillIdle).catch((error: unknown) => {
        options.logger?.warn("cloud.idle_use_report_failed", { error: error instanceof Error ? error.message : String(error) });
      });
      phase = "finish_save";
      await rest.end();
      // The brain is stopping: nothing to freeze, and nothing to ask. Or the person's own Sleep came during the save,
      // and may have ended again (`woke`): the computer then gets its full idle wait.
      if (disposed || freeze || !askedToSleep) return;
      if (personSleepHolds()) {
        askedToSleep = false;
        if (rest.slept()) wokeDuringPersonSleep(now());
        return;
      }
      if (rest.slept()) {
        options.logger?.info("cloud.idle_steps_cut_by_sleep", {});
        woke(now(), true);
        return;
      }
      // Work noted while the save ran wins: sleep waits for the next idle stretch.
      if (usedSinceTick) {
        askedToSleep = false;
        return;
      }
      // The freeze starts here, after the save (which can take minutes, and
      // stops early on use), and before the last look: work that came before
      // it is in what the look reads (a remote call notes its use before it
      // runs). Someone's work during the look ends the freeze at once
      // (`useEndsFreezeBeforeAsk`) and goes ahead; from the ask on, work is
      // refused at the door with `computer_sleeping`, before it changes anything.
      mine = freeze = newFreeze();
      freezeCloudComputerForIdleSleep(now(), Math.max(freezeLimitMs, FREEZE_ASK_TIMEOUT_MS) + FREEZE_BACKSTOP_SLACK_MS);
      // Busy is read again too: work that started during the save may not be in it.
      // A timer that changed during the save (a project done opening) is
      // not on the server yet: no sleep now, the next check sends it first.
      const busyAfterSave = usedSinceTick ? true : await options.readBusy().then(
        (busy) => busy.busy || liveWakeAt(busy.nextWakeAt) !== checkedWakeAt,
        () => true,
      );
      if (freeze && freeze !== mine) return;
      if (usedSinceTick || busyAfterSave || personSleepHolds()) {
        endFreeze("came_work");
        askedToSleep = false;
        return;
      }
      // Disposed during the look: the brain is stopping, nothing to ask.
      if (!freeze) return;
      // Its own wake for what nobody else wakes it for, unless a timer already wakes it sooner.
      phase = "schedule_wake";
      const wakeSent = await sendRestWake(url);
      if (freeze && freeze !== mine) return;
      if (!wakeSent) {
        endFreeze("came_work");
        askedToSleep = false;
        // The sleep waits one idle stretch, as after work: the next check would
        // otherwise run the whole rest save again a minute from now.
        lastBusyAt = now();
        emitIdleFacts();
        return;
      }
      if (!freeze) return;
      // The person's Sleep began during the look: it sleeps the computer, after its own save.
      if (personSleepHolds()) {
        endFreeze("came_work");
        askedToSleep = false;
        return;
      }
      // Nothing came: devices stop reaching it directly, and send through the account.
      phase = "pause_relay";
      options.relayLink?.pause("idle_sleep");
      freeze.relayPaused = options.relayLink != null;
      watchFreeze();
      // The report counts only for a sleep with no use since it: `usedSinceTick` is false here.
      sleepAskedAt = now();
      const asked = freeze;
      // The freeze can end with the ask still open: the sleep cut off its answer, and
      // the watch saw the wake. The check stops waiting then, so the checks after it
      // (pings, busy reads) run again, and the ask's late end is dropped.
      const askAbort = new AbortController();
      const left = new Promise<"left">((resolve) => {
        asked.leaveAsk = () => {
          // "left" settles first, so the abort's rejection can never win the race.
          resolve("left");
          askAbort.abort();
        };
      });
      // The abort makes the ask reject. That rejection means "left", never a
      // failed ask, and it must not reject unhandled after the race is over.
      phase = "request";
      const answered = options.requestIdleSleep(instanceId, { backupReportId, signal: askAbort.signal })
        .then(() => "answered" as const)
        .catch((error: unknown) => {
          if (askAbort.signal.aborted) return "left" as const;
          throw error;
        });
      const outcome = await Promise.race([answered, left]);
      if (outcome === "left") {
        options.logger?.info("cloud.idle_sleep_ask_left_open", { askedMsAgo: sleepAskedAt == null ? null : now() - sleepAskedAt });
        return;
      }
      // Answered and still awake past the limit: the watch asks the server before it lifts.
      if (freeze === asked) {
        asked.answered = true;
        asked.answeredAt = now();
        asked.answeredAwakeMs = asked.awakeMs;
      }
      options.logger?.info("cloud.idle_sleep_requested", { idleMs: at - lastBusyAt });
    } catch (error) {
      const failure = idleSleepFailure(error);
      if (freeze && freeze !== mine) {
        sleepFailures.reset();
        options.logger?.info("cloud.idle_sleep_left_to_person_sleep", { phase, ...failure });
        return;
      }
      // The server sleeps the machine while this ask is still open, so its
      // answer is lost and the ask times out seconds after the next wake. A
      // gap that long means the machine slept: the ask worked.
      if (sleepAskedAt != null && now() - sleepAskedAt > intervalMs * SLEEP_GAP_INTERVALS) {
        options.logger?.info("cloud.idle_sleep_answer_lost_to_sleep", { askedMsAgo: now() - sleepAskedAt });
        endFreeze("woke");
        return;
      }
      // Refused (work came on the server's side) or failed: the freeze lifts at once.
      endFreeze("refused");
      // The provider's own timer still sleeps it a couple of minutes later.
      const busy = failure.reason === "computer_busy";
      const interrupted = disposed || usedSinceTick || personSleepHolds() || failure.reason === "cancelled";
      if (busy || interrupted) sleepFailures.reset();
      const access = failure.reason === "signed_out" || failure.reason === "no_access" || failure.reason === "unreadable" ? failure.reason : null;
      const kind = phase !== "request" ? "preparation" : access ?? "provider";
      const consecutiveFailures = busy || interrupted ? 0 : sleepFailures.record(kind, now());
      options.logger?.warn("cloud.idle_sleep_failed", {
        operation: "idle_sleep", phase: access ? "access" : phase, ...failure, platformKind: onMac ? "mac" : "linux",
        outcome: busy ? "refused" : interrupted ? "interrupted" : "failed", consecutiveFailures,
        retry: disposed ? "none" : "next_idle",
      });
    } finally {
      rest.stop();
      sleepAskedAt = null;
    }
  };

  /**
   * The early grow (`diskGrowUrgency` / `diskGrowDueNow`):
   * - At `"critical"` (<= 10% free): grows once only idle/`in_use` holds and
   *   nobody interacted in the last {@link CLOUD_EARLY_GROW_QUIET_MS}.
   * - At `"exhausted"` (<= 5% free, where turns are blocked or ENOSPC is imminent):
   *   grows even while auto-resumable chats/agent CLIs or active typing are present
   *   so a busy agent never deadlocks waiting for "nothing running".
   * True when a grow started (the machine restarts).
   */
  const growDiskEarlyIfDue = async (state: CloudKeepAwakeBusy): Promise<boolean> => {
    if (!options.growDiskIfNeeded) return false;
    const urgency = options.diskGrowUrgency?.() ?? (options.diskGrowDueNow?.() ? "critical" : "none");
    if (urgency === "none") return false;
    const exhausted = urgency === "exhausted";
    if (state.waitingOnPerson) return false;
    const quiet = (): boolean => lastUseAt == null || now() - lastUseAt >= CLOUD_EARLY_GROW_QUIET_MS;
    if (exhausted) {
      if (!state.reasons.every((reason) => RESUMABLE_ON_EXHAUSTED_DISK_GROW.has(reason))) return false;
    } else {
      if (!state.reasons.every((reason) => reason === "in_use") || !quiet()) return false;
    }
    const stillSafeToGrow = async (): Promise<boolean> => {
      if (!exhausted && (usedSinceTick || !quiet())) return false;
      try {
        const busy = await options.readBusy();
        if (busy.waitingOnPerson) return false;
        if (exhausted) return busy.reasons.every((reason) => RESUMABLE_ON_EXHAUSTED_DISK_GROW.has(reason));
        return !busy.busy;
      } catch (error) {
        options.logger?.warn("cloud.disk_grow_early_busy_read_failed", { error: error instanceof Error ? error.message : String(error) });
        return false;
      }
    };
    try {
      const grew = await options.growDiskIfNeeded(stillSafeToGrow);
      if (grew) options.logger?.info("cloud.disk_grow_early", { reasons: state.reasons, urgency });
      return grew;
    } catch (error) {
      options.logger?.warn("cloud.disk_grow_early_failed", { error: error instanceof Error ? error.message : String(error), urgency });
      return false;
    }
  };

  /** A ping within the interval already holds the idle timer back. */
  const pingIsDue = (): boolean => lastPingAt == null || now() - lastPingAt >= intervalMs;

  const tick = async (): Promise<void> => {
    if (!enabled || ticking || disposed) return;
    ticking = true;
    // A gap is a sign of a wake now, before the awaits below, which a slow first minute awake stretches.
    if (lastTickAt != null && now() - lastTickAt > intervalMs * SLEEP_GAP_INTERVALS) wakeSign();
    reportBoot();
    try {
      const url = readWakeUrl(paths.wakeUrl, instanceId);
      const readSeq = ++busyReadSeq;
      let state: CloudKeepAwakeBusy;
      try {
        state = await options.readBusy();
        consecutiveReadBusyErrors = 0;
      } catch (error) {
        consecutiveReadBusyErrors += 1;
        // Transient read errors count as busy so real work isn't slept under,
        // but after CLOUD_READ_BUSY_MAX_CONSECUTIVE_ERRORS stop holding the box awake forever.
        const holdAsUnknown = consecutiveReadBusyErrors < CLOUD_READ_BUSY_MAX_CONSECUTIVE_ERRORS;
        options.logger?.warn("cloud.keep_awake_read_failed", {
          error: error instanceof Error ? error.message : String(error),
          consecutiveErrors: consecutiveReadBusyErrors,
          holdAsUnknown,
        });
        state = holdAsUnknown ? { busy: true, reasons: ["unknown"] } : { busy: false, reasons: [] };
      }
      // Used since the last check: the machine sleeps three minutes after the last use.
      if (usedSinceTick && !state.reasons.includes("in_use")) {
        state = { ...state, busy: true, reasons: [...state.reasons, "in_use"] };
      }
      usedSinceTick = false;
      const workedSinceLastTick = workedSinceTick;
      workedSinceTick = false;
      const nextWakeAt = liveWakeAt(state.nextWakeAt);
      checkedWakeAt = nextWakeAt;
      // An overdue timer fires on this awake machine on its own; only a future one is sent.
      // While the idle sleep's freeze holds, the rest wake booked before the ask
      // stays on the server: a clear (or another timer) here would drop it right
      // before the computer stops. The first check after the freeze sends again.
      const timedWakeState: "held" | "capped" | "unsent" = freeze
        ? (sentWake != null && sentWake !== "none" ? "held" : cappedWake != null ? "capped" : "unsent")
        : await syncTimedWake(url, nextWakeAt != null && nextWakeAt > now() ? nextWakeAt : null);
      if (nextWakeAt != null && timedWakeState !== "capped") {
        const heldWindow = onMac ? CLOUD_MAC_KEEP_AWAKE_SCHEDULE_WINDOW_MS : CLOUD_KEEP_AWAKE_SCHEDULE_WINDOW_MS;
        const window = timedWakeState === "held" ? heldWindow : CLOUD_KEEP_AWAKE_UNSENT_SCHEDULE_WINDOW_MS;
        if (nextWakeAt - now() < window && !state.reasons.includes("schedule")) {
          state = { ...state, busy: true, reasons: [...state.reasons, "schedule"] };
        }
      }
      // A Mac's idle stop would end a chat's live approval card: it waits a
      // while for the person's answer, from the start of the wait (real work
      // since starts it over), then stops as usual.
      if (onMac && state.waitingOnPerson === true) {
        if (state.busy || waitingOnPersonSince == null) waitingOnPersonSince = now();
        if (!state.busy && now() - waitingOnPersonSince < CLOUD_MAC_WAITING_ON_PERSON_GRACE_MS) {
          state = { ...state, busy: true, reasons: [...state.reasons, "waiting_on_person"] };
        }
      } else {
        waitingOnPersonSince = null;
      }
      // Never into the person's own Sleep: a ping that lands after it wakes the computer.
      if (state.busy && url && now() >= pingsHeldUntil && !personSleepHolds()) {
        lastPingOk = await ping(url);
        lastPingAt = now();
        // The look for queued messages is no work by itself (a message it finds notes its use). Every
        // refused sleep starts one, so with the server away it would keep the rest steps' pings going for good.
        if (state.reasons.some((reason) => reason !== "chat_messages")) lastWorkPingAt = lastPingAt;
      }
      if (state.busy && onMac && options.reportBusy && (lastBusyReportAt == null || now() - lastBusyReportAt >= CLOUD_MAC_BUSY_REPORT_MS)) {
        lastBusyReportAt = now();
        void options.reportBusy().catch((error: unknown) => {
          // The next check tries again.
          lastBusyReportAt = null;
          options.logger?.warn("cloud.mac_busy_report_failed", { error: error instanceof Error ? error.message : String(error) });
        });
      }
      const at = now();
      // Persist busy/idle state BEFORE slow maintenance awaits (cache prune, early
      // disk grow, rest save, idle sleep) so wait-for-idle readers never see stale
      // busy state while maintenance runs. Guarded by `readSeq` so a newer
      // `refreshState()` write that finished during `syncTimedWake`/`ping` wins.
      persistState(state.busy, state.reasons, url != null, state.waitingOnPerson === true, false, readSeq);
      // Time spent asleep doesn't count: woken, the machine gets its full three
      // minutes. A short sleep leaves no gap, so a check after an ask counts too.
      const gapWake = lastTickAt != null && at - lastTickAt > intervalMs * SLEEP_GAP_INTERVALS;
      // A refused sleep itself starts a queue drain. Only a delivered message
      // (noteUse), or other work, interrupts a run of failed idle requests.
      const drainingOnly = state.reasons.length > 0 && state.reasons.every((reason) => reason === "chat_messages");
      if (gapWake || (state.busy && !drainingOnly) || personSleepHolds()) sleepFailures.reset();
      if (gapWake) noteHeldReasons([], at);
      // While the idle sleep's freeze holds, the server said yes and the sleep
      // (on a Mac, the stop) is still coming: only a gap is a wake. It ends
      // the freeze, if its watch has not seen the wake yet.
      if (freeze) {
        // From the ask on, the freeze's watch reads the clocks and asks the server (a step of the wall clock reads the same).
        if (gapWake && !(freeze.watch && options.readSleepState)) endFreeze("woke");
      } else if (askedToSleep || gapWake) {
        // A wake: messages queued while it slept go now (`cloudChatMessageQueue.ts`), or after the person's Sleep that began since.
        if (personSleepHolds()) wokeDuringPersonSleep(at);
        else woke(at, gapWake);
      }
      lastTickAt = at;
      noteHeldReasons(state.reasons, at);
      // Work ends between checks. The first idle check still counts it, so a
      // machine sleeps at least three minutes after its last work, never less.
      if (state.busy || wasBusy) lastBusyAt = at;
      // Real work (a turn, a command, setup, a person's action) moves the server's
      // idle clock and restarts the typing guard. Passive reasons (`in_use` typing,
      // `waiting_on_person`, `schedule` pre-wake, empty `chat_messages` drain,
      // boot `unknown`, `save_for_rest`, `disk_grow_command`) are not real work.
      const NON_WORK_REASONS = new Set(["in_use", "waiting_on_person", "schedule", "chat_messages", "unknown", "save_for_rest", "disk_grow_command"]);
      const realWork = workedSinceLastTick || state.reasons.some((reason) => !NON_WORK_REASONS.has(reason));
      if (state.busy && realWork) lastWorkAt = at;
      if (realWork) {
        lastNonTypingActivityAt = at;
        // Real work clears the server's runaway timed-wake cap, so allow an unchanged timer to re-register.
        cappedWake = null;
      }
      wasBusy = state.busy;
      wasActiveWork = state.busy && realWork;
      try {
        options.sampleCpu?.(at, state.reasons);
      } catch (error) {
        options.logger?.warn("cloud.cpu_sample_failed", { error: error instanceof Error ? error.message : String(error) });
      }
      if (!freeze) {
        try {
          void options.careForDrive?.(state.reasons);
        } catch (error) {
          options.logger?.warn("cloud.mac_drive_care_call_failed", { error: error instanceof Error ? error.message : String(error) });
        }
      }
      emitIdleFacts();
      const pruneUrgency = options.diskGrowUrgency?.() ?? (options.diskGrowDueNow?.() ? "critical" : "none");
      const canPruneDiskCaches = !state.reasons.some((reason) =>
        CACHE_PRUNE_BLOCKING_REASONS.has(reason)
        || (pruneUrgency !== "exhausted" && (reason === "chat" || reason === "agent_cli")),
      );
      if (!freeze && options.pruneDiskCachesIfNeeded && canPruneDiskCaches) {
        await options.pruneDiskCachesIfNeeded().catch((error: unknown) => {
          options.logger?.warn("cloud.disk_cache_prune_failed", { error: error instanceof Error ? error.message : String(error) });
        });
      }
      if (!freeze && await growDiskEarlyIfDue(state)) {
        lastBusyAt = now();
        emitIdleFacts();
      } else if (!state.busy && !freeze) {
        await sleepIfIdleLongEnough(at, state.waitingOnPerson === true, url);
      }
      if (!url && state.busy && !warnedNoUrl) {
        warnedNoUrl = true;
        options.logger?.info("cloud.keep_awake_no_wake_url", {});
      }
    } finally {
      ticking = false;
    }
    // Work noted while this check ran, and no ping for it yet.
    if (usedSinceTick && pingIsDue()) await tick();
  };

  /**
   * Pure derivation of effective busy state + reasons from a raw `readBusy()`
   * reading, applying in-use, upcoming schedule, and Mac waiting-on-person
   * grace without mutating any timer state (safe for read-only RPC callers).
   */
  const deriveBusy = (
    raw: CloudKeepAwakeBusy,
    opts: { includeInUse: boolean; scheduleState: "held" | "capped" | "unsent"; waitingSince: number | null; at: number },
  ): { busy: boolean; reasons: string[]; waitingOnPerson: boolean } => {
    const reasons = [...raw.reasons];
    let busy = raw.busy;
    if (opts.includeInUse && usedSinceTick && !reasons.includes("in_use")) {
      busy = true;
      reasons.push("in_use");
    }
    const nextWakeAt = liveWakeAt(raw.nextWakeAt);
    if (nextWakeAt != null && opts.scheduleState !== "capped") {
      const heldWindow = onMac ? CLOUD_MAC_KEEP_AWAKE_SCHEDULE_WINDOW_MS : CLOUD_KEEP_AWAKE_SCHEDULE_WINDOW_MS;
      const window = opts.scheduleState === "held" ? heldWindow : CLOUD_KEEP_AWAKE_UNSENT_SCHEDULE_WINDOW_MS;
      if (nextWakeAt - opts.at < window && !reasons.includes("schedule")) {
        busy = true;
        reasons.push("schedule");
      }
    }
    if (
      onMac
      && raw.waitingOnPerson === true
      && !busy
      && (opts.waitingSince == null || opts.at - opts.waitingSince < CLOUD_MAC_WAITING_ON_PERSON_GRACE_MS)
    ) {
      busy = true;
      if (!reasons.includes("waiting_on_person")) reasons.push("waiting_on_person");
    }
    return { busy, reasons, waitingOnPerson: raw.waitingOnPerson === true };
  };

  /**
   * Lightweight file-only refresh: reads live busy state and updates
   * `keep-awake.json` with zero side effects on pings, maintenance, or idle
   * sleep timers. Safe to run even while `tick()` awaits slow maintenance.
   */
  const runRefreshState = async (): Promise<void> => {
    if (!enabled || disposed) return;
    if (refreshing) {
      refreshPending = true;
      return;
    }
    refreshing = true;
    try {
      do {
        refreshPending = false;
        if (!enabled || disposed) return;
        const url = readWakeUrl(paths.wakeUrl, instanceId);
        const readSeq = ++busyReadSeq;
        let state: CloudKeepAwakeBusy;
        try {
          state = await options.readBusy();
        } catch (error) {
          options.logger?.warn("cloud.keep_awake_refresh_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        if (disposed) return;
        const derived = deriveBusy(state, {
          includeInUse: true,
          scheduleState: sentWake != null && sentWake !== "none" ? "held" : cappedWake != null ? "capped" : "unsent",
          waitingSince: waitingOnPersonSince,
          at: now(),
        });
        persistState(derived.busy, derived.reasons, url != null, derived.waitingOnPerson, true, readSeq);
      } while (refreshPending && !disposed);
    } finally {
      refreshing = false;
    }
  };

  const readBusyState = async (): Promise<{
    busy: boolean;
    reasons: string[];
    waitingOnPerson?: boolean;
    updatedAt: number;
  }> => {
    const state = await options.readBusy();
    const at = now();
    const derived = deriveBusy(state, {
      includeInUse: true,
      scheduleState: sentWake != null && sentWake !== "none" ? "held" : cappedWake != null ? "capped" : "unsent",
      waitingSince: waitingOnPersonSince,
      at,
    });
    return {
      busy: derived.busy,
      reasons: derived.reasons,
      ...(derived.waitingOnPerson ? { waitingOnPerson: true } : {}),
      updatedAt: at,
    };
  };

  const refreshState = (): void => {
    if (!enabled || disposed) return;
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void runRefreshState();
    }, refreshDebounceMs);
    refreshTimer.unref?.();
  };

  return {
    start() {
      if (!enabled || timer || disposed) return;
      // Written at once: ADE reads this file to know the brain keeps the machine
      // awake, and only then lets the provider sleep it.
      writeState(false, [], readWakeUrl(paths.wakeUrl, instanceId) != null);
      void tick();
      timer = setInterval(() => { void tick(); }, intervalMs);
      timer.unref?.();
    },
    dispose() {
      disposed = true;
      sleepFailures.reset();
      clearBootReportRetryTimer();
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = null;
      refreshPending = false;
      if (freeze?.watch) clearInterval(freeze.watch);
      freeze?.leaveAsk?.();
      if (freeze) liftCloudIdleSleepFreeze(now());
      freeze = null;
      if (timer) clearInterval(timer);
      timer = null;
    },
    liftIdleFreezeBeforeAsk() {
      if (!enabled) return;
      useEndsFreezeBeforeAsk();
    },
    async noteUse(what) {
      if (!enabled) return;
      // Synchronous, before the first await: the caller's door runs next.
      useEndsFreezeBeforeAsk();
      // Past the ask (or under a delete's or the person's Sleep freeze) the door refuses this
      // work: refused work is not use. No idle clock, no use report, no ping into the sleep.
      if (freeze || cloudFreezeRefusal(now())) return;
      sleepFailures.reset();
      usedSinceTick = true;
      workedSinceTick = true;
      cappedWake = null;
      // Names of DAEX's own calls only: another machine sends this text.
      if (what && USE_NAME.test(what) && (usesInHold.has(what) || usesInHold.size < 50)) usesInHold.set(what, (usesInHold.get(what) ?? 0) + 1);
      lastBusyAt = now();
      lastWorkAt = lastBusyAt;
      lastUseAt = lastBusyAt;
      lastNonTypingActivityAt = lastBusyAt;
      if (pingIsDue()) await tick();
    },
    noteTyping() {
      if (!enabled) return false;
      const at = now();
      if (at - lastNonTypingActivityAt > CLOUD_TYPING_KEEPS_AWAKE_MS) return false;
      // Use, not work: the idle clock and the early grow wait for it, but
      // `reportUse` (the server's idle cleanup) counts only real work.
      // The next check (at most a minute away) pings: a machine is never idle
      // past three minutes awake, well inside the provider's five.
      useEndsFreezeBeforeAsk();
      // Refused by the freeze: not use (see `noteUse`).
      if (freeze || cloudFreezeRefusal(at)) return false;
      sleepFailures.reset();
      usedSinceTick = true;
      lastBusyAt = at;
      lastUseAt = at;
      return true;
    },
    refreshState,
    readBusyState,
    async holdPings(ms) {
      pingsHeldUntil = Math.max(pingsHeldUntil, now() + ms);
      await Promise.all(pingsOut);
    },
    watchPersonSleep() {
      if (!enabled || disposed) return;
      sleepFailures.reset();
      // An idle sleep still on its way gives its freeze up: its refusal must not open the door for this sleep.
      const before = freeze;
      if (before?.watch) clearInterval(before.watch);
      freeze = { ...newFreeze(), answered: true, answeredAt: now(), relayPaused: before?.relayPaused ?? false, person: true };
      before?.leaveAsk?.();
      freezeCloudComputerForIdleSleep(now(), freezeLimitMs + FREEZE_BACKSTOP_SLACK_MS);
      watchFreeze();
    },
    noteKept() {
      if (!enabled || disposed) return;
      if (freeze?.answered) endFreeze("refused");
      // The messages the delete's freeze held go now. An idle sleep still on its way goes on.
      else if (!freeze) woke(now(), false);
    },
    noteSlept(sleptAt) {
      if (!enabled || disposed || freeze?.askedAt == null || freeze.askedAt >= sleptAt) return;
      endFreeze("woke");
    },
    tick,
  };
}

/** One hold on sleep, `$ADE_HOME/cloud/holds/<reason>.json`: `{ reason, until }`. */
function holdFile(adeHome: string, reason: string): string {
  return path.join(cloudKeepAwakePaths(adeHome).dir, "holds", `${reason}.json`);
}

/**
 * Keeps this machine from sleeping for something the brain's own lists don't see
 * (a first clone; the desktop writes the same file over exec for a move or copy).
 * Expires on its own so a crashed caller never keeps a machine awake.
 */
export function holdCloudBusy(adeHome: string, reason: CloudBusyReason, ttlMs: number): () => void {
  const file = holdFile(adeHome, reason);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ reason, until: Date.now() + ttlMs }), { mode: 0o600 });
  } catch {
    // Without the hold the machine may sleep early; the clone still works when it wakes.
  }
  return () => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Expires on its own.
    }
  };
}

/** Holds still in force; a stale one is removed so it can't keep the machine awake. */
export function cloudBusyHolds(adeHome: string, now: number = Date.now()): string[] {
  const dir = path.join(cloudKeepAwakePaths(adeHome).dir, "holds");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const reasons: string[] = [];
  for (const name of names) {
    try {
      const hold = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { reason?: unknown; until?: unknown };
      if (typeof hold.reason === "string" && typeof hold.until === "number" && hold.until > now) {
        reasons.push(hold.reason);
        continue;
      }
      fs.rmSync(path.join(dir, name), { force: true });
    } catch {
      // A hold ADE can't read is left for its own expiry.
    }
  }
  return reasons;
}

/** The desktop that starts the setup job waits 30 minutes for it at most. */
const CLOUD_READY_SETUP_COUNTS_MS = 60 * 60_000;

/**
 * The template's setup job is running (`$ADE_HOME/ready/job.sh`, which the entrypoint runs). Only an older
 * ADE's ready machines wrote one; ADE no longer does, so on a new computer this is false.
 * It counts for an hour after its start: a job that was cut off never writes `job.exit`, and it would keep
 * the computer awake for good.
 * Remove after 2026-12-31, with the template's `ready/job.sh` hook
 * (`infra/ade-cloud/template/ade-entrypoint.sh`): by then no computer an older ADE prepared is left.
 */
export function cloudReadySetupRunning(adeHome: string, now: number = Date.now()): boolean {
  const dir = path.join(adeHome, "ready");
  const started = fs.statSync(path.join(dir, "job.started"), { throwIfNoEntry: false });
  return started !== undefined && now - started.mtimeMs < CLOUD_READY_SETUP_COUNTS_MS && !fs.existsSync(path.join(dir, "job.exit"));
}
