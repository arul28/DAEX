/**
 * A provider's Details on one computer, under that computer's scope: for
 * Claude and Codex how it picks among its accounts, the provider's own sign-in
 * when the Accounts box has none for it, then the state, models and
 * troubleshooting on the left and the provider's own settings, API keys and the
 * starting context on the right. Also the provider's own sign-in for a new
 * account (the body of "Add account"'s drawer), and an offline computer's note.
 *
 * On This computer it is the page's (`ProviderDetailPage`); on another, the
 * page's `OnComputer` renders it under that computer's scope.
 */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowsClockwise, CaretRight, Cube, MagnifyingGlass, Power, Pulse, SignIn, Star, Wrench } from "@phosphor-icons/react";
import { Link } from "react-router-dom";
import { BRAND } from "../../../../shared/brand";
import { COLORS, SANS_FONT } from "../../lanes/laneDesignTokens";
import { settingsRouteFor } from "../settingsManifest";
import { CopyReportButton, PathLine, ProviderErrorRow, normalizeProviderVersion, providerStatusColor } from "./providerUi";
import { computerStatus, NOT_SIGNED_IN_LABEL, SIGNED_IN_LABEL, UNKNOWN_LABEL, type MachineAccounts } from "./providerSignInView";
import type { AiProviderSignInCheck } from "../../../../shared/types";
import { ProviderContextPanel } from "./ProviderContextPanel";
import { providerStatusFor } from "./descriptors";
import { ComputerAccountSettings } from "./accounts/ComputerAccountSettings";
import { HarnessKeysCard, isKeyCardHarness } from "./accounts/ConnectionRows";
import { CLOUD_COMPUTER_PLACE, useKeyPlace } from "./keys/useAccountProviderKeys";
import { useDesktopHomeWithoutProject } from "../../../lib/desktopHome";
import { nativeModelsForProvider } from "../harnesses/harnessReach";
import { useThisMachineKeyRead } from "../../../state/accountProjectListStore";
import { CompactionSettings } from "./CompactionSettings";
import { providerSupportsManualCompact } from "../../../../shared/contextCompaction";
import { ProviderMachineSettingsPanel } from "./ProviderMachineSettingsPanel";
import { ProjectConfigNote } from "./ProjectConfigNote";
import { ProviderApiKeysPanel } from "./keys/ProviderApiKeysPanel";
import { extraKeyProviders } from "./keys/providerKeySpecs";
import { persistOpenCodeProviderBlock } from "./keys/openCodeCustomProviders";
import { withProjectSettingsBound } from "../ProjectCopyScope";
import { formatProviderDiagnosticsReport } from "./providerDiagnosticsReport";
import type { AcpSettingsProviderId, ProviderDescriptor, ProviderFact, ProviderStatusView, ProvidersViewContext } from "./types";
import { useSettingsMachineScope } from "../SettingsMachineScope";
import { isWebClientMode } from "../../../lib/webClientMode";
import { pinnedToolLine, usePinnedToolStatus, type PinnedToolLine, type PinnedToolStatusHandle } from "../../../hooks/usePinnedToolStatus";
import { PinnedToolStatusRow } from "./bodies/PinnedToolStatusRow";
import { signInMachineWords } from "./signInSheetParts";
import { ReportIssueButton } from "../../app/ReportIssueButton";
import { Banner, type BannerModel } from "../../ui/notice/Banner";
import type { NoticeAction } from "../../ui/notice/NoticeParts";
import { accountsOn, gapOf, ownComputersOf, providerWhere, signsInOnEach, type ProviderAccounts, type SignInComputer } from "./computers/computerSignInsModel";
import { SignInUsedOn } from "./computers/AccountComputersMenu";
import { useOpenOnComputer } from "./computers/AccountPlaces";
import { useProviderComputers } from "./computers/providerComputers";
import { ComputerFace } from "./computers/ComputerMenus";
import { FreshSignInContext } from "./signInFresh";
import { isAcpChatProvider } from "../../../../shared/types/chat";
import { multiAccountOf, scopeComputerIn, showsAuthActions, signInLivesInDetails } from "./providerPageModel";

/**
 * Whether the status payload already says this provider's runtime is on the
 * machine. It also counts a source checkout's `node_modules` copy and a
 * developer override, which the tools cache does not know about.
 */
