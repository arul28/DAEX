import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { BRAND } from "../brand";
import { TitleWithCode } from "../TitleWithCode";
import { UPSTREAM_MAX_LABELS, UPSTREAM_MAX_OPEN_PULLS, UPSTREAM_RULES_PATH, upstreamRepoOf, upstreamRulesText } from "../../../../account-directory/src/cloud/upstreamRules";
import { USUAL_LABELS, invites, labelWords, newRulesFileUrl, rankLabels, readJoinIssues, readJoinProject, type JoinIssues, type JoinLabel, type JoinProject, type JoinResult } from "./upstreamJoinModel";
import "./upstreamJoin.css";

const FIRST_LABELS = 8;
const ROWS = 5;
/** Slots that fit under the issues. */
const SLOTS = 10;
const TYPING_MS = 450;

const PATHS = {
  check: "m5 12.5 4.5 4.5L19 7.5",
  minus: "M6 12h12",
  plus: "M12 6v12M6 12h12",
  copy: "M9 9V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3M6 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
  pull: "M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-3m2.5-2.5L12 7l2.5 2.5M6 8.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Zm0 11.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Zm12 0a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Z",
};
const Icon = ({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={PATHS[name]} /></svg>
);

const dot = (label: JoinLabel): CSSProperties => ({ "--c": label.color ? `#${label.color}` : "currentColor" }) as CSSProperties;

/** One answer of GitHub for `key`, read a moment after the person stops. Undefined while it is read. */
function useGithub<T>(key: string | null, read: (signal: AbortSignal) => Promise<T>): T | undefined {
  const [answer, setAnswer] = useState<{ key: string; value: T } | null>(null);
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (!key) return undefined;
    const stop = new AbortController();
    const timer = window.setTimeout(() => void latest.current(stop.signal).then((value) => !stop.signal.aborted && setAnswer({ key, value })), TYPING_MS);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
    };
  }, [key]);
  return answer?.key === key ? answer?.value : undefined;
}

type DataAttributes = Record<`data-${string}`, string>;
type StepState = "todo" | "now" | "done";
/** The steps' heading: one level below the host's own title. */
const Heading = createContext<"h2" | "h3">("h2");

function Step({ at, state, title, children }: { at: number; state: StepState; title: string; children: ReactNode }) {
  const Title = useContext(Heading);
  return (
    <li className="uj-step" data-state={state} style={{ gridArea: `s${at}` }}>
      <span className="uj-mark" aria-hidden>{state === "done" ? <Icon name="check" size={17} /> : at}</span>
      <Title className="uj-title">{title}</Title>
      <div className="uj-fold"><div className="uj-body">{children}</div></div>
    </li>
  );
}

/** The file with its keys and comments in colour. */
const RulesFile = ({ text }: { text: string }) => (
  <pre className="uj-code">
    {text.trimEnd().split("\n").map((line, i) => {
      const key = /^([\w-]+:)(.*)$/.exec(line);
      return <span key={i}>{line.startsWith("#") ? <i>{line}</i> : key ? <><b>{key[1]}</b>{key[2]}</> : line}{"\n"}</span>;
    })}
  </pre>
);

type Known = { typed: boolean; repo: string | null; facts: JoinProject | "missing" | null | undefined; issues: JoinIssues | null | undefined; needsLabel: boolean; opened: boolean; busy: boolean; result: JoinResult | null };

/** The otter's sentence: what is true now, or what comes next. */
function otterSays({ typed, repo, facts, issues, needsLabel, opened, busy, result }: Known): string {
  if (busy) return "Looking for the file…";
  if (result?.state === "sent") return "Got it. A person looks at it next!";
  if (result?.state === "joined") return "You're in already!";
  if (result?.state === "no_rules") return `It's not on ${result.branch} yet.`;
  if (result) return "That did not work.";
  if (!repo) return typed ? "Which one on GitHub is it?" : "Which project is yours?";
  if (facts === undefined) return "Let me look…";
  if (facts === "missing") return "I can't find that one.";
  if (opened) return "Merged it? Then submit.";
  if (needsLabel) return "Pick a label.";
  if (facts === null || issues === null) return "I can't see it right now. You can go on.";
  if (issues === undefined) return "Let me look…";
  return issues.issues.length ? "This is what people see." : "Nothing to fix here yet.";
}

/**
 * "Add your project": four steps from top to bottom, and beside them the
 * project as people will see it. One form for the website and the app. The
 * host gives the colours with the `--uj-*` variables, the otter's picture, and
 * the call that sends the project.
 */
