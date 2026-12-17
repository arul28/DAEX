import { useCallback, useEffect, useRef } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { ArrowUpRight, Download, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { CopyButton } from "../CopyButton";
import { LINKS } from "../../lib/links";
import { AppleMark, LinuxMark, WindowsMark } from "../home/marks";
import { useKeptPromo } from "../../lib/promoCode";
import { PLATFORM_NAMES } from "../../lib/usePlatform";
import type { InstallPlatform, InstallTarget } from "../../lib/installTargets";
import { cloudInviteLink } from "../../../../account-directory/src/cloud/inviteCode";
import { BRAND } from "../../../../desktop/src/shared/brand";
import {
  ANALYTICS_CTA_ATTRIBUTE,
  ANALYTICS_CTA_POSITION_ATTRIBUTE,
  ANALYTICS_FEATURE_ATTRIBUTE,
  MARKETING_CTA_POSITIONS,
  MARKETING_FEATURES,
} from "../../lib/marketingAnalytics";

const FOCUSABLE =
  'a[href], button:not([disabled]), input, [tabindex]:not([tabindex="-1"])';

const platforms = [
  ["mac", AppleMark],
  ["windows", WindowsMark],
  ["linux", LinuxMark],
] as const;

function CommandLine({
  command,
  analyticsFeature,
  label,
}: {
  command: string;
  analyticsFeature?: InstallTarget["terminal"]["analyticsFeature"];
  label: string;
}) {
  return (
    <div className="mt-2 flex items-center gap-2 rounded-xl border border-white/10 bg-black/30 py-2 pl-3 pr-2">
      <code className="min-w-0 flex-1 font-mono text-[12.5px] leading-relaxed text-[#e0dafc] [overflow-wrap:anywhere]">
        {command}
      </code>
      <CopyButton
        key={command}
        value={command}
        compact
        className="shrink-0 border-0 bg-white/5 px-2.5 text-white/80 hover:bg-white/15"
        label={label}
        analyticsFeature={analyticsFeature}
      />
    </div>
  );
}

/**
 * The install dialog body. Mounted (and animated) by InstallDialogProvider —
 * this component owns focus, escape, and the click-outside surface.
 */
export function InstallDialog({
  target,
  onSelectPlatform,
  inviteCode,
  onClose,
}: {
  target: InstallTarget;
  onSelectPlatform: (platform: InstallPlatform) => void;
  /** The invite page's code. A command copied above replaces the invite link on the clipboard, so it can be copied here. */
  inviteCode?: string | null;
  onClose: () => void;
}) {
  const promo = useKeptPromo();
  const reduceMotion = useReducedMotion() ?? true;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const titleId = `install-dialog-${target.platform}`;

  // Restore focus to whatever opened the dialog. Captured on mount because by
  // cleanup time document.activeElement is already the dialog.
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => openerRef.current?.focus?.();
  }, []);

  // Scroll lock. Reads the inline value so nested locks (mobile nav) restore
  // to what they set rather than to "".
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusable = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (element) => element.offsetParent !== null || element === panel,
      );
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [onClose],
  );

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
      onKeyDown={onKeyDown}
    >
      <motion.button
        type="button"
        aria-label="Close"
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 cursor-default bg-[#050414]/75 backdrop-blur-md"
        initial={reduceMotion ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={reduceMotion ? undefined : { opacity: 0 }}
        transition={{ duration: 0.18 }}
      />

      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={reduceMotion ? undefined : { opacity: 0, y: 8, scale: 0.99 }}
        transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }}
        className="relative max-h-[calc(100dvh-2rem)] w-full max-w-[564px] overflow-y-auto rounded-[26px] border border-white/15 bg-[#100e1d] bg-[radial-gradient(ellipse_at_top_left,#2a2050,transparent_60%)] p-5 font-sans text-white shadow-2xl outline-none sm:p-8"
      >
        <div className="flex items-center gap-3">
          <img src="/icon-flat.png" alt="" className="h-9 w-9 rounded-xl" />
          <h2 id={titleId} className="text-[23px] font-semibold leading-tight tracking-[-0.04em] sm:text-[30px]">
            Download {BRAND.NAME}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="focus-ring ml-auto grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/[0.06] text-white/70 transition-colors hover:bg-white/15 hover:text-white"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>

        <div role="group" aria-label="Operating system" className="mt-6 grid grid-cols-3 rounded-2xl border border-white/10 bg-black/30 p-1">
          {platforms.map(([os, Mark]) => (
            <button
              key={os}
              type="button"
              aria-pressed={target.platform === os}
              onClick={() => onSelectPlatform(os)}
              className="focus-ring inline-flex h-11 items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold text-white/70 transition-colors hover:text-white aria-pressed:bg-[#6d4aff] aria-pressed:text-white sm:gap-2 sm:text-[15px]"
            >
              <Mark className="hidden h-4 w-4 min-[370px]:block" />
              {PLATFORM_NAMES[os]}
            </button>
          ))}
        </div>

        <div key={target.platform} className="mt-5 space-y-5">
          {target.downloads && (
            <section aria-label={target.downloads.heading}>
              <div className={cn("grid gap-2.5", target.downloads.options.length > 1 && "min-[480px]:grid-cols-2")}>
                {target.downloads.options.map((option) => (
                  <a
                    key={option.href}
                    href={option.href}
                    {...{
                      [ANALYTICS_CTA_ATTRIBUTE]: option.analyticsCta,
                      [ANALYTICS_CTA_POSITION_ATTRIBUTE]: MARKETING_CTA_POSITIONS.INSTALL_DIALOG,
                    }}
                    className="focus-ring group flex items-center justify-between gap-2 rounded-2xl border border-white/15 bg-white/[0.06] p-4 transition-colors hover:border-[#b79eff] hover:bg-white/10"
                  >
                    <span>
                      <span className="block text-[16px] font-semibold tracking-tight">{option.label}</span>
                      <span className="mt-0.5 block text-[13px] text-white/65">{option.detail}</span>
                    </span>
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#b79eff]/15 text-[#d5c8ff] group-hover:bg-[#6d4aff] group-hover:text-white">
                      <Download aria-hidden className="h-[18px] w-[18px]" />
                    </span>
                  </a>
                ))}
              </div>
              {!target.footnote.command && target.footnote.text && <p className="mt-3 text-[13px] leading-relaxed text-white/70">{target.footnote.text}</p>}
            </section>
          )}

          <section className="space-y-4 border-t border-white/10 pt-5">
            <div>
              <h3 className="text-sm font-medium text-white/80">{target.terminal.heading}</h3>
              <CommandLine
                command={target.terminal.command}
                analyticsFeature={target.terminal.analyticsFeature}
                label={`Copy the ${target.platform} install command`}
              />
              {target.terminal.blurb && <p className="mt-2 text-[13px] leading-relaxed text-white/65">{target.terminal.blurb}</p>}
            </div>
            {target.footnote.command && (
              <div>
                <h3 className="text-sm font-medium text-white/80">{target.footnote.text}</h3>
                <CommandLine
                  command={target.footnote.command}
                  label="Copy the Homebrew command"
                  analyticsFeature={target.footnote.commandAnalyticsFeature}
                />
              </div>
            )}
          </section>

          {target.prompts && (
            <section className="text-[13px] leading-relaxed text-white/70">
              <h3 className="mb-2 text-sm font-medium text-white">{target.prompts.heading}</h3>
              <ul className="list-disc space-y-1.5 pl-4 marker:text-[#b79eff]">
                {target.prompts.items.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </section>
          )}
        </div>

        {!inviteCode && promo && (
          <section className="mt-5 flex items-center gap-3 text-[13px] leading-relaxed text-white/70">
            <p>
              Your promo code <b className="font-mono font-medium text-white">{promo.code}</b> comes along when you make your account in this browser. Anywhere else, type it on the sign-in screen.
            </p>
            <CopyButton value={promo.code} compact label="Copy the promo code" />
          </section>
        )}
        {inviteCode && (
          <section className="mt-5 flex items-center gap-3 text-[13px] leading-relaxed text-white/70">
            <p>Copy your invite link after any install command so {BRAND.NAME} can fill it in at sign-in.</p>
            <CopyButton value={cloudInviteLink(inviteCode)} compact label="Copy your invite link" />
          </section>
        )}
        <a
          href={LINKS.releases}
          target="_blank"
          rel="noreferrer"
          {...{ [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.VIEW_RELEASES }}
          className="focus-ring mt-5 inline-flex items-center gap-1 text-sm font-medium text-[#c9b8ff] hover:text-white"
        >
          All releases <ArrowUpRight className="h-4 w-4" aria-hidden />
        </a>
      </motion.div>
    </div>
  );
}
