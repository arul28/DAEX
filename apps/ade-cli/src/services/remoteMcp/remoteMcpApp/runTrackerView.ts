/**
 * The run row: the one thing a person sees for a job they (or their bot) gave
 * a chat, and only when it matters. `chat_start` and `chat_send` draw nothing
 * while the chat works; the row appears when it is done, needs the person, or
 * failed: a dot, the chat's title, the outcome, and Open (or Answer). What the
 * chat did is the bot's to say in its own words. The bot's own checks
 * (`chat_status`, `chat_wait`, `chat_read`) have no view at all, so one job is
 * at most one row.
 *
 * The row asks `chat_status` itself through the host (no model tokens): often
 * at first, less often as the run gets older, never while the page is hidden,
 * and it stops when the run is done or failed, the row is replaced, or after
 * 6 hours. "Needs you" keeps checking, so the row moves on once answered.
 * Drilled into from another view (`chat_status`, `chat_wait`), the row also
 * shows "Working" so a person who asked sees an answer.
 */
import { phaseMeta, refreshChatMeta, type PhaseKind } from "./chatMeta";
import { h, isObj, modelName, num, safeLink, str } from "./dom";
import { drill, goBack, scoped, state } from "./frame";
import { callResult, callTool, canCallTools, openLink, reportSize, resultText } from "./host";
import type { ChatStatusResult, ChatWaitResult, Scope, SendResult, StartResult } from "./types";

/** A duration as a person says it: "45 sec", "9 min", "1 hr 12 min". */
function spoken(ms: number | null): string {
  if (ms === null || ms < 1000) return "";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return sec + " sec";
  const min = Math.round(sec / 60);
  if (min < 60) return min + " min";
  const hr = Math.floor(min / 60);
  return hr + " hr" + (min % 60 ? " " + (min % 60) + " min" : "");
}

type Run = {
  sessionId: string | null;
  title: string | null;
  phase: string;
  elapsedMs: number | null;
  link: string | null;
  /** The model as a person reads it ("Opus 5.5"). */
  model: string | null;
  /** What the chat asks the person, when it waits on them. */
  ask: string | null;
  /** Says why, in place of the usual sentence (a launch that failed). */
  note?: string | null;
  /** The launch to follow while its lane is being made (phase `setting_up`). */
  launchId?: string | null;
  /** Idle but not finished: a message waits in its queue, or it paused at a usage limit. */
  waiting?: boolean;
};

function modelOf(src: { modelLabel?: unknown; model?: unknown; modelId?: unknown }): string | null {
  return str(src.modelLabel) ?? (modelName(src.model ?? src.modelId) || null);
}

function fromStatus(st: Partial<ChatStatusResult>, prev: Run): Run {
  return {
    sessionId: str(st.sessionId) ?? prev.sessionId,
    title: str(st.title) ?? prev.title,
    phase: str(st.phase) ?? prev.phase,
    elapsedMs: num(st.turnElapsedMs),
    link: safeLink(st.link) ?? prev.link,
    model: modelOf(st) ?? prev.model,
    ask: isObj(st.ask) ? str(st.ask.title) ?? str(st.ask.description) : null,
    note: prev.note,
    launchId: prev.launchId,
    waiting: (num(st.queuedMessageCount) ?? 0) > 0 || resumesOnItsOwn(st),
  };
}

/** Usage-limit auto-resume that will send the turn on by itself (`armed`, `resuming`): the job is not over. */
function resumesOnItsOwn(st: Partial<ChatStatusResult>): boolean {
  const state = isObj(st.usageLimitResume) ? str(st.usageLimitResume.state) : null;
  return state === "armed" || state === "resuming";
}
/** Stopped at a usage limit with no auto-resume coming (`paused`, `opted_out`, `no_reset`). */
function stuckAtLimit(st: Partial<ChatStatusResult>): boolean {
  const state = isObj(st.usageLimitResume) ? str(st.usageLimitResume.state) : null;
  return state === "paused" || state === "opted_out" || state === "no_reset";
}

/**
 * The newest turn outcome in `chat_events` (turn_completed / turn_failed /
 * turn_interrupted) at or after `since`, or null. `since` keeps an earlier
 * turn's failure from being read as this one's.
 */
