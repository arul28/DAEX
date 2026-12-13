import { ShieldCheck, Sparkles, UploadCloud } from "lucide-react";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { Container } from "../../../components/dx/Section";
import { IosPathRow, IosPhoneStage } from "../../../components/dx/pages2/IosHero";
import { FILMS, FilmStage } from "../../../components/dx/pages/Film";
import { CloudCtas, CloudFinal } from "./common";
import { Fit, RiseHero, StackCards, Title, type StackCard } from "./kit";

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
      note: "No Mac, no Cloud Mac to manage, no Xcode setup, and no Expo/EAS account. DAEX builds underneath for $0.",
      Icon: Sparkles,
    },
    {
      num: "03",
      title: "Publish straight to TestFlight",
      note: "Ask from chat — agents upload builds, release notes, and screenshots straight to App Store Connect.",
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
            Signing certificates, provisioning profiles, TestFlight uploads, and App Store review — handled automatically from any computer, completely free.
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

const CARDS: StackCard[] = [
  {
    id: "ask",
    tint: "dusk",
    title: ["Start from", "any computer"],
    line: "Windows, Linux, Mac or any browser. No Xcode, no Expo account, no Mac required.",
    media: <FilmStage film={FILMS.tools} />,
  },
  {
    id: "test",
    tint: "rose",
    title: ["Preview on a live", "Cloud iPhone"],
    line: "Instant Fast Refresh on a real iOS simulator you and your agent can tap together.",
    media: <FilmStage film={FILMS.duo} />,
  },
  {
    id: "build",
    tint: "blue",
    title: ["Zero-config", "cloud builds"],
    line: "Need custom native code? DAEX compiles and signs your iOS build automatically underneath — free.",
    media: <FilmStage film={FILMS.mac} />,
  },
  {
    id: "ship",
    tint: "dusk",
    title: ["Ship straight", "to TestFlight"],
    line: "Connect Apple ID once; agents upload builds, release notes and screenshots from chat.",
    media: (
      <Fit aspect={2.05}>
        <AppStoreConnectPipeline />
      </Fit>
    ),
  },
];

export function IosAppsPage() {
  useDocumentTitle("Build and ship iOS apps without a Mac");
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        layout="split"
        title={["Ship iOS apps", "without a Mac"]}
        lead={
          <>
            <span>Work on Windows, Linux or the web. No Mac, no Xcode, no EAS fees.</span>
            <span>Preview live on a Cloud iPhone and ship straight to TestFlight — </span>
            <span>
              <span className="dx-free">completely free</span>.
            </span>
          </>
        }
        ctas={<CloudCtas />}
        extra={<IosPathRow />}
        media={<IosPhoneStage />}
      />
      <section className="dx-sheet dxp-tint-lilac relative text-[color:var(--dx-ink)]">
        <Container className="relative pb-[clamp(44px,5.5vw,76px)] pt-[clamp(48px,6vw,84px)]">
          <Title lines={["From idea to TestFlight,", "zero Mac setup"]} line="Any computer works. DAEX handles simulators, signing and builds underneath." className="mb-8 md:mb-10" />
          <StackCards cards={CARDS} />
        </Container>
      </section>
      <CloudFinal title={["Ship your iPhone app.", "No Mac needed."]} />
    </div>
  );
}