function pinnedRuntimeReady(id: string, ctx: ProvidersViewContext): boolean {
  if (id === "claude") return ctx.status?.availableProviders?.claude?.binary.present === true;
  if (id === "opencode") return ctx.status?.opencodeBinaryInstalled === true;
  const connections = ctx.status?.providerConnections as Record<string, { runtimeDetected?: boolean } | undefined> | undefined;
  return connections?.[id]?.runtimeDetected === true;
}

/**
 * The model list body: a search field and an internally-scrolling list. Used
 * inside the left info card, so it never grows the page — the list scrolls.
 */
function ModelsListBody({
  descriptor,
  ctx,
  models,
  note = null,
  errorShown = false,
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  /** `descriptor.models(ctx)`, computed once by the page. */
  models: ReturnType<ProviderDescriptor["models"]>;
  /** What the page says about this list; the provider's own note otherwise. */
  note?: string | null;
  /** The page's banner already has the provider's error. */
  errorShown?: boolean;
}) {
  const [query, setQuery] = useState("");
  const status = providerStatusFor(descriptor, ctx);
  const modelsNote = note ?? descriptor.modelsNote?.(ctx) ?? null;
  // The star's column, only in a list that has one: else the names line up with the search field.
  const hasDefault = models.some((model) => model.isDefault);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter((model) => model.id.toLowerCase().includes(q) || model.label.toLowerCase().includes(q));
  }, [models, query]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, flex: "1 1 auto", minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, height: 28, border: `1px solid ${COLORS.border}`, borderRadius: 8, background: COLORS.cardBg, padding: "0 9px" }}>
        <MagnifyingGlass size={12} style={{ color: COLORS.textMuted, flexShrink: 0 }} />
        <input
          aria-label={`Search ${descriptor.label} models`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search models"
          style={{ flex: 1, minWidth: 0, background: "transparent", border: "none", outline: "none", fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textPrimary }}
        />
      </div>
      {/* The model list IS the health check: an enumerate that failed says so
          here, in place of a Verify button that would only ask again. */}
      {!errorShown && status.errorLine && status.errorLine !== status.message ? <ProviderErrorRow message={status.errorLine} /> : null}
      {modelsNote ? (
        <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textMuted, lineHeight: 1.45 }}>{modelsNote}</div>
      ) : null}
      {filtered.length === 0 ? (
        <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
          {status.state === "checking"
            ? "Checking…"
            : models.length === 0
              ? "No models reported yet."
              : "No models match your search."}
        </div>
      ) : (
        <div
          tabIndex={0}
          role="group"
          aria-label={`${descriptor.label} models`}
          // A max-height keeps the list scrolling inside the card even when the
          // page is not height-locked, so a provider with 83 models cannot grow
          // the card and push the bottom actions below the fold.
          style={{ display: "flex", flexDirection: "column", overflowY: "auto", flex: "1 1 auto", minHeight: 0, maxHeight: 264, outline: "none" }}
        >
          {filtered.map((model) => (
            <div
              key={model.id}
              style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderTop: `1px solid ${COLORS.borderMuted}`, minWidth: 0 }}
            >
              {model.isDefault ? (
                <Star size={11} weight="fill" style={{ color: COLORS.accent, flexShrink: 0 }} />
              ) : hasDefault ? (
                <span style={{ width: 11, flexShrink: 0 }} />
              ) : null}
              <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textPrimary, minWidth: 0, overflowWrap: "anywhere" }}>
                {model.label}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Over the built-in list a saved key gets: the provider did not report it. */
const KEY_MODELS_NOTE = `${BRAND.NAME}'s built-in list for your API key. Your key may not include every model.`;

const CHECK_WORDS: Record<AiProviderSignInCheck["state"], { label: string; tone: "connected" | "sign-in" | "unknown" }> = {
  "signed-in": { label: SIGNED_IN_LABEL, tone: "connected" },
  "signed-out": { label: NOT_SIGNED_IN_LABEL, tone: "sign-in" },
  unknown: { label: UNKNOWN_LABEL, tone: "unknown" },
};

/**
 * "Checked just now: Signed in as dev@example.com." Worked out at render, so
 * no timer runs for it; past a minute it names the time instead.
 */
function signInCheckLine(check: AiProviderSignInCheck): string {
  const checkedAt = Date.parse(check.checkedAt);
  const fresh = Number.isFinite(checkedAt) && Date.now() - checkedAt < 60_000;
  const when = fresh || !Number.isFinite(checkedAt)
    ? "just now"
    : `at ${new Date(checkedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  const words = CHECK_WORDS[check.state] ?? CHECK_WORDS.unknown;
  const account = check.state === "signed-in" && check.account ? ` as ${check.account}` : "";
  const reason = check.reason ? ` ${check.reason}` : "";
  return `Checked ${when}: ${words.label}${account}.${reason}`;
}

/** What is installed, for someone who looks for a fault: closed until asked for. */
function InstallDetails({ version, tool, note, compaction, facts }: {
  version: string | null;
  tool: string | null;
  note: string | null;
  /** Said here for a provider that has no Compaction card. */
  compaction: string | null;
  facts: ProviderFact[];
}) {
  if (!version && !tool && !note && !compaction && !facts.length) return null;
  return (
    <details className="ade-pv-install">
      <summary><CaretRight size={10} weight="bold" aria-hidden /> Installation details</summary>
      <dl>
        {version ? <><dt>Version</dt><dd>{version}</dd></> : null}
        {tool ? <><dt>{BRAND.NAME}&apos;s copy</dt><dd>{tool}</dd></> : null}
        {note ? <><dt>Status</dt><dd>{note}</dd></> : null}
        {compaction ? <><dt>Compaction</dt><dd>{compaction}</dd></> : null}
        {facts.map((fact) => (
          <Fragment key={`${fact.label}:${fact.value}`}>
            <dt>{fact.label}</dt>
            <dd>{fact.mono ? <code>{fact.value}</code> : fact.value}</dd>
          </Fragment>
        ))}
      </dl>
    </details>
  );
}

/**
 * A machine-first page's one line about the provider itself. Each account card
 * says how its own sign-in is, so this shows only when the agent is switched
 * off, missing, on its way, or refuses to run. Null when there is nothing to do.
 */
function providerProblem({ descriptor, ctx, status, tool, toolLine, accounts, machineWords }: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  status: ProviderStatusView;
  tool: PinnedToolStatusHandle;
  toolLine: PinnedToolLine | null;
  accounts: MachineAccounts | null | undefined;
  machineWords: string;
}): BannerModel | null {
  const id = `provider-problem-${descriptor.id}`;
  const recheck: NoticeAction = {
    label: "Re-check", variant: "secondary", busy: ctx.signInCheckBusy === descriptor.id,
    onClick: () => void ctx.actions.verifySignIn(descriptor.id),
  };
  if (status.state === "disabled") {
    return {
      id, tone: "neutral", title: status.message,
      actions: ctx.projectConfigEditable ? [{
        label: `Enable ${descriptor.label}`, variant: "secondary", busy: ctx.savingDisabledFor === descriptor.id,
        onClick: () => void ctx.actions.setProviderDisabled(descriptor.id, false),
      }] : [],
    };
  }
  if (tool.error || (toolLine && toolLine.tone !== "ready")) {
    const failed = Boolean(tool.error) || toolLine?.tone === "error";
    return {
      id, tone: failed ? "warning" : toolLine?.tone === "busy" ? "info" : "neutral", busy: toolLine?.tone === "busy",
      title: toolLine?.text ?? tool.error!, detail: toolLine ? tool.error ?? undefined : undefined,
      actions: toolLine?.action ? [{
        label: toolLine.action === "retry" ? "Retry download" : "Download", variant: "secondary", busy: tool.starting,
        onClick: () => void tool.download(),
      }] : [],
    };
  }
  const why = status.errorLine ?? status.message;
  if (status.state === "not-installed") {
    return status.settingUp
      ? { id, tone: "info", busy: true, title: `Setting up ${descriptor.label} on ${machineWords}`, detail: "Chats can start when it is ready." }
      : { id, tone: "warning", title: `${descriptor.label} isn't ready on ${machineWords}`, detail: why, actions: [recheck] };
  }
  if (status.state === "attention") return { id, tone: "warning", title: `${descriptor.label} can't start on ${machineWords}`, detail: why, actions: [recheck] };
  // The status itself could not be read.
  if (status.state === "unknown" && status.errorLine) return { id, tone: "warning", title: status.message, detail: status.errorLine, actions: [recheck] };
  const AuthActions = descriptor.AuthActions;
  // The agent refused a login that its account card still shows as signed in.
  if (status.state === "sign-in" && (accounts?.signedIn ?? 0) > 0 && AuthActions) {
    return { id, tone: "warning", title: `${descriptor.label} refused the sign-in on ${machineWords}`, detail: why, extra: <AuthActions ctx={ctx} /> };
  }
  return null;
}

