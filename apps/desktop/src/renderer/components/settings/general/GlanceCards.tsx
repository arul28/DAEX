import { useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowUpRight } from "@phosphor-icons/react";
import { THIS_MACHINE_ID } from "../../../../shared/machineIdentity";
import { BRAND } from "../../../../shared/brand";
import { cloudHoursShownMilli } from "../../../../shared/adeCloud";
import { cloudMacOfferOf } from "../../../../shared/cloudMac";
import { cloudUnitWords } from "../../../../shared/cloudUnitWords";
import { COMPOSIO_CURATED_APPS } from "../../../../shared/composioConnections";
import { formatTokens } from "../../../lib/format";
import { publicAssetUrl } from "../../../lib/publicAssetUrl";
import { isWebClientMode } from "../../../lib/webClientMode";
import { useAccountStatus } from "../../../lib/account";
import { useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { useAdeCloudAccess } from "../../../state/cloudAccess";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { useAutoUpdateSnapshot } from "../../app/useAutoUpdateSnapshot";
import { IntegrationTile } from "../../chat/promptCardArt";
import { MachineAvatar, machineFormFactor, machinePlatform } from "../../remoteTargets/MachineIdentity";
import { ProviderLogo } from "../../shared/ProviderLogos";
import { providerColor } from "../../usage/providerColors";
import { humanizeProvider } from "../../usage/usageProviderNames";
import { CloudArt } from "../art/CloudArt";
import { SkyTile } from "../art/SettingsSky";
import { planName } from "../cloudDashboard/cloudDashboardModel";
import { ComposioAppIcon } from "../integrations/appIcons";
import { integrationBrand, type IntegrationId } from "../integrations/integrationBrand";
import type { useNeedsAttention } from "../overview/useNeedsAttention";
import { useOtherAccountComputers } from "../machines/accountComputers";
import { useMachineFacts } from "../machines/machineFacts";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { useComputerUpdateIds } from "./useComputersWithUpdate";

type Sources = ReturnType<typeof useNeedsAttention>["sources"];

/** Tile sizes, and how many fit a card in the smallest window. */
const LARGE = { size: 40, places: 6 };
const SMALL = { size: 32, places: 5 };
/** A cloud is wider than a tile. */
const CLOUD = { width: 58, places: 4 };

/**
 * One card: a window onto the sky with the real things the page is about, then
 * its one number and what needs you there. The five windows show one sky.
 */
function GlanceCard({ title, value, sub, tone, badge, badgeTone, footer, size, disabled, onOpen, children }: {
  title: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: "warn";
  badge?: ReactNode;
  badgeTone?: "warn" | "live";
  footer?: ReactNode;
  size: "large" | "small";
  disabled?: boolean;
  onOpen?: () => void;
  /** What stands in the window. */
  children?: ReactNode;
}) {
  return (
    <button type="button" className="ade-glance-card" data-size={size} disabled={disabled} onClick={onOpen}>
      <span className="ade-glance-sky" aria-hidden />
      {badge ? <span className="ade-glance-badge" data-tone={badgeTone}>{badge}</span> : null}
      <span className="ade-glance-things">{children}</span>
      <span className="ade-glance-body">
        <span className="ade-glance-title">{title}</span>
        <span className="ade-glance-value">{value}</span>
        {footer}
        {sub ? <span className="ade-glance-sub" data-tone={tone}>{sub}</span> : null}
      </span>
      {disabled ? null : <ArrowUpRight size={13} weight="bold" className="ade-glance-go" aria-hidden />}
    </button>
  );
}

/** The first things that fit, then "+N" in the last place. Put the ones that matter first. */
function fitted<T>(items: readonly T[], places: number): { shown: readonly T[]; rest: number } {
  if (items.length <= places) return { shown: items, rest: 0 };
  return { shown: items.slice(0, places - 1), rest: items.length - places + 1 };
}

function Rest({ count, size }: { count: number; size: number }) {
  return count > 0 ? <SkyTile size={size}><span className="ade-sky-tile-word">+{count > 99 ? "99" : count}</span></SkyTile> : null;
}

/** Empty places while the first read runs. */
function Waiting() {
  return <>{[0, 1, 2].map((place) => <SkyTile key={place} size={SMALL.size} dim />)}</>;
}

/** "Codex needs you", "Codex and Droid need you", "3 need you". */
function needWords(names: readonly string[]): string {
  return names.length > 2 ? `${names.length} need you` : `${names.join(" and ")} ${names.length === 1 ? "needs" : "need"} you`;
}

/**
 * Where everything stands, as five doors to its page. Your computers and DAEX
 * Cloud first and large; usage last. The attention check's reads and the
 * account and machine state Settings already holds; the only read of its own
 * is the account's saved list of connected apps.
 */
export function GlanceCards({ sources, hasProject = true }: { sources: Sources; hasProject?: boolean }) {
  const { openTab } = useSettingsMachines();
  return (
    <div
      className="ade-glance"
      id="at-a-glance"
      data-settings-anchor="at-a-glance"
      style={{ "--glance-sky": `url("${publicAssetUrl("scenes/1920/twilight-sky.webp")}")` } as CSSProperties}
    >
      <ComputersCard onOpen={() => openTab("machines")} />
      <CloudCard onOpen={() => openTab("ade-cloud")} />
      <ProvidersCard sources={sources} hasProject={hasProject} onOpen={hasProject ? () => openTab("agents") : undefined} />
      <IntegrationsCard sources={sources} onOpen={() => openTab("integrations")} />
      <UsageCard sources={sources} onOpen={() => openTab("stats")} />
    </div>
  );
}

function ComputersCard({ onOpen }: { onOpen: () => void }) {
  const { machines, machineNames } = useSettingsMachines();
  const update = useAutoUpdateSnapshot();
  const facts = useMachineFacts(machines, update.currentVersion || null);
  const updateIds = useComputerUpdateIds();
  const waiting = updateIds.size;
  const others = useOtherAccountComputers(machines, facts);
  const computers = [
    ...machines.map((machine) => {
      const fact = facts.get(machine.machineId);
      const on = machine.online || machine.isThisMachine;
      return {
        id: machine.machineId,
        colorKey: fact?.colorKey ?? (machine.isThisMachine ? THIS_MACHINE_ID : machine.machineId),
        name: machineNames.get(machine.machineId) ?? machine.machineName,
        platform: fact?.platform ?? "unknown" as const,
        on,
        hasUpdate: on && updateIds.has(machine.machineId),
      };
    }),
    ...others.map(({ machine, awake }) => ({
      id: machine.machineKey,
      colorKey: machine.machineKey,
      name: machine.name ?? "Computer",
      platform: machinePlatform(machine.platform),
      on: awake,
      hasUpdate: false,
    })),
  ].sort((a, b) => Number(b.hasUpdate) - Number(a.hasUpdate) || Number(b.on) - Number(a.on));
  const total = computers.length;
  const online = computers.filter((computer) => computer.on).length;
  const { shown, rest } = fitted(computers, LARGE.places);
  return (
    <GlanceCard
      size="large"
      title="Your computers"
      badge={waiting > 0 ? `${waiting} ${waiting === 1 ? "update" : "updates"}` : online > 0 && online === total ? "All online" : undefined}
      badgeTone={waiting > 0 ? "warn" : online > 0 && online === total ? "live" : undefined}
      value={total === 0
        ? (isWebClientMode() ? "None yet" : "This computer")
        : total === 1 ? <span data-ph-mask="">{computers[0]!.name}</span> : `${online} of ${total} online`}
      sub={total === 0 && isWebClientMode()
        ? `Open ${BRAND.NAME} on a computer to add it`
        : waiting > 0
          ? (total === 1 ? "An update is ready" : `${waiting} ${waiting === 1 ? "has" : "have"} an update ready`)
          : online < total ? "The ones online are up to date" : "Up to date"}
      tone={waiting > 0 ? "warn" : undefined}
      onOpen={onOpen}
    >
      {shown.length === 0 ? (
        <SkyTile size={LARGE.size} dim>
          <MachineAvatar colorKey="empty" name="Computer" platform="unknown" size={LARGE.size} dimmed />
        </SkyTile>
      ) : shown.map(({ id, colorKey, name, platform, on, hasUpdate }) => (
        <span key={id} data-ph-mask="">
          <SkyTile
            size={LARGE.size}
            title={`${name}, ${hasUpdate ? "update ready" : on ? "online" : "offline"}`}
            need={hasUpdate}
            live={on}
            dim={!on}
          >
            <MachineAvatar colorKey={colorKey} name={name} platform={platform} formFactor={machineFormFactor({ name })} size={LARGE.size} dimmed={!on} />
          </SkyTile>
        </span>
      ))}
      <Rest count={rest} size={LARGE.size} />
    </GlanceCard>
  );
}

type CloudFace = {
  id: string;
  os: "linux" | "mac" | "iphone";
  on: boolean;
  standby?: boolean;
  live?: boolean;
  title: string;
};

function CloudCard({ onOpen }: { onOpen: () => void }) {
  const access = useAdeCloudAccess();
  const account = useCloudAccount();
  const { computers, readAtMs } = useAdeCloudLaneComputers();
  const isAwake = (computer: (typeof computers)[number]) => computer.state === "running" || computer.state === "starting";
  // A list restored from this computer's copy says nothing about what runs now.
  const awake = readAtMs == null ? null : computers.filter(isAwake).length;
  const blocked = access.state === "blocked";
  const signedOut = access.state === "signed_out";
  const usable = !blocked && !signedOut;
  const hasMacOffer = cloudMacOfferOf(account) != null;
  const hasPhone = account?.phone?.access === "on";
  const phoneActive = (account?.phone?.creditsUsedMilli ?? 0) > 0;
  const left = account ? `${cloudUnitWords(account).short(cloudHoursShownMilli(account))} left` : null;

  const fleet: CloudFace[] = [...computers]
    .sort((a, b) => Number(isAwake(b)) - Number(isAwake(a)))
    .map((computer) => {
      const os = computer.os === "mac" ? "mac" : "linux";
      const running = awake != null && isAwake(computer);
      return {
        id: computer.instanceId,
        os,
        on: usable && (awake == null || running),
        live: usable && running,
        title: `${os === "mac" ? "Cloud Mac" : "Cloud Linux"}, ${running ? "awake" : "asleep"}`,
      };
    });

  // Fill remaining slots with available cloud platforms (Mac & Cloud iPhone)
  // so the card reflects the full cloud capability instead of a lone Linux box.
  const extras: CloudFace[] = [];
  if (fleet.length === 0) {
    extras.push({ id: "ready-linux", os: "linux", on: usable, title: "Cloud Linux" });
  }
  if (hasMacOffer && !fleet.some((item) => item.os === "mac")) {
    extras.push({
      id: "ready-mac",
      os: "mac",
      on: usable,
      standby: usable && fleet.length > 0,
      title: `${BRAND.CLOUD_NAME} Mac, ready to launch`,
    });
  }
  if (hasPhone) {
    extras.push({
      id: "ready-iphone",
      os: "iphone",
      on: usable,
      standby: usable && fleet.length > 0 && !phoneActive,
      title: `${BRAND.CLOUD_NAME} iPhone, ${phoneActive ? "used this period" : "ready to launch"}`,
    });
  }

  const { shown: shownFleet, rest } = fitted(fleet, CLOUD.places);
  const visibleFaces = rest > 0
    ? shownFleet
    : [...shownFleet, ...extras.slice(0, Math.max(0, CLOUD.places - shownFleet.length))];

  const kinds = [
    "Linux",
    ...(hasMacOffer || fleet.some((item) => item.os === "mac") ? ["Mac"] : []),
    ...(hasPhone ? ["iPhone"] : []),
  ];
  const sub = signedOut
    ? "Sign in to use it"
    : blocked && access.reason
      ? access.reason
      : computers.length === 0
        ? (kinds.length > 1 ? `${kinds.join(", ")} on demand` : "Runs your lanes when your computers are off")
        : [
          `${computers.length} ${computers.length === 1 ? "computer" : "computers"}`,
          awake == null ? null : awake === 0 ? "all asleep" : awake === computers.length ? "awake" : `${awake} awake`,
          hasPhone ? "iPhone ready" : null,
        ].filter(Boolean).join(" · ");

  return (
    <GlanceCard
      size="large"
      title={BRAND.CLOUD_NAME}
      disabled={signedOut}
      badge={account ? planName(account) : signedOut ? "Signed out" : undefined}
      badgeTone={blocked ? "warn" : awake && awake > 0 ? "live" : undefined}
      value={left ?? (signedOut ? "Off" : "Ready")}
      sub={sub}
      tone={blocked ? "warn" : undefined}
      onOpen={signedOut ? undefined : onOpen}
    >
      {visibleFaces.map((face) => (
        <CloudArt
          key={face.id}
          width={CLOUD.width}
          os={face.os}
          on={face.on}
          standby={face.standby}
          live={face.live}
          title={face.title}
        />
      ))}
      <Rest count={rest} size={LARGE.size} />
    </GlanceCard>
  );
}

function ProvidersCard({ sources, hasProject, onOpen }: { sources: Sources; hasProject: boolean; onOpen?: () => void }) {
  const read = sources.status.ai;
  const found = sources.providers
    .filter((provider) => provider.runtimeDetected)
    .map((provider) => ({
      id: provider.provider,
      name: humanizeProvider(provider.provider),
      ready: provider.runtimeAvailable,
      // Signed in, and still it can't start: the attention list says why.
      need: !provider.runtimeAvailable && !provider.runtimeDownloadPending && provider.authAvailable,
    }))
    .sort((a, b) => Number(b.need) - Number(a.need) || Number(b.ready) - Number(a.ready));
  const ready = found.filter((provider) => provider.ready).length;
  const need = found.filter((provider) => provider.need).map((provider) => provider.name);
  const { shown, rest } = fitted(found, SMALL.places);
  return (
    <GlanceCard
      size="small"
      title="Providers"
      disabled={!hasProject}
      value={found.length > 0
        ? (ready > 0 ? `${ready} ready` : "None ready")
        : read === "pending" ? "Checking…" : read === "failed" ? "Couldn't check" : "None yet"}
      sub={!hasProject ? "Open a project to manage providers"
        : need.length > 0 ? needWords(need)
          : ready > 0 ? "Nothing needs you"
            : found.length > 0 ? "Sign in to start a chat"
              : read === "ready" ? "Add one to start a chat" : read === "failed" ? "Open it to try again" : undefined}
      tone={hasProject && need.length > 0 ? "warn" : undefined}
      onOpen={onOpen}
    >
      {shown.map(({ id, name, ready: isReady, need: isNeeded }) => (
        <SkyTile key={id} size={SMALL.size} title={`${name}, ${isReady ? "ready" : isNeeded ? "needs you" : "not signed in"}`} need={isNeeded} dim={!isReady && !isNeeded}>
          <ProviderLogo family={id} size={20} />
        </SkyTile>
      ))}
      <Rest count={rest} size={SMALL.size} />
      {found.length > 0 ? null : read === "pending" ? <Waiting /> : (["claude", "codex", "cursor"] as const).map((id) => (
        <SkyTile key={id} size={SMALL.size} dim><ProviderLogo family={id} size={20} /></SkyTile>
      ))}
    </GlanceCard>
  );
}

type AppFace = { id: string; name: string; need: boolean; dim?: boolean; icon: ReactNode };

const builtInFace = (id: IntegrationId, need: boolean, dim = false): AppFace => {
  const brand = integrationBrand(id);
  return { id, name: brand.label, need, dim, icon: <IntegrationTile brand={brand} size={SMALL.size} /> };
};

/** The account's connected apps (Gmail, Slack…), from its saved list: no check of each app here. */
function useConnectedApps(): AppFace[] {
  const { status } = useAccountStatus();
  const account = status.signedIn ? status.userId ?? "signed-in" : null;
  const [apps, setApps] = useState<AppFace[]>([]);
  useEffect(() => {
    let live = true;
    setApps([]);
    const api = window.ade?.composioApps;
    if (!api || !account) return undefined;
    void api.list(false).then(({ connections }) => {
      if (!live) return;
      const bySlug = new Map<string, AppFace>();
      for (const { toolkitSlug: slug, status: state } of connections) {
        const need = state === "expired" || state === "error";
        if (!need && state !== "active") continue;
        const name = COMPOSIO_CURATED_APPS.find((app) => app.slug === slug)?.name ?? humanizeProvider(slug);
        bySlug.set(slug, { id: slug, name, need: need || bySlug.get(slug)?.need === true, icon: <ComposioAppIcon slug={slug} name={name} size={SMALL.size} /> });
      }
      setApps([...bySlug.values()]);
      // The Integrations page reports a failed read; the card shows what it has.
    }, () => undefined);
    return () => { live = false; };
  }, [account]);
  return apps;
}

function IntegrationsCard({ sources, onOpen }: { sources: Sources; onOpen: () => void }) {
  const { connected, need, pending } = sources.integrations;
  const idOf = (name: string) => name.toLowerCase() as IntegrationId;
  const apps = [
    ...need.map((name) => builtInFace(idOf(name), true)),
    ...connected.map((name) => builtInFace(idOf(name), false)),
    ...useConnectedApps(),
  ].sort((a, b) => Number(b.need) - Number(a.need));
  const needNames = apps.filter((app) => app.need).map((app) => app.name);
  const names = apps.filter((app) => !app.need).map((app) => app.name);
  const { shown, rest } = fitted(apps, SMALL.places);
  const checking = pending && apps.length === 0;
  return (
    <GlanceCard
      size="small"
      title="Integrations"
      value={checking ? "Checking…"
        : names.length === 0 ? (needNames.length > 0 ? "Not connected" : "None yet")
          : names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and more`}
      sub={needNames.length > 0 ? needWords(needNames) : checking ? undefined : names.length === 0 ? "GitHub, Linear, Gmail and more" : "Your agents can use them"}
      tone={needNames.length > 0 ? "warn" : undefined}
      onOpen={onOpen}
    >
      {checking ? <Waiting /> : (apps.length > 0 ? shown : [builtInFace("github", false, true), builtInFace("linear", false, true), builtInFace("jira", false, true)]).map((app) => (
        <SkyTile key={app.id} size={SMALL.size} title={app.dim ? undefined : `${app.name}, ${app.need ? "needs you" : "connected"}`} need={app.need} dim={app.dim} bare>{app.icon}</SkyTile>
      ))}
      <Rest count={rest} size={SMALL.size} />
    </GlanceCard>
  );
}

const DAYS = 7;
const SPARK_W = 220;
const SPARK_H = 54;
const SPARK_TOP = 9;
const SPARK_BASE = 48;

/** Monotonic cubic spline through daily points: smooth, never dips below zero. */
function monotonicSplinePath(points: readonly { x: number; y: number }[]): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  const slopes = points.slice(0, -1).map((point, index) => {
    const next = points[index + 1]!;
    return (next.y - point.y) / (next.x - point.x);
  });
  const tangents = points.map((_, index) => {
    if (index === 0) return slopes[0]!;
    if (index === points.length - 1) return slopes[slopes.length - 1]!;
    const left = slopes[index - 1]!;
    const right = slopes[index]!;
    return left * right <= 0 ? 0 : (left + right) / 2;
  });
  const clamp = (value: number) => Math.max(SPARK_TOP, Math.min(SPARK_BASE, value));
  let path = `M ${points[0]!.x.toFixed(1)} ${points[0]!.y.toFixed(1)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const p0 = points[index]!;
    const p1 = points[index + 1]!;
    const dx = p1.x - p0.x;
    const c1x = p0.x + dx / 3;
    const c1y = clamp(p0.y + (tangents[index]! * dx) / 3);
    const c2x = p1.x - dx / 3;
    const c2y = clamp(p1.y - (tangents[index + 1]! * dx) / 3);
    path += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return path;
}

function UsageCard({ sources, onOpen }: { sources: Sources; onOpen: () => void }) {
  const { status } = useAccountStatus();
  const read = sources.status.usage;
  const daily = sources.usage?.dailyUsage7d ?? null;
  const gradientId = useId();
  const week = useMemo(() => {
    const rows = Object.entries(daily ?? {})
      .filter((entry): entry is [string, number[]] => Array.isArray(entry[1]))
      // Oldest first; a short row is missing its oldest days.
      .map(([provider, values]) => ({ provider, values: [...Array<number>(Math.max(0, DAYS - values.length)).fill(0), ...values.slice(-DAYS)], sum: values.slice(-DAYS).reduce((sum, value) => sum + value, 0) }))
      .filter((row) => row.sum > 0)
      .sort((a, b) => b.sum - a.sum);
    if (rows.length === 0) return null;
    const days = Array.from({ length: DAYS }, (_, day) => rows.map(({ provider, values }) => ({ provider, tokens: values[day] ?? 0 })).filter((part) => part.tokens > 0));
    const totals = days.map((parts) => parts.reduce((sum, part) => sum + part.tokens, 0));
    const max = Math.max(...totals);
    const padX = 8;
    const spanX = SPARK_W - padX * 2;
    const spanY = SPARK_BASE - SPARK_TOP;
    const points = totals.map((value, day) => ({
      x: padX + (day / (DAYS - 1)) * spanX,
      y: max > 0 ? SPARK_BASE - (value / max) * spanY : SPARK_BASE,
    }));
    const linePath = monotonicSplinePath(points);
    const areaPath = `${linePath} L ${points[points.length - 1]!.x.toFixed(1)} ${SPARK_BASE} L ${points[0]!.x.toFixed(1)} ${SPARK_BASE} Z`;
    return { rows, days, totals, max, sum: totals.reduce((sum, value) => sum + value, 0), points, linePath, areaPath };
  }, [daily]);
  // A failed read says so; its last answer is not shown as current.
  const shown = read === "failed" ? null : week;
  const top = shown && shown.rows.length > 1 && shown.rows[0]!.sum > shown.sum / 2 ? humanizeProvider(shown.rows[0]!.provider) : null;
  const lastPoint = shown ? shown.points[shown.points.length - 1]! : null;
  return (
    <GlanceCard
      size="small"
      title="Usage"
      value={shown ? `${formatTokens(shown.sum)} tokens` : read === "pending" ? "Checking…" : read === "failed" ? "Couldn't check" : "None yet"}
      footer={shown ? (
        <span className="ade-glance-mix" aria-hidden>
          {shown.rows.map((row) => (
            <i
              key={row.provider}
              title={`${humanizeProvider(row.provider)}: ${formatTokens(row.sum)}`}
              style={{ flexGrow: row.sum, background: providerColor(row.provider) }}
            />
          ))}
        </span>
      ) : null}
      sub={shown ? `In 7 days${top ? `, mostly ${top}` : ""}` : read === "failed" ? "Open it to try again" : read === "ready" && status.signedIn ? "Fills in as you work" : undefined}
      onOpen={onOpen}
    >
      <span className="ade-glance-spark" role="img" aria-label={shown ? `Tokens for each of the last 7 days, ${formatTokens(shown.sum)} in all` : undefined}>
        <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.34" />
              <stop offset="68%" stopColor="#c4b5fd" stopOpacity="0.09" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </linearGradient>
          </defs>
          <line x1="8" y1={(SPARK_TOP + SPARK_BASE) / 2} x2={SPARK_W - 8} y2={(SPARK_TOP + SPARK_BASE) / 2} className="ade-glance-spark-guide" vectorEffect="non-scaling-stroke" />
          <line x1="8" y1={SPARK_BASE} x2={SPARK_W - 8} y2={SPARK_BASE} className="ade-glance-spark-base" vectorEffect="non-scaling-stroke" />
          {shown ? (
            <>
              <path d={shown.areaPath} fill={`url(#${gradientId})`} />
              <path d={shown.linePath} className="ade-glance-spark-line" vectorEffect="non-scaling-stroke" />
            </>
          ) : null}
        </svg>
        {lastPoint ? (
          <span
            className="ade-glance-spark-now"
            style={{ left: `${(lastPoint.x / SPARK_W) * 100}%`, top: `${(lastPoint.y / SPARK_H) * 100}%` }}
            aria-hidden
          />
        ) : null}
        <span className="ade-glance-spark-hits">
          {Array.from({ length: DAYS }, (_, day) => (
            <span
              key={day}
              className="ade-glance-spark-day"
              data-today={day === DAYS - 1 ? "true" : undefined}
              title={shown?.days[day]?.length ? shown.days[day]!.map((part) => `${humanizeProvider(part.provider)} ${formatTokens(part.tokens)}`).join(", ") : undefined}
            />
          ))}
        </span>
      </span>
    </GlanceCard>
  );
}
