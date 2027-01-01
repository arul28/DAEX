import { Eye, GitMerge, MousePointerClick, Plus } from "lucide-react";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { UpstreamJoin } from "../../../../../desktop/src/shared/upstreamJoin/UpstreamJoin";
import { ANALYTICS_FEATURE_ATTRIBUTE, MARKETING_CTA_LABELS, MARKETING_FEATURES, MARKETING_SCREENS } from "../../../lib/marketingAnalytics";
import { captureMarketingFeature } from "../../../lib/marketingAnalyticsBrowser";
import { joinUpstream, useUpstreamList } from "../../../lib/upstream";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { Container, Sheet } from "../../../components/dx/Section";
import { POS } from "./common";
import { Shot, TabStage, Title, type StageTab } from "./kit";
import { UpstreamIssues, otterLine } from "./UpstreamIssues";

/**
 * /upstream: people fix open source issues with their own AI plans. The open
 * issues and the form are live (`lib/upstream.ts`); the screens are real.
 */

const IMAGES = "/images/upstream";

function Valley({ eager }: { eager?: boolean }) {
  return (
    <div aria-hidden className="ups-scene">
      <img src={`${IMAGES}/valley.webp`} srcSet={`${IMAGES}/valley-1920.webp 2134w, ${IMAGES}/valley.webp 2656w`} sizes="max(100vw, 160vh)" width={2656} height={1494} alt="" loading={eager ? "eager" : "lazy"} decoding="async" />
    </div>
  );
}

/** The form sends the project by itself once the file is there, so no click says it. */
const countSent = () => captureMarketingFeature(MARKETING_FEATURES.UPSTREAM_SUBMIT_PROJECT, MARKETING_SCREENS.PRODUCT_UPSTREAM);

const Buttons = () => (
  <>
    <a href="#issues" data-ade-analytics-cta={MARKETING_CTA_LABELS.UPSTREAM_SEE_ISSUES} data-ade-analytics-position={POS} className="dx-btn ups-btn">Pick an issue</a>
    <a href="#add" data-ade-analytics-cta={MARKETING_CTA_LABELS.UPSTREAM_ADD_PROJECT} data-ade-analytics-position={POS} className="dx-btn dx-btn-glass">Add your project</a>
  </>
);

const screen = (name: string, alt: string) => (
  <Shot src={`${IMAGES}/${name}.webp`} w={2400} h={1500} alt={alt} phone={{ src: `${IMAGES}/${name}-phone.webp`, w: 900, h: 1080 }} className="h-full w-full rounded-none object-cover object-top" />
);

const STEPS: StageTab[] = [
  {
    id: "pick",
    label: "Pick an issue",
    icon: MousePointerClick,
    title: "Read it, choose a model, press Launch.",
    media: screen("pick", `An open issue in ${BRAND.UPSTREAM_NAME} with the agent, the model and the Launch button under it`),
  },
  {
    id: "watch",
    label: "Watch it work",
    icon: Eye,
    title: "It is a normal chat.",
    line: "Ask, correct, or change the model at any time.",
    media: screen("watch", `An agent fixes an open source issue in a ${BRAND.UPSTREAM_NAME} chat`),
  },
  {
    id: "merged",
    label: "See it merged",
    icon: GitMerge,
    title: "Every merged pull request is yours.",
    line: `It counts on GitHub and in ${BRAND.NAME}.`,
    media: screen("merged", `The start page of ${BRAND.UPSTREAM_NAME} after a pull request is merged`),
  },
];

const QUESTIONS: Array<[string, string]> = [
  ["What does it cost?", `Your agent uses the AI plan that you already have. Every ${BRAND.NAME} account includes 100 free monthly ${BRAND.UPSTREAM_TAB_LABEL} cloud credits for any ${BRAND.UPSTREAM_TAB_LABEL} computer (any Linux size or Mac), separate from your regular monthly ${BRAND.CLOUD_NAME} credits.`],
  ["Which agents can I use?", `Claude Code, Codex, Grok Build, Gemini and the other agents in ${BRAND.NAME}. You choose one for each issue.`],
  ["Does it open pull requests on its own?", "No. Your agent shows you the change and asks. After your yes, the pull request comes from your GitHub account."],
  ["Can two people take the same issue?", "No. An issue that you start is held for you, and everyone else sees that it is in progress."],
  ["Which of my issues do people see?", "Open issues with a label that you chose, written by people who worked on your project before."],
  ["Does my project give any access?", `No. There is no app to install. ${BRAND.NAME} reads your public issues and the one file. Delete the file and it stops.`],
];

