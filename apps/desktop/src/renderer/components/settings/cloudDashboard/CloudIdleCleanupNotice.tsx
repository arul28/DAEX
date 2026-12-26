import { useState } from "react";
import {
  formatCloudDate,
  idleCleanupWhen,
  type CloudAccountState,
  type CloudIdleCleanupEntry,
} from "../../../../shared/adeCloud";
import { ipcErrorMessage } from "../../../lib/format";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { showToast } from "../../app/toast/toastStore";
import { BRAND } from "../../../../shared/brand";
import { CloudIdleDeletingBanner } from "../../cloudLane/cloudIdleDeleting";
import { CloudIdleHeldBanner, heldIdleEntry, heldIdleSentences } from "../../cloudLane/cloudIdleHeld";

/**
 * The idle cleanup's notices on Settings › ADE Cloud, one per computer the
 * server warned about (`account.dueForDeletion`): when it is deleted, that
 * its lanes' work that isn't on GitHub is saved first (no wake, no push), which files
 * git ignores won't be kept, and "Keep it", which restarts the idle clock on
 * the server with no wake and no hours. A computer kept because its save
 * failed says what happened and what to do, with "Why?" and "Delete anyway"
 * (`CloudIdleHeldBanner`, the email's words). The facts are the emails' (the
 * same date and ignored files): one short line, then a list of what is kept
 * and what isn't (`CloudIdleDeletingBanner`).
 *
 * Account level (`keepIdleComputer` and the delete are by the computer's ADE Cloud id), so no pin.
 */

/** The lane or computer, as a person knows it. */
export function idleEntryName(entry: CloudIdleCleanupEntry): string {
  return entry.laneName ?? entry.borrowed ?? entry.name ?? "A computer without a lane";
}

/** "pricing-page's computer", or a scout's: the idle cleanup deletes the computer; the lane, or the scout, stays. */
function idleSubject(entry: CloudIdleCleanupEntry): string {
  if (entry.scout) return `${entry.scout.name ?? `Your ${BRAND.BOT_NOUN}`}'s computer`;
  return entry.laneName ? `${entry.laneName}'s computer` : idleEntryName(entry);
}

function idleWhy(entry: CloudIdleCleanupEntry): string {
  const when = formatCloudDate(entry.deletesAt);
  const rule = entry.idleDays
    ? `Computers${entry.usualDays != null ? " with a disk this size" : ""} go after ${entry.idleDays} days unused, so this one goes on ${when}.`
    : `It isn't used, so it goes on ${when}.`;
  return entry.timersDontCount ? `${rule} On Free, schedules don't count as use.` : rule;
}

/** The lane row's short mark: "Deleted in 1 day", or "Not deleted" for a computer kept after a failed save. */
export function idleRowTag(entry: CloudIdleCleanupEntry, now: number): { label: string; title: string } {
  const held = heldIdleEntry(entry);
  if (held) return { label: "Not deleted", title: heldIdleSentences(held, now) };
  const when = idleCleanupWhen(entry.deletesAt, now);
  return { label: when.charAt(0).toUpperCase() + when.slice(1), title: `Unused, so ${BRAND.CLOUD_NAME} deletes its computer on ${formatCloudDate(entry.deletesAt)} unless you keep it. The lane stays.` };
}

export function CloudIdleCleanupNotices({ account, now, onChanged }: { account: CloudAccountState; now: number; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const entries = account.dueForDeletion ?? [];
  if (!entries.length) return null;
  const keep = async (entry: CloudIdleCleanupEntry) => {
    const bridge = window.ade.cloud?.keepIdleComputer;
    if (!isAdeAvailable(bridge)) {
      showToast({ tone: "error", title: `This version of ${BRAND.NAME} can't keep it from here`, message: "Open the lane or send a message in it to keep it." });
      return;
    }
    setBusy(entry.instanceId);
    try {
      const result = await bridge(entry.instanceId);
      if (!result.ok) throw new Error(result.message ?? `${BRAND.CLOUD_NAME} couldn't keep it.`);
      showToast({ tone: "success", title: `Kept ${idleSubject(entry)}`, message: `${BRAND.CLOUD_NAME} won't delete it. Its unused days count again from now.` });
      onChanged();
    } catch (error) {
      showToast({ tone: "error", title: `Couldn't keep ${idleSubject(entry)}`, message: ipcErrorMessage(error) || "Try again in a moment, or open the lane." });
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {entries.map((entry) => {
        const held = heldIdleEntry(entry);
        if (held) {
          return (
            <CloudIdleHeldBanner
              key={`idle-held-${entry.instanceId}`}
              id={`cloud-idle-held-${entry.instanceId}`}
              entry={held}
              now={now}
              keep={{ busy: busy === entry.instanceId, disabled: busy != null, onClick: () => void keep(entry) }}
              onDeleted={onChanged}
            />
          );
        }
        return (
          <CloudIdleDeletingBanner
            key={`idle-${entry.instanceId}`}
            id={`cloud-idle-${entry.instanceId}`}
            subject={idleSubject(entry).replace(/^the /, "The ")}
            entry={entry}
            now={now}
            why={idleWhy(entry)}
            scout={entry.scout != null}
            keep={{ busy: busy === entry.instanceId, disabled: busy != null, onClick: () => void keep(entry) }}
            // One computer: its list is open. Several: each opens its own.
            factsOpen={entries.length === 1}
          />
        );
      })}
    </>
  );
}
