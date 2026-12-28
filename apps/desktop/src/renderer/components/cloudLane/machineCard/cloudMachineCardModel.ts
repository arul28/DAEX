import type { CloudAccountState, CloudComputerStatus, CloudComputerVerdicts, CloudDiskUsage, CloudDiskUsageKind, CloudPrice } from "../../../../shared/adeCloud";
import { cloudHoursLeftMilli, formatCloudDate } from "../../../../shared/adeCloud";
import { cloudComputerRestartOf, type CloudComputerRestart } from "../../../../shared/cloudComputerChange";
import type { CloudLaneMachine } from "../../../../shared/cloudLaneLaunch";
import { cloudRateNumber, type CloudAdsView } from "../../../../shared/cloudAdPriceWords";
import type { CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { CLOUD_COMPUTER_SIGNED_OUT_LABEL, CLOUD_COMPUTER_UNAVAILABLE_LABEL, CLOUD_MAC_DRIVE_FAST_WAKE_GB, type CloudMacPhase } from "../../../../shared/cloudMac";
import type { CloudPhoneAbility } from "../../../../shared/cloudPhone";
import { BRAND } from "../../../../shared/brand";
import { formatAgo, formatDurationMs } from "../../../lib/format";
import { cloudLanePowerText, formatUptime, type CloudLanePower } from "../cloudLaneStatus";

/**
 * The Dusk machine card's words and numbers, pure: every clock is a `now`
 * the caller passes. Every number it returns carries its label ("Up 18m",
 * "32 credits/hr", "~9.6 credits this run"), so no surface floats a bare
 * figure. The live telemetry fields come from the status read
 * (`GET .../status`); an older server leaves them out, and every reader here
 * treats them as optional.
 */

type Pressure = NonNullable<CloudComputerVerdicts["overall"]>;

export type CardTone = "ok" | "warn" | "crit" | null;

const GB = 1024 ** 3;
/** "6.1", "16", "0.4": a GB figure without its unit. */
export const gbNumber = (gb: number) => (gb >= 10 ? String(Math.round(gb)) : String(Math.round(gb * 10) / 10));

const toneOfRatio = (ratio: number | null): CardTone => (ratio == null ? null : ratio >= 0.92 ? "crit" : ratio >= 0.78 ? "warn" : null);
/** A provider verdict as the card's tone. */
export const toneOfPressure = (pressure: Pressure | null | undefined): CardTone =>
  pressure === "critical" ? "crit" : pressure === "pressure" ? "warn" : pressure === "healthy" ? "ok" : null;
/** The worse of two tones (a verdict wins over a ratio only when it says more). */
const worse = (a: CardTone, b: CardTone): CardTone => {
  const rank = (tone: CardTone) => (tone === "crit" ? 3 : tone === "warn" ? 2 : tone === "ok" ? 1 : 0);
  return rank(a) >= rank(b) ? a : b;
};

const PRESSURE_WORDS: Record<Pressure, string> = { healthy: "Healthy", pressure: "Pressure", critical: "Critical" };
/** "Healthy", "Pressure", "Critical", or null with no verdict. */
export const pressureText = (pressure: Pressure | null | undefined): string | null => (pressure ? PRESSURE_WORDS[pressure] : null);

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
  /** The CPU's last hour, oldest first, for its sparkline (the other tiles draw a bar). */
  history: number[] | null;
  /** A Mac drive's slow-wake mark, as a share of the drive. */
  tick: { at: number; label: string } | null;
  segments: DiskSegment[] | null;
  /** A full sentence for the tile's tooltip and screen readers. */
  title: string;
};

type GaugeInput = { status: CloudComputerStatus | null; box: CloudLaneMachine | null; mac: boolean; awake: boolean; now: number };

