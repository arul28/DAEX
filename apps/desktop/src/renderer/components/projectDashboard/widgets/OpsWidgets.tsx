import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Camera, Cpu, DeviceMobile, Globe, Play, Robot, TerminalWindow } from "@phosphor-icons/react";
import type { ComputerUseArtifactView } from "../../../../shared/types";
import type { MachineStats } from "../../../../shared/types/machineStats";
import { PROOF_LISTING_ARTIFACT_FILTER } from "../../../../shared/types/computerUseArtifacts";
import { isSameProject } from "../../../../shared/botRegistry";
import { useAppStore } from "../../../state/appStore";
import { botActivityLine, useBotsById } from "../../../state/botsStore";
import { useProjectMachines } from "../../../state/projectMachines";
import { useMachineStatsMap } from "../../../state/machineStats";
import { BotAvatar } from "../../bots/avatar/BotAvatar";
import { scoutRoute, useOpenProjectNote } from "../../bots/useMainScout";
import { ChatRuntimeScopeProvider } from "../../chat/ChatRuntimeScope";
import { isVideoArtifact, useArtifactPreview } from "../../chat/useArtifactPreview";
import { useActiveRefresh, useProjectDashboardData } from "../projectDashboardData";
import { ProjectWidgetCard, type ProjectWidgetProps, WidgetList, LIST_RENDER_CAP } from "./ProjectWidgetCard";
import { Gauge, MachineGlyph, Meter, formatAge } from "./visuals";

// ── Scouts: each scout's face, what it is doing, and whether it waits on you ──

