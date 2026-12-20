/**
 * One provider's page, in the provider's own colors.
 *
 * - The banner: the logo, the name, where it is signed in ("Signed in on 3 of
 *   4 computers") and the 30-day usage.
 * - The Accounts box: every account once, with the computers it is on. Each
 *   account's list of computers moves it on or off a computer, and "Add
 *   account ▾" signs in a new one on the computer picked from its menu.
 * - "Details on [computer ▾]" (`?on=`): the state, models and troubleshooting
 *   on the left, the provider's own settings, compaction, API keys and the
 *   initial context window on the right, all about the computer picked. For
 *   Claude and Codex the computer's account choice (which account new chats
 *   use, Smart balance, Auto-start) heads it.
 *
 * The page's scope is This computer. Another computer's details and sign-in
 * run under that computer's own scope (`OnComputer`), so nothing they do can
 * land here. The page scrolls as one column; the model list scrolls inside
 * its card, so a provider with 83 models stays short.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowsClockwise, Cube, MagnifyingGlass, Power, Pulse, SignIn, SignOut, Star, Wrench } from "@phosphor-icons/react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  COLORS,
  SANS_FONT,
  outlineButton,
} from "../../lanes/laneDesignTokens";
import { settingsRouteFor } from "../settingsManifest";
import {
  CopyReportButton,
  PathLine,
  ProviderErrorRow,
  normalizeProviderVersion,
  providerStatusColor,
} from "./providerUi";
import { NOT_SIGNED_IN_LABEL, SIGNED_IN_LABEL, UNKNOWN_LABEL } from "./providerSignInView";
import type { AiProviderSignInCheck } from "../../../../shared/types";
import { ProviderHero } from "./ProviderHero";
import { ProviderContextPanel } from "./ProviderContextPanel";
import { providerBrand, providerThemeVars } from "./providerBrand";
import "./providerPage.css";
import { providerStatusFor } from "./descriptors";
import { providerSignedIn } from "./providerConnected";
import { ProviderAccountsPanel } from "./accounts/ProviderAccountsPanel";
import { ComputerAccountSettings } from "./accounts/ComputerAccountSettings";
import { CompactionSettings } from "./CompactionSettings";
import { ProviderMachineSettingsPanel } from "./ProviderMachineSettingsPanel";
import { ProjectConfigNote } from "./ProjectConfigNote";
import { ProviderApiKeysPanel } from "./keys/ProviderApiKeysPanel";
import { extraKeyProviders } from "./keys/providerKeySpecs";
import { persistOpenCodeProviderBlock } from "./keys/openCodeCustomProviders";
import { withProjectSettingsBound } from "../ProjectCopyScope";
import { formatProviderDiagnosticsReport } from "./providerDiagnosticsReport";
import type { AcpSettingsProviderId, ProviderDescriptor, ProviderFact, ProviderStatusView, ProvidersViewContext } from "./types";
import { isProviderInstanceProvider } from "../../../../shared/types/providerInstances";
import { isProviderLoginProvider } from "../../../../shared/types/providerLogins";
import { isAgentCliLoginProvider } from "../../../../shared/types/agentCliLogin";
import { ProviderSignInsPanel } from "./cloud/ProviderSignInsPanel";
import { PROVIDER_COMPUTER_PARAM, useProvidersPlace, useSettingsMachineScope } from "../SettingsMachineScope";
import { isWebClientMode } from "../../../lib/webClientMode";
import { usePinnedToolStatus } from "../../../hooks/usePinnedToolStatus";
import { PinnedToolStatusRow } from "./bodies/PinnedToolStatusRow";
import { signInMachineWords } from "./signInSheetParts";
import { ReportIssueButton } from "../../app/ReportIssueButton";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { useComputerSignIns, type ComputerSignIns } from "./computers/useComputerSignIns";
import { SignOutHere } from "./computers/SignOutHere";
import { computerLabel, countedAccounts, providerAccounts, providerWhere, signedInWhere, signsInOnEach, type ProviderAccounts, type SignInComputer } from "./computers/computerSignInsModel";
import { SignInUsedOn } from "./computers/AccountComputersMenu";
import { useOpenOnComputer, type AccountsWhere } from "./computers/AccountPlaces";
import { ProviderComputersContext, useProviderComputers, type ProviderComputers } from "./computers/providerComputers";
import { AddAccountMenu, ComputerFace, ComputerSignInDrawer, DetailsComputerMenu, type ComputerLine } from "./computers/ComputerMenus";
import { agentCliSignInSupported, useCliSignInOnEach } from "./CliSignInSheet";
import { FreshSignInContext } from "./signInFresh";
import { acpLoginCommand } from "./acpProviders";
import type { ProjectMachine } from "../../../state/projectMachines";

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
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  /** `descriptor.models(ctx)`, computed once by the page. */
  models: ReturnType<ProviderDescriptor["models"]>;
}) {
  const [query, setQuery] = useState("");
  const status = providerStatusFor(descriptor, ctx);
  const modelsNote = descriptor.modelsNote?.(ctx) ?? null;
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
      {status.errorLine && status.errorLine !== status.message ? <ProviderErrorRow message={status.errorLine} /> : null}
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
              ) : (
                <span style={{ width: 11, flexShrink: 0 }} />
              )}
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

