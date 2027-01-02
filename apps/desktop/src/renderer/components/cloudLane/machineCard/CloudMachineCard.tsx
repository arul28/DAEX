import { useEffect, useState } from "react";
import { ArrowSquareOut, ArrowsOutLineVertical, Broom, CheckCircle, Clock, Cloud, Cpu, Desktop, Moon, Package, SunHorizon, Trash, Warning, WarningOctagon } from "@phosphor-icons/react";
import {
  cloudCatalogOf,
  describeCloudSleepPolicy,
  formatCloudDate,
  idleCleanupWhen,
  type CloudAccountState,
  type CloudComputerStatus,
  type CloudIdleCleanupEntry,
} from "../../../../shared/adeCloud";
import type { CloudComputerRestart } from "../../../../shared/cloudComputerChange";
import type { CloudLaneMachine } from "../../../../shared/cloudLaneLaunch";
import { cloudAdsViewOf, cloudComputerPriceOf } from "../../../../shared/cloudAdPriceWords";
import { cloudUnitWords, type CloudUnitWords } from "../../../../shared/cloudUnitWords";
import { CLOUD_COMPUTER_SIGN_IN_LABEL, CLOUD_MAC_NAME, CLOUD_MAC_START_WORDS, cloudMacOfferOf, cloudMacPricePerMinute, type CloudMacPhase } from "../../../../shared/cloudMac";
import { cloudAllSizes, cloudSizeShortLabel, cloudTierOfMachine } from "../../../../shared/cloudTiers";
import { BRAND } from "../../../../shared/brand";
import { formatAgo } from "../../../lib/format";
import { copyTextToClipboard } from "../../../lib/launchPromptClipboard";
import { showToast } from "../../app/toast/toastStore";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { useCloudMachines } from "../../remoteTargets/useCloudMachines";
import { useCloudComputerStatus, useOpenOnlyLivePoll } from "../useCloudComputerStatus";
import { CloudSizeIcon } from "../../remoteTargets/cloudBrand";
import type { CloudLanePower, CloudLaneStatusLine, CloudLaneStatusModel } from "../cloudLaneStatus";
import { formatUptime } from "../cloudLaneStatus";
import { heldIdleEntry, heldIdleSentences } from "../cloudIdleHeld";
import {
  clearableGbOf,
  cloudPillStateWord,
  cloudRunCostMilli,
  cloudTelemetryGauges,
  cloudCreditsOf,
  FULL_PRICE_WORK_WORDS,
  gbNumber,
  idleStopText,
  MAC_RAIL_STEPS,
  machineDiagnosticsText,
  macRailIndex,
  pressureText,
  cloudRateOf,
  runCostWords,
  runwayText,
  toneOfPressure,
  uptimeLine,
  type DiskSegment,
  type CloudRateModel,
  type TelemetryGauge,
} from "./cloudMachineCardModel";
import {
  ActionDock,
  AlertBanner,
  CardButton,
  CardFooter,
  CopyValue,
  DiskLegend,
  DuskHeader,
  HairlineRow,
  Inspector,
  InspectorGroup,
  StatGrid,
  TelemetryStrip,
  type StatTile,
} from "./CloudMachineCardParts";
import { AppleGlyph, LinuxGlyph } from "./CloudOsBadge";

/**
 * The Dusk Cloud Machine card for a DAEX Cloud Linux computer or Mac: the
 * header pill's popover (`CloudLaneHeaderButton`), and its hero (header and
 * live strip) in Manage lane's Computer tab and Settings › DAEX Cloud. Every
 * fact comes from reads the caller already holds (the lane index, the
 * account, the list read and the status read); nothing here reads or wakes.
 */

/** What the card knows about one machine. */
export type CloudMachineFacts = {
  instanceId: string;
  os: "linux" | "mac";
  power: CloudLanePower;
  macPhase: CloudMacPhase | null;
  laneName: string;
  box: CloudLaneMachine | null;
  status: CloudComputerStatus | null;
  account: CloudAccountState | null;
  restart?: CloudComputerRestart | null;
  unavailable?: boolean;
  signedOut?: boolean;
  /** Its deletion is under way: it reads "Deleting…" and is never read live. */
  deleting?: boolean;
};

/** The state word every part of the card shares. */
function stateWordOf(facts: CloudMachineFacts): string {
  return cloudPillStateWord({ os: facts.os, power: facts.power, macPhase: facts.macPhase, restart: facts.restart, unavailable: facts.unavailable, signedOut: facts.signedOut, deleting: facts.deleting });
}

