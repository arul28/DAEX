import React, { useCallback, useState } from "react";
import type { CtoMemoryHealth as CtoMemoryHealthData, CtoTidyMemoryResult } from "../../../shared/types";
import { describeTidy } from "../chat/cto/CtoLearnedRow";
import { ModernRow, ModernRows, ModernSection } from "../settings/primitives";
import { ipcErrorMessage } from "../../lib/format";
import { ByteMeter, CTO_SETTINGS_GROUP } from "./ctoSettingsUi";
import type { CtoHomeBridge } from "./ctoHomeBridge";

/** "4 min ago", "3 h ago", "Nov 21". */
function ago(iso: string | null, nowMs: number): string | null {
  const at = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(at)) return null;
  const minutes = Math.round((nowMs - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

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
  const [answer, setAnswer] = useState<{ tone: "ok" | "crit" | "muted"; text: string } | null>(null);

  const tidy = useCallback(async (consolidate: boolean) => {
    if (!home) return;
    setRunning(consolidate ? "merge" : "plain");
    setAnswer(null);
    try {
      const result: CtoTidyMemoryResult = await home.tidyMemory({ consolidate });
      if (result.tidied && result.summary) {
        const detail = describeTidy(result.summary);
        setAnswer({
          tone: "ok",
          text: [
            `Tidied: ${result.summary.beforeBytes.toLocaleString()} → ${result.summary.afterBytes.toLocaleString()} bytes.`,
            detail,
            result.note,
            "Undo is on the row in the chat.",
          ].filter(Boolean).join(" "),
        });
      } else {
        setAnswer({ tone: "muted", text: result.note ?? "Nothing to tidy." });
      }
      onTidied();
    } catch (error) {
      setAnswer({ tone: "crit", text: ipcErrorMessage(error) || "Couldn't tidy memory." });
    } finally {
      setRunning(null);
    }
  }, [home, onTidied]);

  const nowMs = Date.now();
  const last = ago(health.lastTidyAt, nowMs);
  const saving = health.preview.savedBytes;
  const status = saving > 0
    ? `A tidy would free ${saving.toLocaleString()} bytes (${health.preview.items} ${health.preview.items === 1 ? "line" : "lines"}).`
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
          hint={`${last ? `Last tidied ${last}.` : "Never tidied."} Tidies by itself after 12 of your messages once memory is three-quarters full, never on a timer.`}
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
            {answer ? (
              <p
                className="text-[12px]"
                role="status"
                style={{ marginTop: 8, color: answer.tone === "crit" ? "var(--kit-crit)" : answer.tone === "ok" ? "var(--kit-text-2)" : "var(--kit-text-3)" }}
              >
                {answer.text}
              </p>
            ) : null}
          </div>
        </ModernRow>
      </ModernRows>
    </ModernSection>
  );
}
