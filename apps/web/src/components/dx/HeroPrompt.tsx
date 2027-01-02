import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowUp, Check, ChevronDown, FolderPlus, Mail, X } from "lucide-react";
import { AppleMark, GithubMark, LinuxMark } from "../home/marks";
import { AGENTS, MODEL_SOURCES, OPENCODE_PROVIDERS } from "../home/providers";
import { CloudMark } from "../cloud/CloudMark";
import { ADE_FREE_DEFAULT_MODEL_IDS, ADE_FREE_MODELS, type AdeFreeModel } from "../../../../desktop/src/shared/adeFreeModels";
import { BRAND } from "../../../../desktop/src/shared/brand";
import twilight from "../../../../desktop/src/renderer/components/onboarding/twilight.webp";
import { cn } from "../../lib/cn";
import { MARKETING_SCREENS, type MarketingPromptStep } from "../../lib/marketingAnalytics";
import { captureMarketingPromptBox } from "../../lib/marketingAnalyticsBrowser";

/** Design preview only: `?promptHero=1` in a local dev build. Nobody visiting daex.dev sees it. */
export const PROMPT_HERO_PREVIEW =
  import.meta.env.DEV && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("promptHero") === "1";

/** The local app preview, already signed in: the new first page with the prompt in it. */
const PREVIEW_APP =
  "http://127.0.0.1:5288/work?mockWeb=1&mockNoProjects=1&mockCloud=free&mockApiConnections=none&mockFreeModels=on&mockSimpleHome=1&mockMac=offer";

/** What a new account can run without paying, newest release of each. */
const MODELS = ADE_FREE_MODELS.filter((model) => !model.paidOnly && !model.replacedBy);
const LOGO: Record<string, string> = { zai: "x-zai", deepseek: "deepseek", meta: "muse", minimax: "x-minimax-color", openai: "x-openai", anthropic: "claude" };
const MARKS = [...AGENTS, ...MODEL_SOURCES, ...OPENCODE_PROVIDERS];

const MACHINES = [
  { id: "linux", name: "Linux", note: "Free with ads", icon: <LinuxMark className="h-[15px] w-[15px]" /> },
  { id: "mac", name: "Mac", note: "100 free minutes a month", icon: <AppleMark className="h-[15px] w-[15px]" /> },
] as const;

function ModelMark({ model }: { model: AdeFreeModel }) {
  const mark = MARKS.find((entry) => entry.id === LOGO[model.maker]);
  if (!mark) return null;
  return <img src={mark.src} alt="" className={cn("h-[16px] w-[16px] shrink-0", mark.mono && "invert")} />;
}