/** "X-Large Linux" / "DAEX Cloud Mac", its specs, and the size icon's tier. */
function cloudMachineIdentity(facts: CloudMachineFacts) {
  const { box, account } = facts;
  if (facts.os === "mac") {
    const offer = cloudMacOfferOf(account);
    const cpu = box?.resources?.cpu ?? offer?.cpu ?? null;
    const memory = box?.resources?.memoryGb ?? offer?.memoryGb ?? null;
    return { title: CLOUD_MAC_NAME, specs: [cpu != null ? `${cpu} CPU` : null, memory != null ? `${memory} GB` : null, "Apple silicon"].filter(Boolean).join(" · "), tier: null };
  }
  const tier = box?.resources ? cloudTierOfMachine(box, cloudAllSizes(cloudCatalogOf(account))) : null;
  const cpu = box?.resources?.cpu ?? null;
  const memory = box?.resources?.memoryGb ?? null;
  return {
    title: tier ? `${cloudSizeShortLabel(tier)} Linux` : `${BRAND.CLOUD_NAME} Linux`,
    specs: [cpu != null ? `${cpu} vCPU` : null, memory != null ? `${memory} GB RAM` : null].filter(Boolean).join(" · "),
    tier,
  };
}

/** The card's header and live strip: the shared hero of every surface. `diskParts`: the legend of what uses the disk (a surface that shows its own breakdown leaves it out). */
function CloudMachineHero({
  facts,
  now,
  onRefresh,
  refreshing,
  diskParts = true,
  onClearCaches = null,
}: {
  facts: CloudMachineFacts;
  now: number;
  onRefresh?: () => void;
  refreshing?: boolean;
  diskParts?: boolean;
  /** Clear caches, on the clearable part of the disk's legend. */
  onClearCaches?: (() => void) | null;
}) {
  const identity = cloudMachineIdentity(facts);
  const awake = facts.power === "awake";
  const gauges = cloudTelemetryGauges({ status: facts.status, box: facts.box, mac: facts.os === "mac", awake, now });
  const activity = awake ? facts.status?.activity ?? null : null;
  const awakeSince = awake ? facts.status?.awakeSince ?? facts.box?.awakeSinceMs ?? null : null;
  const run = awake
    ? uptimeLine({ awakeSince, now, agents: activity?.runningAgents ?? null, busy: activity?.busy ?? null })
    : facts.box?.lastActiveAtMs ? `Last active ${formatAgo(facts.box.lastActiveAtMs, now)}` : null;
  const stateWord = stateWordOf(facts);
  return (
    <>
      <DuskHeader
        variant={facts.os}
        resting={facts.power === "asleep"}
        badge={facts.os === "mac" ? <AppleGlyph size={17} /> : <LinuxGlyph size={24} />}
        title={identity.title}
        specs={identity.tier ? (
          <span className="adecm-head-spec">
            <CloudSizeIcon tier={identity.tier.id} size={12} />
            {identity.specs}
          </span>
        ) : identity.specs || null}
        lane={facts.laneName}
        run={run}
        runLamps={activity?.runningAgents ?? 0}
        stateWord={stateWord}
        stateTone={facts.power}
        onRefresh={onRefresh}
        refreshing={refreshing}
      />
      <CloudMachineStrip facts={facts} gauges={gauges} now={now} diskParts={diskParts} onClearCaches={onClearCaches} />
    </>
  );
}

/** A disk part's short name, so four parts fit one even row. */
const DISK_PART_SHORT: Partial<Record<DiskSegment["kind"], string>> = { repository: "Repo", dependencies: "Deps", caches: "Caches" };
const diskPartName = (part: DiskSegment) => DISK_PART_SHORT[part.kind] ?? part.label;

/** The 3-up strip, and under it what uses the disk: one even column per part, Clear on the caches. */
function CloudMachineStrip({ facts, gauges, now, diskParts, onClearCaches }: { facts: CloudMachineFacts; gauges: TelemetryGauge[]; now: number; diskParts: boolean; onClearCaches: (() => void) | null }) {
  const disk = gauges.find((gauge) => gauge.key === "disk");
  const segments = diskParts ? disk?.segments ?? [] : [];
  const parts = segments.slice(0, 4);
  // Clear lives on the caches' column: when bigger parts push every clearable part past the fourth, the largest takes the last column.
  if (onClearCaches && parts.length === 4 && !parts.some((part) => part.clearable)) {
    const biggestClearable = segments.filter((part) => part.clearable).sort((a, b) => b.gb - a.gb)[0];
    if (biggestClearable) parts[3] = biggestClearable;
  }
  const clearable = segments.filter((part) => part.clearable).reduce((total, part) => total + part.gb, 0);
  return (
    <div className="adecm-body-block adecm-strip-block">
      <TelemetryStrip gauges={gauges} />
      <DiskLegend
        parts={parts}
        nameOf={diskPartName}
        onClear={onClearCaches}
        clearTitle={`Delete ${gbNumber(clearable)} GB of package and build caches`}
      />
      {facts.os === "mac" && facts.power === "asleep" && facts.box?.mac?.drive ? (
        <HairlineRow parts={[macVaultLine(facts.box.mac.drive, now)]} />
      ) : null}
    </div>
  );
}

