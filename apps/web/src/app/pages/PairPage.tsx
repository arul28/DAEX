import { ArrowRight, ArrowUpRight, Monitor, QrCode, Smartphone, Sparkles } from "lucide-react";

import { Badge } from "../../components/Badge";
import { LinkButton } from "../../components/LinkButton";
import { Page } from "../../components/Page";
import { Reveal } from "../../components/Reveal";
import { Section } from "../../components/Section";
import { LINKS } from "../../lib/links";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import {
  ANALYTICS_CTA_ATTRIBUTE,
  ANALYTICS_CTA_POSITION_ATTRIBUTE,
  ANALYTICS_FEATURE_ATTRIBUTE,
  MARKETING_CTA_LABELS,
  MARKETING_CTA_POSITIONS,
  MARKETING_FEATURES,
} from "../../lib/marketingAnalytics";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * Landing page for `/pair` (paired with `apps/web/public/pair/index.html`, which
 * serves direct HTTP requests in production with the iOS App Clip meta tag).
 *
 * The DAEX desktop app encodes phone-pairing payloads as
 * `https://ade-app.dev/pair#<payload>` inside the desktop app's own QR code.
 * Visitors land on this HTML in three distinct ways:
 *   1. On an iPhone without the DAEX app after scanning the desktop QR (`hasFragment && isIos`)
 *   2. On a desktop browser after opening a pairing URL (`hasFragment && !isIos`)
 *   3. Visiting `/pair` directly without a pairing payload (`!hasFragment`)
 *
 * SECURITY: the pairing payload lives ONLY in the URL fragment. This page NEVER
 * reads, parses, copies, logs, or forwards `window.location.hash` — it checks
 * only the boolean `window.location.hash.length > 1` so copy can adapt safely.
 */