/** Ask the provider again, switch it off, and what to send when it doesn't work. */
function TroubleshootingCard({ descriptor, ctx, status, version, facts, details = null }: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  status: ProviderStatusView;
  version: string | null;
  facts: ProviderFact[];
  /** What the page's Status card would say, on a page that has none. */
  details?: ReactNode;
}) {
  const Diagnostics = descriptor.Diagnostics;
  const disabled = ctx.disabledProviders.has(descriptor.id);
  const signInCheck = ctx.signInChecks[descriptor.id] ?? null;
  const checkingSignIn = ctx.signInCheckBusy === descriptor.id;
  const diagnosticReport = formatProviderDiagnosticsReport({
    label: descriptor.label,
    status,
    version,
    facts,
    acp: ctx.acpDiagnostics[descriptor.id as AcpSettingsProviderId] ?? null,
  });
  return (
    <section className="kit-card">
      <header className="kit-card-head">
        <Wrench size={14} />
        Troubleshooting
      </header>
      <div className="kit-card-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {/* Asks the provider itself (its CLI, agent or SDK) on the page's
              machine, up to 20 s. The status above only reads what is saved. */}
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            disabled={checkingSignIn}
            aria-busy={checkingSignIn}
            onClick={() => void ctx.actions.verifySignIn(descriptor.id)}
          >
            <ArrowsClockwise size={12} weight="bold" />
            {checkingSignIn ? "Checking…" : "Re-check"}
          </button>
          {ctx.projectConfigEditable ? (
            <button
              type="button"
              aria-pressed={disabled}
              className="kit-btn"
              data-size="sm"
              disabled={ctx.savingDisabledFor === descriptor.id}
              onClick={() => void ctx.actions.setProviderDisabled(descriptor.id, !disabled)}
            >
              <Power size={12} weight="bold" />
              {ctx.savingDisabledFor === descriptor.id
                ? "Saving…"
                : disabled ? "Enable" : "Disable"}
            </button>
          ) : null}
          <CopyReportButton report={diagnosticReport} label="Copy diagnostics" />
        </div>
        {ctx.projectConfigEditable ? null : (
          <ProjectConfigNote machineName={ctx.machineName} sentence={`${descriptor.label} is turned on or off for each computer.`} />
        )}
        {signInCheck && !checkingSignIn ? (
          <div role="status" style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textSecondary, lineHeight: 1.45 }}>
            <i
              aria-hidden
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                marginTop: 5,
                flexShrink: 0,
                background: providerStatusColor((CHECK_WORDS[signInCheck.state] ?? CHECK_WORDS.unknown).tone),
              }}
            />
            <span style={{ overflowWrap: "anywhere" }}>{signInCheckLine(signInCheck)}</span>
          </div>
        ) : null}
        {Diagnostics ? <Diagnostics ctx={ctx} /> : null}
        <div className="ade-pv-trouble-foot">
          {details}
          <span className="ade-pv-trouble-links">
            <ReportIssueButton
              className="ade-pv-trouble-report"
              label="Report issue"
              context={{ surface: "provider_settings", headline: `${descriptor.label} provider`, code: `provider_${descriptor.id}`, technicalDetail: diagnosticReport }}
            />
            <Link to={settingsRouteFor("storage.diagnostics")}>Open diagnostics</Link>
          </span>
        </div>
      </div>
    </section>
  );
}

