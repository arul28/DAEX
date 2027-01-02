import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, ChevronDown, FolderPlus, LoaderCircle } from "lucide-react";
import { ADE_FREE_DEFAULT_MODEL_IDS, adeFreeModelById } from "../../../../desktop/src/shared/adeFreeModels";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { SITE_PROMPT_MAX_CHARS, type SitePromptComputer, type SitePromptSignIn } from "../../../../desktop/src/shared/sitePrompt";
import { cn } from "../../lib/cn";
import { ALL_PLAN_MODELS, type SiteFreeModel } from "../../lib/freeModels";
import { homeBoxGroup, PRERENDERING } from "../../lib/homeBox";
import { cancelHomePromptHandOff, homePromptDraft, keepHomePromptDraft, openWebAppWithPrompt, signedInOnWebApp } from "../../lib/homePrompt";
import type { MarketingPromptScreen, MarketingPromptStep } from "../../lib/marketingAnalytics";
import { captureMarketingPromptBox, captureMarketingPromptExposure } from "../../lib/marketingAnalyticsBrowser";
import { useSiteOffer } from "../../lib/siteOffer";
import { CloudMark } from "../cloud/CloudMark";
import { AppleMark, LinuxMark } from "../home/marks";
import { providerById, ProviderMark } from "../home/providers";

const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** What each page's box starts on, until the visitor picks for themselves. */
const PAGES: Record<MarketingPromptScreen, { computer: SitePromptComputer; placeholder: string }> = {
  home: { computer: "linux", placeholder: "Describe your idea…" },
  product_free: { computer: "linux", placeholder: "Describe your idea…" },
  product_cloud: { computer: "linux", placeholder: "Describe your idea…" },
  product_ios_apps: { computer: "mac", placeholder: "Describe your iPhone app…" },
};

/** The model a new chat starts on: DAEX's own first choice that is on the free list. */
const DEFAULT_MODEL: SiteFreeModel =
  ADE_FREE_DEFAULT_MODEL_IDS.map((id) => ALL_PLAN_MODELS.find((model) => model.id === adeFreeModelById(id)?.alias)).find(Boolean) ?? ALL_PLAN_MODELS[0]!;

/** The box grows with the prompt to this height, then scrolls. */
const MAX_HEIGHT = 260;
/** On a slow network, go straight to DAEX Web's own sign-in rather than wait longer for the popup. */
const POPUP_WAIT_MS = 4_000;
/** The page is still here this long after the hand-off: let the visitor press again. */
const LEAVE_WAIT_MS = 12_000;

type Parts = typeof import("./HeroPromptParts");
let parts: Parts | null = null;
let loading: Promise<Parts | null> | null = null;

/** The menus and the popup, fetched when the visitor first touches the box. Null when that fails. */
function loadParts(): Promise<Parts | null> {
  loading ??= import("./HeroPromptParts").then(
    (loaded) => (parts = loaded),
    () => (loading = null),
  );
  return loading;
}

export function ModelMark({ model }: { model: SiteFreeModel }) {
  return <span aria-hidden className="shrink-0"><ProviderMark provider={providerById(model.logo)} className="h-4 w-4" /></span>;
}

export const COMPUTERS: Record<SitePromptComputer, { name: string; icon: ReactNode }> = {
  linux: { name: "Linux", icon: <LinuxMark className="h-[15px] w-[15px]" /> },
  mac: { name: "Mac", icon: <AppleMark className="h-[15px] w-[15px]" /> },
};

function Picker({ label, open, onOpen, face, children }: { label: string; open: boolean; onOpen: (open: boolean) => void; face: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) onOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, onOpen]);
  return (
    <div
      ref={ref}
      className="relative min-w-0"
      onBlur={(event) => { if (open && event.relatedTarget && !ref.current?.contains(event.relatedTarget)) onOpen(false); }}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        event.stopPropagation();
        onOpen(false);
        ref.current?.querySelector("button")?.focus();
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => onOpen(!open)}
        className="inline-flex h-9 max-w-full items-center gap-2 whitespace-nowrap rounded-lg px-2 text-[13.5px] font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white"
      >
        {face}<ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 text-white/55" />
      </button>
      {open && children}
    </div>
  );
}

