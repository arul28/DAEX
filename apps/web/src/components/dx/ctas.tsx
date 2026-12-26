import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Check, Cloud, Copy, Globe, Mail } from "lucide-react";
import { cn } from "../../lib/cn";
import { LINKS } from "../../lib/links";
import type { InstallPlatform } from "../../lib/installTargets";
import { CLOUD_SIGNUP_HREF } from "../../lib/planLinks";
import { MARKETING_CTA_LABELS, MARKETING_FEATURES, type MarketingCtaLabel, type MarketingCtaPosition } from "../../lib/marketingAnalytics";
import { PLATFORM_NAMES, usePhone, usePlatform } from "../../lib/usePlatform";
import { useInstallDialog } from "../install/InstallDialogProvider";
import { CloudMark } from "../cloud/CloudMark";
import { AppleMark, LinuxMark, WindowsMark } from "../home/marks";
import { BRAND } from "../../../../desktop/src/shared/brand";

/** The CTA label a download button records for this visitor's device (the X download pixel keys on these too). */
export function downloadCtaFor(platform: InstallPlatform, phone: "ios" | "android" | null): MarketingCtaLabel {
  if (phone === "ios") return MARKETING_CTA_LABELS.DOWNLOAD_ON_IPHONE;
  if (phone === "android") return MARKETING_CTA_LABELS.DOWNLOAD_ON_ANDROID;
  if (platform === "windows") return MARKETING_CTA_LABELS.DOWNLOAD_WINDOWS;
  if (platform === "linux") return MARKETING_CTA_LABELS.DOWNLOAD_LINUX;
  return MARKETING_CTA_LABELS.DOWNLOAD_MAC;
}

const MARKS: Record<InstallPlatform, typeof AppleMark> = { mac: AppleMark, windows: WindowsMark, linux: LinuxMark };

const DOWNLOAD_TONE = {
  violet: "dx-btn-violet",
  ink: "dx-btn-ink",
  glass: "dx-btn-glass",
} as const;

const OPEN_WEB_TONE = {
  line: "dx-btn-line",
  glass: "dx-btn-glass",
  violet: "dx-btn-violet",
} as const;

const CLOUD_TONE = {
  violet: "dx-btn dx-btn-violet",
  glass: "dx-btn dx-btn-glass",
  line: "dx-btn dx-btn-line",
  link: "group inline-flex items-center gap-2 font-semibold text-[color:var(--dx-violet-ink)] hover:text-[color:var(--dx-violet)]",
} as const;

/**
 * "Download · macOS" (or Windows, Linux): opens the install dialog with
 * the real installers. On iPhone it opens the phone dialog; on Android it
 * links straight to the web app ("Open Web") instead of a misleading app modal.
 */
export function DownloadButton({ position, className, tone = "violet" }: { position: MarketingCtaPosition; className?: string; tone?: keyof typeof DOWNLOAD_TONE }) {
  const { openInstall, openPhone } = useInstallDialog();
  const platform = usePlatform();
  const phone = usePhone();
  const toneClass = DOWNLOAD_TONE[tone];
  if (phone === "android") {
    return (
      <a
        href={CLOUD_SIGNUP_HREF}
        data-ade-analytics-feature={MARKETING_FEATURES.OPEN_WEB_CLIENT}
        data-ade-analytics-cta={MARKETING_CTA_LABELS.OPEN_WEB_CLIENT}
        data-ade-analytics-position={position}
        className={cn("dx-btn", toneClass, className)}
      >
        <Globe className="h-[15px] w-[15px]" strokeWidth={2.1} />
        Open Web
      </a>
    );
  }
  const Mark = MARKS[platform];
  return (
    <button
      type="button"
      onClick={() => (phone ? openPhone(phone) : openInstall(platform))}
      data-ade-analytics-cta={downloadCtaFor(platform, phone)}
      data-ade-analytics-position={position}
      className={cn("dx-btn", toneClass, className)}
    >
      <Mark className="h-[15px] w-[15px]" />
      Download
      <span className="dx-btn-os">{phone === "ios" ? "iPhone" : PLATFORM_NAMES[platform]}</span>
    </button>
  );
}

export function OpenWebButton({
  position,
  className,
  tone = "line",
}: {
  position: MarketingCtaPosition;
  className?: string;
  tone?: keyof typeof OPEN_WEB_TONE;
}) {
  return (
    <a
      href={LINKS.webClient}
      target="_blank"
      rel="noreferrer"
      data-ade-analytics-feature={MARKETING_FEATURES.OPEN_WEB_CLIENT}
      data-ade-analytics-cta={MARKETING_CTA_LABELS.OPEN_WEB_CLIENT}
      data-ade-analytics-position={position}
      className={cn("dx-btn", OPEN_WEB_TONE[tone], className)}
    >
      <Globe className="h-4 w-4" strokeWidth={2.1} /> Open Web
    </a>
  );
}

