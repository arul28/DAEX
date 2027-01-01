import { useState, type CSSProperties, type ReactNode } from "react";
import { ArrowRight, Check, X } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { idleCleanupWhen, type CloudIdleCleanupEntry } from "../../../shared/adeCloud";
import { CloudLogo } from "../remoteTargets/cloudBrand";
import { Banner } from "../ui/notice";
import "./cloudLane.css";

/**
 * "pricing-page's computer is deleted in 1 day": the idle cleanup's warning,
 * the same on Settings › DAEX Cloud and in the lane's chat. One short line
 * says why; what is kept and what isn't is a list, so nobody reads a paragraph
 * to learn that `.env` goes. Amber is only on the time left.
 */
export function CloudIdleDeletingBanner({
  id,
  subject,
  entry,
  now,
  why,
  keep,
  scout = false,
  after,
  factsOpen = false,
  style,
}: {
  id: string;
  /** What is deleted: "This lane's cloud computer", "pricing-page's computer". */
  subject: string;
  entry: CloudIdleCleanupEntry;
  now: number;
  /** Why it goes, in one or two short sentences. */
  why: string;
  /** Null where this window can't keep it. */
  keep: { busy: boolean; disabled?: boolean; onClick: () => void } | null;
  /** A scout's own computer: its memory, skills and routines live in the account. */
  scout?: boolean;
  /** What comes after the delete ("Your next message makes a new computer at Small."). */
  after?: string;
  /** The list open from the start, where the page has room for it. */
  factsOpen?: boolean;
  style?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const when = idleCleanupWhen(entry.deletesAt, now);
  // "deleted in 1 day": the time is the part to see.
  const time = when.replace(/^deleted /, "");
  return (
    <Banner
      layout="inline"
      style={style}
      model={{
        id,
        tone: "neutral",
        icon: <CloudLogo size={11} />,
        title: <>{subject} is deleted <span className="ade-idle-when">{time}</span></>,
        ariaLabel: `${subject} is ${when}`,
        detail: why,
        actions: [
          ...(keep ? [{ label: keep.busy ? "Keeping…" : "Keep it", variant: "solid" as const, busy: keep.busy, disabled: keep.disabled, onClick: keep.onClick }] : []),
          ...(factsOpen ? [] : [{ label: "What's kept?", variant: "link" as const, expanded: open, onClick: () => setOpen((shown) => !shown) }]),
        ],
        extra: open || factsOpen ? <IdleDeleteFacts entry={entry} scout={scout} after={after} /> : null,
        report: false,
      }}
    />
  );
}

function IdleDeleteFacts({ entry, scout, after }: { entry: CloudIdleCleanupEntry; scout: boolean; after?: string }) {
  const kept = scout
    ? `Its memory, skills and routines, in your ${BRAND.NAME} account`
    : entry.deleteEvenIfUnsaved
      ? entry.laneName !== undefined && entry.laneName !== null
        ? `The lane, saved chats, and any work already saved in ${BRAND.CLOUD_NAME}`
        : `Any work already saved in ${BRAND.CLOUD_NAME}`
      : entry.laneName !== undefined && entry.laneName !== null
        ? "The lane, its chats, and its work that isn't on GitHub"
        : "Its work that isn't on GitHub";
  const gone = scout ? null : <IdleDeleteLosses entry={entry} />;
  return (
    <dl className="ade-idle-facts">
      <Fact icon={<Check size={11} weight="bold" />} tone="ok" label="Kept">{kept}</Fact>
      {gone && idleDeleteLoses(entry) ? <Fact icon={<X size={11} weight="bold" />} tone="warn" label="Not kept">{gone}</Fact> : null}
      {after ? <Fact icon={<ArrowRight size={11} weight="bold" />} label="After">{after}</Fact> : null}
    </dl>
  );
}

function Fact({ icon, tone, label, children }: { icon: ReactNode; tone?: "ok" | "warn"; label: string; children: ReactNode }) {
  return (
    <div className="ade-idle-fact" data-tone={tone}>
      <dt><span aria-hidden>{icon}</span>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Whether files git ignores may go with the computer: an older one saves none of them, a newer one all it lets go. */
const ignoredFilesGo = (ignored: CloudIdleCleanupEntry["ignoredFiles"]): boolean =>
  !ignored?.copied && (ignored == null || ignored.incomplete === true || ignored.paths.length > 0 || ignored.more > 0);

/** Whether the delete may lose something: false only once every lane was read and none held an ignored file. */
function idleDeleteLoses(entry: CloudIdleCleanupEntry): boolean {
  const ignored = entry.ignoredFiles;
  return Boolean(entry.deleteEvenIfUnsaved) || ignoredFilesGo(ignored) || (entry.laneName != null && entry.bigDiskGb != null);
}

/** The files git ignores (which an older computer never saves), by name when the computer listed them, and what a big disk holds outside the lane's folder. */
function IdleDeleteLosses({ entry }: { entry: CloudIdleCleanupEntry }) {
  const ignored = entry.ignoredFiles;
  const named = ignored && !ignored.copied && (ignored.paths.length > 0 || ignored.more > 0);
  return (
    <>
      {entry.deleteEvenIfUnsaved ? <span>Recent unpushed changes or unsaved chats if an automatic save couldn't finish on the Free plan.</span> : null}
      {named ? (
        <>
          {ignored.paths.map((path) => <code key={path} className="kit-tag">{path}</code>)}
          {ignored.more > 0 ? <span>{ignored.paths.length ? `and ${ignored.more} more` : `${ignored.more} files`} git ignores</span> : <span>(git ignores {ignored.paths.length === 1 ? "it" : "them"})</span>}
        </>
      ) : ignoredFilesGo(ignored) ? <span>Files git ignores, such as .env</span> : null}
      {ignored?.incomplete && !ignored.copied ? <span>There may be more: {BRAND.NAME} couldn't read every lane.</span> : null}
      {entry.laneName != null && entry.bigDiskGb != null ? <span>Anything outside the lane's folder, such as Docker volumes and virtual machines</span> : null}
    </>
  );
}
