import { useState, type ReactNode } from "react";
import { ArrowClockwise, MagnifyingGlass, Plus } from "@phosphor-icons/react";
import { useMinuteClock } from "../../hooks/useMinuteClock";
import { machineBlockedReason, rowMachineChip } from "../../state/laneMachineRouting";
import { MachineChip } from "../shared/MachineChip";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { inputCls } from "./designTokens";
import { EventWaitRow } from "./EventWaitRows";
import { eventWaitOwner, eventWaitSentence } from "./eventWaitPresentation";
import { TOOLBAR_ICON_BUTTON_CLASS } from "./list/RuleList";
import type { EventWaitEntry } from "./useEventWaits";

function matchesSearch(entry: EventWaitEntry, query: string): boolean {
  // The sentence only counts a long list of numbers, and never names the PR that ended a wait for any.
  const { wait } = entry;
  const run = wait.matchedRun;
  const numbers = [...(wait.numbers ?? []), ...wait.matched, wait.runId, run?.runId].flatMap((number) => number ? [`#${number}`] : []);
  return [
    wait.title, eventWaitSentence(wait), eventWaitOwner(wait), ...numbers,
    wait.workflow, wait.branch, wait.sha, run?.workflowName, run?.branch, run?.sha, run?.conclusion,
  ].some((text) => text?.toLowerCase().includes(query));
}

/** The sidebar of the Active waits and Activity views. */
export function EventWaitList({
  view,
  active,
  entries,
  selectedKey,
  loading,
  loadingFirst,
  error,
  machineNotes,
  onSelect,
  onCancel,
  onNew,
  onRefresh,
}: {
  view: "waits" | "activity";
  /** The page is shown: only then do the times tick. */
  active: boolean;
  /** The view's waits, newest first. */
  entries: readonly EventWaitEntry[];
  selectedKey: string | null;
  loading: boolean;
  /** Nothing has been read yet. */
  loadingFirst: boolean;
  error: string | null;
  machineNotes: ReactNode;
  onSelect: (key: string) => void;
  onCancel: (entry: EventWaitEntry) => void;
  onNew: () => void;
  onRefresh: () => void;
}) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const visible = query ? entries.filter((entry) => matchesSearch(entry, query)) : entries;
  const nowMs = useMinuteClock(active && visible.length > 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-fg/[0.06] px-2.5 py-2">
        <div className="relative min-w-0 flex-1">
          <MagnifyingGlass size={12} weight="bold" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-fg/50" />
          <input
            className={cn(inputCls, "h-7 pl-7")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search"
            aria-label="Search waits"
          />
        </div>
        <button type="button" className={TOOLBAR_ICON_BUTTON_CLASS} disabled={loading} onClick={onRefresh} title="Refresh" aria-label="Refresh">
          <ArrowClockwise size={13} className={cn(loading && "animate-spin")} />
        </button>
        <button
          type="button"
          className={cn(TOOLBAR_ICON_BUTTON_CLASS, "bg-accent/15 text-accent hover:bg-accent/25 hover:text-accent")}
          onClick={onNew}
          title="New wait"
          aria-label="New wait"
        >
          <Plus size={13} weight="bold" />
        </button>
      </div>

      {machineNotes}

      {error ? (
        <Banner
          layout="inline"
          style={{ margin: "6px 12px", flexShrink: 0 }}
          model={{ id: "event-waits-error", tone: "error", title: error, actions: [{ label: "Try again", onClick: onRefresh }] }}
        />
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {visible.length ? (
          <ul className="space-y-2" aria-label={view === "waits" ? "Active waits" : "Recent waits"}>
            {visible.map((entry) => {
              const offline = machineBlockedReason(entry.machine);
              const chip = rowMachineChip(entry.machine);
              const selected = entry.key === selectedKey;
              return (
                <li key={entry.key}>
                  <EventWaitRow
                    wait={entry.wait}
                    nowMs={nowMs}
                    selected={selected}
                    owner={eventWaitOwner(entry.wait)}
                    chip={chip ? <MachineChip machine={chip} subject="This wait" className="max-w-full" /> : null}
                    cancelBlockedReason={offline}
                    onPress={() => onSelect(entry.key)}
                    onCancel={() => onCancel(entry)}
                    className={cn(
                      "rounded-lg border transition-colors",
                      selected
                        ? "border-accent/40 bg-accent/[0.06]"
                        : "border-fg/[0.06] bg-fg/[0.02] hover:border-fg/[0.12] hover:bg-fg/[0.04]",
                      offline && "opacity-60",
                    )}
                  />
                </li>
              );
            })}
          </ul>
        ) : loadingFirst ? (
          <div className="space-y-2" aria-busy="true" aria-label="Loading waits">
            {[0, 1, 2].map((index) => <div key={index} className="h-[72px] animate-pulse rounded-lg bg-fg/[0.04] motion-reduce:animate-none" />)}
          </div>
        ) : error && !query ? null : (
          <div className="px-1 py-2">
            <div className="text-[13px] font-semibold text-fg">
              {query ? "No waits match" : view === "waits" ? "No active waits" : "No recent waits"}
            </div>
            <div className="mt-1 text-[11.5px] leading-relaxed text-muted-fg">
              {query
                ? "Try a PR number, an event or a chat's title."
                : view === "waits"
                  ? "Ask an agent to wait for a PR, an issue or a webhook, or set one up here."
                  : "Waits from the last 7 days show here, with how each one ended."}
            </div>
            {!query && view === "waits" ? (
              <button type="button" onClick={onNew} className="mt-2 rounded text-[11.5px] font-medium text-accent outline-none hover:underline focus-visible:ring-1 focus-visible:ring-accent/50">
                New wait
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
