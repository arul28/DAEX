import { BRAND } from "../../../shared/brand";
import type { VerifyHome } from "../../../shared/verify/verifyTypes";
import { VerifyAddRepos } from "./VerifyAddRepos";
import { VerifyMark } from "./VerifyMark";
import type { VerifyPlaces } from "./verifyPlaces";

/** Nothing is set up: what it does, drawn as the comment people get, and the person's repositories with one button each. */
export function VerifyFirstVisit({ home, places }: { home: VerifyHome; places: VerifyPlaces }) {
  return (
    <div className="vf-page vf-first">
      <section className="vf-hero">
        <div className="vf-hero-words">
          <h1>Bugs in your pull requests, proven.</h1>
          <p>{BRAND.VERIFY_NAME} runs the code with and without each change, and only calls a bug proven when it breaks.</p>
        </div>
        <SampleComment />
      </section>
      <section className="kit-card vf-first-list" aria-label="Your GitHub repositories">
        <header>
          <h2>Turn it on for a repository</h2>
          <p>Checks code right away, on your computer with your own AI plan. Testing your app is an optional next step.</p>
        </header>
        <VerifyAddRepos home={home} places={places} />
      </section>
    </div>
  );
}

/** What lands on GitHub. A drawing: it can't be pressed, and screen readers get one sentence. */
function SampleComment() {
  return (
    <div className="vf-sample" role="img" aria-label="Example: a comment on a pull request that shows a bug, which fails with the change and passes without it.">
      <div className="vf-sample-head"><VerifyMark size={20} /><b>{BRAND.VERIFY_NAME}</b><span>on src/cart.ts</span></div>
      <div className="vf-sample-body">
        <span className="vf-pill" data-tone="crit">PROVEN 2/2</span>
        <strong>Removing the last item leaves the old total</strong>
        <div className="vf-sample-runs">
          <span data-bad><i />With this change<b>total: $24</b></span>
          <span data-good><i />Without it<b>total: $0</b></span>
        </div>
      </div>
    </div>
  );
}