function lastTurnOutcome(result: unknown, since: number | null): "completed" | "failed" | "interrupted" | null {
  const events = isObj(result) && Array.isArray(result.events) ? result.events.filter(isObj) : [];
  let best: { seq: number; kind: string } | null = null;
  for (const e of events) {
    const kind = str(e.kind);
    if (kind !== "turn_completed" && kind !== "turn_failed" && kind !== "turn_interrupted") continue;
    const at = typeof e.at === "string" ? Date.parse(e.at) : NaN;
    if (since !== null && Number.isFinite(at) && at < since) continue;
    const seq = num(e.sequence) ?? 0;
    if (!best || seq >= best.seq) best = { seq, kind };
  }
  if (!best) return null;
  return best.kind === "turn_failed" ? "failed" : best.kind === "turn_interrupted" ? "interrupted" : "completed";
}

/** `daex chat launch-status <id> --json` through the run tool: the launch record, or null when unknown. */
function launchRecord(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, text.lastIndexOf("}") + 1));
    if (!isObj(parsed)) return null;
    const rec = isObj(parsed.result) ? parsed.result : parsed;
    return str(rec.launchId) ? rec : null;
  } catch { return null; }
}

/** How long to wait before the next check: often at first, then less often as the run gets older. */
function pollDelay(ageMs: number, failures: number): number {
  const base = ageMs < 60_000 ? 3_000 : ageMs < 10 * 60_000 ? 8_000 : ageMs < 60 * 60_000 ? 20_000 : 60_000;
  return Math.min(base * 2 ** Math.min(failures, 4), 120_000);
}
/** A row stops checking on its own after this long and says the chat is still running. */
const MAX_WATCH_MS = 6 * 60 * 60_000;
/**
 * Right after a message, the chat can still read idle for a moment before its
 * turn starts. Until it has been seen working, idle is not "Done" for this long.
 */
const START_GRACE_MS = 15_000;

type RowOpts = {
  /** Drawn for a message just sent: idle is not "Done" until the turn was seen or the grace ended. */
  justSent: boolean;
  /** Draw nothing until the run ends or needs the person (the start and send rows). */
  quietWhileWorking: boolean;
};