/** "Drive vaulted (7.4 / 20 GB saved · 2h ago)". */
function macVaultLine(drive: NonNullable<CloudLaneMachine["mac"]>["drive"], now: number): string {
  if (drive.usedGb == null) return `Drive vaulted (${drive.sizeGb} GB drive)`;
  return `Drive vaulted (${gbNumber(drive.usedGb)} / ${drive.sizeGb} GB saved${drive.savedAt ? ` · ${formatAgo(drive.savedAt, now)}` : ""})`;
}

/**
 * A clock for a mounted card's live figures, so only they re-render: every
 * `ms` while the window is visible. Hidden, the timer stops (no wake-ups);
 * back on screen, it moves on at once.
 */
export function useCardClock(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    let timer: number | null = null;
    const start = () => {
      if (timer == null && !document.hidden) timer = window.setInterval(() => setNow(Date.now()), ms);
    };
    const stop = () => {
      if (timer != null) window.clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => {
      if (document.hidden) return stop();
      setNow(Date.now());
      start();
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ms]);
  return now;
}

/** "~9.6 credits": this run, ticking gently (5s) while the card is open and the machine is on. */
function TickingRunCost({ status, awakeSince, rateMilliPerHour, words }: { status: CloudComputerStatus | null; awakeSince: number | null; rateMilliPerHour: number | null; words: CloudUnitWords }) {
  const now = useCardClock(5_000);
  const cost = cloudRunCostMilli({ status, awakeSince, rateMilliPerHour, now });
  return <>{cost ? runCostWords(cost.milli, words) : "—"}</>;
}

/** The popover's handlers: every action the caller can take on this machine. Absent: not offered. */
export type CloudMachineCardActions = {
  onWake?: () => void;
  /** A computer that lost its DAEX sign-in: it signs in again (and wakes first). */
  onSignIn?: () => void;
  onSleep?: () => void;
  onResize?: () => void;
  onKeep?: () => void;
  onDeleteAnyway?: () => void;
  onDeleteLane?: () => void;
  /** Override for the footer delete button label (defaults to "Delete lane"). */
  deleteLabel?: string;
  onFree?: () => void;
  onCloudPage: () => void;
  onManageAds?: () => void;
  onViewScreen?: () => void;
  onShowJob?: () => void;
  onClearCaches?: () => void;
  /** A Linux computer whose disk can grow (`cloudMachineAllows(machine, "disk_grow")`): the size dialog on the disk. */
  onGrowDisk?: () => void;
  onRetryStatus?: () => void;
};

/**
 * The whole card for the header pill's popover. `model` is the status menu's
 * model (`cloudLaneStatusModel`), so every sentence the menu said before
 * (the server's reasons, Mac phases, the change's step) keeps its words.
 */
