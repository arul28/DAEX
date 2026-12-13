import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { LINKS } from "../../lib/links";
import { MARKETING_FEATURES } from "../../lib/marketingAnalytics";
import { GithubMark } from "../home/marks";

const STARS_CACHE_KEY = "ade-github-stars";

export function useGithubStars() {
  // The server and first browser render both omit the count.
  const [stars, setStars] = useState<number | null>(null);
  useEffect(() => {
    try {
      const cached = sessionStorage.getItem(STARS_CACHE_KEY);
      if (cached && /^\d+$/.test(cached) && Number.isSafeInteger(Number(cached))) {
        setStars(Number(cached));
        return;
      }
    } catch {
      // Browsers can disable storage independently of network access.
    }

    const controller = new AbortController();
    fetch(`https://api.github.com/repos/${LINKS.repo}`, { signal: controller.signal, referrerPolicy: "no-referrer" })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        const count = data?.stargazers_count;
        if (controller.signal.aborted || !Number.isSafeInteger(count) || count < 0) return;
        setStars(count);
        try {
          sessionStorage.setItem(STARS_CACHE_KEY, String(count));
        } catch {
          // Still show the live count for this page.
        }
      })
      .catch(() => {}); // A failed or rate-limited request leaves a working repo link.
    return () => controller.abort();
  }, []);
  return stars;
}

export function GithubStars({ stars, drawer = false }: { stars: number | null; drawer?: boolean }) {
  return (
    <a
      href={LINKS.github}
      target="_blank"
      rel="noreferrer"
      aria-label={`Star ${BRAND.NAME} on GitHub${stars === null ? "" : `, ${stars} stars`}`}
      data-ade-analytics-feature={MARKETING_FEATURES.VIEW_GITHUB}
      className="inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-white/20 bg-white/[0.05] px-3.5 text-[14px] font-medium text-white transition-colors hover:bg-white/10"
    >
      <GithubMark className="h-4 w-4" />
      {drawer ? "GitHub" : "Star"}
      {stars !== null && (
        <span className="inline-flex items-center gap-1.5 border-l border-white/20 pl-2.5 text-[13px] leading-4 tabular-nums">
          <Star className="h-3.5 w-3.5 fill-amber-300 text-amber-300" />
          {stars >= 1000 ? `${(stars / 1000).toFixed(stars >= 10_000 ? 0 : 1)}k` : stars}
        </span>
      )}
    </a>
  );
}

export function ProductHuntBadge() {
  return (
    <a
      href="https://www.producthunt.com/products/ade-agentic-development-environment?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-ade-2"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex w-fit shrink-0 rounded-lg transition-opacity hover:opacity-85"
    >
      <img
        src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1205327&theme=dark"
        referrerPolicy="no-referrer"
        alt={`${BRAND.NAME} on Product Hunt`}
        width={150}
        height={32}
        className="h-8 w-auto"
      />
    </a>
  );
}

export function OpenSourceLink() {
  return (
    <a
      href={LINKS.github}
      target="_blank"
      rel="noreferrer"
      data-ade-analytics-feature={MARKETING_FEATURES.VIEW_GITHUB}
      className="mt-3 inline-flex min-h-8 items-center gap-2 text-[14px] font-medium text-white/80 transition-colors hover:text-white hover:underline hover:underline-offset-4"
    >
      <GithubMark className="h-4 w-4" /> Open source on GitHub
    </a>
  );
}