/** Models of a provider that isn't set up on the picked computer: the computers that have it, to pick. */
function ModelsElsewhere({ label, machineWords, computers }: {
  label: string;
  machineWords: string;
  computers: readonly SignInComputer[];
}) {
  const openOn = useOpenOnComputer();
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, fontSize: 12, fontFamily: SANS_FONT, color: COLORS.textMuted, lineHeight: 1.45 }}>
      <span style={{ flexBasis: "100%" }} data-ph-mask="">{label} isn't set up on {machineWords}. Its models are on:</span>
      {computers.map((computer) => {
        const onOpen = openOn(computer);
        return onOpen
          ? <button key={computer.id} type="button" className="kit-btn" data-size="sm" data-ph-mask="" onClick={onOpen}>{computer.name}</button>
          : <span key={computer.id} className="kit-tag" data-ph-mask="">{computer.name}</span>;
      })}
    </div>
  );
}

/** An offline computer's Details: what it had when last seen, and nothing to press. */
export function OfflineDetails({ computer, accounts, label }: { computer: SignInComputer; accounts: ProviderAccounts | null; label: string }) {
  const held = accountsOn(accounts, computer.id, { lastKnown: true });
  const detail = gapOf(accounts, computer.id)?.detail ?? null;
  return (
    <Banner
      layout="inline"
      model={{
        id: `provider-offline-${computer.id}`,
        tone: "neutral",
        icon: <ComputerFace computer={computer} size={22} />,
        title: <span data-ph-mask="">{computer.name} is offline{detail ? ` · ${detail}` : ""}</span>,
        ariaLabel: `${computer.name} is offline`,
        detail: (
          <>
            {held.length ? <>When last seen it was signed in to {label} with <b data-ph-mask="">{held.map((account) => account.title).join(", ")}</b>. </> : null}
            Its version, models, settings and keys show here once it is back online.
          </>
        ),
      }}
    />
  );
}

