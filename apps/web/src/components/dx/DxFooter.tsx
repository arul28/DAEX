import { useEffect } from "react";
import { Link } from "react-router-dom";
import { LINKS } from "../../lib/links";
import { ProductHuntBadge } from "./Community";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS, MARKETING_FEATURES } from "../../lib/marketingAnalytics";
import { reducedMotion } from "../../lib/scrollFrame";
import { useInstallDialog } from "../install/InstallDialogProvider";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { DxLogo } from "./DxNav";
import { DownloadButton, OpenWebButton } from "./ctas";
import { Container } from "./Section";
import { useInView } from "./useInView";

const linkClass = "w-fit text-[15px] text-white/75 transition-colors hover:text-white";

/** The footer: link columns in an architectural frame, then the wordmark the width of the page. */
export function DxFooter() {
  const { openInstall } = useInstallDialog();
  const { ref, inView } = useInView<HTMLDivElement>({ threshold: 0.2, live: true });
  const position = MARKETING_CTA_POSITIONS.FOOTER;

  useEffect(() => {
    const node = ref.current;
    if (!node || reducedMotion() || !window.matchMedia("(pointer: fine)").matches) return;
    let frame = 0;
    const target = { x: 0.5, y: 0.5 };
    const current = { x: 0.5, y: 0.5 };
    const step = () => {
      current.x += (target.x - current.x) * 0.14;
      current.y += (target.y - current.y) * 0.14;
      node.style.setProperty("--wx", `${(current.x * 100).toFixed(2)}%`);
      node.style.setProperty("--wy", `${(current.y * 100).toFixed(2)}%`);
      frame = Math.abs(target.x - current.x) + Math.abs(target.y - current.y) > 0.001 ? requestAnimationFrame(step) : 0;
    };
    const onMove = (event: PointerEvent) => {
      const r = node.getBoundingClientRect();
      target.x = Math.min(1, Math.max(0, (event.clientX - r.left) / r.width));
      target.y = Math.min(1, Math.max(0, (event.clientY - r.top) / r.height));
      if (!frame) frame = requestAnimationFrame(step);
    };
    node.addEventListener("pointermove", onMove);
    return () => {
      node.removeEventListener("pointermove", onMove);
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <footer className="dx-dark relative overflow-hidden bg-[#0b0919] text-white">
      <Container className="grid gap-12 py-14 lg:grid-cols-[minmax(280px,1fr)_minmax(0,1.65fr)] lg:gap-16">
        <div className="flex flex-col gap-4">
          <DxLogo />
          <p className="dx-balance max-w-[34ch] text-[14.5px] leading-relaxed text-white/70">Every coding agent, on every machine you own and in the cloud.</p>
          {/* The page ends where a visitor can still act: the same two buttons as the hero. */}
          <div className="mt-2 flex flex-wrap gap-2.5">
            <DownloadButton position={position} className="dx-btn-sm" />
            <OpenWebButton position={position} tone="glass" className="dx-btn-sm" />
          </div>
          <ProductHuntBadge />
        </div>
        <div className="grid grid-cols-2 gap-x-8 gap-y-10 sm:flex sm:justify-between">
          <div className="flex flex-col gap-3">
            <span className="text-[13.5px] font-semibold text-white">Get {BRAND.NAME}</span>
            <button type="button" className={`${linkClass} text-left`} onClick={() => openInstall("mac")} data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_MAC} data-ade-analytics-position={position}>macOS</button>
            <button type="button" className={`${linkClass} text-left`} onClick={() => openInstall("windows")} data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_WINDOWS} data-ade-analytics-position={position}>Windows</button>
            <button type="button" className={`${linkClass} text-left`} onClick={() => openInstall("linux")} data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_LINUX} data-ade-analytics-position={position}>Linux</button>
            <Link className={linkClass} to={LINKS.ios} data-ade-analytics-feature={MARKETING_FEATURES.DOWNLOAD_IOS} data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_IOS} data-ade-analytics-position={position}>iPhone</Link>
            <a className={linkClass} href={LINKS.webClient} target="_blank" rel="noreferrer" data-ade-analytics-cta={MARKETING_CTA_LABELS.OPEN_WEB_CLIENT} data-ade-analytics-position={position}>Web</a>
          </div>
          <div className="flex flex-col gap-3">
            <span className="text-[13.5px] font-semibold text-white">Product</span>
            <Link className={linkClass} to="/desktop">Desktop app</Link>
            <Link className={linkClass} to="/web">Web app</Link>
            <Link className={linkClass} to="/cloud">{BRAND.CLOUD_NAME}</Link>
            <Link className={linkClass} to="/ios-apps">iOS apps</Link>
            <Link className={linkClass} to="/models">Models</Link>
            <Link className={linkClass} to="/free">Free Models</Link>
            <Link className={linkClass} to="/scouts">Scouts</Link>
            <Link className={linkClass} to="/testing">Agent testing</Link>
            <Link className={linkClass} to="/prs">PRs &amp; automations</Link>
            <Link className={linkClass} to="/upstream">Upstream</Link>
          </div>
          <div className="flex flex-col gap-3 max-sm:col-start-2 max-sm:row-start-1">
            <span className="text-[13.5px] font-semibold text-white">Resources</span>
            <Link className={linkClass} to="/pricing" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING}>Pricing</Link>
            <a className={linkClass} href={LINKS.docs} target="_blank" rel="noreferrer" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_DOCS}>Docs</a>
            <a className={linkClass} href={`${LINKS.docs}/changelog`} target="_blank" rel="noreferrer" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_RELEASES}>Changelog</a>
            <a className={linkClass} href={LINKS.github} target="_blank" rel="noreferrer" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_GITHUB}>GitHub</a>
            <a className={linkClass} href={LINKS.releases} target="_blank" rel="noreferrer" data-ade-analytics-feature={MARKETING_FEATURES.VIEW_RELEASES}>Releases</a>
            <a className={linkClass} href={`${LINKS.github}/blob/main/LICENSE`} target="_blank" rel="noreferrer">AGPL-3.0 License</a>
          </div>
          <div className="flex flex-col gap-3">
            <span className="text-[13.5px] font-semibold text-white">Company</span>
            <Link className={linkClass} to="/privacy">Privacy</Link>
            <Link className={linkClass} to="/terms">Terms</Link>
            <Link className={linkClass} to="/security">Security</Link>
          </div>
        </div>
      </Container>
      <Container className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.08] py-5 text-[13.5px] text-white/65">
        <span suppressHydrationWarning>
          © {new Date().getFullYear()} {BRAND.NAME} · Built by{" "}
          <a
            className="text-white/85 underline decoration-white/30 underline-offset-2 transition-colors hover:text-white hover:decoration-white"
            href="https://github.com/arul28"
            target="_blank"
            rel="noreferrer"
          >
            Arul Sharma
          </a>
        </span>
        <span>Every coding agent. Every machine.</span>
      </Container>
      <div ref={ref} aria-hidden className={`dx-wordmark relative flex select-none justify-center overflow-hidden px-3 pb-[0.12em] pt-[0.02em] text-[clamp(112px,30.5vw,540px)] font-semibold leading-[0.84] tracking-[-0.04em] [--wx:50%] [--wy:45%] ${inView ? "is-in" : ""}`}>
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(28%_70%_at_var(--wx)_var(--wy),rgba(124,92,255,0.28),transparent_72%)]" />
        {BRAND.NAME.split("").map((letter, i) => (
          <span
            key={i}
            className="relative -mr-[0.09em] pr-[0.1em] bg-[linear-gradient(180deg,rgba(232,224,255,1),rgba(150,122,255,0.7)_62%,rgba(124,92,255,0.42)_100%)] bg-clip-text text-transparent"
            style={{ transitionDelay: `${i * 70}ms`, marginLeft: i === 3 ? "0.03em" : undefined }}
          >
            {letter}
          </span>
        ))}
      </div>
    </footer>
  );
}
