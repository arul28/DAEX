/** What the prompt box opens: its two menus and the sign-in popup. Loaded on first touch, never with the page. */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, LoaderCircle, X } from "lucide-react";
import twilight from "../../../../desktop/src/renderer/components/onboarding/twilight.webp";
import { isEmbeddedInAppBrowser } from "../../../../desktop/src/renderer/webclient/account/inAppBrowser";
import { BRAND } from "../../../../desktop/src/shared/brand";
import type { SitePromptComputer, SitePromptSignIn } from "../../../../desktop/src/shared/sitePrompt";
import { FREE_PLAN } from "../../lib/cloudPricing";
import { cn } from "../../lib/cn";
import { ALL_PLAN_MODELS } from "../../lib/freeModels";
import { pricingViewFor } from "../../lib/pricingView";
import type { SiteOffer } from "../../lib/siteOffer";
import { AppleMark, GithubMark } from "../home/marks";
import { COMPUTERS, ModelMark } from "./HeroPrompt";

/* ───────────────────────── Menus ───────────────────────── */

const EDGE = 12;

/** A small menu under its button; above it, or scrolling, when the window has no room. */
function Menu({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current;
    const button = menu?.parentElement;
    if (!menu || !button) return;
    const at = button.getBoundingClientRect();
    const nav = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dx-nav-h")) || 72;
    const below = window.innerHeight - at.bottom - EDGE;
    const above = at.top - nav - EDGE;
    const up = menu.offsetHeight > below && above > below;
    menu.style.maxHeight = `${Math.max(140, up ? above : below)}px`;
    menu.style[up ? "bottom" : "top"] = "calc(100% + 6px)";
    menu.style.left = `${Math.min(0, document.documentElement.clientWidth - EDGE - at.left - menu.offsetWidth)}px`;
    (menu.querySelector<HTMLElement>("[aria-checked=true]") ?? menu.querySelector("button"))?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={label}
      onKeyDown={(event) => {
        const items = Array.from(event.currentTarget.querySelectorAll("button"));
        const now = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = { ArrowDown: (now + 1) % items.length, ArrowUp: (now - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        items[next]?.focus();
      }}
      className="dx-pop absolute z-30 w-[272px] overflow-y-auto overscroll-contain rounded-2xl bg-[#14112a] p-1.5 shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_24px_60px_rgba(0,0,0,0.6)]"
    >
      {children}
    </div>
  );
}

function Choice({ icon, name, note, on, onPick }: { icon: ReactNode; name: string; note?: string | null; on: boolean; onPick: () => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={on} onClick={onPick} className="flex min-h-10 w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13.5px] text-white hover:bg-white/10 focus-visible:!outline-offset-[-2px]">
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block">{name}</span>
        {note && <span className="block text-[12px] text-white/60">{note}</span>}
      </span>
      {on && <Check aria-hidden className="h-4 w-4 text-[color:var(--dx-lilac)]" />}
    </button>
  );
}

export function ModelMenu({ picked, onPick }: { picked: string; onPick: (id: string) => void }) {
  return (
    <Menu label="Model">
      {ALL_PLAN_MODELS.map((model) => <Choice key={model.id} icon={<ModelMark model={model} />} name={model.name} on={model.id === picked} onPick={() => onPick(model.id)} />)}
    </Menu>
  );
}

/** What the computer costs a new account, only as far as the account server's answer says so. */
function computerNote(id: SitePromptComputer, offer: SiteOffer): string | null {
  if (!offer.v3) return null;
  if (id === "linux") return offer.freeSmallMilli === 0 ? "Free" : offer.ads ? "Free with ads" : null;
  const view = pricingViewFor(offer, false);
  const mac = view.machines.find((machine) => machine.kind === "mac");
  return mac ? `${view.timeOn(FREE_PLAN.hours, mac)} free minutes a month` : null;
}

export function ComputerMenu({ picked, offer, onPick }: { picked: SitePromptComputer; offer: SiteOffer; onPick: (id: SitePromptComputer) => void }) {
  return (
    <Menu label="Computer">
      {(["linux", "mac"] as const).map((id) => <Choice key={id} icon={COMPUTERS[id].icon} name={COMPUTERS[id].name} note={computerNote(id, offer)} on={id === picked} onPick={() => onPick(id)} />)}
    </Menu>
  );
}

/* ───────────────────────── Sign-in ───────────────────────── */

/** Google asks for its four-colour mark on a sign-in button. */
function GoogleMark() {
  return (
    <svg width="17" height="17" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  );
}

/** The same ways in the same order as DAEX Web's own card (`ClerkSignInPanel.tsx`): GitHub first, email as a link. */
const WAYS: { id: Exclude<SitePromptSignIn, "email">; name: string; icon: ReactNode }[] = [
  { id: "github", name: "GitHub", icon: <GithubMark className="h-[18px] w-[18px]" /> },
  { id: "apple", name: "Apple", icon: <AppleMark className="h-[17px] w-[17px]" /> },
  { id: "google", name: "Google", icon: <GoogleMark /> },
];

/** The sign-in over the page. The prompt stays in the box behind it. */
export function SignInDialog({ free, leaving, onClose, onPick }: { free: boolean; leaving: string | null; onClose: (forced?: boolean) => void; onPick: (way: SitePromptSignIn) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  /** The press began on the backdrop: dragging out of the card does not close it. */
  const outside = useRef(false);
  // Google refuses to sign anyone in inside another app's browser.
  const noGoogle = isEmbeddedInAppBrowser();

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    // The title, not a button: an Enter still held from the box must not pick a sign-in.
    title.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = overflow; };
  }, []);

  const spinner = <LoaderCircle aria-hidden className="h-[17px] w-[17px] motion-safe:animate-spin" />;
  const link = "focus-ring rounded underline underline-offset-2 hover:text-white";
  return createPortal(
    <dialog
      ref={ref}
      aria-labelledby="hero-sign-in"
      data-ade-analytics-quiet
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      // A browser may close it by itself on a second Escape.
      onClose={() => onClose(true)}
      onPointerDown={(event) => { outside.current = event.target === ref.current; }}
      onClick={(event) => { if (outside.current && event.target === ref.current) onClose(); }}
      className="dx-pop m-auto max-h-[calc(100dvh-24px)] w-[min(420px,calc(100vw-32px))] overflow-y-auto overscroll-contain rounded-[28px] bg-[#100c26] p-0 font-sans text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_0_0_1px_rgba(201,184,255,0.26),0_40px_120px_rgba(4,2,14,0.85),0_0_90px_-10px_rgba(124,92,255,0.55)] outline-none backdrop:bg-[#07061a]/55 backdrop:backdrop-blur-[6px]"
    >
      <div className="relative">
        {/* The sky DAEX opens on, fading into the card. */}
        <div
          aria-hidden
          className="absolute inset-x-0 top-0 h-[250px] bg-cover bg-[position:center_82%] [mask-image:linear-gradient(#000_45%,transparent)]"
          style={{ backgroundImage: `url(${twilight})` }}
        />
        <div aria-hidden className="absolute inset-0 bg-[radial-gradient(70%_38%_at_50%_24%,rgba(16,12,38,0.5),transparent),radial-gradient(90%_50%_at_50%_112%,rgba(109,74,255,0.3),transparent)]" />
        <div className="relative px-7 pb-6 pt-11 text-center max-[380px]:px-5">
          <img src="/logo.png" alt={BRAND.NAME} className="mx-auto h-[58px] w-auto [filter:drop-shadow(0_0_22px_rgba(201,184,255,0.75))]" />
          <h2 ref={title} tabIndex={-1} id="hero-sign-in" className="mt-5 text-[28px] font-semibold leading-tight tracking-[-0.035em] outline-none [text-shadow:0_2px_18px_rgba(7,6,26,0.9)]">Let’s build it</h2>
          <p className="mt-1.5 text-[14.5px] text-white/85 [text-shadow:0_1px_12px_rgba(7,6,26,0.95)]">
            {free ? "Sign in and your agent starts. It’s free." : `Sign in to ${BRAND.NAME} to start.`}
          </p>
          <div className="mt-7 grid gap-2.5">
            {WAYS.map((way) => (
              <button
                key={way.id}
                type="button"
                disabled={leaving !== null || (noGoogle && way.id === "google")}
                aria-describedby={noGoogle && way.id === "google" ? "hero-no-google" : undefined}
                onClick={() => onPick(way.id)}
                className={cn(
                  "focus-ring flex h-[48px] items-center justify-center gap-2.5 rounded-[14px] text-[15px] font-semibold transition-[filter,background-color,opacity] disabled:cursor-default",
                  way.id === "github"
                    ? "bg-[linear-gradient(175deg,#7958ff,#6d4aff_50%,#5937e3)] shadow-[inset_0_1px_0_rgba(255,255,255,0.35),0_12px_30px_-10px_rgba(109,74,255,0.9)] enabled:hover:brightness-110"
                    : "bg-white/[0.08] shadow-[inset_0_1px_0_rgba(255,255,255,0.1),inset_0_0_0_1px_rgba(201,184,255,0.16)] enabled:hover:bg-white/[0.14]",
                  leaving !== way.id && "disabled:opacity-50",
                )}
              >
                {leaving === way.id ? spinner : way.icon}
                Continue with {way.name}
              </button>
            ))}
          </div>
          {noGoogle && <p id="hero-no-google" className="mt-3 text-[12.5px] leading-snug text-white/70">Google doesn’t work in this app’s browser. Use GitHub, Apple or email.</p>}
          <button
            type="button"
            disabled={leaving !== null}
            onClick={() => onPick("email")}
            className="focus-ring mx-auto mt-2.5 flex h-10 items-center justify-center gap-2 rounded-lg px-3 text-[13.5px] font-medium text-white/80 hover:text-white disabled:opacity-60"
          >
            {leaving === "email" && spinner} Use email instead
          </button>
          <p className="mt-2 text-[12px] text-white/65">
            By continuing, you agree to {BRAND.NAME}’s <a href="/terms" target="_blank" rel="noreferrer" className={link}>Terms</a> and <a href="/privacy" target="_blank" rel="noreferrer" className={link}>Privacy Policy</a>.
          </p>
        </div>
        {/* Last, so the sign-in comes first for the keyboard. */}
        <button type="button" aria-label="Close" disabled={leaving !== null} onClick={() => onClose()} className="focus-ring absolute right-4 top-4 grid h-9 w-9 place-items-center rounded-full bg-black/30 text-white/85 hover:bg-black/50 hover:text-white disabled:opacity-50">
          <X aria-hidden className="h-4 w-4" />
        </button>
      </div>
    </dialog>,
    document.body,
  );
}
