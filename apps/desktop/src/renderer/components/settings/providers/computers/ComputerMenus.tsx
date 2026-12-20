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
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { CaretDown, Check, Plus, X } from "@phosphor-icons/react";
import { AnchoredMenu } from "../../../ui/AnchoredMenu";
import { ComputerTile } from "./AccountPlaces";
import { accountsOn, computerLabel, computerRow, gapOf, UNKNOWN_ACCOUNT, type SignInComputer } from "./computerSignInsModel";
import { useProviderComputers, type ProviderComputers } from "./providerComputers";
import "../../machines/machinesPage.css";

/** The enabled items of the menu with this id. */
function menuItems(id: string): HTMLElement[] {
  const menu = document.getElementById(id);
  return menu ? [...menu.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')] : [];
}

/**
 * The keyboard for a computer menu: it opens on the picked item (else the
 * first), the arrows and Home/End move between items, and closing it puts
 * focus back on its button when the focus was in the menu.
 */
function useMenuKeys(open: boolean, anchorRef: RefObject<HTMLButtonElement | null>) {
  const id = useId();
  const wasOpen = useRef(false);
  useEffect(() => {
    if (!open) {
      const focusWasInMenu = document.activeElement == null || document.activeElement === document.body;
      if (wasOpen.current && focusWasInMenu) anchorRef.current?.focus();
      wasOpen.current = false;
      return undefined;
    }
    wasOpen.current = true;
    // The menu is portalled and placed after this render.
    const frame = window.requestAnimationFrame(() => {
      const items = menuItems(id);
      (items.find((item) => item.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [anchorRef, id, open]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = menuItems(id);
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? (at + 1) % items.length
      : event.key === "ArrowUp" ? (at <= 0 ? items.length - 1 : at - 1)
        : event.key === "Home" ? 0
          : event.key === "End" ? items.length - 1
            : -1;
    if (next < 0 || !items.length) return;
    event.preventDefault();
    items[next]?.focus();
  };
  return { id, onKeyDown };
}

/** `held`: the one account it is signed in with now. */
export type ComputerLine = { text: string; tone: "account" | "muted" | "warn"; held?: string };

/** What a computer holds for the provider: the account there, how many, or why there is none. */
function computerLine(computer: SignInComputer, page: ProviderComputers | null, now: number): ComputerLine {
  if (!page?.where) return { text: computer.online ? "Online" : "Offline", tone: "muted" };
  const { where: accounts, signIns } = page;
  const { provider } = accounts;
  if (!computer.online) {
    const row = computerRow(provider, computer, signIns.reads.get(computer.id) ?? { state: "offline" }, signIns.account, signIns.names, now);
    return { text: [row.gap?.label ?? "Offline", row.gap?.detail].filter(Boolean).join(" · "), tone: "muted" };
  }
  const [only, ...more] = accountsOn(accounts, computer.id, { lastKnown: true });
  if (only && more.length) return { text: `${more.length + 1} accounts`, tone: "account" };
  // A sign-in that names nobody: signed in, with an account DAEX can't see.
  if (only) return only.named ? { text: only.title, tone: "account", held: only.title } : { text: UNKNOWN_ACCOUNT, tone: "account" };
  const gap = gapOf(accounts, computer.id);
  if (gap?.kind === "checking") return { text: "Checking…", tone: "muted" };
  if (gap?.kind === "ended") return { text: gap.label, tone: "warn" };
  return { text: gap?.label ?? "Not signed in", tone: "muted" };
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
      className="ade-mpick-item ade-pv-cmenu-item"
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
export function AddAccountMenu({ computers, title, note, lineFor, onPick, label = "Add account" }: {
  /** The computers a sign-in can run on; null or one: the button starts it on the page's computer. */
  computers: readonly SignInComputer[] | null;
  /** The menu's heading, e.g. "Sign in a new account on". */
  title: string;
  note?: ReactNode;
  /** The words under a computer's name, from what it holds there. */
  lineFor?: (line: ComputerLine) => ComputerLine;
  onPick: (computerId: string | null) => void;
  /** "Sign in" while there is no account at all. */
  label?: string;
}) {
  const page = useProviderComputers();
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const keys = useMenuKeys(open, anchorRef);
  const menu = computers != null && computers.length > 1;
  const now = Date.now();
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="kit-btn"
        data-size="sm"
        aria-haspopup={menu ? "menu" : undefined}
        aria-expanded={menu ? open : undefined}
        data-open={(menu && open) || undefined}
        onClick={() => (menu ? setOpen((value) => !value) : onPick(null))}
      >
        <Plus size={11} weight="bold" /> {label}{menu ? <CaretDown size={10} weight="bold" aria-hidden /> : null}
      </button>
      {menu ? (
        <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-end" role="menu" aria-label={title} className="ade-mpick-menu ade-pv-cmenu" id={keys.id} onKeyDown={keys.onKeyDown}>
          <MenuHead title={title}>{note}</MenuHead>
          {computers.map((computer) => {
            const base = computerLine(computer, page, now);
            return (
              <ComputerMenuItem
                key={computer.id}
                role="menuitem"
                computer={computer}
                line={lineFor ? lineFor(base) : base}
                // Offline, or nothing in this window reaches it.
                disabled={!computer.online || (computer.kind !== "this" && page != null && !page.signIns.reach(computer.id))}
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
export function DetailsComputerMenu({ computers, picked, onPick }: {
  computers: readonly SignInComputer[];
  picked: SignInComputer;
  onPick: (computerId: string) => void;
}) {
  const page = useProviderComputers();
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const keys = useMenuKeys(open, anchorRef);
  const now = Date.now();
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="ade-mpick-trigger ade-pv-details-pick"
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
      <AnchoredMenu open={open} anchorRef={anchorRef} onClose={() => setOpen(false)} placement="bottom-start" role="menu" aria-label="Show details on" className="ade-mpick-menu ade-pv-cmenu" id={keys.id} onKeyDown={keys.onKeyDown}>
        {computers.map((computer) => (
          <ComputerMenuItem
            key={computer.id}
            role="menuitemradio"
            computer={computer}
            line={computerLine(computer, page, now)}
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
