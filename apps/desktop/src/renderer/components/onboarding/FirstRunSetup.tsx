import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  CaretDown,
  Check,
  CircleNotch,
  FolderSimple,
  GithubLogo,
  Plus,
} from "@phosphor-icons/react";
import type {
  AiSettingsStatus,
  OnboardingProjectCandidate,
} from "../../../shared/types";
import { THIS_MACHINE_ID, THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { BRAND } from "../../../shared/brand";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { extractError } from "../../lib/format";
import { arePathsEqual } from "../../lib/pathUtils";
import { subscribeToolInstalled } from "../../lib/toolsCacheEvents";
import { captureOnboarding, onboardingCountBucket } from "../../onboarding/onboardingAnalytics";
import { useAppStore } from "../../state/appStore";
import { settingsMachineScope, SettingsMachineScopeProvider } from "../settings/SettingsMachineScope";
import type { SettingsProviderId } from "../settings/providers/types";
import { ProviderLogo } from "../shared/ProviderLogos";
import { Banner, noticeKindModel, type NoticeKind } from "../ui/notice";
import { firstRunAgents, firstRunAgentStatus, type FirstRunAgent, type FirstRunAgentStatus } from "./firstRunAgentModel";
import type { ChatListState } from "./FirstRunChatPicker";
import {
  addFirstRunProjects,
  folderCandidate,
  folderName,
  importCounts,
  listHeadline,
  pluralize,
  prefetchOnboardingDiscovery,
  ProjectRow,
  type FirstRunResult,
} from "./FirstRunFlow";
import "./firstRun.css";
import "./firstRunProjects.css";

const FirstRunAgentRail = lazy(() =>
  import("./FirstRunAgentRail").then((module) => ({ default: module.FirstRunAgentRail })),
);

type AgentTile = { agent: FirstRunAgent; status: FirstRunAgentStatus };

type DiscoveryState =
  | { phase: "loading" }
  | { phase: "ready"; machineName: string; projects: OnboardingProjectCandidate[] }
  | { phase: "unavailable" };

/**
 * Step 2 of Desktop first-run (and "Show me around again" replay): one
 * combined "Ready your workspace" card showing auto-detected local coding
 * agents/CLIs + auto-detected recent git projects pre-checked, finishing
 * straight onto Chat-First Home with the top imported project pre-selected.
 */
export function FirstRunSetup({
  skipAgents = false,
  onDone,
  onSkip,
}: {
  skipAgents?: boolean;
  onDone: (result: FirstRunResult) => void;
  onSkip: () => void;
}) {
  const remoteTab = useAppStore((state) => state.projectBinding?.kind === "remote");
  const showAgents = !skipAgents && !remoteTab;

  // ── Agents status ──────────────────────────────────────────────────
  const [aiStatus, setAiStatus] = useState<AiSettingsStatus | null>(null);
  const [aiFailed, setAiFailed] = useState(false);
  const [connectAgentsOpen, setConnectAgentsOpen] = useState(false);
  const [agentOrder, setAgentOrder] = useState<SettingsProviderId[] | null>(null);
  const aiLoadingRef = useRef(false);
  const aiPendingRef = useRef(false);

  // ── Projects discovery ─────────────────────────────────────────────
  const [discovery, setDiscovery] = useState<DiscoveryState>({ phase: "loading" });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState<Set<string>>(new Set());
  const [excluded, setExcluded] = useState<Map<string, Set<string>>>(new Map());
  const [chatLists, setChatLists] = useState<Record<string, ChatListState>>({});
  const [pickerRoot, setPickerRoot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; kind: NoticeKind } | null>(null);
  const [discoveryRetry, setDiscoveryRetry] = useState(0);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const [gateEl, setGateEl] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setGateEl(cardRef.current?.closest<HTMLElement>(".ade-gate") ?? null);
  }, []);

  const machineName = discovery.phase === "ready" ? discovery.machineName : null;
  const scope = useMemo(
    () =>
      settingsMachineScope({
        machineId: THIS_MACHINE_ID,
        machineName: machineName ?? THIS_MACHINE_NAME,
        target: { kind: "this" },
        isThisMachine: true,
        isActiveBinding: true,
        online: true,
      }),
    [machineName],
  );
  const pinRef = useRef(scope.pin);
  pinRef.current = scope.pin;

  const refreshAgents = useCallback(async () => {
    if (!showAgents) return;
    if (aiLoadingRef.current) {
      aiPendingRef.current = true;
      return;
    }
    aiLoadingRef.current = true;
    try {
      do {
        aiPendingRef.current = false;
        try {
          const next = await window.ade.ai.getStatus(undefined, pinRef.current);
          setAiStatus(next);
          setAiFailed(false);
        } catch {
          setAiFailed(true);
        }
      } while (aiPendingRef.current);
    } finally {
      aiLoadingRef.current = false;
    }
  }, [showAgents]);

  useEffect(() => {
    if (!showAgents) return undefined;
    void refreshAgents();
    const onFocus = () => void refreshAgents();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshAgents, showAgents]);

  const opencodeMissing = aiStatus != null && aiStatus.opencodeBinaryInstalled !== true;
  useEffect(() => {
    if (!showAgents || !opencodeMissing) return undefined;
    const unsubscribe = subscribeToolInstalled("opencode", () => void refreshAgents());
    void refreshAgents();
    return unsubscribe;
  }, [opencodeMissing, refreshAgents, showAgents]);

  const agents = useMemo(() => firstRunAgents(), []);
  const tiles = useMemo<AgentTile[]>(
    () => agents.map((agent) => ({ agent, status: firstRunAgentStatus(agent, aiStatus, aiFailed) })),
    [agents, aiFailed, aiStatus],
  );
  const agentsSettled = aiStatus != null || aiFailed;
  useEffect(() => {
    if (!agentsSettled || agentOrder) return;
    const rank = (tile: AgentTile) => (tile.status.state === "connected" ? 0 : 1);
    setAgentOrder([...tiles].sort((a, b) => rank(a) - rank(b)).map((tile) => tile.agent.id));
  }, [agentOrder, agentsSettled, tiles]);

  const { connectedTiles, primaryTiles, laterTiles } = useMemo(() => {
    const position = (id: SettingsProviderId) => {
      const index = agentOrder?.indexOf(id) ?? -1;
      return index < 0 ? Number.MAX_SAFE_INTEGER : index;
    };
    const below = (tile: AgentTile) =>
      tile.status.state === "later" || (tile.status.state === "checking" && tile.agent.signIn === "settings");
    const primary = tiles
      .filter((tile) => !below(tile))
      .sort((a, b) => position(a.agent.id) - position(b.agent.id));
    const later = tiles.filter(below);
    const connected = primary.filter((tile) => tile.status.state === "connected");
    return { connectedTiles: connected, primaryTiles: primary, laterTiles: later };
  }, [agentOrder, tiles]);

  // ── Discover local git projects ────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    const req = prefetchOnboardingDiscovery();
    if (!req) {
      setDiscovery({ phase: "unavailable" });
      return;
    }
    void req
      .then((result) => {
        if (cancelled) return;
        setDiscovery({ phase: "ready", machineName: result.machineName, projects: result.projects });
        setSelected(
          new Set(
            result.projects
              .filter((project) => project.suggested && !project.inAde)
              .map((project) => project.rootPath),
          ),
        );
      })
      .catch(() => {
        if (!cancelled) {
          console.warn("[onboarding] project discovery failed");
          setDiscovery({ phase: "unavailable" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [discoveryRetry]);

  const projects = discovery.phase === "ready" ? discovery.projects : [];
  const addable = useMemo(() => projects.filter((project) => !project.inAde), [projects]);
  const inAdeCount = projects.length - addable.length;
  const chosen = useMemo(
    () => addable.filter((project) => selected.has(project.rootPath)),
    [addable, selected],
  );
  const importingInAde = useMemo(
    () => projects.filter((project) => project.inAde && importing.has(project.rootPath)),
    [importing, projects],
  );

  const toggle = useCallback((rootPath: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(rootPath)) next.delete(rootPath);
      else next.add(rootPath);
      return next;
    });
  }, []);

  const setChatSelection = useCallback((rootPath: string, inAde: boolean, leftOut: ReadonlySet<string> | null) => {
    setImporting((current) => {
      if (current.has(rootPath) === (leftOut !== null)) return current;
      const next = new Set(current);
      if (leftOut) next.add(rootPath);
      else next.delete(rootPath);
      return next;
    });
    setExcluded((current) => {
      if (!current.has(rootPath) && !leftOut?.size) return current;
      const next = new Map(current);
      if (leftOut?.size) next.set(rootPath, new Set(leftOut));
      else next.delete(rootPath);
      return next;
    });
    if (leftOut && !inAde) setSelected((picked) => (picked.has(rootPath) ? picked : new Set(picked).add(rootPath)));
  }, []);
  const setImport = useCallback(
    (rootPath: string, on: boolean, inAde: boolean) => setChatSelection(rootPath, inAde, on ? new Set() : null),
    [setChatSelection],
  );

  const chatListsRef = useRef(chatLists);
  chatListsRef.current = chatLists;
  const loadChats = useCallback((rootPath: string) => {
    const existing = chatListsRef.current[rootPath];
    if (existing && existing.phase !== "error") return;
    const setList = (state: ChatListState) => {
      chatListsRef.current = { ...chatListsRef.current, [rootPath]: state };
      setChatLists((current) => ({ ...current, [rootPath]: state }));
    };
    const list = window.ade.app.listOnboardingProjectChats;
    if (!isAdeAvailable(list)) {
      setList({ phase: "error" });
      return;
    }
    setList({ phase: "loading" });
    void list(rootPath).then(
      (chats) => setList({ phase: "ready", chats }),
      () => setList({ phase: "error" }),
    );
  }, []);

  const togglePicker = useCallback((rootPath: string) => {
    setPickerRoot((current) => (current === rootPath ? null : rootPath));
    loadChats(rootPath);
  }, [loadChats]);
  const closePicker = useCallback(() => setPickerRoot(null), []);

  const allSelected = addable.length > 0 && chosen.length === addable.length;
  const toggleAll = useCallback(() => {
    setSelected(allSelected ? new Set() : new Set(addable.map((project) => project.rootPath)));
  }, [addable, allSelected]);

  const addFolder = useCallback(async () => {
    const folder = await window.ade.project.chooseDirectory({ title: "Add a project" }).catch(() => null);
    if (!folder) return;
    setError(null);
    const resolve = window.ade.app.resolveOnboardingFolder;
    let candidate: OnboardingProjectCandidate | null;
    try {
      candidate = isAdeAvailable(resolve) ? await resolve(folder) : folderCandidate(folder);
    } catch (cause) {
      setError({ message: extractError(cause), kind: "failure" });
      return;
    }
    if (!candidate) {
      setError({ message: `${folderName(folder)} isn't in a git project. Choose the folder of a git checkout.`, kind: "status" });
      return;
    }
    const isCandidate = (project: OnboardingProjectCandidate) => arePathsEqual(project.rootPath, candidate.rootPath);
    const target = (discovery.phase === "ready" ? discovery.projects.find(isCandidate) : undefined) ?? candidate;
    setDiscovery((current) => (
      current.phase !== "ready" || current.projects.some(isCandidate)
        ? current
        : { ...current, projects: [...current.projects, candidate] }
    ));
    if (!target.inAde) setSelected((current) => new Set(current).add(target.rootPath));
  }, [discovery]);

  const finish = useCallback(async (fromGithub = false) => {
    if (showAgents && aiStatus != null && !aiFailed) {
      captureOnboarding("onboarding_agents_done", { count_bucket: onboardingCountBucket(connectedTiles.length) });
    }
    const next = fromGithub ? { fromGithub } : {};
    if (!chosen.length && !importingInAde.length) {
      onDone({ rootPaths: [], ...next });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onDone({ ...(await addFirstRunProjects([...chosen, ...importingInAde], importing, excluded)), ...next });
    } catch (cause) {
      setError({ message: extractError(cause), kind: "failure" });
      setBusy(false);
    }
  }, [aiFailed, aiStatus, chosen, connectedTiles.length, excluded, importing, importingInAde, onDone, showAgents]);

  const chatTotal = [...chosen, ...importingInAde].reduce(
    (sum, project) => sum + (importing.has(project.rootPath)
      ? importCounts(project, chatLists[project.rootPath], excluded.get(project.rootPath)).included
      : 0),
    0,
  );

  return (
    <div ref={cardRef} className="ade-glass-card ade-fr-projects ade-fr-setup" data-testid="first-run-setup">
      <header className="ade-fr-head">
        <span className="ade-fr-eyebrow">{machineName ? `Set up ${machineName}` : "Set up this computer"}</span>
        <h1 className="ade-fr-title">Ready your workspace</h1>
        <p className="ade-fr-sub">
          {BRAND.NAME} checked your local agents and recent git projects. Pick what you want ready to chat with.
        </p>
      </header>

      {showAgents ? (
        <section className="ade-fr-list ade-fr-setup-agents" aria-label="Coding agents on this computer">
          <div className="ade-fr-list-head">
            <span>
              {!agentsSettled
                ? "Checking local agents…"
                : connectedTiles.length > 0
                  ? `${pluralize(connectedTiles.length, "agent", "agents")} ready on this computer`
                  : "No local CLI signed in yet — free models are ready"}
            </span>
            <button
              type="button"
              className="ade-fr-text-btn ade-fr-setup-expand"
              aria-expanded={connectAgentsOpen}
              onClick={() => setConnectAgentsOpen((value) => !value)}
            >
              <span>{connectAgentsOpen ? "Hide agents" : connectedTiles.length > 0 ? "Connect more" : "Connect an agent"}</span>
              <CaretDown size={11} weight="bold" className={connectAgentsOpen ? "rotate-180 transition-transform" : "transition-transform"} aria-hidden />
            </button>
          </div>
          {!connectAgentsOpen ? (
            <div className="ade-fr-setup-agent-chips">
              {!agentsSettled ? (
                <span className="ade-fr-setup-agent-muted">
                  <CircleNotch size={12} className="animate-spin" aria-hidden /> Detecting installed CLIs…
                </span>
              ) : connectedTiles.length > 0 ? (
                connectedTiles.map(({ agent }) => (
                  <span key={agent.id} className="ade-fr-setup-agent-chip" data-connected="true" data-logo={agent.logo}>
                    <ProviderLogo family={agent.logo} size={14} />
                    <span>{agent.label}</span>
                    <Check size={11} weight="bold" className="ade-fr-setup-agent-check" aria-hidden />
                  </span>
                ))
              ) : (
                <span className="ade-fr-setup-agent-muted">
                  You can start chatting right away with free models, or sign in to Claude, Codex, or Cursor anytime.
                </span>
              )}
            </div>
          ) : (
            <div className="ade-fr-setup-rail-wrap">
              <SettingsMachineScopeProvider scope={scope}>
                <Suspense fallback={<div className="ade-fr-setup-agent-chips"><CircleNotch size={14} className="animate-spin" /></div>}>
                  <FirstRunAgentRail
                    primary={primaryTiles}
                    later={laterTiles}
                    onChanged={() => void refreshAgents()}
                  />
                </Suspense>
              </SettingsMachineScopeProvider>
            </div>
          )}
        </section>
      ) : null}

      <section className="ade-fr-list" aria-label="Projects found on this computer">
        <div className="ade-fr-list-head">
          <span>{listHeadline(discovery.phase === "loading", projects.length, addable.length, inAdeCount)}</span>
          {addable.length > 1 ? (
            <button type="button" className="ade-fr-text-btn" onClick={toggleAll}>
              {allSelected ? "Select none" : "Select all"}
            </button>
          ) : null}
        </div>

        <div className="ade-fr-rows" role="group" aria-label="Projects to add">
          {discovery.phase === "loading"
            ? [0, 1, 2].map((index) => <div key={index} className="ade-fr-row ade-fr-row--skeleton" aria-hidden="true" />)
            : projects.map((project, index) => (
                <ProjectRow
                  key={project.rootPath}
                  project={project}
                  checked={project.inAde || selected.has(project.rootPath)}
                  importing={importing.has(project.rootPath)}
                  excluded={excluded.get(project.rootPath)}
                  chatList={chatLists[project.rootPath]}
                  pickerOpen={pickerRoot === project.rootPath}
                  gateEl={gateEl}
                  onToggle={toggle}
                  onSetImport={setImport}
                  onSetChatSelection={setChatSelection}
                  onTogglePicker={togglePicker}
                  onClosePicker={closePicker}
                  index={index}
                />
              ))}
          {discovery.phase === "unavailable" ? (
            <div className="ade-fr-empty">
              <span>Couldn't load projects from this computer.</span>
              <button type="button" className="ade-fr-text-btn" onClick={() => setDiscoveryRetry((value) => value + 1)}>
                Try again
              </button>
            </div>
          ) : null}
          {discovery.phase === "ready" && !projects.length ? (
            <div className="ade-fr-empty">
              <FolderSimple size={18} />
              <span>Choose a folder with a git repository, or add one later from Home.</span>
            </div>
          ) : null}
        </div>

        <div className="ade-fr-adds">
          <button type="button" className="ade-fr-add" onClick={() => void addFolder()} disabled={busy}>
            <Plus size={13} weight="bold" />
            Add another folder
          </button>
          <button type="button" className="ade-fr-add" onClick={() => void finish(true)} disabled={busy}>
            <GithubLogo size={14} />
            Open a project from GitHub
          </button>
        </div>
      </section>

      {error ? (
        <Banner
          layout="inline"
          style={{ marginTop: 14 }}
          model={{
            id: "first-run-setup-error",
            ...noticeKindModel(error.kind, error.kind === "failure" ? { surface: "first_run_projects" } : undefined),
            title: error.message,
            dismiss: { onDismiss: () => setError(null) },
          }}
        />
      ) : null}

      <footer className="ade-fr-foot">
        <button type="button" className="ade-glass-link" onClick={onSkip} disabled={busy}>
          Skip
        </button>
        <span className="ade-fr-summary" aria-live="polite">
          {[
            chosen.length ? pluralize(chosen.length, "project", "projects") : null,
            chatTotal ? `${pluralize(chatTotal, "chat", "chats")} to import` : null,
          ].filter(Boolean).join(" · ") || null}
        </span>
        <button
          type="button"
          className="ade-glass-primary ade-fr-cta"
          data-testid="first-run-setup-submit"
          onClick={() => void finish()}
          disabled={busy || discovery.phase === "loading"}
          autoFocus
        >
          {busy ? <CircleNotch size={15} weight="bold" className="animate-spin" /> : null}
          Start chatting
          {busy ? null : <ArrowRight size={16} weight="bold" className="ade-glass-primary-arrow" />}
        </button>
      </footer>
    </div>
  );
}