/**
 * DAEX's own new-chat box, on the site. Nothing runs before the sign-in: the
 * prompt and picks wait in this browser (`homePrompt.ts`) and open DAEX Web
 * with the sign-in the visitor chose.
 */
function HeroPrompt({ screen }: { screen: MarketingPromptScreen }) {
  const page = PAGES[screen];
  const offer = useSiteOffer();
  const box = useRef<HTMLTextAreaElement>(null);
  const send = useRef<HTMLButtonElement>(null);
  const typed = useRef(false);
  /** A press is on its way, or the popup is up: React's state is a frame late for a second press. */
  const busy = useRef(false);
  const popup = useRef(false);
  const [ready, setReady] = useState(false);
  const [length, setLength] = useState(0);
  const [modelPick, setModelPick] = useState<string | null>(null);
  const [computerPick, setComputerPick] = useState<SitePromptComputer | null>(null);
  const [menu, setMenu] = useState<"model" | "computer" | null>(null);
  const [loaded, setLoaded] = useState<Parts | null>(parts);
  const [signingIn, setSigningIn] = useState(false);
  const [leaving, setLeaving] = useState<SitePromptSignIn | "direct" | null>(null);

  // DAEX Free Models and the free Linux run only where the account server says ads do. Until it
  // answers, or without an answer: no picker, no claim, and DAEX Web starts on its own choices.
  const freeHere = offer.v3 && offer.ads !== null;
  const macOpen = offer.v3 && offer.mac;
  const picked = ALL_PLAN_MODELS.find((entry) => entry.id === modelPick);
  const model = picked ?? DEFAULT_MODEL;
  const wanted = computerPick ?? page.computer;
  const computer = !offer.v3 ? null : wanted === "mac" && !macOpen ? "linux" : wanted;
  // Without an answer a Mac is still asked for, as on /ios-apps: DAEX Web says so if this account has none.
  const toOpen = computer ?? (wanted === "mac" ? "mac" : null);
  const over = length - SITE_PROMPT_MAX_CHARS;

  const showPopup = useCallback((open: boolean) => {
    popup.current = open;
    setSigningIn(open);
  }, []);

  const fit = useCallback(() => {
    const node = box.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, MAX_HEIGHT)}px`;
    node.style.overflowY = node.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
  }, []);

  // React never holds the words, so what was typed before the page woke up stays.
  useBrowserLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const draft = homePromptDraft();
    if (node.value) keepHomePromptDraft({ prompt: node.value });
    else node.value = draft.prompt;
    setLength(node.value.trim().length);
    setModelPick(draft.model);
    setComputerPick(draft.computer);
    setReady(true);
    if (node.value) fit();
  }, [fit]);

  useEffect(() => {
    // Back from the page cache: the popup belongs to the visit that left.
    const back = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      busy.current = false;
      setLeaving(null);
      showPopup(false);
    };
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, [showPopup]);

  // Another page of this site: a hand-off that never left must not take the draft with it later.
  useEffect(() => cancelHomePromptHandOff, []);

  // After the popup is gone: while it is open, nothing behind it can take the focus.
  useEffect(() => {
    if (signingIn) return () => send.current?.focus({ preventScroll: true });
  }, [signingIn]);

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => { cancelHomePromptHandOff(); busy.current = false; setLeaving(null); }, LEAVE_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  const track = (action: MarketingPromptStep["action"], over: Partial<MarketingPromptStep> = {}) =>
    captureMarketingPromptBox({
      action,
      model: freeHere ? model.id : "none",
      computer: computer ?? "none",
      promptLength: box.current?.value.trim().length ?? 0,
      ...over,
    }, screen);

  const warm = () => void loadParts().then((next) => next && setLoaded(next));
  const openMenu = (which: "model" | "computer") => (open: boolean) => {
    if (open) warm();
    setMenu(open ? which : null);
  };

  const leave = (signIn: SitePromptSignIn | null, method: NonNullable<MarketingPromptStep["signIn"]>) => {
    busy.current = true;
    setLeaving(signIn ?? "direct");
    // No model for the page's own default: DAEX Web starts on its own first choice.
    if (openWebAppWithPrompt({ prompt: box.current?.value ?? "", model: freeHere && picked ? picked.id : null, computer: toOpen, signIn })) {
      track("handed_off", { signIn: method });
      return;
    }
    busy.current = false;
    setLeaving(null);
    showPopup(false);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy.current || popup.current) return;
    if (length === 0 || over > 0) return box.current?.focus();
    busy.current = true;
    setMenu(null);
    track("submitted");
    if (signedInOnWebApp()) return leave(null, "signed_in");
    setLeaving("direct");
    const next = await Promise.race([loadParts(), new Promise<null>((resolve) => window.setTimeout(() => resolve(null), POPUP_WAIT_MS))]);
    // The visitor moved to another page while the popup loaded.
    if (!box.current) return;
    if (!next || typeof HTMLDialogElement === "undefined") return leave(null, "web_card");
    showPopup(true);
    busy.current = false;
    setLeaving(null);
    setLoaded(next);
    track("sign_in_seen");
  };

  return (
    <form onSubmit={submit} onFocus={warm} data-ade-analytics-quiet className="relative z-10 w-full max-w-[680px] text-left">
      <div className="relative z-10 rounded-[24px] bg-[#15122b]/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(201,184,255,0.3),0_24px_64px_-24px_rgba(4,2,14,0.9)] backdrop-blur-xl has-[textarea:focus]:shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_2px_rgba(160,130,255,0.95),0_24px_70px_-20px_rgba(124,92,255,0.7)]">
        {/* No name: a form sent before the page wakes up must not put the words in the address. */}
        <textarea
          ref={box}
          defaultValue=""
          rows={2}
          autoComplete="off"
          aria-label={page.placeholder.replace("…", "")}
          aria-invalid={over > 0}
          aria-describedby={over > 0 ? "hero-prompt-limit" : undefined}
          placeholder={page.placeholder}
          onChange={(event) => {
            const value = event.target.value;
            setLength(value.trim().length);
            keepHomePromptDraft({ prompt: value });
            fit();
            if (!typed.current && value.trim()) {
              typed.current = true;
              track("started");
            }
          }}
          onKeyDown={(event) => {
            // 229: the Enter that only confirms a word in an input method (Safari sends it after the composition ends).
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            // A touch keyboard has no Shift+Enter, so its Enter is a new line.
            if (window.matchMedia("(hover: none) and (pointer: coarse)").matches) return;
            event.preventDefault();
            if (!event.repeat) void submit();
          }}
          className="block min-h-[68px] w-full resize-none bg-transparent px-5 pt-4 text-[16px] leading-relaxed text-white !outline-none placeholder:text-white/60"
        />
        <div className="flex items-center justify-between gap-3 px-3 pb-3">
          {freeHere ? (
            <Picker label={`Model: ${model.name}`} open={menu === "model"} onOpen={openMenu("model")} face={<><ModelMark model={model} /><span className="truncate">{model.name}</span></>}>
              {loaded && (
                <loaded.ModelMenu
                  picked={model.id}
                  onPick={(id) => { setModelPick(id); keepHomePromptDraft({ model: id }); track("model_chosen", { model: id }); openMenu("model")(false); }}
                />
              )}
            </Picker>
          ) : <span />}
          <div className="flex shrink-0 items-center">
            <span id="hero-prompt-limit" role="status" className={cn("text-[12.5px] tabular-nums text-[#ffb4a8]", over > 0 && "mr-3")}>
              {over > 0 && `${over.toLocaleString("en-US")} too many`}
            </span>
            <button
              ref={send}
              type="submit"
              disabled={!ready}
              aria-busy={leaving !== null}
              className={cn(
                "inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full bg-white pl-4 pr-3 text-[14px] font-semibold text-[#14112a] transition-opacity hover:bg-white/90",
                (length === 0 || over > 0) && "opacity-45",
              )}
            >
              Build it here
              {leaving && !signingIn
                ? <LoaderCircle aria-hidden className="h-4 w-4 motion-safe:animate-spin" strokeWidth={2.4} />
                : <ArrowUp aria-hidden className="h-4 w-4" strokeWidth={2.4} />}
            </button>
          </div>
        </div>
      </div>
      <div className="relative mx-5 -mt-6 px-3 pb-1.5 pt-[30px] sm:mx-9">
        <span aria-hidden className="absolute inset-0 z-[9] rounded-b-[24px] bg-[#0f0d20]/90 shadow-[0_0_0_1px_rgba(255,255,255,0.09)]" />
        {/* Above the box only while its menu is open: the model menu drops over this row. */}
        <div className={cn("relative flex items-center gap-1", menu === "computer" ? "z-20" : "z-[9]")}>
          <span className="inline-flex h-9 items-center gap-2 whitespace-nowrap px-2 text-[13.5px] font-medium text-white/65"><FolderPlus aria-hidden className="h-4 w-4" /> New project</span>
          <span className="hidden h-9 items-center gap-2 whitespace-nowrap px-2 text-[13.5px] font-medium text-white/65 sm:inline-flex"><CloudMark className="h-[14px]" /> {BRAND.CLOUD_NAME}</span>
          {computer && (macOpen ? (
            <Picker label={`Computer: ${COMPUTERS[computer].name}`} open={menu === "computer"} onOpen={openMenu("computer")} face={<>{COMPUTERS[computer].icon}{COMPUTERS[computer].name}</>}>
              {loaded && (
                <loaded.ComputerMenu
                  picked={computer}
                  offer={offer}
                  onPick={(id) => { setComputerPick(id); keepHomePromptDraft({ computer: id }); track("computer_chosen", { computer: id }); openMenu("computer")(false); }}
                />
              )}
            </Picker>
          ) : (
            <span className="inline-flex h-9 items-center gap-2 px-2 text-[13.5px] font-medium text-white/65">{COMPUTERS.linux.icon}{COMPUTERS.linux.name}</span>
          ))}
        </div>
      </div>
      {signingIn && loaded && (
        <loaded.SignInDialog
          free={freeHere}
          leaving={leaving}
          onPick={(way) => {
            if (busy.current) return;
            track("sign_in_chosen", { signIn: way });
            leave(way, way);
          }}
          onClose={(forced) => {
            if (busy.current && !forced) return;
            if (!busy.current) track("sign_in_closed");
            showPopup(false);
          }}
        />
      )}
    </form>
  );
}

/**
 * A hero's call to action: the prompt box, or `classic`, the page's own
 * buttons (`homeBox.ts`). The prerendered page holds both, and CSS shows one
 * (`styles/redesign.css`) until React starts with that one alone.
 */
export function HeroPromptSlot({ screen, classic, className, classicClassName }: { screen: MarketingPromptScreen; classic: ReactNode; className?: string; classicClassName?: string }) {
  const group = PRERENDERING ? null : homeBoxGroup();
  useEffect(() => captureMarketingPromptExposure(screen), [screen]);
  return (
    <>
      {group !== "box" && <div data-home-box="classic" className={classicClassName}>{classic}</div>}
      {group !== "classic" && <div data-home-box="box" className={className}><HeroPrompt screen={screen} /></div>}
    </>
  );
}
