import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  CaretRight,
  Check,
  Circle,
  CircleNotch,
  MagnifyingGlass,
  TerminalWindow,
  UsersThree,
} from "@phosphor-icons/react";
import type { TeamBoardMember, TeamBoardPost, TeamBoardSnapshot, TeamBoardTask } from "../../../../shared/types/teamBoard";
import { pluralCount } from "../../../../shared/formatting";
import { formatTime, relativeWhen } from "../../../lib/format";
import { BRAND } from "../../../../shared/brand";
import { cn } from "../../ui/cn";
import { Banner } from "../../ui/notice";
import { useChatComposerOverlayInset } from "../chatComposerOverlayInset";
import {
  groupTeamMembers,
  latestPostByAuthor,
  memberColorFn,
  splitMentions,
  teamBoardTitle,
  teamMentionEdges,
  teamProviderLabel,
  type TeamMemberColorFn,
} from "./teamBoardModel";
import type { TeamBoardState } from "./useTeamBoard";

type Tab = "board" | "members" | "plan";

export type TeamBoardViewProps = {
  state: TeamBoardState;
  className?: string;
  onOpenMember: (member: TeamBoardMember) => void;
  onOpenInCli?: (conversationId: string) => void;
};

/**
 * The team board that takes over a chat's transcript area: the team's posts,
 * its members and its plan. Read-only; the data comes from `useTeamBoard`.
 */