function renderRow(scope: Scope, initial: Run, opts: RowOpts): HTMLElement {
  let run = initial;
  let sawActive = !opts.justSent && phaseMeta(run.phase).active;
  const watchStart = Date.now();
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let gaveUp = false;
  const live = canCallTools() && !!run.sessionId;

  const wrap = h("div");
  /** How long the turn ran, as last seen while it worked: the "finished in". */
  let ranMs: number | null = null;
  let ranAt = 0;

  /** What a person reads now; null while it works quietly. */
  const shown = (): { kind: PhaseKind; tone: string } | null => {
    const info = phaseMeta(run.phase);
    const settling = info.kind === "done" && !sawActive && opts.justSent && Date.now() - watchStart < START_GRACE_MS;
    if (gaveUp && info.kind !== "done" && info.kind !== "needs" && info.kind !== "failed") return { kind: "other", tone: "" };
    const stillGoing = info.active || settling || run.phase === "setting_up" || (info.kind === "done" && run.waiting === true);
    if (stillGoing) return opts.quietWhileWorking ? null : { kind: "active", tone: "info" };
    return { kind: info.kind, tone: info.tone };
  };
  /** Done or failed: nothing more will change, so the row stops checking. A row that needs the person keeps checking, so it moves on once they answer. */
  const ended = () => {
    const k = shown()?.kind;
    return k === "done" || k === "failed";
  };

  /** The one sentence under the title. */
  const sentence = (kind: PhaseKind): string => {
    const who = run.model ?? "The agent";
    if (run.note) return run.note;
    if (kind === "done") {
      const took = sawActive && ranMs !== null ? spoken(ranMs) : "";
      return (run.model ? run.model + " finished" : "Finished") + (took ? " in " + took : "");
    }
    if (kind === "needs") return run.ask ? who + " asks: " + run.ask : who + " is waiting on you";
    if (kind === "failed") return run.phase === "failed" || run.phase === "error" ? who + " stopped with an error" : "Stopped before it finished";
    if (kind === "active") {
      const t = spoken(run.elapsedMs);
      return who + " is working" + (t ? ", " + t + " so far" : "");
    }
    return who + " is still working after 6 hours";
  };

  let painted = "";
  const paint = () => {
    const s = shown();
    if (!s) { if (painted) { wrap.replaceChildren(); painted = ""; reportSize(); } return; }
    const title = run.title || "Chat";
    const line = sentence(s.kind);
    const key = [s.kind, s.tone, title, line, run.link ?? ""].join("|");
    if (key === painted) return;
    // A row that appears because the run just ended (seen working here) marks it once.
    const arrive = painted === "" && sawActive;
    painted = key;
    const action = s.kind === "needs" && live
      ? h("button", { cls: "rr-btn primary", type: "button", onclick: () => drill("inbox", scoped(scope, {}), "what it needs") }, "Answer")
      : run.link
        ? h("button", { cls: "rr-btn", type: "button", title: "Open this chat in DAEX", onclick: () => openLink(run.link!) }, "Open")
        : null;
    const row = h("section", { cls: "rr" + (arrive ? " arrive" : ""), "data-s": s.tone || "none", "aria-label": title + ". " + line },
      state.stack.length ? h("button", { cls: "back", type: "button", "aria-label": "Back", onclick: goBack }, "‹") : null,
      mark(s.kind),
      h("span", { cls: "rr-text" },
        h("span", { cls: "rr-title", title }, title),
        h("span", { cls: "rr-line", title: line }, line)),
      action);
    wrap.replaceChildren(row);
    reportSize();
  };

  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer);
    timer = live && !gaveUp ? setTimeout(check, ms) : null;
  };
  /** While the lane is being made: the launch says whether it failed, and which chat starts once it is done. */
  const followLaunch = async () => {
    const res = await callTool("daex", scoped(scope, { args: ["chat", "launch-status", run.launchId!, "--json"] }));
    const text = res ? resultText(res) : "";
    const rec = launchRecord(text);
    if (!rec) {
      // `launch-status` prints null and exits 1 only for an unknown or expired launch: the chat exists by now or never
      // will, so ask the chat itself. Anything else (busy, timed out, offline) is temporary: keep following the launch.
      if (res && /^\s*null\b/.test(text)) { run = { ...run, phase: "running", launchId: null }; return; }
      throw new Error("launch-status did not answer");
    }
    const phase = str(rec.phase);
    const err = str(rec.error);
    if (phase === "failed") run = { ...run, phase: "failed", note: "Could not start" + (err ? ": " + err : "") };
    else if (phase === "cancelled") run = { ...run, phase: "cancelled", note: "Cancelled before it started" };
    else if (phase === "completed") run = { ...run, phase: "running", launchId: null, sessionId: str(rec.sessionId) ?? run.sessionId };
  };
  /** The chat's own status; when it reads finished, the turn's real outcome (a failed or stopped turn also ends idle). */
  let outcomeChecked = false;
  const followChat = async () => {
    const st = await refreshChatMeta(run.sessionId!, scope);
    run = fromStatus(st, run);
    if (phaseMeta(run.phase).active) {
      sawActive = true;
      outcomeChecked = false;
      if (run.elapsedMs !== null) { ranMs = run.elapsedMs; ranAt = Date.now(); }
      return;
    }
    if (ranMs !== null && ranAt) {
      // It ended between two checks: count the gap up to this one.
      ranMs += Date.now() - ranAt;
      ranAt = 0;
    }
    if (phaseMeta(run.phase).kind === "done" && stuckAtLimit(st)) {
      run = { ...run, phase: "interrupted", note: (run.model ?? "The agent") + " hit its usage limit and won't resume on its own" };
      return;
    }
    const finished = phaseMeta(run.phase).kind === "done" && !run.waiting;
    const settled = sawActive || !opts.justSent || Date.now() - watchStart >= START_GRACE_MS;
    if (!finished || !settled || outcomeChecked) return;
    outcomeChecked = true;
    const events = await callResult<unknown>("chat_events", scoped(scope, { session: run.sessionId, limit: 20 }), "").catch(() => null);
    // A row made for a job it saw start reads only that job's outcome; a drilled row reads the newest.
    const outcome = lastTurnOutcome(events, opts.justSent ? watchStart - 5_000 : null);
    if (outcome === "failed" || outcome === "interrupted") run = { ...run, phase: outcome };
  };

  const check = () => {
    timer = null;
    if (!wrap.isConnected) { teardown(); return; }
    if (document.visibilityState === "hidden" || inFlight) return; // resumed on visibilitychange
    inFlight = true;
    const step = run.phase === "setting_up" && run.launchId ? followLaunch() : followChat();
    step.then(() => {
      failures = 0;
    }).catch(() => { failures += 1; }).finally(() => {
      inFlight = false;
      if (!wrap.isConnected) { teardown(); return; }
      if (Date.now() - watchStart > MAX_WATCH_MS && !ended() && shown()?.kind !== "needs") gaveUp = true;
      paint();
      if (ended() || gaveUp) { teardown(); return; }
      schedule(pollDelay(Date.now() - watchStart, failures));
    });
  };
  const onVisibility = () => { if (document.visibilityState !== "hidden" && !timer && !inFlight && !ended()) schedule(0); };
  const teardown = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    document.removeEventListener("visibilitychange", onVisibility);
  };

  paint();
  if (live && !ended()) {
    document.addEventListener("visibilitychange", onVisibility);
    schedule(0);
  }
  return wrap;
}