/** CPU: this run's reading, with its last hour as a sparkline. A Mac's cores are real Apple silicon cores, a Linux box's virtual. */
function cpuGauge({ status, box, mac, awake }: GaugeInput): TelemetryGauge {
  const cpu = awake ? status?.cpu ?? null : null;
  const cores = cpu?.cores ?? box?.resources?.cpu ?? null;
  const coreText = cores != null ? `${cores} ${mac ? "CPU" : "vCPU"}` : null;
  const percent = cpu ? Math.max(0, Math.min(100, cpu.percent)) : null;
  const history = cpu?.history && cpu.history.length > 1 ? cpu.history.map((sample) => sample.value) : null;
  if (percent == null) {
    const state = awake ? "not reported yet" : "asleep";
    return {
      key: "cpu", label: "CPU", value: null, ratio: null, tone: null, history: null, tick: null, segments: null,
      sub: state[0]!.toUpperCase() + state.slice(1),
      title: "CPU: no reading from this run yet",
    };
  }
  return {
    key: "cpu",
    label: "CPU",
    value: `${Math.round(percent)}%`,
    sub: history ? "Last hour" : "Now",
    ratio: percent / 100,
    tone: worse(toneOfPressure(status?.verdicts?.cpu), toneOfRatio(percent / 100)),
    history,
    tick: null,
    segments: null,
    title: `CPU ${Math.round(percent)}% busy${coreText ? ` across ${coreText}` : ""}`,
  };
}

/** Memory: this run's use as a bar, else the provider's verdict alone. */
function memoryGauge({ status, box, awake }: GaugeInput): TelemetryGauge {
  const memory = awake ? status?.memoryUsage ?? null : null;
  const limitGb = memory?.limitBytes ? memory.limitBytes / GB : box?.resources?.memoryGb ?? null;
  const usedGb = memory ? memory.usedBytes / GB : null;
  const ratio = usedGb != null && limitGb ? Math.min(1, usedGb / limitGb) : null;
  const verdict = awake ? status?.verdicts?.memory ?? status?.memory ?? null : null;
  const outOfMemory = awake && status?.outOfMemory === true;
  const tone = outOfMemory ? "crit" : worse(toneOfPressure(verdict), toneOfRatio(ratio));
  const restingSub = awake ? "Not reported yet" : limitGb ? `${gbNumber(limitGb)} GB · asleep` : "Asleep";
  return {
    key: "memory",
    label: "Memory",
    value: usedGb == null ? null : limitGb ? `${gbNumber(usedGb)} / ${gbNumber(limitGb)} GB` : `${gbNumber(usedGb)} GB`,
    sub: outOfMemory ? "Ran out of memory" : pressureText(verdict) ?? restingSub,
    ratio,
    tone: usedGb != null || verdict ? tone : null,
    history: null,
    tick: null,
    segments: null,
    title: usedGb != null ? `Memory ${gbNumber(usedGb)} GB used${limitGb ? ` of ${gbNumber(limitGb)} GB` : ""}` : "Memory: no reading from this run yet",
  };
}

/** A gauge for a disk or drive, from its used and whole size. */
function storageGauge(input: { label: "Disk" | "Drive"; usedGb: number | null; limitGb: number | null; verdict: CardTone; sub: (tone: CardTone) => string; segments: DiskSegment[] | null; tick: TelemetryGauge["tick"] }): TelemetryGauge {
  const { label, usedGb, limitGb } = input;
  const ratio = usedGb != null && limitGb ? Math.min(1, usedGb / limitGb) : null;
  const tone = worse(input.verdict, toneOfRatio(ratio));
  const measured = usedGb != null && limitGb != null;
  return {
    key: "disk",
    label,
    value: measured ? `${gbNumber(Math.min(usedGb, limitGb))} / ${gbNumber(limitGb)} GB` : null,
    sub: usedGb == null ? "Not measured yet" : input.sub(tone),
    ratio,
    tone: usedGb != null ? tone : null,
    history: null,
    tick: input.tick,
    segments: input.segments,
    title: measured ? `${label} ${gbNumber(usedGb)} GB used of ${gbNumber(limitGb)} GB` : `${label}: not measured yet`,
  };
}

/** A Linux disk: the status read's measure, else the list's, with what uses it as segments. */
function linuxDiskGauge({ status, box, awake }: GaugeInput): TelemetryGauge {
  const limitGb = box?.resources?.diskGb ?? (status?.disk?.limitBytes != null ? status.disk.limitBytes / GB : null);
  const usedGb = status?.disk ? status.disk.usedBytes / GB : box?.diskUsage?.totalGb ?? null;
  const segments = box?.diskUsage && limitGb ? diskSegmentsOf(box.diskUsage, limitGb, usedGb) : null;
  return storageGauge({
    label: "Disk",
    usedGb,
    limitGb,
    verdict: awake ? toneOfPressure(status?.verdicts?.disk) : null,
    // The account names the new size from the moment it was accepted: the disk has it only after this restart.
    sub: (tone) => (cloudComputerRestartOf(box) === "size_change" ? "After this restart" : tone === "crit" ? "Almost full" : usedGb != null && limitGb ? `${gbNumber(Math.max(0, limitGb - usedGb))} GB free` : "Used"),
    segments,
    tick: null,
  });
}