export function CloudMachineCard({
  facts,
  model,
  whyLine,
  idle,
  idleDetail,
  now,
  statusFailed,
  loading,
  refreshing,
  onRefresh,
  startable,
  waking,
  actions,
  onLayoutChange,
}: {
  facts: CloudMachineFacts;
  model: CloudLaneStatusModel;
  /** One sentence saying why a borrowed computer is attached to this chat. */
  whyLine?: string | null;
  idle: CloudIdleCleanupEntry | null;
  /** Override for the idle-cleanup detail sentence (scouts and runners do not push a lane to GitHub). */
  idleDetail?: string;
  now: number;
  statusFailed: boolean;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  startable: boolean;
  waking: boolean;
  actions: CloudMachineCardActions;
  /** The card grew or shrank on its own (the inspector): an anchored menu places itself again. */
  onLayoutChange?: () => void;
}) {
  const { account, box, status } = facts;
  const mac = facts.os === "mac";
  const awake = facts.power === "awake";
  const words = cloudUnitWords(account);
  const view = cloudAdsViewOf(account);
  const listed = cloudComputerPriceOf(account, facts.instanceId);
  const rateMilliPerHour = status?.runCost?.rateMilliPerHour ?? (awake && listed ? listed.rateMilli : null);
  const held = heldIdleEntry(idle);
  const credits = cloudCreditsOf(account, words);
  const awakeSince = awake ? status?.awakeSince ?? box?.awakeSinceMs ?? null : null;
  const rail = mac ? macRailIndex(facts.macPhase, facts.power) : null;
  const clearable = clearableGbOf(box?.diskUsage);

  // The rate now: the price with its unit, the other price struck, and why. Resting, nothing (and what it costs when on).
  const rate = ((): CloudRateModel | null => {
    // A Mac's price comes an hour from the server; it reads a minute.
    if (awake && listed) return cloudRateOf(mac ? cloudMacPricePerMinute(listed) : listed, view, words, mac ? "min" : "hr", model.price?.why ?? null);
    if (awake && model.price) return { rate: model.price.text, struck: null, note: model.price.why, reduced: model.price.reduced === true };
    if (facts.power === "asleep") {
      const whenOn = model.restingLines.find((line) => line.key === "start")?.detail ?? null;
      return { rate: mac ? "0 credits/min" : "0 credits/hr", struck: null, note: whenOn, reduced: false };
    }
    if (model.price) return { rate: model.price.text, struck: null, note: model.price.why, reduced: false };
    return null;
  })();
  const runway = awake && credits ? runwayText(credits.leftMilli, rateMilliPerHour) : null;

  // The cost tiles, in the live strip's three columns: the rate, this run (or this period while it rests), the credits left.
  const cells: StatTile[] = [];
  if (rate) {
    cells.push({
      key: "rate",
      // Waking, queued or stopping, the value is the phase's price sentence, not a rate.
      label: facts.power === "asleep" ? (mac ? "While stopped" : "While asleep") : awake ? "Rate now" : "Now",
      value: rate.struck ? <>{rate.rate} <s title="The other price">{rate.struck}</s></> : rate.rate,
      ratio: null,
      sub: awake ? (mac ? "while it is on" : "while awake") : undefined,
      lamp: rate.reduced,
    });
  }
  if (awake) {
    cells.push({
      key: "run",
      label: status?.runCost?.estimated || !status?.runCost ? "This run (estimate)" : "This run",
      value: <TickingRunCost status={status} awakeSince={awakeSince} rateMilliPerHour={rateMilliPerHour} words={words} />,
      title: box?.usedMilli != null ? `${words.milli(box.usedMilli)} used by this computer this period` : undefined,
      ratio: null,
      sub: awakeSince != null ? `over ${formatUptime(Math.max(0, now - awakeSince))}` : undefined,
      lamp: rate?.reduced === true,
    });
  } else if (box?.usedMilli != null) {
    cells.push({ key: "period", label: "This period", value: words.milli(box.usedMilli), ratio: null, sub: "by this computer", title: "Used by this computer this period" });
  }
  if (credits) {
    cells.push({
      key: "credits",
      label: "Credits left",
      value: credits.left,
      sub: runway ? `${runway} at this rate` : credits.periodText,
      title: [credits.periodText, runway ? `${runway} left at this rate` : null].filter(Boolean).join(" · "),
      ratio: credits.ratio,
      tone: credits.tone,
    });
  }

  // Banners only for what needs a person (warn or crit): the rest of the model's lines are one quiet line each.
  // Resting, the model moves "not on GitHub yet" into its short lines: it stays a banner here.
  const lines = [...model.alerts, ...model.restingLines.filter((line) => line.key === "work")].filter((line) => line.key !== "work" || !idle);
  const alerts = lines.filter((line) => line.tone === "warn" || line.tone === "crit");
  const notes = lines.filter((line) => line.tone !== "warn" && line.tone !== "crit");
  const diskAlert = alerts.some((line) => line.key === "disk");
  const restingSummary = model.resting
    ? model.restingLines.filter((line) => line.key === "kept" || line.key === "start").map((line) => line.text.replace(/\.$/, ""))
    : [];
  // Clear sits on the caches in the disk's legend and Grow disk in the dock, unless the disk banner already offers both.
  const clearOffer = !mac && clearable > 0 && actions.onClearCaches ? actions.onClearCaches : undefined;
  const growInDock = diskAlert ? undefined : actions.onGrowDisk;
  const work = box?.laneWork ?? null;
  const ignored = box?.ignoredFiles ?? null;
  // Built on the click, with the clock of that moment.
  const diagnostics = () => {
    const at = Date.now();
    const identity = cloudMachineIdentity(facts);
    const cost = cloudRunCostMilli({ status, awakeSince, rateMilliPerHour, now: at });
    return machineDiagnosticsText({
      os: facts.os,
      identity: [identity.title, identity.specs].filter(Boolean).join(" · "),
      stateWord: stateWordOf(facts),
      laneName: facts.laneName,
      box,
      instanceId: facts.instanceId,
      gauges: cloudTelemetryGauges({ status, box, mac, awake, now: at }),
      uptime: uptimeLine({ awakeSince, now: at, agents: status?.activity?.runningAgents ?? null, busy: status?.activity?.busy ?? null }),
      runCost: cost ? runCostWords(cost.milli, words) : null,
      rate: rate?.rate ?? null,
      now: at,
    });
  };

  return (
    <div className="adecm-card" data-os={facts.os}>
      <CloudMachineHero facts={facts} now={now} onRefresh={onRefresh} refreshing={refreshing} onClearCaches={diskAlert ? null : clearOffer ?? null} />
      <div className="adecm-body">
        {whyLine ? <p className="adecm-why">{whyLine}</p> : null}
        {model.setup ? <AlertBanner id="setup" tone="info" icon={<Cloud size={13} weight="bold" />} title="Setting up the lane" detail={model.setup} /> : null}
        {model.job ? (
          <AlertBanner
            id="job"
            tone={model.job.tone === "warn" ? "warn" : "info"}
            icon={<Cloud size={13} weight="bold" />}
            title={model.job.text}
            detail={model.job.detail}
            actions={actions.onShowJob ? [{ label: "Show the steps", onClick: actions.onShowJob }] : undefined}
          />
        ) : null}
        {idle ? (
          <AlertBanner
            id="idle"
            tone={held ? "crit" : "warn"}
            icon={<Clock size={13} weight="bold" />}
            title={held ? "Kept: its work couldn't be saved" : `Unused: ${idleCleanupWhen(idle.deletesAt, now)}`}
            detail={held ? heldIdleSentences(held, now) : (idleDetail ?? `${BRAND.NAME} pushes its work to GitHub first. Keep it to reset its unused days.`)}
            actions={[
              ...(actions.onKeep ? [{ label: "Keep this computer", onClick: actions.onKeep, variant: "solid" as const }] : []),
              ...(held && actions.onDeleteAnyway ? [{ label: "Delete anyway", onClick: actions.onDeleteAnyway, variant: "secondary" as const }] : []),
            ]}
          />
        ) : null}
        {alerts.map((line) => (
          <StatusAlert
            key={line.key}
            line={line}
            onSignIn={line.key === "signed-out" ? actions.onSignIn : undefined}
            onResize={line.key === "memory" ? actions.onResize : undefined}
            onClear={line.key === "disk" ? clearOffer : undefined}
            onGrowDisk={line.key === "disk" ? actions.onGrowDisk : undefined}
          />
        ))}
        {statusFailed && !loading ? <StatusReadFailed onRetry={actions.onRetryStatus} /> : null}
        {rail ? (
          <div className="adecm-rail" aria-label="Where the Mac is">
            <ol>
              {MAC_RAIL_STEPS.map((step, index) => (
                <li key={step} data-step={index < rail.index ? "done" : index === rail.index ? "now" : undefined}>{step}</li>
              ))}
            </ol>
            <p>{notes[0]?.text ?? (rail.index === 3 ? "Saving its drive · the lane and its build caches are kept" : `0 credits while starting · ready ${CLOUD_MAC_START_WORDS}`)}</p>
          </div>
        ) : null}
        {loading && !box ? <p className="adecm-muted" role="status">Reading its status…</p> : null}
        {(rail ? notes.slice(1) : notes).map((line) => <HairlineRow key={line.key} parts={[line.text]} />)}
        {awake && model.stops ? <HairlineRow parts={[model.stops]} /> : null}
        {restingSummary.length ? <HairlineRow parts={restingSummary} /> : null}
        <StatGrid tiles={cells} label="Cost" />
        {rate?.note || (view?.available && actions.onManageAds) ? (
          <HairlineRow
            parts={[rate?.note]}
            aside={view?.available && actions.onManageAds ? (
              <CardButton variant="link" onClick={actions.onManageAds} aria-label={`Manage ads in Settings, ${BRAND.CLOUD_NAME}`}>
                Manage ads <ArrowSquareOut size={10} weight="bold" aria-hidden="true" />
              </CardButton>
            ) : null}
          />
        ) : null}
        {work && !work.unpushed ? (
          <div className="adecm-safe" title={`Checked ${formatAgo(work.checkedAt, now)}`}>
            <CheckCircle size={13} weight="fill" aria-hidden="true" />
            <span>All work on GitHub{work.prState ? ` · pull request ${work.prState}` : ""}</span>
          </div>
        ) : null}
        {ignored && !ignored.copied && (ignored.paths.length || ignored.more || ignored.incomplete) ? (
          <div className="adecm-safe" data-tone="warn" title={ignored.paths.join("\n")}>
            <Warning size={13} weight="fill" aria-hidden="true" />
            <span>{ignoredFilesLine(ignored)}</span>
          </div>
        ) : null}
        <Inspector label="Machine inspector" onToggle={onLayoutChange}>
          <CloudMachineInspectorGroups facts={facts} now={now} />
          <div className="adecm-tools">
            <CardButton
              data-size="sm"
              onClick={() => {
                void copyTextToClipboard(diagnostics()).then((ok) => showToast(ok ? { tone: "success", title: "Copied diagnostics" } : { tone: "warning", title: "Couldn't copy diagnostics" }));
              }}
            >
              Copy diagnostics
            </CardButton>
            {actions.onFree ? (
              <CardButton data-size="sm" onClick={actions.onFree}>
                <Package size={12} aria-hidden="true" />
                {mac ? "Delete the Mac (keep lane)" : "Free computer (keep lane)"}
              </CardButton>
            ) : null}
          </div>
        </Inspector>
        <ActionDock>
          {mac ? (
            awake ? (
              <>
                {actions.onViewScreen ? <CardButton variant="primary" onClick={actions.onViewScreen}><Desktop size={13} aria-hidden="true" />View screen</CardButton> : null}
                {actions.onSleep ? <CardButton onClick={actions.onSleep}><Moon size={13} aria-hidden="true" />Stop now</CardButton> : null}
              </>
            ) : startable && actions.onWake ? (
              <CardButton variant="primary" onClick={actions.onWake}>
                <SunHorizon size={13} aria-hidden="true" />
                {facts.macPhase === "start_failed" ? "Couldn't start · Try again" : "Start Mac"}
              </CardButton>
            ) : waking ? (
              <CardButton disabled><SunHorizon size={13} aria-hidden="true" />{facts.macPhase === "queued" ? "In line for a Mac…" : facts.signedOut ? "Signing in…" : "Starting…"}</CardButton>
            ) : null
          ) : (
            <>
              {actions.onResize ? <CardButton onClick={actions.onResize}><Cpu size={13} aria-hidden="true" />Resize</CardButton> : null}
              {growInDock ? <CardButton onClick={growInDock}><ArrowsOutLineVertical size={13} aria-hidden="true" />Grow disk</CardButton> : null}
              {awake && actions.onSleep ? (
                <CardButton onClick={actions.onSleep}><Moon size={13} aria-hidden="true" />Sleep now</CardButton>
              ) : startable && actions.onWake ? (
                <CardButton variant="primary" onClick={actions.onWake}><SunHorizon size={13} aria-hidden="true" />Wake now</CardButton>
              ) : waking ? (
                <CardButton disabled><SunHorizon size={13} aria-hidden="true" />{stateWordOf(facts)}</CardButton>
              ) : null}
            </>
          )}
        </ActionDock>
        <CardFooter
          left={(
            <CardButton variant="link" onClick={actions.onCloudPage} aria-label={`Open the ${BRAND.CLOUD_NAME} page`}>
              {BRAND.CLOUD_NAME} page <ArrowSquareOut size={10} weight="bold" aria-hidden="true" />
            </CardButton>
          )}
          right={actions.onDeleteLane ? (
            <CardButton variant="quiet" tone="danger" onClick={actions.onDeleteLane}>
              <Trash size={11} aria-hidden="true" />{actions.deleteLabel ?? "Delete lane"}
            </CardButton>
          ) : null}
        />
      </div>
    </div>
  );
}