/**
 * "Add account" on another computer's page opens its sheet once (`?add=1`),
 * and leaves the link without it, so Back or a reload never opens it again.
 */
function useAddAccountLink(): (() => void) | null {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const asked = params.get("add") === "1";
  return useMemo(() => {
    if (!asked) return null;
    return () => {
      const next = new URLSearchParams(location.search);
      next.delete("add");
      navigate({ pathname: location.pathname, search: `?${next.toString()}`, hash: location.hash }, { replace: true });
    };
  }, [asked, location.hash, location.pathname, location.search, navigate]);
}

/**
 * Top-bar signed-out chip (`?account=<instanceId>`): focuses that account's
 * card once and clears the param so Back or a reload never re-triggers it.
 */
function useFocusAccountLink(): { instanceId: string; onHandled: () => void } | null {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const instanceId = params.get("account")?.trim() || null;
  return useMemo(() => {
    if (!instanceId) return null;
    return {
      instanceId,
      onHandled: () => {
        const next = new URLSearchParams(location.search);
        next.delete("account");
        navigate({ pathname: location.pathname, search: `?${next.toString()}`, hash: location.hash }, { replace: true });
      },
    };
  }, [instanceId, location.hash, location.pathname, location.search, navigate]);
}

/** Ask the provider again, switch it off, and what to send when it doesn't work. */
function TroubleshootingCard({ descriptor, ctx, status, version, facts }: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  status: ProviderStatusView;
  version: string | null;
  facts: ProviderFact[];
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
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {/* Asks the provider itself (its CLI, agent or SDK) on the page's
              machine, up to 20 s. The status above only reads what is saved. */}
          <button
            type="button"
            style={{ ...outlineButton({ height: 26 }), display: "inline-flex", alignItems: "center", gap: 5 }}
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
              style={{ ...outlineButton({ height: 26 }), display: "inline-flex", alignItems: "center", gap: 5 }}
              disabled={ctx.savingDisabledFor === descriptor.id}
              onClick={() => void ctx.actions.setProviderDisabled(descriptor.id, !disabled)}
            >
              <Power size={12} weight="bold" />
              {ctx.savingDisabledFor === descriptor.id
                ? "Saving…"
                : disabled
                  ? `Enable ${descriptor.label}`
                  : `Disable ${descriptor.label}`}
            </button>
          ) : null}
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
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <CopyReportButton report={diagnosticReport} label="Copy diagnostics" />
          <ReportIssueButton
            context={{ surface: "provider_settings", headline: `${descriptor.label} provider`, code: `provider_${descriptor.id}`, technicalDetail: diagnosticReport }}
          />
        </div>
        <Link
          to={settingsRouteFor("storage.diagnostics")}
          style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.accent, textDecoration: "none" }}
        >
          Open diagnostics
        </Link>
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

/** How the page shows a part of the provider on another of the person's computers: under that computer's own scope (`ProvidersSection`). */
export type ProviderOnComputerView = React.ComponentType<{ providerId: string; machine: ProjectMachine; part: "details" | "signin" }>;

/**
 * One provider's page. The other parts are about the scope's computer alone,
 * and are what `OnComputer` renders under another computer's scope:
 * `details` is its Details, `signin` the provider's own sign-in for a new
 * account there.
 */
