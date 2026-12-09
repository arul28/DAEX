import { memo } from "react";
import { Check, Cloud, Desktop, GitMerge, GitPullRequest, Laptop, X } from "@phosphor-icons/react";
import { PrAgentAvatar } from "../../prs/shared/PrAgentAvatar";

/**
 * Small pictures the project widgets share, so each widget can show its
 * kind of thing (a pull request's checks, a CI run, a machine's load) and
 * not only a line of text. Theme tokens only; no reads.
 */

// ── pull requests ──

export type PrVisualState = "draft" | "open" | "approved" | "changes" | "merged" | "closed";

const PR_STATE_LABEL: Record<PrVisualState, string> = {
  draft: "Draft",
  open: "Open",
  approved: "Approved",
  changes: "Changes requested",
  merged: "Merged",
  closed: "Closed",
};

/** A pull request's state as an icon tile, colored like GitHub's. */
export function PrStateTile({ state, size = 26 }: { state: PrVisualState; size?: number }) {
  const glyph = Math.round(size * 0.56);
  return (
    <span className="pdv-pr-tile" data-state={state} style={{ width: size, height: size }} title={PR_STATE_LABEL[state]}>
      {state === "merged" ? <GitMerge size={glyph} weight="bold" aria-hidden /> : <GitPullRequest size={glyph} weight="bold" aria-hidden />}
      {state === "approved" ? (
        <span className="pdv-pr-tile-badge" data-tone="ok">
          <Check size={7} weight="bold" aria-hidden />
        </span>
      ) : state === "changes" ? (
        <span className="pdv-pr-tile-badge" data-tone="crit">
          <X size={7} weight="bold" aria-hidden />
        </span>
      ) : null}
      <span className="pd-sr-only">{PR_STATE_LABEL[state]}</span>
    </span>
  );
}

export type ChecksSummary = { passed: number; failed: number; pending: number };