/**
 * "2 gitignored files live only here: .env, prisma/dev.db". When some lanes
 * couldn't be read (`incomplete`) the count is a floor and the line says so.
 */
function ignoredFilesLine(ignored: NonNullable<CloudLaneMachine["ignoredFiles"]>): string {
  const count = ignored.paths.length + ignored.more;
  const shown = ignored.paths.slice(0, 3).join(", ");
  if (!count) return "Couldn't check every lane for gitignored files that live only here";
  const files = count === 1 ? "1 gitignored file" : `${count} gitignored files`;
  const head = ignored.incomplete ? `At least ${files} (not every lane could be read)` : files;
  return `${head} ${count === 1 && !ignored.incomplete ? "lives" : "live"} only here${shown ? `: ${shown}` : ""}`;
}

/** The status read failed: the card still shows what the list and the account say, with Try again. */
function StatusReadFailed({ onRetry }: { onRetry?: () => void }) {
  return (
    <AlertBanner
      id="status-read"
      tone="warn"
      icon={<Warning size={13} weight="fill" />}
      title="Couldn't read its live status"
      detail="The figures below are from its last list read."
      actions={onRetry ? [{ label: "Try again", onClick: onRetry }] : undefined}
    />
  );
}

/** One of the model's alert lines, promoted to a banner with its action. */
/** A warn or crit status line as a banner (the card shows only these as banners). */
function StatusAlert({ line, onSignIn, onResize, onClear, onGrowDisk }: { line: CloudLaneStatusLine; onSignIn?: () => void; onResize?: () => void; onClear?: () => void; onGrowDisk?: () => void }) {
  const tone = line.tone === "crit" ? "crit" : "warn";
  // Memory is only ever an alert when it ran out (`cloudLaneStatusModel`).
  const memory = line.key === "memory";
  const title = memory ? "Out of memory" : line.text;
  const detail = memory ? line.hint ?? null : line.detail ?? line.hint ?? null;
  return (
    <AlertBanner
      id={line.key}
      tone={tone}
      icon={tone === "crit" ? <WarningOctagon size={13} weight="fill" /> : <Warning size={13} weight="fill" />}
      title={title}
      detail={detail}
      actions={[
        ...(onSignIn ? [{ label: CLOUD_COMPUTER_SIGN_IN_LABEL, onClick: onSignIn, variant: "solid" as const }] : []),
        ...(onResize ? [{ label: "Resize", onClick: onResize }] : []),
        ...(onClear ? [{ label: "Clear caches", onClick: onClear, icon: <Broom size={12} aria-hidden="true" /> }] : []),
        ...(onGrowDisk ? [{ label: "Grow disk", onClick: onGrowDisk, icon: <ArrowsOutLineVertical size={12} aria-hidden="true" /> }] : []),
      ]}
    />
  );
}

