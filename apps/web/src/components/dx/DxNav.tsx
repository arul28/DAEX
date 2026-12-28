import { useEffect, useRef, useState, type ComponentType } from "react";
import { Link, useLocation } from "react-router-dom";
import { ArrowRight, ArrowUpRight, Bot, CreditCard, Download, ChevronDown, Cloud, FlaskConical, Globe, GitPullRequest, Layers, Menu, Monitor, Smartphone, Sparkles, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { GithubStars, ProductHuntBadge, useGithubStars } from "./Community";
import { UpstreamMark } from "./UpstreamMark";
import { LINKS } from "../../lib/links";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS, MARKETING_FEATURES, type MarketingFeature } from "../../lib/marketingAnalytics";
import { usePhone, usePlatform } from "../../lib/usePlatform";
import { useInstallDialog } from "../install/InstallDialogProvider";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { ALL_PLAN_MODELS, UNLIMITED_FREE_MODELS } from "../../lib/freeModels";
import { useAdVisitor } from "../../lib/adVisitor";
import { CLOUD_SIGNUP_HREF, downloadCtaFor } from "./ctas";

/** The DAEX mark and wordmark, at a size that holds its own. */
export function DxLogo({ className }: { className?: string }) {
  return (
    <Link to="/" aria-label={`${BRAND.NAME} home`} className={cn("inline-flex h-10 shrink-0 items-center gap-2.5 rounded-lg leading-none", className)}>
      <img src="/icon-flat.png" alt="" aria-hidden width={32} height={32} className="h-8 w-8 rounded-[9px] shadow-[0_0_0_1px_rgba(255,255,255,0.16),0_0_22px_rgba(124,92,255,0.75)]" />
      <span className="text-[22px] font-bold leading-none tracking-[-0.04em] text-white [text-shadow:0_0_22px_rgba(150,120,255,0.85)]">{BRAND.NAME}</span>
    </Link>
  );
}

/** `mark`: the icon is a picture of its own and fills the tile. */
type Item = { label: string; note: string; to: string; icon: ComponentType<{ className?: string; strokeWidth?: string | number }>; mark?: boolean; feature?: MarketingFeature };

/** Three balanced groups (Surfaces, Cloud & iOS, Agents & tools) + featured spotlight card. */
const PRODUCT: Array<{ title: string; items: Item[] }> = [
  {
    title: "Surfaces",
    items: [
      { label: "Desktop", note: "Mac, Windows and Linux", to: "/desktop", icon: Monitor },
      { label: "Web", note: "Every computer in any browser tab", to: "/web", icon: Globe },
      { label: "iPhone", note: "Answer agents anywhere", to: LINKS.ios, icon: Smartphone, feature: MARKETING_FEATURES.DOWNLOAD_IOS },
    ],
  },
  {
    title: "Cloud & iOS",
    items: [
      { label: "Cloud computers", note: "Free Linux & macOS boxes", to: "/cloud", icon: Cloud, feature: MARKETING_FEATURES.VIEW_ADE_CLOUD },
      { label: "Ship iOS apps", note: "No Mac or Xcode needed", to: "/ios-apps", icon: Smartphone, feature: MARKETING_FEATURES.VIEW_ADE_CLOUD },
      { label: "Plans & credits", note: "Free local + free cloud tier", to: "/pricing", icon: CreditCard, feature: MARKETING_FEATURES.VIEW_PRICING },
    ],
  },
  {
    title: "Agents & tools",
    items: [
      { label: "Agents and models", note: "13 agents, 200+ providers", to: "/models", icon: Layers },
      { label: "Free Models", note: `${ALL_PLAN_MODELS.length} models (${UNLIMITED_FREE_MODELS.length} unlimited), no key`, to: "/free", icon: Sparkles },
      { label: "Scouts", note: "Always-on helpers on a clock", to: "/scouts", icon: Bot },
      { label: "Agent testing", note: "Browsers, simulators & proof", to: "/testing", icon: FlaskConical },
      { label: "PRs and automations", note: "Lanes, checks & merges", to: "/prs", icon: GitPullRequest },
      { label: "Upstream", note: "Fix open source issues", to: "/upstream", icon: UpstreamMark, mark: true },
    ],
  },
];