/** One of the box's small menus. */
function Picker({ label, face, children }: { label: string; face: ReactNode; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div ref={ref} className="relative min-w-0">
      <button
        type="button"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex h-8 max-w-full items-center gap-2 whitespace-nowrap rounded-lg px-2 text-[13.5px] font-medium text-white/80 hover:bg-white/10 hover:text-white"
      >
        {face}<ChevronDown className="h-3.5 w-3.5 shrink-0 text-white/45" />
      </button>
      {open && (
        <div role="menu" className="absolute left-0 top-full z-20 mt-1.5 w-[264px] rounded-2xl bg-[#14112a] p-1.5 shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_24px_60px_rgba(0,0,0,0.6)]">
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

function Choice({ icon, name, note, on, onPick }: { icon: ReactNode; name: string; note?: string; on: boolean; onPick: () => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={on} onClick={onPick} className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13.5px] text-white hover:bg-white/10">
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block">{name}</span>
        {note && <span className="block text-[12px] text-white/50">{note}</span>}
      </span>
      {on && <Check className="h-4 w-4 text-[color:var(--dx-lilac)]" />}
    </button>
  );
}

/** The longest prompt the box carries across the sign-in. */
const PROMPT_MAX = 8_000;
/** The box grows with the prompt to this height, then scrolls. */
const PROMPT_MAX_HEIGHT = 260;

type SignIn = NonNullable<MarketingPromptStep["signIn"]>;

/** Most people sign up with Google, then GitHub. Google asks for its four-colour mark. */
const SIGN_INS: { id: SignIn; label: string; short?: string; icon: ReactNode }[] = [
  {
    id: "google",
    label: "Continue with Google",
    icon: (
      <svg width="17" height="17" viewBox="0 0 48 48" aria-hidden="true">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
      </svg>
    ),
  },
  { id: "github", label: "Continue with GitHub", icon: <GithubMark className="h-[18px] w-[18px]" /> },
  { id: "apple", label: "Continue with Apple", short: "Apple", icon: <AppleMark className="h-[17px] w-[17px]" /> },
  { id: "email", label: "Continue with email", short: "Email", icon: <Mail className="h-[17px] w-[17px]" /> },
];

/** The sign-in, over the page: the prompt stays in the box behind it. */
function SignInDialog({ onClose, onPick }: { onClose: () => void; onPick: (way: SignIn) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  // Opening focuses the title, not the close button.
  useEffect(() => { ref.current?.showModal(); title.current?.focus(); }, []);
  return createPortal(
    <dialog
      ref={ref}
      aria-labelledby="hero-sign-in"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === ref.current) onClose(); }}
      className="dx-dark m-auto w-[min(420px,calc(100vw-32px))] overflow-hidden rounded-[28px] bg-[#100c26] p-0 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_0_0_1px_rgba(201,184,255,0.26),0_40px_120px_rgba(4,2,14,0.85),0_0_90px_-10px_rgba(124,92,255,0.55)] backdrop:bg-[#07061a]/55 backdrop:backdrop-blur-[6px]"
    >
      <div className="relative">
        {/* The sky DAEX opens on, fading into the card. */}
        <div
          aria-hidden
          className="absolute inset-x-0 top-0 h-[250px] bg-cover bg-[position:center_82%] [mask-image:linear-gradient(#000_45%,transparent)]"
          style={{ backgroundImage: `url(${twilight})` }}
        />
        <div aria-hidden className="absolute inset-0 bg-[radial-gradient(70%_38%_at_50%_24%,rgba(16,12,38,0.5),transparent),radial-gradient(90%_50%_at_50%_112%,rgba(109,74,255,0.3),transparent)]" />
        <button type="button" aria-label="Close" onClick={onClose} className="absolute right-4 top-4 z-10 grid h-8 w-8 place-items-center rounded-full bg-black/25 text-white/80 hover:bg-black/45 hover:text-white">
          <X className="h-4 w-4" />
        </button>
        <div className="relative px-7 pb-7 pt-11 text-center">
          <img src="/logo.png" alt={BRAND.NAME} className="mx-auto h-[58px] w-auto [filter:drop-shadow(0_0_22px_rgba(201,184,255,0.75))]" />
          <h2 ref={title} tabIndex={-1} id="hero-sign-in" className="mt-5 text-[28px] font-semibold leading-tight tracking-[-0.035em] !shadow-none !outline-none [text-shadow:0_2px_18px_rgba(7,6,26,0.9)]">Let’s build it</h2>
          <p className="mt-1.5 text-[14.5px] text-white/85 [text-shadow:0_1px_12px_rgba(7,6,26,0.95)]">Sign in and your agent starts. It’s free.</p>
          <div className="mt-7 grid grid-cols-2 gap-2.5">
            {SIGN_INS.map((way) => (
              <button
                key={way.id}
                type="button"
                aria-label={way.label}
                onClick={() => onPick(way.id)}
                className={cn(
                  "flex h-[50px] items-center justify-center gap-2.5 rounded-[14px] text-[15px] font-semibold transition-[filter,background-color]",
                  way.id === "google"
                    ? "col-span-2 bg-[linear-gradient(175deg,#7958ff,#6d4aff_50%,#5937e3)] shadow-[inset_0_1px_0_rgba(255,255,255,0.35),0_12px_30px_-10px_rgba(109,74,255,0.9)] hover:brightness-110"
                    : "bg-white/[0.08] shadow-[inset_0_1px_0_rgba(255,255,255,0.1),inset_0_0_0_1px_rgba(201,184,255,0.16)] hover:bg-white/[0.14]",
                  way.id === "github" && "col-span-2",
                )}
              >
                {way.id === "google" ? <span className="grid h-7 w-7 place-items-center rounded-full bg-white">{way.icon}</span> : way.icon}
                {way.id === "google" || way.id === "github" ? way.label : way.short}
              </button>
            ))}
          </div>
          <p className="mt-5 text-[12px] text-white/55">
            By continuing, you agree to the <a href="/terms" className="underline underline-offset-2 hover:text-white">Terms</a> and <a href="/privacy" className="underline underline-offset-2 hover:text-white">Privacy Policy</a>.
          </p>
        </div>
      </div>
    </dialog>,
    document.body,
  );
}

/**
 * DAEX's own new-chat box on the homepage. Nothing runs before the sign-in: the prompt and
 * picks travel after the `#`, which browsers never send to a server.
 */
export function HeroPrompt() {
  const [prompt, setPrompt] = useState("");
  const [model, setModel] = useState(() => MODELS.find((entry) => ADE_FREE_DEFAULT_MODEL_IDS[0] === entry.id) ?? MODELS[0]!);
  const [machine, setMachine] = useState<(typeof MACHINES)[number]>(MACHINES[0]);
  const [signingIn, setSigningIn] = useState(false);
  const started = useRef(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, PROMPT_MAX_HEIGHT)}px`;
    node.style.overflowY = node.scrollHeight > PROMPT_MAX_HEIGHT ? "auto" : "hidden";
  }, [prompt]);
  const track = (action: MarketingPromptStep["action"], over: Partial<MarketingPromptStep> = {}) =>
    captureMarketingPromptBox({ action, model: model.alias, computer: machine.id, promptLength: prompt.trim().length, ...over }, MARKETING_SCREENS.HOME);
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!prompt.trim()) return;
    track("submitted");
    setSigningIn(true);
  };
  const signIn = (way: SignIn) => {
    track("sign_in_chosen", { signIn: way });
    window.location.assign(`${PREVIEW_APP}#${new URLSearchParams({ prompt: prompt.trim(), model: model.alias, machine: machine.id })}`);
  };
  return (
    <form onSubmit={submit} className="relative z-10 mt-6 w-full max-w-[680px] text-left">
      <div className="relative z-10 rounded-[24px] bg-[#15122b]/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(201,184,255,0.3),0_24px_64px_-24px_rgba(4,2,14,0.9)] backdrop-blur-xl focus-within:shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(160,130,255,0.85),0_24px_70px_-20px_rgba(124,92,255,0.7)]">
        <textarea
          ref={box}
          value={prompt}
          onChange={(event) => {
            if (!started.current && event.target.value.trim()) {
              started.current = true;
              track("started", { promptLength: event.target.value.trim().length });
            }
            setPrompt(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) submit(event);
          }}
          rows={2}
          maxLength={PROMPT_MAX}
          aria-label="Describe your idea"
          placeholder="Describe your idea…"
          className="block w-full resize-none bg-transparent px-5 pt-4 text-[16px] leading-relaxed text-white !shadow-none !outline-none placeholder:text-white/50"
        />
        <div className="flex items-center justify-between gap-3 px-3 pb-3">
          <Picker label="Model" face={<><ModelMark model={model} /><span className="truncate">{model.displayName}</span></>}>
            {(close) => MODELS.map((entry) => (
              <Choice key={entry.id} icon={<ModelMark model={entry} />} name={entry.displayName} on={entry === model} onPick={() => { setModel(entry); track("model_chosen", { model: entry.alias }); close(); }} />
            ))}
          </Picker>
          <button type="submit" disabled={!prompt.trim()} className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-white pl-4 pr-3 text-[14px] font-semibold text-[#14112a] transition-opacity hover:bg-white/90 disabled:opacity-40">
            Build it here <ArrowUp className="h-4 w-4" strokeWidth={2.4} />
          </button>
        </div>
      </div>
      <div className="relative z-[9] mx-9 -mt-6 flex items-center gap-1 rounded-b-[24px] bg-[#0f0d20]/90 px-3 pb-1.5 pt-[30px] shadow-[0_0_0_1px_rgba(255,255,255,0.09)] focus-within:z-20">
        <span className="inline-flex h-8 items-center gap-2 px-2 text-[13.5px] font-medium text-white/60"><FolderPlus className="h-4 w-4" /> New project</span>
        <span className="hidden h-8 items-center gap-2 px-2 text-[13.5px] font-medium text-white/60 sm:inline-flex"><CloudMark className="h-[14px]" /> {BRAND.CLOUD_NAME}</span>
        <Picker label="Computer" face={<>{machine.icon}{machine.name}</>}>
          {(close) => MACHINES.map((entry) => (
            <Choice key={entry.id} icon={entry.icon} name={entry.name} note={entry.note} on={entry === machine} onPick={() => { setMachine(entry); track("computer_chosen", { computer: entry.id }); close(); }} />
          ))}
        </Picker>
      </div>
      {signingIn && <SignInDialog onClose={() => { track("sign_in_closed"); setSigningIn(false); }} onPick={signIn} />}
    </form>
  );
}
