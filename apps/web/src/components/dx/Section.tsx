import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import type { MarketingSection } from "../../lib/marketingAnalytics";

export function Container({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("mx-auto w-full max-w-[1272px] px-5 sm:px-8 min-[1100px]:px-12", className)}>{children}</div>;
}

/** One section of the page: a rounded sheet inside the dusk frame. `section` names it for site analytics. */
export function Sheet({ tone, id, section, className, children }: { tone: "paper" | "char"; id?: string; section?: MarketingSection; className?: string; children: ReactNode }) {
  return (
    <section id={id} data-ade-analytics-section={section} className={cn("dx-sheet scroll-mt-24", tone === "paper" ? "dx-sheet-paper" : "dx-sheet-char dx-dark", className)}>
      {children}
    </section>
  );
}

/** A section title and its lead. A lead given as `<span>` lines keeps each line whole on wide screens. */
export function SectionHead({ id, title, sentence, aside, dark, center, wide, className }: { id?: string; title: ReactNode; sentence?: ReactNode; aside?: ReactNode; dark?: boolean; center?: boolean; wide?: boolean; className?: string }) {
  return (
    <div className={cn("dx-glide flex flex-col gap-5", center && "items-center text-center", className)}>
      <h2 id={id} className={cn("dx-h2 scroll-mt-28", wide ? "max-w-[24ch]" : "max-w-[18ch]", center && "mx-auto")}>
        {title}
      </h2>
      {sentence && <p className={cn("dx-lead dx-lines", typeof sentence === "string" ? "max-w-[60ch]" : "max-w-[52ch] lg:max-w-none", dark ? "text-white/70" : "text-[color:var(--dx-ink-2)]", center && "mx-auto")}>{sentence}</p>}
      {aside}
    </div>
  );
}
