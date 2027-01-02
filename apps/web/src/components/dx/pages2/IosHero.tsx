import type { ReactNode } from "react";
import { Check, ChevronRight, Globe, Hand, Smartphone } from "lucide-react";
import { cn } from "../../../lib/cn";
import { AppleMark, LinuxMark, WindowsMark } from "../../home/marks";
import { CloudMark } from "../../cloud/CloudMark";
import { TestFlightIcon } from "../TestFlightShot";
import { Note } from "./parts";

const tile = "grid h-7 w-7 place-items-center rounded-[8px] shadow-[0_10px_24px_-12px_rgba(4,2,14,0.9)] sm:h-10 sm:w-10 sm:rounded-[12px]";

function Stop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex flex-col items-center gap-1.5 sm:gap-2">
      <span className="flex items-center gap-0.5 sm:gap-1">{children}</span>
      <span className="whitespace-nowrap text-[10.5px] font-medium text-white/75 sm:text-[13px]">{label}</span>
    </li>
  );
}

const Arrow = () => (
  <li aria-hidden className="pb-5 text-white/35 sm:pb-6">
    <ChevronRight className="h-3 w-3 sm:h-4 sm:w-4" />
  </li>
);

/** The path in real marks: fits cleanly inside 393px phone gutters with zero horizontal overflow. */
export function IosPathRow({ className }: { className?: string }) {
  return (
    <ol
      aria-label="Windows, Linux or a browser, then DAEX cloud build, then a live simulator, then TestFlight"
      className={cn(
        "flex w-full max-w-full items-center justify-between gap-1 rounded-[18px] bg-white/[0.06] px-2.5 pb-2.5 pt-3 ring-1 ring-white/[0.1] backdrop-blur-md sm:w-fit sm:justify-start sm:gap-3.5 sm:rounded-[22px] sm:px-5 sm:pb-3 sm:pt-4",
        className,
      )}
    >
      <Stop label="Your computer">
        <span className={cn(tile, "bg-white text-[#0078d4]")}>
          <WindowsMark className="h-3.5 w-3.5 sm:h-[17px] sm:w-[17px]" />
        </span>
        <span className={cn(tile, "bg-white text-[#14111f]")}>
          <LinuxMark className="h-4 w-4 sm:h-5 sm:w-5" />
        </span>
        <span className={cn(tile, "bg-white text-[color:var(--dx-violet-ink)]")}>
          <Globe className="h-3.5 w-3.5 sm:h-[18px] sm:w-[18px]" strokeWidth={2} />
        </span>
      </Stop>
      <Arrow />
      <Stop label="DAEX Build">
        <span className={cn(tile, "relative bg-[color:var(--dx-violet)] text-white")}>
          <CloudMark className="h-4 sm:h-5" />
        </span>
      </Stop>
      <Arrow />
      <Stop label="Simulator">
        <span className={cn(tile, "bg-[linear-gradient(160deg,#5fd3ff,#1668f2)] text-white")}>
          <Smartphone className="h-4 w-4 sm:h-5 sm:w-5" strokeWidth={2} />
        </span>
      </Stop>
      <Arrow />
      <Stop label="TestFlight">
        <TestFlightIcon className="h-7 w-7 drop-shadow-[0_10px_18px_rgba(22,104,242,0.35)] sm:h-10 sm:w-10" />
      </Stop>
    </ol>
  );
}

/**
 * The Cloud iPhone, big: the live simulator streaming the demo shop app, a
 * tap landing on its button, and the agent's notes around it (the build, the
 * tap, TestFlight) arriving one by one. As the page scrolls the phone lifts
 * and the notes drift apart (`--p` from the hero).
 */
export function IosPhoneStage() {
  return (
    <div className="relative mx-auto flex h-[clamp(500px,calc(100svh-var(--dx-nav-h)-150px),760px)] w-full max-w-[600px] items-center justify-center">
      <div aria-hidden className="pointer-events-none absolute left-1/2 top-1/2 h-[88%] w-[88%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(96,165,250,0.42),rgba(124,92,255,0.28)_55%,transparent)] blur-2xl" />
      <div className="dxp2-phone relative h-full">
        <img
          src="/images/redesign/cap/iphone.webp"
          srcSet="/images/redesign/cap/iphone-1x.webp 356w, /images/redesign/cap/iphone.webp 713w"
          sizes="400px"
          width={713}
          height={1352}
          alt="The DAEX Cloud iPhone: a live iOS simulator streaming the demo shop app, with Add to bag on screen"
          className="block h-full w-auto drop-shadow-[0_50px_60px_rgba(4,2,14,0.65)]"
        />
        {/* A tap on "Add to bag", as the agent (or you) makes it. */}
        <span aria-hidden className="dxp2-tap absolute left-1/2 top-[78.5%] h-[13%] w-[26%] -translate-x-1/2 -translate-y-1/2 rounded-full" />
      </div>
      <div className="dxp2-note-l absolute left-0 top-[14%] hidden sm:block">
        <Note className="dxp2-pop [--d:0.3s]" icon={<AppleMark className="h-[17px] w-[17px] -translate-y-px" />} title="Build succeeded" line="Compiled in the cloud, no Mac needed" />
      </div>
      <div className="dxp2-note-l absolute left-[-8%] top-[73%] hidden sm:block">
        <Note className="dxp2-pop [--d:1.1s]" icon={<Hand className="h-[17px] w-[17px] text-[color:var(--dx-lilac)]" />} title="Tapped “Add to bag”" line="On the live simulator" />
      </div>
      <div className="dxp2-note-r absolute right-2 top-[33%] hidden sm:block xl:right-[-2%]">
        <Note
          className="dxp2-pop [--d:1.9s]"
          icon={<TestFlightIcon className="h-7 w-7" />}
          title="Ready to test"
          line={
            <span className="flex items-center gap-1">
              <Check className="h-3 w-3 text-[#5ee39b]" strokeWidth={3} /> acme-shop 1.4 on TestFlight
            </span>
          }
        />
      </div>
    </div>
  );
}