/** The sign-up an ad visitor sees first. */
const START_FREE_LABEL = "Start free in your browser";

export { CLOUD_SIGNUP_HREF };

/**
 * Ad-visitor CTA pair: sign-up first, Download second. Suppresses the secondary
 * DownloadButton on Android, where DownloadButton links to `CLOUD_SIGNUP_HREF`.
 */
export function AdVisitorCtas({ position, className }: { position: MarketingCtaPosition; className?: string }) {
  const phone = usePhone();
  return (
    <>
      <CloudSignupButton position={position} label={START_FREE_LABEL} className={className} />
      {phone !== "android" && <DownloadButton position={position} tone="glass" className={className} />}
    </>
  );
}

/**
 * "Get free cloud computers": sign-up in the web app. It records `cloud_signup`
 * (the PostHog dashboard's primary home CTA) and `daex_entry` names it for the
 * sign-up (`signup_entry: site_cloud_cta`).
 */
export function CloudSignupButton({
  position,
  className,
  tone = "violet",
  label = "Get free cloud computers",
}: {
  position: MarketingCtaPosition;
  className?: string;
  tone?: keyof typeof CLOUD_TONE;
  label?: string;
}) {
  return (
    <a
      href={CLOUD_SIGNUP_HREF}
      data-ade-analytics-cta={MARKETING_CTA_LABELS.CLOUD_SIGNUP}
      data-ade-analytics-position={position}
      className={cn(CLOUD_TONE[tone], className)}
    >
      {tone === "violet" ? <Cloud className="h-4 w-4 shrink-0" strokeWidth={2.1} /> : <CloudMark className="h-[16px] shrink-0" />}
      {label}
      <ArrowRight className="h-4 w-4" strokeWidth={2.2} />
    </a>
  );
}

const SITE_LINK = "https://daex.dev/";

export function PhoneActions({
  position,
  phone,
  adVisitor,
}: {
  position: MarketingCtaPosition;
  phone: "ios" | "android";
  adVisitor: boolean;
}) {
  const iosLink = (tone: "violet" | "glass") => (
    <Link
      to={LINKS.ios}
      data-ade-analytics-feature={MARKETING_FEATURES.DOWNLOAD_IOS}
      data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_IOS}
      data-ade-analytics-position={position}
      className={cn("dx-btn max-sm:w-full", tone === "glass" ? "dx-btn-glass" : "dx-btn-violet")}
    >
      <AppleMark className="h-[15px] w-[15px]" /> Get iPhone App
    </Link>
  );
  if (adVisitor) {
    return (
      <>
        <CloudSignupButton position={position} label={START_FREE_LABEL} className="max-sm:w-full" />
        {phone === "ios" && iosLink("glass")}
      </>
    );
  }
  if (phone === "android") {
    return (
      <>
        <OpenWebButton position={position} tone="violet" className="max-sm:w-full" />
        <CloudSignupButton position={position} tone="glass" label="Get a free cloud computer" className="max-sm:w-full" />
      </>
    );
  }
  return (
    <>
      {iosLink("violet")}
      <CloudSignupButton position={position} tone="glass" label="Free cloud computer" className="dx-glass-strong max-sm:w-full" />
      <OpenWebButton position={position} tone="glass" className="max-sm:w-full" />
    </>
  );
}

export function DesktopLinkActions({ position }: { position: MarketingCtaPosition }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(SITE_LINK);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      setCopied(false);
    }
  };
  const mail = `mailto:?subject=${encodeURIComponent(`${BRAND.NAME} for my computer`)}&body=${encodeURIComponent(`Download ${BRAND.NAME}: ${SITE_LINK}`)}`;
  const quiet = "inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-full px-3 text-[13.5px] font-medium text-white/80 transition-colors hover:text-white";
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-2.5">
      <button type="button" onClick={copy} data-ade-analytics-cta={MARKETING_CTA_LABELS.COPY_DESKTOP_LINK} data-ade-analytics-position={position} className={quiet} aria-live="polite">
        {copied ? <Check className="h-4 w-4 text-[color:var(--dx-live)]" /> : <Copy className="h-4 w-4" />}
        {copied ? "Link copied" : "Copy desktop link"}
      </button>
      <a href={mail} data-ade-analytics-cta={MARKETING_CTA_LABELS.EMAIL_DESKTOP_LINK} data-ade-analytics-position={position} className={quiet}>
        <Mail className="h-4 w-4" /> Email it to me
      </a>
    </div>
  );
}
