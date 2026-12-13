import { Link } from "react-router-dom";
import { ArrowRight, ArrowUpRight, BookOpen, Download, Github, Smartphone } from "lucide-react";
import { LINKS } from "../../lib/links";
import { CLOUD_SIGNUP_ENTRY } from "../../lib/signupSource";
import { LINUX_INSTALL_COMMAND, MAC_INSTALL_COMMAND, WINDOWS_INSTALL_COMMAND } from "../../lib/installTargets";
import {
  MARKETING_CTA_LABELS,
  MARKETING_CTA_POSITIONS,
  MARKETING_FEATURES,
} from "../../lib/marketingAnalytics";
import { CopyButton } from "../CopyButton";
import { cn } from "../../lib/cn";
import { usePricingView } from "../../lib/pricingView";
import { useInstallDialog } from "../install/InstallDialogProvider";
import { AppleMark, LinuxMark, WindowsMark } from "./marks";
import { guessPhone, guessPlatform } from "./SiteNav";
import { CloudMark } from "../cloud/CloudMark";
import { copyInviteLink } from "../../lib/invite";

const secondaryButton =
  "inline-flex h-11 items-center gap-2 rounded-full border border-white/15 bg-white/[0.04] px-5 text-[14px] font-medium text-white/85 transition-all hover:-translate-y-px hover:border-white/35 hover:bg-white/[0.08] hover:text-white";

const primaryButton =
  "focus-ring inline-flex min-h-[52px] max-w-full items-center justify-center gap-2.5 rounded-full bg-white px-6 py-3 text-center text-[15px] font-semibold leading-[1.25] text-black shadow-[0_10px_48px_rgba(167,139,250,0.45)] transition-all hover:-translate-y-px hover:bg-white/90 sm:px-7 sm:text-[16px]";

/** The web app, signed out: its sign-in card makes the account, and the free plan's cloud computer comes with it. */
const CLOUD_SIGNUP_HREF = `${LINKS.webClient}/?daex_entry=${CLOUD_SIGNUP_ENTRY}`;

const quietLink =
  "inline-flex items-center gap-1 text-white/55 underline decoration-white/15 underline-offset-4 transition-colors hover:text-white";

/**
 * The primary button (a free cloud computer, through sign-up in the web app,
 * which works on a phone too), the download buttons under it, the install
 * command, and the quiet links under them. `compact` (the hero): no install
 * command, so the app shows above the fold. A phone gets one Download button
 * that opens the phone dialog instead of the computer installers.
 */
