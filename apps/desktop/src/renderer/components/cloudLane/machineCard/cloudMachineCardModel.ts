import type { CloudAccountState, CloudComputerStatus, CloudDiskUsage, CloudDiskUsageKind } from "../../../../shared/adeCloud";
import { cloudHoursLeftMilli, formatCloudDate } from "../../../../shared/adeCloud";
import type { CloudLaneMachine } from "../../../../shared/cloudLaneLaunch";
import { cloudRateNumber } from "../../../../shared/cloudAdPriceWords";
import type { CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { CLOUD_MAC_DRIVE_FAST_WAKE_GB, type CloudMacPhase } from "../../../../shared/cloudMac";
import type { CloudPhoneStatusView } from "../../../../shared/cloudPhone";
import { formatAgo } from "../../../lib/format";
import { formatUptime, type CloudLanePower } from "../cloudLaneStatus";

/**
 * The Dusk machine card's words and numbers, pure. Every number it returns
 * carries its label ("Up 18m", "32 credits/hr", "~9.6 credits this run"), so
 * no surface floats a bare figure. The live telemetry fields come from the
 * status read (`GET .../status`); an older server leaves them out, and every
 * reader here treats them as optional.
 */

/** One point of a live metric's last hour (oldest first). */
export type CloudMetricSample = { at: number; value: number };
type Pressure = NonNullable<CloudComputerStatus["memory"]>;
/** One of the Cloud iPhone's abilities beyond the basics. */
export type CloudPhoneAbility = NonNullable<CloudPhoneStatusView["abilities"]>[number];

/** The live telemetry a newer server adds to `CloudComputerStatus` (all optional: an older server leaves them out). */
export type CloudComputerLiveFields = {
  verdicts?: { cpu: Pressure | null; memory: Pressure | null; disk: Pressure | null; overall: Pressure | null } | null;
  cpu?: { percent: number; cores: number | null; at: number; history?: CloudMetricSample[] } | null;
  memoryUsage?: { usedBytes: number; limitBytes: number | null; at: number; history?: CloudMetricSample[] } | null;
  runCost?: { accruedMilli: number; rateMilliPerHour: number; computedAt: number; estimated: boolean } | null;
};
export type CloudComputerLiveStatus = CloudComputerStatus & CloudComputerLiveFields;

export type CardTone = "ok" | "warn" | "crit" | null;

const GB = 1024 ** 3;
/** "6.1", "16", "0.4": a GB figure without its unit. */
export const gbNumber = (gb: number) => (gb >= 10 ? String(Math.round(gb)) : String(Math.round(gb * 10) / 10));

const toneOfRatio = (ratio: number | null): CardTone => (ratio == null ? null : ratio >= 0.92 ? "crit" : ratio >= 0.78 ? "warn" : null);
const toneOfPressure = (pressure: Pressure | null | undefined): CardTone =>
  pressure === "critical" ? "crit" : pressure === "pressure" ? "warn" : pressure === "healthy" ? "ok" : null;
/** The worse of two tones (a verdict wins over a ratio only when it says more). */
const worse = (a: CardTone, b: CardTone): CardTone => {
  const rank = (tone: CardTone) => (tone === "crit" ? 3 : tone === "warn" ? 2 : tone === "ok" ? 1 : 0);
  return rank(a) >= rank(b) ? a : b;
};

export const PRESSURE_WORDS: Record<Pressure, string> = { healthy: "Healthy", pressure: "Pressure", critical: "Critical" };

/** One part of the disk bar: its kind (its colour), its label and its share of the whole disk. */
export type DiskSegment = { kind: CloudDiskUsageKind; label: string; gb: number; share: number; clearable: boolean };

/** One tile of the 3-up telemetry strip. */
export type TelemetryGauge = {
  key: "cpu" | "memory" | "disk";
  /** "CPU", "Memory", "Disk", "Drive". */
  label: string;
  /** The figure, always with its unit: "42%", "6.1 / 16 GB". Null: not reported yet. */
  value: string | null;
  /** The quieter line under it: "4 vCPU · last hour", "Pressure", "Not reported yet". */
  sub: string;
  /** 0..1 fill for the bar; null draws no bar. */
  ratio: number | null;
  tone: CardTone;
  /** The last hour, oldest first, for a sparkline. */
  history: number[] | null;
  /** A Mac drive's slow-wake mark, as a share of the drive. */
  tick: { at: number; label: string } | null;
  segments: DiskSegment[] | null;
  /** A full sentence for the tile's tooltip and screen readers. */
  title: string;
};

/**
 * The 3-up live strip: CPU, memory, disk (a Mac's drive). Reads the status
 * first (this run), then the account's list. A Mac's drive bar carries the
 * slow-wake mark (`CLOUD_MAC_DRIVE_FAST_WAKE_GB`).
 */
export function cloudTelemetryGauges(input: {
  status: CloudComputerLiveStatus | null;
  box: CloudLaneMachine | null;
  mac: boolean;
  awake: boolean;
}): TelemetryGauge[] {
  const { status, box, mac, awake } = input;
  const verdicts = status?.verdicts ?? null;

  // CPU: this run's reading, with its last hour.
  const cpu = awake ? status?.cpu ?? null : null;
  const cores = cpu?.cores ?? box?.resources?.cpu ?? null;
  const cpuPercent = cpu ? Math.max(0, Math.min(100, cpu.percent)) : null;
  const cpuHistory = cpu?.history?.length ? cpu.history.map((sample) => sample.value) : null;
  const cpuTone = worse(toneOfPressure(verdicts?.cpu), toneOfRatio(cpuPercent != null ? cpuPercent / 100 : null));
  const cpuGauge: TelemetryGauge = {
    key: "cpu",
    label: "CPU",
    value: cpuPercent != null ? `${Math.round(cpuPercent)}%` : null,
    sub: cpuPercent != null
      ? [cores != null ? `${cores} vCPU` : null, cpuHistory && cpuHistory.length > 1 ? "last hour" : null].filter(Boolean).join(" · ") || "now"
      : awake ? (cores != null ? `${cores} vCPU · not reported yet` : "Not reported yet") : (cores != null ? `${cores} vCPU · asleep` : "Asleep"),
    ratio: cpuPercent != null ? cpuPercent / 100 : null,
    tone: cpuPercent != null ? cpuTone : null,
    history: cpuHistory,
    tick: null,
    segments: null,
    title: cpuPercent != null ? `CPU ${Math.round(cpuPercent)}% busy${cores != null ? ` across ${cores} vCPU` : ""}` : "CPU: no reading from this run yet",
  };

  // Memory: this run's use, else the provider's verdict alone.
  const memory = awake ? status?.memoryUsage ?? null : null;
  const limitGb = memory?.limitBytes ? memory.limitBytes / GB : box?.resources?.memoryGb ?? null;
  const usedGb = memory ? memory.usedBytes / GB : null;
  const memRatio = usedGb != null && limitGb ? Math.min(1, usedGb / limitGb) : null;
  const memVerdict = awake ? verdicts?.memory ?? status?.memory ?? null : null;
  const memTone = status?.outOfMemory && awake ? "crit" : worse(toneOfPressure(memVerdict), toneOfRatio(memRatio));
  const memGauge: TelemetryGauge = {
    key: "memory",
    label: "Memory",
    value: usedGb != null ? (limitGb ? `${gbNumber(usedGb)} / ${gbNumber(limitGb)} GB` : `${gbNumber(usedGb)} GB`) : null,
    sub: status?.outOfMemory && awake
      ? "Ran out of memory"
      : memVerdict ? PRESSURE_WORDS[memVerdict] : awake ? "Not reported yet" : limitGb ? `${gbNumber(limitGb)} GB · asleep` : "Asleep",
    ratio: memRatio,
    tone: usedGb != null || memVerdict ? memTone : null,
    history: memory?.history?.length && limitGb ? memory.history.map((sample) => (sample.value / GB / limitGb) * 100) : null,
    tick: null,
    segments: null,
    title: usedGb != null ? `Memory ${gbNumber(usedGb)} GB used${limitGb ? ` of ${gbNumber(limitGb)} GB` : ""}` : "Memory: no reading from this run yet",
  };

  // Disk: the status read's measure, else the list's; a Mac's drive while it runs, else as its last stop saved it.
  const macDrive = mac ? box?.mac?.drive ?? null : null;
  const macLive = mac && awake ? (status?.disk?.limitBytes ? { used: status.disk.usedBytes / GB, total: status.disk.limitBytes / GB } : macDrive?.live ? { used: macDrive.live.usedBytes / GB, total: macDrive.live.totalBytes / GB } : null) : null;
  const diskLimit = mac
    ? macLive?.total ?? macDrive?.sizeGb ?? box?.resources?.diskGb ?? null
    : box?.resources?.diskGb ?? (status?.disk?.limitBytes != null ? status.disk.limitBytes / GB : null);
  const diskUsed = mac
    ? macLive?.used ?? macDrive?.usedGb ?? null
    : status?.disk ? status.disk.usedBytes / GB : box?.diskUsage?.totalGb ?? null;
  const diskRatio = diskUsed != null && diskLimit ? Math.min(1, diskUsed / diskLimit) : null;
  const diskTone = worse(awake ? toneOfPressure(verdicts?.disk) : null, toneOfRatio(diskRatio));
  const segments = !mac && box?.diskUsage && diskLimit ? diskSegmentsOf(box.diskUsage, diskLimit, diskUsed) : null;
  const driveSaved = mac && !macLive && macDrive?.savedAt ? `saved ${formatAgo(macDrive.savedAt, Date.now())}` : null;
  const diskGauge: TelemetryGauge = {
    key: "disk",
    label: mac ? "Drive" : "Disk",
    value: diskUsed != null && diskLimit ? `${gbNumber(Math.min(diskUsed, diskLimit))} / ${gbNumber(diskLimit)} GB` : null,
    sub: diskUsed == null
      ? "Not measured yet"
      : mac ? (macLive ? "Attached to Mac" : driveSaved ? `Vaulted · ${driveSaved}` : "Vaulted") : diskTone === "crit" ? "Almost full" : segments ? "Hover for parts" : "Used",
    ratio: diskRatio,
    tone: diskUsed != null ? diskTone : null,
    history: null,
    tick: mac && diskLimit && diskLimit > CLOUD_MAC_DRIVE_FAST_WAKE_GB
      ? { at: CLOUD_MAC_DRIVE_FAST_WAKE_GB / diskLimit, label: `Over ${CLOUD_MAC_DRIVE_FAST_WAKE_GB} GB can make the Mac slower to start` }
      : null,
    segments,
    title: diskUsed != null && diskLimit
      ? `${mac ? "Drive" : "Disk"} ${gbNumber(diskUsed)} GB used of ${gbNumber(diskLimit)} GB`
      : `${mac ? "Drive" : "Disk"}: not measured yet`,
  };
  return [cpuGauge, memGauge, diskGauge];
}

/**
 * What uses the disk, as shares of the whole disk (the rest is free). The
 * breakdown is measured at the idle step, the used figure more often: the
 * parts keep their proportions and fill exactly the used share, so the bar
 * never disagrees with the number beside it.
 */
export function diskSegmentsOf(usage: CloudDiskUsage, limitGb: number, usedGb: number | null = null): DiskSegment[] {
  const whole = Math.max(limitGb, 0.001);
  const parts = usage.items.filter((item) => item.gb > 0);
  const measured = parts.reduce((total, item) => total + item.gb, 0) || 0.001;
  const filled = Math.min(1, (usedGb ?? usage.totalGb) / whole);
  return parts.map((item) => ({ kind: item.kind, label: item.label, gb: item.gb, share: (item.gb / measured) * filled, clearable: item.clearable }));
}

/** The caches a person can clear from the card, in GB. */
export function clearableGbOf(usage: CloudDiskUsage | null | undefined): number {
  return (usage?.items ?? []).filter((item) => item.clearable).reduce((total, item) => total + item.gb, 0);
}

/**
 * This run's credits, ticking with the clock: the server's accrual
 * (`runCost`) moved on at its rate since it was computed. An older server
 * sends none: then an estimate from when it woke at the price now.
 */
export function cloudRunCostMilli(input: {
  status: CloudComputerLiveStatus | null;
  awakeSince: number | null;
  rateMilliPerHour: number | null;
  now: number;
}): { milli: number; estimated: boolean } | null {
  const run = input.status?.runCost ?? null;
  if (run) {
    const since = Math.max(0, input.now - run.computedAt);
    return { milli: Math.max(0, run.accruedMilli + (run.rateMilliPerHour * since) / 3_600_000), estimated: run.estimated };
  }
  if (input.awakeSince != null && input.rateMilliPerHour != null && input.awakeSince <= input.now) {
    return { milli: (input.rateMilliPerHour * (input.now - input.awakeSince)) / 3_600_000, estimated: true };
  }
  return null;
}

/** "~9.6 credits this run": one decimal under 100, whole above. */
export function runCostText(milli: number, words: CloudUnitWords): string {
  const credits = (words.milli(milli).match(/^[\d.,]+/)?.[0] ?? "0");
  return `~${credits} credits this run`;
}

/** "32 credits/hr", "4 credits/min", "Free right now". */
export function rateShortText(rateMilliPerHour: number, words: CloudUnitWords, unit: "hour" | "minute"): string {
  if (rateMilliPerHour <= 0) return "Free right now";
  const milli = unit === "minute" ? rateMilliPerHour / 60 : rateMilliPerHour;
  return creditsPerText(cloudRateNumber(milli, words), unit === "minute" ? "min" : "hr");
}

/** "1 credit/min", "2.5 credits/hr": a rate number with its unit. */
export function creditsPerText(rate: string, unit: "min" | "hr"): string {
  return `${rate} ${rate === "1" ? "credit" : "credits"}/${unit}`;
}

/** "~438h left at this rate", "~40 min left at this rate", or null with nothing to burn. */
export function runwayText(leftMilli: number, rateMilliPerHour: number | null): string | null {
  if (rateMilliPerHour == null || rateMilliPerHour <= 0) return null;
  const hours = Math.max(0, leftMilli) / rateMilliPerHour;
  if (hours < 1) return `~${Math.max(1, Math.round(hours * 60))} min left at this rate`;
  if (hours >= 10_000) return "10,000+ h left at this rate";
  return `~${Math.round(hours).toLocaleString()}h left at this rate`;
}

/** The account's credits as the bento shows them. */
export function creditsBentoOf(account: CloudAccountState | null, words: CloudUnitWords): {
  leftText: string;
  usedText: string;
  ratio: number;
  tone: CardTone;
  periodText: string;
  leftMilli: number;
} | null {
  if (!account) return null;
  const left = cloudHoursLeftMilli(account);
  const included = Math.max(1, account.hours.includedMilli);
  const ratio = Math.max(0, Math.min(1, left / included));
  const end = formatCloudDate(account.billing.periodEnd);
  return {
    leftText: `${words.milli(left)} left`,
    usedText: `${words.milli(account.hours.usedMilli)} this period`,
    ratio,
    tone: ratio <= 0.1 ? "crit" : ratio <= 0.25 ? "warn" : null,
    periodText: `${account.plan === "paid" ? "Renews" : "Resets"} ${end}`,
    leftMilli: left,
  };
}

/** "Up 18m · 1 agent", "Up 3h 5m · idle". */
export function uptimeLine(input: { awakeSince: number | null; now: number; agents: number | null; busy: boolean | null }): string | null {
  const parts = [
    input.awakeSince != null && input.awakeSince <= input.now ? `Up ${formatUptime(input.now - input.awakeSince)}` : null,
    input.agents != null && input.agents > 0 ? (input.agents === 1 ? "1 agent" : `${input.agents} agents`) : input.busy ? "In use" : input.busy === false ? "Idle" : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** "Idle stop in 8m", "Idle stop soon". */
export function idleStopText(sleepsAt: number | null | undefined, now: number, mac: boolean): string | null {
  if (sleepsAt == null) return null;
  const ms = sleepsAt - now;
  if (ms <= 30_000) return mac ? "Stopping soon (idle)" : "Going to sleep soon (idle)";
  return `Idle ${mac ? "stop" : "sleep"} in ${formatUptime(ms)}`;
}

/**
 * The header pill's state word: Linux "Awake · Asleep · Waking…", a Mac
 * "On · Starting… · Stopped". Never bare; the pill puts the OS before it.
 */
export function cloudPillStateWord(input: { os: "linux" | "mac"; power: CloudLanePower; macPhase?: CloudMacPhase | null; updating?: boolean; unavailable?: boolean }): string {
  const { os, power, macPhase } = input;
  if (input.unavailable && power === "trouble") return "Unavailable";
  if (power === "waking" && input.updating) return "Updating…";
  if (os === "mac") {
    switch (power) {
      case "awake":
        return "On";
      case "waking":
        return macPhase === "queued" ? "In line…" : "Starting…";
      case "stopping":
        return "Saving drive…";
      case "asleep":
        return "Stopped";
      default:
        return macPhase === "drive_lost" ? "Drive lost" : macPhase === "start_failed" ? "Couldn't start" : "Needs a look";
    }
  }
  switch (power) {
    case "awake":
      return "Awake";
    case "waking":
      return "Waking…";
    case "stopping":
      return "Going to sleep…";
    case "asleep":
      return "Asleep";
    default:
      return "Needs a look";
  }
}

/** A Mac's place on its lifecycle rail (Queue → Booting → On → Drive vaulted), or null off the rail. */
export const MAC_RAIL_STEPS = ["Queue", "Booting", "On", "Drive vaulted"] as const;
export function macRailIndex(phase: CloudMacPhase | null | undefined, power: CloudLanePower): { index: number; done: boolean } | null {
  if (phase === "queued") return { index: 0, done: false };
  if (phase === "starting" || power === "waking") return { index: 1, done: false };
  if (phase === "stopping" || power === "stopping") return { index: 3, done: false };
  return null;
}

/** The full-price work kinds, in a person's words. */
export const FULL_PRICE_WORK_WORDS: Record<string, string> = {
  cli_session: "CLI session",
  automation: "Automation",
  outside_agent: "Outside agent",
};

/** The Cloud iPhone's abilities as short matrix labels (capability-first, no provider names). */
export const PHONE_ABILITY_LABELS: Record<CloudPhoneAbility, string> = {
  tests: "XCTest",
  perf: "Live App Perf",
  uninstall: "Uninstall",
  storekit: "StoreKit",
  locale: "Locale",
  timezone: "Time zone",
  statusBar: "Status Bar",
  launchEnv: "Launch env",
  shake: "Shake",
  orientation: "Rotate",
  pinch: "Pinch",
  foldBook: "Book Fold",
};
/** The order the iPhone card names abilities in its one-line row. */
export const PHONE_ABILITY_ORDER: readonly CloudPhoneAbility[] = ["tests", "storekit", "perf", "locale", "timezone", "statusBar", "orientation", "shake", "pinch", "foldBook", "launchEnv", "uninstall"];

/** "XCTest · StoreKit · +4": the first abilities by order, the rest counted. */
export function phoneAbilityLine(abilities: readonly CloudPhoneAbility[] | null | undefined, shown = 2): string | null {
  if (!abilities?.length) return null;
  const ordered = PHONE_ABILITY_ORDER.filter((ability) => abilities.includes(ability));
  const head = ordered.slice(0, shown).map((ability) => PHONE_ABILITY_LABELS[ability]);
  const rest = ordered.length - head.length;
  return [...head, rest > 0 ? `+${rest}` : null].filter(Boolean).join(" · ");
}

/** "14m", "1h 05m": a phone session's span. */
export function spanText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** "8m 42s", "42s": an idle countdown. */
export function countdownText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

/**
 * The copyable diagnostics block: what support needs to read a machine at a
 * glance (no secrets: ids, specs, region, image, uptime, the live numbers).
 */
export function machineDiagnosticsText(input: {
  os: "linux" | "mac";
  identity: string;
  stateWord: string;
  laneName: string;
  box: CloudLaneMachine | null;
  instanceId: string;
  gauges: readonly TelemetryGauge[];
  uptime: string | null;
  runCost: string | null;
  rate: string | null;
  now: number;
}): string {
  const { box } = input;
  const update = box?.update ?? null;
  const lines = [
    `DAEX Cloud ${input.os === "mac" ? "Mac" : "Linux"} computer`,
    `Lane: ${input.laneName}`,
    `Machine: ${input.identity}`,
    `State: ${input.stateWord}${input.uptime ? ` · ${input.uptime}` : ""}`,
    box?.region ? `Region: ${box.region}` : null,
    box?.type ? `Kind: ${input.os === "mac" ? "Mac" : box.type}` : null,
    update ? `Image: ${update.channel} · ${update.image ?? "unknown"}${update.auto ? " · Auto" : ""}` : null,
    ...input.gauges.map((gauge) => `${gauge.label}: ${gauge.value ?? "—"} (${gauge.sub})`),
    input.rate ? `Rate: ${input.rate}` : null,
    input.runCost ? `This run: ${input.runCost}` : null,
    box?.createdAtMs ? `Created: ${new Date(box.createdAtMs).toISOString()}` : null,
    box?.lastActiveAtMs ? `Last active: ${formatAgo(box.lastActiveAtMs, input.now)}` : null,
    `Instance ID: ${input.instanceId}`,
    box?.machineKey ? `Machine key: ${box.machineKey}` : null,
    `Copied: ${new Date(input.now).toISOString()}`,
  ];
  return lines.filter(Boolean).join("\n");
}