export function TeamBoardView({ state, className, onOpenMember, onOpenInCli }: TeamBoardViewProps) {
  const [tab, setTab] = useState<Tab>("board");
  const board = state.board;
  // One colour per member on every tab (`memberColorFn`).
  const members = board?.members;
  const colorOf = useMemo(() => memberColorFn(members ?? []), [members]);
  // The chat's composer floats over the bottom of this area: keep the last
  // rows above it, as the transcript does.
  const rootRef = useRef<HTMLElement | null>(null);
  useChatComposerOverlayInset((px) => rootRef.current?.style.setProperty("--team-board-inset", `${px}px`));
  // Keyboard focus moves into the board while it covers the transcript, and
  // back to where it was when the board closes.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rootRef.current?.focus({ preventScroll: true });
    return () => {
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  return (
    <section
      ref={rootRef}
      tabIndex={-1}
      aria-label="Team board"
      data-testid="team-board-view"
      className={cn("flex min-h-0 flex-col bg-bg text-fg outline-none", className)}
    >
      {board ? (
        <>
          <TeamBoardHeader board={board} tab={tab} onTab={setTab} onOpenInCli={onOpenInCli} />
          {/* A failed read keeps the board it held and sets `error`; a read that works clears it. */}
          {state.error ? (
            <div className="shrink-0 px-4 pt-2">
              <Banner
                layout="inline"
                model={{
                  id: "team-board-refresh",
                  tone: "warning",
                  title: "The board could not be refreshed",
                  detail: `${state.error} It shows the last read and tries again on its own.`,
                  // The chat's machine logs the failed read once (agent_chat.team_board_read_failed).
                  report: false,
                }}
              />
            </div>
          ) : null}
          <div className="relative min-h-0 flex-1">
            {/* A new team starts with no member filter; polls of the same team keep it. */}
            {tab === "board" ? <BoardFeed key={`${board.provider}:${board.teamId}`} board={board} colorOf={colorOf} /> : null}
            {tab === "members" ? <MembersGrid board={board} colorOf={colorOf} onOpenMember={onOpenMember} /> : null}
            {tab === "plan" ? <PlanPanel board={board} colorOf={colorOf} /> : null}
          </div>
        </>
      ) : (
        <TeamBoardEmpty state={state} />
      )}
    </section>
  );
}

function TeamBoardEmpty({ state }: { state: TeamBoardState }) {
  if (state.status === "idle" || state.status === "loading") {
    return (
      <div aria-busy className="space-y-3 px-5 pt-6">
        {[64, 48, 72, 40].map((width) => (
          <div key={width} className="h-3 rounded-full bg-fg/[0.05]" style={{ width: `${width}%` }} />
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center">
      <UsersThree aria-hidden size={22} className="text-fg/30" />
      {state.status === "unsupported" ? (
        <>
          <p className="text-[13px] text-fg/75">The team board needs a newer {BRAND.NAME} on this chat's computer.</p>
          <p className="max-w-[46ch] text-[12px] text-fg/45">Update {BRAND.NAME} there, then open the board again.</p>
        </>
      ) : state.status === "error" ? (
        <>
          <p className="text-[13px] text-fg/75">The team board could not be read.</p>
          <p className="max-w-[46ch] text-[12px] text-fg/45">{state.error ?? "The chat's machine did not answer."} It tries again on its own.</p>
        </>
      ) : (
        <>
          <p className="text-[13px] text-fg/75">This chat runs no team yet.</p>
          <p className="max-w-[46ch] text-[12px] text-fg/45">
            Start one with /swarm in an Antigravity chat, or ask Claude to create an agent team. Its board shows here.
          </p>
        </>
      )}
    </div>
  );
}

function TeamBoardHeader({
  board,
  tab,
  onTab,
  onOpenInCli,
}: {
  board: TeamBoardSnapshot;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onOpenInCli?: (conversationId: string) => void;
}) {
  const groups = groupTeamMembers(board.members);
  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: "board", label: "Board" },
    { id: "members", label: "Members", count: board.members.length },
    { id: "plan", label: "Plan" },
  ];
  return (
    <header className="shrink-0 border-b border-fg/[0.06] px-4 pb-0 pt-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-[14px] font-semibold text-fg/90">{teamBoardTitle(board)}</h2>
            <span className="shrink-0 rounded-full bg-fg/[0.05] px-2 py-px text-[11px] text-fg/50">{teamProviderLabel(board.provider)}</span>
          </div>
          {board.goal?.line ? <p className="mt-0.5 truncate text-[12px] text-fg/50">{board.goal.line}</p> : null}
          <p className="mt-1 flex flex-wrap gap-x-3 text-[11.5px] tabular-nums text-fg/45">
            <StateCount tone="working" count={groups.working.length} label="working" />
            <StateCount tone="waiting" count={groups.waiting.length} label="standing by" />
            {groups.retired.length ? <StateCount tone="retired" count={groups.retired.length} label="retired" /> : null}
          </p>
        </div>
        {board.cliConversationId && onOpenInCli ? (
          <button
            type="button"
            onClick={() => onOpenInCli(board.cliConversationId!)}
            title="Open this swarm's coordinator in the Antigravity CLI, where you can message a worker directly"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-fg/[0.08] px-2.5 py-1 text-[12px] text-fg/70 hover:border-fg/[0.16] hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
          >
            <TerminalWindow aria-hidden size={14} />
            Open in Antigravity CLI
          </button>
        ) : null}
      </div>
      <div role="tablist" aria-label="Team board views" className="mt-2.5 flex gap-4">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => onTab(item.id)}
            className={cn(
              "-mb-px border-b-2 pb-2 text-[12.5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]",
              tab === item.id ? "border-[var(--color-accent)] text-fg" : "border-transparent text-fg/50 hover:text-fg/80",
            )}
          >
            {item.label}
            {item.count != null ? <span className="ml-1.5 tabular-nums text-fg/40">{item.count}</span> : null}
          </button>
        ))}
      </div>
    </header>
  );
}

function StateCount({ tone, count, label }: { tone: TeamBoardMember["state"]; count: number; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <StateDot state={tone} />
      {count} {label}
    </span>
  );
}

function StateDot({ state }: { state: TeamBoardMember["state"] }) {
  if (state === "working") return <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-emerald-400" />;
  if (state === "waiting") return <span aria-hidden className="h-1.5 w-1.5 rounded-full border border-fg/40" />;
  return <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-fg/20" />;
}

// ── Board ────────────────────────────────────────────────────────────────

