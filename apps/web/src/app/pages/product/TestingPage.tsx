import { Lock, MonitorCheck, ShieldCheck } from "lucide-react";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { AppleMark, LinuxMark, WindowsMark } from "../../../components/home/marks";
import { Container, Sheet } from "../../../components/dx/Section";
import { Reveal } from "../../../components/dx/Reveal";
import { FILMS, FilmStage } from "../../../components/dx/pages/Film";
import { DownloadCtas, DownloadFinal, PHONE, PRODUCT, R4, TOOLS, WALL } from "./common";
import { PinnedRail, RiseHero, Shot, Title, type RailCard } from "./kit";

/**
 * /testing: real browsers, real simulators, real screens, real proof.
 * Opens with fresh 30fps HD Tools footage (testing-tools.mp4), followed by
 * crisp uncropped captures — zero low-def clip reuse, zero awkward sticky crops.
 */

const SCREENS: RailCard[] = [
  {
    id: "cloud-mac",
    title: "Build and run on a Cloud Mac.",
    line: "Agents compile in Xcode and launch the live iPhone simulator automatically.",
    tint: "dusk",
    media: (active) => <FilmStage film={FILMS.mac} active={active} />,
  },
  {
    id: "simulator",
    title: "Tap through live simulators.",
    line: "iOS and Android simulators run right beside your chat so you see every screen.",
    tint: "rose",
    media: (
      <Shot
        src={`${PRODUCT}/desk-tools.webp`}
        w={2400}
        h={1499}
        phone={{ src: `${PHONE}/desktop-tools-sim.webp`, w: 960, h: 680 }}
        sizes="(min-width: 1024px) 1080px, 84vw"
        alt="DAEX chat beside a live iPhone simulator running the shop app"
        className="block h-auto max-h-full w-auto max-w-full rounded-[clamp(10px,1vw,14px)] object-contain shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.08]"
      />
    ),
  },
  {
    id: "browser",
    title: "Test checkout in a real browser.",
    line: "On a cloud Linux desktop, agents fill forms, pay with test cards and verify the page.",
    tint: "blue",
    media: (
      <Shot
        src={`${R4}/linux-chat-poster.webp`}
        w={2400}
        h={1500}
        sizes="(min-width: 1024px) 1080px, 84vw"
        alt="Real DAEX chat beside a cloud Linux browser completing a test checkout order"
        className="block h-auto max-h-full w-auto max-w-full rounded-[clamp(10px,1vw,14px)] object-contain shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.08]"
      />
    ),
  },
  {
    id: "checks",
    title: "Watch every check after push.",
    line: "Agents track all 36 CI checks, fix what fails and re-run until green.",
    tint: "dusk-violet",
    media: (
      <Shot
        src={`${PRODUCT}/pr-checks-clean.webp`}
        w={2400}
        h={1500}
        phone={{ src: `${PHONE}/prs-checks-v2.webp`, w: 960, h: 683 }}
        sizes="(min-width: 1024px) 1080px, 84vw"
        alt="Pull request #1811 in DAEX on its Checks List tab: 36 of 36 checks passed"
        className="block h-auto max-h-full w-auto max-w-full rounded-[clamp(10px,1vw,14px)] object-contain shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.08]"
      />
    ),
  },
];

const SYSTEMS = [
  { name: "Studio Mac", Mark: AppleMark },
  { name: "Linux build box", Mark: LinuxMark },
  { name: "Windows PC", Mark: WindowsMark },
];

