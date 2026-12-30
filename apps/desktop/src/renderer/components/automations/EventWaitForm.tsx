import { useState, type ReactNode } from "react";
import { ChatCircleText, HourglassMedium, Lightning } from "@phosphor-icons/react";
import { CHAT_WAIT_EVENTS, type CreateEventWaitArgs } from "../../../shared/chatEventWait";
import { normalizeWorkflowRunId } from "../../../shared/routineEventFilter";
import { BRAND } from "../../../shared/brand";
import { plainErrorText } from "../../lib/plainError";
import { machineBlockedReason, type LaneMachine } from "../../state/laneMachineRouting";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { useRecentChats } from "./builder/ChatTargetField";
import { Section } from "./builder/RuleBuilder";
import { inputCls, selectCls, textareaCls } from "./designTokens";
import { eventWaitConditions, eventWaitSentence } from "./eventWaitPresentation";
import { GROK_BUILD_CLOUD_VISIBLE } from "../../../shared/grokBuildCloud";
import { accentTint, sourceForTriggerType, TRIGGER_SOURCES } from "./triggerCatalog";
import { choiceCls } from "./webhookSurface";

/** Wait-only events that are intentionally absent from saved automation `TRIGGER_SOURCES`. */
const EXTRA_WAIT_EVENTS: Partial<Record<string, ReadonlyArray<{ value: string; label: string }>>> = {
  github: [{ value: "github.workflow_run_completed", label: "Workflow run completed" }],
};

/** The events a wait can name, by where they come from. */
const WAIT_SOURCES = TRIGGER_SOURCES
  .filter((source) => source.value !== "cursor" || GROK_BUILD_CLOUD_VISIBLE)
  .map((source) => ({
    ...source,
    events: [
      ...source.events.filter((event) => (CHAT_WAIT_EVENTS as readonly string[]).includes(event.value)),
      ...(EXTRA_WAIT_EVENTS[source.value] ?? []).filter((event) =>
        (CHAT_WAIT_EVENTS as readonly string[]).includes(event.value)
        && !source.events.some((existing) => existing.value === event.value)),
    ],
  }))
  .filter((source) => source.events.length > 0);

const HOUR_SECONDS = 3_600;
/** The registry's longest wait, and its default. */
const LONGEST_WAIT_SECONDS = 7 * 24 * HOUR_SECONDS;
const WAIT_LENGTHS: ReadonlyArray<{ seconds: number; label: string }> = [
  { seconds: HOUR_SECONDS, label: "1 hour" },
  { seconds: 24 * HOUR_SECONDS, label: "1 day" },
  { seconds: 3 * 24 * HOUR_SECONDS, label: "3 days" },
  { seconds: LONGEST_WAIT_SECONDS, label: "7 days" },
];
const MAX_NUMBERS = 10;

/** The form as typed. The page holds it, so a look at another view keeps it. */
export type EventWaitDraft = {
  machineId: string | null;
  sessionId: string;
  event: string;
  numbers: string;
  match: "all" | "any";
  targetBranch: string;
  runId: string;
  workflow: string;
  branch: string;
  sha: string;
  issue: string;
  state: string;
  title: string;
  prompt: string;
  timeoutSeconds: number;
};

/** A new wait starts on the tab's own machine, or the first one that is online. */
export function blankEventWaitDraft(machines: readonly LaneMachine[]): EventWaitDraft {
  const online = machines.filter((machine) => !machineBlockedReason(machine));
  return {
    machineId: (online.find((machine) => machine.isActiveBinding) ?? online[0])?.machineId ?? null,
    sessionId: "",
    event: "github.pr_merged",
    numbers: "",
    match: "all",
    targetBranch: "",
    runId: "",
    workflow: "",
    branch: "",
    sha: "",
    issue: "",
    state: "",
    title: "",
    prompt: "",
    timeoutSeconds: LONGEST_WAIT_SECONDS,
  };
}

