import { useCallback, useRef, type KeyboardEvent, type ReactNode } from "react";
import { AppleLogo, GitMerge, GitPullRequest } from "@phosphor-icons/react";
import { formatCloudGb } from "../../../../shared/adeCloud";
import { cloudSizeShortLabel } from "../../../../shared/cloudTiers";
import type { CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { PR_STATE_COLOR } from "../../history/commitRowModel";
import { LeadAvatar } from "../../leads/LeadAvatar";
import { CloudMark, CloudSizeIcon } from "../../remoteTargets/cloudBrand";
import { MachineActionsMenu, type MachineAction } from "../../remoteTargets/MachineActionsMenu";
import { prefersReducedMotion, type DashLane } from "./cloudDashboardModel";
import type { CloudUseGroup, CloudUseRow, CloudUseTarget } from "./cloudUse";
import { idleWords, runStateOf, type RowStatus } from "./cloudUseWords";
import "./cloudUse.css";

const rowElementId = (key: string): string => `adecu-row-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** Brings a row into view and puts the keyboard on it. */
export function revealCloudRow(key: string): void {
  const row = document.getElementById(rowElementId(key));
  row?.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  row?.querySelector<HTMLElement>("[data-cell]")?.focus({ preventScroll: true });
}

/**
 * Every computer and lane in one line each, under its Lead: what it is, its
 * work, and what it does now. A name opens what it names; everything else is in
 * the ⋯ menu. Mounted only while the list is open, and a hover renders nothing.
 */
export function CloudUseTable({ id, groups, now, words, rowStatus, below, menuActions, onOpen, onDelete, isBusy }: {
  id: string;
  groups: readonly CloudUseGroup[];
  now: number;
  words: CloudUnitWords;
  rowStatus: (lane: DashLane) => RowStatus | null;
  /** What shows under a row: the options of a lane without a computer. */
  below: (row: CloudUseRow) => ReactNode;
  menuActions: (row: CloudUseRow) => MachineAction[];
  onOpen: (target: CloudUseTarget) => void;
  onDelete: (lane: DashLane) => void;
  isBusy: (key: string) => boolean;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const rows = groups.flatMap((group) => group.rows);
  // One project is the page's, not each row's.
  const manyProjects = new Set(rows.map((row) => row.project).filter(Boolean)).size > 1;

  // Up and Down move along one column (names or menus); Tab goes through a row.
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
    <div id={id} className="adecu" ref={listRef} onKeyDown={onKeyDown}>
      {groups.map((group) => (
        <section key={group.key} aria-label={group.title}>
          <h3 className="adecu-head">
            {group.lead ? (
              <button type="button" className="adecu-link" data-cell="name" title={`Open ${group.title}`} onClick={() => onOpen(group.lead!.target)}>
                <LeadAvatar lead={group.lead.config} seed={group.title} size={18} />
                <span>{group.title}</span>
              </button>
            ) : <span>{group.title}</span>}
          </h3>
          <ul>
            {group.rows.map((row) => (
              <UseRow
                key={row.key}
                row={row}
                project={manyProjects ? row.project : null}
                now={now}
                words={words}
                status={row.lane ? rowStatus(row.lane) : null}
                actions={menuActions(row)}
                busy={isBusy(row.key)}
                onOpen={onOpen}
                onDelete={onDelete}
              >
                {below(row)}
              </UseRow>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function UseRow({ row, project, now, words, status, actions, busy, onOpen, onDelete, children }: {
  row: CloudUseRow;
  project: string | null;
  now: number;
  words: CloudUnitWords;
  status: RowStatus | null;
  actions: MachineAction[];
  busy: boolean;
  onOpen: (target: CloudUseTarget) => void;
  onDelete: (lane: DashLane) => void;
  children: ReactNode;
}) {
  const { lane, target, pr } = row;
  const run = runStateOf(row, status, words, now);
  const due = idleWords(lane, status, now);
  // Asleep and when it was last used say one thing: "Used 5 h ago" beside the dark dot.
  const said = due ?? ((run.dot === "asleep" || run.dot === "none") && run.detail ? run.detail : [run.label, run.detail].filter(Boolean).join(", "));
  return (
    <li id={rowElementId(row.key)} className="adecu-row" data-quiet={lane?.state === "none" || undefined}>
      <div className="adecu-line">
        <span className="adecu-mark" title={lane ? sizeText(lane) ?? undefined : undefined}>
          {lane?.isMac ? <AppleLogo size={14} weight="fill" className="adecd-mac-mark" />
            : lane?.tier ? <CloudSizeIcon tier={lane.tier.id} size={14} /> : <CloudMark size={14} />}
        </span>
        <span className="adecu-main">
          {target ? (
            <button type="button" className="adecu-link adecu-name" data-cell="name" title={`Open ${row.name}`} onClick={() => onOpen(target)}><span>{row.name}</span></button>
          ) : <span className="adecu-name" title={row.name}>{row.name}</span>}
          {project ? <small title={project}>{project}</small> : null}
        </span>
        <span className="adecu-work" data-tone={row.work?.tone ?? undefined} title={row.work?.text}>
          {pr ? (pr.state === "merged" ? <GitMerge size={13} color={PR_STATE_COLOR.merged} aria-hidden /> : <GitPullRequest size={13} color={PR_STATE_COLOR[pr.state]} aria-hidden />) : null}
          <span>{row.work?.text ?? ""}</span>
          {row.safe && lane && !status ? <button type="button" className="adecd-linkish" disabled={busy} aria-label={`Delete ${row.name}`} onClick={() => onDelete(lane)}>Delete</button> : null}
        </span>
        <span className="adecu-state" data-state={run.dot} data-due={due ? true : undefined} data-full={run.full || undefined} title={run.title ?? run.detailTitle ?? undefined}>
          <i aria-hidden /><span>{said}</span>
        </span>
        <span className="adecu-more">
          <MachineActionsMenu cell="more" label={`More for ${row.name}`} actions={actions} facts={lane ? menuFacts(lane) : null} />
        </span>
      </div>
      {children ? <div className="adecu-below">{children}</div> : null}
    </li>
  );
}

/** "Medium, 8 GB disk", for the size mark's title and the menu. */
function sizeText(lane: DashLane): string | null {
  const size = lane.isMac ? "Mac" : lane.tier ? cloudSizeShortLabel(lane.tier) : null;
  const disk = lane.mac?.drive ? `drive ${lane.mac.drive}` : lane.diskGb > 0 ? `${formatCloudGb(lane.diskGb)} disk` : null;
  return [size, disk].filter(Boolean).join(", ") || null;
}

/** Above a row's actions: its size and disk, its price, and why it has the full one now. */
function menuFacts(lane: DashLane): ReactNode {
  const size = sizeText(lane);
  const price = lane.price?.text ?? lane.rateLabel;
  if (!lane.instanceId || (!size && !price)) return null;
  return (
    <>
      {size ? <b>{size}</b> : null}
      {price ? <span>{price}</span> : null}
      {lane.price?.reason ? <span>{lane.price.reason}</span> : null}
      {lane.machine?.runnerChatId ? <span>Deleting its chat deletes it too.</span> : null}
    </>
  );
}
