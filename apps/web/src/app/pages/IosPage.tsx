import type { ReactNode } from "react";
import { ArrowUpRight, Check } from "lucide-react";

import { Page } from "../../components/Page";
import { Reveal } from "../../components/Reveal";
import { Section } from "../../components/Section";
import { AppleMark } from "../../components/home/marks";
import { cn } from "../../lib/cn";
import { LINKS } from "../../lib/links";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import {
  ANALYTICS_CTA_ATTRIBUTE,
  ANALYTICS_CTA_POSITION_ATTRIBUTE,
  ANALYTICS_FEATURE_ATTRIBUTE,
  MARKETING_CTA_LABELS,
  MARKETING_CTA_POSITIONS,
  MARKETING_FEATURES,
  type MarketingCtaLabel,
} from "../../lib/marketingAnalytics";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * `daex.dev/ios`: the one page every "get the iPhone app" link opens (the
 * site, the docs, the README, the desktop app's QR code). Two choices: the
 * App Store app first, then DAEX Beta on TestFlight.
 *
 * The stable app's old TestFlight link stays open for the installs made from
 * it (their update prompt opens it). No page links to it: new people get the
 * App Store.
 */
export function IosPage() {
  useDocumentTitle(`${BRAND.NAME} for iPhone`);

  return (
    <Page>
      <Section className="pb-20 pt-14 sm:pb-24 sm:pt-20">
        <div className="mx-auto max-w-[880px]">
          <Reveal>
            <p className="m-0 inline-flex items-center gap-3 text-[11px] uppercase tracking-[0.3em] text-[color:var(--color-violet-bright)]">
              <span aria-hidden className="inline-block h-px w-6 bg-[color:var(--color-hairline-strong)]" />
              iPhone app
            </p>
          </Reveal>
          <Reveal delay={0.05}>
            <h1
              className="mt-4 font-serif font-normal text-white"
              style={{ fontSize: "clamp(38px, 5vw, 60px)", lineHeight: 1.02, letterSpacing: "-0.02em" }}
            >
              {BRAND.NAME} for <em className="italic text-[color:var(--color-violet-bright)]">iPhone</em>.
            </h1>
          </Reveal>
          <Reveal delay={0.1}>
            <p className="mt-4 max-w-[560px] text-pretty text-[16px] leading-[1.55] text-white/65 sm:text-[17px]">
              Your agents, on your phone. Read a chat as it runs, send the next message, answer an
              approval, and review or merge the pull request, on your computers and {BRAND.CLOUD_NAME}.
            </p>
          </Reveal>

          <div className="mt-10 grid gap-4 sm:grid-cols-2 sm:gap-5">
            <Reveal delay={0.14}>
              <Choice
                recommended
                icon="/images/ios/daex-app-icon.png"
                name={BRAND.NAME}
                summary="The stable app. Most people want this one."
                points={["Free on the App Store", "Updates with each stable release"]}
                href={LINKS.iosAppStore}
                cta={MARKETING_CTA_LABELS.DOWNLOAD_IOS_APP_STORE}
                button={
                  <>
                    <AppleMark className="h-[17px] w-[17px]" /> Get it on the App Store
                  </>
                }
              />
            </Reveal>
            <Reveal delay={0.18}>
              <Choice
                icon="/images/ios/daex-beta-app-icon.png"
                name={`${BRAND.NAME} Beta`}
                summary="The newest builds first, on TestFlight."
                points={[
                  "Updates with every beta",
                  `Installs beside ${BRAND.NAME}, with its own data`,
                ]}
                href={LINKS.iosBetaTestFlight}
                cta={MARKETING_CTA_LABELS.JOIN_IOS_BETA}
                button={<>Join the beta on TestFlight</>}
              />
            </Reveal>
          </div>

          <Reveal delay={0.22}>
            <p className="mt-8 text-[14px] leading-[1.55] text-white/50">
              Both apps sign in to the same account and reach every machine.{" "}
              <a
                href={LINKS.docs + "/tools/ios-companion"}
                data-ade-analytics-feature={MARKETING_FEATURES.VIEW_DOCS}
                className="focus-ring rounded-sm text-white/70 underline decoration-white/20 underline-offset-4 transition-colors hover:text-white"
              >
                How the iPhone app works
              </a>
              <span aria-hidden> · </span>
              <a
                href={LINKS.webClient}
                target="_blank"
                rel="noreferrer"
                {...{
                  [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.OPEN_WEB_CLIENT,
                  [ANALYTICS_CTA_ATTRIBUTE]: MARKETING_CTA_LABELS.OPEN_WEB_CLIENT,
                  [ANALYTICS_CTA_POSITION_ATTRIBUTE]: MARKETING_CTA_POSITIONS.IOS_PAGE,
                }}
                className="focus-ring rounded-sm text-white/70 underline decoration-white/20 underline-offset-4 transition-colors hover:text-white"
              >
                No iPhone? Use the web app
              </a>
            </p>
          </Reveal>
        </div>
      </Section>
    </Page>
  );
}

function Choice({
  recommended,
  icon,
  name,
  summary,
  points,
  href,
  cta,
  button,
}: {
  recommended?: boolean;
  icon: string;
  name: string;
  summary: string;
  points: string[];
  href: string;
  cta: MarketingCtaLabel;
  button: ReactNode;
}) {
  return (
    <div
      className={cn(
        "relative flex h-full flex-col rounded-[18px] border p-5 sm:p-6",
        recommended
          ? "border-[color:var(--color-violet-bright)]/45 bg-[linear-gradient(180deg,rgba(124,58,237,0.16),rgba(124,58,237,0.04))] shadow-[0_18px_60px_rgba(124,58,237,0.18)]"
          : "border-white/10 bg-white/[0.025]",
      )}
    >
      <div className="flex items-center gap-4">
        <img
          src={icon}
          alt=""
          width={64}
          height={64}
          className="h-16 w-16 shrink-0 rounded-[15px] shadow-[0_6px_20px_rgba(0,0,0,0.45)] ring-1 ring-white/10"
        />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="m-0 text-[20px] font-semibold tracking-[-0.01em] text-white">{name}</h2>
            {recommended ? (
              <span className="rounded-full bg-[color:var(--color-violet-bright)]/20 px-2.5 py-0.5 text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[color:var(--color-violet-bright)]">
                Recommended
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-[14.5px] leading-[1.45] text-white/65">{summary}</p>
        </div>
      </div>

      <ul className="mt-5 flex flex-1 list-none flex-col gap-2 p-0 text-[14px] text-white/70">
        {points.map((point) => (
          <li key={point} className="flex items-start gap-2">
            <Check aria-hidden className="mt-[3px] h-4 w-4 shrink-0 text-white/45" />
            {point}
          </li>
        ))}
      </ul>

      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        {...{
          [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.DOWNLOAD_IOS,
          [ANALYTICS_CTA_ATTRIBUTE]: cta,
          [ANALYTICS_CTA_POSITION_ATTRIBUTE]: MARKETING_CTA_POSITIONS.IOS_PAGE,
        }}
        className={cn(
          "focus-ring mt-6 inline-flex min-h-[50px] w-full items-center justify-center gap-2 rounded-full px-5 text-[15px] font-semibold transition-all hover:-translate-y-px",
          recommended
            ? "bg-white text-black shadow-[0_10px_40px_rgba(167,139,250,0.35)] hover:bg-white/90"
            : "border border-white/15 bg-white/[0.04] text-white/85 hover:border-white/35 hover:bg-white/[0.08] hover:text-white",
        )}
      >
        {button}
        <ArrowUpRight aria-hidden className="h-4 w-4 shrink-0 opacity-70" />
      </a>
    </div>
  );
}