function BoardFeed({ board, colorOf }: { board: TeamBoardSnapshot; colorOf: TeamMemberColorFn }) {
  const [author, setAuthor] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [follow, setFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const names = useMemo(() => board.members.map((member) => member.name), [board.members]);
  const authors = useMemo(() => {
    const seen = new Set<string>();
    for (const post of board.posts) if (!post.system) seen.add(post.author);
    for (const member of board.members) seen.add(member.name);
    return [...seen];
  }, [board.members, board.posts]);

  const needle = query.trim().toLowerCase();
  const posts = useMemo(() => board.posts.filter((post) => {
    if (author && post.author !== author && !post.mentions.includes(author) && !post.all) return false;
    if (needle && !`${post.author} ${post.summary ?? ""} ${post.text}`.toLowerCase().includes(needle)) return false;
    return true;
  }), [author, board.posts, needle]);

  // Following keeps the newest post in view as posts arrive and as the area
  // resizes (the composer's height, a wrapped post). Only scrolling up stops it.
  const followRef = useRef(follow);
  followRef.current = follow;
  const pinnedTopRef = useRef(0);
  const scrollToNewest = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    pinnedTopRef.current = node.scrollTop;
  }, []);
  useLayoutEffect(() => {
    if (follow) scrollToNewest();
  }, [follow, scrollToNewest, posts.length]);
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) scrollToNewest();
    });
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [scrollToNewest]);

  const onScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
    if (atBottom) {
      if (!follow) setFollow(true);
    } else if (follow && node.scrollTop < pinnedTopRef.current - 4) {
      setFollow(false);
    }
  };

  return (
    <div className="absolute inset-0 flex flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-fg/[0.04] px-4 py-2">
        <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md bg-fg/[0.04] px-2 py-1 focus-within:ring-1 focus-within:ring-[var(--color-accent)]">
          <MagnifyingGlass aria-hidden size={13} className="shrink-0 text-fg/40" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search posts"
            aria-label="Search posts"
            className="min-w-0 flex-1 bg-transparent text-[12px] text-fg placeholder:text-fg/35 focus:outline-none"
          />
        </label>
        <select
          value={author ?? ""}
          onChange={(event) => setAuthor(event.target.value || null)}
          aria-label="Show posts by or to a member"
          className="max-w-[40%] rounded-md bg-fg/[0.04] px-2 py-1 text-[12px] text-fg/75 focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)]"
        >
          <option value="">Everyone</option>
          {authors.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
      </div>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        role="log"
        aria-live="polite"
        aria-label="Team posts"
        className="min-h-0 flex-1 overflow-y-auto px-4 pb-[calc(var(--team-board-inset,0px)+12px)] pt-3"
      >
        <div>
        {board.truncatedBefore ? (
          <p className="pb-3 text-center text-[11.5px] text-fg/40">Older posts are not shown.</p>
        ) : null}
        {posts.length === 0 ? (
          <p className="pt-8 text-center text-[12.5px] text-fg/45">
            {board.posts.length ? "No post matches this filter." : "No posts yet. Members post here as they work."}
          </p>
        ) : (
          <ol className="space-y-2.5">
            {posts.map((post) => (
              <li key={post.id}>
                {post.system
                  ? <p className="py-0.5 text-center text-[11.5px] text-fg/40">{post.text}, by {post.author}</p>
                  : <PostRow post={post} names={names} colorOf={colorOf} onPickMember={setAuthor} />}
              </li>
            ))}
          </ol>
        )}
        </div>
      </div>
      {!follow ? (
        <button
          type="button"
          onClick={() => setFollow(true)}
          className="absolute bottom-[calc(var(--team-board-inset,0px)+12px)] right-4 inline-flex items-center gap-1 rounded-full border border-fg/[0.1] bg-surface px-3 py-1 text-[12px] text-fg/75 shadow-sm hover:text-fg"
        >
          <ArrowDown aria-hidden size={12} />
          Newest posts
        </button>
      ) : null}
    </div>
  );
}

const CLAMP_CHARS = 420;