function ProofShowcaseGrid() {
  return (
    <Sheet tone="char" id="proof">
      <div aria-hidden className="dx-sheet-bg">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[55%] w-full object-cover opacity-75" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.7)_45%,rgba(17,15,26,0.35)_100%)]" />
      </div>
      <Container className="relative py-[clamp(56px,7vw,96px)]">
        <Title
          lines={["Safe sign-ins.", "Real proof on every PR."]}
          line="Agents test behind login walls, across every OS you own, and attach unedited results."
          dark
        />

        <div className="mt-10 flex flex-col gap-10 md:mt-14 md:gap-14">
          {/* Row 1: Blind Sign-in & 2FA */}
          <Reveal from="left">
            <article className="grid grid-cols-1 items-center gap-6 rounded-[24px] bg-white/[0.04] p-5 ring-1 ring-white/[0.1] backdrop-blur-md lg:grid-cols-[minmax(0,0.78fr)_minmax(0,1.22fr)] lg:gap-10 lg:p-8">
              <div>
                <span className="inline-flex items-center gap-2 rounded-full bg-[color:var(--dx-violet)]/20 px-3 py-1 text-[12.5px] font-semibold text-[#dfd7ff] ring-1 ring-[#c9b8ff]/25">
                  <Lock className="h-3.5 w-3.5" />
                  Blind 2FA &amp; passkeys
                </span>
                <h3 className="mt-3.5 text-[clamp(24px,2.4vw,34px)] font-bold leading-[1.08] tracking-[-0.03em] text-white">
                  Signs in for you — never sees the password.
                </h3>
                <p className="mt-3 text-[15.5px] leading-relaxed text-white/75">
                  Save test logins, live 2FA codes and passkeys in DAEX's encrypted vault. Agents authenticate inside real browsers and apps without credentials ever touching model context.
                </p>
              </div>
              <div className="overflow-hidden rounded-[16px] bg-[#111018] shadow-[0_30px_70px_-30px_rgba(4,2,14,0.95)] ring-1 ring-white/[0.12]">
                <img
                  src={`${TOOLS}/slide-browser.webp`}
                  width={1600}
                  height={974}
                  loading="lazy"
                  decoding="async"
                  alt="Passwords and Secrets in DAEX: saved GitHub and Vercel logins with a live 2FA code, encrypted and synced"
                  className="block h-auto w-full"
                />
              </div>
            </article>
          </Reveal>

          {/* Row 2: Every OS in one chat */}
          <Reveal from="right" delay={80}>
            <article className="grid grid-cols-1 items-center gap-6 rounded-[24px] bg-white/[0.04] p-5 ring-1 ring-white/[0.1] backdrop-blur-md lg:grid-cols-[minmax(0,1.22fr)_minmax(0,0.78fr)] lg:gap-10 lg:p-8">
              <div className="order-2 overflow-hidden rounded-[16px] bg-[#111018] shadow-[0_30px_70px_-30px_rgba(4,2,14,0.95)] ring-1 ring-white/[0.12] lg:order-1">
                <img
                  src={`${WALL}/across.webp`}
                  width={1600}
                  height={944}
                  loading="lazy"
                  decoding="async"
                  alt="One DAEX chat running tests on a Studio Mac (48 passed), Linux build box (131 passed) and Windows PC (131 passed)"
                  className="block h-auto w-full"
                />
              </div>
              <div className="order-1 lg:order-2">
                <span className="inline-flex items-center gap-2 rounded-full bg-white/[0.08] px-3 py-1 text-[12.5px] font-semibold text-white/90 ring-1 ring-white/[0.14]">
                  <MonitorCheck className="h-3.5 w-3.5 text-[#7ee2a0]" />
                  Multi-machine test runs
                </span>
                <h3 className="mt-3.5 text-[clamp(24px,2.4vw,34px)] font-bold leading-[1.08] tracking-[-0.03em] text-white">
                  Every system, from one chat.
                </h3>
                <p className="mt-3 text-[15.5px] leading-relaxed text-white/75">
                  Ask once to verify on macOS, Linux and Windows at the same time. DAEX dispatches each suite to the right machine and reports every result back in one table.
                </p>
                <ul className="mt-4 flex flex-wrap gap-2">
                  {SYSTEMS.map(({ name, Mark }) => (
                    <li key={name} className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] py-1 pl-2 pr-3 text-[13px] font-medium text-white/85 ring-1 ring-white/[0.12]">
                      <Mark className="h-3.5 w-3.5" />
                      {name}
                    </li>
                  ))}
                </ul>
              </div>
            </article>
          </Reveal>

          {/* Row 3: Real proof attached to the PR */}
          <Reveal from="left" delay={120}>
            <article className="rounded-[24px] bg-white/[0.04] p-5 ring-1 ring-white/[0.1] backdrop-blur-md lg:p-8">
              <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
                <div className="max-w-[620px]">
                  <span className="inline-flex items-center gap-2 rounded-full bg-[#30d158]/15 px-3 py-1 text-[12.5px] font-semibold text-[#7ee2a0] ring-1 ring-[#30d158]/30">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Attached proof &amp; green checks
                  </span>
                  <h3 className="mt-3 text-[clamp(24px,2.4vw,34px)] font-bold leading-[1.08] tracking-[-0.03em] text-white">
                    Proof of every run, right beside your PR.
                  </h3>
                </div>
                <p className="max-w-[440px] text-[15px] leading-relaxed text-white/75">
                  Screenshots, checkout receipts, and full check logs are attached straight to the chat and pull request so reviewers see it working before merging.
                </p>
              </div>
              <div className="mt-6 grid grid-cols-1 gap-5 md:grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)] md:items-stretch">
                <figure className="flex flex-col overflow-hidden rounded-[16px] bg-[#111018] shadow-[0_30px_70px_-30px_rgba(4,2,14,0.95)] ring-1 ring-white/[0.12]">
                  <div className="flex flex-1 items-center bg-[#f5f6f8] p-2">
                    <img
                      src={`${R4}/home-proof-checkout.webp`}
                      width={720}
                      height={409}
                      loading="lazy"
                      decoding="async"
                      alt="Checkout receipt screenshot saved as proof by the agent: Order placed, Paid $48.00"
                      className="block h-auto w-full rounded-[10px]"
                    />
                  </div>
                  <figcaption className="border-t border-white/[0.08] px-4 py-3 text-[13.5px] text-white/75">
                    <strong className="font-semibold text-white">Saved browser proof:</strong> agent completed checkout with a test card and captured the confirmed receipt.
                  </figcaption>
                </figure>
                <figure className="flex flex-col overflow-hidden rounded-[16px] bg-[#111018] shadow-[0_30px_70px_-30px_rgba(4,2,14,0.95)] ring-1 ring-white/[0.12]">
                  <div className="flex-1 overflow-hidden">
                    <img
                      src={`${R4}/home-pr-checks.webp`}
                      width={2400}
                      height={1499}
                      loading="lazy"
                      decoding="async"
                      alt="PR #1811 Checks tab in DAEX showing all 36 checks passing across macOS, Linux and Windows"
                      className="block h-full w-full object-cover object-left-top"
                    />
                  </div>
                  <figcaption className="border-t border-white/[0.08] px-4 py-3 text-[13.5px] text-white/75">
                    <strong className="font-semibold text-white">36 / 36 checks verified:</strong> every macOS, Linux and Windows job green right inside DAEX PRs.
                  </figcaption>
                </figure>
              </div>
            </article>
          </Reveal>
        </div>
      </Container>
    </Sheet>
  );
}

export function TestingPage() {
  useDocumentTitle("Let agents test your app");
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["Let agents", "test your app."]}
        lead={
          <>
            <span>Real browsers, iOS &amp; Android simulators, terminals and screens — built right beside your chat.</span>
            <span>They sign in safely and bring back unedited proof.</span>
          </>
        }
        ctas={<DownloadCtas />}
        tilt={false}
        mediaClass="w-[min(1060px,calc(100vw-40px))]"
        media={<FilmStage film={FILMS.tools} />}
      />
      <PinnedRail
        id="screens"
        aspect={1.6}
        phoneAspect={1.55}
        className="dxp-tint-lilac"
        title={["Every kind", "of screen."]}
        line="Cloud Macs, live simulators, real browsers, and all 36 CI checks."
        cards={SCREENS}
      />
      <ProofShowcaseGrid />
      <DownloadFinal title={["Let your agents", "test the app."]} />
    </div>
  );
}
