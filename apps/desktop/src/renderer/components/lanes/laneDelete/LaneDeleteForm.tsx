import { useId, useState, type ReactNode } from "react";
import { ArrowClockwise, ChatCircle, Cloud, Folder, GithubLogo } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { cloudWorkLine } from "../../../../shared/cloudLaneLife";
import { DELETED_LANE_KEEP_DAYS } from "../../../../shared/laneCleanup";
import { legacyLaneIconEmoji } from "../../../../shared/laneEmoji";
import { subagentKeepsParentBusy } from "../../../../shared/sessionSpawnNesting";
import type { TerminalSessionSummary } from "../../../../shared/types";
import { primarySessionLabel } from "../../../lib/sessions";
import { canonicalInputFromSummary, sessionStatusBucket } from "../../../lib/terminalAttention";
import { borrowedRunnersWarningForCloudInstances, borrowedRunnersWarningForLanes, useBorrowedWarning } from "../../cloudLane/cloudRunnerDeleteNotice";
import { CloudLaneSavedWork } from "../../cloudLane/CloudLaneSavedWork";
import { ToolLogo } from "../../terminals/ToolLogos";
import { MenuSettingsFooter } from "../../ui/MenuSettingsFooter";
import { Banner } from "../../ui/notice/Banner";
import { BranchIcon, LaneIcon } from "../../ui/vcsIcons";
import { toneText } from "../laneDesignTokens";
import {
  branchName,
  type LaneDeleteChoice,
  type LaneDeletePlan,
  type LaneDeleteRow,
  type LeadLaneChat,
  type LeadLaneDetails,
} from "./laneDeletePlan";
import "./laneDelete.css";

/**
 * The one form for deleting lanes: which lanes, what of them goes, and the
 * work that is nowhere else. Every delete shows it (`useLaneDelete` holds its
 * state); the dialog around it draws the button.
 */

export const DELETED_LANES_SETTINGS = "Settings › Deleted & Archived";

export function DeletedLanesLink({ onBeforeNavigate }: { onBeforeNavigate: () => void }) {
  return (
    <MenuSettingsFooter
      variant="inline"
      entryId="storage.recentlyDeleted"
      label={DELETED_LANES_SETTINGS}
      onBeforeNavigate={onBeforeNavigate}
      fallback={DELETED_LANES_SETTINGS}
    />
  );
}

/** A lane of the list shows this many lines of its work; the rest is a count. */
const WORK_LINES_SHOWN = 8;

type ChoiceView = {
  choice: LaneDeleteChoice | "folder";
  icon: ReactNode;
  title: string;
  hint: ReactNode;
  on: boolean;
  fixed: boolean;
  warn?: boolean;
};

const LANE_CHOICES: readonly LaneDeleteChoice[] = ["localBranch", "githubBranch", "keepChats"];
const TITLES: Record<LaneDeleteChoice, string> = { localBranch: "Local branch", githubBranch: "Branch on GitHub", keepChats: "Keep the chats" };
const ICONS: Record<LaneDeleteChoice, ReactNode> = {
  localBranch: <BranchIcon size={14} />,
  githubBranch: <GithubLogo size={14} />,
  keepChats: <ChatCircle size={14} />,
};

const isLane = (row: LaneDeleteRow): boolean => row.target.place.kind !== "chats";
const hasLane = (row: LaneDeleteRow): boolean => isLane(row) && !(row.target.place.kind === "cloud" && !row.target.place.hasLane);

function plainHint(choice: LaneDeleteChoice, rows: readonly LaneDeleteRow[]): { hint: string; warn?: boolean } {
  if (choice === "keepChats") {
    const here = rows.some((row) => row.target.place.kind === "local");
    const cloud = rows.some((row) => row.target.place.kind === "cloud");
    if (here && cloud) return { hint: `They go on in the main checkout. Chats on ${BRAND.CLOUD_NAME} stay in Work to read.` };
    return { hint: cloud ? "They stay in Work to read." : here ? "They go on in the main checkout." : "They stay in Work." };
  }
  const branch = rows.length === 1 ? branchName(rows[0]!.target.branchRef) : null;
  if (choice === "githubBranch") {
    const prs = [...new Set(rows.flatMap((row) => row.openPrs.map((pr) => pr.githubPrNumber)))];
    if (prs.length) return { hint: prs.length === 1 ? `Closes pull request #${prs[0]}.` : `Closes ${prs.length} open pull requests.`, warn: true };
  }
  return { hint: branch || "The branch of each lane." };
}