export function UpstreamJoin({ otter, heading = "h2", send, openUrl, githubProps, submitProps }: {
  otter: ReactNode;
  heading?: "h2" | "h3";
  send: (repo: string) => Promise<JoinResult>;
  /** The app opens GitHub in the person's browser. The website uses a plain link. */
  openUrl?: (url: string) => void;
  /** The website counts the two buttons by these attributes. */
  githubProps?: DataAttributes;
  submitProps?: DataAttributes;
}) {
  const field = useId();
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState("");
  const [scope, setScope] = useState<"labels" | "all" | null>(null);
  const [changed, setChanged] = useState<Record<string, boolean>>({});
  const [openPulls, setOpenPulls] = useState(3);
  const [more, setMore] = useState(false);
  const [seeFile, setSeeFile] = useState(false);
  const [copied, setCopied] = useState(false);
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<JoinResult | null>(null);

  const repo = upstreamRepoOf(typed);
  const facts = useGithub(repo, (signal) => readJoinProject(repo!, signal));
  const project = facts && facts !== "missing" ? facts : null;
  const offered = useMemo(() => (project?.labels ? rankLabels(project.labels) : USUAL_LABELS), [project]);
  const byLabel = offered.length > 0 && (scope ?? (offered.some(invites) ? "labels" : "all")) === "labels";
  const picked = byLabel ? offered.filter((label) => changed[label.name] ?? invites(label)).slice(0, UPSTREAM_MAX_LABELS).map((label) => label.name) : [];
  const needsLabel = byLabel && !picked.length;
  const text = upstreamRulesText({ labels: picked, openPulls });
  // With no label picked yet the file would say "every issue".
  const fileShown = seeFile && !needsLabel;
  const read = useGithub(project && !needsLabel ? `${project.repo} ${picked.join("\n")}` : null, (signal) => readJoinIssues(project!.repo, picked, signal));
  // While the next answer is read, the last one of this project stays.
  const last = useRef<{ repo: string; issues: JoinIssues } | null>(null);
  if (project && read) last.current = { repo: project.repo, issues: read };
  const issues = read === undefined && last.current && last.current.repo === project?.repo ? last.current.issues : read;

  // GitHub did not answer: the name still reads right, so the form goes on.
  const named = Boolean(repo) && facts !== undefined && facts !== "missing";
  const ready = named && !needsLabel;
  const done = result?.state === "sent" || result?.state === "joined";
  const step = (at: number): StepState => (!named ? (at === 1 ? "now" : "todo") : at === 1 || done || (at < 4 && opened) ? "done" : "now");
  const says = otterSays({ typed: Boolean(typed.trim()), repo, facts, issues, needsLabel, opened, busy, result });

  const type = (next: string) => {
    setTyped(next);
    setResult(null);
    setOpened(false);
    setScope(null);
    setChanged({});
    setMore(false);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    } catch {
      // No clipboard here: the text is on the page to select.
    }
  };
  const submit = async () => {
    const asked = typed;
    setBusy(true);
    setResult(null);
    const answer = await send(project?.repo ?? repo!);
    setBusy(false);
    // An answer about a name that is not in the field any more says nothing.
    if (input.current?.value === asked) setResult(answer);
  };
  const fileUrl = ready ? newRulesFileUrl(project?.repo ?? repo!, project?.branch ?? "main", text) : undefined;

  return (
    <div className="uj"><div className="uj-grid">
      <Heading.Provider value={heading}><ol className="uj-steps">
        <Step at={1} state={step(1)} title="Your project">
          <div className="uj-field">
            {project ? <img src={project.avatar} alt="" width={30} height={30} /> : null}
            <input
              ref={input}
              value={typed}
              onChange={(event) => type(event.target.value)}
              placeholder="github.com/you/project"
              aria-label="Your project on GitHub"
              aria-describedby={`${field}-says`}
              aria-invalid={facts === "missing" || undefined}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </div>
        </Step>

        <Step at={2} state={step(2)} title="What people may fix">
          {offered.length > 0 && (
            <div role="group" aria-label="Which issues" className="uj-switch">
              <button type="button" aria-pressed={byLabel} onClick={() => setScope("labels")}>With a label</button>
              <button type="button" aria-pressed={!byLabel} onClick={() => setScope("all")}>Every issue</button>
            </div>
          )}
          {byLabel && (
            <div role="group" aria-label="Labels" className="uj-labels">
              {offered.filter((label, i) => more || i < FIRST_LABELS || picked.includes(label.name)).map((label) => (
                <button key={label.name} type="button" className="uj-label" style={dot(label)} aria-pressed={picked.includes(label.name)} onClick={() => setChanged((now) => ({ ...now, [label.name]: !picked.includes(label.name) }))}>
                  {labelWords(label.name)}
                </button>
              ))}
              {!more && offered.length > FIRST_LABELS && <button type="button" className="uj-more" onClick={() => setMore(true)}>All {offered.length} labels</button>}
            </div>
          )}
          <div className="uj-limit" role="group" aria-label="People at one time">
            <span>People at one time</span>
            <span className="uj-count">
              <button type="button" aria-label="Fewer" disabled={openPulls <= 1} onClick={() => setOpenPulls((n) => n - 1)}><Icon name="minus" /></button>
              <output aria-live="polite">{openPulls}</output>
              <button type="button" aria-label="More" disabled={openPulls >= UPSTREAM_MAX_OPEN_PULLS} onClick={() => setOpenPulls((n) => n + 1)}><Icon name="plus" /></button>
            </span>
          </div>
        </Step>

        <Step at={3} state={step(3)} title="Add one file on GitHub">
          <p>It holds these rules. GitHub opens with the file filled in. Make a pull request and merge it.</p>
          <div className="uj-actions">
            <a
              {...githubProps}
              className="uj-btn"
              data-main={!opened || undefined}
              href={fileUrl}
              aria-disabled={!ready || undefined}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                if (!fileUrl) return;
                setOpened(true);
                if (!openUrl) return;
                event.preventDefault();
                openUrl(fileUrl);
              }}
            >
              {opened ? "Open it again" : "Open GitHub"}
            </a>
            <button type="button" className="uj-more" disabled={needsLabel} aria-expanded={fileShown} aria-controls={`${field}-file`} onClick={() => setSeeFile((now) => !now)}>{fileShown ? "Hide the file" : "See the file"}</button>
          </div>
          <div id={`${field}-file`} className="uj-file" hidden={!fileShown}>
            <p>
              <span>{UPSTREAM_RULES_PATH}</span>
              <button type="button" onClick={() => void copy()}><Icon name={copied ? "check" : "copy"} />{copied ? "Copied" : "Copy"}</button>
            </p>
            <RulesFile text={text} />
          </div>
        </Step>

        <Step at={4} state={step(4)} title="Submit your project">
          {result?.state === "sent" ? (
            <p>{result.repo} is with us. {BRAND.NAME} looks at each project by hand, and then its issues are in the list.</p>
          ) : result?.state === "joined" ? (
            <p>{result.repo} is on {BRAND.UPSTREAM_NAME}, and its issues are in the list.</p>
          ) : (
            <>
              <p>After the merge. {BRAND.NAME} finds the file, and a person looks at your project.</p>
              <div className="uj-actions">
                <button {...submitProps} type="button" className="uj-btn" data-main={opened || undefined} disabled={busy || !ready} onClick={() => void submit()}>{busy ? "Looking…" : "Submit project"}</button>
              </div>
            </>
          )}
          <p role="status" className="uj-problem">
            {result?.state === "no_rules" ? `${UPSTREAM_RULES_PATH} is not on ${result.branch} yet. Merge the pull request, then submit again.` : result?.state === "refused" ? result.message : null}
          </p>
        </Step>
      </ol></Heading.Provider>

      <div className="uj-view">
        <div className="uj-otter">
          <p id={`${field}-says`} key={says} aria-live="polite">{says}</p>
          {otter}
        </div>
        <Preview repo={repo} project={project} issues={needsLabel ? { total: 0, issues: [] } : issues} openPulls={openPulls} />
      </div>
    </div></div>
  );
}

