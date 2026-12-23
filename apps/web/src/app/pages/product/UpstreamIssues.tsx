import { useMemo, useState, type CSSProperties } from "react";
import { Github, Search, Shuffle } from "lucide-react";
import { MARKETING_CTA_LABELS } from "../../../lib/marketingAnalytics";
import { upstreamTaskHref, type UpstreamList, type UpstreamTask } from "../../../lib/upstream";
import { TitleWithCode } from "../../../../../desktop/src/shared/TitleWithCode";
import { githubAvatarAt } from "../../../../../desktop/src/shared/githubAvatar";
import { POS } from "./common";

const FIRST = 7;
const LABELS = 3;

/** One open issue. The whole row opens it in DAEX; the mark opens it on GitHub. */
function IssueRow({ task, avatar }: { task: UpstreamTask; avatar?: string }) {
  return (
    <li className="ups-row" data-taken={task.taken || undefined}>
      <img className="ups-face" src={avatar} alt="" width={40} height={40} loading="lazy" decoding="async" />
      <div className="min-w-0">
        {task.taken ? (
          <p className="text-[17px] font-semibold leading-snug tracking-[-0.015em]"><TitleWithCode codeClassName="ups-word">{task.title}</TitleWithCode></p>
        ) : (
          <a
            className="ups-link text-[17px] font-semibold leading-snug tracking-[-0.015em]"
            href={upstreamTaskHref(task)}
            target="_blank"
            rel="noreferrer"
            data-ade-analytics-cta={MARKETING_CTA_LABELS.UPSTREAM_START_ISSUE}
            data-ade-analytics-position={POS}
          >
            <TitleWithCode codeClassName="ups-word">{task.title}</TitleWithCode>
          </a>
        )}
        <p className="ups-excerpt">
          <span className="mr-2.5 font-medium text-[#dfe9e7]">{task.repo} #{task.number}</span>
          {task.excerpt}
        </p>
      </div>
      <div className="ups-side flex items-center gap-x-4 gap-y-2 max-md:mt-3 max-md:flex-wrap">
        {task.labels.slice(0, LABELS).map((label) => (
          <span key={label.name} className="ups-label" style={{ "--c": `#${label.color}` } as CSSProperties}>
            <i />
            {label.name}
          </span>
        ))}
        <a href={task.url} target="_blank" rel="noreferrer" aria-label={`Issue #${task.number} on GitHub`} className="relative z-[1] grid h-9 w-9 shrink-0 place-items-center rounded-[10px] text-[color:var(--ups-soft)] transition-colors hover:bg-white/10 hover:text-white max-md:ml-auto">
          <Github className="h-[18px] w-[18px]" />
        </a>
        {task.taken ? <span className="px-1 text-[14.5px] font-medium">In progress</span> : <span className="ups-go" aria-hidden>Start</span>}
      </div>
    </li>
  );
}

function Bones() {
  return (
    <ul aria-hidden>
      {Array.from({ length: FIRST }, (_, i) => (
        <li key={i} className="ups-row">
          <span className="ups-face ups-bone" />
          <span className="block">
            <span className="ups-bone block h-[18px]" style={{ width: `${58 - (i % 3) * 11}%` }} />
            <span className="ups-bone mt-2 block h-[14px]" style={{ width: `${84 - (i % 4) * 7}%` }} />
          </span>
          <span className="ups-side ups-bone h-9 w-[72px] max-md:hidden" />
        </li>
      ))}
    </ul>
  );
}

/** What the otter says: only what the list shows at this moment. */
export function otterLine({ data, failed }: UpstreamList): string | null {
  if (!data?.tasks.length) return null;
  const free = data.tasks.filter((task) => !task.taken).length;
  if (free) return free === 1 ? "One issue needs someone" : `${free} issues need someone`;
  return data.waiting || failed ? null : "All of them are taken";
}