export function UpstreamPage() {
  useDocumentTitle(`${BRAND.UPSTREAM_NAME}: give your spare AI to open source`);
  const list = useUpstreamList();
  const says = otterLine(list);

  return (
    <div className="ups">
      <section className="ups-hero dx-dark">
        <Valley eager />
        <Container className="relative flex min-h-[min(760px,calc(100svh-120px))] flex-col justify-end pb-[clamp(150px,19vh,190px)] max-md:pb-[204px] pt-[calc(var(--dx-nav-h)+clamp(48px,8vh,100px))]">
          <div className="ups-words">
            <h1 className="text-[clamp(44px,5.8vw,86px)] font-semibold leading-[0.97] tracking-[-0.048em]">
              <span className="block">Give your spare AI</span>
              <span className="dx-accent block">to open source</span>
            </h1>
            <p className="dx-lead dx-lines mt-6 text-[#dbe6e5]">
              <span>Pick an issue from a project that wants help. </span>
              <span>Your agent fixes it on a free cloud computer. </span>
              <span>The pull request comes from your GitHub account.</span>
            </p>
            <div className="mt-8 flex flex-wrap gap-3 max-sm:flex-col"><Buttons /></div>
          </div>
        </Container>
      </section>

      <Container className="relative z-[3] -mt-[clamp(84px,12vh,124px)] pb-[clamp(24px,3vw,44px)]">
        <div className="relative">
          <div className="ups-otter">
            {says && <p key={says}>{says}</p>}
            <img src={`${IMAGES}/otter.webp`} width={192} height={192} alt="" />
          </div>
          <UpstreamIssues list={list} />
        </div>
      </Container>

      <TabStage tabs={STEPS} title={["You pick it.", "Your agent fixes it."]} className="ups-steps" />

      <Sheet tone="paper" id="add">
        <Container className="py-[clamp(56px,7vw,110px)]">
          <Title
            lines={["Add your project.", "You set the rules."]}
            line={
              <>
                <span>Type the name of your open source project to start. </span>
                <span>People fix only the issues that you choose.</span>
              </>
            }
          />
          <div className="ups-join mt-[clamp(36px,4vw,60px)]">
            <UpstreamJoin
              heading="h3"
              send={joinUpstream}
              otter={<img src={`${IMAGES}/otter.webp`} width={104} height={104} alt="" />}
              githubProps={{ [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.UPSTREAM_CREATE_RULES }}
              onSent={countSent}
            />
          </div>
        </Container>
      </Sheet>

      <section className="dx-dark text-white">
        <Container className="grid grid-cols-1 gap-x-[clamp(32px,6vw,96px)] gap-y-8 py-[clamp(56px,7vw,110px)] lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
          <Title lines={["Good to know", "before you start"]} />
          <div>
            {QUESTIONS.map(([question, answer]) => (
              <details key={question} className="group border-t border-[color:var(--ups-line)] last:border-b">
                <summary className="flex cursor-pointer items-center justify-between gap-6 py-5 text-[18px] font-semibold tracking-[-0.015em]">
                  {question}
                  <Plus aria-hidden className="dx-faq-icon h-5 w-5 shrink-0 text-[color:var(--dx-lilac)] transition-transform duration-300" />
                </summary>
                <p className="max-w-[60ch] pb-6 text-[17px] leading-relaxed text-[color:var(--ups-soft)]">{answer}</p>
              </details>
            ))}
          </div>
        </Container>
      </section>

      <section className="ups-end dx-dark">
        <Valley />
        <Container className="relative flex min-h-[min(720px,86svh)] flex-col justify-center py-24">
          <Title as="h2" size="page" lines={["Start with", "one issue"]} />
          <div className="mt-8 flex flex-wrap gap-3 max-sm:flex-col"><Buttons /></div>
        </Container>
      </section>
    </div>
  );
}
