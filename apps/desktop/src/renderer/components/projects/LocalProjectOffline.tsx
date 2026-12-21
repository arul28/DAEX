import { Desktop } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";

export type LocalProjectOfflineProps = {
  projectName: string;
  machineName: string;
  onCheckAgain?: () => void;
  checking?: boolean;
  compact?: boolean;
};

export function LocalProjectOffline({ projectName, machineName, onCheckAgain, checking, compact }: LocalProjectOfflineProps): React.ReactElement {
  return (
    <section className="kit-card" aria-label={projectName}>
      <header className="kit-card-head" data-compact={compact}>
        <Desktop size={14} />
        <span className="min-w-0 truncate">Only on {machineName} (offline)</span>
      </header>
      <div className="kit-card-body flex flex-wrap items-center gap-3">
        <p className="min-w-0 flex-1 text-xs text-[color:var(--kit-text-2)]">
          Open {BRAND.NAME} on {machineName} to continue, or publish to GitHub from there to use it here.
        </p>
        {onCheckAgain && <button type="button" className="kit-btn" data-size="sm" disabled={checking}
          aria-busy={checking} onClick={onCheckAgain}>{checking ? "Checking..." : "Check again"}</button>}
      </div>
    </section>
  );
}