/**
 * The provider's own sign-in on the scope's computer, for a new account: the
 * body of the drawer "Add account" opens. Antigravity shows its form straight
 * away, signed in or not (`FreshSignInContext`).
 */
export function ProviderSignInControls({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const status = providerStatusFor(descriptor, ctx);
  const AuthActions = descriptor.AuthActions;
  const SignInExtra = descriptor.SignInExtra;
  if (status.state === "checking") {
    return (
      <div className="ade-pv-addon-wait" role="status">
        <ArrowsClockwise size={12} className="animate-spin motion-reduce:animate-none" />
        Checking {descriptor.label}…
      </div>
    );
  }
  return (
    <FreshSignInContext.Provider value>
      <div className="ade-pv-signin-body">
        {AuthActions ? <AuthActions ctx={ctx} /> : null}
        {SignInExtra ? <SignInExtra ctx={ctx} /> : null}
      </div>
    </FreshSignInContext.Provider>
  );
}

/** Only the model providers inside the provider (OpenCode), each with its own sign-in: an awake cloud computer's row. */
export function ProviderCatalogBody({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
  const SignInList = descriptor.SignIn;
  return SignInList ? <div className="kit-card-body ade-pv-signin-body"><SignInList ctx={ctx} /></div> : null;
}

/**
 * Everything about the provider on the scope's computer: for Claude and Codex
 * how it picks among its accounts, the provider's own sign-in when it is not
 * in the Accounts box, then the state, models and troubleshooting on the left
 * and the provider's own settings, API keys and the starting context on the
 * right. On This computer it is the page's; on another, `OnComputer`'s.
 */
export function ProviderDetailsBody({
  descriptor,
  ctx,
  machineAccounts,
  machineFirst: accountsBox,
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  /** On a machine-first page, the logins on this computer. Null until the registry answers. */
  machineAccounts?: MachineAccounts | null;
  /** A machine-first page's Accounts box. It is drawn first, and there is no Status card: the cards say it. */
  machineFirst?: ReactNode;
}) {
  const machineFirst = accountsBox !== undefined;
  const { machineId, pin, isThisMachine, machineName, isCloudComputer } = useSettingsMachineScope();
  const page = useProviderComputers();
  const reported = providerStatusFor(descriptor, ctx);
  const status = machineAccounts === undefined ? reported : computerStatus(reported, machineAccounts,
    descriptor.id === "claude" ? ctx.status?.availableProviders?.claude?.auth : undefined);
  const version = normalizeProviderVersion(descriptor.version?.(ctx));
  const facts = descriptor.facts?.(ctx) ?? [];
  const AuthActions = descriptor.AuthActions;
  const SignInExtra = descriptor.SignInExtra;
  const SignInList = descriptor.SignIn;
  const Body = descriptor.Body;
  const connected = status.state === "connected";
  const multiAccountProvider = multiAccountOf(descriptor.id);
  const machineWords = signInMachineWords(isThisMachine, machineName);
  // ADE's pinned copy of this provider on the scope's machine. Muse keeps its
  // own download row (MuseAuthActions), so it is not read twice. Opening the
  // page is an ask (`open`): a missing copy the machine shows signs of using
  // (its sign-in landed there) starts now. Not for Cursor, whose chat needs
  // no download; its copy here is the terminal's CLI.
  const refreshStatus = ctx.actions.refreshStatus;
  const pinnedTool = usePinnedToolStatus(descriptor.id === "muse" ? null : descriptor.id, pin, {
    onReady: () => void refreshStatus({ force: true, silent: true }),
    open: true,
  });
  const runtimeReady = pinnedRuntimeReady(descriptor.id, ctx);
  // The pinned line says why a not-downloaded provider is not ready, and says
  // it better; the status sentence would only repeat it.
  const showStatusMessage = !connected && Boolean(status.message)
    && !(status.state === "not-installed" && pinnedTool.status);

  // The CLI's own facts (version, config home) start its CLI, so they are
  // read only once the computer's Details are on screen, one CLI at a time.
  const acpProvider = isAcpChatProvider(descriptor.id) ? (descriptor.id as AcpSettingsProviderId) : null;
  const loadAcpDiagnostics = ctx.actions.loadAcpDiagnostics;
  const acpLoaded = acpProvider ? ctx.acpDiagnostics[acpProvider] != null : true;
  useEffect(() => {
    if (!acpProvider || acpLoaded) return;
    void loadAcpDiagnostics(acpProvider);
  }, [acpLoaded, acpProvider, loadAcpDiagnostics]);

  const reportedModels = useMemo(() => descriptor.models(ctx), [descriptor, ctx]);
  // The status lists Claude's and Codex's models only for a login. On Home a
  // saved key alone gets the built-in list, which asks no agent.
  const onHome = useDesktopHomeWithoutProject();
  const listsKeyModels = onHome && isThisMachine && multiAccountProvider != null && machineAccounts?.savedKeyUsable === true
    && ctx.status != null && status.state !== "disabled" && reportedModels.length === 0;
  const models = useMemo(() => (listsKeyModels && multiAccountProvider
    ? nativeModelsForProvider(multiAccountProvider, null).map((model) => ({ id: model.registryId, label: model.label }))
    : reportedModels), [listsKeyModels, multiAccountProvider, reportedModels]);

  // This computer in the page's list of computers.
  const scopeComputer = page ? scopeComputerIn(page.signIns.computers, machineId, isThisMachine) : null;
  const here = scopeComputer?.id ?? machineId;
  // The computer strip supplies the selected key scope without a ProviderComputers page.
  const selectedPlace = useKeyPlace();
  const thisKey = useThisMachineKeyRead(!machineFirst && isThisMachine && isKeyCardHarness(descriptor.id)).machineKey;
  const keysCard = isKeyCardHarness(descriptor.id) ? (
    <HarnessKeysCard harness={descriptor.id} place={machineFirst ? selectedPlace
      : isCloudComputer || scopeComputer?.kind === "cloud" ? CLOUD_COMPUTER_PLACE
      : { kind: "computer", whereKey: scopeComputer?.machineKey ?? (isThisMachine ? thisKey : null) }} />
  ) : null;
  const where = page?.where ? { ...page.where, computerId: here } : null;
  // Not set up on this computer, but on another one: its models are there.
  const notHere = status.state === "sign-in" || status.state === "unknown" || status.state === "not-installed";
  const modelComputers = notHere && !listsKeyModels && where
    ? ownComputersOf(providerWhere(where, where.computers).computers).filter((computer) => computer.id !== here)
    : [];

  // The provider's own sign-in, when the Accounts box has none for it: a list
  // of model providers (OpenCode, Pi), or a provider with no accounts to list.
  // Hidden while what it holds renders nothing (the first status read).
  const ownSignInCard = signInLivesInDetails(descriptor);
  const showAuthActions = showsAuthActions(descriptor, connected);
  const hasSignIn = ownSignInCard && (Boolean(SignInList) || showAuthActions || Boolean(SignInExtra));
  const ownSignInRef = useRef<HTMLElement | null>(null);
  const signInRef = page?.signInRef ?? ownSignInRef;
  const resendUsedOn = useRef<(() => void) | null>(null);
  const signInTitle = descriptor.signInTitle ?? (connected ? `${descriptor.label} account` : `Sign in to ${descriptor.label}`);
  // Its login is copied to the person's other computers: say which, before the sign-in.
  const signInGoesTo = where && where.computers.length > 1 && (!connected || SignInList)
    && !signsInOnEach(where.provider) && where.signIns.reach(here) ? where : null;
  const signInCard = hasSignIn ? (
    <section ref={signInRef} tabIndex={-1} aria-label={signInTitle} data-testid="provider-sign-in" className="kit-card ade-pv-signin">
      <header className="kit-card-head">
        <SignIn size={14} />
        {signInTitle}
      </header>
      <div className="kit-card-body ade-pv-signin-body" onClickCapture={() => resendUsedOn.current?.()}>
        {SignInList ? <SignInList ctx={ctx} /> : null}
        {AuthActions && showAuthActions ? <AuthActions ctx={ctx} /> : null}
        {SignInExtra ? <SignInExtra ctx={ctx} /> : null}
      </div>
      {signInGoesTo ? <SignInUsedOn where={signInGoesTo} resendRef={resendUsedOn} /> : null}
    </section>
  ) : null;

  const refreshProviderKeys = async () => {
    await refreshStatus({ force: true, silent: true, refreshProvider: descriptor.id });
  };
  const keys = (
    <ProviderApiKeysPanel
      provider={descriptor.id}
      providerLabel={descriptor.label}
      additionalProviders={extraKeyProviders(descriptor.id, ctx.status?.customProviders)}
      onAfterSave={
        // The provider block is project config; with no copy of the
        // repository there, the key is stored and the block is not.
        descriptor.id === "opencode" && ctx.projectConfigEditable
          ? async (draft) => {
              // OpenCode needs a provider block as well as a key: the key
              // alone gives its config nothing to attach the endpoint and
              // the model ids to.
              await withProjectSettingsBound(
                persistOpenCodeProviderBlock(ctx.status?.customProviders ?? [], draft, ctx.projectPin ?? pin),
                ctx.machineName,
                isThisMachine,
              );
              await ctx.actions.refreshStatus({ force: true, refreshOpenCodeInventory: true });
            }
          : refreshProviderKeys
      }
      onAfterRemove={refreshProviderKeys}
      onAccountKeyChanged={() => void refreshProviderKeys()}
    />
  );
  const context = machineFirst && !ctx.projectPin ? null : (
    <ProviderContextPanel collapsible={machineFirst} providerId={descriptor.id} providerLabel={descriptor.label} providerLogo={descriptor.logo(14)} pin={ctx.projectPin ?? pin}
      canReveal={isThisMachine && (!pin || pin.kind === "local") && !isWebClientMode()} />
  );
  const toolLine = pinnedTool.status ? pinnedToolLine(pinnedTool.status, { runtimeReady, machineName: machineWords }) : null;
  const problem = machineFirst
    ? providerProblem({ descriptor, ctx, status, tool: pinnedTool, toolLine, accounts: machineAccounts, machineWords })
    : null;
  // A provider that compacts by itself has nothing to set: Troubleshooting takes the card's place.
  const compactionCard = machineFirst && providerSupportsManualCompact(descriptor.id);
  const troubleshooting = (
    <TroubleshootingCard descriptor={descriptor} ctx={ctx} status={status} version={version} facts={facts}
      details={machineFirst ? (
        <InstallDetails version={version} tool={toolLine?.text ?? null} facts={facts}
          compaction={compactionCard ? null : `${descriptor.label} compacts by itself. ${BRAND.NAME} can't change when.`}
          note={!problem && !connected && status.state !== "checking" ? status.message || null : null} />
      ) : null} />
  );
  const compaction = ctx.projectConfigEditable ? (
    <CompactionSettings provider={descriptor.id} value={ctx.projectConfigSnapshot?.effective.ai?.compaction?.[descriptor.id]}
      onChange={async (value) => {
        await withProjectSettingsBound(
          window.ade.ai.updateConfig({ compaction: { [descriptor.id]: value ?? {} } }, ctx.projectPin ?? pin),
          ctx.machineName,
          isThisMachine,
        );
        await ctx.actions.refreshStatus();
      }} />
  ) : null;

  return (
    <div className="ade-pv-details-stack">
      {multiAccountProvider && !machineFirst ? <ComputerAccountSettings provider={multiAccountProvider} /> : null}
      {problem ? <Banner layout="inline" model={problem} /> : null}
      {accountsBox}
      {signInCard}
      {keysCard}
      <div className="ade-pv-provider-body">
        {/* Status and models. A machine-first page has its keys and its sign-ins in the Accounts box. */}
        <div className="ade-pv-provider-col">
          {machineFirst ? null : <section className="kit-card">
            <header className="kit-card-head">
              <Pulse size={14} />
              Status
            </header>
            <div className="kit-card-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {/* The state and version first: with several computers the banner speaks for all of them. */}
              <div className="ade-pv-status-line">
                <i aria-hidden style={{ background: providerStatusColor(status.state) }} />
                <span className="ade-pv-status-label">{status.label}</span>
                {version ? <span className="ade-pv-status-version">v{version}</span> : null}
              </div>
              {status.account ? <div className="ade-pv-status-account" data-ph-mask="">{status.account}</div> : null}
              {showStatusMessage ? (
                <div style={{ fontSize: 12, fontFamily: SANS_FONT, color: COLORS.textMuted, lineHeight: 1.45 }}>
                  {status.message}
                </div>
              ) : null}
              <PinnedToolStatusRow handle={pinnedTool} runtimeReady={runtimeReady} machineName={machineWords} />

              {facts.map((fact) => (
                <div key={`${fact.label}:${fact.value}`} style={{ display: "flex", alignItems: "flex-start", gap: 6, minWidth: 0 }}>
                  {fact.icon ? (
                    <span style={{ color: COLORS.textMuted, flexShrink: 0, marginTop: 1, display: "inline-flex" }}>{fact.icon}</span>
                  ) : null}
                  <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
                    {fact.mono ? (
                      <PathLine value={fact.value} />
                    ) : (
                      <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textSecondary, overflowWrap: "anywhere" }}>
                        {fact.value}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>}

          <section className={machineFirst ? "kit-card ade-pv-models" : "kit-card"}>
            <header className="kit-card-head">
              <Cube size={14} />
              Models
              {modelComputers.length ? null : <span className="kit-card-head-count">{models.length}</span>}
            </header>
            <div className="kit-card-body">
              {modelComputers.length
                ? <ModelsElsewhere label={descriptor.label} machineWords={machineWords} computers={modelComputers} />
                : <ModelsListBody descriptor={descriptor} ctx={ctx} models={models} note={listsKeyModels ? KEY_MODELS_NOTE : null} errorShown={problem !== null} />}
            </div>
          </section>

          {machineFirst && !compactionCard ? null : troubleshooting}
        </div>

        {/* Provider settings and compaction. */}
        <div className="ade-pv-provider-col">
          {/* The provider's bespoke extra (e.g. Devin Cloud) sits above the
              API keys: it is what makes this provider different, keys are
              generic. Hidden when it renders nothing. */}
          {Body ? (
            <section className="kit-card ade-pv-provider-extra" style={{ padding: 14 }}>
              <Body ctx={ctx} />
            </section>
          ) : null}
          {/* How this provider behaves on the scope's machine (history, caches, pictures). */}
          <ProviderMachineSettingsPanel providerId={descriptor.id} label={descriptor.label} />
          {/* Compaction is saved per project copy; the machine route has none. */}
          {machineFirst && !compactionCard ? troubleshooting : machineFirst ? (
            <section className="kit-card ade-pv-compaction">
              <header className="kit-card-head"><ArrowsClockwise size={14} /> Compaction</header>
              <div className="kit-card-body">{compaction ?? <ProjectConfigNote machineName={ctx.machineName} sentence="Compaction is saved with the project." />}</div>
            </section>
          ) : compaction}
          {machineFirst ? null : keys}
          {machineFirst ? null : context}
        </div>
      </div>
      {machineFirst ? context : null}
    </div>
  );
}
