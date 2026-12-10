import { useEffect, useState } from "react";
import { Check, LinkSimple } from "@phosphor-icons/react";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { cn } from "../ui/cn";

/**
 * A usage row's "Copy link": copies the link that opens the row's chat or
 * scout where it lives. Shown on the row's hover or focus, so the numbers
 * stay the first thing the row says.
 */
export function TurnUsageCopyLink({ link, label, className }: { link: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className={cn(
        "inline-flex size-6 flex-none items-center justify-center rounded-md text-[color:var(--kit-text-3)] opacity-0 transition-opacity duration-100 hover:bg-[color:var(--kit-hover)] hover:text-fg focus-visible:opacity-100 group-hover:opacity-100",
        copied && "opacity-100",
        className,
      )}
      title={copied ? "Copied" : `Copy link to ${label}`}
      aria-label={`Copy link to ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        void copyTextToClipboard(link).then((ok) => setCopied(ok));
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {copied ? <Check size={13} weight="bold" /> : <LinkSimple size={13} />}
    </button>
  );
}
