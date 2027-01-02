import { ShieldCheck, Sparkles, UploadCloud } from "lucide-react";

/**
 * Clean App Store Connect & TestFlight overview panel — real banner art + the
 * zero-Mac, zero-Xcode, zero-Expo-account free shipping pipeline.
 */
export function AppStoreConnectPipeline() {
  const steps = [
    {
      num: "01",
      title: "Connect Apple ID once",
      note: "Creates a team API key locally and stores it in your encrypted vault. Password is never saved.",
      Icon: ShieldCheck,
    },
    {
      num: "02",
      title: "Compiled & signed automatically",
      note: "No Mac, no Xcode setup, and no Expo/EAS account. DAEX builds and signs in the cloud for $0.",
      Icon: Sparkles,
    },
    {
      num: "03",
      title: "Publish straight to TestFlight",
      note: "Ask from chat. Agents upload builds, release notes, and screenshots straight to App Store Connect.",
      Icon: UploadCloud,
    },
  ];
  return (
    <div className="dx-pipeline grid h-full w-full grid-cols-1 gap-4 rounded-[20px] bg-[#110f1d] p-5 text-white ring-1 ring-white/[0.12] md:grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)] md:items-center md:gap-6 md:p-7">
      <div className="overflow-hidden rounded-[16px] bg-[#0b152b] ring-1 ring-white/[0.14] shadow-[0_24px_60px_-24px_rgba(0,0,0,0.85)]">
        <img
          src="/images/redesign/art/appstore-banner.svg"
          alt="App Store Connect integration in DAEX"
          width={640}
          height={240}
          loading="lazy"
          className="block h-auto w-full"
        />
        <div className="p-4 sm:p-5">
          <p className="text-[18px] font-semibold tracking-[-0.02em] text-white">App Store Connect</p>
          <p className="mt-1 text-[14px] leading-snug text-white/75">
            Signing certificates, provisioning profiles, TestFlight uploads, and App Store review, handled from any computer, completely free. You only pay Apple's $99 a year.
          </p>
        </div>
      </div>
      <ol className="flex flex-col gap-3">
        {steps.map(({ num, title, note, Icon }) => (
          <li key={num} className="flex items-start gap-3.5 rounded-[14px] bg-white/[0.04] p-3.5 ring-1 ring-white/[0.08]">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-[color:var(--dx-violet)]/25 text-[color:var(--dx-lilac)]">
              <Icon className="h-[18px] w-[18px]" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <p className="flex items-baseline gap-2 text-[15.5px] font-semibold text-white">
                <span className="dx-num font-mono text-[12px] text-[color:var(--dx-lilac)]">{num}</span>
                {title}
              </p>
              <p className="mt-0.5 text-[13.5px] leading-snug text-white/70">{note}</p>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
