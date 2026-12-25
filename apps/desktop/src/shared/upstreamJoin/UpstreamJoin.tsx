import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { BRAND } from "../brand";
import { TitleWithCode } from "../TitleWithCode";
import { UPSTREAM_MAX_LABELS, UPSTREAM_MAX_OPEN_PULLS, UPSTREAM_RULES_PATH, upstreamRepoOf, upstreamRulesText } from "../../../../account-directory/src/cloud/upstreamRules";
import {
  NO_DRAFT, USUAL_LABELS, countLabels, editRulesFileUrl, keepDraft, labelKey, labelWords, newRulesFileUrl, rankLabels, readDraft, readJoinFile, readJoinIssues, readJoinProject, searchJoinIssues, withLabels,
  type JoinDraft, type JoinFile, type JoinIssues, type JoinLabel, type JoinProject, type JoinResult,
} from "./upstreamJoinModel";
import "./upstreamJoin.css";

const FIRST_LABELS = 8;
const ROWS = 5;
/** Slots that fit under the issues. */
const SLOTS = 10;
const TYPING_MS = 450;
const USUAL_PULLS = 3;
/** GitHub gives 60 reads an hour here: a page in front looks for the file this often, and this many times. A person who comes back from GitHub is always worth a look. */
const LOOK_MS = 45_000;
const LOOKS = 14;
/** Issues older than this are read again when the person comes back. */
const STALE_MS = 20_000;

