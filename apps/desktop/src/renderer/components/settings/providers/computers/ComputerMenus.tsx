/**
 * The two computer menus of a provider's page, and the sign-in they open:
 *
 * - "Add account ▾" in the Accounts box: which computer a new sign-in runs on.
 * - The drawer under the Accounts box's header that runs that sign-in, for a
 *   provider whose sign-in is a form of its own (Antigravity, Cursor, Qwen).
 * - "Details on [computer ▾]": which computer the details under the accounts
 *   are about (`?on=`).
 *
 * Each item is the computer's face (with an online dot), its name, and what it
 * holds for the provider there, from the page's one read of every computer
 * (`useComputerSignIns`): nothing here reads on its own.
 */
import { useRef, useState, type ReactNode } from "react";
import { CaretDown, Check, Plus, X } from "@phosphor-icons/react";
import type { ProviderLoginProvider } from "../../../../../shared/types/providerLogins";
import { AnchoredMenu } from "../../../ui/AnchoredMenu";
import { ComputerTile } from "./AccountPlaces";
import { computerLabel, computerRow, UNKNOWN_ACCOUNT, type ProviderAccounts, type SignInComputer } from "./computerSignInsModel";
import type { ComputerSignIns } from "./useComputerSignIns";
import "../../machines/machinesPage.css";

/** `held`: the one account it is signed in with now. */
export type ComputerLine = { text: string; tone: "account" | "muted" | "warn"; held?: string };

/** What a computer holds for the provider: the account there, how many, or why there is none. */
export function computerLine(
  provider: ProviderLoginProvider | null,
  computer: SignInComputer,
  accounts: ProviderAccounts | null,
  signIns: ComputerSignIns | null,
  now: number,
): ComputerLine {
  if (provider && accounts && signIns) {
    const named = accounts.accounts.filter((account) => account.kind !== "key"
      && account.places.some((place) => place.computer.id === computer.id && (computer.online || place.lastKnown)));
    if (!computer.online) {
      const row = computerRow(provider, computer, signIns.reads.get(computer.id) ?? { state: "offline" }, signIns.account, signIns.names, now);
      return { text: [row.gap?.label ?? "Offline", row.gap?.detail].filter(Boolean).join(" · "), tone: "muted" };
    }
    // A sign-in that names nobody: signed in, with an account DAEX can't see.
    if (named.length === 1) return named[0]!.named ? { text: named[0]!.title, tone: "account", held: named[0]!.title } : { text: UNKNOWN_ACCOUNT, tone: "account" };
    if (named.length > 1) return { text: `${named.length} accounts`, tone: "account" };
    const gap = accounts.gaps.find((entry) => entry.computers.some((held) => held.computer.id === computer.id));
    if (gap?.kind === "checking") return { text: "Checking…", tone: "muted" };
    if (gap?.kind === "ended") return { text: gap.label, tone: "warn" };
    return { text: gap?.label ?? "Not signed in", tone: "muted" };
  }
  return { text: computer.online ? "Online" : "Offline", tone: "muted" };
}

/** A computer's face with its online dot (DAEX Cloud has none). */
export function ComputerFace({ computer, size }: { computer: SignInComputer; size: number }) {
  return (
    <span className="ade-pv-cface">
      <ComputerTile computer={computer} size={size} />
      {computer.kind === "cloud" ? null : <i className="ade-pv-cdot" data-on={computer.online || undefined} aria-hidden />}
    </span>
  );
}

function ComputerMenuItem({ computer, line, picked = false, disabled = false, role, onClick }: {
  computer: SignInComputer;
  line: ComputerLine;
  picked?: boolean;
  disabled?: boolean;
  role: "menuitem" | "menuitemradio";
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={role === "menuitemradio" ? picked : undefined}
      disabled={disabled}
      className="ade-pv-cmenu-item"
      onClick={onClick}
    >
      <ComputerFace computer={computer} size={26} />
      <span className="ade-pv-cmenu-text">
        <span className="ade-pv-cmenu-name" data-ph-mask="">{computerLabel(computer)}</span>
        <span className="ade-pv-cmenu-line" data-tone={line.tone} data-ph-mask="">{line.text}</span>
      </span>
      {picked ? <Check size={12} weight="bold" aria-hidden /> : <span aria-hidden />}
    </button>
  );
}

function MenuHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="ade-pv-cmenu-head">
      <b>{title}</b>
      {children ? <span>{children}</span> : null}
    </div>
  );
}

/**
 * "Add account": with several computers, a menu of them (offline ones can't
 * start a sign-in); with one, the button signs in on it.
 */
