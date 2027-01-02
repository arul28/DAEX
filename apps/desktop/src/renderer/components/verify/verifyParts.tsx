import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { CaretLeft, CircleNotch, GithubLogo, Lightning, Play } from "@phosphor-icons/react";
import { cloudHoursLeftMilli } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { githubAvatarAt } from "../../../shared/githubAvatar";
import { VERIFY_ROUTE, verifyRunRoute } from "../../../shared/verify/verifyRoutes";
import { isVerifyRunLive, type VerifyRepoSummary, type VerifyRun } from "../../../shared/verify/verifyTypes";
import { formatAgo } from "../../lib/format";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { verifyHomeNow } from "../../state/verifyHomeStore";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import { cn } from "../ui/cn";
import { startVerify } from "./verifyActions";
import type { VerifyPlaces } from "./verifyPlaces";
import { modelName, runDurationMs, runNow, spanWords, verdictOf, type VerifyTone } from "./verifyWords";

/** The pieces that more than one of Verify's pages draws. */

export function VerifyPill({ tone, title, children }: { tone: VerifyTone; title?: string; children: ReactNode }) {
  return <span className="vf-pill" data-tone={tone} title={title}>{tone === "live" ? <i className="vf-live" aria-hidden /> : null}{children}</span>;
}

