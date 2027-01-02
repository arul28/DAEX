import { useEffect, useId, useRef, useState } from "react";
import { ArrowSquareOut, CaretRight, CheckCircle, CircleNotch, Copy, FileCode, HandPalm, Play } from "@phosphor-icons/react";
import { verifyFileLink } from "../../../shared/verify/verifyGithubFormat";
import type { VerifyFeedback, VerifyFinding, VerifyProofMedia, VerifyRun } from "../../../shared/verify/verifyTypes";
import { copyTextToClipboard } from "../../lib/launchPromptClipboard";
import { openExternalUrl } from "../../lib/openExternal";
import { verifyHomeNow } from "../../state/verifyHomeStore";
import { MediaLightbox } from "../ui/MediaLightbox";
import { answerFinding } from "./verifyActions";
import { VerifyPill } from "./verifyParts";
import { SEVERITY_WORDS, TIER_WORDS } from "./verifyWords";

/** Text with its `code` drawn as code, and nothing else read into it: an agent wrote it. */
export function CodeWords({ text }: { text: string }) {
  return <>{text.split(/(`[^`\n]+`)/).map((part, index) => (index % 2 ? <code key={index}>{part.slice(1, -1)}</code> : part))}</>;
}

/** False only when the repository's rules are known and this bug has none, such as when the list was full or the rule was deleted. */
function ruleSaved(repo: string, findingId: string): boolean {
  const rules = verifyHomeNow()?.repos.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase())?.config.memoryRules;
  return !rules || rules.some((rule) => rule.sourceFindingId === findingId);
}

/** One bug: how sure it is, where, what goes wrong, and how to see it again. Used on a review's page and in a pull request. */
export function VerifyFindingCard({ finding, run, onAnswered, compact = false }: {
  finding: VerifyFinding;
  run: Pick<VerifyRun, "id" | "repo" | "headSha">;
  onAnswered: (finding: VerifyFinding) => void;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [viewed, setViewed] = useState<VerifyProofMedia | null>(null);
  const intended = finding.feedback === "intended_behavior";
  const tier = TIER_WORDS[finding.tier];
  const severity = SEVERITY_WORDS[finding.severity];
  const lines = finding.endLine && finding.endLine > finding.line ? `${finding.line}–${finding.endLine}` : String(finding.line);
  const answer = async (feedback: VerifyFeedback) => {
    if (busy) return;
    setBusy(true);
    const next = await answerFinding(run.id, finding.id, feedback, run.repo);
    setBusy(false);
    if (next) onAnswered(next);
  };
  return (
    <article className="kit-card vf-finding" data-tier={finding.tier} data-intended={intended || undefined} data-compact={compact || undefined} aria-label={finding.title}>
      <div className="vf-finding-head">
        <span className="vf-pill vf-tier" data-tone={finding.tier === "PROVEN" ? "crit" : "warn"} title={tier.hint}>{tier.label}<span className="sr-only">. {tier.hint}</span></span>
        <span className="vf-sev">{severity.label}</span>
        <button type="button" className="vf-file" title={`Open ${finding.file} on GitHub`} onClick={() => openExternalUrl(verifyFileLink(run.repo, run.headSha, finding))}>
          <FileCode size={13} aria-hidden /><span className="vf-cut">{finding.file}</span><span>:{lines}</span><ArrowSquareOut size={11} aria-hidden />
        </button>
        {finding.inDiff ? null : <VerifyPill tone="muted" title="This pull request breaks a file that it does not change">Outside this change</VerifyPill>}
        {finding.resolvedAt ? <VerifyPill tone="ok" title="A later review found it fixed">Fixed since</VerifyPill> : null}
      </div>
      <h3><CodeWords text={finding.title} /></h3>
      <p><CodeWords text={finding.explanation} /></p>
      {finding.proofMedia?.length ? (
        <div className="vf-media">
          {finding.proofMedia.map((media) => (
            <figure key={media.url}>
              <button type="button" onClick={() => setViewed(media)} aria-label={`Open ${media.kind === "video" ? "the video" : "the picture"}${media.caption ? `: ${media.caption}` : ""}`}>
                {media.kind === "video" ? <><video src={media.url} muted playsInline preload="metadata" /><i><Play size={18} weight="fill" aria-hidden /></i></> : <img src={media.url} alt="" loading="lazy" draggable={false} />}
              </button>
              {media.caption ? <figcaption>{media.caption}</figcaption> : null}
            </figure>
          ))}
        </div>
      ) : null}
      <Proof finding={finding} />
      {finding.resolvedAt && !intended ? null : <footer>
        {intended ? (
          <>
            <span className="vf-learned" role="status"><CheckCircle size={14} weight="fill" aria-hidden />{ruleSaved(run.repo, finding.id) ? "Saved as a rule. It won't flag this again." : "Marked as intended."}</span>
            <button type="button" className="vf-link" disabled={busy} onClick={() => void answer(null)}>Undo</button>
          </>
        ) : (
          <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={() => void answer("intended_behavior")}>
            {busy ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : <HandPalm size={13} aria-hidden />}Intended behavior<span className="vf-btn-more">(don't flag again)</span>
          </button>
        )}
      </footer>}
      {viewed ? <MediaLightbox src={viewed.url} kind={viewed.kind} title={viewed.caption ?? finding.title} onClose={() => setViewed(null)} /> : null}
    </article>
  );
}

/** What both runs printed, and the script. Closed until someone wants it. */
function Proof({ finding }: { finding: VerifyFinding }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { headOutput, baseOutput, reproScript } = finding;
  if (!headOutput && !baseOutput && !reproScript) return null;
  return (
    <div className="vf-proof" data-open={open || undefined}>
      <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <CaretRight size={11} weight="bold" aria-hidden />See the proof
      </button>
      {open ? (
        <div id={id}>
          {headOutput || baseOutput ? (
            <div className="vf-outputs">
              {headOutput ? <Output tone="bad" title="With this change" side="HEAD" text={headOutput} /> : null}
              {baseOutput ? <Output tone="good" title="Without it" side="BASE" text={baseOutput} /> : null}
            </div>
          ) : null}
          {reproScript ? (
            <div className="vf-script">
              <div><span className="vf-cut">{reproScript.fileName}</span><CopyButton text={reproScript.content} label="Copy script" /></div>
              <pre tabIndex={0}>{reproScript.content}</pre>
              <div><code className="vf-cut">{reproScript.command}</code><CopyButton text={reproScript.command} label="Copy command" /></div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** What the script printed, without the line that only the runner reads. */
const printed = (text: string): string => text.replace(/^[ \t]*DAEX_VERIFY_RESULT:.*$/gm, "").trim();

function Output({ tone, title, side, text }: { tone: "good" | "bad"; title: string; side: string; text: string }) {
  const words = printed(text);
  if (!words) return <figure className="vf-output" data-tone={tone}><figcaption><i aria-hidden />{title}<small>{side}</small></figcaption><p>{tone === "bad" ? "The bug showed." : "It worked."}</p></figure>;
  return <figure className="vf-output" data-tone={tone}><figcaption><i aria-hidden />{title}<small>{side}</small></figcaption><pre tabIndex={0}>{words}</pre></figure>;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);
  const copy = async () => {
    if (!await copyTextToClipboard(text)) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1_500);
  };
  return <button type="button" className="vf-link" onClick={() => void copy()}><Copy size={12} aria-hidden />{copied ? "Copied" : label}</button>;
}