const PATHS = {
  check: "m5 12.5 4.5 4.5L19 7.5",
  minus: "M6 12h12",
  plus: "M12 6v12M6 12h12",
  copy: "M9 9V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-3M6 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z",
  again: "M20 12a8 8 0 1 1-2.6-5.9M20 3.5V8h-4.5",
  pull: "M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-3m2.5-2.5L12 7l2.5 2.5M6 8.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Zm0 11.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Zm12 0a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Z",
};
const GITHUB_MARK = "M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2 0 1.9 1.2 1.9 1.2 1 1.8 2.8 1.3 3.5 1 0-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.3-3.1-.2-.4-.6-1.6 0-3.2 0 0 1-.3 3.4 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8 0 3.2.9.8 1.3 1.9 1.3 3.2 0 4.6-2.8 5.6-5.5 5.9.5.4.9 1 .9 2.2v3.3c0 .3.1.7.8.6A12 12 0 0 0 12 .3";
const Icon = ({ name, size = 16 }: { name: keyof typeof PATHS; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={PATHS[name]} /></svg>
);

const dot = (label: JoinLabel): CSSProperties => ({ "--c": label.color ? `#${label.color}` : "currentColor" }) as CSSProperties;

/**
 * One answer of GitHub for `key`, read a moment after the person stops.
 * Undefined while it is read. `again` reads the same thing once more, and the
 * answer it has stays until the new one is there.
 */
function useGithub<T>(key: string | null, read: (signal: AbortSignal, fresh: boolean) => Promise<T>): { value: T | undefined; reading: boolean; readAt: number; again: () => void } {
  const [answer, setAnswer] = useState<{ key: string; value: T; at: number } | null>(null);
  const [round, setRound] = useState({ key, n: 0 });
  const [reading, setReading] = useState(false);
  const latest = useRef(read);
  latest.current = read;
  const n = round.key === key ? round.n : 0;
  useEffect(() => {
    if (!key) return undefined;
    const stop = new AbortController();
    setReading(true);
    const timer = window.setTimeout(() => void latest.current(stop.signal, n > 0).then((value) => {
      if (stop.signal.aborted) return;
      setReading(false);
      // GitHub did not answer this time: what it said before still stands.
      setAnswer((last) => (value === null && last?.key === key && last.value !== null ? last : { key, value, at: Date.now() }));
    }), n ? 0 : TYPING_MS);
    return () => {
      window.clearTimeout(timer);
      stop.abort();
      setReading(false);
    };
  }, [key, n]);
  const again = useCallback(() => setRound((last) => ({ key, n: last.key === key ? last.n + 1 : 1 })), [key]);
  const mine = answer?.key === key ? answer : null;
  return { value: mine?.value, reading, readAt: mine?.at ?? 0, again };
}

/** Calls back when the person comes back to this page. The browser can say so twice. */
function useReturn(back: () => void): void {
  const latest = useRef(back);
  latest.current = back;
  useEffect(() => {
    let at = 0;
    const onReturn = () => {
      if (document.visibilityState === "hidden" || Date.now() - at < 2_000) return;
      at = Date.now();
      latest.current();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, []);
}

const keysOf = (labels: string[]): string => [...new Set(labels.map(labelKey))].sort().join("\n");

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

type Known = {
  typed: boolean;
  repo: string | null;
  facts: JoinProject | "missing" | null | undefined;
  issues: JoinIssues | null | undefined;
  needsLabel: boolean;
  file: JoinFile | null | undefined;
  /** The file on GitHub has these rules. */
  same: boolean;
  opened: boolean;
  busy: boolean;
  result: JoinResult | null;
};

/** The otter's sentence: what is true now, or what comes next. */
function otterSays({ typed, repo, facts, issues, needsLabel, file, same, opened, busy, result }: Known): string {
  if (busy) return "One moment…";
  if (result?.state === "sent") return "Got it. A person looks at it next!";
  if (result?.state === "joined") return "You're in already!";
  if (result?.state === "refused") return "That did not work.";
  if (!repo) return typed ? "Which one on GitHub is it?" : "Which project is yours?";
  if (facts === undefined) return "Let me look…";
  if (facts === "missing") return "I can't find that one.";
  if (needsLabel) return "Pick a label.";
  if (file?.there) return same ? "Your file is there. Submit it!" : "New rules? Put them in the file.";
  if (opened) return file?.pull ? "Merge it. I'm watching!" : "I'm watching for your file.";
  if (facts === null || issues === null) return "I can't see it right now. You can go on.";
  if (issues === undefined) return "Let me look…";
  return issues.issues.length ? "This is what people see." : "Nothing to fix here yet.";
}

/**
 * "Add your project": four steps from top to bottom, and beside them the
 * project as people will see it. One form for the website and the app. The
 * host gives the colours with the `--uj-*` variables, the otter's picture, and
 * the call that sends the project.
 *
 * "Open GitHub" is the last thing a person must press here. The form sees the
 * file on the main branch and sends the project by itself; the server looks
 * for it too, for a page that was closed (`lookForRules`).
 */
export function UpstreamJoin({ otter, heading = "h2", send, onSent, openUrl, githubProps }: {
  otter: ReactNode;
  heading?: "h2" | "h3";
  send: (repo: string) => Promise<JoinResult>;
  /** The project reached DAEX with its file. */
  onSent?: () => void;
  /** The app opens GitHub in the person's browser. The website uses a plain link. */
  openUrl?: (url: string) => void;
  /** The website counts the button by these attributes. */
  githubProps?: DataAttributes;
}) {
  const field = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(NO_DRAFT);
  const change = (next: Partial<JoinDraft>) => setDraft((now) => ({ ...now, ...next }));
  const [more, setMore] = useState(false);
  const [seeFile, setSeeFile] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [watchRegistered, setWatchRegistered] = useState(false);
  const [result, setResult] = useState<JoinResult | null>(null);
  const { typed, opened } = draft;
  const sentFor = useRef<string | null>(null);
  const submitSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // The website's page is drawn before it knows this browser, so the draft comes a moment later.
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) keepDraft(draft);
    else {
      loaded.current = true;
      const kept = readDraft();
      if (kept) setDraft((now) => (now.typed ? now : kept));
    }
  }, [draft]);

  const repo = upstreamRepoOf(typed);
  const { value: facts } = useGithub(repo, (signal) => readJoinProject(repo!, signal));
  const project = facts && facts !== "missing" ? facts : null;
  const all = useGithub(project?.repo ?? null, (signal, fresh) => readJoinIssues(project!.repo, signal, fresh));
  // The pull request is looked for once the person was at GitHub.
  const found = useGithub(project?.repo ?? null, (signal) => readJoinFile(project!.repo, signal, opened, project?.branch));
  const file = found.value;
  const written = file?.there && "rules" in file.answer ? file.answer.rules : null;

  // What the person chose; before that, what their file says (preserving unlimited `null` on existing files); before that, every issue and 3 pull requests.
  const picking = draft.scope ?? (written?.labels.length ? "labels" : "all");
  const chosen = draft.labels ?? written?.labels ?? [];
  const openPulls: number | null = draft.openPulls !== null ? draft.openPulls : (written !== null ? written.openPulls : USUAL_PULLS);
  const counts = useMemo(() => countLabels(all.value), [all.value]);
  const offered = useMemo(() => {
    const known = project?.labels ?? USUAL_LABELS;
    const names = new Set(known.map((label) => labelKey(label.name)));
    return rankLabels([...known, ...(written?.labels ?? []).filter((name) => !names.has(labelKey(name))).map((name) => ({ name, color: null }))], counts);
  }, [counts, project, written]);
  const byLabel = offered.length > 0 && picking === "labels";
  const picked = byLabel ? chosen : [];
  const isPicked = (label: JoinLabel) => picked.some((name) => labelKey(name) === labelKey(label.name));
  const needsLabel = byLabel && !picked.length;
  const text = upstreamRulesText({ labels: picked, openPulls });
  // With no label picked yet the file would say "every issue".
  const fileShown = seeFile && !needsLabel;
  const same = written !== null && written.openPulls === openPulls && keysOf(written.labels) === keysOf(picked);

  // A big project is searched label by label; of any other, every issue is here already.
  const search = useGithub(project && picked.length && all.value && !all.value.whole ? `${project.repo} ${picked.join("\n")}` : null, (signal, fresh) => searchJoinIssues(project!.repo, picked, signal, fresh));
  const read = !picked.length || !all.value ? all.value : all.value.whole ? withLabels(all.value, picked) : search.value;
  // While the next answer is read, the last one of this project stays.
  const last = useRef<{ repo: string; issues: JoinIssues } | null>(null);
  if (project && read) last.current = { repo: project.repo, issues: read };
  const issues = read === undefined && last.current && last.current.repo === project?.repo ? last.current.issues : read;
  const readIssuesAgain = () => {
    all.again();
    if (picked.length && !all.value?.whole) search.again();
  };

  // GitHub did not answer: the name still reads right, so the form goes on.
  const named = Boolean(repo) && facts !== undefined && facts !== "missing";
  const ready = named && !needsLabel;
  const done = result?.state === "sent" || result?.state === "joined";
  const states: Record<number, StepState> = {
    1: named ? "done" : "now",
    2: !named ? "todo" : done || opened || same ? "done" : "now",
    3: !named ? "todo" : done || same ? "done" : "now",
    // GitHub does not say if the file is there: DAEX can look.
    4: done ? "done" : named && (opened || file?.there || file === null || facts === null) ? "now" : "todo",
  };
  const says = otterSays({ typed: Boolean(typed.trim()), repo, facts, issues, needsLabel, file, same, opened, busy, result });

  const start = (next: string) => {
    submitSeqRef.current += 1;
    sentFor.current = null;
    setDraft({ ...NO_DRAFT, typed: next });
    setBusy(false);
    setWatchRegistered(false);
    setResult(null);
    setMore(false);
    setSeeFile(false);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1_600);
    } catch {
      // No clipboard here: the text is on the page to select.
      if (mountedRef.current) setSeeFile(true);
    }
  };
  /** `early`: the file can't be there yet, so its absence is no news. */
  const submit = useCallback(async (name: string, early: boolean): Promise<JoinResult | null> => {
    const seq = ++submitSeqRef.current;
    const asked = input.current?.value;
    setResult(null);
    if (!early) setBusy(true);
    let answer: JoinResult;
    try {
      answer = await send(name);
    } catch {
      answer = { state: "refused", message: "Could not reach DAEX right now. Try again." };
    } finally {
      if (!early && mountedRef.current && seq === submitSeqRef.current) setBusy(false);
    }
    // An answer about a stale call or a name that is not in the field any more says nothing.
    if (!mountedRef.current || seq !== submitSeqRef.current || input.current?.value !== asked) return null;
    const good = answer.state === "sent" || answer.state === "joined";
    if (answer.state === "no_rules" || good) setWatchRegistered(true);
    else setWatchRegistered(false);
    if (!early || answer.state !== "no_rules") setResult(answer);
    if (good) setDraft((now) => ({ ...now, opened: true, sent: true }));
    return answer;
  }, [send]);

  // The person went to GitHub, or sent the project on an earlier visit: once the file is there and matches (or was fixed), nobody has to press anything.
  const target = project?.repo ?? null;
  const ours = opened && file?.there === true && !("problem" in file.answer) && (same || !draft.sent) ? target : null;
  const earlier = draft.sent;
  useEffect(() => {
    if (!ours || sentFor.current === ours) return;
    sentFor.current = ours;
    void submit(ours, false).then((answer) => answer?.state === "sent" && !earlier && onSent?.());
  }, [earlier, onSent, ours, submit]);

  // While the file is on its way: look when the person comes back, and now and then.
  const watching = Boolean(target) && opened && !done && file?.there !== true;
  const lookAgain = found.again;
  useEffect(() => {
    if (!watching) return undefined;
    let looks = 0;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      looks += 1;
      lookAgain();
      if (looks >= LOOKS) window.clearInterval(timer);
    }, LOOK_MS);
    return () => window.clearInterval(timer);
  }, [lookAgain, watching]);
  useReturn(() => {
    if (!project) return;
    if (watching || (file?.there && !same)) lookAgain();
    if (Date.now() - all.readAt > STALE_MS) readIssuesAgain();
  });

  const branch = project?.branch ?? "main";
  const where = project?.repo ?? repo ?? "";
  const changes = Boolean(file?.there) && !same;
  const fileUrl = ready ? (file?.there ? editRulesFileUrl(where, branch) : newRulesFileUrl(where, branch, text)) : undefined;
  const openGithub = (event: { preventDefault: () => void }) => {
    if (!fileUrl) return;
    // GitHub fills in a new file, not one that is there.
    if (changes) {
      void copy();
      sentFor.current = null;
      change({ opened: true });
    } else if (!file?.there) {
      // DAEX looks for the file from now on, also when this page is closed.
      void submit(where, true);
      change({ opened: true });
    }
    if (!openUrl) return;
    event.preventDefault();
    openUrl(fileUrl);
  };
  const github = (words: string, main: boolean) => (
    <a {...githubProps} className="uj-btn" data-main={main || undefined} href={fileUrl} aria-disabled={!ready || undefined} target="_blank" rel="noreferrer" onClick={openGithub}>{words}</a>
  );
  const problem = file?.there && "problem" in file.answer ? file.answer.problem : null;
  const pull = file && !file.there ? file.pull : null;

  return (
    <div className="uj"><div className="uj-grid">
      <Heading.Provider value={heading}><ol className="uj-steps">
        <Step at={1} state={states[1]!} title="Your project">
          <div className="uj-field">
            {project ? <img src={project.avatar} alt="" width={30} height={30} /> : <svg width={24} height={24} viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d={GITHUB_MARK} /></svg>}
            <input
              ref={input}
              value={typed}
              onChange={(event) => start(event.target.value)}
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

        <Step at={2} state={states[2]!} title="What people may fix">
          {offered.length > 0 && (
            <div role="group" aria-label="Which issues" className="uj-switch">
              <button type="button" aria-pressed={!byLabel} onClick={() => change({ scope: "all" })}>Every issue</button>
              <button type="button" aria-pressed={byLabel} onClick={() => change({ scope: "labels" })}>With a label</button>
            </div>
          )}
          {byLabel && (
            <div role="group" aria-label="Labels" className="uj-labels">
              {offered.filter((label, i) => more || i < FIRST_LABELS || isPicked(label)).map((label) => {
                const on = isPicked(label);
                const count = counts ? counts.get(labelKey(label.name)) ?? 0 : null;
                return (
                  <button
                    key={label.name}
                    type="button"
                    className="uj-label"
                    style={dot(label)}
                    aria-pressed={on}
                    disabled={!on && picked.length >= UPSTREAM_MAX_LABELS}
                    onClick={() => change({ labels: on ? picked.filter((name) => labelKey(name) !== labelKey(label.name)) : [...picked, label.name] })}
                  >
                    {labelWords(label.name)}
                    {count === null ? null : <span className="uj-n" aria-label={`${count} open`}>{count}</span>}
                  </button>
                );
              })}
              {!more && offered.length > FIRST_LABELS && <button type="button" className="uj-more" onClick={() => setMore(true)}>All {offered.length} labels</button>}
            </div>
          )}
          <div className="uj-limit" role="group" aria-label="Pull requests at one time">
            <p><b>Pull requests at one time</b>The most that you want to review. Work that has started counts too.</p>
            <span className="uj-count">
              <button type="button" aria-label="Fewer" disabled={openPulls != null && openPulls <= 1} onClick={() => change({ openPulls: openPulls == null ? USUAL_PULLS : openPulls - 1 })}><Icon name="minus" /></button>
              <output aria-live="polite">{openPulls ?? "Any"}</output>
              <button type="button" aria-label="More" disabled={openPulls != null && openPulls >= UPSTREAM_MAX_OPEN_PULLS} onClick={() => change({ openPulls: openPulls == null ? USUAL_PULLS : openPulls + 1 })}><Icon name="plus" /></button>
            </span>
          </div>
        </Step>

        <Step at={3} state={states[3]!} title="Add one file on GitHub">
          {same ? (
            <p>The file is on {branch}, with these rules.</p>
          ) : problem ? (
            <p>{problem} The button copies these rules. Paste them over the old text.</p>
          ) : file?.there ? (
            <p>The file on GitHub has other rules. The button copies these. Paste them over the old text.</p>
          ) : (
            <p>It holds these rules. GitHub opens with the file filled in. Commit it to {branch}, or merge it as a pull request.</p>
          )}
          <div className="uj-actions">
            {same ? github("Open it on GitHub", false) : changes ? github(copied ? "Copied" : "Copy and open GitHub", true) : github(opened ? "Open it again" : "Open GitHub", !opened)}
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

        <Step at={4} state={states[4]!} title={`${BRAND.NAME} looks at it`}>
          {done ? (
            <>
              {result.state === "sent"
                ? <p>{result.repo} is with us. A person looks at each project, and then its issues are in the list.</p>
                : <p>{result.repo} is on {BRAND.UPSTREAM_NAME}, and its issues are in the list.</p>}
              <div className="uj-actions"><button type="button" className="uj-btn" onClick={() => { start(""); input.current?.focus(); }}>Add another project</button></div>
            </>
          ) : watching && file && !busy ? (
            <>
              <p className="uj-wait"><i aria-hidden />{pull ? <span>Pull request #{pull.number} has the file. Merge it.</span> : <span>Waiting for the file on {branch}.</span>}</p>
              <p>
                {watchRegistered
                  ? `That is all. ${BRAND.NAME} sees the file by itself, and then a person looks at your project. You can close this page.`
                  : result?.state === "refused"
                    ? `${BRAND.NAME} couldn't start watching yet. Try again, or keep this page open until you merge the file.`
                    : `Keep this page open while ${BRAND.NAME} watches for the file on ${branch}.`}
              </p>
              <div className="uj-actions">
                {pull ? (
                  <a className="uj-btn" data-main href={pull.url} target="_blank" rel="noreferrer" onClick={(event) => {
                    if (!openUrl) return;
                    event.preventDefault();
                    openUrl(pull.url);
                  }}>Open pull request #{pull.number}</a>
                ) : null}
                {result?.state === "refused" ? (
                  <button type="button" className="uj-btn" data-main={!pull || undefined} disabled={busy || !ready} onClick={() => void submit(where, false).then((answer) => answer?.state === "sent" && !earlier && onSent?.())}>Try again</button>
                ) : null}
                <button type="button" className={pull || result?.state === "refused" ? "uj-more" : "uj-btn"} disabled={found.reading} onClick={lookAgain}>{found.reading ? "Looking…" : "Look now"}</button>
              </div>
            </>
          ) : (
            <>
              <p>{BRAND.NAME} finds the file, and then a person looks at your project.</p>
              <div className="uj-actions">
                <button type="button" className="uj-btn" data-main={same || opened || undefined} disabled={busy || !ready} onClick={() => void submit(where, false).then((answer) => answer?.state === "sent" && !earlier && onSent?.())}>{busy ? "Looking…" : "Submit project"}</button>
              </div>
            </>
          )}
          <p role="status" className="uj-problem">
            {result?.state === "no_rules" ? `The file is not on ${result.branch} yet. ${BRAND.NAME} looks for it from now on.` : result?.state === "refused" ? result.message : null}
          </p>
        </Step>
      </ol></Heading.Provider>

      <div className="uj-view">
        <div className="uj-otter">
          <p id={`${field}-says`} key={says} aria-live="polite">{says}</p>
          {otter}
        </div>
        <Preview repo={repo} project={project} issues={needsLabel ? { total: 0, issues: [], whole: true } : issues} all={all.value ?? null} needsLabel={needsLabel} openPulls={openPulls} reading={all.reading || search.reading} onAgain={readIssuesAgain} />
      </div>
    </div></div>
  );
}

