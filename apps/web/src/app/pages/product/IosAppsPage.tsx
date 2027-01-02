import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { Container } from "../../../components/dx/Section";
import { AppStoreConnectPipeline } from "../../../components/dx/AppStoreConnectPipeline";
import { IosPathRow, IosPhoneStage } from "../../../components/dx/pages2/IosHero";
import { FILMS, FilmStage } from "../../../components/dx/pages/Film";
import { MARKETING_SCREENS } from "../../../lib/marketingAnalytics";
import { CloudCtas, CloudFinal } from "./common";
import { Fit, RiseHero, StackCards, Title, type StackCard } from "./kit";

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
    line: "Need custom native code? DAEX compiles and signs your iOS build in the cloud, free.",
    media: <FilmStage film={FILMS.mac} />,
  },
  {
    id: "ship",
    tint: "dusk",
    title: ["Ship straight", "to TestFlight"],
    line: "Connect App Store Connect once; agents upload builds, release notes and screenshots from chat. Apple's $99 a year is all you pay.",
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
            <span>Preview live on a Cloud iPhone with your free credits and ship straight to TestFlight, </span>
            <span>
              <span className="dx-free">completely free</span>. You only pay Apple's $99 a year.
            </span>
          </>
        }
        ctas={<CloudCtas />}
        prompt={MARKETING_SCREENS.PRODUCT_IOS_APPS}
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
