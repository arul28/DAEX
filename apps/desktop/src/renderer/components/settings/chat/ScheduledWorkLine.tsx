import { useCallback, useEffect, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import type { AgentChatScheduledWorkItem } from "../../../../shared/types";
import { plainErrorText } from "../../../lib/plainError";
import { requirePin } from "../../../state/repositoryScope";
import { ModernRow, ModernRows, SettingsMoreRow } from "../primitives";
import { ProjectCopyBar, type ProjectCopyPage } from "../ProjectCopyScope";
import { ChatToggleRow, chatFlag, useChatConfig } from "./chatConfig";

/**
 * Scheduled work: the pause for every project on every computer, then the jobs
 * of the copy this page reads.
 */
export function ScheduledWorkLine({ copy }: { copy: ProjectCopyPage }) {
  const { pin, effective, status } = useChatConfig();
  const pinKey = pin?.key ?? null;
  const [items, setItems] = useState<AgentChatScheduledWorkItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!pin) return;
    try {
      setItems(await window.ade.agentChat.listScheduledWork(undefined, pin));
      setError(null);
    } catch (cause) {
      setItems([]);
      setError(plainErrorText(cause, `${BRAND.NAME} couldn't read the scheduled work.`));
    }
    // Keyed on the machine, not the pin object: a rebuilt pin is the same machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey]);
  useEffect(() => { void load(); }, [load]);

  const cancel = async (item: AgentChatScheduledWorkItem) => {
    setCancelling(item.id);
    try {
      await window.ade.agentChat.cancelScheduledWork({ sessionId: item.sessionId, scheduleId: item.id }, requirePin(pin));
      await load();
    } catch (cause) {
      setError(plainErrorText(cause, `${BRAND.NAME} couldn't cancel that job.`));
    } finally {
      setCancelling(null);
    }
  };

  const paused = chatFlag(effective, "scheduledWorkPaused", false);
  const count = items?.length ?? 0;
  const value = status !== "ready" || !items ? null : paused ? "Paused" : count === 0 ? "Nothing scheduled" : `${count} ${count === 1 ? "job" : "jobs"}`;
  return (
    <SettingsMoreRow title="Scheduled work" value={value} entryIds={["agents.scheduled-work"]}>
      <ProjectCopyBar copy={copy} subject="scheduled work" />
      <ModernRows>
        <ChatToggleRow
          anchor="scheduled-work"
          title="Pause all scheduled work"
          hint="In every project, on every computer. Late jobs run once when you turn this off."
          configKey="scheduledWorkPaused"
        />
        {error ? (
          <ModernRow
            title="Scheduled work did not load"
            hint={error}
            control={<button type="button" className="ade-modern-btn" data-size="sm" onClick={() => void load()}>Try again</button>}
          />
        ) : null}
        {(items ?? []).map((item) => (
          <ModernRow
            key={`${item.sessionId}:${item.id}`}
            title={item.title}
            hint={item.nextRunAt ? `Runs next ${new Date(item.nextRunAt).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : item.status}
            control={(
              <button type="button" className="ade-modern-btn" data-size="sm" disabled={!item.cancellable || cancelling === item.id} onClick={() => void cancel(item)}>
                {cancelling === item.id ? "Cancelling…" : "Cancel"}
              </button>
            )}
          />
        ))}
      </ModernRows>
    </SettingsMoreRow>
  );
}