/** Check results as a ring: green passed, red failed, amber running. Empty ring: no checks. */
export const ChecksRing = memo(function ChecksRing({ checks, size = 16 }: { checks: ChecksSummary | null; size?: number }) {
  const total = checks ? checks.passed + checks.failed + checks.pending : 0;
  const stroke = 2.4;
  const r = size / 2 - stroke / 2;
  const c = 2 * Math.PI * r;
  const label = !checks || total === 0
    ? "No checks"
    : `${checks.passed} passed, ${checks.failed} failed, ${checks.pending} running`;
  let offset = 0;
  const segments = checks && total > 0
    ? (["failed", "pending", "passed"] as const).map((key) => {
        const len = (checks[key] / total) * c;
        const seg = { key, len, offset };
        offset += len;
        return seg;
      }).filter((seg) => seg.len > 0)
    : [];
  return (
    <svg className="pdv-ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" className="pdv-ring-track" strokeWidth={stroke} />
      {segments.map((seg) => (
        <circle
          key={seg.key}
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          className="pdv-ring-seg"
          data-kind={seg.key}
          strokeWidth={stroke}
          strokeDasharray={`${Math.max(0, seg.len - (segments.length > 1 ? 1 : 0))} ${c}`}
          strokeDashoffset={-seg.offset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      ))}
      {checks && checks.failed === 0 && checks.pending === 0 && total > 0 ? (
        <path
          d={`M${size * 0.32} ${size * 0.52} L${size * 0.45} ${size * 0.64} L${size * 0.69} ${size * 0.38}`}
          className="pdv-ring-check"
          fill="none"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
    </svg>
  );
});

/** Lines added and removed as a bar of five blocks, like GitHub's diff stat, with the numbers. */
export function DiffStat({ additions, deletions, numbers = true }: { additions: number; deletions: number; numbers?: boolean }) {
  const total = additions + deletions;
  const filled = total === 0 ? 0 : Math.min(5, Math.max(1, Math.round(Math.log10(total + 1) * 1.6)));
  const green = total === 0 ? 0 : Math.round((additions / total) * filled);
  const blocks = Array.from({ length: 5 }, (_, i) => (i < green ? "add" : i < filled ? "del" : "none"));
  return (
    <span className="pdv-diff" title={`+${additions} −${deletions}`}>
      {numbers ? (
        <span className="pdv-diff-num kit-num">
          <i>+{formatShort(additions)}</i> <b>−{formatShort(deletions)}</b>
        </span>
      ) : null}
      <span className="pdv-diff-blocks" aria-hidden>
        {blocks.map((kind, i) => (
          <span key={i} data-kind={kind} />
        ))}
      </span>
    </span>
  );
}

function formatShort(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

// ── people ──

export type PersonRef = { login: string; avatarUrl?: string | null; isBot?: boolean };

/** A GitHub login's picture (allowed by the app's image policy); null for anything that is not a login. */
function githubAvatarUrl(login: string, size: number): string | null {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login) ? `https://avatars.githubusercontent.com/${login}?s=${Math.round(size * 2)}` : null;
}

/** People on a pull request, with the PRs tab's own avatars (real GitHub pictures, bundled bot marks). */
export function AvatarStack({ people, size = 16, max = 3 }: { people: readonly PersonRef[]; size?: number; max?: number }) {
  if (people.length === 0) return null;
  const shown = people.slice(0, max);
  return (
    <span className="pdv-avatars">
      {shown.map((p) => (
        <span key={p.login} className="pdv-avatar">
          <PrAgentAvatar login={p.login} isBot={p.isBot} avatarUrl={p.avatarUrl ?? githubAvatarUrl(p.login, size)} size={size} />
        </span>
      ))}
      {people.length > max ? <span className="pdv-avatars-more kit-num">+{people.length - max}</span> : null}
    </span>
  );
}

// ── time ──

/** How long something has waited, colored by how long: quiet under a day, amber after one, red after three. */
export function AgeChip({ since, now = Date.now() }: { since: number; now?: number }) {
  const hours = Math.max(0, (now - since) / 3_600_000);
  const tone = hours >= 72 ? "crit" : hours >= 24 ? "warn" : "quiet";
  return (
    <span className="pdv-age kit-num" data-tone={tone} title={new Date(since).toLocaleString()}>
      {formatAge(now - since)}
    </span>
  );
}

export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d`;
  return `${Math.round(days / 30)}mo`;
}

// ── machines ──

export type MachineKind = "local" | "remote" | "cloud";

export function MachineGlyph({ kind, size = 12 }: { kind: MachineKind; size?: number }) {
  if (kind === "cloud") return <Cloud size={size} aria-hidden />;
  if (kind === "remote") return <Desktop size={size} aria-hidden />;
  return <Laptop size={size} aria-hidden />;
}

/** A load gauge: a three-quarter ring that fills and turns amber past 70%, red past 90%. */
export function Gauge({ value, label, size = 54 }: { value: number | null; label: string; size?: number }) {
  const pct = value == null ? 0 : Math.max(0, Math.min(100, value));
  const stroke = 5;
  const r = size / 2 - stroke / 2;
  const c = 2 * Math.PI * r;
  const arc = c * 0.75;
  const tone = pct >= 90 ? "crit" : pct >= 70 ? "warn" : "ok";
  return (
    <span className="pdv-gauge" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="pdv-gauge-track" strokeDasharray={`${arc} ${c}`} strokeLinecap="round" transform={`rotate(135 ${size / 2} ${size / 2})`} />
        {value != null ? (
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" strokeWidth={stroke} className="pdv-gauge-fill" data-tone={tone} strokeDasharray={`${(arc * pct) / 100} ${c}`} strokeLinecap="round" transform={`rotate(135 ${size / 2} ${size / 2})`} />
        ) : null}
      </svg>
      <span className="pdv-gauge-value kit-num">{value == null ? "–" : `${Math.round(pct)}%`}</span>
      <span className="pdv-gauge-label">{label}</span>
    </span>
  );
}

/** A thin bar for a share of something (memory, disk). */
export function Meter({ value }: { value: number }) {
  const pct = Math.max(0, Math.min(100, value));
  const tone = pct >= 90 ? "crit" : pct >= 70 ? "warn" : "ok";
  return (
    <span className="pdv-meter" aria-hidden>
      <span data-tone={tone} style={{ width: `${pct}%` }} />
    </span>
  );
}

// ── runs ──

export type RunState = "pass" | "fail" | "running" | "cancelled";

/** CI runs as a strip of squares, oldest left. */
export function RunStrip({
  runs,
  onOpen,
}: {
  runs: ReadonlyArray<{ id: string; state: RunState; title: string; url: string | null }>;
  onOpen?: (url: string) => void;
}) {
  return (
    <span className="pdv-runs">
      {runs.map((run) =>
        run.url && onOpen ? (
          <button key={run.id} type="button" className="pdv-run" data-state={run.state} title={run.title} aria-label={run.title} onClick={() => onOpen(run.url as string)} />
        ) : (
          <span key={run.id} className="pdv-run" data-state={run.state} title={run.title} />
        ),
      )}
    </span>
  );
}
