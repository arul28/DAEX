import type { ReactNode } from "react";
import { ArrowRight, Bot, Gift, Infinity as InfinityIcon, KeyRound, Layers, RefreshCw, UserRound } from "lucide-react";
import { Link } from "react-router-dom";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { Container, Sheet } from "../../../components/dx/Section";
import { Reveal } from "../../../components/dx/Reveal";
import { cn } from "../../../lib/cn";
import { ALL_PLAN_MODELS, DAILY_FREE_MODELS, FREE_MODEL_LOGOS, FREE_MODELS, UNLIMITED_FREE_MODELS } from "../../../lib/freeModels";
import { FREE_RULES } from "../../../lib/cloudPricing";
import { AGENTS, MODEL_SOURCES, OPENCODE_PROVIDERS, ProviderMark, providerById, type Provider } from "../../../components/home/providers";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { DownloadCtas, DownloadFinal, PHONE, PRODUCT } from "./common";
import { CountUp, Marquee, RiseHero, ScrollTilt, Shot, Title, useMounted } from "./kit";

/**
 * /models: every agent and 200+ model providers. Shows the real multi-model
 * orchestration capture (`turn.webp`) and the real Providers settings capture
 * (`models-providers.webp`) — zero fake coded model pickers or mock chat cards.
 */

const PROVIDERS = [...MODEL_SOURCES, ...OPENCODE_PROVIDERS];

function Chip({ provider, big }: { provider: Provider; big?: boolean }) {
  return (
    <span className={`flex items-center gap-3 rounded-[18px] bg-white/[0.07] pr-5 ring-1 ring-white/[0.1] backdrop-blur-md ${big ? "h-[64px] pl-3 text-[17.5px] font-semibold" : "h-[52px] pl-2.5 text-[15px] font-medium text-white/85"}`}>
      <span className={`grid shrink-0 place-items-center rounded-[13px] bg-white/[0.08] ${big ? "h-11 w-11" : "h-9 w-9"}`}>
        <ProviderMark provider={provider} className={big ? "h-6 w-6" : "h-5 w-5"} />
      </span>
      <span className="whitespace-nowrap">{provider.name}</span>
    </span>
  );
}

function LogoWall() {
  const mounted = useMounted();
  const half = Math.ceil(PROVIDERS.length / 2);
  if (!mounted) return <div aria-hidden className="h-[196px]" />;
  return (
    <div aria-label={`${AGENTS.length} coding agents and 200+ model providers in ${BRAND.NAME}; the providers shown are examples`} className="flex flex-col gap-3">
      <Marquee items={AGENTS.map((agent) => <Chip key={agent.id} provider={agent} big />)} seconds={60} />
      <Marquee items={PROVIDERS.slice(0, half).map((p) => <Chip key={p.id} provider={p} />)} seconds={70} reverse />
      <Marquee items={PROVIDERS.slice(half).map((p) => <Chip key={p.id} provider={p} />)} seconds={64} />
    </div>
  );
}

function Stats() {
  const stats: Array<{ to: number; suffix: string; label: ReactNode; Icon: typeof Bot }> = [
    { to: 13, suffix: "", label: "coding agents", Icon: Bot },
    { to: 200, suffix: "+", label: "model providers", Icon: Layers },
    { to: ALL_PLAN_MODELS.length, suffix: "", label: <><span className="dx-free">Free</span> Models</>, Icon: Gift },
  ];
  return (
    <Container>
      <ul className="mx-auto grid max-w-[960px] grid-cols-3 divide-x divide-white/[0.12] rounded-[24px] bg-white/[0.06] py-4 ring-1 ring-white/[0.12] backdrop-blur-md md:py-6">
        {stats.map(({ to, suffix, label, Icon }) => (
          <li key={to} className="flex flex-col items-center px-2 text-center md:flex-row md:justify-center md:gap-4 md:text-left">
            <span className="mb-2 grid h-9 w-9 shrink-0 place-items-center rounded-[12px] bg-white/[0.08] text-[color:var(--dx-lilac)] md:mb-0 md:h-11 md:w-11 md:rounded-[14px]">
              <Icon className="h-[18px] w-[18px] md:h-5 md:w-5" />
            </span>
            <span>
              <CountUp to={to} suffix={suffix} className="block text-[clamp(32px,4.4vw,60px)] font-semibold leading-none tracking-[-0.05em] text-white" />
              <span className="mt-1.5 block whitespace-nowrap text-[clamp(13px,1.15vw,16px)] text-white/72">{label}</span>
            </span>
          </li>
        ))}
      </ul>
    </Container>
  );
}

