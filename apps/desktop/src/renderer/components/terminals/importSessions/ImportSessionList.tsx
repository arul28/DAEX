import { memo, useEffect, useRef, type ReactNode } from "react";
import { Banner } from "../../ui/notice";
import { ToolLogo } from "../ToolLogos";
import { importProviderLabel } from "../../../../shared/externalSessionPolicy";
import { PROVIDER_TOOL_TYPE, type ExternalSessionProvider, type ExternalSessionSummary } from "./contract";
import { sessionKey, type ProviderFilter, type SessionPlace } from "./importBrowserModel";
import { LiveBadge, MetaSeparator, PlaceLabel } from "./ImportSessionParts";
import { formatPromptCount, formatUpdatedAtCompact, sessionHeading } from "./sessionPresentation";
import { BRAND } from "../../../../shared/brand";

export type SessionGroup = { label: string; rows: ExternalSessionSummary[] };

/**
 * Provider filter over the session list: one segmented control, each option a
 * logo and its count, so it reads as a summary and filters the list. Only the
 * chosen one spells its name; with every name the row ran past the column.
 */
export function ImportProviderFilter({
  providerChips,
  totalCount,
  providerFilter,
  onProviderFilterChange,
}: {
  providerChips: Array<{ provider: ExternalSessionProvider; count: number }>;
  totalCount: number;
  providerFilter: ProviderFilter;
  onProviderFilterChange: (filter: ProviderFilter) => void;
}) {
  return (
    <div className="import-providers">
      <div className="kit-seg" data-case="sentence" role="group" aria-label="Provider">
        <button
          type="button"
          aria-pressed={providerFilter === "all"}
          onClick={() => onProviderFilterChange("all")}
        >
          All
          <span className="kit-num">{totalCount}</span>
        </button>
        {providerChips.map((chip) => {
          const name = importProviderLabel(chip.provider);
          const chosen = providerFilter === chip.provider;
          return (
            <button
              key={chip.provider}
              type="button"
              aria-pressed={chosen}
              aria-label={`${name}, ${chip.count}`}
              title={name}
              onClick={() => onProviderFilterChange(chip.provider)}
            >
              <ToolLogo toolType={PROVIDER_TOOL_TYPE[chip.provider]} size={13} />
              {chosen ? name : null}
              <span className="kit-num">{chip.count}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

const ImportSessionRow = memo(function ImportSessionRow({
  summary,
  place,
  showPlace,
  active,
  onSelect,
}: {
  summary: ExternalSessionSummary;
  place: SessionPlace;
  /** False when the lane filter already names the lane every row is in. */
  showPlace: boolean;
  active: boolean;
  onSelect: (key: string) => void;
}) {
  const key = sessionKey(summary);
  const when = formatUpdatedAtCompact(summary.updatedAt);
  const prompts = formatPromptCount(summary.messageCount);
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      data-import-row={key}
      onClick={() => onSelect(key)}
      className="import-row"
    >
      <ToolLogo
        toolType={PROVIDER_TOOL_TYPE[summary.provider]}
        size={16}
        className="mt-[1px] shrink-0"
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="import-row-title">{sessionHeading(summary)}</span>
          {summary.possiblyActive ? <LiveBadge compact /> : null}
        </span>
        <span className="import-meta mt-0.5">
          {showPlace ? <PlaceLabel place={place} className="max-w-[150px]" /> : null}
          {when ? <>{showPlace ? <MetaSeparator /> : null}<span className="kit-num shrink-0">{when}</span></> : null}
          {prompts ? <><MetaSeparator /><span className="shrink-0 truncate">{prompts}</span></> : null}
          {summary.alreadyImported ? (
            <span className="ml-auto shrink-0">In {BRAND.NAME}</span>
          ) : summary.importedBefore ? (
            <span className="ml-auto shrink-0">Copied before</span>
          ) : null}
        </span>
      </span>
    </button>
  );
});

export function SkeletonRows({ count }: { count: number }) {
  return (
    <div className="flex flex-col gap-1 px-2 pt-1" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex items-start gap-2.5 px-2.5 py-2">
          <div className="h-4 w-4 shrink-0 animate-pulse rounded bg-(--kit-track)" />
          <div className="min-w-0 flex-1">
            <div className="h-3 animate-pulse rounded bg-(--kit-track)" style={{ width: `${78 - index * 9}%` }} />
            <div className="mt-1.5 h-2.5 w-2/5 animate-pulse rounded bg-(--kit-hover)" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Names the last providers of a scan; a long list of names says nothing. */
function scanningLabel(providers: ExternalSessionProvider[]): string {
  if (!providers.length || providers.length > 3) return "Scanning for sessions…";
  return `Scanning ${providers.map(importProviderLabel).join(", ")}…`;
}

export function ImportSessionList({
  groups,
  activeKey,
  placeOf,
  hidePlace = false,
  onSelect,
  loading,
  scanning,
  empty,
  notice,
  onRetry,
}: {
  groups: SessionGroup[];
  activeKey: string | null;
  placeOf: (summary: ExternalSessionSummary) => SessionPlace;
  /** Hide each row's lane label: the filter already names that one lane. */
  hidePlace?: boolean;
  onSelect: (key: string) => void;
  loading: boolean;
  /** Providers the scan still waits for, named under the rows it already has. */
  scanning: ExternalSessionProvider[];
  /** Shown when nothing matches the filters. */
  empty: ReactNode;
  /** Names the providers that failed to scan: the list is not complete. */
  notice: string | null;
  onRetry: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hasRows = groups.length > 0;

  // Keyboard moves the selection; keep it in view without animating.
  useEffect(() => {
    if (!activeKey) return;
    const rows = scrollRef.current?.querySelectorAll<HTMLElement>("[data-import-row]") ?? [];
    const row = Array.from(rows).find((candidate) => candidate.dataset.importRow === activeKey);
    if (!row) return;
    if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
    // Roving focus: when a row had focus, the new selection takes it.
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== row && focused.dataset.importRow != null) {
      row.focus({ preventScroll: true });
    }
  }, [activeKey]);

  return (
    <div
      ref={scrollRef}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2"
      data-scroll-lock-scrollable=""
      onWheel={(event) => event.stopPropagation()}
    >
      {notice ? (
        <Banner
          layout="inline"
          style={{ margin: "10px 12px 4px" }}
          model={{
            id: "external-session-scan-warning",
            tone: "warning",
            title: notice,
            actions: [{ label: "Scan again", onClick: onRetry }],
          }}
        />
      ) : null}
      {hasRows ? (
        <div role="listbox" aria-label="Sessions">
          {groups.map((group) => (
            <div key={group.label} role="group" aria-label={group.label}>
              <div aria-hidden="true" className="kit-eyebrow import-group-label">
                {group.label}
              </div>
              <div className="flex flex-col gap-px px-2">
                {group.rows.map((summary) => {
                  const key = sessionKey(summary);
                  return (
                    <ImportSessionRow
                      key={key}
                      summary={summary}
                      place={placeOf(summary)}
                      showPlace={!hidePlace}
                      active={key === activeKey}
                      onSelect={onSelect}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {loading ? (
        <>
          <p role="status" className="import-scanning">{scanningLabel(scanning)}</p>
          <SkeletonRows count={hasRows ? 2 : 6} />
        </>
      ) : null}
      {!hasRows && !loading ? empty : null}
    </div>
  );
}