/** The project as people will see it: its real open issues, and room for as many pull requests as it allows. */
function Preview({ repo, project, issues, openPulls }: { repo: string | null; project: JoinProject | null; issues: JoinIssues | null | undefined; openPulls: number }) {
  const rows = project && issues ? issues.issues.slice(0, ROWS) : [];
  const none = project && issues && !rows.length;
  return (
    <section className="uj-panel" aria-label="How people see your project">
      <header>
        {project ? <img src={project.avatar} alt="" width={40} height={40} /> : <span className="uj-face" />}
        <p>
          <b data-ghost={!repo || undefined}>{project?.repo ?? repo ?? "you/project"}</b>
          {project?.description ? <span>{project.description}</span> : null}
        </p>
        {project && issues?.total ? <em>{issues.total.toLocaleString("en-US")} open issue{issues.total === 1 ? "" : "s"}</em> : null}
      </header>
      {none ? (
        <p className="uj-none">{issues.total ? "The newest ones are from people who are new to your project. Only issues from your team and from past contributors show here." : "No open issue has one of these labels."}</p>
      ) : (
        <ul data-ghost={!rows.length || undefined} aria-hidden={!rows.length || undefined}>
          {Array.from({ length: ROWS }, (_, i) => {
            const issue = rows[i];
            if (rows.length && !issue) return null;
            return (
              <li key={issue?.number ?? i}>
                {issue ? (
                  <>
                    <b><TitleWithCode>{issue.title}</TitleWithCode></b>
                    <p>
                      <span>#{issue.number}</span>
                      {issue.labels.slice(0, 2).map((label) => <span key={label.name} className="uj-dot" style={dot(label)}>{labelWords(label.name)}</span>)}
                    </p>
                  </>
                ) : (
                  <>
                    <i style={{ width: `${72 - (i % 3) * 14}%` }} />
                    <i style={{ width: `${38 - (i % 2) * 9}%` }} />
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <footer>
        <span className="uj-slots" aria-hidden>{Array.from({ length: Math.min(openPulls, SLOTS) }, (_, i) => <i key={i}><Icon name="pull" size={17} /></i>)}</span>
        <span>{openPulls} at one time</span>
      </footer>
    </section>
  );
}
