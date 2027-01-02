import { CheckCircle, Eye, GithubLogo } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { VerifyHome } from "../../../shared/verify/verifyTypes";
import { VerifyAddRepos } from "./VerifyAddRepos";
import { VerifyMark } from "./VerifyMark";
import type { VerifyPlaces } from "./verifyPlaces";

const BEATS = [
  {
    icon: Eye,
    title: "Watches PRs in the background",
    text: "Runs automatically when pull requests open or become ready for review, using the computer and AI model you choose.",
  },
  {
    icon: CheckCircle,
    title: "Proves real bugs before posting",
    text: "Reproduces issues on your code and running app against base, with optional screenshots and video proof.",
  },
  {
    icon: GithubLogo,
    title: "Posts clean comments on GitHub",
    text: "Leaves concise inline findings with reproduction details and resolves threads automatically once fixed.",
  },
] as const;

/** First-visit screen: clear plain-English overview plus a fast repository picker with explicit 1-step setup. */
export function VerifyFirstVisit({ home, places }: { home: VerifyHome; places: VerifyPlaces }) {
  return (
    <div className="vf-page vf-first">
      <header className="vf-welcome-head">
        <div className="vf-welcome-badge">
          <VerifyMark size={18} />
          <span>{BRAND.VERIFY_NAME}</span>
        </div>
        <h1>Automated PR reviews that prove every bug.</h1>
        <p>
          Choose a repository below to pick where reviews run, which AI model to use, and how visual proof is attached.
        </p>
      </header>

      <ol className="vf-beats" aria-label={`How ${BRAND.VERIFY_NAME} works`}>
        {BEATS.map(({ icon: Glyph, title, text }) => (
          <li key={title} className="kit-card vf-beat">
            <span className="vf-beat-icon" aria-hidden><Glyph size={17} weight="duotone" /></span>
            <h2>{title}</h2>
            <p>{text}</p>
          </li>
        ))}
      </ol>

      <section className="kit-card vf-first-list" aria-label="Choose a repository">
        <header>
          <div>
            <h2>Enable {BRAND.VERIFY_TAB_LABEL} on a repository</h2>
            <p>Your active {BRAND.NAME} projects appear first. Search to find any other repository on GitHub.</p>
          </div>
        </header>
        <VerifyAddRepos home={home} places={places} setupPresentation="dialog" />
      </section>
    </div>
  );
}