/** A Mac's drive: this run's measure while it runs, else as its last stop saved it, with the slow-wake mark. */
function macDriveGauge({ status, box, awake, now }: GaugeInput): TelemetryGauge {
  const drive = box?.mac?.drive ?? null;
  const live = awake
    ? status?.disk?.limitBytes ? { used: status.disk.usedBytes / GB, total: status.disk.limitBytes / GB } : drive?.live ? { used: drive.live.usedBytes / GB, total: drive.live.totalBytes / GB } : null
    : null;
  const limitGb = live?.total ?? drive?.sizeGb ?? box?.resources?.diskGb ?? null;
  const saved = !live && drive?.savedAt ? `saved ${formatAgo(drive.savedAt, now)}` : null;
  return storageGauge({
    label: "Drive",
    usedGb: live?.used ?? drive?.usedGb ?? null,
    limitGb,
    verdict: awake ? toneOfPressure(status?.verdicts?.disk) : null,
    sub: () => (live ? "Attached to Mac" : saved ? `Vaulted · ${saved}` : "Vaulted"),
    segments: null,
    tick: limitGb && limitGb > CLOUD_MAC_DRIVE_FAST_WAKE_GB
      ? { at: CLOUD_MAC_DRIVE_FAST_WAKE_GB / limitGb, label: `Over ${CLOUD_MAC_DRIVE_FAST_WAKE_GB} GB can make the Mac slower to start` }
      : null,
  });
}

/** The 3-up live strip: CPU, memory, and the disk (a Mac's drive). Reads the status first (this run), then the account's list. */
export function cloudTelemetryGauges(input: GaugeInput): TelemetryGauge[] {
  return [cpuGauge(input), memoryGauge(input), input.mac ? macDriveGauge(input) : linuxDiskGauge(input)];
}

/**
 * What uses the disk, as shares of the whole disk (the rest is free). The
 * breakdown is measured at the idle step, the used figure more often: the
 * parts keep their proportions and fill exactly the used share, so the bar
 * never disagrees with the number beside it.
 */
function diskSegmentsOf(usage: CloudDiskUsage, limitGb: number, usedGb: number | null): DiskSegment[] {
  const whole = Math.max(limitGb, 0.001);
  const parts = usage.items.filter((item) => item.gb > 0);
  const measured = parts.reduce((total, item) => total + item.gb, 0) || 0.001;
  const filled = Math.min(1, (usedGb ?? usage.totalGb) / whole);
  return parts.map((item) => ({ kind: item.kind, label: item.label, gb: item.gb, share: (item.gb / measured) * filled, clearable: item.clearable }));
}

/** The caches a person can clear from the card, in GB (package, build and Docker build caches). */
export function clearableGbOf(usage: CloudDiskUsage | null | undefined): number {
  return (usage?.items ?? []).filter((item) => item.clearable).reduce((total, item) => total + item.gb, 0);
}

/**
 * This run's credits, ticking with the clock: the server's accrual
 * (`runCost`) moved on at its rate since it was computed. An older server
 * sends none: then an estimate from when it woke at the price now.
 */
