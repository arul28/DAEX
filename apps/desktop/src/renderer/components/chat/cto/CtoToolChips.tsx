import React, { useMemo, useState } from "react";
import {
  Alarm,
  Bell,
  BellSlash,
  CalendarX,
  CaretDown,
  CaretRight,
  CheckCircle,
  Circle,
  PauseCircle,
  PlayCircle,
  Warning,
  type Icon,
} from "@phosphor-icons/react";
import { pluralCount } from "../../../../shared/formatting";
import type { CtoChipKind, CtoToolChip, CtoTrackedChatInfo } from "./ctoToolWords";
import { groupCtoChips } from "./ctoTurnChips";
import { CtoRemoteTaskRow } from "./CtoSpawnRows";
import "./ctoChat.css";

const CHIP_ICON: Record<CtoChipKind, Icon> = {
  scheduled: Alarm,
  cancelled: CalendarX,
  paused: PauseCircle,
  resumed: PlayCircle,
  waiting: Bell,
  wait_stopped: BellSlash,
  tracking: Circle,
  done: CheckCircle,
  started: PlayCircle,
};

/**
 * The CTO's state changes, as quiet chips in its thread: "Scheduled · Daily
 * check-in", "Tracking · Ship the release notes". One line each,
 * the full text in the tooltip; a row of them wraps only between whole chips.
 * They stand in for the tool rows the CTO thread does not draw; a call that is
 * still running draws nothing here (the working line names it).
 * `deriveCtoTurnChips` picks the row: a turn's chips share one.
 */
export const CtoToolChips = React.memo(function CtoToolChips({
  chips: all,
  trackedBySessionId,
}: {
  chips: readonly CtoToolChip[];
  /** Same-turn `trackWork` metadata keyed by chat session id (for remote/cloud spawns). */
  trackedBySessionId?: ReadonlyMap<string, CtoTrackedChatInfo>;
}) {
  // A chat started on another machine draws the same row a local spawn does;
  // a spawn that failed stays a chip ("Couldn't start").
  const started = all.flatMap((chip) => (chip.remote ? [{ id: chip.id, title: chip.text, remote: chip.remote }] : []));
  const chips = all.filter((chip) => !chip.remote);
  return (
    <>
      {started.length ? (
        <div className="ade-cto-spawns">
          {started.map((spawn) => (
            <CtoRemoteTaskRow
              key={spawn.id}
              title={spawn.title}
              remote={spawn.remote}
              tracked={spawn.remote.sessionId ? trackedBySessionId?.get(spawn.remote.sessionId) ?? null : null}
            />
          ))}
        </div>
      ) : null}
      {chips.length ? <CtoChipRow chips={chips} /> : null}
    </>
  );
});

function CtoChipRow({ chips }: { chips: readonly CtoToolChip[] }) {
  const items = useMemo(() => groupCtoChips(chips), [chips]);
  return (
    <div className="ade-cto-chips" data-testid="cto-tool-chips">
      {items.map((item, index) => ("group" in item
        ? <CtoChipGroup key={item.group} kind={item.group} chips={item.chips} />
        // Two calls of one turn can share an entry id when the provider sends none.
        : <CtoChip key={`${item.id}:${index}`} chip={item} />))}
    </div>
  );
}

function CtoChip({ chip }: { chip: CtoToolChip }) {
  const Glyph = chip.failed ? Warning : CHIP_ICON[chip.kind];
  return (
    <span
      className="ade-cto-chip"
      data-failed={chip.failed ? "true" : undefined}
      data-kind={chip.kind}
      data-has-detail={chip.detail ? "true" : undefined}
      title={chip.tooltip ?? undefined}
    >
      <Glyph size={11} weight={chip.kind === "done" && !chip.failed ? "fill" : "regular"} className="ade-cto-chip-icon" aria-hidden />
      <span className="ade-cto-chip-verb">{chip.verb}</span>
      {chip.text ? (
        <>
          <span className="ade-cto-chip-sep" aria-hidden>·</span>
          <span className="ade-cto-chip-text">{chip.text}</span>
        </>
      ) : null}
      {chip.detail ? (
        <>
          <span className="ade-cto-chip-sep" aria-hidden>—</span>
          <span className="ade-cto-chip-detail">{chip.detail}</span>
        </>
      ) : null}
    </span>
  );
}

/** "Cancelled 2 schedules": one chip that names them on hover and to a screen reader, and opens to list them. */
function CtoChipGroup({ kind, chips }: { kind: "cancelled" | "wait_stopped"; chips: readonly CtoToolChip[] }) {
  const [open, setOpen] = useState(false);
  const Glyph = CHIP_ICON[kind];
  const Caret = open ? CaretDown : CaretRight;
  const label = kind === "cancelled"
    ? `Cancelled ${pluralCount(chips.length, "schedule")}`
    : `Stopped waiting for ${pluralCount(chips.length, "event")}`;
  const names = chips.flatMap((chip) => (chip.text ? [chip.text] : []));
  return (
    <button
      type="button"
      className="ade-cto-chip"
      data-has-detail={open ? "true" : undefined}
      data-kind={kind}
      aria-expanded={open}
      aria-label={names.length ? `${label}: ${names.join(", ")}` : label}
      title={[label, ...names].join("\n")}
      onClick={() => setOpen((value) => !value)}
    >
      <Glyph size={11} className="ade-cto-chip-icon" aria-hidden />
      <span className="ade-cto-chip-verb">{open && names.length ? chips[0]?.verb : label}</span>
      {open && names.length ? (
        <>
          <span className="ade-cto-chip-sep" aria-hidden>·</span>
          <span className="ade-cto-chip-text">{names.join(", ")}</span>
        </>
      ) : null}
      <Caret size={9} className="ade-cto-chip-caret" aria-hidden />
    </button>
  );
}

/**
 * ADE gave the CTO a fresh provider thread: notes, open work and the recent
 * conversation carried over. A hairline, not a card: nothing to act on.
 */
export function CtoFreshContextDivider({ message }: { message: string | null | undefined }) {
  return (
    <div className="ade-cto-fresh" role="separator" aria-label="Fresh context" title={message?.trim() || undefined} data-testid="cto-fresh-context">
      <span className="ade-cto-fresh-rule" />
      <span className="ade-cto-fresh-label">Fresh context</span>
      <span className="ade-cto-fresh-rule" />
    </div>
  );
}