/** "#12, 14" as numbers, and the first entry that is not one. */
function parseNumbers(raw: string): { numbers: number[]; invalid: string | null } {
  const entries = raw.split(/[\s,]+/).filter(Boolean);
  const invalid = entries.find((entry) => !/^#?[1-9]\d{0,8}$/.test(entry)) ?? null;
  return { numbers: invalid ? [] : [...new Set(entries.map((entry) => Number(entry.replace("#", ""))))], invalid };
}

/** The call a draft makes: only the conditions its event takes, and only those filled in. */
function readDraft(draft: EventWaitDraft): { args: CreateEventWaitArgs; problem: string | null } {
  const conditions = eventWaitConditions(draft.event);
  const { numbers, invalid } = conditions.numbers ? parseNumbers(draft.numbers) : { numbers: [], invalid: null };
  const text = (value: string, taken = true) => (taken && value.trim()) || undefined;
  const targetBranch = text(draft.targetBranch, conditions.targetBranch);
  const runId = text(draft.runId, conditions.workflowRun);
  const workflow = text(draft.workflow, conditions.workflowRun);
  const branch = text(draft.branch, conditions.workflowRun);
  const sha = text(draft.sha, conditions.workflowRun);
  const issue = text(draft.issue, conditions.issue);
  const state = text(draft.state, conditions.state);
  const title = text(draft.title);
  const prompt = text(draft.prompt);
  const args: CreateEventWaitArgs = {
    sessionId: draft.sessionId,
    event: draft.event,
    ...(numbers.length ? { numbers } : {}),
    ...(numbers.length > 1 ? { match: draft.match } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(runId ? { runId } : {}),
    ...(workflow ? { workflow } : {}),
    ...(branch ? { branch } : {}),
    ...(sha ? { sha } : {}),
    ...(issue ? { issue } : {}),
    ...(state ? { state } : {}),
    ...(title ? { title } : {}),
    ...(prompt ? { prompt } : {}),
    timeoutSeconds: draft.timeoutSeconds,
  };
  let workflowProblem: string | null = null;
  if (conditions.workflowRun) {
    if (!runId && !workflow && !branch && !sha) {
      workflowProblem = "Enter a run ID, workflow name/file, branch, or commit SHA.";
    } else if (runId && normalizeWorkflowRunId(runId) === null) {
      workflowProblem = `"${runId}" is not a valid workflow run ID.`;
    } else if (sha && !/^[0-9a-fA-F]{7,40}$/.test(sha)) {
      workflowProblem = "Commit SHA must be 7 to 40 hex characters.";
    }
  }
  const problem = invalid
    ? `"${invalid}" is not ${conditions.numbers === "PR" ? "a PR" : "an issue"} number.`
    : numbers.length > MAX_NUMBERS
      ? `A wait takes up to ${MAX_NUMBERS} numbers. Set up another wait for the rest.`
      : workflowProblem;
  return { args, problem };
}

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block min-w-0 space-y-1.5">
      <span className="block text-[11.5px] font-medium text-fg/90">{label}</span>
      {children}
      {hint ? <span className="block text-[11px] leading-snug text-muted-fg">{hint}</span> : null}
    </label>
  );
}