function NavItem({ item, onPick, className }: { item: Item; onPick: () => void; className: string }) {
  const Icon = item.icon;
  return (
    <Link to={item.to} data-ade-analytics-feature={item.feature} onClick={onPick} className={cn("group flex items-start gap-3", className)}>
      <span className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-white/[0.06] text-[color:var(--dx-lilac)] transition-colors group-hover:bg-[color:var(--dx-violet)] group-hover:text-white">
        {item.mark ? <Icon className="h-full w-full" /> : <Icon className="h-[18px] w-[18px]" strokeWidth={1.8} />}
      </span>
      <span className="min-w-0">
        <span className="block text-[15px] font-medium leading-tight text-white">{item.label}</span>
        <span className="mt-1 block text-[13px] leading-snug text-white/50">{item.note}</span>
      </span>
    </Link>
  );
}

/** The one piece of news: short, with a bright chip and one slow sweep of light. */
function AnnouncementBar() {
  return (
    <Link
      to="/ios-apps"
      data-ade-analytics-cta={MARKETING_CTA_LABELS.IOS_SPOTLIGHT}
      data-ade-analytics-position={MARKETING_CTA_POSITIONS.NAVBAR}
      className="dx-announce group relative flex h-10 items-center justify-center gap-3 overflow-hidden px-4 text-[14px] font-semibold text-white"
    >
      <span className="rounded-full bg-white px-2.5 py-0.5 text-[12px] font-bold text-[color:var(--dx-violet-ink)] shadow-[0_0_18px_rgba(255,255,255,0.6)]">New</span>
      <span className="truncate max-sm:hidden">Build and ship iOS apps without a Mac, for free</span>
      <span className="text-[13px] sm:hidden">Ship iOS apps free without a Mac</span>
      <ArrowRight className="h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5" />
    </Link>
  );
}

function NavStartFree({ className, onClick }: { className: string; onClick?: () => void }) {
  return (
    <a
      href={CLOUD_SIGNUP_HREF}
      onClick={onClick}
      data-ade-analytics-cta={MARKETING_CTA_LABELS.CLOUD_SIGNUP}
      data-ade-analytics-position={MARKETING_CTA_POSITIONS.NAVBAR}
      className={className}
    >
      Start free
      <ArrowRight className="h-4 w-4" strokeWidth={2.2} />
    </a>
  );
}

/**
 * The header for the home page and /pricing: the announcement strip, the
 * mark, a Product mega-menu, Pricing and Docs, then Open Web and Download
 * (an ad visitor gets one "Start free" sign-up instead of both).
 */
