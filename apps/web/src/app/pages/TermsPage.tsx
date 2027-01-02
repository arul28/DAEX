import { Container } from "../../components/Container";
import { Page } from "../../components/Page";
import { Reveal } from "../../components/Reveal";
import { LINKS } from "../../lib/links";
import { ANALYTICS_FEATURE_ATTRIBUTE, MARKETING_FEATURES } from "../../lib/marketingAnalytics";
import { useDocumentTitle } from "../../lib/useDocumentTitle";

const UPDATED_DATE = "December 28, 2026";

/** The plain sections of the page, in order. The ads and project-docs cards follow them. */
const sections: Array<{ title: string; body: string[] }> = [
  {
    title: "Accepting these terms",
    body: [
      "By creating a DAEX account, signing in, or using DAEX's apps, DAEX Cloud or this website, you agree to these Terms and to the Privacy Policy. If you do not agree, do not use DAEX.",
    ],
  },
  {
    title: "Your account and your data",
    body: [
      "DAEX needs an account. You are responsible for what happens under your account and for keeping your sign-in methods safe.",
      "You let DAEX handle your data as the Privacy Policy describes. That includes: saving your GitHub CLI login and the logins of AI coding tools on your computers to your DAEX account so your other computers and DAEX Cloud can use them; sending short parts of your chats and terminals to the Smart decisions model; keeping the sync data and DAEX Cloud data the policy lists; sending product analytics, error reports and diagnostic reports; and, while ads or DAEX Free Models are on, sending parts of chats that use DAEX Cloud to Gravity for those ads and models.",
      "You can turn off the features that have a switch, as the Privacy Policy's \u201cYour choices\u201d section says, and you can delete your account at any time.",
    ],
  },
  {
    title: "Project storage and acceptable use",
    body: [
      "When you create a synced project without publishing it to GitHub, DAEX stores the Git repository privately in Cloudflare Artifacts through git.ade-app.dev so you can use it on DAEX Web, Desktop, your phone and DAEX Cloud computers. DAEX never uses your stored repository to train AI models. For local-only desktop folders, the account list syncs project details such as the name, path and computer and never uploads source files.",
      "Once DAEX switches your project to GitHub, from Desktop, the web or your phone, it schedules the old private copy for automatic deletion after 30 days. DAEX keeps the copy longer when it can't confirm that your work is safe on GitHub: when the copy has private saves you have not confirmed can go, when your GitHub account is disconnected, when the GitHub repository is missing or can't be reached, or when its branches or tags no longer contain what DAEX published. It also keeps the copy while the project is locked for a safety review. Deleting an unpublished project from DAEX storage stops writes immediately and gives you 30 days to restore it. Deleting your account starts deletion immediately without that waiting period.",
      "Each unpublished project has a 1 GB storage limit, with up to 32 MiB per file and 64 MiB per push. Total storage for these repositories is 1 GB on Free, 3 GB on Plus, 10 GB on Pro and 25 GB on Max. Copies awaiting deletion count toward your total.",
      "Use this storage for software projects you have the right to store. Do not use it to distribute malware, store unlawful content or bypass usage limits. DAEX may limit access or take down projects that violate these rules, and may block the account. A block stays after the account is deleted, with a hash of its email address and, if DAEX blocked its network too, of its network address, as the Privacy Policy describes.",
    ],
  },
  {
    title: "Other services",
    body: [
      "DAEX works with services you choose, such as AI providers, GitHub, Linear and AI coding tools. Their own terms apply to your use of them. You are responsible for using your logins and keys with DAEX, on your computers and on DAEX Cloud, in a way those terms allow.",
    ],
  },
  {
    title: "Texting a scout",
    body: [
      "If you turn on texting, you agree to get texts from your scout at the number you enter, which must be your own. How many depends on how much you text it. Message and data rates may apply. Reply STOP to turn it off, or use the scout's settings; for help, email support@daex.dev. The scout's number is lent to you and can change or end.",
    ],
  },
  {
    title: "No warranty",
    body: [
      "DAEX is provided as is, without warranties of any kind, to the extent the law allows. Agents can make mistakes and can run commands on your computers.",
    ],
  },
  {
    title: "Changes to these terms",
    body: [
      "DAEX may change these Terms. When it does, it updates the date on this page. If you keep using DAEX after a change, you accept the changed Terms.",
    ],
  },
  {
    title: "Software availability",
    body: [
      "Desktop builds are distributed via GitHub Releases. You can also build from source. Features and APIs may change as the project evolves.",
    ],
  },
  {
    title: "Responsibility",
    body: [
      "DAEX works with repositories on your computers and on DAEX Cloud and can run commands and processes. Review changes and diffs, especially those suggested by hosted or BYOK LLM providers, before applying them.",
    ],
  },
];

