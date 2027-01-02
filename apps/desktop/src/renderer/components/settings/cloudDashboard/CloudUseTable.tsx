import { useCallback, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { SignIn } from "@phosphor-icons/react";
import { FREE_PLAN_DISK_GB } from "../../../../../../account-directory/src/cloud/plans";
import { cloudAccountComputers, formatCloudGb, percentOf, type CloudAccountState } from "../../../../shared/adeCloud";
import { CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_COMPUTER_SIGNED_OUT_LABEL, CLOUD_COMPUTER_SIGNED_OUT_SENTENCE, CLOUD_COMPUTER_UNAVAILABLE_LABEL, cloudMacIdlePriceText } from "../../../../shared/cloudMac";
import { cloudSizeShortLabel } from "../../../../shared/cloudTiers";
import { cloudUnitWords, type CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { cloudLanePendingPower } from "../../cloudLane/cloudLanePendingPower";
import { cloudRunnerOwnerOf } from "../../../state/adeCloudLaneIndex";
import { LeadAvatar } from "../../leads/LeadAvatar";
import { CloudArt } from "../art/CloudArt";
import { CloudMark } from "../../remoteTargets/cloudBrand";
import { MachineActionsMenu, type MachineAction } from "../../remoteTargets/MachineActionsMenu";
import { CloudMacRowNote } from "./CloudMacRowNote";
import { STATE_LABEL, lastRunText, prefersReducedMotion, removedReasonText, type DashLane } from "./cloudDashboardModel";
import { cloudPlaces, laneCharged, type CloudPlace, type CloudUseGroup, type CloudUseRow, type CloudUseTarget } from "./cloudUse";
import "./cloudUse.css";

/** What a row says while its lane changes size, stops, starts or is deleted. */
export type RowStatus = { state: "starting" | "failed" | "awake"; label: string; title: string | null };

const PLACE_WORD: Record<CloudPlace["state"], string> = { running: "running", asleep: "asleep", busy: "starting", failed: "needs a look", free: "free" };
const PLACE_ORDER: readonly CloudPlace["state"][] = ["running", "busy", "failed", "asleep", "free"];

export const rowElementId = (key: string): string => `adecu-row-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** Brings a row into view and puts the keyboard on it. */
export function revealCloudRow(key: string): void {
  const row = document.getElementById(rowElementId(key));
  row?.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  row?.querySelector<HTMLElement>("[data-cell]")?.focus({ preventScroll: true });
}

/**
 * The plan's places and what uses each one: the count and what runs now, a
 * strip with one block for each place, then every computer under its Lead,
 * lane or chat. A name opens what it names; the rest of what a computer can do
 * is in its ⋯ menu.
 */
export function CloudUseTable({
  account,
  groups,
  now,
  computersUnread,
  hidden,
  rowStatus,
  below,
  menuActions,
  onOpen,
  onDelete,
  onSignIn,
  isBusy,
}: {
  account: CloudAccountState;
  groups: readonly CloudUseGroup[];
  now: number;
  /** The server's computer list failed (the web app): its notice says so, and no row is missing without a word. */
  computersUnread: boolean;
  /** Computers of the plan whose delete went through before the next read counts them out. */
  hidden: number;
  rowStatus: (lane: DashLane) => RowStatus | null;
  /** What shows under a row: its warning, its size change, its options. */
  below: (row: CloudUseRow) => ReactNode;
  menuActions: (row: CloudUseRow) => MachineAction[];
  onOpen: (target: CloudUseTarget) => void;
  onDelete: (lane: DashLane) => void;
  onSignIn: (lane: DashLane) => void;
  isBusy: (key: string) => boolean;
}) {
  const [hotKey, setHotKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const words = cloudUnitWords(account);
  const counted = cloudAccountComputers(account);
  const total = Math.max(0, counted.total - hidden);
  const places = useMemo(() => cloudPlaces(groups, total, counted.limit, account.computers.awake), [account.computers.awake, counted.limit, groups, total]);
  const lanes = groups.flatMap((group) => group.rows).flatMap((row) => (row.lane ? [row.lane] : []));
  // What uses credits is the computer's own status, not what the row says of its size change, restart or update.
  const charged = lanes.filter(laneCharged);
  const costMilli = charged.reduce((sum, lane) => sum + (lane.rateMilli ?? 0), 0);
  // A sum that misses a computer would read as the whole cost.
  const costKnown = charged.length > 0 && charged.every((lane) => lane.rateMilli != null) && !places.some((place) => place.key == null && place.state === "running");
  const due = lanes.filter((lane) => lane.idle);

  // Up and Down move along one column (names, buttons or menus); Tab goes through a row.
  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const from = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-cell]") : null;
    // An open menu is a portal: its keys bubble here and are its own.
    if (!from || !listRef.current?.contains(from) || event.altKey || event.ctrlKey || event.metaKey) return;
    const column = [...listRef.current.querySelectorAll<HTMLElement>(`[data-cell="${from.dataset.cell}"]`)];
    const at = column.indexOf(from);
    const next = event.key === "Home" ? 0 : event.key === "End" ? column.length - 1 : at + (event.key === "ArrowDown" ? 1 : -1);
    if (!column[next] || next === at) return;
    event.preventDefault();
    column[next].focus();
  }, []);

  return (
    <div className="adecu">
      {places.length || due.length || costKnown ? (
        <div className="adecu-sum">
          {places.length ? <PlaceStrip places={places} hotKey={hotKey} onHot={setHotKey} /> : null}
          {due.length ? (
            <button type="button" className="adecu-due" onClick={() => revealCloudRow(due[0]!.key)}>
              {due.length === 1 ? "1 needs a decision" : `${due.length} need a decision`}
            </button>
          ) : null}
          {costKnown ? <p className="adecu-now">{costMilli > 0 ? `${words.count(costMilli / 1000)} an hour` : "No credits used"}</p> : null}
        </div>
      ) : null}

      {groups.length ? (
        <div className="adecu-groups" ref={listRef} onKeyDown={onKeyDown}>
          {groups.map((group) => (
            <section key={group.key} className="adecu-group" data-kind={group.kind} aria-label={group.title}>
              <h3 className="adecu-group-head">
                {group.lead ? (
                  <button type="button" className="adecu-link" data-cell="name" title={`Open ${group.title}`} onClick={() => onOpen(group.lead!.target)}>
                    <LeadAvatar lead={group.lead.config} seed={group.title} size={20} />
                    <span>{group.title}</span>
                  </button>
                ) : <span>{group.title}</span>}
                {group.lead ? <span className="kit-tag">Lead</span> : null}
              </h3>
              <ul>
                {group.rows.map((row) => (
                  <UseRow
                    key={row.key}
                    row={row}
                    hot={hotKey === row.key}
                    onHot={setHotKey}
                    now={now}
                    words={words}
                    status={row.lane ? rowStatus(row.lane) : null}
                    actions={menuActions(row)}
                    busy={isBusy(row.key)}
                    onOpen={onOpen}
                    onDelete={onDelete}
                    onSignIn={onSignIn}
                  >
                    {below(row)}
                  </UseRow>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ) : computersUnread ? null : (
        <p className="adecu-empty">Each cloud lane gets its own computer. Start one, and it shows here with a link to its work.</p>
      )}
    </div>
  );
}

/** The account counts allocated Linux disks, including sleeping computers.
 * The legacy disk.limitGb is null even on Free. Follow the purchased plan,
 * like accountDiskLimitOf, even while a paid account has Free credit rules. */
export function DiskAllocation({ account }: { account: CloudAccountState }) {
  const allocated = account.disk.usedGb;
  const free = account.plan === "free";
  const full = free && allocated >= FREE_PLAN_DISK_GB;
  return (
    <div className="adecu-disk">
      <span className="adecd-label">Linux disk allocation</span>
      <p className="adecu-count">
        <b>{free ? `${formatCloudGb(allocated)} of ${formatCloudGb(FREE_PLAN_DISK_GB)}` : formatCloudGb(allocated)}</b>
      </p>
      {free ? (
        <span className="kit-meter" data-level={full ? "warn" : undefined} aria-hidden="true">
          <span style={{ width: `${percentOf(allocated, FREE_PLAN_DISK_GB)}%` }} />
        </span>
      ) : null}
      <p className="adecd-lead">
        {full ? "Free a Linux computer before adding more disk space. Sleeping computers still count."
          : free ? "Sleeping computers count toward the Free limit. Mac drives are separate."
          : "Each computer has a disk limit based on its size. Your plan has no combined limit."}
      </p>
    </div>
  );
}

/** One block for each place of the plan. A picture of the rows: the pointer lights the row, and the row its block. */
function PlaceStrip({ places, hotKey, onHot }: { places: readonly CloudPlace[]; hotKey: string | null; onHot: (key: string | null) => void }) {
  const counts = PLACE_ORDER.flatMap((state) => {
    const count = places.filter((place) => place.state === state).length;
    return count ? [{ state, count }] : [];
  });
  return (
    <div className="adecu-strip" role="img" aria-label={counts.map(({ state, count }) => `${count} ${PLACE_WORD[state]}`).join(", ")}>
      <div className="adecu-places" aria-hidden="true" style={{ "--adecu-n": places.length } as CSSProperties}>
        {places.map((place, index) => (
          <i
            key={place.key ?? `place-${index}`}
            data-state={place.state}
            data-warn={place.warn || undefined}
            data-hot={(place.key != null && place.key === hotKey) || undefined}
            onMouseEnter={place.key ? () => onHot(place.key) : undefined}
            onMouseLeave={place.key ? () => onHot(null) : undefined}
            onClick={place.key ? () => revealCloudRow(place.key!) : undefined}
          />
        ))}
      </div>
      <div className="adecu-legend" aria-hidden="true">
        {counts.map(({ state, count }) => <span key={state} className="kit-legend" data-state={state}><i />{count} {PLACE_WORD[state]}</span>)}
      </div>
    </div>
  );
}

function UseRow({
  row,
  hot,
  onHot,
  now,
  words,
  status,
  actions,
  busy,
  onOpen,
  onDelete,
  onSignIn,
  children,
}: {
  row: CloudUseRow;
  hot: boolean;
  onHot: (key: string | null) => void;
  now: number;
  words: CloudUnitWords;
  status: RowStatus | null;
  actions: MachineAction[];
  busy: boolean;
  onOpen: (target: CloudUseTarget) => void;
  onDelete: (lane: DashLane) => void;
  onSignIn: (lane: DashLane) => void;
  children: ReactNode;
}) {
  const { lane, target } = row;
  const state = runStateOf(row, status, words, now);
  const signedOut = lane?.instanceId != null && lane.machine?.signedOut === true && !lane.unavailable && !status;
  return (
    <li
      id={rowElementId(row.key)}
      className="adecu-row"
      data-hot={hot || undefined}
      data-quiet={lane?.state === "none" || undefined}
      onMouseEnter={() => onHot(row.key)}
      onMouseLeave={() => onHot(null)}
      onFocus={() => onHot(row.key)}
      onBlur={() => onHot(null)}
    >
      <div className="adecu-line">
        <span className="adecu-mark" title={lane ? sizeText(lane) ?? undefined : undefined}>
          {lane?.instanceId ? <CloudArt width={64} os={lane.isMac ? "mac" : "linux"} on={lane.state !== "asleep"} live={lane.state === "awake"} />
            : <CloudMark size={20} brand />}
        </span>
        <span className="adecu-main">
          {target ? (
            <button type="button" className="adecu-link adecu-name" data-cell="name" title={row.name} onClick={() => onOpen(target)}><span>{row.name}</span></button>
          ) : <span className="adecu-name" title={row.name}>{row.name}</span>}
          {lane?.instanceId ? <span className="adecu-spec">{sizeText(lane)}</span> : null}
          <span className="adecu-what">
            {row.what}
            {row.work ? <>{", "}<span data-tone={row.work.tone ?? undefined}>{row.work.text}</span></> : null}
          </span>
        </span>
        <span className="adecu-state" data-state={state.dot}>
          <span title={state.title ?? undefined}><i />{state.label}</span>
          {state.detail ? <small title={state.detailTitle ?? undefined} data-tone={state.full ? "full" : undefined}>{state.detail}</small> : null}
        </span>
        <span className="adecu-do">
          {row.safe && lane && !status ? (
            <button type="button" className="kit-btn" data-size="sm" data-tone="crit" data-cell="do" disabled={busy} aria-label={`Delete ${row.name}`} onClick={() => onDelete(lane)}>Delete</button>
          ) : target ? (
            <button type="button" className="kit-btn" data-size="sm" data-cell="do" aria-label={`Open ${row.name}`} onClick={() => onOpen(target)}>Open</button>
          ) : null}
        </span>
        <span className="adecu-more">
          <MachineActionsMenu cell="more" label={`More for ${row.name}`} actions={actions} facts={lane ? menuFacts(lane) : null} />
        </span>
      </div>
      {lane?.unavailable && !status ? <p className="adecu-note" data-tone="warn">{lane.unavailable}</p> : null}
      {signedOut ? (
        <p className="adecu-note" data-tone="warn">
          {CLOUD_COMPUTER_SIGNED_OUT_SENTENCE}
          <button type="button" className="kit-btn" data-size="sm" onClick={() => onSignIn(lane!)}><SignIn size={12} />{CLOUD_COMPUTER_SIGN_IN_LABEL}</button>
        </p>
      ) : null}
      {lane?.mac && !status ? <CloudMacRowNote mac={lane.mac} now={now} /> : null}
      {children ? <div className="adecu-below">{children}</div> : null}
    </li>
  );
}

type RunState = { dot: string; label: string; title: string | null; detail: string | null; detailTitle: string | null; full: boolean };

/** The row's state, then what it costs an hour while it runs, or when it last ran. */
function runStateOf(row: CloudUseRow, status: RowStatus | null, words: CloudUnitWords, now: number): RunState {
  const { lane } = row;
  const plain = (dot: string, label: string, title: string | null = null, detail: string | null = null, detailTitle: string | null = null): RunState => ({ dot, label, title, detail, detailTitle, full: false });
  if (row.setup && (!lane || !status)) return row.setup === "failed" ? plain("failed", "Needs a look") : plain("starting", "Setting up");
  if (!lane) return plain("starting", "Setting up");
  if (status) return plain(status.state, status.label, status.title);
  if (lane.unavailable) return plain("failed", CLOUD_COMPUTER_UNAVAILABLE_LABEL);
  if (lane.machine?.signedOut) return plain("failed", CLOUD_COMPUTER_SIGNED_OUT_LABEL);
  // The strip's two words, for a Mac too; its other phases ("Waiting for a Mac") have their own.
  const label = !lane.mac || lane.mac.phase === "running" || lane.mac.phase === "stopped" ? STATE_LABEL[lane.state] : lane.mac.label;
  const priceTitle = [lane.price?.text ?? lane.rateLabel, lane.price?.reason].filter(Boolean).join(". ") || null;
  if (lane.state === "awake") {
    const cost = lane.rateMilli == null ? null : lane.rateMilli > 0 ? `${words.count(lane.rateMilli / 1000)} an hour` : "Uses no credits";
    const full = lane.price?.full === true && lane.price.reason != null;
    return { ...plain("awake", label, null, cost && full ? `${cost}, full price` : cost, priceTitle), full };
  }
  const macIdle = lane.mac ? cloudMacIdlePriceText(cloudLanePendingPower(lane.instanceId ?? "") === "stopping" ? "stopping" : lane.mac.phase) : null;
  const last = lastRunText(lane, now);
  if (lane.state === "asleep" || lane.state === "none") return plain(lane.state, label, null, last, removedReasonText(lane) ?? macIdle);
  return plain(lane.state, label, null, macIdle);
}

/** "Medium · 8 GB disk", for the size mark's title and the menu. */
function sizeText(lane: DashLane): string | null {
  const size = lane.isMac ? "Mac" : lane.tier ? `Linux · ${cloudSizeShortLabel(lane.tier)}` : "Linux";
  const disk = lane.mac?.drive ? `drive ${lane.mac.drive}` : lane.diskGb > 0 ? `${formatCloudGb(lane.diskGb)} disk` : null;
  return [size, disk].filter(Boolean).join(" · ") || null;
}

/** Above a row's actions: its size and disk, its two prices, and why it has the full one now. */
function menuFacts(lane: DashLane): ReactNode {
  const size = sizeText(lane);
  const price = lane.price?.text ?? lane.rateLabel;
  if (!lane.instanceId || (!size && !price)) return null;
  const runnerOwner = lane.machine ? cloudRunnerOwnerOf(lane.machine) : null;
  return (
    <>
      {size ? <b>{size}</b> : null}
      {price ? <span>{price}</span> : null}
      {lane.price?.reason ? <span>{lane.price.reason}</span> : null}
      {runnerOwner ? <span>Deleting its {runnerOwner.kind === "lane" ? "lane" : "chat"} deletes it too.</span> : null}
    </>
  );
}