/** The choices of some lanes together: one that can't apply to any of them is dimmed and says why. */
function choiceViews(rows: readonly LaneDeleteRow[], wanted: (choice: LaneDeleteChoice) => boolean): ChoiceView[] {
  const lanes = rows.filter(hasLane);
  const views: ChoiceView[] = [];
  if (lanes.length) {
    const local = lanes.some((row) => row.target.place.kind === "local");
    views.push({
      choice: "folder",
      icon: <Folder size={14} />,
      title: "Folder",
      hint: local ? "It always goes. Archive the lane to keep it." : `On ${BRAND.CLOUD_NAME} it goes with the lane.`,
      on: true,
      fixed: true,
    });
  }
  for (const choice of LANE_CHOICES) {
    const asked = choice === "keepChats" ? rows : lanes;
    if (!asked.length) continue;
    const states = asked.map((row) => row.choices[choice]);
    const reasons = [...new Set(states.flatMap((state) => state.fixed ?? []))];
    const fixed = states.every((state) => state.fixed != null);
    const plain = plainHint(choice, asked.filter((_, index) => states[index]!.fixed == null));
    const left = states.filter((state) => state.fixed != null && state.on !== wanted(choice)).length;
    views.push({
      choice,
      icon: ICONS[choice],
      title: TITLES[choice],
      hint: fixed
        ? reasons.length === 1 ? reasons[0] : "It doesn't apply to these lanes."
        : left > 0 ? `${plain.hint} Not for ${left} of ${asked.length} lanes.` : plain.hint,
      on: fixed ? states.every((state) => state.on) : wanted(choice),
      fixed,
      warn: !fixed && plain.warn,
    });
  }
  return views;
}