export function TermsPage() {
  useDocumentTitle("DAEX Terms");

  return (
    <Page>
      <section className="py-16 sm:py-20">
        <Container>
          <Reveal>
            <h1 className="text-4xl font-semibold tracking-tight text-fg sm:text-5xl">Terms</h1>
            <p className="mt-3 text-sm text-muted-fg">Updated {UPDATED_DATE}</p>
            <p className="mt-4 max-w-2xl text-sm leading-relaxed text-muted-fg">
              DAEX (formerly ADE) is under active development. These Terms and the Privacy Policy apply to your use of DAEX. The
              project&#8217;s repository holds the software license and the technical docs.
            </p>
          </Reveal>

          <div className="mt-10 grid gap-6">
            {sections.map((section) => (
              <Reveal key={section.title}>
                <div className="rounded-[22px] border border-border bg-card/60 p-6 shadow-glass-sm">
                  <div className="text-sm font-semibold text-fg">{section.title}</div>
                  <div className="mt-2 space-y-3 text-sm leading-relaxed text-muted-fg">
                    {section.body.map((paragraph) => (
                      <p key={paragraph}>{paragraph}</p>
                    ))}
                  </div>
                </div>
              </Reveal>
            ))}
            <Reveal delay={0.08}>
              <div className="rounded-[22px] border border-border bg-card/60 p-6 shadow-glass-sm">
                <div className="text-sm font-semibold text-fg">DAEX Cloud: ads, age and fair use</div>
                <div className="mt-2 space-y-3 text-sm leading-relaxed text-muted-fg">
                  <p>
                    A chat uses DAEX Cloud when it runs on a DAEX Cloud computer (Linux or Mac), uses a DAEX Cloud iPhone, uses a DAEX Free Model, or made a lane that runs on a DAEX Cloud computer. Chats that use DAEX Cloud can show ads for accounts that have ads on: an ad from Gravity (IRIS
                    Inc.), DAEX&#8217;s ad partner, labeled &#8220;Sponsored&#8221;, and an agent may suggest a sponsored tool.
                    Tracked interactive DAEX CLI sessions on Cloud or those that create a Cloud lane can show a compact sponsored card above the terminal under the same ad settings.
                    DAEX never reads terminal contents to choose ads or sends terminal input or output to ad providers. A chat that used a DAEX
                    Free Model in the last 24 hours shows ads while you have DAEX Free Models turned on, because the ads pay for the model. In the
                    United States, except California, ads start on and DAEX tells you so; in California and the other
                    countries where DAEX offers ads, they show only after you agree. You can turn them off at any time in
                    Settings &#8250; DAEX Cloud. With ads on, DAEX Cloud costs less. Where DAEX Cloud shows an ad price, a computer uses it while you use a chat or tracked interactive DAEX CLI session on it with ads on and no full-price work runs on it: an agent you run manually in a plain shell, an automation, or work that an outside agent started through DAEX MCP. Starting or waking a DAEX Cloud computer yourself in a DAEX app counts as using it; a start by the CLI, an agent or an automation does not. At its ad price a Small computer on Free is free; at its full price it uses credits. With ads off, Small computers on Free
                    use credits. In apps that do not show an ad price, ads keep Small computers free only while, in the last
                    7 days, you turned them on or opened a DAEX Cloud chat from the United States; otherwise, outside the
                    United States included, they use credits until you next open one there. Chats that do not use DAEX Cloud
                    have no ads.{" "}
                    <a className="focus-ring rounded-md text-fg underline underline-offset-2" href="/privacy#sponsored">
                      The Privacy page
                    </a>{" "}
                    lists what is shared with Gravity.
                  </p>
                  <p>DAEX Cloud is for people 18 or older.</p>
                  <p>
                    &#8220;Unlimited Small Linux hours&#8221; is subject to fair use. DAEX may limit an account whose use is far
                    outside normal development work, for example running an always-on service, mining, or automated
                    traffic. DAEX gives notice where possible.
                  </p>
                  <p>
                    DAEX gives no rewards for viewing or clicking ads. You must not view or click ads automatically,
                    or for pay.
                  </p>
                </div>
              </div>
            </Reveal>
            <Reveal delay={0.1}>
              <div className="rounded-[22px] border border-border bg-card/60 p-6 shadow-glass-sm">
                <div className="text-sm font-semibold text-fg">Project docs</div>
                <p className="mt-2 text-sm leading-relaxed text-muted-fg">
                  For licensing and detailed system behavior, refer to the repository.
                </p>
                <div className="mt-4 flex flex-wrap gap-3 text-sm">
                  <a className="focus-ring rounded-md text-muted-fg hover:text-fg" href={LINKS.github} {...{ [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.VIEW_GITHUB }} target="_blank" rel="noreferrer">
                    GitHub
                  </a>
                  <a className="focus-ring rounded-md text-muted-fg hover:text-fg" href={LINKS.docs} {...{ [ANALYTICS_FEATURE_ATTRIBUTE]: MARKETING_FEATURES.VIEW_DOCS }} target="_blank" rel="noreferrer">
                    Docs
                  </a>
                </div>
              </div>
            </Reveal>
          </div>
        </Container>
      </section>
    </Page>
  );
}
