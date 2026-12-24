/**
 * Small hand-drawn charts for the settings pages, in the Usage tab's style:
 * flat bars, tabular mono numbers and a legend or label for every value
 * (identity never rests on colour alone).
 */
import React from "react";
import { SPLIT_COLORS } from "../../usage/UsageCostSplit";
import { useAppStore } from "../../../state/appStore";
import { useStorageBytes } from "../storage/useStorageBytes";
import "../../usage/usageSurfaces.css";

type Theme = "dark" | "light";

export function useChartTheme(): Theme {
  return useAppStore((state) => state.theme) === "light" ? "light" : "dark";
}

/**
 * How full the disk is: a neutral meter of used space that turns amber at
 * 20% free and red at 5% (the Usage headroom rule).
 */
export function FreeSpaceMeter({
  freeBytes,
  totalBytes,
  level,
}: {
  freeBytes: number;
  totalBytes: number;
  level: "warn" | "crit" | undefined;
}) {
  // Every label beside this meter names free space ("68 GB free"), so the
  // fill is the free share: a short amber bar reads as "running out".
  const freePct = totalBytes > 0 ? Math.min(100, Math.max(0, (freeBytes / totalBytes) * 100)) : 0;
  return (
    <div
      className="kit-meter"
      data-level={level}
      role="meter"
      aria-label="Disk free"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(freePct)}
    >
      <span style={{ width: `${freePct}%` }} />
    </div>
  );
}

export type RunColumn = {
  key: string;
  label: string;
  files: number;
  database: number;
  history: number;
  total: number;
  failed: boolean;
};

const RUN_PARTS = [
  { key: "files", label: "Files", hue: SPLIT_COLORS.input },
  { key: "database", label: "Database", hue: SPLIT_COLORS.cacheWrite },
  { key: "history", label: "History", hue: SPLIT_COLORS.output },
] as const;

/**
 * Freed bytes per cleanup run, oldest left, as stacked columns (files,
 * database, history). A run that freed nothing draws a hairline, not a gap.
 */
export function CleanupRunChart({ runs }: { runs: RunColumn[] }) {
  const { bytes: storageBytes } = useStorageBytes();
  const theme = useChartTheme();
  const [hovered, setHovered] = React.useState<string | null>(null);
  const max = Math.max(...runs.map((run) => run.total), 1);
  if (runs.length === 0) return null;
  const active = runs.find((run) => run.key === hovered) ?? runs[runs.length - 1]!;
  const present = RUN_PARTS.filter((part) => runs.some((run) => run[part.key] > 0));
  return (
    <div className="ade-health-runs">
      <div className="ade-health-runs-readout">
        <span className="kit-eyebrow">{active.label}</span>
        <span className="kit-num">{active.total > 0 ? `${storageBytes(active.total)} freed` : "Nothing to free"}</span>
      </div>
      <div
        className="ade-health-runs-plot"
        role="img"
        aria-label={`Space freed per cleanup: ${runs.map((run) => `${run.label} ${storageBytes(run.total)}`).join(", ")}`}
        onMouseLeave={() => setHovered(null)}
      >
        {runs.map((run) => (
          <span
            key={run.key}
            className="ade-health-runs-col"
            data-active={run.key === active.key || undefined}
            data-failed={run.failed || undefined}
            onMouseEnter={() => setHovered(run.key)}
            title={`${run.label} · ${storageBytes(run.total)}`}
          >
            {run.total > 0 ? (
              RUN_PARTS.map((part) => (run[part.key] > 0 ? (
                <i
                  key={part.key}
                  style={{ height: `${(run[part.key] / max) * 100}%`, background: part.hue[theme] }}
                />
              ) : null))
            ) : (
              <i className="ade-health-runs-zero" />
            )}
          </span>
        ))}
      </div>
      {present.length > 0 ? (
        <div className="ade-health-legend">
          {present.map((part) => (
            <span key={part.key} className="kit-legend">
              <i style={{ background: part.hue[theme] }} />
              {part.label}
              <b>{storageBytes(active[part.key])}</b>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