export function ProviderDetailPage({
  descriptor,
  ctx,
  part = "page",
  OnComputer = null,
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  part?: "page" | "details" | "signin";
  OnComputer?: ProviderOnComputerView | null;
}) {
  if (part === "details") return <ProviderDetailsBody descriptor={descriptor} ctx={ctx} />;
  if (part === "signin") return <ProviderSignInControls descriptor={descriptor} ctx={ctx} />;
  return <ProviderPage descriptor={descriptor} ctx={ctx} OnComputer={OnComputer} />;
}

/** Claude and Codex are the only providers that hold more than one local login, so they are the only ones with account cards. */
function multiAccountOf(id: string) {
  return isProviderInstanceProvider(id) ? id : null;
}

/** The provider's account sign-in (one account, its own sign-out), for everyone but Claude and Codex. */
function signInsProviderOf(id: string) {
  return !multiAccountOf(id) && id !== "claude" && isProviderLoginProvider(id) ? id : null;
}

/** Each account of the provider once, with the computers it is on; null with nothing to tell apart. */
function useProviderAccounts(descriptor: ProviderDescriptor, ctx: ProvidersViewContext, signIns: ComputerSignIns, enabled: boolean): ProviderAccounts | null {
  const whereProvider = isProviderLoginProvider(descriptor.id) ? descriptor.id : null;
  const { computers, reads, account, names, available } = signIns;
  // The provider's own answer is This computer's.
  const live = providerSignedIn(descriptor.id, ctx.status);
  const show = enabled && whereProvider != null && available && computers.length > 1;
  return useMemo(
    () => (show && whereProvider
      ? providerAccounts({ provider: whereProvider, computers, reads, account, names, now: Date.now(), live })
      : null),
    // `live` is derived from `ctx.status`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [account, computers, ctx.status, names, reads, show, whereProvider],
  );
}

/** "Signed in on 3 of 4 computers". */
function signedInOnWords(on: number, of: number): string {
  if (on < of) return `Signed in on ${on} of ${of} computers`;
  return of === 2 ? "Signed in on both computers" : `Signed in on all ${of} computers`;
}

/** Scrolls a section into view and focuses it: the section, not its first control, which can be a refresh or a search. */
function bringIntoView(node: HTMLElement | null) {
  if (!node) return;
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
  node.scrollIntoView?.({ block: "start", behavior: reduceMotion ? "auto" : "smooth" });
  node.focus({ preventScroll: true });
}

/** The words under a computer in "Add account": the account it would replace. */
function usesNow(_computer: SignInComputer, line: ComputerLine): ComputerLine {
  return line.held ? { ...line, text: `Uses ${line.held} now` } : line;
}

/**
 * The page: the banner, the Accounts box (every computer, from This
 * computer's scope) and the Details of the picked computer. The Details of
 * another computer, and a sign-in started on one, run under that computer's
 * own scope (`OnComputer`), so nothing they do can land here.
 */
