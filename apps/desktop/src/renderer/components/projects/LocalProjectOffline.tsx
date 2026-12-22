import { ArrowsClockwise, Desktop } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import "./projectFlow.css";

export type LocalProjectOfflineProps = {
  projectName: string;
  machineName: string;
  /** Optional real relative or formatted last-seen time for the computer. */
  lastSeen?: string | null;
  onCheckAgain?: () => void;
  checking?: boolean;
  compact?: boolean;
};

export function LocalProjectOffline({
  projectName,
  machineName,
  lastSeen,
  onCheckAgain,
  checking,
  compact,
}: LocalProjectOfflineProps): React.ReactElement {
  const trimmedLastSeen = lastSeen?.trim() || null;

  if (compact) {
    return (
      <section
        className="ade-project-panel ade-project-flow relative flex flex-wrap items-center gap-3 px-4 py-3"
        style={{ ["--hz" as string]: "0.25" }}
        aria-label={projectName}
      >
        <span
          className="relative inline-grid h-9 w-9 shrink-0 place-items-center rounded-[10px]"
          style={{
            background: "var(--project-inset, var(--kit-hover))",
            border: "1px solid var(--project-edge, var(--kit-card-edge))",
            color: "var(--kit-text-2)",
          }}
          aria-hidden
        >
          <Desktop size={18} weight="duotone" />
          <span
            className="kit-dot absolute -bottom-0.5 -right-0.5"
            style={{ boxShadow: "0 0 0 2px var(--color-popup-bg, var(--color-bg))" }}
          />
        </span>

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-fg">
              {machineName} is offline
            </span>
            {trimmedLastSeen ? (
              <span className="kit-num shrink-0 text-[11px]" style={{ color: "var(--kit-text-3)" }}>
                Last seen {trimmedLastSeen}
              </span>
            ) : null}
          </div>
          <p className="m-0 text-[12px] leading-snug" style={{ color: "var(--kit-text-2)" }}>
            Open {BRAND.NAME} on {machineName} to continue, or publish to GitHub from there to use it here.
          </p>
        </div>

        {onCheckAgain ? (
          <button
            type="button"
            className="kit-btn shrink-0"
            data-size="sm"
            disabled={checking}
            aria-busy={checking}
            onClick={onCheckAgain}
          >
            <ArrowsClockwise size={13} className={checking ? "motion-safe:animate-spin" : undefined} aria-hidden />
            {checking ? "Checking..." : "Check again"}
          </button>
        ) : null}
      </section>
    );
  }

  return (
    <section
      className="ade-project-panel ade-project-flow relative flex flex-col items-center gap-4 px-7 py-8 text-center"
      style={{ ["--hz" as string]: "0.25" }}
      aria-label={projectName}
    >
      <span
        className="relative inline-grid h-12 w-12 place-items-center rounded-[14px]"
        style={{
          background: "var(--project-inset, var(--kit-hover))",
          border: "1px solid var(--project-edge, var(--kit-card-edge))",
          color: "var(--kit-text-2)",
        }}
        aria-hidden
      >
        <Desktop size={24} weight="duotone" />
        <span
          className="kit-dot absolute -bottom-0.5 -right-0.5"
          style={{
            width: 8,
            height: 8,
            boxShadow: "0 0 0 2px var(--color-popup-bg, var(--color-bg))",
          }}
        />
      </span>

      <div className="flex max-w-[36ch] flex-col items-center gap-1.5">
        <h2 className="m-0 text-[16px] font-semibold tracking-[-0.015em] text-fg">
          {machineName} is offline
        </h2>
        <div className="flex flex-wrap items-center justify-center gap-2 text-[12px]" style={{ color: "var(--kit-text-3)" }}>
          <span>Only on {machineName}</span>
          {trimmedLastSeen ? (
            <>
              <span aria-hidden>-</span>
              <span className="kit-num">Last seen {trimmedLastSeen}</span>
            </>
          ) : null}
        </div>
        <p className="m-0 mt-1 text-[12.5px] leading-relaxed" style={{ color: "var(--kit-text-2)" }}>
          Open {BRAND.NAME} on {machineName} to continue, or publish to GitHub from there to use it here.
        </p>
      </div>

      {onCheckAgain ? (
        <button
          type="button"
          className="kit-btn mt-1"
          style={{ height: 34, paddingInline: 14, borderRadius: 10 }}
          disabled={checking}
          aria-busy={checking}
          onClick={onCheckAgain}
        >
          <ArrowsClockwise size={14} className={checking ? "motion-safe:animate-spin" : undefined} aria-hidden />
          {checking ? "Checking..." : "Check again"}
        </button>
      ) : null}
    </section>
  );
}