export function DxNav() {
  const { openInstall, openPhone } = useInstallDialog();
  const stars = useGithubStars();
  const platform = usePlatform();
  const phone = usePhone();
  const adVisitor = useAdVisitor();
  const location = useLocation();
  const [mega, setMega] = useState(false);
  const [menu, setMenu] = useState(false);
  const closeTimer = useRef<number | null>(null);
  const megaRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMega(false);
    setMenu(false);
  }, [location.pathname, location.hash]);

  useEffect(() => {
    if (!mega && !menu) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMega(false);
        setMenu(false);
      }
    };
    const onDown = (event: PointerEvent) => {
      if (mega && megaRef.current && !megaRef.current.contains(event.target as Node)) setMega(false);
    };
    const mq = window.matchMedia("(min-width: 960px)");
    const onBreakpoint = (event: MediaQueryListEvent | MediaQueryList) => {
      if (event.matches) setMenu(false);
      else setMega(false);
    };
    onBreakpoint(mq);
    mq.addEventListener("change", onBreakpoint);
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown);
    const previous = document.body.style.overflow;
    if (menu && !mq.matches) document.body.style.overflow = "hidden";
    return () => {
      mq.removeEventListener("change", onBreakpoint);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onDown);
      document.body.style.overflow = previous;
    };
  }, [mega, menu]);

  useEffect(() => () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
  }, []);

  const open = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    setMega(true);
  };
  const closeSoon = () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setMega(false), 140);
  };
  const download = () => (phone ? openPhone(phone) : openInstall(platform));
  const onPricing = location.pathname === "/pricing";
  const onProduct = PRODUCT.some((g) => g.items.some((item) => location.pathname === item.to.split("#")[0]));
  const link = "inline-flex h-10 items-center rounded-full px-3.5 text-[15px] font-medium leading-none text-white/85 transition-colors hover:text-white";
  const activeLink = "bg-white/[0.12] text-white ring-1 ring-white/[0.15]";

  return (
    <>
      <AnnouncementBar />
      <header className="dx-navbar sticky top-0 z-50 -mb-[var(--dx-nav-h)] h-[var(--dx-nav-h)] px-3 pt-3 sm:px-5" ref={megaRef} onPointerLeave={(e) => e.pointerType === "mouse" && closeSoon()}>
        <div className="relative mx-auto flex h-[58px] max-w-[1180px] items-center justify-between gap-4 rounded-full bg-[#150f2e]/[0.93] pl-4 pr-2.5 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(201,184,255,0.16),0_18px_50px_-18px_rgba(109,74,255,0.6)] backdrop-blur-xl backdrop-saturate-150 sm:pl-5">
          <div className="flex items-center gap-5 lg:gap-7">
            <DxLogo />
            <nav aria-label="Main" className="hidden items-center gap-1 min-[960px]:flex">
              <button
                type="button"
                aria-expanded={mega}
                aria-controls="dx-product"
                onClick={() => setMega((v) => !v)}
                onPointerEnter={(e) => e.pointerType === "mouse" && open()}
                className={cn(link, "gap-1", (mega || onProduct) && activeLink)}
              >
                Product <ChevronDown className={cn("h-4 w-4 transition-transform duration-300", mega && "rotate-180")} />
              </button>
              <Link to="/pricing" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING} aria-current={onPricing ? "page" : undefined} className={cn(link, onPricing && activeLink)} onPointerEnter={closeSoon}>
                Pricing
              </Link>
              <a href={LINKS.docs} target="_blank" rel="noreferrer" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_DOCS} className={link} onPointerEnter={closeSoon}>
                Docs
              </a>
            </nav>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
            <div className="mr-2 hidden min-[1160px]:flex">
              <ProductHuntBadge />
            </div>
            <div className="hidden min-[960px]:flex">
              <GithubStars stars={stars} />
            </div>
            {adVisitor ? (
              <NavStartFree className="dx-btn dx-btn-violet dx-btn-sm !h-10 !rounded-full !px-4 leading-none" />
            ) : (
              <>
                <a
                  href={LINKS.webClient}
                  target="_blank"
                  rel="noreferrer"
                  data-ade-analytics-feature={MARKETING_FEATURES.OPEN_WEB_CLIENT}
                  data-ade-analytics-cta={MARKETING_CTA_LABELS.OPEN_WEB_CLIENT}
                  data-ade-analytics-position={MARKETING_CTA_POSITIONS.NAVBAR}
                  className="hidden h-10 items-center gap-1.5 rounded-full px-3.5 text-[14.5px] font-medium leading-none text-white/85 transition-colors hover:bg-white/[0.06] hover:text-white sm:inline-flex"
                >
                  <Globe className="h-4 w-4" strokeWidth={2} /> Open Web
                </a>
                <button
                  type="button"
                  onClick={download}
                  data-ade-analytics-cta={downloadCtaFor(platform, phone)}
                  data-ade-analytics-position={MARKETING_CTA_POSITIONS.NAVBAR}
                  className="dx-btn dx-btn-violet dx-btn-sm !h-10 !rounded-full !px-4 leading-none"
                >
                  <Download className="h-4 w-4" strokeWidth={2.2} />
                  {phone ? "Get the app" : "Download"}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setMenu((v) => !v)}
              aria-label={menu ? "Close menu" : "Open menu"}
              aria-expanded={menu}
              aria-controls="dx-menu"
              className="inline-flex h-10 w-10 items-center justify-center rounded-full text-white hover:bg-white/10 min-[960px]:hidden"
            >
              {menu ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
            </button>
          </div>
        </div>

        {/* Product: four columns and the newest page, in a floating panel (icons render once open so SSR stays lean). */}
        <div
          id="dx-product"
          className={cn(
            "absolute inset-x-3 top-[calc(100%+10px)] mx-auto hidden max-w-[1280px] origin-top rounded-[26px] bg-[#130f24]/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_0_0_1px_rgba(201,184,255,0.14),0_40px_100px_-30px_rgba(4,2,14,0.9)] backdrop-blur-xl transition-[opacity,transform] duration-300 [transition-timing-function:var(--dx-ease)] min-[960px]:block sm:inset-x-5",
            mega ? "translate-y-0 opacity-100" : "pointer-events-none -translate-y-2 opacity-0",
          )}
          onPointerEnter={(e) => e.pointerType === "mouse" && open()}
          aria-hidden={!mega}
        >
          {mega && (
          <div className="grid grid-cols-[minmax(0,0.88fr)_minmax(0,0.92fr)_minmax(0,1.45fr)_minmax(0,1.05fr)] gap-6 p-6">
            {PRODUCT.map((group) => (
              <div key={group.title}>
                <p className="mb-2 px-1 text-[13px] font-semibold text-white/45">{group.title}</p>
                <ul className={cn("grid gap-0.5", group.items.length > 3 ? "grid-cols-2 gap-x-2" : "grid-cols-1")}>
                  {group.items.map((item) => (
                    <li key={item.label}>
                      <NavItem item={item} onPick={() => setMega(false)} className="rounded-2xl px-1.5 py-2 transition-colors hover:bg-white/[0.05]" />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            <Link
              to="/ios-apps"
              data-ade-analytics-feature={MARKETING_FEATURES.VIEW_ADE_CLOUD}
              onClick={() => setMega(false)}
              className="group relative flex flex-col overflow-hidden rounded-[18px] bg-[linear-gradient(160deg,#2c1f62,#1a1238_60%,#120d26)] p-4"
            >
              <img src="/images/redesign/art/devices-poster.webp" alt="" aria-hidden width={1440} height={864} loading="lazy" className="w-full rounded-[10px] shadow-[0_20px_40px_-20px_rgba(0,0,0,0.8)] transition-transform duration-500 group-hover:-translate-y-0.5" />
              <span className="mt-4 text-[12px] font-semibold text-[color:var(--dx-lilac)]">Free · Zero Mac setup</span>
              <span className="mt-1 text-[16px] font-semibold leading-tight text-white">Build &amp; ship iOS apps</span>
              <span className="mt-1 text-[13px] leading-snug text-white/60">Preview on a Cloud iPhone and ship straight to TestFlight.</span>
            </Link>
          </div>
          )}
        </div>
        {mega && <div aria-hidden className="fixed inset-0 -z-20 hidden bg-[#0b0910]/40 backdrop-blur-[6px] min-[960px]:block" />}

        {menu && (
          <div className="absolute inset-x-0 top-full z-40 h-[calc(100dvh-var(--dx-nav-h))] overflow-y-auto overscroll-contain bg-[#110f1a] min-[960px]:hidden">
            <nav id="dx-menu" aria-label="Main" className="px-5 pb-20 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-4">
                <GithubStars stars={stars} drawer />
                <ProductHuntBadge />
              </div>
              {PRODUCT.map((group) => (
                <div key={group.title} className="border-b border-white/[0.08] py-4">
                  <p className="mb-1 text-[13px] font-semibold text-white/50">{group.title}</p>
                  <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 sm:gap-x-4">
                    {group.items.map((item) => (
                      <NavItem key={item.label} item={item} onPick={() => setMenu(false)} className="py-2" />
                    ))}
                  </div>
                </div>
              ))}
              <Link to="/pricing" onClick={() => setMenu(false)} data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING} className="flex items-center justify-between border-b border-white/[0.08] py-4 text-[22px] font-semibold tracking-[-0.03em] text-white">
                Pricing <ArrowRight className="h-5 w-5 text-white/40" />
              </Link>
              <a href={LINKS.docs} target="_blank" rel="noreferrer" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_DOCS} className="flex items-center justify-between border-b border-white/[0.08] py-4 text-[22px] font-semibold tracking-[-0.03em] text-white">
                Docs <ArrowUpRight className="h-5 w-5 text-white/40" />
              </a>
              {adVisitor && (
                <div className="pt-5">
                  <NavStartFree onClick={() => setMenu(false)} className="dx-btn dx-btn-violet w-full justify-center" />
                </div>
              )}
            </nav>
          </div>
        )}
      </header>
    </>
  );
}