export function cloudRunCostMilli(input: {
  status: CloudComputerStatus | null;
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

/** "~9.6 credits", "~1 credit": a run's cost so far, to the hundredth (`words.count`), never floored to zero. */
export function runCostWords(milli: number, words: CloudUnitWords): string {
  return `~${words.count(Math.max(0, milli) / 1000)}`;
}

/** "32 credits/hr", "1 credit/min", "Free right now": a rate in its unit (`milliPerUnit` already per hour or per minute). */
export function ratePerText(milliPerUnit: number, words: CloudUnitWords, unit: "hr" | "min"): string {
  return milliPerUnit <= 0 ? "Free right now" : `${words.count(milliPerUnit / 1000)}/${unit}`;
}

/** The cost row's rate: the price now in its unit, the other price struck when ads make two, why, and whether the lower one applies. */
export type CloudRateModel = { rate: string; struck: string | null; note: string | null; reduced: boolean };
export function cloudRateOf(
  price: Pick<CloudPrice, "now" | "rateMilli" | "otherRateMilli">,
  view: CloudAdsView | null,
  words: CloudUnitWords,
  unit: "hr" | "min",
  note: string | null,
): CloudRateModel {
  const two = view?.available === true && price.rateMilli !== price.otherRateMilli;
  return {
    rate: ratePerText(price.rateMilli, words, unit),
    struck: two && price.otherRateMilli > price.rateMilli ? cloudRateNumber(price.otherRateMilli, words) : null,
    note,
    reduced: two && price.now === "ad",
  };
}

/** How long the credits last at this rate: "~438h", "~40 min", "10,000+ h", or null with nothing to burn. */
export function runwayText(leftMilli: number, rateMilliPerHour: number | null): string | null {
  if (rateMilliPerHour == null || rateMilliPerHour <= 0) return null;
  const hours = Math.max(0, leftMilli) / rateMilliPerHour;
  if (hours < 1) return `~${Math.max(1, Math.round(hours * 60))} min`;
  if (hours >= 10_000) return "10,000+ h";
  return `~${Math.round(hours).toLocaleString()}h`;
}

/** The account's credits for the cost row: the balance, its share left, and when it renews. */
export function cloudCreditsOf(account: CloudAccountState | null, words: CloudUnitWords): {
  left: string;
  ratio: number;
  tone: CardTone;
  periodText: string;
  leftMilli: number;
} | null {
  if (!account) return null;
  const leftMilli = cloudHoursLeftMilli(account);
  const ratio = Math.max(0, Math.min(1, leftMilli / Math.max(1, account.hours.includedMilli)));
  return {
    left: words.milli(leftMilli),
    ratio,
    tone: ratio <= 0.1 ? "crit" : ratio <= 0.25 ? "warn" : null,
    periodText: `${account.plan === "paid" ? "Renews" : "Resets"} ${formatCloudDate(account.billing.periodEnd)}`,
    leftMilli,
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

/** "Idle sleep in 8m", "Idle stop soon". */
export function idleStopText(sleepsAt: number | null | undefined, now: number, mac: boolean): string | null {
  if (sleepsAt == null) return null;
  const ms = sleepsAt - now;
  if (ms <= 30_000) return mac ? "Stopping soon (idle)" : "Going to sleep soon (idle)";
  return `Idle ${mac ? "stop" : "sleep"} in ${formatUptime(ms)}`;
}

/** "8m 42s", "42s": an idle countdown, never below a second. */
export const countdownText = (ms: number): string => formatDurationMs(Math.max(1_000, ms));

/**
 * The state word on the pill and the card: the same words as the lane's
 * power everywhere (`cloudLanePowerText`), "…" while it moves. Linux "Awake ·
 * Asleep · Waking…", a Mac "On · Starting… · Stopped".
 */
export function cloudPillStateWord(input: { os: "linux" | "mac"; power: CloudLanePower; macPhase?: CloudMacPhase | null; restart?: CloudComputerRestart | null; unavailable?: boolean; signedOut?: boolean; deleting?: boolean }): string {
  if (input.deleting) return "Deleting…";
  if (input.unavailable && input.power === "trouble") return CLOUD_COMPUTER_UNAVAILABLE_LABEL;
  if (input.signedOut && input.power !== "stopping" && !(input.restart && input.power === "waking")) return input.power === "waking" ? "Signing in…" : CLOUD_COMPUTER_SIGNED_OUT_LABEL;
  // A Mac's words need a phase; one the list hasn't read yet still reads as a Mac.
  const phase = input.os === "mac" ? input.macPhase ?? "stopped" : null;
  const word = cloudLanePowerText(input.power, phase, input.restart);
  return input.power === "waking" || input.power === "stopping" ? `${word}…` : word;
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
  cli_session: "Agent in plain shell",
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
  tunnel: "Reverse Tunnel",
  network: "Network",
  a11yAudit: "A11y Audit",
  a11ySettings: "A11y Settings",
  deviceState: "Device State",
};
/** The order the iPhone card names abilities in its one-line row. */
export const PHONE_ABILITY_ORDER: readonly CloudPhoneAbility[] = ["tests", "storekit", "perf", "network", "a11yAudit", "a11ySettings", "deviceState", "locale", "timezone", "statusBar", "orientation", "shake", "pinch", "foldBook", "launchEnv", "uninstall", "tunnel"];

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
    `${BRAND.CLOUD_NAME} ${input.os === "mac" ? "Mac" : "Linux"} computer`,
    // A scout's or a chat's own computer has no lane.
    `${box && !box.lane ? "For" : "Lane"}: ${input.laneName}`,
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