const issuesOf = (count: number): string => `${count.toLocaleString("en-US")} open issue${count === 1 ? "" : "s"}`;

/** Why no issue shows, and what makes one show. */
function noneWhy(issues: JoinIssues, all: JoinIssues | null, needsLabel: boolean): string {
  if (needsLabel) return "Pick a label to see its issues.";
  if (issues.total) return "These issues are from people who are new to your project. Only issues from your team and from past contributors show here.";
  if (!all?.total) return "No open issues right now. New ones show here by themselves.";
  return `Your project has ${issuesOf(all.total)}, but none with this label. Add the label on GitHub, or choose “Every issue”.`;
}

/** The project as people will see it: its real open issues, and room for as many pull requests as it allows. */
function Preview({ repo, project, issues, all, needsLabel, openPulls, reading, onAgain }: {
  repo: string | null;
  project: JoinProject | null;
  issues: JoinIssues | null | undefined;
  /** Every issue, whatever the labels. */
  all: JoinIssues | null;
  needsLabel: boolean;
  openPulls: number | null;
  reading: boolean;
  onAgain: () => void;
}) {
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
        {project && issues?.total ? <em>{issuesOf(issues.total)}</em> : null}
        {project ? <button type="button" className="uj-again" data-reading={reading || undefined} disabled={reading} title="Read the issues again" aria-label="Read the issues again" onClick={onAgain}><Icon name="again" size={17} /></button> : null}
      </header>
      {none ? (
        <p className="uj-none">{noneWhy(issues, all, needsLabel)}</p>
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
        <span className="uj-slots" aria-hidden>{Array.from({ length: openPulls == null ? 3 : Math.min(openPulls, SLOTS) }, (_, i) => <i key={i}><Icon name="pull" size={17} /></i>)}</span>
        <span>{openPulls == null ? "No limit on pull requests at one time" : openPulls === 1 ? "One pull request at one time" : `Up to ${openPulls} pull requests at one time`}</span>
      </footer>
    </section>
  );
}