export function ScoutsWidget({ item, expanded }: ProjectWidgetProps) {
  const { actions } = useProjectDashboardData();
  const note = useOpenProjectNote();
  const byId = useBotsById();
  const scouts = useMemo(() => {
    const list = [...byId.values()].filter((bot) => isSameProject(bot.project, note ?? undefined));
    // Waiting on you, then working, then the most recent reply.
    return list.sort((a, b) =>
      Number(b.status?.needsYou === true) - Number(a.status?.needsYou === true)
      || Number(b.status?.working === true) - Number(a.status?.working === true)
      || (b.status?.lastReplyAt ?? "").localeCompare(a.status?.lastReplyAt ?? ""));
  }, [byId, note]);
  const shown = scouts.slice(0, expanded ? scouts.length : LIST_RENDER_CAP);
  const now = Date.now();

  return (
    <ProjectWidgetCard item={item} icon={Robot} title="Scouts" count={scouts.length || null} expanded={expanded}>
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
                {Number.isFinite(replied) ? <span className="pd-row-ago">{formatAge(now - replied)}</span> : null}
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

function useRunningRows(active: boolean): { rows: RunningRow[]; loaded: boolean } {
  const pin = useAppStore((s) => s.projectBinding);
  const projectRoot = useAppStore((s) => s.project?.rootPath ?? null);
  const lanes = useAppStore((s) => s.lanes);
  const [state, setState] = useState<{ rows: RunningRow[]; loaded: boolean }>({ rows: [], loaded: false });
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const lanesRef = useRef(lanes);
  lanesRef.current = lanes;
  const liveRef = useRef(true);
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);
  const pinKey = pin?.key ?? null;

  const load = useCallback(() => {
    const currentPin = pinRef.current;
    const laneName = (id: string | null | undefined) => (id ? lanesRef.current.find((lane) => lane.id === id)?.name ?? null : null);
    const servers = window.ade?.builtInBrowser?.getDevServers;
    const devices = window.ade?.iosSimulator?.deviceList;
    void Promise.allSettled([
      servers ? servers({}, currentPin) : Promise.resolve(null),
      devices ? devices({ installed: true }, currentPin) : Promise.resolve(null),
    ]).then(([serverResult, deviceResult]) => {
      if (!liveRef.current || pinRef.current?.key !== currentPin?.key) return;
      const rows: RunningRow[] = [];
      if (serverResult.status === "fulfilled" && serverResult.value) {
        for (const server of serverResult.value.servers ?? []) {
          // A server found by another project's terminal belongs to that project.
          if (projectRoot && server.source.projectRoot && server.source.projectRoot !== projectRoot && currentPin?.kind !== "remote") continue;
          rows.push({
            kind: "server",
            id: `server:${server.source.laneId ?? ""}:${server.port}`,
            port: server.port,
            url: server.url,
            laneName: laneName(server.source.laneId),
            since: Date.parse(server.detectedAt) || Date.now(),
          });
        }
      }
      if (deviceResult.status === "fulfilled" && deviceResult.value) {
        const owners = new Map((deviceResult.value.owners ?? []).map((owner) => [owner.udid, owner]));
        for (const sim of deviceResult.value.installed ?? []) {
          if (sim.state !== "Booted") continue;
          rows.push({ kind: "sim", id: `sim:${sim.udid}`, name: sim.name, runtime: sim.runtime.replace(/^com\.apple\.CoreSimulator\.SimRuntime\./, "").replace(/-/g, " "), laneName: owners.get(sim.udid)?.laneName ?? null });
        }
      }
      setState({ rows, loaded: true });
    });
  }, [projectRoot]);
  useEffect(() => setState({ rows: [], loaded: false }), [pinKey, projectRoot]);
  useActiveRefresh(load, active, `${pinKey}|${projectRoot}`);
  return state;
}

export function RunningHereWidget({ item, expanded }: ProjectWidgetProps) {
  const { actions, active } = useProjectDashboardData();
  const { rows, loaded } = useRunningRows(active);
  const shown = rows.slice(0, expanded ? rows.length : LIST_RENDER_CAP);

  return (
    <ProjectWidgetCard item={item} icon={TerminalWindow} title="Running here" count={rows.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <div className="pd-empty">{loaded ? "No dev server or simulator is running." : "Looking for running servers…"}</div>
      ) : (
        <WidgetList item={item} expanded={expanded} total={rows.length}>
          {shown.map((row) =>
            row.kind === "server" ? (
              <button key={row.id} type="button" role="listitem" className="pd-row pdw-run-row" onClick={() => actions.openUrl(row.url)}>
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
                <span className="pd-row-ago">{formatAge(Date.now() - row.since)}</span>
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
        {Number.isFinite(created) ? <span className="kit-num">{formatAge(Date.now() - created)}</span> : null}
      </span>
    </button>
  );
}

export function LatestProofWidget({ item, expanded }: ProjectWidgetProps) {
  const { actions, active } = useProjectDashboardData();
  const pin = useAppStore((s) => s.projectBinding);
  const [artifacts, setArtifacts] = useState<ComputerUseArtifactView[] | null>(null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const requestRef = useRef(0);
  useEffect(() => () => {
    requestRef.current += 1;
  }, []);
  const load = useCallback(() => {
    const currentPin = pinRef.current;
    const list = window.ade?.computerUse?.listArtifacts;
    if (!currentPin || !list) {
      setArtifacts([]);
      return;
    }
    const request = ++requestRef.current;
    list({ ...PROOF_LISTING_ARTIFACT_FILTER, limit: 24 }, currentPin)
      .then((rows) => {
        if (requestRef.current !== request) return;
        setArtifacts(rows.filter((row) => row.workflowState !== "dismissed" && (row.kind === "screenshot" || row.kind === "video_recording")));
      })
      .catch(() => {
        if (requestRef.current === request) setArtifacts((current) => current ?? []);
      });
  }, []);
  // Another project's proof never shows under this one while the new list loads.
  useEffect(() => setArtifacts(null), [pinKey]);
  useActiveRefresh(load, active, pinKey);

  const rows = artifacts ?? [];
  const shown = rows.slice(0, expanded ? 24 : 8);
  const openFor = (artifact: ComputerUseArtifactView) => {
    const chat = artifact.links.find((link) => link.ownerKind === "chat_session");
    if (chat) actions.openChat(chat.ownerId);
  };

  return (
    <ProjectWidgetCard item={item} icon={Camera} title="Latest proof" count={rows.length || null} expanded={expanded}>
      {artifacts == null ? (
        <div className="pd-empty">Reading proof…</div>
      ) : shown.length === 0 ? (
        <div className="pd-empty">No screenshots or recordings yet.</div>
      ) : (
        <ChatRuntimeScopeProvider pin={pin} binding={pin} laneId={null} sessionId={null}>
          <div className="pdw-proof-grid" data-expanded={expanded ? "true" : undefined}>
            {shown.map((artifact) => (
              <ProofTile key={artifact.id} artifact={artifact} onOpen={() => openFor(artifact)} />
            ))}
          </div>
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

  return (
    <ProjectWidgetCard item={item} icon={Cpu} title="Machine health" count={holders.length || null} expanded={expanded}>
      {shown.length === 0 ? (
        <div className="pd-empty">No machine holds this project yet.</div>
      ) : (
        <div className="pdw-machines">
          {shown.map((machine) => {
            const reading = stats.get(machine.machineId);
            const kind = machine.isAdeCloud ? "cloud" : machine.isThisMachine ? "local" : "remote";
            const mem = reading ? memoryPct(reading) : null;
            const diskPct = reading?.disk && reading.disk.totalBytes > 0 ? ((reading.disk.totalBytes - reading.disk.freeBytes) / reading.disk.totalBytes) * 100 : null;
            return (
              <div key={machine.machineId} className="pdw-machine" data-online={machine.online ? "true" : "false"}>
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
    </ProjectWidgetCard>
  );
}