function ProviderPage({
  descriptor,
  ctx,
  OnComputer,
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
  OnComputer: ProviderOnComputerView | null;
}) {
  const { machineId, pin, isThisMachine, machineName } = useSettingsMachineScope();
  const place = useProvidersPlace();
  const { machines } = useSettingsMachines();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const onAddOpened = useAddAccountLink();
  const focusAccount = useFocusAccountLink();
  const status = providerStatusFor(descriptor, ctx);
  const version = normalizeProviderVersion(descriptor.version?.(ctx));
  const connected = status.state === "connected";
  const AuthActions = descriptor.AuthActions;
  const SignInList = descriptor.SignIn;
  const multiAccountProvider = multiAccountOf(descriptor.id);
  const signInsProvider = signInsProviderOf(descriptor.id);
  const whereProvider = isProviderLoginProvider(descriptor.id) ? descriptor.id : null;
  const refreshStatus = ctx.actions.refreshStatus;

  // Every computer's sign-ins, read once for the page: one read per computer
  // on open and on Refresh, never DAEX Cloud's. Picking a computer for the
  // Details reads nothing again.
  const signIns = useComputerSignIns({ accounts: multiAccountProvider != null, enabled: whereProvider != null });
  const { computers, refresh: askComputers, refreshing: askingComputers } = signIns;
  const pageComputer = computers.find((computer) => computer.id === machineId || (isThisMachine && computer.kind === "this")) ?? null;
  const accounts = useProviderAccounts(descriptor, ctx, signIns, pageComputer != null);
  const where: AccountsWhere | null = accounts && pageComputer && whereProvider
    ? { ...accounts, provider: whereProvider, computers, computerId: pageComputer.id, refreshing: askingComputers, refresh: askComputers, providerLabel: descriptor.label, signIns }
    : null;
  /** The page's own computer, also before the machines list names it. */
  const scopeComputer = useMemo<SignInComputer>(
    () => pageComputer ?? { id: machineId, name: machineName, kind: isThisMachine ? "this" : "own", online: true, lastSeenAt: null, machineKey: null, platform: "unknown" },
    [isThisMachine, machineId, machineName, pageComputer],
  );

  // ── Details on [computer ▾]: the person's own computers. DAEX Cloud has a page of its own. ──
  const ownComputers = useMemo(() => computers.filter((computer) => computer.kind !== "cloud"), [computers]);
  const several = ownComputers.length > 1 && pageComputer != null;
  const requested = searchParams.get(PROVIDER_COMPUTER_PARAM);
  const picked = (several ? ownComputers.find((computer) => computer.id === requested) : null) ?? scopeComputer;
  const pickedIsPage = picked.id === scopeComputer.id;
  const pickable = useMemo(() => new Set(several ? ownComputers.map((computer) => computer.id) : []), [ownComputers, several]);
  const locationRef = useRef(location);
  locationRef.current = location;
  const pick = useCallback((computerId: string) => {
    const { pathname, search, hash } = locationRef.current;
    const next = new URLSearchParams(search);
    next.set(PROVIDER_COMPUTER_PARAM, computerId);
    // Picked here, Back is the Providers list's; a link's one-time asks were for the computer it named.
    for (const name of ["from", "add", "account"]) next.delete(name);
    navigate({ pathname, search: `?${next.toString()}`, hash }, { replace: true });
  }, [navigate]);
  const detailsRef = useRef<HTMLElement | null>(null);
  const signInRef = useRef<HTMLElement | null>(null);
  // A computer's chip in an account's list shows its Details, and brings them into view.
  const show = useCallback((computerId: string) => {
    pick(computerId);
    bringIntoView(detailsRef.current);
  }, [pick]);
  const computersValue = useMemo<ProviderComputers>(
    () => ({ signIns, accounts, pickedId: picked.id, pick: show, pickable, signInRef }),
    [accounts, pickable, picked.id, show, signIns],
  );
  /** A sign-in waits for its computer's Details to be the ones on screen. */
  const pendingSignIn = useRef(false);
  useEffect(() => {
    if (!pendingSignIn.current) return undefined;
    pendingSignIn.current = false;
    const frame = window.requestAnimationFrame(() => bringIntoView((pickedIsPage ? signInRef.current : null) ?? detailsRef.current));
    return () => window.cancelAnimationFrame(frame);
  }, [picked.id, pickedIsPage]);

  // ── The banner: with several computers, it speaks for all of them ──
  const found = several && accounts ? providerWhere(accounts, computers) : null;
  const signedIn = found ? signedInWhere(found, status.state) : null;
  const ownOn = signedIn ? signedIn.computers.filter((computer) => computer.kind !== "cloud") : [];
  const asking = found?.checking === true && !ownOn.length;
  const heroStatus = ((): ProviderStatusView => {
    if (!found) return status;
    if (ownOn.length) return { ...status, state: "connected", label: signedInOnWords(ownOn.length, ownComputers.length), account: undefined };
    if (asking) return { ...status, state: "checking", label: "Checking…", account: undefined };
    return { ...status, account: undefined, ...(status.state === "disabled" ? { label: "Off on this computer" } : {}) };
  })();
  const models = useMemo(() => descriptor.models(ctx), [descriptor, ctx]);
  const modelLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const model of models) {
      labels.set(model.id, model.label);
      const bare = model.id.includes("/") ? model.id.slice(model.id.indexOf("/") + 1) : model.id;
      if (!labels.has(bare)) labels.set(bare, model.label);
    }
    return labels;
  }, [models]);
  const modelLabel = useCallback((id: string) => modelLabels.get(id) ?? id, [modelLabels]);

  // ── Signing in ──
  // OpenCode and Pi sign in once per model provider, and a provider with no
  // accounts to list has only its own sign-in: both are in the Details.
  const signInInDetails = Boolean(SignInList) || !(multiAccountProvider || signInsProvider);
  const cliProvider = signInsProvider && isAgentCliLoginProvider(signInsProvider) && agentCliSignInSupported() ? signInsProvider : null;
  const cliSheet = useCliSignInOnEach({
    provider: cliProvider,
    providerLabel: descriptor.label,
    onChanged: (computerId) => {
      void signIns.askAgain([computerId]);
      if (computerId === scopeComputer.id) void refreshStatus({ force: true, silent: true });
    },
  });
  /** Signed in there now: a new sign-in takes its place. */
  const signedInOn = (computerId: string) => (computerId === scopeComputer.id
    ? connected
    : accounts?.accounts.some((account) => account.kind !== "key" && account.places.some((entry) => entry.computer.id === computerId && !entry.lastKnown)) === true);
  const [drawerFor, setDrawerFor] = useState<string | null>(null);
  /** A new account on a computer (null: the page's own): its own sheet, the Details' list, or the drawer under the Accounts header. */
  const startSignIn = (computerId: string | null) => {
    const computer = (computerId ? computers.find((entry) => entry.id === computerId) : null) ?? scopeComputer;
    if (cliProvider) {
      const reach = computer.id === scopeComputer.id ? { pin } : signIns.reach(computer.id);
      if (!reach) return;
      cliSheet.openEach([{ id: computer.id, pin: reach.pin, isThisMachine: computer.kind === "this", machineName: computer.name, switchAccount: signedInOn(computer.id) }]);
      return;
    }
    if (signInInDetails) {
      if (computer.id === picked.id) bringIntoView(signInRef.current ?? detailsRef.current);
      else {
        pendingSignIn.current = true;
        pick(computer.id);
      }
      return;
    }
    setDrawerFor(computer.id);
  };
  const signInOnEach = (targets: readonly SignInComputer[]) => cliSheet.openEach(targets.flatMap((computer) => {
    const reach = signIns.reach(computer.id);
    return reach ? [{ id: computer.id, pin: reach.pin, isThisMachine: computer.kind === "this", machineName: computer.name }] : [];
  }));

  // The banner's "Sign in", while it is signed in nowhere.
  const hasSignIn = Boolean(SignInList) || Boolean(descriptor.SignInExtra)
    || (Boolean(AuthActions) && (!connected || !multiAccountProvider));
  const needsSignIn = status.state === "sign-in"
    || status.state === "unknown"
    || (status.state === "connected" && status.label !== SIGNED_IN_LABEL);
  const goToSignIn = () => {
    if (multiAccountProvider) bringIntoView(signInRef.current);
    else startSignIn(scopeComputer.id);
  };

  // ── The sign-in drawer, under the Accounts header ──
  const drawerComputer = drawerFor ? (drawerFor === scopeComputer.id ? scopeComputer : computers.find((computer) => computer.id === drawerFor) ?? null) : null;
  const drawerMachine = drawerComputer && drawerComputer.id !== scopeComputer.id
    ? machines.find((machine) => machine.machineId === drawerComputer.id) ?? null
    : null;
  const resendUsedOn = useRef<(() => void) | null>(null);
  // Its login is copied to the person's other computers: which ones, before it signs in.
  const usedOn = drawerComputer && where && several && !signsInOnEach(where.provider) && signIns.reach(drawerComputer.id)
    ? { ...where, computerId: drawerComputer.id }
    : null;
  const closeDrawer = () => {
    const computerId = drawerFor;
    setDrawerFor(null);
    if (!computerId) return;
    void signIns.askAgain([computerId]);
    if (computerId === scopeComputer.id) void refreshStatus({ force: true, silent: true });
  };
  const drawer = drawerComputer ? (
    <ComputerSignInDrawer
      key={drawerComputer.id}
      computer={drawerComputer}
      providerLabel={descriptor.label}
      onClose={closeDrawer}
      onBodyClick={() => resendUsedOn.current?.()}
      footer={usedOn ? <SignInUsedOn where={usedOn} resendRef={resendUsedOn} /> : null}
    >
      {drawerComputer.id === scopeComputer.id
        ? <ProviderSignInControls descriptor={descriptor} ctx={ctx} />
        : drawerMachine && OnComputer
          ? <OnComputer providerId={descriptor.id} machine={drawerMachine} part="signin" />
          : null}
    </ComputerSignInDrawer>
  ) : null;

  // ── The Accounts box ──
  /** Each account's list of computers moves it; with none, the header signs out here. */
  const checklist = place === "everywhere" && where != null && where.computers.length > 1;
  const anyAccount = where ? countedAccounts(where.accounts).length > 0 : connected;
  const signOut = connected && signInsProvider && !SignInList && !checklist
    ? descriptor.id === "cursor"
      ? (
          <button type="button" className="kit-btn" data-size="sm" onClick={() => void ctx.actions.logoutCursor()}>
            <SignOut size={12} /> Sign out
          </button>
        )
      : <SignOutHere provider={signInsProvider} label={descriptor.label} compact onDone={() => { void refreshStatus({ force: true, silent: true }); askComputers(); }} />
    : null;
  const addMenu = signInsProvider && (Boolean(AuthActions) || Boolean(SignInList) || Boolean(descriptor.SignInExtra) || cliProvider != null) ? (
    <AddAccountMenu
      provider={signInsProvider}
      computers={checklist ? ownComputers : null}
      accounts={accounts}
      signIns={signIns}
      title="Sign in a new account on"
      note="The sign-in runs on the computer you pick."
      lineFor={usesNow}
      label={anyAccount ? "Add account" : "Sign in"}
      onPick={startSignIn}
    />
  ) : null;
  // Claude or Codex not signed in here: its own sign-in heads the cards.
  const multiLead = multiAccountProvider && AuthActions && !connected ? (
    <section ref={signInRef} tabIndex={-1} aria-label={`Sign in to ${descriptor.label}`} data-testid="provider-sign-in" className="ade-pv-signin ade-pv-signin-strip">
      <span className="ade-pv-signin-words" data-ph-mask="">Sign in{several ? ` on ${signInMachineWords(isThisMachine, machineName)}` : ""}</span>
      <div className="ade-pv-signin-body"><AuthActions ctx={ctx} /></div>
    </section>
  ) : null;
  const accountsBox = multiAccountProvider ? (
    <ProviderAccountsPanel
      provider={multiAccountProvider}
      providerLabel={descriptor.label}
      signIn={multiLead}
      signInAnchorRef={signInRef}
      where={where}
      onAddOpened={onAddOpened}
      focusInstanceId={focusAccount?.instanceId ?? null}
      onFocusHandled={focusAccount?.onHandled ?? null}
      routing={false}
    />
  ) : signInsProvider ? (
    <ProviderSignInsPanel
      provider={signInsProvider}
      providerLabel={descriptor.label}
      signIn={drawer}
      actions={signOut || addMenu ? <>{signOut}{addMenu}</> : null}
      onSignInEach={cliProvider ? signInOnEach : null}
      where={where}
      live={providerSignedIn(descriptor.id, ctx.status)}
    />
  ) : null;

  // ── The Details ──
  const pickedMachine = pickedIsPage ? null : machines.find((machine) => machine.machineId === picked.id) ?? null;
  const details = pickedIsPage
    ? <ProviderDetailsBody descriptor={descriptor} ctx={ctx} />
    : !picked.online
      ? <OfflineDetails computer={picked} accounts={accounts} label={descriptor.label} />
      : pickedMachine && OnComputer
        ? <OnComputer providerId={descriptor.id} machine={pickedMachine} part="details" />
        : null;

  return (
    <div className="ade-pv-provider" style={providerThemeVars(providerBrand(descriptor.id))}>
      <ProviderHero
        descriptor={descriptor}
        status={heroStatus}
        version={several ? null : version}
        pin={pin}
        modelLabel={modelLabel}
        action={hasSignIn && needsSignIn && !ownOn.length && !asking ? (
          <button type="button" className="ade-pv-hero-signin" onClick={goToSignIn}>
            <SignIn size={14} weight="bold" />
            {status.state === "unknown" ? "Sign in or re-check" : "Sign in"}
          </button>
        ) : null}
      />
      <ProviderComputersContext.Provider value={computersValue}>
        {accountsBox}
        {cliSheet.element}
        <section
          ref={detailsRef}
          tabIndex={-1}
          className="ade-pv-details"
          aria-label={several ? `${descriptor.label} on ${computerLabel(picked)}` : `${descriptor.label} details`}
        >
          <header className="ade-pv-details-head">
            <span className="ade-pv-details-label">{several ? "Details on" : "Details"}</span>
            {several ? (
              <DetailsComputerMenu provider={whereProvider} computers={ownComputers} accounts={accounts} signIns={signIns} picked={picked} onPick={pick} />
            ) : null}
            <span className="ade-pv-details-hint">
              {several ? "Version, models, settings and API keys, on each computer" : "Version, models, settings and API keys"}
            </span>
          </header>
          {/* Keyed by computer: nothing one computer loaded lingers into the next one's Details. */}
          <div key={picked.id} className="ade-pv-details-body">{details}</div>
        </section>
      </ProviderComputersContext.Provider>
    </div>
  );
}