/** The open issues of every project on Upstream, live. */
export function UpstreamIssues({ list }: { list: UpstreamList }) {
  const { data, failed, retry } = list;
  const [query, setQuery] = useState("");
  const [project, setProject] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const avatars = useMemo(() => new Map(data?.projects.map((p) => [p.repo, githubAvatarAt(p.owner.avatarUrl, 80)])), [data]);
  const tasks = data?.tasks ?? [];
  const words = query.trim().toLowerCase();
  const found = tasks.filter((task) => (!project || task.repo === project) && (!words || `${task.title} ${task.repo} #${task.number} ${task.labels.map((l) => l.name).join(" ")}`.toLowerCase().includes(words)));
  const shown = all || words ? found : found.slice(0, FIRST);
  const free = found.filter((task) => !task.taken);

  return (
    <div className="ups-panel dx-dark text-white">
      <div className="flex flex-wrap items-center gap-3 px-[clamp(16px,1.9vw,26px)] pb-[18px] pt-[22px]">
        <h2 id="issues" className="mr-auto scroll-mt-40 text-[clamp(23px,2vw,29px)] font-semibold leading-tight tracking-[-0.03em]">Open right now</h2>
        <label className="relative max-md:order-last max-md:w-full">
          <span className="sr-only">Filter issues</span>
          <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--ups-soft)]" />
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Filter issues" className="ups-field w-full pl-10 pr-3 md:w-[250px]" />
        </label>
        <a
          href={free[0] ? upstreamTaskHref(free[0]) : undefined}
          aria-disabled={!free.length}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            const pick = free[Math.floor(Math.random() * free.length)];
            if (pick) event.currentTarget.href = upstreamTaskHref(pick);
          }}
          data-ade-analytics-cta={MARKETING_CTA_LABELS.UPSTREAM_RANDOM_ISSUE}
          data-ade-analytics-position={POS}
          className="ups-chip !h-[42px] !rounded-[11px] aria-disabled:opacity-50"
        >
          <Shuffle className="h-4 w-4" />
          Pick a random one
        </a>
        {data && data.projects.length > 1 && (
          <div role="group" aria-label="Projects" className="flex w-full flex-wrap gap-2 pt-1 max-md:order-last">
            <button type="button" className="ups-chip" aria-pressed={!project} onClick={() => setProject(null)}>All projects</button>
            {data.projects.map((p) => (
              <button key={p.repo} type="button" className="ups-chip" aria-pressed={project === p.repo} onClick={() => setProject(project === p.repo ? null : p.repo)}>
                <img src={avatars.get(p.repo)} alt="" width={20} height={20} className="h-5 w-5 rounded-[6px]" />
                {p.name}
              </button>
            ))}
          </div>
        )}
      </div>

      {!tasks.length && !failed && (!data || data.waiting) && <Bones />}
      {failed && !tasks.length && (
        <div className="flex flex-col items-center gap-4 border-t border-[color:var(--ups-line)] px-6 py-16 text-center">
          <p className="text-[17px]">The open issues did not load.</p>
          <button type="button" className="ups-chip" onClick={retry}>Try again</button>
        </div>
      )}
      {data && !tasks.length && !data.waiting && !failed && <p className="border-t border-[color:var(--ups-line)] px-6 py-16 text-center text-[17px]">No project has an open issue at the moment.</p>}
      {tasks.length > 0 && found.length === 0 && <p className="border-t border-[color:var(--ups-line)] px-6 py-16 text-center text-[17px]">No open issue matches.</p>}
      {shown.length > 0 && (
        <ul>
          {shown.map((task) => <IssueRow key={`${task.repo}#${task.number}`} task={task} avatar={avatars.get(task.repo)} />)}
        </ul>
      )}
      {failed && tasks.length > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-t border-[color:var(--ups-line)] px-6 py-4 text-center">
          <p className="text-[15px]">Some issues did not load.</p>
          <button type="button" className="ups-chip" onClick={retry}>Try again</button>
        </div>
      )}
      {shown.length < found.length && (
        <div className="border-t border-[color:var(--ups-line)] p-3">
          <button type="button" className="ups-chip !h-11 w-full justify-center !bg-transparent hover:!bg-white/[0.06]" onClick={() => setAll(true)}>Show all {found.length} issues</button>
        </div>
      )}
    </div>
  );
}