/** The inspector's groups: health, activity, environment, storage (only its gitignored files where the surface shows its own disk) and ids. */
function CloudMachineInspectorGroups({ facts, now, storage = true }: { facts: CloudMachineFacts; now: number; storage?: boolean }) {
  const { box, status } = facts;
  const mac = facts.os === "mac";
  const awake = facts.power === "awake";
  const verdicts = status?.verdicts ?? null;
  const activity = awake ? status?.activity ?? null : null;
  const update = box?.update ?? null;
  const offer = mac ? cloudMacOfferOf(facts.account) : null;
  const idleText = activity && !activity.busy ? idleStopText(activity.sleepsAt, now, mac) : null;
  const idlePolicy = mac
    ? offer ? `Stops ${offer.stopAfterIdleMinutes} min after work ends` : "Stops a few minutes after work ends"
    : box?.sleep ? describeCloudSleepPolicy(box.sleep) : null;
  const ignored = box?.ignoredFiles ?? null;
  return (
    <>
      <InspectorGroup
        title="Health"
        rows={[
          awake ? { label: "CPU", value: pressureText(verdicts?.cpu) ?? "Not reported", tone: toneOfPressure(verdicts?.cpu) } : null,
          awake ? { label: "Memory", value: pressureText(verdicts?.memory ?? status?.memory) ?? "Not reported", tone: toneOfPressure(verdicts?.memory ?? status?.memory) } : null,
          awake ? { label: mac ? "Drive" : "Disk", value: pressureText(verdicts?.disk) ?? "Not reported", tone: toneOfPressure(verdicts?.disk) } : null,
          awake ? { label: "Overall", value: pressureText(verdicts?.overall) ?? "Not reported", tone: toneOfPressure(verdicts?.overall) } : null,
          awake && status ? { label: "Out of memory", value: status.outOfMemory ? "Yes, it was killed for memory" : "No", tone: status.outOfMemory ? "crit" : null } : null,
          awake && status?.restarts != null ? { label: `Restarts since ${mac ? "start" : "wake"}`, value: String(status.restarts), tone: status.restarts > 0 ? "warn" : null } : null,
          !awake ? { label: "State", value: stateWordOf(facts) } : null,
        ]}
      />
      <InspectorGroup
        title="Activity"
        rows={[
          activity ? { label: "Running agents", value: String(activity.runningAgents) } : null,
          activity?.openTerminals != null ? { label: "Open terminals", value: String(activity.openTerminals) } : null,
          activity?.fullPriceWork ? { label: "Full-price work", value: activity.fullPriceWork.length ? activity.fullPriceWork.map((kind) => FULL_PRICE_WORK_WORDS[kind] ?? kind).join(", ") : "None" } : null,
          idleText ? { label: mac ? "Idle stop" : "Idle sleep", value: idleText } : null,
          idlePolicy ? { label: "Policy", value: idlePolicy } : null,
        ]}
      />
      <InspectorGroup
        title="Environment"
        rows={[
          box?.region ? { label: "Region", value: box.region } : null,
          { label: "Machine kind", value: mac ? "Mac (Apple silicon)" : box?.type === "vm" ? "VM (Docker, Android)" : box?.type ? "Box" : "—" },
          update ? { label: "Image", value: `${update.channel} · ${update.image ?? "unknown"} · ${update.auto ? "Auto" : "Manual"}`, tone: update.state === "failed" ? "warn" : null } : null,
          box?.createdAtMs ? { label: "Created", value: formatCloudDate(box.createdAtMs) } : null,
          box?.lastActiveAtMs ? { label: "Last active", value: formatAgo(box.lastActiveAtMs, now) } : null,
        ]}
      />
      {/* A surface with its own disk breakdown (What uses the disk) drops the disk rows, never the files that live only here. */}
      {storage || ignored ? <InspectorGroup
        title="Storage"
        rows={[
          ...(storage ? box?.diskUsage?.items ?? [] : []).map((item) => ({ label: item.label, value: `${gbNumber(item.gb)} GB${item.clearable ? " · safe to clear" : ""}` })),
          storage && box?.diskUsage ? { label: "Measured", value: formatAgo(box.diskUsage.measuredAt, now) } : null,
          storage && mac && box?.mac?.drive ? { label: "Drive", value: box.mac.drive.usedGb != null ? `${gbNumber(box.mac.drive.usedGb)} / ${box.mac.drive.sizeGb} GB at last save` : `${box.mac.drive.sizeGb} GB` } : null,
          ignored ? {
            label: "Gitignored files",
            value: ignored.paths.length || ignored.more
              ? `${ignored.paths.join(", ")}${ignored.more ? ` +${ignored.more} more` : ""}${ignored.incomplete ? " (not every lane could be read)" : ""}`
              : ignored.incomplete ? "Not every lane could be read" : "None",
            tone: ignored.paths.length || ignored.more || ignored.incomplete ? "warn" : null,
          } : null,
        ]}
      /> : null}
      <InspectorGroup
        title="IDs"
        rows={[
          { label: "Instance ID", value: <CopyValue value={facts.instanceId} label="instance ID" /> },
          box?.machineKey ? { label: "Machine key", value: <CopyValue value={box.machineKey} label="machine key" /> } : null,
        ]}
      />
    </>
  );
}


