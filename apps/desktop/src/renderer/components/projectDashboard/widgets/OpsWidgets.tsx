import { useMemo, useRef } from "react";
import { Camera, Cpu, DeviceMobile, Globe, Play, Robot, TerminalWindow } from "@phosphor-icons/react";
import type { ComputerUseArtifactView, DevServerRecord, OpenProjectBinding } from "../../../../shared/types";
import { laneDisplayName } from "../../../../shared/laneDisplayName";
import { openLinkFromUi } from "../../../lib/openExternal";
import { arePathsEqual } from "../../../lib/pathUtils";
import { relativeTimeShort } from "../../home/widgets/widgetHooks";
import type { MachineStats } from "../../../../shared/types/machineStats";
import { PROOF_LISTING_ARTIFACT_FILTER } from "../../../../shared/types/computerUseArtifacts";
import { scoutsOfProject } from "../../../../shared/botRegistry";
import { useAppStore } from "../../../state/appStore";
import { botActivityLine, botsSnapshot, useBotsById } from "../../../state/botsStore";
import { useProjectMachines } from "../../../state/projectMachines";
import { useMachineStatsMap } from "../../../state/machineStats";
import { BotAvatar } from "../../bots/avatar/BotAvatar";
import { scoutRoute, useOpenProjectNote } from "../../bots/useMainScout";
import { ChatRuntimeScopeProvider } from "../../chat/ChatRuntimeScope";
import { isVideoArtifact, useArtifactPreview } from "../../chat/useArtifactPreview";
import { usePinnedActiveRead, useProjectDashboardData } from "../projectDashboardData";
import { ProjectWidgetCard, WidgetMoreFooter, WidgetReadState, useTileOverflow, type ProjectWidgetProps, WidgetList, LIST_RENDER_CAP } from "./ProjectWidgetCard";
import { Gauge, MachineGlyph, Meter } from "./visuals";

// ── Scouts: each scout's face, what it is doing, and whether it waits on you ──

