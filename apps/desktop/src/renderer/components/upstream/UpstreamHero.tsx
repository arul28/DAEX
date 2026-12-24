import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useNavigate } from "react-router-dom";
import { Shuffle } from "@phosphor-icons/react";
import type { CloudUpstreamHome, CloudUpstreamIssue } from "../../../../../account-directory/src/cloud/contract";
import type { BotAvatarState } from "../../../shared/types/bots";
import { UPSTREAM_TASKS_ROUTE, upstreamIssueRoute } from "../../../shared/upstreamRoutes";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { botMotionReduced, warmBotSheet } from "../bots/avatar/botSprites";
import { UPSTREAM_OTTER } from "./upstreamParts";
import { randomUpstreamIssue, upstreamTaskRoute, type UpstreamTaskState, type UpstreamTaskView } from "./upstreamTaskState";

const OTTER_SIZE = 184;
const TYPING_MS = 700;
/** Longer than each of the otter's one-time moves. */
const ACT_MS = 3_500;

/** The newest finished task the otter told about, on this computer. */
const TOLD_KEY = "ade.upstream.toldAt.v1";
/** Older news is no news: a new computer does not start with last month's. */
const NEWS_MS = 7 * 86_400_000;
/** A pull request that waits longer than this is no news: the otter talks about the next task. */
const FRESH_PULL_MS = 2 * 86_400_000;
/** The words of this window's last visit: the otter does not type the same thing again. */
let lastWords: string | null = null;

type Say = { words: string; mood: BotAvatarState; /** The task it talks about. */ about?: UpstreamTaskView; /** Set once for each merge: its confetti. */ party?: string };

function readTold(): number {
  try {
    return Number(window.localStorage.getItem(TOLD_KEY)) || 0;
  } catch {
    return 0;
  }
}

/**
 * One sentence about what is true now: what waits for the person first, then
 * the news, then the work. Each says only what GitHub or the chat reports:
 * "merged" is GitHub's word, and an agent that stopped is not "finished".
 */
function upstreamSay(home: CloudUpstreamHome, tasks: UpstreamTaskView[], issues: CloudUpstreamIssue[], toldAt: number): Say {
  const name = ({ task }: UpstreamTaskView) => `${home.projects.find((project) => project.repo === task.repo)?.name ?? task.repo.split("/")[1]} #${task.number}`;
  const inState = (state: UpstreamTaskState) => tasks.filter((view) => view.state === state);
  const [asks] = inState("needs_you");
  if (asks) return { words: `Psst! I need you on ${name(asks)}.`, mood: "idle", about: asks };
  const [failed] = inState("failed");
  if (failed) return { words: `Something broke on ${name(failed)}. Take a look?`, mood: "idle", about: failed };
  const [notStarted] = inState("not_started");
  if (notStarted) return { words: `I couldn't start ${name(notStarted)}. Take a look?`, mood: "idle", about: notStarted };
  const [news] = tasks
    .filter(({ task }) => (task.pull?.closedAt ?? 0) > toldAt)
    .sort((a, b) => b.task.pull!.closedAt! - a.task.pull!.closedAt!);
  if (news?.state === "merged") return { words: `It's merged! ${name(news)} is in.`, mood: "idle", party: news.task.laneId };
  const [ready] = inState("ready");
  if (ready) return { words: `I'm done for now on ${name(ready)}. Take a look?`, mood: "idle", about: ready };
  const working = inState("working");
  if (working.length === 1) return { words: `On it! I'm working on ${name(working[0]!)}.`, mood: "thinking" };
  if (working.length) return { words: `On it! I'm working on ${working.length} at once.`, mood: "thinking" };
  const [starting] = inState("starting");
  if (starting) return { words: `Getting ready for ${name(starting)}…`, mood: "thinking" };
  if (news) return { words: `${name(news)} was closed. Next one?`, mood: "idle" };
  const review = inState("review").filter(({ task }) => Date.now() - task.startedAt < FRESH_PULL_MS);
  if (review.length === 1) return { words: `${name(review[0]!)} is up for review. Fingers crossed!`, mood: "idle" };
  if (review.length) return { words: `${review.length} are up for review. Fingers crossed!`, mood: "idle" };
  const [draft] = inState("draft");
  if (draft) return { words: `${name(draft)} is still a draft.`, mood: "idle", about: draft };
  if (!issues.length) {
    if (home.waiting.length) return { words: "Hang on, I'm asking GitHub what's open.", mood: "idle" };
    return { words: home.issues.length ? "It's all taken. Come back soon!" : "Nothing is open right now. Come back soon!", mood: "idle" };
  }
  return { words: tasks.length ? "What are we fixing next?" : "Hey! What are we fixing today?", mood: "idle" };
}

/** A bubble hugs its words on two lines too, as Messages draws it. A share, because the bubble is still growing in. */
function hugWords(words: HTMLElement | null) {
  const bubble = words?.parentElement;
  if (!words || !bubble) return;
  bubble.style.width = "";
  const text = document.createRange();
  text.selectNodeContents(words);
  if (text.getClientRects().length < 2) return;
  const share = text.getBoundingClientRect().width / bubble.getBoundingClientRect().width;
  const { paddingLeft, paddingRight } = getComputedStyle(bubble);
  bubble.style.width = `${Math.ceil(share * bubble.offsetWidth + parseFloat(paddingLeft) + parseFloat(paddingRight)) + 1}px`;
}