export function PairPage() {
  const hasFragment = typeof window !== "undefined" && window.location.hash.length > 1;
  const isIos = typeof navigator !== "undefined" && /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const finishingOnIphone = hasFragment && isIos;

  useDocumentTitle(
    finishingOnIphone ? `Get ${BRAND.NAME} for iPhone` : `Pair your iPhone with ${BRAND.NAME}`,
  );

  const heading = hasFragment
    ? isIos
      ? `Get ${BRAND.NAME} for iPhone.`
      : "Open this pairing link on your iPhone."
    : `Pair your iPhone with ${BRAND.NAME}.`;

  const lead = hasFragment
    ? isIos
      ? `Install ${BRAND.NAME} for iPhone below, then scan the pairing QR code shown inside ${BRAND.NAME} on your computer to finish connecting.`
      : `This link connects an iPhone to your computer. Scan the pairing QR code shown inside the ${BRAND.NAME} desktop app with your iPhone camera, or sign in with the same ${BRAND.NAME} account on both devices.`
    : `Sign in with the same ${BRAND.NAME} account on your iPhone and computer to pair automatically — or scan the pairing QR code displayed inside the ${BRAND.NAME} desktop app on your computer.`;

  const webLinkAnalytics = {
    [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.OPEN_WEB_CLIENT,
    [ANALYTICS_CTA_ATTRIBUTE]: MARKETING_CTA_LABELS.OPEN_WEB_CLIENT,
    [ANALYTICS_CTA_POSITION_ATTRIBUTE]: MARKETING_CTA_POSITIONS.PAIR_PAGE,
  };

  return (
    <Page>
      <Section className="pt-20 sm:pt-24">
        <div className="mx-auto max-w-2xl">
          <Reveal>
            <Badge className="bg-card/50">
              <Smartphone className="h-4 w-4" />
              iPhone pairing
            </Badge>
          </Reveal>
          <Reveal delay={0.05}>
            <h1 className="mt-5 text-balance text-4xl font-semibold leading-[1.08] tracking-tight text-fg sm:text-5xl">
              {heading}
            </h1>
          </Reveal>
          <Reveal delay={0.08}>
            <p className="mt-5 text-pretty text-base leading-relaxed text-muted-fg sm:text-lg">
              {lead}
            </p>
          </Reveal>

          <Reveal delay={0.1}>
            <div className="mt-8 rounded-2xl border border-border/70 bg-card/50 p-5 sm:p-6">
              <div className="flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-muted-fg">
                <QrCode className="h-3.5 w-3.5" />
                {finishingOnIphone ? "How to finish pairing" : "Where to find your pairing QR code"}
              </div>
              {finishingOnIphone ? (
                <ol className="mt-4 space-y-3.5 text-sm leading-relaxed text-muted-fg">
                  <li className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg">
                      1
                    </span>
                    <span>
                      <strong className="font-medium text-fg">Install {BRAND.NAME} for iPhone</strong> using the
                      button below (or tap the {BRAND.NAME} banner at the top of Safari).
                    </span>
                  </li>
                  <li className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg">
                      2
                    </span>
                    <span>
                      <strong className="font-medium text-fg">Scan the QR code again</strong> from your computer (under{" "}
                      <strong className="font-medium text-fg">Connections → Phone</strong> in {BRAND.NAME} Desktop) and
                      confirm the pairing code shown on your computer.
                    </span>
                  </li>
                  <li className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg">
                      3
                    </span>
                    <span>
                      <strong className="font-medium text-fg">Or sign in with your {BRAND.NAME} account:</strong>{" "}
                      using the same account on iPhone and desktop connects your computers automatically.
                    </span>
                  </li>
                </ol>
              ) : (
                <ol className="mt-4 space-y-3.5 text-sm leading-relaxed text-muted-fg">
                  <li className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg">
                      1
                    </span>
                    <span>
                      <strong className="font-medium text-fg">Open {BRAND.NAME} on your computer</strong> — the
                      pairing QR code is generated locally inside the desktop app (click{" "}
                      <strong className="font-medium text-fg">Connections → Phone</strong> in the top bar), never on
                      this web page.
                    </span>
                  </li>
                  <li className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg">
                      2
                    </span>
                    <span>
                      <strong className="font-medium text-fg">Install {BRAND.NAME} on your iPhone</strong> and scan
                      the QR code shown in the desktop app with your iPhone Camera, then confirm the pairing code
                      displayed on your computer.
                    </span>
                  </li>
                  <li className="flex items-start gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-border bg-bg text-xs font-semibold text-fg">
                      3
                    </span>
                    <span>
                      <strong className="font-medium text-fg">No QR needed with a {BRAND.NAME} account:</strong>{" "}
                      sign into the same account on desktop and iPhone and your computers appear automatically.
                    </span>
                  </li>
                </ol>
              )}
              <div className="mt-4 flex items-center gap-2 border-t border-border/60 pt-3.5 text-xs text-muted-fg">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-fg/70" />
                <span>
                  Need to check your computers from a browser instead? {BRAND.NAME} Web works on any device without
                  pairing.
                </span>
              </div>
            </div>
          </Reveal>

          <Reveal delay={0.14}>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <LinkButton
                to={LINKS.ios}
                analyticsFeature={MARKETING_FEATURES.DOWNLOAD_IOS}
                analyticsCta={MARKETING_CTA_LABELS.DOWNLOAD_IOS}
                analyticsPosition={MARKETING_CTA_POSITIONS.PAIR_PAGE}
                size="lg"
                variant="primary"
              >
                Get {BRAND.NAME} for iPhone <ArrowRight className="h-4 w-4" />
              </LinkButton>
              {!isIos ? (
                <LinkButton
                  to="/desktop"
                  analyticsFeature={MARKETING_FEATURES.VIEW_DOWNLOAD_PAGE}
                  analyticsPosition={MARKETING_CTA_POSITIONS.PAIR_PAGE}
                  size="lg"
                  variant="secondary"
                >
                  <Monitor className="h-4 w-4" />
                  Get {BRAND.NAME} Desktop
                </LinkButton>
              ) : null}
              <a
                href={LINKS.webClient}
                {...webLinkAnalytics}
                target="_blank"
                rel="noreferrer"
                referrerPolicy="no-referrer"
                className="focus-ring inline-flex items-center gap-1 rounded-md px-1 text-sm font-medium text-muted-fg underline-offset-4 transition-colors hover:text-fg hover:underline"
              >
                Open {BRAND.NAME} Web instead <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
            </div>
          </Reveal>
        </div>
      </Section>
    </Page>
  );
}
