import React, { useCallback, useState } from "react";
import type { CtoMemoryHealth as CtoMemoryHealthData, CtoTidyMemoryResult } from "../../../shared/types";
import { CTO_TIDY_AUTO_MIN_PERSON_TURNS } from "../../../shared/types";
import { describeTidy } from "./ctoTidyWords";
import { ModernRow, ModernRows, ModernSection } from "../settings/primitives";
import { formatShortAgo, ipcErrorMessage } from "../../lib/format";
import { showToast } from "../app/toast/toastStore";
import { ByteMeter, CTO_SETTINGS_GROUP } from "./ctoSettingsUi";
import type { CtoHomeBridge } from "./ctoHomeBridge";

/**
 * Settings › Memory › Memory health: how much of the memory that rides every
 * turn is used, what a tidy would free, and Tidy now. A tidy only ever makes
 * memory smaller and lands in the scout's chat as one "Tidied memory" row
 * with Undo. "Merge overlaps" adds one small-model pass; the plain tidy runs
 * no model.
 */
export function CtoMemoryHealth({
  health,
  home,
  onTidied,
}: {
  health: CtoMemoryHealthData;
  home: CtoHomeBridge | null;
  onTidied: () => void;
}) {
  const [running, setRunning] = useState<"plain" | "merge" | null>(null);

  const tidy = useCallback(async (consolidate: boolean) => {
    if (!home) return;
    setRunning(consolidate ? "merge" : "plain");
    try {
      const result: CtoTidyMemoryResult = await home.tidyMemory({ consolidate });
      if (result.tidied && result.summary) {
        showToast({
          tone: "success",
          title: `Tidied memory: ${result.summary.beforeBytes.toLocaleString()} → ${result.summary.afterBytes.toLocaleString()} bytes`,
          message: [describeTidy(result.summary), result.note, "Undo is on the row in the chat."].filter(Boolean).join(" "),
        });
      } else {
        showToast({ tone: "info", title: result.note ?? "Nothing to tidy." });
      }
      onTidied();
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't tidy memory", message: ipcErrorMessage(error) || undefined });
    } finally {
      setRunning(null);
    }
  }, [home, onTidied]);

  const nowMs = Date.now();
  const last = formatShortAgo(health.lastTidyAt, nowMs);
  const saving = health.preview.savedBytes;
  const finishedWork = health.preview.finishedWork ?? 0;
  const status = saving > 0
    ? `A tidy would free ${saving.toLocaleString()} bytes (${health.preview.items} ${health.preview.items === 1 ? "line" : "lines"}).`
    : finishedWork > 0
      ? `A tidy would clear ${finishedWork} finished open-work ${finishedWork === 1 ? "item" : "items"}.`
      : "Nothing to tidy right now.";

  return (
    <ModernSection
      group={CTO_SETTINGS_GROUP}
      anchor="cto.memory.health"
      title="Memory health"
      hint="What rides every turn: rules, project notes and notes about you"
    >
      <ModernRows>
        <ModernRow
          title={status}
          hint={`${last ? `Last tidied ${last}.` : "Never tidied."} Tidies by itself after ${CTO_TIDY_AUTO_MIN_PERSON_TURNS} of your messages once memory is three-quarters full, never on a timer.`}
          control={(
            <>
              <button
                type="button"
                className="kit-btn kit-btn-ghost"
                disabled={!home || running != null}
                onClick={() => { void tidy(true); }}
                title="One pass on a small model merges overlapping lines. Refused unless memory comes out smaller."
              >
                {running === "merge" ? "Merging…" : "Merge overlaps"}
              </button>
              <button
                type="button"
                className={saving > 0 ? "kit-btn kit-btn-primary" : "kit-btn"}
                disabled={!home || running != null}
                onClick={() => { void tidy(false); }}
                data-testid="cto-tidy-now"
              >
                {running === "plain" ? "Tidying…" : "Tidy now"}
              </button>
            </>
          )}
        >
          <div style={{ paddingTop: 10 }}>
            <ByteMeter used={health.hotBytes} limit={health.hotLimitBytes} />
          </div>
        </ModernRow>
      </ModernRows>
    </ModernSection>
  );
}
