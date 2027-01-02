import { useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CaretRight } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { countOtherSummaryBugs, parseVerifyProofMediaFromComment } from "../../../../shared/verify/verifyGithubFormat";
import { verifyRunRoute } from "../../../../shared/verify/verifyRoutes";
import type { VerifyProofPolicy, VerifyRunDetail } from "../../../../shared/verify/verifyTypes";
import { relativeWhen } from "../../../lib/format";
import { patchPostedFinding, usePostedVerifyRun } from "../../../state/postedVerifyRuns";
import { verifyHomeNow } from "../../../state/verifyHomeStore";
import { VerifyFindingCard } from "../../verify/VerifyFindingCard";
import { VerifyMark } from "../../verify/VerifyMark";
import { VerifyPill } from "../../verify/verifyParts";
import { SEVERITY_WORDS, TIER_WORDS, bugCounts, reportedFindings, verdictOf, type VerifyTone } from "../../verify/verifyWords";
import { PrMarkdown } from "./PrMarkdown";
import type { PrVerifyCardProps } from "./PrVerifyCardLazy";
import "../../verify/verify.css";

/**
 * A comment of DAEX Verify, drawn as DAEX draws the review. What the account
 * knows about the review fills it in; someone whose account cannot read it gets
 * the comment's own words.
 */
export default function PrVerifyCard(props: PrVerifyCardProps) {
  return props.marker.kind === "summary" ? <Summary {...props} /> : <Finding {...props} />;
}