export function InstallBlock({
  position,
  animated,
  compact,
  inviteCode,
}: {
  position: string;
  animated?: boolean;
  compact?: boolean;
  /**
   * The invite page's code: the web sign-up carries it (`?invite=`), and each
   * download copies the invite link, which DAEX's sign-in box reads and fills
   * in. The installers themselves can't carry a code.
   */
  inviteCode?: string | null;
}) {
  const { openInstall: openInstallDialog, openPhone: openPhoneDialog } = useInstallDialog();
  const copyInvite = () => {
    if (inviteCode) copyInviteLink(inviteCode);
  };
  const openInstall = (platform: Parameters<typeof openInstallDialog>[0]) => {
    copyInvite();
    openInstallDialog(platform, { inviteCode });
  };
  const openPhone = (kind: Parameters<typeof openPhoneDialog>[0]) => {
    copyInvite();
    openPhoneDialog(kind, { inviteCode });
  };
  const signupHref = inviteCode ? `${CLOUD_SIGNUP_HREF}&invite=${encodeURIComponent(inviteCode)}` : CLOUD_SIGNUP_HREF;
  const view = usePricingView();
  const platform = guessPlatform();
  const windows = platform === "windows";
  const linux = platform === "linux";
  const phone = guessPhone();
  const installCommand = windows ? WINDOWS_INSTALL_COMMAND : linux ? LINUX_INSTALL_COMMAND : MAC_INSTALL_COMMAND;
  return (
    <>
        <div
          className={cn(animated && "ade-rise", compact ? "mt-6" : "mt-8", "flex justify-center")}
          style={animated ? { animationDelay: "160ms" } : undefined}
        >
          <a
            href={signupHref}
            data-ade-analytics-cta={MARKETING_CTA_LABELS.CLOUD_SIGNUP}
            data-ade-analytics-position={position}
            className={primaryButton}
          >
            <CloudMark className="h-[18px] shrink-0" />
            <span>{view.mac ? "Get free Mac VMs, Linux VMs, or iOS cloud simulators" : "Get free Linux VMs or iOS cloud simulators"}</span>
            <ArrowRight className="h-4 w-4 shrink-0" strokeWidth={2.4} />
          </a>
        </div>
        <div
          className={cn(animated && "ade-rise", "mt-3 flex flex-wrap items-center justify-center gap-2.5 sm:gap-3")}
          style={animated ? { animationDelay: "200ms" } : undefined}
        >
          {phone ? (
            <button
              type="button"
              onClick={() => openPhone(phone)}
              data-ade-analytics-cta={phone === "ios" ? MARKETING_CTA_LABELS.DOWNLOAD_ON_IPHONE : MARKETING_CTA_LABELS.DOWNLOAD_ON_ANDROID}
              data-ade-analytics-position={position}
              className={secondaryButton}
            >
              <Download className="h-4 w-4" /> Download
            </button>
          ) : (
          <>
          <button
            type="button"
            onClick={() => openInstall("mac")}
            data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_MAC}
            data-ade-analytics-position={position}
            className={secondaryButton}
          >
            <AppleMark className="h-4 w-4" /> Download for Mac
          </button>
          <button
            type="button"
            onClick={() => openInstall("windows")}
            data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_WINDOWS}
            data-ade-analytics-position={position}
            title="Windows 10/11 x64. Per-user installer, no administrator rights."
            className={secondaryButton}
          >
            <WindowsMark className="h-[14px] w-[14px]" /> Windows
          </button>
          <button
            type="button"
            onClick={() => openInstall("linux")}
            data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_LINUX}
            data-ade-analytics-position={position}
            title="Linux desktop app (.deb and AppImage) and headless server."
            className={secondaryButton}
          >
            <LinuxMark className="h-4 w-4" /> Linux
          </button>
          <Link
            to={LINKS.ios}
            onClick={copyInvite}
            data-ade-analytics-feature={MARKETING_FEATURES.DOWNLOAD_IOS}
            data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_IOS}
            data-ade-analytics-position={position}
            className={secondaryButton}
          >
            <Smartphone className="h-4 w-4" /> iPhone
          </Link>
          </>
          )}
        </div>

        {!compact && <div
          className={cn(animated && "ade-rise", "mx-auto mt-5 flex w-fit max-w-full items-center gap-1 rounded-full border border-white/10 bg-black/40 py-1 pl-4 pr-1 font-mono text-[12.5px] text-white/70 backdrop-blur")}
          style={animated ? { animationDelay: "220ms" } : undefined}
        >
          <span className="select-none text-[color:var(--color-violet-bright)]">{windows ? ">" : "$"}</span>
          <code className="truncate px-1.5">{installCommand}</code>
          <CopyButton
            value={installCommand}
            compact
            label="Copy the install command"
            analyticsFeature={
              windows
                ? MARKETING_FEATURES.COPY_INSTALL_COMMAND_WINDOWS
                : linux
                  ? MARKETING_FEATURES.COPY_INSTALL_COMMAND_LINUX
                  : MARKETING_FEATURES.COPY_INSTALL_COMMAND_MAC
            }
            className="h-7 w-7 justify-center rounded-full border-0 bg-transparent px-0 text-white/50 hover:bg-white/10 hover:text-white [&_svg]:h-3.5 [&_svg]:w-3.5"
          />
        </div>}

        <p
          className={cn(animated && "ade-rise", "mt-4 flex flex-wrap items-center justify-center gap-x-2.5 text-[13px] text-white/30")}
          style={animated ? { animationDelay: "260ms" } : undefined}
        >
          <a
            href={LINKS.github}
            target="_blank"
            rel="noreferrer"
            data-ade-analytics-feature={MARKETING_FEATURES.VIEW_GITHUB}
            className={quietLink}
          >
            <Github className="h-3.5 w-3.5" /> GitHub
          </a>
          <span aria-hidden>·</span>
          <a
            href={LINKS.docs}
            target="_blank"
            rel="noreferrer"
            data-ade-analytics-feature={MARKETING_FEATURES.VIEW_DOCS}
            className={quietLink}
          >
            <BookOpen className="h-3.5 w-3.5" /> Docs <ArrowUpRight className="h-3 w-3" />
          </a>
        </p>
    </>
  );
}