export function AddAccountMenu({ provider, computers, accounts, signIns, title, note, lineFor, onPick, label = "Add account", className = "kit-btn", busy = false }: {
  provider: ProviderLoginProvider | null;
  /** The computers a sign-in can run on; null or one: the button starts it on the page's computer. */
  computers: readonly SignInComputer[] | null;
  accounts: ProviderAccounts | null;
  signIns: ComputerSignIns | null;
  /** The menu's heading, e.g. "Sign in a new account on". */
  title: string;
  note?: ReactNode;
  /** The words under a computer's name; default: what it holds there. */
  lineFor?: (computer: SignInComputer, line: ComputerLine) => ComputerLine;
  onPick: (computerId: string | null) => void;
  /** "Sign in" while there is no account at all. */
  label?: string;
  className?: string;
  busy?: boolean;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const menu = computers != null && computers.length > 1;
  const now = Date.now();
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={className}
        data-size="sm"
        disabled={busy}
        aria-haspopup={menu ? "menu" : undefined}
        aria-expanded={menu ? open : undefined}
        data-open={(menu && open) || undefined}
        onClick={() => (menu ? setOpen((value) => !value) : onPick(null))}
      >
        <Plus size={11} weight="bold" /> {label}{menu ? <CaretDown size={10} weight="bold" aria-hidden /> : null}
      </button>
      {menu ? (
        <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-end" role="menu" aria-label={title} className="ade-mpick-menu ade-pv-cmenu">
          <MenuHead title={title}>{note}</MenuHead>
          {computers.map((computer) => {
            const base = computerLine(provider, computer, accounts, signIns, now);
            return (
              <ComputerMenuItem
                key={computer.id}
                role="menuitem"
                computer={computer}
                line={lineFor ? lineFor(computer, base) : base}
                // Offline, or nothing in this window reaches it.
                disabled={!computer.online || (computer.kind !== "this" && signIns != null && !signIns.reach(computer.id))}
                onClick={() => {
                  setOpen(false);
                  onPick(computer.id);
                }}
              />
            );
          })}
        </AnchoredMenu>
      ) : null}
    </>
  );
}

/** "Details on [windows ▾]": the computer the details are about. */
export function DetailsComputerMenu({ provider, computers, accounts, signIns, picked, onPick }: {
  provider: ProviderLoginProvider | null;
  computers: readonly SignInComputer[];
  accounts: ProviderAccounts | null;
  signIns: ComputerSignIns | null;
  picked: SignInComputer;
  onPick: (computerId: string) => void;
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const now = Date.now();
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="ade-pv-details-pick"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Details on ${computerLabel(picked)}: choose a computer`}
        data-open={open || undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <ComputerFace computer={picked} size={20} />
        <span data-ph-mask="">{computerLabel(picked)}</span>
        <CaretDown size={11} weight="bold" aria-hidden />
      </button>
      <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-start" role="menu" aria-label="Show details on" className="ade-mpick-menu ade-pv-cmenu">
        {computers.map((computer) => (
          <ComputerMenuItem
            key={computer.id}
            role="menuitemradio"
            computer={computer}
            line={computerLine(provider, computer, accounts, signIns, now)}
            picked={computer.id === picked.id}
            onClick={() => {
              setOpen(false);
              if (computer.id !== picked.id) onPick(computer.id);
            }}
          />
        ))}
      </AnchoredMenu>
    </>
  );
}

/**
 * A sign-in for a new account on one computer, opened from "Add account":
 * under the Accounts box's header, so the account it adds shows up right
 * below it. `children` is the provider's own sign-in, run on that computer.
 */
export function ComputerSignInDrawer({ computer, providerLabel, onClose, onBodyClick, footer = null, children }: {
  computer: SignInComputer;
  providerLabel: string;
  onClose: () => void;
  /** Any click in the sign-in (its "Use it on" choice is sent again then). */
  onBodyClick?: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const where = computerLabel(computer);
  return (
    <div className="ade-pv-addon" role="region" aria-label={`Sign in to ${providerLabel} on ${where}`}>
      <div className="ade-pv-addon-head">
        <ComputerFace computer={computer} size={22} />
        <span className="ade-pv-addon-title">
          Sign in to {providerLabel} on <b data-ph-mask="">{where}</b>
        </span>
        <button type="button" className="kit-icon-btn" aria-label="Close" title="Close" onClick={onClose}>
          <X size={12} weight="bold" />
        </button>
      </div>
      <div className="ade-pv-addon-body" onClickCapture={onBodyClick}>{children}</div>
      {footer ? <div className="ade-pv-addon-foot">{footer}</div> : null}
    </div>
  );
}
