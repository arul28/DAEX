import { ArrowsClockwise, Desktop } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import "./projectFlow.css";

export type LocalProjectOfflineProps = {
  projectName: string;
  machineName: string;
  onCheckAgain?: () => void;
};

export function LocalProjectOffline({
  projectName,
  machineName,
  onCheckAgain,
}: LocalProjectOfflineProps): React.ReactElement {
  return (
    <section
      className="ade-project-panel ade-project-flow relative flex flex-col items-center gap-4 px-7 py-8 text-center"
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
        <span className="text-[12px]" style={{ color: "var(--kit-text-3)" }}>Only on {machineName}</span>
        <p className="m-0 mt-1 text-[12.5px] leading-relaxed" style={{ color: "var(--kit-text-2)" }}>
          Open {BRAND.NAME} on {machineName} to continue, or publish to GitHub from there to use it here.
        </p>
      </div>

      {onCheckAgain ? (
        <button
          type="button"
          className="kit-btn mt-1"
          style={{ height: 34, paddingInline: 14, borderRadius: 10 }}
          onClick={onCheckAgain}
        >
          <ArrowsClockwise size={14} aria-hidden />
          Check again
        </button>
      ) : null}
    </section>
  );
}