/** A centred message in place of a page. */
export function VerifyMessage({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="vf-message" role="status"><h1>{title}</h1>{children ? <p>{children}</p> : null}{action}</div>;
}

export function VerifyBack({ to = VERIFY_ROUTE, label = BRAND.VERIFY_TAB_LABEL }: { to?: string; label?: string }) {
  return <Link to={to} className="vf-back"><CaretLeft size={12} weight="bold" aria-hidden />{label}</Link>;
}

/** The picture of a repository's owner on GitHub, or its first letter. */
export function VerifyRepoAvatar({ repo, size = 24 }: { repo: string; size?: number }) {
  const [failed, setFailed] = useState(false);
  const [owner = "", name = repo] = repo.split("/");
  return (
    <span className="vf-avatar" style={{ width: size, height: size, fontSize: Math.round(size * 0.48) }} aria-hidden>
      {failed ? name.charAt(0).toUpperCase() : (
        <img src={githubAvatarAt(`https://github.com/${encodeURIComponent(owner)}.png`, size * 2)} alt="" width={size} height={size} loading="lazy" draggable={false} onError={() => setFailed(true)} />
      )}
    </span>
  );
}

/** What the account has left on DAEX Cloud, and why a review here usually takes none of it. */
export function VerifyCreditsPill({ usedMilli }: { usedMilli: number }) {
  const account = useCloudAccount(true);
  const ref = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  if (!account) return null;
  const words = cloudUnitWords(account);
  return (
    <>
      <button ref={ref} type="button" className="kit-btn vf-credits" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <Lightning size={12} weight="fill" aria-hidden />
        <span className="kit-num" data-face="ui">{words.milli(cloudHoursLeftMilli(account))}</span>
      </button>
      <AnchoredMenu id={id} open={open} anchorRef={ref} onClose={() => setOpen(false)} placement="bottom-end" role="dialog" aria-label="Credits" className="kit-popover vf-credits-pop">
        <b>{BRAND.VERIFY_TAB_LABEL} used {words.milli(usedMilli)} this month</b>
        <p>Your own computers use none.</p>
      </AnchoredMenu>
    </>
  );
}

/** The number in `212`, `#212` or a link to the pull request. A link to another repository's is none. */
export function pullNumberOf(text: string, repo: string): number | null {
  const value = text.trim();
  const link = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i.exec(value);
  const digits = link ? (link[1]!.toLowerCase() === repo.toLowerCase() ? link[2]! : "") : /^#?(\d{1,9})$/.exec(value)?.[1] ?? "";
  const number = Number(digits);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

const RECENT_PULLS = 4;

/** "Run on PR": a number or a link, or one of the pull requests it checked lately. */
export function RunOnPrButton({ summary, places, primary = false }: { summary: VerifyRepoSummary; places: VerifyPlaces; primary?: boolean }) {
  const navigate = useNavigate();
  const ref = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [starting, setStarting] = useState(false);
  const mounted = useMounted();
  const { repo, config } = summary;
  const number = pullNumberOf(text, repo);
  const recent: VerifyRun[] = [];
  if (open) {
    for (const run of verifyHomeNow()?.recentRuns ?? []) {
      if (run.repo.toLowerCase() === repo.toLowerCase() && !isVerifyRunLive(run.status) && recent.length < RECENT_PULLS && !recent.some((entry) => entry.prNumber === run.prNumber)) recent.push(run);
    }
  }
  const start = async (prNumber: number) => {
    if (starting) return;
    setStarting(true);
    const target = config.computeConfig.target;
    const pin = target.kind === "own_machine" ? places.of(repo).find((place) => place.machineKey === target.machineKey)?.pin ?? null : null;
    const run = await startVerify(repo, prNumber, pin);
    setStarting(false);
    if (!run || !mounted.current) return;
    setOpen(false);
    navigate(verifyRunRoute(run.id));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (number) void start(number);
  };
  useEffect(() => { if (open) field.current?.focus(); }, [open]);
  return (
    <>
      <button ref={ref} type="button" className={cn("kit-btn", primary && "kit-btn-primary")} data-size="sm" disabled={!config.enabled} title={config.enabled ? undefined : `Turn on ${BRAND.VERIFY_TAB_LABEL} first`} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        <Play size={11} weight="fill" aria-hidden />Run on PR
      </button>
      <AnchoredMenu id={id} open={open} anchorRef={ref} onClose={() => setOpen(false)} role="dialog" aria-label={`Check a pull request of ${repo}`} className="kit-popover vf-pr-pop">
        <form onSubmit={submit}>
          <label htmlFor={`${id}-pr`}>Pull request</label>
          <div className="vf-pr-line">
            <input ref={field} id={`${id}-pr`} className="kit-input" value={text} placeholder="Number or link" autoComplete="off" aria-invalid={text.trim() !== "" && !number} onChange={(event) => setText(event.target.value)} />
            <button type="submit" className="kit-btn kit-btn-primary" disabled={!number || starting}>{starting ? <CircleNotch size={12} className="animate-spin" aria-label="Starting" /> : "Check it"}</button>
          </div>
        </form>
        {recent.length ? (
          <div role="group" aria-label="Checked lately" className="vf-pr-recent">
            <span className="vf-pop-head">Check again</span>
            {recent.map((run) => (
              <button key={run.id} type="button" className="kit-row" disabled={starting} onClick={() => void start(run.prNumber)}>
                <span className="kit-num vf-dim">#{run.prNumber}</span><span className="vf-cut">{run.prTitle}</span>
              </button>
            ))}
          </div>
        ) : null}
      </AnchoredMenu>
    </>
  );
}

/** One review: what it checks, what it does now or came to, and where and how long it ran. */
export function VerifyRunRow({ run, proofPolicy, places, now }: { run: VerifyRun; proofPolicy: VerifyRepoSummary["config"]["proofPolicy"]; places: VerifyPlaces; now: number }) {
  const navigate = useNavigate();
  const verdict = verdictOf(run, run.bugs ?? null, proofPolicy);
  const live = isVerifyRunLive(run.status);
  const computer = places.nameOf(run.machineKey ?? (run.target.kind === "own_machine" ? run.target.machineKey : null));
  const took = runDurationMs(run, now);
  return (
    <button type="button" role="listitem" className="kit-row ade-welcome-item vf-run" onClick={() => navigate(verifyRunRoute(run.id))} title={`#${run.prNumber} ${run.prTitle}`}>
      <VerifyRepoAvatar repo={run.repo} size={26} />
      <span className="ade-welcome-item-text">
        <span className="ade-welcome-item-title"><span className="kit-num vf-dim">#{run.prNumber}</span> {run.prTitle}</span>
        <span className="ade-welcome-item-sub" data-live={run.status === "running" || undefined}>{live ? `${run.repo} · ${runNow(run, computer)}` : `${run.repo} · ${formatAgo(run.endedAt ?? run.updatedAt, now)}${run.status === "failed" ? ` · ${runNow(run, computer)}` : ""}`}</span>
      </span>
      <span className="vf-run-facts">
        {modelName(run.modelId) ? <span className="vf-chip">{modelName(run.modelId)}</span> : null}
        <span className="vf-chip">{computer}</span>
      </span>
      <span className="vf-run-time kit-num" data-face="ui">{took === null ? "" : spanWords(took)}</span>
      <span className="vf-run-verdict"><VerifyPill tone={verdict.tone}>{verdict.label}</VerifyPill></span>
    </button>
  );
}

export const VERIFY_GITHUB_SETTINGS = "/settings?tab=integrations#github-connection";

export function ConnectGithub() {
  const navigate = useNavigate();
  return <button type="button" className="kit-btn kit-btn-primary" onClick={() => navigate(VERIFY_GITHUB_SETTINGS)}><GithubLogo size={14} aria-hidden />Connect GitHub</button>;
}

/** The arrow keys of a group of `role="radio"` buttons: they move to the next one and pick it. */
export function onRadioKeys(event: KeyboardEvent<HTMLElement>): void {
  const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]")];
  const next = radios[(radios.indexOf(event.target as HTMLButtonElement) + step + radios.length) % radios.length];
  next?.focus();
  next?.click();
}

/** False once the person left: a late answer must not pull them back. */
export function useMounted(): { readonly current: boolean } {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

/** The time now, moving once a second while something runs. */
export function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => { if (!document.hidden) setNow(Date.now()); }, running ? 1_000 : 60_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}
