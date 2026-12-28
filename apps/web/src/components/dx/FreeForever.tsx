import { Link } from "react-router-dom";
import { Moon, Smartphone } from "lucide-react";
import { formatCount } from "../../lib/cloudPricing";
import { ALL_PLAN_MODELS, UNLIMITED_FREE_MODELS } from "../../lib/freeModels";
import { MARKETING_CTA_POSITIONS } from "../../lib/marketingAnalytics";
import type { PricingView } from "../../lib/pricingView";
import { AppleMark, LinuxMark, WindowsMark } from "../home/marks";
import { ProviderMark, providerById } from "../home/providers";
import { DownloadButton } from "./ctas";

const AGENTS = ["claude", "codex", "cursor", "copilot", "grok", "opencode", "kimi", "qwen", "droid", "antigravity"];
const FREE_MODEL_MAKERS = Array.from(
  new Map(ALL_PLAN_MODELS.map((model) => [model.logo, { id: model.logo, name: model.maker }])).values(),
);

/** What costs nothing on any plan, as `/pricing`'s selling section: your own computers, then AI, Free Models and sleep. */
export function FreeForever({ view }: { view: PricingView }) {
  const medium = view.machines.find((machine) => machine.id === "medium");
  return (
    <section className="free-forever" aria-labelledby="free-forever">
      <div className="free-forever-lead dx-stage dx-dark dx-glide">
        <div className="free-forever-words">
          <h2 id="free-forever">
            <span>$0 forever</span>
            on your own computers
          </h2>
          <p>Every agent, with no seat fees.</p>
          <div className="free-forever-get">
            <DownloadButton position={MARKETING_CTA_POSITIONS.PRICING_PAGE} />
            <span role="img" aria-label="Works on Mac, Windows, Linux and iPhone">
              <AppleMark className="h-5 w-5" />
              <WindowsMark className="h-[18px] w-[18px]" />
              <LinuxMark className="h-5 w-5" />
              <Smartphone className="h-5 w-5" />
            </span>
          </div>
        </div>
        <img
          src="/images/redesign/pricing/computers.webp"
          width={1000}
          height={690}
          loading="lazy"
          decoding="async"
          alt="Your computers in DAEX: a Mac, a Windows PC and a build server, all connected"
        />
      </div>

      <ul>
        <li className="dx-glide">
          <div className="free-forever-art free-forever-agents">
            {AGENTS.map((id) => (
              <span key={id}>
                <ProviderMark provider={providerById(id)} className="h-6 w-6" />
              </span>
            ))}
          </div>
          <h3>0% markup</h3>
          <p>Bring the AI plans you already pay for.</p>
        </li>
        <li className="dx-glide">
          <div className="free-forever-art free-forever-models">
            {FREE_MODEL_MAKERS.map((maker) => (
              <span key={maker.id}>
                <ProviderMark provider={providerById(maker.id)} className="h-[18px] w-[18px] shrink-0" />
                {maker.name}
              </span>
            ))}
          </div>
          <h3>
            <Link to="/free" className="transition-colors hover:text-[color:var(--dx-violet-ink)]">
              Free Models
            </Link>
          </h3>
          <p>{ALL_PLAN_MODELS.length} models ({UNLIMITED_FREE_MODELS.length} unlimited), no key. US, Canada, UK &amp; Australia.</p>
        </li>
        <li className="dx-glide">
          <div className="free-forever-art free-forever-sleep">
            <span>
              <i className="dx-live-dot" /> Awake
              <b>{medium ? `${formatCount(medium.price.now)} credits / hr` : ""}</b>
            </span>
            <span data-asleep>
              <Moon className="h-4 w-4" aria-hidden /> Asleep
              <b>0 credits</b>
            </span>
          </div>
          <h3>Asleep costs 0</h3>
          <p>Computers sleep when the work stops.</p>
        </li>
      </ul>
    </section>
  );
}
