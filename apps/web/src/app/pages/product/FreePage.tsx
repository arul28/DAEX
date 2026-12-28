import { Link } from "react-router-dom";
import {
  ArrowRight,
  Check,
  Cloud,
  Globe,
  Infinity as InfinityIcon,
  KeyRound,
  Megaphone,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import {
  ALL_PLAN_MODELS,
  DAILY_FREE_MODELS,
  PLUS_MODELS,
  UNLIMITED_FREE_MODELS,
  type SiteFreeModel,
} from "../../../lib/freeModels";
import {
  AD_DISCOUNT_PCT_DEFAULT,
  FREE_PLAN,
  FREE_RULES,
  PRICING_PLANS,
  SMALL_SIZE,
  formatCount,
  formatUsd,
} from "../../../lib/cloudPricing";
import { adPriceOf, useLivePricing } from "../../../lib/pricingView";
import { planHref } from "../../../lib/planLinks";
import { MARKETING_CTA_LABELS, MARKETING_FEATURES } from "../../../lib/marketingAnalytics";
import { Container, Sheet } from "../../../components/dx/Section";
import { Reveal } from "../../../components/dx/Reveal";
import { AdVisitorCtas } from "../../../components/dx/ctas";
import { AppleMark, LinuxMark, WindowsMark } from "../../../components/home/marks";
import { AGENTS, ProviderMark, providerById } from "../../../components/home/providers";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { POS } from "./common";
import { ProductFinal, RiseHero, Title, useMounted } from "./kit";

const PLUS_PLAN = PRICING_PLANS.find((plan) => plan.id === "plus") ?? PRICING_PLANS[1]!;

function HeroGlance() {
  const mounted = useMounted();
  const { full } = useLivePricing();
  const freeCredits = full.credits(FREE_PLAN.hours);

  const cards = [
    {
      badge: "Unlimited",
      badgeTone: "bg-emerald-400/15 text-emerald-200 ring-emerald-300/30",
      title: `${UNLIMITED_FREE_MODELS.length} Unlimited models`,
      line: UNLIMITED_FREE_MODELS.map((m) => m.name).join(" · "),
      logos: [...new Set(UNLIMITED_FREE_MODELS.map((m) => m.logo))],
    },
    {
      badge: "Daily reset",
      badgeTone: "bg-[color:var(--dx-violet)]/25 text-[color:var(--dx-lilac)] ring-[color:var(--dx-lilac)]/30",
      title: `${DAILY_FREE_MODELS.length} Daily-allowance models`,
      line: DAILY_FREE_MODELS.map((m) => m.name).join(" · "),
      logos: [...new Set(DAILY_FREE_MODELS.map((m) => m.logo))],
    },
    {
      badge: "Cloud + local",
      badgeTone: "bg-white/10 text-white/90 ring-white/20",
      title: `Free Cloud + $0 Local`,
      line: `Unlimited ${SMALL_SIZE.label} Linux + ${formatCount(freeCredits)} credits/mo · $0 forever on your own computers`,
      logos: [] as string[],
    },
  ];

  return (
    <Container>
      <ul className="mx-auto grid max-w-[1080px] grid-cols-1 gap-3.5 md:grid-cols-3">
        {cards.map((card) => (
          <li
            key={card.title}
            className="flex flex-col justify-between rounded-[20px] bg-white/[0.06] p-5 text-left ring-1 ring-white/[0.12] backdrop-blur-md"
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-semibold ring-1 ${card.badgeTone}`}
              >
                {card.badge}
              </span>
              {card.logos.length > 0 ? (
                <span className="flex items-center -space-x-1.5">
                  {card.logos.map((id) => (
                    <span
                      key={id}
                      className="grid h-7 w-7 place-items-center rounded-full bg-[#1a162e] ring-2 ring-[#110d24]"
                    >
                      {mounted && <ProviderMark provider={providerById(id)} className="h-4 w-4" />}
                    </span>
                  ))}
                </span>
              ) : (
                <span role="img" className="flex items-center -space-x-1.5" aria-label="Linux, Apple and DAEX Cloud">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[#1a162e] text-white ring-2 ring-[#110d24]">
                    <LinuxMark className="h-4 w-4" />
                  </span>
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[#1a162e] text-white ring-2 ring-[#110d24]">
                    <AppleMark className="h-4 w-4 -translate-y-px" />
                  </span>
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[#1a162e] text-[color:var(--dx-lilac)] ring-2 ring-[#110d24]">
                    <Cloud className="h-3.5 w-3.5" />
                  </span>
                </span>
              )}
            </div>
            <div className="mt-4">
              <p className="text-[17px] font-semibold leading-snug tracking-[-0.02em] text-white">
                {card.title}
              </p>
              <p className="mt-1.5 text-[13.5px] leading-relaxed text-white/68">{card.line}</p>
            </div>
          </li>
        ))}
      </ul>
    </Container>
  );
}

function ModelRow({ model, mounted }: { model: SiteFreeModel; mounted: boolean }) {
  return (
    <li className="flex items-center gap-3.5 px-4 py-3.5 sm:px-5">
      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#16151d]">
        {mounted && <ProviderMark provider={providerById(model.logo)} className="h-5 w-5" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="truncate text-[15.5px] font-semibold tracking-[-0.015em] text-[color:var(--dx-ink)]">
            {model.name}
          </span>
          {model.unlimited && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-600/12 px-2.5 py-0.5 text-[11.5px] font-semibold text-emerald-800 ring-1 ring-emerald-700/20">
              Unlimited
            </span>
          )}
          {model.isNew && !model.unlimited && (
            <span className="shrink-0 rounded-full bg-[color:var(--dx-violet-soft)] px-2 py-0.5 text-[11.5px] font-semibold text-[color:var(--dx-violet-ink)]">
              New
            </span>
          )}
        </span>
        <span className="mt-0.5 block text-[13px] text-[color:var(--dx-ink-2)]">
          {model.maker} · {model.context}
        </span>
      </span>
      <span className="hidden shrink-0 text-[12.5px] font-medium text-[color:var(--dx-ink-3)] sm:inline">
        {model.unlimited ? "Hosted cap" : model.cost}
      </span>
    </li>
  );
}

function ModelLineupSection() {
  const mounted = useMounted();
  return (
    <section id="models" className="dx-sheet dxp-tint-lilac relative scroll-mt-24 text-[color:var(--dx-ink)]">
      <Container className="py-[clamp(48px,6vw,84px)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <Title
            lines={[`${ALL_PLAN_MODELS.length} Free Models.`, "No AI account or key."]}
            line={
              <span>
                Included on every plan — Free, Plus, Pro and Max — supported by ads.
              </span>
            }
          />
          <p className="inline-flex w-fit items-center gap-2 rounded-full bg-white/80 px-3.5 py-1.5 text-[13.5px] font-medium text-[color:var(--dx-ink-2)] shadow-[0_1px_2px_rgba(20,17,31,0.06)] ring-1 ring-[color:var(--dx-hair-2)]">
            <RefreshCw className="h-3.5 w-3.5 text-[color:var(--dx-violet-ink)]" />
            Daily bar resets at midnight UTC
          </p>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-6 lg:mt-10 lg:grid-cols-2">
          {/* Group 1: 3 Unlimited hosted models */}
          <div className="flex flex-col overflow-hidden rounded-[22px] bg-white shadow-[var(--dx-shadow)] ring-1 ring-[color:var(--dx-hair-2)]">
            <div className="border-b border-[color:var(--dx-hair)] bg-[linear-gradient(135deg,rgba(16,185,129,0.08),rgba(109,74,255,0.06))] px-5 py-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.02em] text-[color:var(--dx-ink)]">
                  <InfinityIcon className="h-4 w-4 shrink-0 text-emerald-700" />
                  {UNLIMITED_FREE_MODELS.length} Unlimited hosted models
                </h3>
                <span className="shrink-0 whitespace-nowrap rounded-full bg-emerald-600/12 px-2.5 py-0.5 text-[12px] font-bold text-emerald-800 ring-1 ring-emerald-700/20">
                  Every plan
                </span>
              </div>
              <p className="mt-1 text-[14px] leading-snug text-[color:var(--dx-ink-2)]">
                Don’t drain your daily bar under the hosted cap; heavy use can still draw on it.
              </p>
            </div>
            <ul aria-label="Unlimited Free Models" className="divide-y divide-[color:var(--dx-hair)]">
              {UNLIMITED_FREE_MODELS.map((model) => (
                <ModelRow key={model.id} model={model} mounted={mounted} />
              ))}
            </ul>
            <div className="mt-auto flex items-center gap-2.5 border-t border-[color:var(--dx-hair)] bg-[#f9f8ff] px-5 py-3.5 text-[13.5px] leading-snug text-[color:var(--dx-ink-2)]">
              <span className="dx-live-dot shrink-0" aria-hidden />
              <span>Keep coding here even after your daily allowance runs low.</span>
            </div>
          </div>

          {/* Group 2: 4 Daily-allowance models */}
          <div className="flex flex-col overflow-hidden rounded-[22px] bg-white shadow-[var(--dx-shadow)] ring-1 ring-[color:var(--dx-hair-2)]">
            <div className="border-b border-[color:var(--dx-hair)] bg-[linear-gradient(135deg,rgba(109,74,255,0.08),rgba(201,184,255,0.12))] px-5 py-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-2 text-[17px] font-semibold tracking-[-0.02em] text-[color:var(--dx-ink)]">
                  <Sparkles className="h-4 w-4 shrink-0 text-[color:var(--dx-violet-ink)]" />
                  {DAILY_FREE_MODELS.length} Daily-allowance models
                </h3>
                <span className="shrink-0 whitespace-nowrap rounded-full bg-[color:var(--dx-violet-soft)] px-2.5 py-0.5 text-[12px] font-bold text-[color:var(--dx-violet-ink)]">
                  Every plan
                </span>
              </div>
              <p className="mt-1 text-[14px] leading-snug text-[color:var(--dx-ink-2)]">
                Fresh allowance every day, resetting at midnight UTC.
              </p>
            </div>
            <ul aria-label="Daily-allowance Free Models" className="divide-y divide-[color:var(--dx-hair)]">
              {DAILY_FREE_MODELS.map((model) => (
                <ModelRow key={model.id} model={model} mounted={mounted} />
              ))}
            </ul>
          </div>
        </div>

        {/* Compact Plus ($5/mo) strip */}
        {PLUS_MODELS.length > 0 && (
          <div className="dx-dark mt-6 overflow-hidden rounded-[22px] bg-[linear-gradient(135deg,#211748_0%,#15102b_65%,#110d24_100%)] p-5 text-white shadow-[0_24px_54px_-32px_rgba(20,17,31,0.75)] ring-1 ring-white/[0.12] sm:px-6 sm:py-5">
            <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="rounded-full bg-[color:var(--dx-violet)] px-2.5 py-0.5 text-[12px] font-bold text-white">
                    Plus {formatUsd(PLUS_PLAN.priceUsd)}/mo
                  </span>
                  <span className="text-[13.5px] font-medium text-[color:var(--dx-lilac)]">
                    Also included with Pro &amp; Max
                  </span>
                </div>
                <p className="mt-2 text-[17px] font-semibold tracking-[-0.02em] text-white">
                  {PLUS_MODELS.length} extra models + 2× the daily allowance
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                {PLUS_MODELS.map((model) => (
                  <span
                    key={model.id}
                    className="inline-flex items-center gap-2 rounded-full bg-white/[0.08] py-1.5 pl-2 pr-3.5 text-[14px] font-medium text-white ring-1 ring-white/[0.12]"
                  >
                    <span className="grid h-6 w-6 place-items-center rounded-full bg-[#110d24]">
                      {mounted && <ProviderMark provider={providerById(model.logo)} className="h-3.5 w-3.5" />}
                    </span>
                    {model.name}
                  </span>
                ))}
                <a
                  href={planHref("plus")}
                  target="_blank"
                  rel="noreferrer"
                  data-ade-analytics-cta={MARKETING_CTA_LABELS.CHOOSE_PLAN_PLUS}
                  data-ade-analytics-position={POS}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full bg-white px-4 text-[14px] font-semibold text-[color:var(--dx-ink)] transition-colors hover:bg-[color:var(--dx-violet-soft)]"
                >
                  Get Plus <ArrowRight className="h-3.5 w-3.5" />
                </a>
              </div>
            </div>
          </div>
        )}
      </Container>
    </section>
  );
}

function WhatElseIsFreeSection() {
  const mounted = useMounted();
  const { full, withAds } = useLivePricing();
  const freeCredits = full.credits(FREE_PLAN.hours);
  const fullIphone = full.machines.find((machine) => machine.kind === "iphone");
  const adIphone = withAds?.machines.find((machine) => machine.kind === "iphone");
  const fullPhoneMin = fullIphone ? full.timeOn(FREE_PLAN.hours, fullIphone) : 0;
  const adPhoneMin = withAds && adIphone
    ? withAds.timeOn(FREE_PLAN.hours, adIphone)
    : fullIphone
      ? Math.floor(freeCredits / adPriceOf(fullIphone.price.now, AD_DISCOUNT_PCT_DEFAULT))
      : fullPhoneMin;
  const phoneMinutesText = adPhoneMin > fullPhoneMin
    ? `~${formatCount(fullPhoneMin)}–${formatCount(adPhoneMin)} min`
    : `~${formatCount(fullPhoneMin)} min`;

  const cloudTiers = [
    {
      icon: <LinuxMark className="h-5 w-5 text-white" />,
      badge: "Unlimited",
      badgeTone: "bg-emerald-400/15 text-emerald-200 ring-emerald-300/30",
      title: `Unlimited ${SMALL_SIZE.label} Linux hours`,
      body: `${SMALL_SIZE.cpu} CPUs · ${SMALL_SIZE.memoryGb} GB RAM, with ads on (up to ${FREE_PLAN.computerLimit} cloud computers).`,
    },
    {
      icon: <Cloud className="h-5 w-5 text-[color:var(--dx-lilac)]" />,
      badge: "Every month",
      badgeTone: "bg-[color:var(--dx-violet)]/25 text-[color:var(--dx-lilac)] ring-[color:var(--dx-lilac)]/30",
      title: `${formatCount(freeCredits)} free credits / month`,
      body: `Spend on bigger Linux boxes, a Cloud iPhone simulator (${phoneMinutesText}), or a Cloud Mac.`,
    },
    {
      icon: <AppleMark className="h-5 w-5 -translate-y-px text-white" />,
      badge: "$0 on DAEX",
      badgeTone: "bg-white/10 text-white/90 ring-white/20",
      title: "Free cloud iOS & TestFlight builds",
      body: "Compile and ship iOS apps without a Mac (Apple’s $99/yr developer account still required for TestFlight).",
    },
  ];

  const localBullets = [
    {
      lead: "0% markup on your own plans",
      body: "Sign in with the AI subscriptions or API keys you already pay for — pay your providers directly.",
    },
    {
      lead: "No seat fees across your devices",
      body: "Connect every Mac, Windows PC, Linux box and iPhone you own in one synced workspace.",
    },
    {
      lead: "Mix Free Models + your own plans",
      body: "Use Free Models alongside Claude Code, Codex, Cursor, Copilot, OpenCode and more.",
    },
  ];

  return (
    <Sheet tone="char" id="what-else">
      <div aria-hidden className="dx-sheet-bg">
        <img
          src="/images/redesign/mist-dark.webp"
          alt=""
          loading="lazy"
          decoding="async"
          className="absolute inset-x-0 bottom-0 h-[75%] w-full object-cover opacity-80"
        />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.6)_45%,rgba(17,15,26,0.22)_100%)]" />
      </div>
      <Container className="relative py-[clamp(48px,6vw,84px)]">
        <Title
          lines={["More than free models.", "Free cloud & free local."]}
          line={<span>Run agents in {BRAND.CLOUD_NAME} or on the computers you already own.</span>}
          dark
        />

        <div className="mt-9 flex flex-col gap-6">
          {/* Stage 1: Free DAEX Cloud */}
          <Reveal>
            <article className="relative overflow-hidden rounded-[28px] bg-[linear-gradient(135deg,rgba(45,30,104,0.88)_0%,rgba(23,19,42,0.95)_52%,rgba(16,13,32,0.98)_100%)] p-6 shadow-[0_32px_80px_-40px_rgba(4,2,14,0.95)] ring-1 ring-white/[0.14] backdrop-blur-md sm:p-8 lg:p-10">
              <div
                aria-hidden
                className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.34),transparent)] blur-2xl"
              />
              <div className="relative grid grid-cols-1 gap-8 lg:grid-cols-[0.92fr_1.08fr] lg:items-center lg:gap-10">
                <div className="flex flex-col">
                  <div className="inline-flex w-fit items-center gap-2.5 rounded-full bg-white/[0.08] px-3.5 py-1.5 text-[13px] font-semibold text-[color:var(--dx-lilac)] ring-1 ring-white/[0.12]">
                    <LinuxMark className="h-3.5 w-3.5 text-white" />
                    <AppleMark className="h-3.5 w-3.5 -translate-y-px text-white" />
                    <span>{BRAND.CLOUD_NAME} Free</span>
                  </div>
                  <h3 className="mt-4 text-[clamp(26px,2.8vw,38px)] font-semibold leading-[1.06] tracking-[-0.035em] text-white">
                    Free cloud computers.{" "}
                    <span className="dx-free">Linux &amp; macOS.</span>
                  </h3>
                  <p className="mt-3 max-w-[44ch] text-[15.5px] leading-relaxed text-white/75">
                    Close your laptop and your agents keep building in the cloud — with full browsers, desktop screens,
                    iOS simulators and TestFlight builds included on Free.
                  </p>
                  <div className="mt-6 flex flex-wrap items-center gap-3">
                    <Link
                      to="/cloud"
                      data-ade-analytics-feature={MARKETING_FEATURES.VIEW_ADE_CLOUD}
                      className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full bg-white px-5 text-[14.5px] font-semibold text-[color:var(--dx-ink)] transition-colors hover:bg-[color:var(--dx-violet-soft)]"
                    >
                      Explore {BRAND.CLOUD_NAME}
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                    <Link
                      to="/pricing"
                      data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING}
                      className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full bg-white/[0.08] px-4 text-[14.5px] font-semibold text-white/90 ring-1 ring-white/[0.14] transition-colors hover:bg-white/[0.14]"
                    >
                      Plans &amp; credits
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                  </div>
                </div>

                <ul className="flex flex-col gap-3">
                  {cloudTiers.map((tier) => (
                    <li
                      key={tier.title}
                      className="flex items-start gap-4 rounded-[20px] bg-[#0e0b1d]/80 p-4 ring-1 ring-white/[0.1] sm:p-5"
                    >
                      <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[14px] bg-white/[0.07] ring-1 ring-white/[0.12]">
                        {tier.icon}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h4 className="text-[16px] font-semibold tracking-[-0.02em] text-white">
                            {tier.title}
                          </h4>
                          <span
                            className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ring-1 ${tier.badgeTone}`}
                          >
                            {tier.badge}
                          </span>
                        </div>
                        <p className="mt-1 text-[14px] leading-snug text-white/70">{tier.body}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </article>
          </Reveal>

          {/* Stage 2: $0 forever on your own computers */}
          <Reveal delay={80}>
            <article className="relative overflow-hidden rounded-[28px] bg-[linear-gradient(135deg,rgba(19,35,44,0.72)_0%,rgba(22,19,40,0.95)_48%,rgba(16,13,32,0.98)_100%)] p-6 shadow-[0_32px_80px_-40px_rgba(4,2,14,0.95)] ring-1 ring-white/[0.14] backdrop-blur-md sm:p-8 lg:p-10">
              <div
                aria-hidden
                className="pointer-events-none absolute -left-24 -bottom-24 h-72 w-72 rounded-full bg-[radial-gradient(closest-side,rgba(52,211,153,0.18),transparent)] blur-2xl"
              />
              <div className="relative grid grid-cols-1 gap-8 lg:grid-cols-[0.95fr_1.05fr] lg:items-center lg:gap-10">
                <div className="flex flex-col">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="inline-flex items-center rounded-full bg-emerald-400/15 px-3 py-1 text-[12.5px] font-semibold text-emerald-200 ring-1 ring-emerald-300/30">
                      $0 forever
                    </span>
                    <span
                      role="img"
                      aria-label="Mac, Windows, Linux and iPhone"
                      className="inline-flex items-center gap-2.5 rounded-full bg-white/[0.06] px-3 py-1 text-white/80 ring-1 ring-white/[0.1]"
                    >
                      <AppleMark className="h-3.5 w-3.5 -translate-y-px" />
                      <WindowsMark className="h-3.5 w-3.5" />
                      <LinuxMark className="h-3.5 w-3.5" />
                      <Smartphone className="h-3.5 w-3.5" />
                    </span>
                  </div>
                  <h3 className="mt-4 text-[clamp(26px,2.8vw,38px)] font-semibold leading-[1.06] tracking-[-0.035em] text-white">
                    Free on your own computers.
                  </h3>
                  <ul className="mt-5 flex flex-col gap-3.5">
                    {localBullets.map((item) => (
                      <li key={item.lead} className="flex items-start gap-3 text-[15px] leading-snug text-white/75">
                        <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full bg-emerald-400/20 text-emerald-300">
                          <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
                        </span>
                        <span>
                          <strong className="font-semibold text-white">{item.lead}</strong> — {item.body}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-6 flex flex-wrap items-center gap-3">
                    <Link
                      to="/models"
                      className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full bg-white px-5 text-[14.5px] font-semibold text-[color:var(--dx-ink)] transition-colors hover:bg-[color:var(--dx-violet-soft)]"
                    >
                      All {AGENTS.length} agents &amp; 200+ providers
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                    <Link
                      to="/desktop"
                      className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full bg-white/[0.08] px-4 text-[14.5px] font-semibold text-white/90 ring-1 ring-white/[0.14] transition-colors hover:bg-white/[0.14]"
                    >
                      Desktop app
                      <ArrowRight className="h-4 w-4" />
                    </Link>
                  </div>
                </div>

                {/* Live 13-agent provider wall */}
                <div className="rounded-[22px] bg-[#0e0b1d]/85 p-5 ring-1 ring-white/[0.1] sm:p-6">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-4">
                    <span className="text-[14px] font-semibold text-white">
                      {AGENTS.length} coding agents · 200+ providers
                    </span>
                    <span className="inline-flex items-center rounded-full bg-emerald-400/15 px-2.5 py-0.5 text-[12px] font-semibold text-emerald-200 ring-1 ring-emerald-300/25">
                      0% markup
                    </span>
                  </div>
                  <ul
                    aria-label={`All ${AGENTS.length} supported coding agents`}
                    className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-3"
                  >
                    {AGENTS.map((agent) => (
                      <li
                        key={agent.id}
                        className="flex items-center gap-2.5 rounded-[14px] bg-white/[0.05] px-3 py-2.5 ring-1 ring-white/[0.08]"
                      >
                        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[#191430] ring-1 ring-white/[0.1]">
                          {mounted && <ProviderMark provider={agent} className="h-4 w-4" />}
                        </span>
                        <span className="truncate text-[13.5px] font-medium text-white/90">{agent.name}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </article>
          </Reveal>
        </div>
      </Container>
    </Sheet>
  );
}

function HonestLimitsSection() {
  const rules = [
    {
      Icon: Megaphone,
      title: "Paid for by ads in Free Models chats",
      body: `Free Models and ad-supported Small Linux show a clearly labeled Sponsored card in chat. Chats using your own AI plans on your own computers never show ads.`,
    },
    {
      Icon: Globe,
      title: "US, Canada, UK & Australia",
      body: `Free Models and ad-supported Small Linux are available in the US, Canada, the UK and Australia. Local ${BRAND.NAME} with your own subscriptions is $0 worldwide.`,
    },
    {
      Icon: KeyRound,
      title: "No GitHub or card to start",
      body: `Start right away with just a ${BRAND.NAME} account. Connect a GitHub account at least ${FREE_RULES.githubMinAgeDays} days old — or add a card (no charge) — to raise the smaller initial daily Free Models limit.`,
    },
    {
      Icon: MessageSquare,
      title: "Chats only, open on screen",
      body: `Free Models run in ${BRAND.NAME} chats while the chat is open on screen — not in terminal sessions or unattended background automations.`,
    },
  ];

  return (
    <section id="limits" className="dx-sheet dx-sheet-paper relative scroll-mt-24 text-[color:var(--dx-ink)]">
      <Container className="py-[clamp(48px,6vw,84px)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <Title
            lines={["How it’s free.", "No hidden catch."]}
            line={<span>Plain rules for Free Models and ad-supported cloud computers.</span>}
          />
          <Link
            to="/privacy"
            className="group inline-flex min-h-[42px] w-fit items-center gap-2 rounded-full bg-white px-4 text-[14px] font-semibold text-[color:var(--dx-violet-ink)] shadow-[0_1px_2px_rgba(20,17,31,0.06)] ring-1 ring-[color:var(--dx-hair-2)] transition-colors hover:bg-[color:var(--dx-violet-soft)]"
          >
            <ShieldCheck className="h-4 w-4" />
            Ads &amp; privacy details
            <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
          </Link>
        </div>

        <ul className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2">
          {rules.map(({ Icon, title, body }) => (
            <li
              key={title}
              className="flex items-start gap-4 rounded-[20px] bg-white p-5 shadow-[0_1px_2px_rgba(20,17,31,0.05),0_18px_36px_-26px_rgba(20,17,31,0.22)] ring-1 ring-[color:var(--dx-hair)] sm:p-6"
            >
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] bg-[color:var(--dx-violet-soft)] text-[color:var(--dx-violet-ink)]">
                <Icon className="h-[18px] w-[18px]" />
              </span>
              <div className="min-w-0">
                <h3 className="text-[16.5px] font-semibold tracking-[-0.02em] text-[color:var(--dx-ink)]">
                  {title}
                </h3>
                <p className="mt-1.5 text-[14.5px] leading-relaxed text-[color:var(--dx-ink-2)]">{body}</p>
              </div>
            </li>
          ))}
        </ul>
      </Container>
    </section>
  );
}

export function FreePage() {
  useDocumentTitle(`Free AI coding models & cloud computers — ${BRAND.NAME}`);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["Free AI models.", "Free cloud computers."]}
        lead={
          <>
            <span>
              {ALL_PLAN_MODELS.length} coding models with no AI account or key, plus free cloud Linux, Mac and iPhone.
            </span>
            <span>
              Or bring your own subscriptions on your own computers — <span className="dx-free">$0 forever</span>.
            </span>
          </>
        }
        ctas={<AdVisitorCtas position={POS} />}
        note="No GitHub or credit card required to start · Free Models available in US, Canada, UK & Australia"
        media={<HeroGlance />}
        mediaClass="w-full"
        tilt={false}
        bank={false}
      />

      <ModelLineupSection />
      <WhatElseIsFreeSection />
      <HonestLimitsSection />

      <ProductFinal
        title={["Start coding free.", "No card required."]}
        primary={<AdVisitorCtas position={POS} />}
        link={
          <span className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 py-1 text-[14.5px]">
            <Link
              to="/pricing"
              data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING}
              data-ade-analytics-cta={MARKETING_CTA_LABELS.VIEW_PRICING}
              data-ade-analytics-position={POS}
              className="inline-flex items-center gap-1 font-semibold text-[color:var(--dx-lilac)] transition-colors hover:text-white"
            >
              Compare all plans <ArrowRight className="h-3.5 w-3.5" />
            </Link>
            <span aria-hidden className="hidden text-white/30 sm:inline">·</span>
            <Link
              to="/models"
              className="inline-flex items-center gap-1 font-semibold text-white/80 transition-colors hover:text-white"
            >
              All {AGENTS.length} agents &amp; 200+ providers <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </span>
        }
      />
    </div>
  );
}