/** The free section's three facts, beside the real picker capture. */
const FREE_FACTS: Array<{ title: string; line: string; Icon: typeof Bot }> = [
  { title: `${UNLIMITED_FREE_MODELS.length} unlimited hosted models`, line: "GLM 5.3 Flash and both DeepSeek V4.1 Flash releases don’t drain your daily bar under the hosted cap.", Icon: InfinityIcon },
  { title: `${DAILY_FREE_MODELS.length} daily-allowance models`, line: `Fresh allowance every day at midnight UTC. Connect GitHub (${FREE_RULES.githubMinAgeDays}+ days) or add a card (no charge) to raise the initial limit.`, Icon: RefreshCw },
  { title: "Free to use", line: "Available in the US, Canada, the UK and Australia, supported by ads.", Icon: Gift },
];

function FreeModelList() {
  const mounted = useMounted();
  return (
    <ul aria-label="Free Models and models included with Plus" className="divide-y divide-[color:var(--dx-hair)] overflow-hidden rounded-[18px] bg-white shadow-[var(--dx-shadow)] ring-1 ring-[color:var(--dx-hair-2)]">
      {FREE_MODELS.map((model) => (
        <li key={model.id} className="flex h-12 items-center gap-3 px-3.5">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[#16151d]">
            {mounted && <ProviderMark provider={providerById(model.logo)} className="h-[18px] w-[18px]" />}
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-2 text-[15px] font-semibold tracking-[-0.01em]">
            <span className="truncate">{model.name}</span>
            {model.unlimited && (
              <span className="shrink-0 rounded-full bg-emerald-600/12 px-2 py-0.5 text-[11.5px] font-semibold text-emerald-800 ring-1 ring-emerald-700/20">Unlimited</span>
            )}
            {model.paidOnly && (
              <span className="shrink-0 rounded-full bg-[color:var(--dx-violet)] px-2 py-0.5 text-[12px] font-bold text-white">Plus</span>
            )}
          </span>
          <span className="shrink-0 whitespace-nowrap text-[13.5px] text-[color:var(--dx-ink-2)]">{model.maker}</span>
        </li>
      ))}
    </ul>
  );
}

function FreeFacts() {
  return (
    <ul className="grid gap-4">
      {FREE_FACTS.map(({ title, line, Icon }) => (
        <li key={title} className="flex items-start gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] bg-white text-[color:var(--dx-violet-ink)] shadow-[var(--dx-shadow)]">
            <Icon className="h-[18px] w-[18px]" />
          </span>
          <span>
            <span className="block text-[17px] font-semibold tracking-[-0.02em]">{title}</span>
            <span className="block text-[15px] text-[color:var(--dx-ink-2)]">{line}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function Ways() {
  const mounted = useMounted();
  const ways: Array<{ title: string; line: string; Icon: typeof Bot; tint: string; marks: string[] }> = [
    { title: "Sign in with your plan", line: "Claude, ChatGPT, Cursor, Copilot and more.", Icon: UserRound, tint: "dxp-tint-violet", marks: ["claude", "codex", "cursor", "copilot", "grok", "opencode"] },
    { title: "Add any API key", line: "Cerebras, Groq, Together and 200+ more.", Icon: KeyRound, tint: "dxp-tint-blue", marks: ["x-cerebras-color", "x-groq", "x-together-color", "x-mistral-color", "x-gemini-color", "ollama"] },
    { title: "Or use the Free Models", line: "No AI account and no key. Supported by ads.", Icon: Gift, tint: "dxp-tint-rose", marks: FREE_MODEL_LOGOS.slice(0, 2) },
  ];
  return (
    <section className="dx-sheet dxp-tint-lilac relative text-[color:var(--dx-ink)]">
      <Container className="py-[clamp(44px,5.5vw,76px)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <Title lines={["Three ways", "to bring a model."]} line={<span>Mix them in one chat, on any computer.</span>} />
          <Link to="/pricing" className="group inline-flex min-h-11 shrink-0 items-center gap-1.5 text-[15px] font-semibold text-[color:var(--dx-violet-ink)]">
            What is free <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>
        <ul className="mt-8 grid grid-cols-1 gap-5 md:mt-10 md:grid-cols-3">
          {ways.map(({ title, line, Icon, tint, marks }, i) => (
            <li key={title}>
              <Reveal delay={i * 90}>
                <div className={cn("dx-dark relative flex aspect-[1.5] items-center justify-center overflow-hidden rounded-[22px] p-4 text-white sm:p-[7%]", tint)}>
                  {marks.length > 2 ? (
                    <ul className="grid w-full grid-cols-3 gap-3 sm:gap-[5.5%]">
                      {marks.map((id) => (
                        <li key={id} className="grid aspect-square place-items-center rounded-[18px] bg-[#141024]/70 shadow-[0_18px_36px_-22px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.16] backdrop-blur-md">
                          {mounted && <ProviderMark provider={providerById(id)} className="h-[46%] w-[46%]" />}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <ul className="flex w-full flex-col gap-2.5">
                      {ALL_PLAN_MODELS.slice(0, 2).map((model) => (
                        <li key={model.name} className="flex items-center gap-2.5 rounded-[16px] bg-[#16151d]/90 px-3 py-2.5 shadow-[0_18px_36px_-22px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.12]">
                          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#242138] ring-1 ring-white/[0.14]">
                            {mounted && <ProviderMark provider={providerById(model.logo)} className="h-5 w-5" />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block whitespace-nowrap text-[14.5px] font-semibold md:text-[13px] lg:text-[15px]">{model.name}</span>
                            <span className="block whitespace-nowrap text-[12.5px] text-white/60">{model.maker} · No key</span>
                          </span>
                          <span className="hidden shrink-0 rounded-full bg-[color:var(--dx-violet)] px-2.5 py-0.5 text-[12px] font-bold text-white xl:inline">Free</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <p className="mt-3.5 flex items-start gap-3 px-1">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] bg-white text-[color:var(--dx-violet-ink)] shadow-[var(--dx-shadow)]">
                    <Icon className="h-[18px] w-[18px]" />
                  </span>
                  <span>
                    <span className="block text-[17px] font-semibold tracking-[-0.02em]">{title}</span>
                    <span className="block text-[15px] text-[color:var(--dx-ink-2)]">{line}</span>
                  </span>
                </p>
              </Reveal>
            </li>
          ))}
        </ul>
      </Container>
    </section>
  );
}

export function ModelsPage() {
  useDocumentTitle(`Agents and models in ${BRAND.NAME}`);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["Every agent.", "200+ model providers."]}
        lead={<span>Claude Code, Codex, Cursor and 10 more agents, on the plans you already pay for.</span>}
        ctas={<DownloadCtas />}
        media={<LogoWall />}
        mediaClass="w-full"
        tilt={false}
        bank={false}
        below={<Stats />}
      />

      <section id="free" className="dx-sheet dxp-tint-lilac relative scroll-mt-24 overflow-clip text-[color:var(--dx-ink)]">
        <Container className="grid grid-cols-1 items-center gap-10 py-[clamp(48px,6vw,84px)] lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-14">
          <div className="flex flex-col gap-7">
            <Title
              lines={["No AI account, no key.", "Free Models."]}
              line={
                <>
                  <span>{ALL_PLAN_MODELS.length} models on every plan — {UNLIMITED_FREE_MODELS.length} unlimited.</span>
                  <span>Start coding right away.</span>
                </>
              }
            />
            <FreeModelList />
            <FreeFacts />
            <Link to="/free" className="group inline-flex w-fit items-center gap-1.5 text-[15px] font-semibold text-[color:var(--dx-violet-ink)] hover:text-[color:var(--dx-violet)]">
              See everything included free <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
            </Link>
          </div>
          {/* Real DAEX model picker: the free models under today's bar. */}
          <ScrollTilt>
            <div className="overflow-hidden rounded-[22px] bg-[#13111c] p-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(184,158,255,0.22),0_50px_100px_-40px_rgba(20,17,31,0.75)] sm:p-4">
              <Shot
                src={`${PRODUCT}/free-models.webp`}
                w={1160}
                h={850}
                alt={`${BRAND.NAME}'s Free Models picker shows today's daily allowance bar and reset time, with unlimited hosted models and daily models on every plan, plus additional models on Plus.`}
                sizes="(min-width: 1024px) 640px, 94vw"
                className="rounded-[12px]"
              />
            </div>
          </ScrollTilt>
        </Container>
      </section>

      <Sheet tone="char" id="one-chat">
        <div aria-hidden className="dx-sheet-bg">
          <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[70%] w-full object-cover" />
          <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.55)_45%,rgba(17,15,26,0.15)_100%)]" />
        </div>
        <Container className="relative py-[clamp(48px,6vw,84px)]">
          <Title lines={["Several models,", "one chat."]} line={<span>@mention different models in one prompt. They work in parallel and report back together.</span>} dark center />
          {/* Real DAEX multi-model orchestration capture — zero mock chat cards. */}
          <ScrollTilt className="mx-auto mt-[clamp(26px,3.2vw,44px)] max-w-[1060px]">
            <div className="overflow-hidden rounded-[22px] bg-[#13111c] p-4 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(184,158,255,0.22),0_60px_120px_-40px_rgba(4,2,14,0.95)] sm:p-7">
              <Shot
                src="/images/redesign/cap/turn.webp"
                w={2096}
                h={1126}
                phone={{ src: `${PHONE}/models-turn.webp`, w: 960, h: 1080 }}
                alt="Real DAEX chat orchestrating GPT-6 Luna, Claude Haiku 5.5, and DeepSeek V4.1 Flash in parallel on one task"
                sizes="(min-width: 1280px) 1020px, 94vw"
                className="rounded-[12px]"
              />
            </div>
          </ScrollTilt>
        </Container>
      </Sheet>

      <Ways />

      <section id="accounts" className="dx-sheet dx-dark dxp-tint-blue relative scroll-mt-24 overflow-hidden text-white">
        <Container className="py-[clamp(44px,5.5vw,76px)]">
          <Title lines={["Your accounts,", "on every computer."]} line={<span>API keys and supported logins follow you to every computer and DAEX Cloud. Claude Code, Codex and Antigravity sign in per computer.</span>} dark center />
          <ScrollTilt className="mx-auto mt-[clamp(24px,3vw,36px)] w-full max-w-[min(980px,calc((100svh-var(--dx-nav-h)-220px)*1.6))]">
            <div className="overflow-hidden rounded-[16px] bg-[#111015] shadow-[0_0_0_1px_rgba(255,255,255,0.1),0_50px_100px_-40px_rgba(4,2,14,0.9)]">
              <Shot
                src={`${PRODUCT}/models-providers.webp`}
                w={2400}
                h={1500}
                phone={{ src: `${PHONE}/models-providers.webp`, w: 980, h: 781 }}
                alt={`${BRAND.NAME}'s Providers settings: Claude Code, Codex CLI, Droid, Muse Code, OpenCode, DAEX Cloud, and Custom providers`}
                sizes="(min-width: 1280px) 980px, 94vw"
                className="rounded-none"
              />
            </div>
          </ScrollTilt>
        </Container>
      </section>

      <DownloadFinal title={["Bring every model", "you already pay for."]} />
    </div>
  );
}