function ChoiceRows({ views, disabled, onChange }: {
  views: readonly ChoiceView[];
  disabled: boolean;
  onChange: (choice: LaneDeleteChoice, on: boolean) => void;
}) {
  return (
    <div className="lane-del-choices kit-panel">
      {views.map(({ choice, icon, title, hint, on, fixed, warn }) => (
        <label key={choice} className="lane-del-choice" data-fixed={fixed || undefined} data-choice={choice}>
          <input
            type="checkbox"
            checked={on}
            disabled={disabled || fixed}
            onChange={(event) => { if (choice !== "folder") onChange(choice, event.target.checked); }}
          />
          <span className="lane-del-icon" aria-hidden>{icon}</span>
          <span className="lane-del-words">
            <span className="lane-del-title">{title}</span>
            <span className="lane-del-hint" data-warn={warn || undefined}>{hint}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

/** This many chats of a lane are shown before folding into "Show N more". */
const LEAD_CHATS_SHOWN = 3;

function isTerminalSession(session: TerminalSessionSummary): boolean {
  return !session.toolType || session.toolType === "shell";
}

/** Quiet state word for a Lead chat row. `still`: nothing runs on its computer (asleep, off, or gone). */
function leadChatStateWord(
  session: TerminalSessionSummary,
  nowMs: number,
  still: boolean,
): "Running" | "Settled" | "Archived" | null {
  if (session.archivedAt) return "Archived";
  const bucket = sessionStatusBucket(canonicalInputFromSummary(session, nowMs));
  if (bucket === "running" || subagentKeepsParentBusy(session, nowMs)) return still ? null : "Running";
  return bucket === "settled" ? "Settled" : null;
}

/** Whether a chat row in Delete Lead goes with the delete (not dimmed). */
function leadChatGoes(row: LaneDeleteRow, details: LeadLaneDetails, chat: LeadLaneChat): boolean {
  if (chat.done || details.done) return false;
  if (chat.role === "lead") return true;
  if (row.choices.keepChats.on) return false;
  return row.ticked && chat.checked;
}

/** Right-side status label and warning tone for one Lead chat row. */
function leadChatPresentation(
  row: LaneDeleteRow,
  details: LeadLaneDetails,
  chat: LeadLaneChat,
  nowMs: number,
): { name: string; word: string | null; warn: boolean; going: boolean; quiet: boolean } {
  const { target } = row;
  const name = primarySessionLabel(chat.session);
  const going = leadChatGoes(row, details, chat);
  const chatDone = Boolean(chat.done);
  const rowDone = Boolean(details.done);
  const quiet = chatDone || rowDone || !going;
  if (chatDone) return { name, word: "Deleted", warn: false, going: false, quiet: true };
  if (rowDone) return { name, word: null, warn: false, going: false, quiet: true };
  if (chat.role === "lead") return { name, word: "This Lead", warn: false, going: true, quiet: false };
  const still = target.place.kind === "gone" || row.work?.asleep === true || details.still === true;
  const state = leadChatStateWord(chat.session, nowMs, still) ?? (isTerminalSession(chat.session) ? "Terminal" : null);
  const stranger = chat.role === "other" && going;
  const word = [chat.isNew && "New", stranger && "Not from this Lead", state]
    .filter((part): part is string => Boolean(part))
    .map((part, index) => (index ? part.charAt(0).toLowerCase() + part.slice(1) : part))
    .join(", ") || null;
  return { name, word, warn: stranger || Boolean(chat.isNew), going, quiet };
}

function LeadLaneChats({ row, details, disabled }: { row: LaneDeleteRow; details: LeadLaneDetails; disabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const { chats } = details;
  if (!chats.length) return null;
  const nowMs = Date.now();
  // One extra chat uses the same vertical line as "Show 1 more". Never fold away a New chat.
  const showAll = chats.length <= LEAD_CHATS_SHOWN + 1 || chats.some((chat) => chat.isNew);
  const visible = expanded || showAll ? chats : chats.slice(0, LEAD_CHATS_SHOWN);
  const folded = showAll ? [] : chats.slice(LEAD_CHATS_SHOWN);
  const foldedStrangers = folded.filter((chat) => chat.role === "other" && leadChatGoes(row, details, chat)).length;
  const anyGoing = chats.some((chat) => leadChatGoes(row, details, chat));
  const rowDone = Boolean(details.done);

  return (
    <ul
      className="lane-del-chats"
      aria-label={`Chats in ${row.target.laneName}${anyGoing || rowDone || chats.some((chat) => chat.done) ? "" : ", they stay"}`}
    >
      {visible.map((chat) => {
        const { name, word, warn, quiet } = leadChatPresentation(row, details, chat, nowMs);
        const chatDone = Boolean(chat.done);
        const body = (
          <>
            <span className="lane-del-chat-logo" aria-hidden>
              <ToolLogo toolType={chat.session.toolType} size={14} />
            </span>
            <span className="lane-del-chat-name" title={name}>{name}</span>
            {word ? <span className="lane-del-chat-word" data-tone={warn ? "warn" : undefined}>{word}</span> : null}
          </>
        );
        return (
          <li
            key={chat.session.id}
            data-lead-chat={chat.session.id}
            data-new={chat.isNew || undefined}
            data-done={chatDone || undefined}
            data-quiet={quiet || undefined}
          >
            {chat.onChange ? (
              <label className="lane-del-chat" data-interactive="" data-disabled={(disabled || chatDone || rowDone) || undefined}>
                <input
                  type="checkbox"
                  checked={chat.checked}
                  disabled={disabled || chatDone || rowDone}
                  aria-label={[`Delete ${name}`, word].filter(Boolean).join(", ")}
                  onChange={(event) => chat.onChange?.(event.target.checked)}
                />
                {body}
              </label>
            ) : (
              <div className="lane-del-chat">
                <span className="lane-del-tick-spacer" aria-hidden />
                {body}
              </div>
            )}
          </li>
        );
      })}
      {folded.length ? (
        <li>
          <button
            type="button"
            className="lane-del-chats-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((was) => !was)}
          >
            {expanded ? "Show fewer" : `Show ${folded.length} more`}
            {!expanded && foldedStrangers ? <span data-tone="warn">, {foldedStrangers} not from this Lead</span> : null}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

function rowTag(row: LaneDeleteRow): { text: string; tone?: "warn" } | null {
  if (row.target.leadDetails?.done) return { text: "Deleted" };
  if (row.target.fixed) return null;
  if (row.target.usedBy === undefined || !row.work) return { text: "Checking…" };
  if (row.work.unchecked) return { text: "Couldn't check", tone: "warn" };
  return row.loss.length ? { text: "Work only here", tone: "warn" } : null;
}

function LaneMark({ row, details }: { row: LaneDeleteRow; details?: LeadLaneDetails }) {
  const { target } = row;
  const fallback = target.place.kind === "cloud" || target.place.kind === "gone" ? <Cloud size={13} /> : <LaneIcon size={13} />;
  if (!details?.mark) return <span className="lane-del-icon" aria-hidden>{fallback}</span>;
  const emoji = details.mark.emoji ?? legacyLaneIconEmoji(details.mark.icon);
  return (
    <span
      className="lane-del-icon"
      style={details.mark.color ? { color: toneText(details.mark.color) } : undefined}
      aria-hidden
    >
      {emoji ?? fallback}
    </span>
  );
}

function AgentLanesHeading({ rows, plan, disabled }: { rows: LaneDeleteRow[]; plan: LaneDeletePlan; disabled: boolean }) {
  // Mirror only the enabled ticks. A saved cascade, completed row or offline
  // computer cannot acquire a new selection from the group control.
  const options = rows.flatMap((row): { checked: boolean; change: (on: boolean) => void }[] => {
    if (row.target.leadDetails?.done) return [];
    if (isLane(row)) return row.target.fixed ? [] : [{
      checked: row.ticked, change: (on) => plan.setTicked(row.target.key, on),
    }];
    return row.target.leadDetails?.chats.flatMap((chat) =>
      chat.onChange && !chat.done ? [{ checked: chat.checked, change: chat.onChange }] : []) ?? [];
  });
  const all = options.every((option) => option.checked);
  const mixed = !all && options.some((option) => option.checked);
  return (
    <h3 className="lane-del-group-heading">
      {rows.length > 1 && options.length > 1 ? (
        <input
          type="checkbox"
          aria-label="All selectable agent lanes and chats"
          checked={all}
          ref={(node) => { if (node) node.indeterminate = mixed; }}
          disabled={disabled}
          onChange={(event) => {
            const on = event.currentTarget.checked;
            for (const option of options) if (option.checked !== on) option.change(on);
          }}
        />
      ) : null}
      Its agents&apos; lanes
    </h3>
  );
}

function LaneRow({ row, plan, disabled }: { row: LaneDeleteRow; plan: LaneDeletePlan; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const { target } = row;
  const details = target.leadDetails;
  const rowDone = Boolean(details?.done);
  const tag = rowTag(row);
  const why = rowDone ? null : target.fixed?.why ?? target.usedBy;
  const unseenChats = !rowDone && row.ticked && isLane(row) && !row.choices.keepChats.on ? target.unseenChats : null;
  const unseenId = useId();
  // Fixed chats-only rows (e.g. Lead's own lane, main checkout with per-chat ticks) never show a lane checkbox.
  const hideLaneTick = details != null && target.place.kind === "chats" && (target.fixed != null || details.chats.some((chat) => chat.onChange != null));
  const leadQuiet = details != null && (
    rowDone
    || (isLane(row) && !row.ticked)
    || (!isLane(row) && !details.own && details.chats.length > 0 && !details.chats.some((chat) => leadChatGoes(row, details, chat)))
  );
  const canCustomize = row.ticked && !target.fixed && !rowDone && isLane(row);
  const headContent = (
    <>
      <LaneMark row={row} details={details} />
      <span className="lane-del-words">
        <span className="lane-del-title" title={target.laneName}>
          {target.laneName}
          {!details?.computer && target.machineName ? <span className="lane-del-hint"> on {target.machineName}</span> : null}
        </span>
        {why ? <span className="lane-del-hint" data-warn={!target.fixed || undefined}>{why}</span> : null}
        {target.detail ? <span className="lane-del-hint">{target.detail}</span> : null}
        {unseenChats ? <span id={unseenId} className="lane-del-hint" data-warn="">{unseenChats}</span> : null}
        {details?.error ? <span className="lane-del-hint lane-del-error" role="alert">{details.error}</span> : null}
      </span>
    </>
  );
  return (
    <li
      className="lane-del-lane"
      data-ticked={row.ticked || undefined}
      data-quiet={leadQuiet || undefined}
      data-done={rowDone || undefined}
      data-lane-delete-row={target.key}
    >
      <div className="lane-del-lane-head">
        {hideLaneTick ? (
          <div className="lane-del-lane-main" data-static="">
            <span className="lane-del-tick-spacer" aria-hidden />
            {headContent}
          </div>
        ) : (
          <label className="lane-del-lane-main">
            <input
              type="checkbox"
              checked={row.ticked}
              disabled={disabled || rowDone || target.fixed != null}
              aria-describedby={unseenChats ? unseenId : undefined}
              onChange={(event) => plan.setTicked(target.key, event.target.checked)}
            />
            {headContent}
          </label>
        )}
        {details?.computer ? (
          <span className="lane-del-place">
            {target.place.kind === "cloud" || target.place.kind === "gone" ? <Cloud size={12} aria-hidden /> : null}
            {details.computer}
          </span>
        ) : null}
        {tag ? <span className="kit-tag" data-tone={tag.tone}>{tag.text}</span> : null}
        {canCustomize ? (
          <button type="button" className="kit-btn kit-btn-ghost" data-size="xs" aria-expanded={open} disabled={disabled} onClick={() => setOpen((was) => !was)}>
            {row.own ? "Changed" : "Change"}
          </button>
        ) : null}
      </div>
      {open && canCustomize ? (
        <div className="lane-del-own">
          <ChoiceRows
            views={choiceViews([row], (choice) => row.choices[choice].on)}
            disabled={disabled}
            onChange={(choice, on) => plan.setChoice(choice, on, target.key)}
          />
          {row.own ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="xs"
              disabled={disabled}
              onClick={() => {
                plan.resetLane(target.key);
                setOpen(false);
              }}
            >
              Same as the others
            </button>
          ) : null}
        </div>
      ) : null}
      {details?.chats.length ? <LeadLaneChats row={row} details={details} disabled={disabled} /> : null}
    </li>
  );
}

/** The work that is nowhere else, by name, and the tick that lets it go. Shows nothing when nothing would be lost. */
function WorkBlock({ plan, disabled, onLeave }: { plan: LaneDeletePlan; disabled: boolean; onLeave: () => void }) {
  const rows = plan.picked.filter((row) => row.atRisk);
  if (!rows.length) return null;
  const lines = rows.flatMap((row) => (row.loss.length
    ? row.loss.map((line) => ({
      key: `${row.target.key}\n${line.laneId}`,
      text: cloudWorkLine(line),
    }))
    : [{
      key: row.target.key,
      text: row.work?.asleep
        ? `${row.target.laneName} is asleep, so ${BRAND.NAME} can't check it for work that isn't on GitHub.`
        : `${BRAND.NAME} couldn't check ${row.target.laneName}.${row.work?.message ? ` ${row.work.message}` : ""}`,
    }]));
  const uncopied = rows.filter((row) => !row.work?.copyKept);
  const only = plan.picked.length === 1 ? rows[0]! : null;
  const stale = rows.filter((row) => row.work?.unchecked && !row.work.asleep);
  return (
    <section className="lane-del-work" aria-label="Work that is only here">
      <p className="lane-del-work-title">{rows.every((row) => !row.loss.length) ? "There may be work that is only here" : "This work is only here"}</p>
      <ul>
        {lines.slice(0, WORK_LINES_SHOWN).map((line) => <li key={line.key}>{line.text}</li>)}
        {lines.length > WORK_LINES_SHOWN ? <li>and {lines.length - WORK_LINES_SHOWN} more</li> : null}
      </ul>
      {stale.length ? (
        <div className="lane-del-check">
          {stale.map((row) => (
            <button
              key={row.target.key}
              type="button"
              className="kit-btn"
              data-size="sm"
              disabled={disabled}
              onClick={() => plan.checkAgain(row.target.key)}
            >
              <ArrowClockwise size={12} />
              Check again{stale.length > 1 ? ` ${row.target.laneName}` : ""}
            </button>
          ))}
        </div>
      ) : null}
      {only && only.target.place.kind !== "local" ? <CloudLaneSavedWork laneId={only.target.laneId} laneName={only.target.laneName} /> : null}
      <label className="lane-del-take">
        <input type="checkbox" checked={plan.takeWork} disabled={disabled || plan.checking} onChange={(event) => plan.setTakeWork(event.target.checked)} />
        <span className="lane-del-words">
          <span className="lane-del-title">Delete this work too</span>
          <span className="lane-del-hint">
            {uncopied.length === rows.length
              ? `${BRAND.NAME} keeps no copy of it.`
              : (
                <>
                  {BRAND.NAME} keeps a copy for {DELETED_LANE_KEEP_DAYS} days in{" "}<DeletedLanesLink onBeforeNavigate={onLeave} />
                  {uncopied.length ? `, but not of ${uncopied.map((row) => row.target.laneName).join(", ")}` : ""}.
                </>
              )}
          </span>
        </span>
      </label>
    </section>
  );
}

function useDeleteBorrowedWarning(picked: readonly LaneDeleteRow[]): string | null {
  const local = picked.filter((row) => row.target.place.kind === "local");
  // Kept chats keep what they borrowed. A local lane's kept chats are copies, so theirs goes.
  const cloud = picked.filter((row) => row.target.place.kind === "cloud" && !row.choices.keepChats.on);
  return useBorrowedWarning(
    local.map((row) => (row.target.place.kind === "local" ? row.target.place.pin : null)),
    () => {
      if (!local.length && cloud.length === 1 && cloud[0]!.target.place.kind === "cloud") {
        return borrowedRunnersWarningForCloudInstances([cloud[0]!.target.place.instanceId]);
      }
      return borrowedRunnersWarningForLanes(
        local.map((row) => row.target.laneId),
        picked.length === 1 ? "lane" : "lanes",
        null,
        cloud.map((row) => row.target.laneId),
      );
    },
  );
}

/** Warns when Keep the chats was requested on a local lane whose check didn't prove Keep is available. */
function KeepChatsBlock({ plan, disabled }: { plan: LaneDeletePlan; disabled: boolean }) {
  const blocked = plan.picked.filter((row) => row.keepChatsUnavailable);
  if (!blocked.length) return null;
  return (
    <section className="lane-del-work" aria-label="Chats can't be kept">
      <p className="lane-del-work-title">
        {blocked.length === 1
          ? `Can't confirm keeping chats for ${blocked[0]!.target.laneName}`
          : `Can't confirm keeping chats for ${blocked.length} lanes`}
      </p>
      <ul>
        {blocked.map((row) => (
          <li key={row.target.key}>
            {blocked.length > 1 ? `${row.target.laneName}: ` : ""}
            {row.choices.keepChats.fixed ?? "This computer didn't confirm that chats can be kept."}
          </li>
        ))}
      </ul>
      <div className="lane-del-check">
        {blocked.map((row) => (
          <button
            key={row.target.key}
            type="button"
            className="kit-btn"
            data-size="sm"
            disabled={disabled}
            onClick={() => plan.setChoice("keepChats", false, row.own || plan.rows.length > 1 ? row.target.key : undefined)}
          >
            {blocked.length === 1 ? "Delete chats instead" : `Delete ${row.target.laneName}'s chats instead`}
          </button>
        ))}
      </div>
    </section>
  );
}

/** Truthful label for the shared controls when some picked lanes have their own frozen choices. */
export function sharedChoicesLabel(together: readonly LaneDeleteRow[], pickedCount: number): string | null {
  if (!together.length || together.length >= pickedCount) return null;
  if (together.length === 1) return `Applies only to ${together[0]!.target.laneName}`;
  const allLanes = together.every(hasLane);
  return `Applies to the other ${together.length} ${allLanes ? "lanes" : "items"}`;
}

export function LaneDeleteForm({ plan, disabled = false, onLeave, note, borrowedWarning, alwaysList = false }: {
  plan: LaneDeletePlan;
  disabled?: boolean;
  /** Closes the dialog around it: a link in here opens Settings. */
  onLeave: () => void;
  /** One quiet line under the choices, such as the disk space it frees. */
  note?: ReactNode;
  /** The caller's own warning about borrowed computers, in place of the one read here. */
  borrowedWarning?: string | null;
  /** Lists even one lane, when the dialog's title is about something else. */
  alwaysList?: boolean;
}) {
  const { picked, rows } = plan;
  const own = useDeleteBorrowedWarning(borrowedWarning === undefined ? picked : []);
  const warning = borrowedWarning === undefined ? own : borrowedWarning;
  const running = picked.reduce((sum, row) => sum + (row.work?.running ?? 0), 0);
  // A lane with choices of its own is frozen in its row; the shared ones apply only to the rest.
  // The Lead always goes. A chats-only row with no remaining helpers has
  // nothing for Keep to act on, including after a partial retry.
  const choiceRows = picked.filter(({ target }) =>
    target.place.kind !== "chats" || !target.leadDetails ||
    target.leadDetails.chats.some((chat) => chat.role !== "lead" && !chat.done));
  const together = choiceRows.filter((row) => !row.own);
  const sharedScope = sharedChoicesLabel(together, choiceRows.length);
  const hasLeadDetails = rows.some((row) => row.target.leadDetails != null);
  const ownLeadRows = hasLeadDetails ? rows.filter((row) => row.target.leadDetails?.own) : [];
  const agentLeadRows = hasLeadDetails ? rows.filter((row) => !row.target.leadDetails?.own) : [];
  const list = hasLeadDetails || (alwaysList && rows.length > 0) || rows.length > 1 || rows.some((row) => row.target.usedBy || row.target.fixed);
  return (
    <div className="lane-del" data-lane-delete-form="" data-delete-lead={hasLeadDetails || undefined}>
      {warning ? (
        <Banner model={{ id: "lane-delete-borrowed-runners", tone: "warning", title: warning, report: false }} layout="inline" />
      ) : null}
      {list ? (
        hasLeadDetails ? (
          <div className="lane-del-groups">
            {ownLeadRows.length ? (
              <section className="lane-del-group" aria-label="Lead's lane">
                <h3 className="lane-del-group-heading">Lead&apos;s lane</h3>
                <ul className="lane-del-lanes kit-panel" aria-label="Lead's lane">
                  {ownLeadRows.map((row) => <LaneRow key={row.target.key} row={row} plan={plan} disabled={disabled} />)}
                </ul>
              </section>
            ) : null}
            {agentLeadRows.length ? (
              <section className="lane-del-group" aria-label="Its agents' lanes">
                <AgentLanesHeading rows={agentLeadRows} plan={plan} disabled={disabled} />
                <ul className="lane-del-lanes kit-panel" aria-label="Its agents' lanes">
                  {agentLeadRows.map((row) => <LaneRow key={row.target.key} row={row} plan={plan} disabled={disabled} />)}
                </ul>
              </section>
            ) : null}
          </div>
        ) : (
          <ul className="lane-del-lanes kit-panel" aria-label="Lanes to delete">
            {rows.map((row) => <LaneRow key={row.target.key} row={row} plan={plan} disabled={disabled} />)}
          </ul>
        )
      ) : null}
      {together.length ? (
        <>
          {sharedScope ? <p className="lane-del-note">{sharedScope}</p> : null}
          <ChoiceRows
            views={choiceViews(together, (choice) => plan.shared[choice])}
            disabled={disabled}
            onChange={(choice, on) => plan.setChoice(choice, on)}
          />
        </>
      ) : null}
      <KeepChatsBlock plan={plan} disabled={disabled} />
      <WorkBlock plan={plan} disabled={disabled} onLeave={onLeave} />
      {running > 0 || note ? (
        <p className="lane-del-note">
          {running > 0 ? `Stops ${running} running ${running === 1 ? "chat or terminal" : "chats and terminals"}. ` : ""}{note}
        </p>
      ) : null}
    </div>
  );
}

/** What the delete button says. */
export function laneDeleteLabel(plan: LaneDeletePlan): string {
  const lanes = plan.picked.filter(isLane);
  if (lanes.length === 1 && !hasLane(lanes[0]!)) return "Delete computer";
  return lanes.length > 1 ? `Delete ${lanes.length} lanes` : "Delete lane";
}