/** The summary's first line, and what comes after it without its title and its link. */
function readSummary(body: string): { verdict: string; rest: string; count: number } {
  const parts = body.replace(/\r\n?/g, "\n").replace(/^\s*<!--[^<>]*-->\s*/, "").replace(/^### DAEX Verify\s+/, "").replace(/\s*\[Open [^\]\n]*\]\([^)\n]*\)\s*$/, "").split("\n\n");
  const verdict = (parts[0] ?? "").replace(/`/g, "");
  return { verdict, rest: parts.slice(1).join("\n\n"), count: Number(/^Found (\d+) bugs?/.exec(verdict)?.[1] ?? 0) };
}

const policyOf = (detail: VerifyRunDetail, repo: string): VerifyProofPolicy => detail.proofPolicy ?? verifyHomeNow()?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase())?.config.proofPolicy ?? "proven_and_verified";

/** What the comment itself says it came to, for when the review cannot be read. */
function verdictOfText(verdict: string, count: number): { label: string; tone: VerifyTone } {
  if (count) return { label: `${count} ${count === 1 ? "bug" : "bugs"}`, tone: "crit" };
  return /not a clean result/.test(verdict) ? { label: "Incomplete", tone: "warn" } : { label: "Clean", tone: "ok" };
}

function stripVideoLines(markdown: string, videoUrls: ReadonlySet<string>): string {
  if (!videoUrls.size) return markdown;
  const out: string[] = [];
  let openFenceLen = 0;
  let removedPrev = false;
  for (const line of markdown.split("\n")) {
    const trimmed = line.trim();
    const fence = /^(`{3,})/.exec(trimmed);
    if (fence) {
      const len = fence[1]!.length;
      if (openFenceLen === 0) openFenceLen = len;
      else if (len >= openFenceLen && /^`{3,}$/.test(trimmed)) openFenceLen = 0;
      removedPrev = false;
      out.push(line);
      continue;
    }
    if (openFenceLen > 0) {
      out.push(line);
      continue;
    }
    const match = /^\[[^\]]*\]\((https:\/\/[^\s()<>"'\\]+)\)$/.exec(trimmed);
    if (match && videoUrls.has(match[1]!)) {
      removedPrev = true;
      continue;
    }
    // Collapse only the orphaned blank line immediately following a stripped video link, never blank
    // lines inside fenced reproduction scripts or user-authored markdown blocks.
    if (removedPrev && !trimmed && out.length > 0 && !out[out.length - 1]!.trim()) {
      continue;
    }
    removedPrev = false;
    out.push(line);
  }
  return out.join("\n").trim();
}

function Summary({ marker, body, repo, timestamp }: PrVerifyCardProps) {
  const detail = usePostedVerifyRun(marker.runId);
  const { verdict, rest, count } = readSummary(body);
  const findings = detail ? reportedFindings(detail.findings, policyOf(detail, repo)) : [];
  const fallbackVideos = !detail ? parseVerifyProofMediaFromComment(body).filter((entry) => entry.kind === "video") : [];
  const fallbackVideoUrls = new Set(fallbackVideos.map((entry) => entry.url));
  // The comment lists every bug still open on the pull request. Some can be from an earlier review.
  // Every bug of this review counts as its own, one that is closed or that the settings hide by now too.
  const earlier = detail ? countOtherSummaryBugs(rest, detail.findings) : 0;
  const pill = detail && !earlier ? verdictOf(detail.run, bugCounts(findings), policyOf(detail, repo)) : verdictOfText(verdict, count);
  const [whole, setWhole] = useState(false);
  return (
    <section className="vf-pr" aria-label={`${BRAND.VERIFY_NAME}: ${pill.label}`}>
      <header>
        <VerifyMark size={26} />
        <div>
          <b>{BRAND.VERIFY_NAME}</b>
          <span>{verdict}</span>
        </div>
        <span className="vf-pr-end">
          <VerifyPill tone={pill.tone}>{pill.label}</VerifyPill>
          {timestamp ? <time dateTime={timestamp}>{relativeWhen(timestamp)}</time> : null}
          {detail ? <OpenRun runId={marker.runId} primary /> : null}
        </span>
      </header>
      {findings.length ? <div className="vf-pr-findings">{findings.map((finding) => <VerifyFindingCard key={finding.id} compact finding={finding} run={detail!.run} onAnswered={(next) => patchPostedFinding(marker.runId, next)} />)}</div> : null}
      {!detail && rest ? <div className="vf-pr-text"><Markdown repo={repo}>{stripVideoLines(rest, fallbackVideoUrls)}</Markdown></div> : null}
      {!detail && fallbackVideos.length ? (
        <div className="vf-media">
          {fallbackVideos.map((media, index) => (
            <figure key={`${media.url}-${index}`}>
              <video src={media.url} controls playsInline preload="metadata" aria-label={media.caption ?? "Recording"} />
              {media.caption ? <figcaption>{media.caption}</figcaption> : null}
            </figure>
          ))}
        </div>
      ) : null}
      {earlier ? (
        <div className="vf-more vf-pr-text" data-open={whole || undefined}>
          <button type="button" aria-expanded={whole} onClick={() => setWhole(!whole)}><CaretRight size={11} weight="bold" aria-hidden />{earlier} more from earlier reviews</button>
          {whole ? <Markdown repo={repo}>{rest}</Markdown> : null}
        </div>
      ) : null}
    </section>
  );
}

/** The comment on a changed line. Its file, author and time are already around it. */
function Finding({ marker, body, repo }: PrVerifyCardProps) {
  const detail = usePostedVerifyRun(marker.runId);
  if (marker.kind !== "finding") return null;
  const finding = detail?.findings.find((entry) => entry.id === marker.findingId);
  const fallbackVideos = !detail || !finding ? parseVerifyProofMediaFromComment(body).filter((entry) => entry.kind === "video") : [];
  const fallbackVideoUrls = new Set(fallbackVideos.map((entry) => entry.url));
  const fallbackBody = stripVideoLines(body.replace(/\s*\[Open (?:Verify Run )?in DAEX\]\([^)\n]*\)\s*$/, ""), fallbackVideoUrls);
  return (
    <div className="vf-pr" data-inline>
      {detail && finding ? <VerifyFindingCard compact finding={finding} run={detail.run} onAnswered={(next) => patchPostedFinding(marker.runId, next)} /> : (
        <>
          <div className="vf-finding-head">
            <span className="vf-pill vf-tier" data-tone={marker.tier === "PROVEN" ? "crit" : "warn"} title={TIER_WORDS[marker.tier].hint}>{TIER_WORDS[marker.tier].label}<span className="sr-only">. {TIER_WORDS[marker.tier].hint}</span></span>
            <span className="vf-sev">{SEVERITY_WORDS[marker.severity].label}</span>
          </div>
          <Markdown repo={repo}>{fallbackBody}</Markdown>
          {fallbackVideos.length ? (
            <div className="vf-media">
              {fallbackVideos.map((media) => (
                <figure key={media.url}>
                  <video src={media.url} controls playsInline preload="metadata" aria-label={media.caption ?? "Recording"} />
                  {media.caption ? <figcaption>{media.caption}</figcaption> : null}
                </figure>
              ))}
            </div>
          ) : null}
        </>
      )}
      {detail ? <OpenRun runId={marker.runId} /> : null}
    </div>
  );
}

function OpenRun({ runId, primary = false }: { runId: string; primary?: boolean }) {
  return <Link className={primary ? "kit-btn" : "vf-link"} data-size={primary ? "sm" : undefined} to={verifyRunRoute(runId)}>Open Verify run<ArrowRight size={12} aria-hidden /></Link>;
}

function Markdown({ repo, children }: { repo: string; children: string }) {
  const [owner = "", name = ""] = repo.split("/");
  return <PrMarkdown repoOwner={owner} repoName={name} dense>{children}</PrMarkdown>;
}