/** An offline computer's Details: what it had when last seen, and nothing to press. */
function OfflineDetails({ computer, accounts, label }: { computer: SignInComputer; accounts: ProviderAccounts | null; label: string }) {
  const held = accounts?.accounts.filter((account) => account.kind !== "key" && account.places.some((entry) => entry.computer.id === computer.id)) ?? [];
  const detail = accounts?.gaps.flatMap((gap) => gap.computers).find((entry) => entry.computer.id === computer.id)?.detail ?? null;
  return (
    <div className="ade-pv-details-offline" role="status">
      <ComputerFace computer={computer} size={30} />
      <div className="ade-pv-details-offline-text">
        <b data-ph-mask="">{computer.name} is offline{detail ? ` · ${detail}` : ""}</b>
        <span>
          {held.length ? <>When last seen it was signed in to {label} with <b data-ph-mask="">{held.map((account) => account.title).join(", ")}</b>. </> : null}
          Its version, models, settings and keys show here once it is back online.
        </span>
      </div>
    </div>
  );
}

/**
 * The provider's own sign-in on the scope's computer, for a new account: the
 * body of the drawer "Add account" opens. Antigravity shows its form straight
 * away, signed in or not (`FreshSignInContext`).
 */
function ProviderSignInControls({ descriptor, ctx }: { descriptor: ProviderDescriptor; ctx: ProvidersViewContext }) {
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

/**
 * Everything about the provider on the scope's computer: for Claude and Codex
 * how it picks among its accounts, the provider's own sign-in when it is not
 * in the Accounts box, then the state, models and troubleshooting on the left
 * and the provider's own settings, API keys and the starting context on the
 * right. On This computer it is the page's; on another, `OnComputer`'s.
 */
function ProviderDetailsBody({
  descriptor,
  ctx,
}: {
  descriptor: ProviderDescriptor;
  ctx: ProvidersViewContext;
}) {
  const { machineId, pin, isThisMachine, machineName } = useSettingsMachineScope();
  const page = useProviderComputers();
  const status = providerStatusFor(descriptor, ctx);
  const version = normalizeProviderVersion(descriptor.version?.(ctx));
  const facts = descriptor.facts?.(ctx) ?? [];
  const AuthActions = descriptor.AuthActions;
  const SignInExtra = descriptor.SignInExtra;
  const SignInList = descriptor.SignIn;
  const Body = descriptor.Body;
  const connected = status.state === "connected";
  const multiAccountProvider = multiAccountOf(descriptor.id);
  const signInsProvider = signInsProviderOf(descriptor.id);
  const whereProvider = isProviderLoginProvider(descriptor.id) ? descriptor.id : null;
  const machineWords = signInMachineWords(isThisMachine, machineName);
  // ADE's pinned copy of this provider on the scope's machine. Muse keeps its
  // own download row (MuseAuthActions), so it is not read twice. Opening the
  // page is an ask (`open`): a missing copy the machine shows signs of using
  // (its sign-in landed there) starts now. Not for Cursor, whose chat needs
  // no download; its copy here is the terminal's CLI.
  const refreshStatus = ctx.actions.refreshStatus;
  const pinnedTool = usePinnedToolStatus(descriptor.id === "muse" ? null : descriptor.id, pin, {
    onReady: () => void refreshStatus({ force: true, silent: true }),
    open: descriptor.id !== "cursor",
  });
  const runtimeReady = pinnedRuntimeReady(descriptor.id, ctx);
  // The pinned line says why a not-downloaded provider is not ready, and says
  // it better; the status sentence would only repeat it.
  const showStatusMessage = !connected && Boolean(status.message)
    && !(status.state === "not-installed" && pinnedTool.status);

  // The CLI's own facts (version, config home) start its CLI, so they are
  // read only once the computer's Details are on screen, one CLI at a time.
  const acpProvider = acpLoginCommand(descriptor.id) ? (descriptor.id as AcpSettingsProviderId) : null;
  const loadAcpDiagnostics = ctx.actions.loadAcpDiagnostics;
  const acpLoaded = acpProvider ? ctx.acpDiagnostics[acpProvider] != null : true;
  useEffect(() => {
    if (!acpProvider || acpLoaded) return;
    void loadAcpDiagnostics(acpProvider);
  }, [acpLoaded, acpProvider, loadAcpDiagnostics]);

  const models = useMemo(() => descriptor.models(ctx), [descriptor, ctx]);

  // This computer in the page's list of computers.
  const here = page?.signIns.computers.find((computer) => computer.id === machineId || (isThisMachine && computer.kind === "this"))?.id ?? machineId;
  const where: AccountsWhere | null = page?.accounts && whereProvider
    ? { ...page.accounts, provider: whereProvider, computers: page.signIns.computers, computerId: here, refreshing: page.signIns.refreshing, refresh: page.signIns.refresh, providerLabel: descriptor.label, signIns: page.signIns }
    : null;
  // Not set up on this computer, but on another one: its models are there.
  const notHere = status.state === "sign-in" || status.state === "unknown" || status.state === "not-installed";
  const modelComputers = notHere && where
    ? providerWhere(where, where.computers).computers.filter((computer) => computer.id !== here && computer.kind !== "cloud")
    : [];

  // The provider's own sign-in, when the Accounts box has none for it: a list
  // of model providers (OpenCode, Pi), or a provider with no accounts to list.
  // Hidden while what it holds renders nothing (the first status read).
  const ownSignInCard = Boolean(SignInList) || !(multiAccountProvider || signInsProvider);
  const showAuthActions = Boolean(AuthActions) && (!connected || !multiAccountProvider);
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

  return (
    <div className="ade-pv-details-stack">
      {multiAccountProvider ? <ComputerAccountSettings provider={multiAccountProvider} /> : null}
      {signInCard}
      <div className="ade-pv-provider-body">
        {/* ── Left: state, models, troubleshooting ── */}
        <div className="ade-pv-provider-col">
          <section className="kit-card">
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
          </section>

          <section className="kit-card">
            <header className="kit-card-head">
              <Cube size={14} />
              Models
              {modelComputers.length ? null : <span className="kit-card-head-count">{models.length}</span>}
            </header>
            <div className="kit-card-body">
              {modelComputers.length
                ? <ModelsElsewhere label={descriptor.label} machineWords={machineWords} computers={modelComputers} />
                : <ModelsListBody descriptor={descriptor} ctx={ctx} models={models} />}
            </div>
          </section>

          <TroubleshootingCard descriptor={descriptor} ctx={ctx} status={status} version={version} facts={facts} />
        </div>

        {/* ── Right: this provider's own settings, then the starting context ── */}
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
          {ctx.projectConfigEditable ? (
            <CompactionSettings provider={descriptor.id} value={ctx.projectConfigSnapshot?.effective.ai?.compaction?.[descriptor.id]}
              onChange={async (value) => {
                await withProjectSettingsBound(
                  window.ade.ai.updateConfig({ compaction: { [descriptor.id]: value ?? {} } }, ctx.projectPin ?? pin),
                  ctx.machineName,
                  isThisMachine,
                );
                await ctx.actions.refreshStatus();
              }} />
          ) : null}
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
                : undefined
            }
          />
          {/* Last: the starting context is long and read-only, so it never
              pushes a control down. It lists the project's files, so it is
              read from this repository's copy there when there is one
              (bounded: its drive can stop answering), else from the machine.
              Its paths open on This computer only. */}
          <ProviderContextPanel providerId={descriptor.id} providerLabel={descriptor.label} providerLogo={descriptor.logo(14)} pin={ctx.projectPin ?? pin}
            canReveal={isThisMachine && (!pin || pin.kind === "local") && !isWebClientMode()} />
        </div>
      </div>
    </div>
  );
}