/** The top of the start page: Upstream's otter says how things are, and the buttons are the answers. */
export function UpstreamHero({ home, tasks, issues }: { home: CloudUpstreamHome; tasks: UpstreamTaskView[]; issues: CloudUpstreamIssue[] }) {
  const navigate = useNavigate();
  // News stays news for as long as the page is open.
  const [toldAt] = useState(() => Math.max(readTold(), Date.now() - NEWS_MS));
  const { words, mood, about, party } = useMemo(() => upstreamSay(home, tasks, issues, toldAt), [home, issues, tasks, toldAt]);
  const newest = Math.max(0, ...tasks.map(({ task }) => task.pull?.closedAt ?? 0));
  useEffect(() => {
    if (newest <= readTold()) return;
    try {
      window.localStorage.setItem(TOLD_KEY, String(newest));
    } catch {
      // The otter tells it again next time.
    }
  }, [newest]);

  // It types first, then says it.
  const [said, setSaid] = useState<string | null>(() => (lastWords === words || botMotionReduced() ? words : null));
  useEffect(() => {
    if (lastWords === words || botMotionReduced()) {
      lastWords = words;
      setSaid(words);
      return undefined;
    }
    setSaid(null);
    const timer = window.setTimeout(() => {
      lastWords = words;
      setSaid(words);
    }, TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [words]);

  const wordsRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const hug = () => hugWords(wordsRef.current);
    hug();
    window.addEventListener("resize", hug);
    return () => window.removeEventListener("resize", hug);
  }, [said]);

  // A move it makes once: the smile at good news, and its own trick when somebody pokes it.
  const [act, setAct] = useState<{ state: BotAvatarState; key: number } | null>(null);
  const play = (state: BotAvatarState) => setAct((last) => ({ state, key: (last?.key ?? 0) + 1 }));
  const partying = Boolean(party) && said !== null;
  useEffect(() => {
    if (partying) play("done");
  }, [party, partying]);
  useEffect(() => {
    if (!act) return undefined;
    const timer = window.setTimeout(() => setAct(null), ACT_MS);
    return () => window.clearTimeout(timer);
  }, [act]);
  const startRandom = () => {
    const issue = randomUpstreamIssue(issues);
    if (issue) navigate(upstreamIssueRoute(issue));
  };
  return (
    <header className="up-hero">
      <button
        type="button"
        className="up-otter"
        tabIndex={-1}
        aria-hidden
        onPointerEnter={() => void warmBotSheet(UPSTREAM_OTTER.animal, "signature", OTTER_SIZE)}
        onClick={() => play("signature")}
      >
        <BotAvatar
          look={UPSTREAM_OTTER}
          size={OTTER_SIZE}
          state={said === null ? "thinking" : act?.state ?? mood}
          playKey={act?.key}
          playbackGroup="upstream-otter"
        />
        {partying ? <Confetti key={party} /> : null}
      </button>
      <div className="up-talk">
        <h1 key={said ?? "typing"} className="up-says" aria-label={words}>
          {said === null ? <span className="up-dots" aria-hidden><i /><i /><i /></span> : <span ref={wordsRef}>{said}</span>}
          <svg className="up-tail" viewBox="0 0 40 27" aria-hidden>
            <path d="M8 0V9C8 17.6 6 23.2 0.9 26C0.3 26.4 0.4 26.9 1.1 27C6.6 27.4 12 26.2 16.2 23.6C21.4 26 28.4 27 38 27V0Z" fill="currentColor" />
          </svg>
        </h1>
        <div className="up-replies">
          {about ? <button type="button" className="up-reply" onClick={() => navigate(upstreamTaskRoute(about))}>Show me</button> : null}
          <button type="button" className="up-reply" data-quiet={about ? "true" : undefined} onClick={() => navigate(UPSTREAM_TASKS_ROUTE)}>{issues.length ? "Start a task" : "See all tasks"}</button>
          <button type="button" className="up-reply" data-quiet="true" disabled={!issues.length} onClick={startRandom}>
            <Shuffle size={16} aria-hidden /> Pick a random one
          </button>
        </div>
      </div>
    </header>
  );
}

/** Fixed pieces, so every party is the same one: how far, how much turn, which colour, when. */
const PIECES = Array.from({ length: 44 }, (_, index) => {
  const angle = (index / 44) * Math.PI * 2 + (index % 3) * 0.23;
  const reach = 120 + ((index * 53) % 200);
  return {
    "--x": `${Math.round(Math.cos(angle) * reach * 1.6)}px`,
    "--y": `${Math.round(Math.sin(angle) * reach * 0.75 - 90)}px`,
    "--turn": `${(index * 97) % 540}deg`,
    background: ["#ff9d4d", "#ffffff", "#a78bfa", "#5ee7a8", "#7cc7ff", "#ffd166"][index % 6],
    animationDelay: `${(index % 5) * 28}ms`,
  } as CSSProperties;
});

function Confetti() {
  return <span className="up-confetti" aria-hidden>{PIECES.map((style, index) => <i key={index} style={style} />)}</span>;
}