export function ScoutsWidget({ item, expanded }: ProjectWidgetProps) {
  const { actions } = useProjectDashboardData();
  const note = useOpenProjectNote();
  const byId = useBotsById();
  const scouts = useMemo(() => {
    // The registry's own lookup, so a scout still under a renamed repository's old address is included.
    const list = note ? scoutsOfProject({ bots: [...byId.values()], deleted: botsSnapshot().deleted }, note).scouts : [];
    // Waiting on you, then working, then the most recent reply.
    return list.sort((a, b) =>
      Number(b.status?.needsYou === true) - Number(a.status?.needsYou === true)
      || Number(b.status?.working === true) - Number(a.status?.working === true)
      || (b.status?.lastReplyAt ?? "").localeCompare(a.status?.lastReplyAt ?? ""));
  }, [byId, note]);
  const shown = scouts.slice(0, expanded ? scouts.length : LIST_RENDER_CAP);
  const now = Date.now();

  return (
    <ProjectWidgetCard icon={Robot} title="Scouts" count={scouts.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <div className="pd-empty">No scout works on this project yet.</div>
      ) : (
        <WidgetList item={item} expanded={expanded} total={scouts.length}>
          {shown.map((bot) => {
            const status = bot.status;
            const state = status?.needsYou ? "needs_you" : status?.working ? "working" : "idle";
            const line = botActivityLine(status) ?? (bot.kind === "cto" ? "The project's CTO" : "Resting");
            const replied = status?.lastReplyAt ? Date.parse(status.lastReplyAt) : NaN;
            return (
              <button key={bot.id} type="button" role="listitem" className="pd-row pdw-scout-row" data-state={state} onClick={() => actions.openRoute(scoutRoute(bot.id))}>
                <span className="pdw-scout-face">
                  <BotAvatar look={bot.look} size={30} state={state === "working" ? "thinking" : "still"} />
                </span>
                <div className="pd-row-main">
                  <div className="pd-row-title">{bot.name}</div>
                  <div className="pdw-sub">
                    {state === "needs_you" ? <span className="pdw-needs">Needs you</span> : state === "working" ? <span className="pdw-working">Working</span> : null}
                    <span className="pdw-sub-text">{line}</span>
                  </div>
                </div>
                {Number.isFinite(replied) ? <span className="pd-row-ago">{relativeTimeShort(replied, now)}</span> : null}
              </button>
            );
          })}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

// ── Running here: dev servers by port, and booted simulators ──

type RunningRow =
  | { kind: "server"; id: string; port: number; url: string; laneName: string | null; since: number }
  | { kind: "sim"; id: string; name: string; runtime: string; laneName: string | null };

type RunningRead = {
  servers: DevServerRecord[];
  sims: Array<{ udid: string; name: string; runtime: string; laneName: string | null }>;
};

/** Dev servers and booted simulators on the project's machine. Both reads may fail on their own; a failure of both fails the read. */
async function readRunning(pin: OpenProjectBinding | null): Promise<RunningRead> {
  const servers = window.ade?.builtInBrowser?.getDevServers;
  const devices = window.ade?.iosSimulator?.deviceList;
  const [serverResult, deviceResult] = await Promise.allSettled([
    servers ? servers({}, pin) : Promise.resolve(null),
    devices ? devices({ installed: true }, pin) : Promise.resolve(null),
  ]);
  // Dev servers are the card's main fact: a failed server read fails the card
  // (with Retry) rather than saying nothing runs. Simulators are a bonus that
  // can be missing (Windows, Linux) without failing it.
  if (serverResult.status === "rejected") throw serverResult.reason;
  const owners = new Map((deviceResult.status === "fulfilled" ? deviceResult.value?.owners ?? [] : []).map((owner) => [owner.udid, owner]));
  return {
    servers: serverResult.status === "fulfilled" ? serverResult.value?.servers ?? [] : [],
    sims: (deviceResult.status === "fulfilled" ? deviceResult.value?.installed ?? [] : [])
      .filter((sim) => sim.state === "Booted")
      .map((sim) => ({ udid: sim.udid, name: sim.name, runtime: sim.runtime, laneName: owners.get(sim.udid)?.laneName ?? null })),
  };
}

function simRuntimeLabel(runtime: string): string {
  return runtime.replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, "").replace(/-/g, " ");
}

export function RunningHereWidget({ item, expanded }: ProjectWidgetProps) {
  const { active } = useProjectDashboardData();
  const pin = useAppStore((s) => s.projectBinding);
  const lanes = useAppStore((s) => s.lanes);
  // The machine's own path for this project: a remote tab's root is that machine's path.
  const projectRoot = useAppStore((s) => s.projectBinding?.rootPath ?? s.project?.rootPath ?? null);
  const { data, failed, retry } = usePinnedActiveRead("running-here", readRunning, active, projectRoot ?? "");
  const rows = useMemo<RunningRow[]>(() => {
    if (!data) return [];
    const laneName = (id: string | null | undefined) => {
      const lane = id ? lanes.find((entry) => entry.id === id) : null;
      return lane ? laneDisplayName(lane) : null;
    };
    const servers: RunningRow[] = data.servers
      // A server found by another project's terminal belongs to that project.
      .filter((server) => !projectRoot || !server.source.projectRoot || arePathsEqual(server.source.projectRoot, projectRoot))
      .map((server) => ({
        kind: "server",
        id: `server:${server.source.laneId ?? ""}:${server.port}`,
        port: server.port,
        url: server.url,
        laneName: laneName(server.source.laneId),
        since: Date.parse(server.detectedAt) || Date.now(),
      }));
    const sims: RunningRow[] = data.sims.map((sim) => ({ kind: "sim", id: `sim:${sim.udid}`, name: sim.name, runtime: simRuntimeLabel(sim.runtime), laneName: sim.laneName }));
    return [...servers, ...sims];
  }, [data, lanes, projectRoot]);
  const shown = rows.slice(0, expanded ? rows.length : LIST_RENDER_CAP);
  const now = Date.now();

  return (
    <ProjectWidgetCard icon={TerminalWindow} title="Running here" count={rows.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <WidgetReadState loaded={data != null} failed={failed} retry={retry} loading="Looking for running servers…" empty="No dev server or simulator is running." />
      ) : (
        <WidgetList item={item} expanded={expanded} total={rows.length}>
          {shown.map((row) =>
            row.kind === "server" ? (
              // Opened the way a terminal link is: a remote machine's localhost goes through DAEX's tunnel.
              <button key={row.id} type="button" role="listitem" className="pd-row pdw-run-row" onClick={() => openLinkFromUi(row.url, null, { runtimePin: pin })}>
                <span className="pdw-port kit-num">
                  <i aria-hidden />:{row.port}
                </span>
                <div className="pd-row-main">
                  <div className="pd-row-title">{row.url.replace(/^https?:\/\//, "")}</div>
                  <div className="pdw-sub">
                    <Globe size={11} aria-hidden />
                    <span className="pdw-sub-text">{row.laneName ?? "Dev server"}</span>
                  </div>
                </div>
                <span className="pd-row-ago">{relativeTimeShort(row.since, now)}</span>
              </button>
            ) : (
              <div key={row.id} role="listitem" className="pd-row pdw-run-row">
                <span className="pdw-port" data-kind="sim">
                  <DeviceMobile size={15} aria-hidden />
                </span>
                <div className="pd-row-main">
                  <div className="pd-row-title">{row.name}</div>
                  <div className="pdw-sub">
                    <span className="pdw-sub-text">{row.runtime}</span>
                    {row.laneName ? <span className="pdw-sub-text">{row.laneName}</span> : null}
                  </div>
                </div>
              </div>
            ),
          )}
        </WidgetList>
      )}
    </ProjectWidgetCard>
  );
}

// ── Latest proof: the pictures themselves ──

function ProofTile({ artifact, onOpen }: { artifact: ComputerUseArtifactView; onOpen: () => void }) {
  const remote = useAppStore((s) => s.projectBinding?.kind === "remote");
  const { containerRef, preview, onMediaError } = useArtifactPreview<HTMLButtonElement>(artifact, !remote);
  const video = isVideoArtifact(artifact);
  const created = Date.parse(artifact.createdAt);
  return (
    <button ref={containerRef} type="button" className="pdw-proof" onClick={onOpen} title={artifact.title}>
      {preview && !video ? <img src={preview} alt={artifact.title} loading="lazy" onError={onMediaError} /> : null}
      {preview && video ? <video src={preview} muted preload="metadata" onError={onMediaError} /> : null}
      {!preview ? <Camera size={18} className="pdw-proof-empty" aria-hidden /> : null}
      {video ? (
        <span className="pdw-proof-badge">
          <Play size={9} weight="fill" aria-hidden />
        </span>
      ) : null}
      <span className="pdw-proof-cap">
        <span>{artifact.title}</span>
        {Number.isFinite(created) ? <span className="kit-num">{relativeTimeShort(created)}</span> : null}
      </span>
    </button>
  );
}

/** The project's newest screenshots and recordings, without the dismissed ones. */
async function readProof(pin: OpenProjectBinding | null): Promise<ComputerUseArtifactView[]> {
  const list = window.ade?.computerUse?.listArtifacts;
  if (!pin || !list) return [];
  const rows = await list({ ...PROOF_LISTING_ARTIFACT_FILTER, limit: 24 }, pin);
  return rows.filter((row) => row.workflowState !== "dismissed" && (row.kind === "screenshot" || row.kind === "video_recording"));
}

export function LatestProofWidget({ item, expanded }: ProjectWidgetProps) {
  const { actions, active } = useProjectDashboardData();
  const pin = useAppStore((s) => s.projectBinding);
  const { data: artifacts, failed, retry } = usePinnedActiveRead("latest-proof", readProof, active, "");

  const rows = artifacts ?? [];
  const shown = rows.slice(0, expanded ? 24 : 8);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const more = useTileOverflow(gridRef, rows.length, shown.length) && !expanded;
  const openFor = (artifact: ComputerUseArtifactView) => {
    const chat = artifact.links.find((link) => link.ownerKind === "chat_session");
    if (chat) actions.openChat(chat.ownerId);
  };

  return (
    <ProjectWidgetCard icon={Camera} title="Latest proof" count={rows.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <WidgetReadState loaded={artifacts != null} failed={failed} retry={retry} loading="Reading proof…" empty="No screenshots or recordings yet." />
      ) : (
        <ChatRuntimeScopeProvider pin={pin} binding={pin} laneId={null} sessionId={null}>
          <div ref={gridRef} className="pdw-proof-grid" data-expanded={expanded ? "true" : undefined} data-more={more ? "true" : undefined}>
            {shown.map((artifact) => (
              <ProofTile key={artifact.id} artifact={artifact} onOpen={() => openFor(artifact)} />
            ))}
          </div>
          {more ? <WidgetMoreFooter item={item} total={rows.length} /> : null}
        </ChatRuntimeScopeProvider>
      )}
    </ProjectWidgetCard>
  );
}

// ── Machine health: a gauge per machine that holds this project ──

const GB = 1024 ** 3;

function memoryPct(stats: MachineStats): number | null {
  const { totalBytes, availableBytes } = stats.memory;
  return totalBytes > 0 ? ((totalBytes - availableBytes) / totalBytes) * 100 : null;
}

export function MachineHealthWidget({ item, expanded }: ProjectWidgetProps) {
  const { active } = useProjectDashboardData();
  const { machines } = useProjectMachines(active);
  const holders = useMemo(() => machines.filter((machine) => machine.hasRepo !== false), [machines]);
  const requests = useMemo(() => holders.filter((m) => m.online).map((m) => ({ id: m.machineId, pin: m.pin })), [holders]);
  const { stats } = useMachineStatsMap(requests, active);
  const shown = holders.slice(0, expanded ? holders.length : 6);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const more = useTileOverflow(gridRef, holders.length, shown.length) && !expanded;

  return (
    <ProjectWidgetCard icon={Cpu} title="Machine health" count={holders.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <div className="pd-empty">No machine holds this project yet.</div>
      ) : (
        <div ref={gridRef} className="pdw-machines" data-more={more ? "true" : undefined}>
          {shown.map((machine) => {
            const reading = stats.get(machine.machineId);
            const kind = machine.isAdeCloud ? "cloud" : machine.isThisMachine ? "local" : "remote";
            const mem = reading ? memoryPct(reading) : null;
            const diskPct = reading?.disk && reading.disk.totalBytes > 0 ? ((reading.disk.totalBytes - reading.disk.freeBytes) / reading.disk.totalBytes) * 100 : null;
            return (
              <div key={machine.machineId} className="pdw-machine-tile" data-online={machine.online ? "true" : "false"}>
                <div className="pdw-machine-head">
                  <MachineGlyph kind={kind} size={12} />
                  <span className="pdw-machine-name">{machine.machineName}</span>
                  <i className="pdw-online" aria-label={machine.online ? "Online" : "Offline"} />
                </div>
                {machine.online ? (
                  <div className="pdw-machine-body">
                    <Gauge value={reading?.cpu.busyPercent ?? null} label="CPU" size={52} />
                    <div className="pdw-machine-meters">
                      <span className="pdw-meter-label">
                        Memory
                        <b className="kit-num">{reading ? `${((reading.memory.totalBytes - reading.memory.availableBytes) / GB).toFixed(0)}/${(reading.memory.totalBytes / GB).toFixed(0)} GB` : "–"}</b>
                      </span>
                      <Meter value={mem ?? 0} />
                      <span className="pdw-meter-label">
                        Disk
                        <b className="kit-num">{reading?.disk ? `${(reading.disk.freeBytes / GB).toFixed(0)} GB free` : "–"}</b>
                      </span>
                      <Meter value={diskPct ?? 0} />
                    </div>
                  </div>
                ) : (
                  <div className="pdw-machine-off">Offline</div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {more ? <WidgetMoreFooter item={item} total={holders.length} /> : null}
    </ProjectWidgetCard>
  );
}
