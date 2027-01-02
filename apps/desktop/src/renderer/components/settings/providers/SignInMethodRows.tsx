/**
 * The ways into one account, as rows: an icon, a name, one line that says what
 * happens, and the way we suggest first with the one filled button. Used by the
 * providers inside OpenCode and by Antigravity, under a sign-in sheet's banner
 * or on a provider's page.
 *
 * A row that cannot work from this screen stays, dimmed, with its reason. The
 * older ways fold under "Other ways to sign in".
 */
import { useId, useState, type ReactNode } from "react";
import { CaretRight } from "@phosphor-icons/react";
import "./signInSheet.css";
import "./signInMethods.css";

export type SignInMethodRow = {
  id: string;
  icon: ReactNode;
  name: ReactNode;
  /** One line: what happens when it is chosen. */
  line: ReactNode;
  /** A short state beside the name ("In use"). */
  tag?: string | null;
  /** The way to suggest: it carries the filled button, with these words. */
  action?: string | null;
  /** Why it is off here. Replaces the line. */
  blocked?: string | null;
  /** Shown but not pressable for a moment (another call runs). */
  disabled?: boolean;
  /** What opens under the row (a key field). A row with one is a disclosure. */
  body?: ReactNode;
  open?: boolean;
  onPick: () => void;
};

function MethodRow({ row }: { row: SignInMethodRow }) {
  const id = useId();
  const blocked = Boolean(row.blocked);
  const disclosure = row.body !== undefined;
  const open = disclosure && row.open === true;
  return (
    <li className="ade-ways-row" data-blocked={blocked ? "true" : undefined} data-open={open ? "true" : undefined} data-lead={row.action ? "true" : undefined}>
      <button
        type="button"
        className="ade-ways-hit"
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-line`}
        // Still focusable: a person on the keyboard hears why it is off.
        aria-disabled={blocked || undefined}
        aria-expanded={disclosure ? open : undefined}
        aria-controls={open ? `${id}-body` : undefined}
        disabled={row.disabled}
        onClick={blocked ? undefined : row.onPick}
      >
        <span className="ade-ways-well" aria-hidden>{row.icon}</span>
        <span className="ade-ways-text">
          <span className="ade-ways-name">
            <span id={`${id}-name`}>{row.name}</span>
            {row.tag ? <span className="ade-ways-tag">{row.tag}</span> : null}
          </span>
          <span className="ade-ways-line" id={`${id}-line`}>{row.blocked ?? row.line}</span>
        </span>
        {blocked ? null : row.action && !open ? (
          <span className="ade-sis-button ade-ways-go" data-primary="true" aria-hidden>{row.action}</span>
        ) : (
          <CaretRight className="ade-ways-caret" size={13} weight="bold" aria-hidden />
        )}
      </button>
      {open ? <div className="ade-ways-body" id={`${id}-body`}>{row.body}</div> : null}
    </li>
  );
}

const MORE_LABEL = "Other ways to sign in";

export function SignInMethodRows({
  label,
  rows,
  more = [],
  moreLabel = MORE_LABEL,
}: {
  /** Names the list; not drawn (the sheet's title already asks the question). */
  label: string;
  rows: readonly SignInMethodRow[];
  /** The older ways, folded. */
  more?: readonly SignInMethodRow[];
  moreLabel?: string;
}) {
  const [showMore, setShowMore] = useState(false);
  const moreId = useId();
  if (rows.length === 0 && more.length === 0) return null;
  return (
    <div className="ade-ways">
      {rows.length > 0 ? (
        <ul className="ade-ways-list" aria-label={label}>
          {rows.map((row) => <MethodRow key={row.id} row={row} />)}
        </ul>
      ) : null}
      {more.length > 0 ? (
        <>
          <button
            type="button"
            className="ade-ways-more"
            aria-expanded={showMore}
            aria-controls={showMore ? moreId : undefined}
            onClick={() => setShowMore((shown) => !shown)}
          >
            <CaretRight size={11} weight="bold" aria-hidden />
            {moreLabel}
          </button>
          {showMore ? (
            <ul className="ade-ways-list" id={moreId} aria-label={moreLabel}>
              {more.map((row) => <MethodRow key={row.id} row={row} />)}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
