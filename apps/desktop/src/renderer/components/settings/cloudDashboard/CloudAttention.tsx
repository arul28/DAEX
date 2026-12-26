import { useState, type ReactNode } from "react";
import { Clock, SignIn, WarningCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { formatCloudDate, idleCleanupWhen, idleHeldWords, ignoredFilesList, type CloudAccountState, type CloudIdleCleanupEntry } from "../../../../shared/adeCloud";
import { CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_COMPUTER_SIGNED_OUT_SENTENCE } from "../../../../shared/cloudMac";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { ipcErrorMessage } from "../../../lib/format";
import { showToast } from "../../app/toast/toastStore";
import { canDeleteIdleComputerAnyway, deleteIdleComputerAnyway, heldIdleEntry, type HeldIdleEntry } from "../../cloudLane/cloudIdleHeld";
import type { DashLane } from "./cloudDashboardModel";
import type { RowStatus } from "./cloudUseWords";

/** More than this folds behind "Show N more": the page stays short on an account with many old computers. */
const SHOWN_MAX = 3;

/** "pricing-page's computer", or a scout's: the idle cleanup deletes the computer; the lane, or the scout, stays. */
function idleSubject(entry: CloudIdleCleanupEntry): string {
  if (entry.scout) return `${entry.scout.name ?? `Your ${BRAND.BOT_NOUN}`}'s computer`;
  return entry.laneName ? `${entry.laneName}'s computer` : entry.borrowed ?? entry.name ?? "A computer without a lane";
}

/** When it goes, what stays and what does not: the email's facts in three short sentences. */
function idleDetail(entry: CloudIdleCleanupEntry): string {
  const when = `It goes on ${formatCloudDate(entry.deletesAt)}${entry.idleDays ? `, after ${entry.idleDays} days unused` : ""}.`;
  if (entry.scout) return `${when} Its memory, skills and routines stay in your ${BRAND.NAME} account.`;
  const stays = entry.laneName ? "The lane, its chats and its work stay." : "Its work is saved first.";
  const ignored = entry.ignoredFiles;
  const list = ignored ? ignoredFilesList(ignored) : null;
  const gone = [
    list ?? (!ignored || ignored.incomplete ? "files git ignores, such as .env" : null),
    entry.laneName && entry.bigDiskGb != null ? "anything outside the lane's folder" : null,
  ].filter(Boolean).join(", and ");
  return `${when} ${stays}${gone ? ` Not kept: ${gone}.` : ""}`;
}

/** Restarts a computer's idle clock on the server: no wake, no credits. */
export function useKeepIdleComputer(onChanged: () => void): { keeping: string | null; keep: (entry: CloudIdleCleanupEntry) => void } {
  const [keeping, setKeeping] = useState<string | null>(null);
  const keep = async (entry: CloudIdleCleanupEntry) => {
    const bridge = window.ade.cloud?.keepIdleComputer;
    if (!isAdeAvailable(bridge)) {
      showToast({ tone: "error", title: `This version of ${BRAND.NAME} can't keep it from here`, message: "Open the lane or send a message in it to keep it." });
      return;
    }
    setKeeping(entry.instanceId);
    try {
      const result = await bridge(entry.instanceId);
      if (!result.ok) throw new Error(result.message ?? `${BRAND.CLOUD_NAME} couldn't keep it.`);
      showToast({ tone: "success", title: `Kept ${idleSubject(entry)}`, message: "Its unused days count again from now." });
      onChanged();
    } catch (error) {
      showToast({ tone: "error", title: `Couldn't keep ${idleSubject(entry)}`, message: ipcErrorMessage(error) || "Try again in a moment, or open the lane." });
    } finally {
      setKeeping(null);
    }
  };
  return { keeping, keep: (entry) => void keep(entry) };
}

/**
 * What needs the person, one plain line each under the shelf, on the shelf's
 * own left edge: a computer the idle cleanup deletes soon or could not save, one
 * signed out, one the server can't reach. The list below repeats none of it.
 */
export function CloudAttention({ account, lanes, now, keeping, onKeep, onChanged, onSignIn, rowStatus }: {
  account: CloudAccountState;
  lanes: readonly DashLane[];
  now: number;
  keeping: string | null;
  onKeep: (entry: CloudIdleCleanupEntry) => void;
  onChanged: () => void;
  onSignIn: (lane: DashLane) => void;
  rowStatus: (lane: DashLane) => RowStatus | null;
}) {
  const [all, setAll] = useState(false);
  // A change or a delete on its way answers the line.
  const settled = new Set(lanes.flatMap((lane) => (lane.instanceId && rowStatus(lane) ? [lane.instanceId] : [])));
  const items: ReactNode[] = [];
  for (const lane of lanes) {
    if (!lane.instanceId || settled.has(lane.instanceId)) continue;
    const name = `${laneDisplayName(lane)}'s ${lane.isMac ? "Mac" : "computer"}`;
    if (lane.unavailable) items.push(<Line key={`gone-${lane.key}`} tone="crit" title={`${name} is not available`} detail={lane.unavailable} />);
    else if (lane.machine?.signedOut) {
      items.push(
        <Line key={`out-${lane.key}`} tone="crit" title={`${name} is signed out`} detail={CLOUD_COMPUTER_SIGNED_OUT_SENTENCE}>
          <button type="button" className="kit-btn" data-size="sm" onClick={() => onSignIn(lane)}><SignIn size={12} />{CLOUD_COMPUTER_SIGN_IN_LABEL}</button>
        </Line>,
      );
    }
  }
  for (const entry of account.dueForDeletion ?? []) {
    if (settled.has(entry.instanceId)) continue;
    const held = heldIdleEntry(entry);
    const keep = (
      <button type="button" className="kit-btn" data-size="sm" disabled={keeping != null} onClick={() => onKeep(entry)}>{keeping === entry.instanceId ? "Keeping…" : "Keep it"}</button>
    );
    items.push(held
      ? <HeldLine key={`held-${entry.instanceId}`} entry={held} now={now} keep={keep} onDeleted={onChanged} />
      : <Line key={`idle-${entry.instanceId}`} tone="warn" title={`${idleSubject(entry)} is ${idleCleanupWhen(entry.deletesAt, now)}`} detail={idleDetail(entry)}>{keep}</Line>);
  }
  if (!items.length) return null;
  const more = items.length - SHOWN_MAX;
  return (
    <ul className="adecsh-attention" aria-label="Needs a decision">
      {all || more <= 1 ? items : items.slice(0, SHOWN_MAX)}
      {more > 1 ? <li className="adecsh-attention-more"><button type="button" className="adecd-linkish" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${more} more`}</button></li> : null}
    </ul>
  );
}

function Line({ tone, title, detail, children }: { tone: "warn" | "crit"; title: string; detail: string; children?: ReactNode }) {
  const Icon = tone === "warn" ? Clock : WarningCircle;
  return (
    <li className="adecsh-line" data-tone={tone}>
      <Icon size={16} weight="fill" aria-hidden />
      <div>
        <b>{title}</b>
        <p>{detail}</p>
      </div>
      {children ? <span className="adecsh-line-acts">{children}</span> : null}
    </li>
  );
}

/** Kept because its work could not be saved: why, and what to do. "Delete anyway" asks once and says what is lost. */
function HeldLine({ entry, now, keep, onDeleted }: { entry: HeldIdleEntry; now: number; keep: ReactNode; onDeleted: () => void }) {
  const [deleting, setDeleting] = useState(false);
  const words = idleHeldWords(entry, now);
  // The shared sentence points at a "Why?" list; here the reason is in the line itself.
  const action = entry.held.kind === "fix_named" ? "Open the lane to fix it, or delete it anyway." : words.action;
  const remove = async () => {
    setDeleting(true);
    try {
      if (await deleteIdleComputerAnyway(entry)) onDeleted();
    } finally {
      setDeleting(false);
    }
  };
  return (
    <Line tone="crit" title={words.title} detail={`${words.reason} ${action}`}>
      {canDeleteIdleComputerAnyway() ? <button type="button" className="kit-btn" data-size="sm" data-tone="crit" disabled={deleting} onClick={() => void remove()}>{deleting ? "Deleting…" : "Delete anyway"}</button> : null}
      {keep}
    </Line>
  );
}