function PostRow({
  post,
  names,
  colorOf,
  onPickMember,
}: {
  post: TeamBoardPost;
  names: readonly string[];
  colorOf: TeamMemberColorFn;
  onPickMember: (name: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const color = colorOf(post.author);
  const long = post.text.length > CLAMP_CHARS || post.text.split("\n").length > 4;
  const recipients = post.all ? ["everyone"] : post.mentions;
  return (
    <article className="grid grid-cols-[3px_1fr] gap-x-3">
      {/* The member's colour thread: one colour per member, down every post it writes. */}
      <span aria-hidden className="rounded-full" style={{ backgroundColor: color }} />
      <div className="min-w-0 py-0.5">
        <div className="flex items-baseline gap-1.5 text-[12px]">
          <button type="button" onClick={() => onPickMember(post.author)} className="font-semibold hover:underline" style={{ color }}>
            {post.author}
          </button>
          {recipients.length ? (
            <span className="min-w-0 truncate text-fg/45">
              to {recipients.map((name, index) => (
                <span key={name}>
                  {index ? ", " : ""}
                  <span style={name === "everyone" ? undefined : { color: colorOf(name) }}>{name}</span>
                </span>
              ))}
            </span>
          ) : null}
          {post.channel ? <span className="shrink-0 rounded bg-fg/[0.05] px-1 text-[11px] text-fg/50">#{post.channel}</span> : null}
          {post.at ? <time dateTime={post.at} title={new Date(post.at).toLocaleString()} className="ml-auto shrink-0 tabular-nums text-[11px] text-fg/35">{formatTime(post.at)}</time> : null}
        </div>
        {post.summary && post.summary !== post.text ? <p className="mt-0.5 text-[12.5px] font-medium text-fg/80">{post.summary}</p> : null}
        <p className={cn("mt-0.5 whitespace-pre-wrap break-words text-[12.5px] leading-[1.5] text-fg/75", long && !expanded && "line-clamp-4")}>
          {splitMentions(post.text, names).map((part, index) => part.mention
            ? <span key={index} className="font-medium" style={{ color: part.mention === "all" ? undefined : colorOf(part.mention) }}>{part.text}</span>
            : <span key={index}>{part.text}</span>)}
        </p>
        {long ? (
          <button type="button" onClick={() => setExpanded((value) => !value)} className="mt-0.5 text-[11.5px] text-fg/45 hover:text-fg/75">
            {expanded ? "Show less" : "Show more"}
          </button>
        ) : null}
      </div>
    </article>
  );
}

// ── Members ──────────────────────────────────────────────────────────────

function MembersGrid({
  board,
  colorOf,
  onOpenMember,
}: {
  board: TeamBoardSnapshot;
  colorOf: TeamMemberColorFn;
  onOpenMember: (member: TeamBoardMember) => void;
}) {
  const [showRetired, setShowRetired] = useState(false);
  const groups = useMemo(() => groupTeamMembers(board.members), [board.members]);
  const latest = useMemo(() => latestPostByAuthor(board.posts), [board.posts]);
  const card = (member: TeamBoardMember) => (
    <MemberCard key={member.name} member={member} color={colorOf(member.name)} latest={latest.get(member.name) ?? null} onOpen={onOpenMember} />
  );
  return (
    <div className="absolute inset-0 overflow-y-auto px-4 pb-[calc(var(--team-board-inset,0px)+12px)] pt-3">
      <MemberSection title="Working" count={groups.working.length}>{groups.working.map(card)}</MemberSection>
      <MemberSection title="Standing by" count={groups.waiting.length}>{groups.waiting.map(card)}</MemberSection>
      {groups.retired.length ? (
        <section className="mt-4">
          <button
            type="button"
            aria-expanded={showRetired}
            onClick={() => setShowRetired((value) => !value)}
            className="flex items-center gap-1 text-[12px] font-medium text-fg/55 hover:text-fg/80"
          >
            <CaretRight aria-hidden size={11} className={cn("motion-safe:transition-transform", showRetired && "rotate-90")} />
            Retired <span className="tabular-nums text-fg/40">{groups.retired.length}</span>
          </button>
          {showRetired ? <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-2">{groups.retired.map(card)}</div> : null}
        </section>
      ) : null}
    </div>
  );
}

function MemberSection({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (!count) return null;
  return (
    <section className="mb-4">
      <h3 className="mb-2 text-[12px] font-medium text-fg/55">
        {title} <span className="tabular-nums text-fg/40">{count}</span>
      </h3>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-2">{children}</div>
    </section>
  );
}

function memberStateLine(member: TeamBoardMember): string {
  const when = member.lastActivityAt ? relativeWhen(member.lastActivityAt) : null;
  if (member.state === "working") return when ? `Working, active ${when}` : "Working";
  if (member.state === "waiting") return when ? `Standing by, last active ${when}` : "Standing by";
  return when ? `Retired, last active ${when}` : "Retired";
}

function MemberCard({
  member,
  color,
  latest,
  onOpen,
}: {
  member: TeamBoardMember;
  color: string;
  latest: TeamBoardPost | null;
  onOpen: (member: TeamBoardMember) => void;
}) {
  const openable = Boolean(member.transcriptId);
  return (
    <button
      type="button"
      disabled={!openable}
      onClick={() => onOpen(member)}
      title={openable ? `Open ${member.name}'s transcript` : member.transcriptUnavailableReason ?? undefined}
      className={cn(
        "group relative flex min-h-[112px] flex-col overflow-hidden rounded-lg border border-fg/[0.07] bg-surface/60 p-3 pt-3.5 text-left",
        "focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]",
        openable ? "hover:border-fg/[0.16]" : "cursor-default",
        member.state === "retired" && "opacity-60",
      )}
    >
      <span aria-hidden className="absolute inset-x-0 top-0 h-[3px]" style={{ backgroundColor: color }} />
      <span className="flex items-center gap-1.5">
        <StateDot state={member.state} />
        <span className="truncate text-[13px] font-semibold" style={{ color }}>{member.name}</span>
        {member.lead ? <span className="shrink-0 rounded bg-fg/[0.06] px-1 text-[10.5px] text-fg/55">Lead</span> : null}
        {openable ? <CaretRight aria-hidden size={11} className="ml-auto shrink-0 text-fg/30 group-hover:text-fg/60" /> : null}
      </span>
      {[member.role && !member.lead ? member.role : null, member.model].some(Boolean) ? (
        <span className="mt-0.5 truncate text-[11.5px] text-fg/50">
          {[member.role && !member.lead ? member.role : null, member.model].filter(Boolean).join(", ")}
        </span>
      ) : null}
      <span className="mt-1 text-[11.5px] text-fg/45">{memberStateLine(member)}</span>
      {latest ? (
        <span className="mt-2 line-clamp-2 border-l-2 pl-2 text-[11.5px] italic text-fg/55" style={{ borderColor: color }}>
          {latest.summary ?? latest.text}
        </span>
      ) : null}
      {!openable && member.transcriptUnavailableReason ? (
        <span className="mt-auto pt-2 text-[11px] text-fg/35">{member.transcriptUnavailableReason}</span>
      ) : null}
    </button>
  );
}

// ── Plan ─────────────────────────────────────────────────────────────────

function TaskStatusIcon({ status }: { status: TeamBoardTask["status"] }) {
  if (status === "completed") return <Check aria-label="Done" size={12} weight="bold" className="shrink-0 text-emerald-400" />;
  if (status === "in_progress") return <CircleNotch aria-label="In progress" size={12} className="shrink-0 text-[var(--color-accent)] motion-safe:animate-spin [animation-duration:1.6s]" />;
  return <Circle aria-label={status === "pending" ? "Not started" : "Standing by"} size={12} className="shrink-0 text-fg/35" />;
}

function TaskRow({ task, colorOf }: { task: TeamBoardTask; colorOf: TeamMemberColorFn }) {
  return (
    <li className="flex items-center gap-2 py-1 text-[12.5px]">
      <TaskStatusIcon status={task.status} />
      <span className={cn("min-w-0 flex-1 truncate", task.status === "completed" ? "text-fg/50" : "text-fg/80")}>{task.title}</span>
      {task.owner ? <span className="shrink-0 text-[11.5px]" style={{ color: colorOf(task.owner) }}>{task.owner}</span> : null}
    </li>
  );
}

function PlanPanel({ board, colorOf }: { board: TeamBoardSnapshot; colorOf: TeamMemberColorFn }) {
  const tasks = board.tasks;
  const grouped = new Set(board.groups.flatMap((group) => group.taskIds));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const loose = tasks.filter((task) => !grouped.has(task.id));
  const done = tasks.filter((task) => task.status === "completed").length;
  return (
    <div className="absolute inset-0 overflow-y-auto px-4 pb-[calc(var(--team-board-inset,0px)+12px)] pt-3">
      {board.goal ? (
        <div className="mb-4">
          <p className="text-[15px] font-semibold text-fg/90">{board.goal.title}</p>
          {board.goal.line ? <p className="mt-0.5 text-[12.5px] text-fg/55">{board.goal.line}</p> : null}
        </div>
      ) : null}
      {tasks.length ? (
        <>
          <p className="mb-2 text-[12px] tabular-nums text-fg/50">{done} of {pluralCount(tasks.length, "task")} done</p>
          {board.groups.map((group) => {
            const tasks = group.taskIds.map((id) => byId.get(id)).filter((task): task is TeamBoardTask => Boolean(task));
            if (!tasks.length) return null;
            return (
              <section key={group.id} className="mb-3">
                <h3 className="text-[12.5px] font-medium text-fg/80">{group.title}</h3>
                {group.goal ? <p className="text-[11.5px] text-fg/45">{group.goal}</p> : null}
                <ul className="mt-1">{tasks.map((task) => <TaskRow key={task.id} task={task} colorOf={colorOf} />)}</ul>
              </section>
            );
          })}
          {loose.length ? <ul className="mb-3">{loose.map((task) => <TaskRow key={task.id} task={task} colorOf={colorOf} />)}</ul> : null}
        </>
      ) : (
        <p className="mb-4 text-[12.5px] text-fg/45">
          {board.provider === "claude" ? "This team keeps no task list." : "The coordinator has not written a plan yet."}
        </p>
      )}
      <MentionGraph board={board} colorOf={colorOf} />
    </div>
  );
}

const GRAPH_SIZE = 300;

function MentionGraph({ board, colorOf }: { board: TeamBoardSnapshot; colorOf: TeamMemberColorFn }) {
  const edges = useMemo(() => teamMentionEdges(board.posts, board.members), [board.members, board.posts]);
  const members = board.members;
  if (members.length < 2 || !edges.length) return null;
  const center = GRAPH_SIZE / 2;
  const radius = GRAPH_SIZE / 2 - 42;
  const lead = members.find((member) => member.lead) ?? null;
  const ring = members.filter((member) => member !== lead);
  const position = new Map<string, { x: number; y: number }>();
  if (lead) position.set(lead.name, { x: center, y: center });
  ring.forEach((member, index) => {
    const angle = (index / ring.length) * Math.PI * 2 - Math.PI / 2;
    position.set(member.name, { x: center + Math.cos(angle) * radius, y: center + Math.sin(angle) * radius });
  });
  const max = Math.max(...edges.map((edge) => edge.count));
  return (
    <section className="mt-2">
      <h3 className="text-[12.5px] font-medium text-fg/80">Who calls on whom</h3>
      <p className="text-[11.5px] text-fg/45">A line for each pair that @mentions; thicker means more often.</p>
      <svg viewBox={`0 0 ${GRAPH_SIZE} ${GRAPH_SIZE}`} role="img" aria-label="Mentions between members" className="mt-2 w-full max-w-[320px] overflow-visible">
        {edges.map((edge) => {
          const from = position.get(edge.from);
          const to = position.get(edge.to);
          if (!from || !to) return null;
          return (
            <line
              key={`${edge.from}->${edge.to}`}
              x1={from.x}
              y1={from.y}
              x2={to.x}
              y2={to.y}
              stroke={colorOf(edge.from)}
              strokeOpacity={0.55}
              strokeWidth={1 + (edge.count / max) * 4}
              strokeLinecap="round"
            >
              <title>{`${edge.from} to ${edge.to}: ${edge.count}`}</title>
            </line>
          );
        })}
        {members.map((member) => {
          const at = position.get(member.name);
          if (!at) return null;
          return (
            <g key={member.name} opacity={member.state === "retired" ? 0.45 : 1}>
              <circle cx={at.x} cy={at.y} r={member.lead ? 9 : 7} fill={colorOf(member.name)} />
              <text
                x={at.x}
                // Labels of upper nodes sit above them, the rest below, so lines into the centre do not cross them.
                y={at.y < center - 1 ? at.y - 13 : at.y + (member.lead ? 22 : 19)}
                textAnchor="middle"
                fontSize={10.5}
                // A halo in the page colour keeps the label readable over the lines.
                stroke="var(--color-bg)"
                strokeWidth={4}
                strokeLinejoin="round"
                paintOrder="stroke"
                className="fill-current text-fg/75"
              >
                {member.name}
              </text>
            </g>
          );
        })}
      </svg>
    </section>
  );
}
