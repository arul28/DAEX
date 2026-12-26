import { useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { AppleLogo, ArrowsClockwise, ChatCircle, Check, Clock, GitBranch, GitMerge, GitPullRequest, Robot, WarningCircle } from "@phosphor-icons/react";
import type { CloudAccountState, CloudIdleCleanupEntry } from "../../../../shared/adeCloud";
import type { CloudSizeId } from "../../../../shared/cloudTiers";
import { cloudMacOfferOf } from "../../../../shared/cloudMac";
import { cloudUnitWords, type CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { publicAssetUrl } from "../../../lib/publicAssetUrl";
import { LeadAvatar } from "../../leads/LeadAvatar";
import { HoverCard } from "../../ui/HoverCard";
import type { DashLane } from "./cloudDashboardModel";
import { cloudShelf, type CloudBay, type CloudPlace, type CloudUseGroup, type CloudUseRow, type CloudUseTarget } from "./cloudUse";
import { computerFacts, idleWords, runStateOf, type ComputerFact, type RowStatus } from "./cloudUseWords";
import "./cloudShelf.css";

/** Long enough that a pointer on its way across the shelf opens nothing. */
const CARD_DELAY_MS = 60;

/** A computer's width on the shelf: a bigger size is a bigger computer. */
const SIZE_WIDTH: Partial<Record<CloudSizeId, number>> = { small: 48, medium: 56, large: 64, xlarge: 72 };
const DEFAULT_WIDTH = 56;

type ScreenState = Exclude<CloudPlace["state"], "free">;

type ShelfHandlers = {
  /** Shows the computer's row in the list. */
  onReveal: (key: string) => void;
  onOpen: (target: CloudUseTarget) => void;
  onKeep: (entry: CloudIdleCleanupEntry) => void;
  onDelete: (lane: DashLane) => void;
};

/**
 * The account's computers as they stand: one small computer for each, together
 * with the others of its Lead. A lit screen runs, a dark one sleeps, and its
 * glyph is the work on it (a pull request, a branch, a chat). The pointer or the
 * keyboard on one opens its card; a click shows its row. Nothing here moves on
 * its own, and a hover renders only the one card.
 */
export function CloudShelf({ account, groups, places, now, rowStatus, isBusy, keeping, ...handlers }: {
  account: CloudAccountState;
  groups: readonly CloudUseGroup[];
  places: readonly CloudPlace[];
  now: number;
  rowStatus: (lane: DashLane) => RowStatus | null;
  isBusy: (key: string) => boolean;
  /** The computer whose "Keep it" is on its way. */
  keeping: string | null;
} & ShelfHandlers) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { bays, free } = cloudShelf(groups, places);
  const words = cloudUnitWords(account);
  // Left and Right move along the shelf; Down goes into the open card (`HoverCard`).
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const from = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(".adecsh-pc") : null;
    if (!step || !from || !ref.current?.contains(from) || event.altKey || event.ctrlKey || event.metaKey) return;
    const all = [...ref.current.querySelectorAll<HTMLElement>("button.adecsh-pc")];
    const next = all[all.indexOf(from) + step];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  return (
    <div ref={ref} className="adecsh" style={{ "--adecsh-sky": `url("${publicAssetUrl("scenes/thumbs/twilight-sky.webp")}")` } as CSSProperties} onKeyDown={onKeyDown}>
      {bays.map((bay) => (
        <section key={bay.key} className="adecsh-bay" aria-label={bayTitle(bay)}>
          <ul>
            {bay.computers.map(({ key, row, place }) => {
              if (!row) return <li key={key}><span className="adecsh-pc" data-state={place.state} style={{ "--w": `${DEFAULT_WIDTH}px` } as CSSProperties}><Screen state={screenState(place, null, null)} /></span></li>;
              const status = row.lane ? rowStatus(row.lane) : null;
              const state = screenState(place, row, status);
              const run = runStateOf(row, status, words, now);
              const due = idleWords(row.lane, status, now);
              return (
                <li key={key}>
                  <HoverCard
                    className="adecsh-slot"
                    label={row.name}
                    width={312}
                    openDelayMs={CARD_DELAY_MS}
                    content={<ComputerCard row={row} lead={bay.group?.kind === "lead" ? bay.group.title : null} state={state} status={status} account={account} words={words} now={now} busy={isBusy(row.key)} keeping={keeping} {...handlers} />}
                  >
                    <button
                      type="button"
                      className="adecsh-pc"
                      data-state={state}
                      data-mac={row.lane?.isMac || undefined}
                      style={{ "--w": `${(row.lane?.tier && SIZE_WIDTH[row.lane.tier.id]) ?? DEFAULT_WIDTH}px` } as CSSProperties}
                      aria-label={[row.name, run.label, due].filter(Boolean).join(", ")}
                      onClick={() => handlers.onReveal(row.key)}
                    >
                      <Screen state={state} row={row} />
                      {due ? <Badge tone="warn"><Clock size={9} weight="bold" /></Badge> : row.safe && !status ? <Badge tone="ok"><Check size={9} weight="bold" /></Badge> : null}
                    </button>
                  </HoverCard>
                </li>
              );
            })}
          </ul>
          <BayLabel bay={bay} onOpen={handlers.onOpen} />
        </section>
      ))}
      {free ? (
        <section className="adecsh-bay" data-free aria-label={`${free} free`}>
          <ul><li><span className="adecsh-pc" data-state="free" style={{ "--w": `${DEFAULT_WIDTH}px` } as CSSProperties}><span className="adecsh-screen" /><i className="adecsh-stand" /></span></li></ul>
          <p className="adecsh-label">{free} free</p>
        </section>
      ) : null}
    </div>
  );
}

function bayTitle(bay: CloudBay): string {
  return bay.group?.title ?? "Other computers";
}

function BayLabel({ bay, onOpen }: { bay: CloudBay; onOpen: (target: CloudUseTarget) => void }) {
  const lead = bay.group?.lead;
  const title = bayTitle(bay);
  if (!lead) return <p className="adecsh-label">{title}</p>;
  return (
    <button type="button" className="adecsh-label" title={`Open ${title}`} onClick={() => onOpen(lead.target)}>
      <LeadAvatar lead={lead.config} seed={title} size={18} />
      <span>{title}</span>
    </button>
  );
}

function screenState(place: CloudPlace, row: CloudUseRow | null, status: RowStatus | null): ScreenState {
  if (status) return status.state === "failed" ? "failed" : status.state === "awake" ? "running" : "busy";
  if (row?.setup) return row.setup === "failed" ? "failed" : "busy";
  if (row?.lane?.unavailable || row?.lane?.machine?.signedOut) return "failed";
  return place.state === "free" ? "asleep" : place.state;
}

function Badge({ tone, children }: { tone: "warn" | "ok"; children: ReactNode }) {
  return <span className="adecsh-badge" data-tone={tone} aria-hidden>{children}</span>;
}

/** The computer itself: a screen onto the sky, and its stand. */
function Screen({ state, row = null }: { state: ScreenState; row?: CloudUseRow | null }) {
  return (
    <>
      <span className="adecsh-screen" aria-hidden>
        <Glyph state={state} row={row} />
      </span>
      <i className="adecsh-stand" aria-hidden>{row?.lane?.isMac ? <AppleLogo size={7} weight="fill" /> : null}</i>
    </>
  );
}

function Glyph({ state, row }: { state: ScreenState; row: CloudUseRow | null }) {
  if (state === "failed") return <WarningCircle size="1em" weight="fill" />;
  if (state === "busy") return <ArrowsClockwise size="1em" weight="bold" />;
  if (!row) return null;
  if (row.pr) return row.pr.state === "merged" ? <GitMerge size="1em" weight="bold" data-pr="merged" /> : <GitPullRequest size="1em" weight="bold" data-pr={row.pr.state} />;
  if (row.target?.kind === "scout") return <Robot size="1em" weight="bold" />;
  if (row.lane?.machine?.runnerChatId) return <ChatCircle size="1em" weight="bold" />;
  return <GitBranch size="1em" weight="bold" />;
}

/** One computer's card: what it is, what it costs, what is on it, and the one or two things to do. Drawn only while it is open. */
function ComputerCard({ row, lead, state, status, account, words, now, busy, keeping, onOpen, onKeep, onDelete }: {
  row: CloudUseRow;
  lead: string | null;
  state: ScreenState;
  status: RowStatus | null;
  account: CloudAccountState;
  words: CloudUnitWords;
  now: number;
  busy: boolean;
  keeping: string | null;
} & ShelfHandlers) {
  const { lane, target } = row;
  const run = runStateOf(row, status, words, now);
  const due = idleWords(lane, status, now);
  const facts: Array<ComputerFact & { ok?: boolean }> = [
    ...(row.work ? [{ label: "Work", value: row.work.text, ok: row.work.tone === "ok", warn: row.work.tone === "warn" }] : []),
    ...(lead ? [{ label: "Lead", value: lead }] : []),
    ...(row.project ? [{ label: "Project", value: row.project }] : []),
    ...computerFacts(row, run, now),
  ];
  const keeps = lane?.isMac ? cloudMacOfferOf(account)?.keeps ?? null : null;
  const idle = lane?.idle && !status ? lane.idle : null;
  return (
    <div className="adecsh-card" style={{ "--adecsh-sky": `url("${publicAssetUrl("scenes/thumbs/twilight-sky.webp")}")` } as CSSProperties}>
      <header>
        <span className="adecsh-pc" data-state={state} data-mac={lane?.isMac || undefined} style={{ "--w": "72px" } as CSSProperties}><Screen state={state} row={row} /></span>
        <div>
          <b>{row.name}</b>
          <p className="adecsh-card-state" data-state={state}><i />{run.label}{state === "running" && run.detail ? `, ${run.detail}` : ""}</p>
        </div>
      </header>
      {due ? <p className="adecsh-card-due"><Clock size={13} weight="fill" aria-hidden />{due}</p> : null}
      {facts.length ? (
        <dl>
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd title={fact.title} data-tone={fact.warn ? "warn" : fact.ok ? "ok" : undefined}>
                {fact.value}
                {fact.fill != null ? <span className="kit-meter" aria-hidden data-level={fact.fill > 0.9 ? "warn" : undefined}><span style={{ width: `${Math.min(100, Math.max(2, fact.fill * 100))}%` }} /></span> : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {keeps ? <p className="adecsh-card-note">{keeps}</p> : null}
      {target || idle || row.safe ? (
        <footer>
          {target ? <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => onOpen(target)}>{target.kind === "scout" ? "Open scout" : lane?.machine?.runnerChatId ? "Open chat" : "Open lane"}</button> : null}
          {idle ? <button type="button" className="kit-btn" data-size="sm" disabled={keeping != null} onClick={() => onKeep(idle)}>{keeping === idle.instanceId ? "Keeping…" : "Keep it"}</button> : null}
          {row.safe && lane && !status ? <button type="button" className="kit-btn" data-size="sm" data-tone="crit" disabled={busy} onClick={() => onDelete(lane)}>Delete lane</button> : null}
        </footer>
      ) : null}
    </div>
  );
}