/**
 * The hero for a surface that holds no reads of its own (Manage lane's
 * Computer tab, Settings › DAEX Cloud's look inside a lane): the header, the
 * live strip and, with `inspector`, the inspector's groups. Mounted only
 * while that surface shows, so its reads run only then: the account's list
 * and the status once, then the status every 12 s while the computer is on
 * or starting and the window is visible. Nothing here wakes it.
 */
export function CloudMachineHeroLive({
  instanceId,
  os,
  power,
  macPhase,
  laneName,
  box: boxHint = null,
  inspector = false,
  storage = true,
  restart,
  unavailable,
  signedOut,
  deleting = false,
}: {
  instanceId: string;
  os: "linux" | "mac";
  power: CloudLanePower;
  macPhase: CloudMacPhase | null;
  laneName: string;
  box?: CloudLaneMachine | null;
  inspector?: boolean;
  /** Off where the surface shows its own disk breakdown (Settings' look inside). */
  storage?: boolean;
  restart?: CloudComputerRestart | null;
  unavailable?: boolean;
  signedOut?: boolean;
  deleting?: boolean;
}) {
  const account = useCloudAccount();
  const { result, refresh: refreshList } = useCloudMachines(true, { settle: false });
  const listed = result?.state === "ok" ? (result.machines.find((entry) => entry.instanceId === instanceId) as CloudLaneMachine | undefined) ?? null : null;
  const box = listed ?? boxHint;
  const read = useCloudComputerStatus(instanceId);
  useOpenOnlyLivePoll(read.refresh, !deleting && (power === "awake" || power === "waking"));
  const now = useCardClock(30_000);
  const facts: CloudMachineFacts = { instanceId, os, power, macPhase, laneName, box, status: read.status, account, restart, unavailable, signedOut, deleting };
  return (
    <div className="adecm-card adecm-embed" data-os={os}>
      <CloudMachineHero
        facts={facts}
        now={now}
        refreshing={read.refreshing}
        diskParts={storage}
        onRefresh={() => {
          read.refresh();
          refreshList();
        }}
      />
      {read.failed || inspector ? (
        <div className="adecm-body">
          {read.failed ? <StatusReadFailed onRetry={read.retry} /> : null}
          {inspector ? (
            <Inspector label="Machine inspector">
              <CloudMachineInspectorGroups facts={facts} now={now} storage={storage} />
            </Inspector>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