const SVG = "http://www.w3.org/2000/svg";
function svg(tag: string, attrs: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const k of Object.keys(attrs)) el.setAttribute(k, attrs[k]!);
  return el;
}
/** The status mark: a soft disc in the outcome's colour with one stroke on it (a check, a cross, a dot). */
function mark(kind: PhaseKind): HTMLElement {
  const box = svg("svg", { viewBox: "0 0 20 20", width: "20", height: "20", "aria-hidden": "true" });
  box.appendChild(svg("circle", { class: "rr-disc", cx: "10", cy: "10", r: "10" }));
  const stroke = (d: string) => box.appendChild(svg("path", { class: "rr-stroke", d, pathLength: "1" }));
  if (kind === "done") stroke("M6.2 10.3l2.5 2.5 5.1-5.3");
  else if (kind === "failed") { stroke("M7.2 7.2l5.6 5.6"); stroke("M12.8 7.2l-5.6 5.6"); }
  else if (kind === "needs") box.appendChild(svg("circle", { class: "rr-dot", cx: "10", cy: "10", r: "3" }));
  else if (kind === "active") stroke("M10 4.5a5.5 5.5 0 1 1-5.5 5.5");
  else stroke("M6.5 10h7");
  return h("span", { cls: "rr-mark" }, box as unknown as Node);
}

function blankRun(sessionId: string | null): Run {
  return { sessionId, title: null, phase: "running", elapsedMs: null, link: null, model: null, ask: null };
}

export function viewChatStatus(r: unknown, scope: Scope): HTMLElement {
  const st = (isObj(r) ? r : {}) as Partial<ChatStatusResult>;
  return renderRow(scope, fromStatus(st, blankRun(str(state.args.session))), { justSent: false, quietWhileWorking: false });
}

export function viewChatWait(r: unknown, scope: Scope): HTMLElement {
  const w = (isObj(r) ? r : {}) as Partial<ChatWaitResult>;
  const summary = isObj(w.summary) ? w.summary : null;
  let phase = "running";
  if (w.ok === true) phase = w.waitFor === "active" ? "running" : w.waitFor === "awaiting-input" ? "blocked" : "idle";
  else if (w.error === "waiting_on_user" || summary?.awaitingInput === true) phase = "blocked";
  else if (w.error === "session_not_found") phase = "setting_up";
  return renderRow(scope, {
    ...blankRun(str(w.sessionId) ?? str(state.args.session)),
    title: str(summary?.title),
    phase,
    elapsedMs: num(w.elapsedMs),
    link: safeLink(w.link),
    model: summary ? modelOf(summary) : null,
  }, { justSent: false, quietWhileWorking: false });
}

/** `chat_start`: nothing while it works; the row when it ends. A launch that failed says so at once. */
export function viewChatStart(r: unknown, scope: Scope, failed: (r: Partial<StartResult>) => HTMLElement): HTMLElement {
  const s = (isObj(r) ? r : {}) as Partial<StartResult>;
  if (s.phase === "failed" || s.phase === "cancelled") {
    return renderRow(scope, {
      ...blankRun(str(s.sessionId)),
      title: str(s.title),
      phase: s.phase,
      link: safeLink(s.link),
      model: modelOf(s),
      note: (s.phase === "failed" ? "Could not start" : "Cancelled before it started") + (str(s.error) ? ": " + str(s.error) : ""),
    }, { justSent: false, quietWhileWorking: true });
  }
  if (!str(s.sessionId)) return failed(s);
  return renderRow(scope, {
    ...blankRun(str(s.sessionId)),
    title: str(s.title),
    phase: str(s.phase) ?? "running",
    link: safeLink(s.link),
    model: modelOf(s),
    launchId: str(s.launchId),
  }, { justSent: true, quietWhileWorking: true });
}

/** `chat_send`: the same quiet row for the turn the message started (or steered). */
export function viewChatSend(r: unknown, scope: Scope, fallback: (r: Partial<SendResult>) => HTMLElement): HTMLElement {
  const s = (isObj(r) ? r : {}) as Partial<SendResult>;
  const sessionId = str(s.sessionId) ?? str(state.args.session);
  if (!sessionId) return fallback(s);
  return renderRow(scope, { ...blankRun(sessionId), link: safeLink(s.link) }, { justSent: true, quietWhileWorking: true });
}