/** A wait set up by hand: one event, and the chat it wakes. */
export function EventWaitForm({
  draft,
  machines,
  onChange,
  onCreate,
  onDiscard,
}: {
  draft: EventWaitDraft;
  machines: readonly LaneMachine[];
  onChange: (next: EventWaitDraft) => void;
  /** Rejects when the wait could not be set up; the form stays as it is. */
  onCreate: (machine: LaneMachine, args: CreateEventWaitArgs) => Promise<void>;
  onDiscard: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const machine = machines.find((candidate) => candidate.machineId === draft.machineId)
    ?? (machines.length === 1 ? machines[0]! : null);
  const machineBlocked = machine ? machineBlockedReason(machine) : null;
  const { chats, failed: chatsFailed, retry: retryChats } = useRecentChats(machine?.pin ?? null, !machineBlocked, true);
  const chat = chats?.find((candidate) => candidate.sessionId === draft.sessionId) ?? null;
  const conditions = eventWaitConditions(draft.event);
  const source = sourceForTriggerType(draft.event);
  const events = WAIT_SOURCES.find((candidate) => candidate.value === source)?.events ?? [];
  const { args, problem } = readDraft(draft);
  const severalNumbers = (args.numbers?.length ?? 0) > 1;
  const patch = (next: Partial<EventWaitDraft>) => {
    setError(null);
    onChange({ ...draft, ...next });
  };
  const blockedReason = problem
    ?? (machine ? machineBlocked && `${machineBlocked}.` : "No computer with this project is online.")
    ?? (chat ? null : "Pick the chat to wake.");

  const create = async () => {
    if (!machine || blockedReason || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onCreate(machine, args);
    } catch (cause) {
      setError(plainErrorText(cause, `${BRAND.NAME} couldn't set up the wait.`, machine.isThisMachine ? null : machine.machineName));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="flex h-full min-h-0 flex-col"
      data-testid="event-wait-form"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="shrink-0 border-b border-fg/[0.06] bg-fg/[0.02] px-5 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-60">
            <div className="flex items-center gap-2">
              <HourglassMedium size={15} weight="fill" className="text-accent" aria-hidden />
              <h2 className="text-[14px] font-semibold text-fg">New wait</h2>
            </div>
            {/* The whole wait as one sentence, as it stands. */}
            <p className="mt-1.5 max-w-xl text-[12px] leading-relaxed text-muted-fg" aria-live="polite">
              {eventWaitSentence(args)}, wake {chat ? <span className="text-fg">{chat.title?.trim() || "Untitled chat"}</span> : "a chat"} once.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" variant="ghost" casing="sentence" disabled={saving} onClick={onDiscard}>Discard</Button>
            <Button type="submit" size="sm" variant="primary" casing="sentence" disabled={saving || Boolean(blockedReason)} title={blockedReason ?? undefined}>
              {saving ? "Creating…" : "Create wait"}
            </Button>
          </div>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <fieldset disabled={saving} className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-3.5 px-5 py-5">
          {error ? <Banner layout="inline" model={{ id: "event-wait-create", tone: "error", title: error }} /> : null}

          <Section icon={Lightning} title="Event" hint="The wait ends the first time this happens">
            <div className="space-y-4">
              <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Where the event comes from">
                {WAIT_SOURCES.map((option) => {
                  const picked = option.value === source;
                  const Icon = option.icon;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={picked}
                      title={option.hint}
                      onClick={() => {
                        if (!picked) patch({ event: option.events[0]!.value });
                      }}
                      className={cn(
                        "flex flex-col items-center gap-1 rounded-lg border px-2 py-2 text-[11px] font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-accent/50",
                        picked ? "text-fg" : "border-fg/[0.06] bg-fg/[0.02] text-muted-fg hover:border-fg/[0.14] hover:text-fg",
                      )}
                      style={picked ? { borderColor: accentTint(option.value, 0.45), background: accentTint(option.value, 0.1) } : undefined}
                    >
                      <span style={{ color: option.accent }}>
                        <Icon size={15} weight={option.value === "github" || picked ? "fill" : "regular"} />
                      </span>
                      {option.label}
                    </button>
                  );
                })}
              </div>

              {events.length > 1 ? (
                <Field label="What happens">
                  <select className={selectCls} value={draft.event} onChange={(event) => patch({ event: event.target.value })}>
                    {events.map((event) => (
                      <option key={event.value} value={event.value}>
                        {event.value === "github.pr_closed" ? "PR closed without merging" : event.label}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : (
                <p className="text-[12px] leading-relaxed text-muted-fg">
                  {BRAND.NAME} makes a private URL for this wait and shows it once the wait is set up. The chat learns that the URL
                  was called, not what was sent to it.
                </p>
              )}

              {conditions.numbers ? (
                <Field
                  label={conditions.numbers === "PR" ? "PR numbers" : "Issue numbers"}
                  hint={problem
                    ? <span className="text-[var(--color-warning)]">{problem}</span>
                    : `Leave empty for the next ${conditions.numbers} in this repository.`}
                >
                  <input
                    className={cn(inputCls, "tabular-nums")}
                    value={draft.numbers}
                    onChange={(event) => patch({ numbers: event.target.value })}
                    placeholder="12, 14, 15"
                    spellCheck={false}
                    aria-invalid={Boolean(problem)}
                  />
                </Field>
              ) : null}

              {severalNumbers ? (
                <div className="grid gap-1.5 sm:grid-cols-2" role="group" aria-label="How many have to happen">
                  {([
                    ["all", "All of them", "Wakes the chat after the last one."],
                    ["any", "Any one of them", "Wakes the chat after the first one."],
                  ] as const).map(([value, label, hint]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={draft.match === value}
                      onClick={() => patch({ match: value })}
                      className={cn(choiceCls(draft.match === value), "px-3 py-2 text-left outline-none focus-visible:ring-1 focus-visible:ring-accent/50")}
                    >
                      <span className="block text-[12px] font-medium text-fg">{label}</span>
                      <span className="mt-0.5 block text-[11px] leading-snug text-muted-fg">{hint}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {conditions.targetBranch ? (
                <Field label="Target branch">
                  <input
                    className={inputCls}
                    value={draft.targetBranch}
                    maxLength={255}
                    onChange={(event) => patch({ targetBranch: event.target.value })}
                    placeholder="Any branch"
                    spellCheck={false}
                  />
                </Field>
              ) : null}

              {conditions.workflowRun ? (
                <div className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Workflow" hint="Display name, path, or filename (e.g. ci.yml).">
                      <input
                        className={inputCls}
                        value={draft.workflow}
                        maxLength={255}
                        onChange={(event) => patch({ workflow: event.target.value })}
                        placeholder="ci.yml or CI"
                        spellCheck={false}
                      />
                    </Field>
                    <Field label="Run ID" hint="Optional exact GitHub Actions run ID.">
                      <input
                        className={cn(inputCls, "tabular-nums")}
                        value={draft.runId}
                        maxLength={20}
                        onChange={(event) => patch({ runId: event.target.value })}
                        placeholder="e.g. 51820141613"
                        spellCheck={false}
                      />
                    </Field>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Branch">
                      <input
                        className={inputCls}
                        value={draft.branch}
                        maxLength={255}
                        onChange={(event) => patch({ branch: event.target.value })}
                        placeholder="e.g. main"
                        spellCheck={false}
                      />
                    </Field>
                    <Field label="Commit SHA">
                      <input
                        className={cn(inputCls, "font-mono")}
                        value={draft.sha}
                        maxLength={40}
                        onChange={(event) => patch({ sha: event.target.value })}
                        placeholder="7-40 hex chars"
                        spellCheck={false}
                      />
                    </Field>
                  </div>
                  {problem && Boolean(draft.runId || draft.workflow || draft.branch || draft.sha) ? (
                    <p className="text-[11px] leading-snug text-[var(--color-warning)]">{problem}</p>
                  ) : null}
                </div>
              ) : null}

              {conditions.issue ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Linear issue">
                    <input
                      className={inputCls}
                      value={draft.issue}
                      maxLength={128}
                      onChange={(event) => patch({ issue: event.target.value })}
                      placeholder="Any issue, or ENG-112"
                      spellCheck={false}
                    />
                  </Field>
                  {conditions.state ? (
                    <Field label="New status">
                      <input
                        className={inputCls}
                        value={draft.state}
                        maxLength={128}
                        onChange={(event) => patch({ state: event.target.value })}
                        placeholder="Any status, or Done"
                        spellCheck={false}
                      />
                    </Field>
                  ) : null}
                </div>
              ) : null}

              <Field label="Stop waiting after">
                <select
                  className={selectCls}
                  value={draft.timeoutSeconds}
                  onChange={(event) => patch({ timeoutSeconds: Number(event.target.value) })}
                >
                  {WAIT_LENGTHS.map((length) => <option key={length.seconds} value={length.seconds}>{length.label}</option>)}
                </select>
              </Field>
            </div>
          </Section>

          <Section icon={ChatCircleText} title="Chat to wake" hint="It gets one message when the event happens">
            <div className="space-y-4">
              {machines.length > 1 ? (
                <Field label="Computer">
                  <select
                    className={selectCls}
                    value={machine?.machineId ?? ""}
                    onChange={(event) => patch({ machineId: event.target.value, sessionId: "" })}
                  >
                    {!machine ? <option value="" disabled>Choose a computer</option> : null}
                    {machines.map((option) => (
                      <option key={option.machineId} value={option.machineId} disabled={Boolean(machineBlockedReason(option))}>
                        {option.machineName}{option.online ? "" : " (offline)"}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              {chatsFailed ? (
                <Banner
                  layout="inline"
                  model={{
                    id: "event-wait-chats",
                    tone: "error",
                    title: `${BRAND.NAME} couldn't read the chats${machine ? ` on ${machine.machineName}` : ""}.`,
                    // A blocked computer is read again by itself once it is back.
                    actions: machineBlocked ? undefined : [{ label: "Try again", onClick: retryChats }],
                  }}
                />
              ) : null}
              <Field
                label="Chat"
                hint={!chatsFailed && chats?.length === 0 && machine && !machineBlocked
                  ? "There are no chats here yet. Start one in Work first."
                  : undefined}
              >
                <select
                  className={selectCls}
                  value={chat ? draft.sessionId : ""}
                  disabled={!chats?.length}
                  onChange={(event) => patch({ sessionId: event.target.value })}
                >
                  <option value="" disabled>{chats === null ? "Loading chats…" : "Pick a chat"}</option>
                  {(chats ?? []).map((option) => (
                    <option key={option.sessionId} value={option.sessionId}>{option.title?.trim() || "Untitled chat"}</option>
                  ))}
                </select>
              </Field>
              <Field label="Message to the chat" hint="Optional. What the chat should do once it happens.">
                <textarea
                  className={cn(textareaCls, "min-h-[80px]")}
                  value={draft.prompt}
                  maxLength={4000}
                  onChange={(event) => patch({ prompt: event.target.value })}
                  placeholder="What should the chat do when this happens?"
                />
              </Field>
              <Field label="Name">
                <input
                  className={inputCls}
                  value={draft.title}
                  maxLength={160}
                  onChange={(event) => patch({ title: event.target.value })}
                  placeholder="Named after the event"
                />
              </Field>
            </div>
          </Section>
        </fieldset>
      </div>
    </form>
  );
}
