/**
 * The sign-in card: a chat whose provider is signed out on the chat's machine.
 *
 * It takes the composer's place, the way the connect card does, wearing the
 * provider's banner and logo from its Settings page. One tap runs that
 * provider's own sign-in ON THE CHAT'S MACHINE, through the same host flows
 * Settings uses (`providerInstances.login*` for Claude and Codex,
 * `ai.cliLogin*` for the CLIs ADE signs in headlessly, Cursor's and
 * Antigravity's own actions), all routed by the chat's `pin`. The card shows
 * what that machine's sign-in printed (a link, a device code, a field for a
 * pasted code) and closes only once the machine reads the login back.
 *
 * A browser that has to come back to the machine's localhost only works when
 * the chat runs on the computer in front of the person; for Claude and Codex
 * on remote/cloud/web, the card opens the private sign-in terminal sheet
 * (`ProviderTerminalSignInSheet`). For Antigravity, local Desktop runs
 * `agy login` with a browser loopback. On remote computers, Web and Cloud,
 * DAEX passes the pasted Google code to `agy acp --login` without saving it.
 *
 * The body uses the parts of the Settings sign-in sheet (`signInSheetParts`):
 * the account note, the three steps, the code with "Open sign-in page", the
 * paste box, and the end states. There is no popup in a chat.
 *
 * The layout (`providerSignInCard.css`): the banner holds only the logo, the
 * title, the quiet line under it (the computer, the account) and the close
 * button. The footer holds "Open settings" on the left and the one main
 * button on the right.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowSquareOut, SpinnerGap, X } from "@phosphor-icons/react";
import type { KimiLoginRegion, OpenProjectBinding } from "../../../shared/types";
import { isAntigravitySignInRunning } from "../../../shared/types/config";
import { isUnsupportedAdeActionError } from "../../../shared/codedError";
import { settingsEntryById } from "../../../shared/settingsManifest";
import { sameMachineKey } from "../../../shared/machineAddress";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { checkProviderSignIn } from "../../lib/providerSignInCheck";
import { invalidateAiDiscoveryCache } from "../../lib/aiDiscoveryCache";
import { openExternalUrl } from "../../lib/openExternal";
import { adeCloudLaneMachineKey } from "../../state/adeCloudLaneWake";
import { watchedCloudMachines } from "../remoteTargets/useCloudMachines";
import { useCloudComputerName } from "../remoteTargets/useCloudComputerName";
import { confirmDialog } from "../ui/dialog/confirm";
import { wakeUsesCredits } from "../settings/providers/cloud/CloudProviderSignInSheet";
import { ProviderTerminalSignInSheet } from "../settings/providers/ClaudeTerminalSignInSheet";
import { isWebClientMode } from "../../lib/webClientMode";
import { ProviderLogo } from "../shared/ProviderLogos";
import { providerBrand } from "../settings/providers/providerBrand";
import { pinnedProviderInstances } from "../settings/providers/accounts/useProviderInstances";
import { useSignInApiKey } from "../settings/providers/keys/SignInApiKey";
import { isMachineFirstSettingsProvider } from "../settings/providers/providerPageModel";
import { formatSignInFailureReport } from "../settings/providers/providerDiagnosticsReport";
import { providerActionMessage } from "../settings/providers/providerErrorMessage";
import {
  ensureCloudSignInComputerAwake,
  isCloudComputerAsleepOrBackoffError,
  isCloudPinSleeping,
  retryTransientSignInCall,
  useSignInPoll,
} from "../settings/providers/signInTransport";
import {
  SignInAccountNote,
  SignInCodePanel,
  SignInFailure,
  SignInMismatch,
  SignInPasteBox,
  SignInSteps,
  SignInSuccess,
  linkHost,
  signInAccountMismatch,
  signInMachineWords,
  useEnterOpensSignInPage,
  type SignInStage,
} from "../settings/providers/signInSheetParts";
import { CHAT_AUTH_RECOVERED_EVENT } from "./AgentCliAuthCard";
import { CardReceipt, cardEscapeHandler } from "./composerCardParts";
import { ProviderCardFrame } from "./providerCardFrame";
import "./providerSignInCard.css";
import { BRAND } from "../../../shared/brand";
import { captureProviderSetup, normalizeAnalyticsProvider } from "../../onboarding/onboardingAnalytics";

const POLL_MS = 1_000;
/** How long "Signed in" stays on the card before the composer comes back. */
const SUCCESS_HOLD_MS = 1_200;
const SIGN_IN_ANALYTICS_INTERVAL_MS = 10 * 60_000;

/**
 * How one sign-in from the card ended (`docs/logging.md`, `chat` /
 * `provider_sign_in`). Emitted here because the card is the only place that
 * knows a chat asked for it; the host runners also serve Settings. One event
 * per attempt, the provider's coarse family only.
 */
function captureSignInOutcome(provider: string, outcome: "completed" | "cancelled" | "failed"): void {
  try {
    void window.ade?.analytics?.capture({
      event: "ade_feature_used",
      properties: {
        feature: "chat",
        action: "provider_sign_in",
        outcome,
        provider: normalizeAnalyticsProvider(provider),
        source: "renderer_route",
      },
      // Repeated tries in a row count once per outcome.
      dedupeKey: `chat_provider_sign_in_${outcome}`,
      minimumIntervalMs: SIGN_IN_ANALYTICS_INTERVAL_MS,
    }).catch(() => undefined);
  } catch {
    // Analytics never blocks a sign-in.
  }
}

type SignInKind = "account" | "cli" | "cursor" | "antigravity" | "settings";

type ProviderSignInSpec = {
  label: string;
  /**
   * Who the person signs in with: "Continue with Claude". Left out when the
   * sign-in belongs to the agent itself: "Sign in to Codex" runs `codex login`,
   * and "Continue with ChatGPT" is the label of OpenAI's separate app program.
   */
  via?: string;
  kind: SignInKind;
  /** The `providerBrand` id, when it is not the provider id. */
  brandId?: string;
};

const SPECS: Record<string, ProviderSignInSpec> = {
  claude: { label: "Claude Code", via: "Claude", kind: "account" },
  codex: { label: "Codex", kind: "account" },
  cursor: { label: "Cursor", via: "Cursor", kind: "cursor" },
  copilot: { label: "GitHub Copilot", via: "GitHub", kind: "cli" },
  grok: { label: "Grok Build", via: "Grok Build", kind: "cli" },
  kimi: { label: "Kimi Code", via: "Kimi", kind: "cli" },
  droid: { label: "Droid", via: "Factory", kind: "cli" },
  muse: { label: "Muse Code", via: "Meta", kind: "cli" },
  devin: { label: "Devin", via: "Devin", kind: "cli" },
  antigravity: { label: "Antigravity", via: "Google", kind: "antigravity" },
  // Signed in by a key or a sub-provider of their own: Settings has the form.
  qwen: { label: "Qwen Code", via: "Qwen", kind: "settings" },
  opencode: { label: "OpenCode", via: "OpenCode", kind: "settings" },
  pi: { label: "Pi", via: "Pi", kind: "settings" },
};

/** The card for a provider, or null when ADE has none for it. */
export function providerSignInSpec(provider: string | null | undefined): ProviderSignInSpec | null {
  return provider ? SPECS[provider] ?? null : null;
}

/**
 * Providers whose "not signed in" status is a login ADE can read on the
 * machine, so the card can show before a send. The rest (keys and
 * sub-providers) show it only after a turn fails on sign-in.
 */
export function providerSignInKnownBeforeSend(provider: string | null | undefined): boolean {
  const spec = providerSignInSpec(provider);
  return Boolean(spec && spec.kind !== "settings");
}

/** Picker families that name a provider by its maker. */
const FAMILY_PROVIDER: Record<string, string> = {
  anthropic: "claude",
  openai: "codex",
  factory: "droid",
  moonshot: "kimi",
  xai: "grok",
  "github-copilot": "copilot",
};

/**
 * The Settings page that signs a provider in, for a provider id or a picker
 * family; the providers list for one with no page of its own.
 */
export function providerSettingsEntryId(providerOrFamily: string | null | undefined): string {
  const provider = providerOrFamily ? FAMILY_PROVIDER[providerOrFamily] ?? providerOrFamily : null;
  const entryId = provider ? `agents.provider.${provider}` : null;
  return entryId && settingsEntryById(entryId) ? entryId : "agents.providers";
}

const KIMI_REGIONS: ReadonlyArray<{ id: KimiLoginRegion; label: string }> = [
  { id: "global", label: "kimi.ai" },
  { id: "mainland-cn", label: "kimi.com (China)" },
];

type Flow = {
  phase: "idle" | "starting" | "waiting" | "verifying" | "done" | "failed";
  url: string | null;
  deviceCode: string | null;
  /** The machine's sign-in waits for a code (or address) pasted from the browser. */
  awaitingCode: boolean;
  /** Local Desktop Antigravity Google sign-in via browser loopback (CLI opens the browser). */
  loopback: boolean;
  email: string | null;
  message: string | null;
};

/**
 * A sign-in that comes back to the machine's localhost finishes only in a
 * browser on that machine; from another screen or web, Claude and Codex open
 * the private terminal sign-in sheet instead.
 */
function browserOnHost(runsHere: boolean): boolean {
  return runsHere && !isWebClientMode();
}

/** A sign-in page link the card may open: http(s) only, whatever a CLI printed. */
function signInPageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const protocol = new URL(url).protocol;
    return protocol === "https:" || protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

const IDLE: Flow = { phase: "idle", url: null, deviceCode: null, awaitingCode: false, loopback: false, email: null, message: null };
const ANTIGRAVITY_SIGN_IN_TIMEOUT_MS = 300_000;
const KEY_ARRIVAL_TRIES = 6;
const KEY_ARRIVAL_WAIT_MS = 2_000;

function startFailure(err: unknown, machineName: string): string {
  if (isUnsupportedAdeActionError(err)) {
    return `${BRAND.NAME} on ${machineName} is too old to sign in from a chat. Update ${BRAND.NAME} there, or sign in from its Settings.`;
  }
  return providerActionMessage(err, "That sign-in could not start.");
}

type HostStatus = {
  loginId: string;
  state: "running" | "verifying" | "succeeded" | "failed" | "cancelled" | string;
  url: string | null;
  deviceCode?: string;
  awaitingCode: boolean;
  email?: string;
  message?: string;
  opensBrowser?: boolean;
};

/**
 * One sign-in on the chat's machine, for whichever host flow the provider
 * uses. Polls only while it runs, and stops the machine's login when the card
 * goes away mid-flow.
 */
function useProviderSignInFlow(args: {
  provider: string;
  kind: SignInKind;
  pin: OpenProjectBinding | null;
  runsHere: boolean;
  machineName: string;
  instanceId: string | null;
}) {
  const { provider, kind, pin, runsHere, machineName, instanceId } = args;
  const [flow, setFlow] = useState<Flow>(IDLE);
  /** A pasted code the machine refused; kept apart so the next poll keeps it up. */
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [waking, setWaking] = useState(false);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  /** The running login on the machine, to read, answer and stop. */
  const loginRef = useRef<{ id: string; live: boolean } | null>(null);
  const openedRef = useRef<string | null>(null);
  const antigravityTransportRef = useRef<"browser-loopback" | "paste">(browserOnHost(runsHere) ? "browser-loopback" : "paste");
  /** An attempt started and not yet counted as ended (analytics). */
  const attemptOpenRef = useRef(false);
  const failureReasonRef = useRef<string | null>(null);
  const endAttempt = useCallback((outcome: "completed" | "cancelled" | "failed") => {
    if (!attemptOpenRef.current) return;
    attemptOpenRef.current = false;
    captureSignInOutcome(provider, outcome);
    if (outcome === "completed") {
      captureProviderSetup({ provider, outcome: "completed" });
    } else if (outcome === "failed") {
      captureProviderSetup({
        provider,
        outcome: "failed",
        reason: failureReasonRef.current ?? (openedRef.current ? "auth" : "start_failed"),
      });
    }
    failureReasonRef.current = null;
  }, [provider]);

  useEffect(() => {
    captureProviderSetup({ provider, outcome: "shown" });
  }, [provider]);

  // The link opens in the browser in front of the person, once per sign-in,
  // unless the machine's own sign-in already opened it on this computer.
  const openOnce = useCallback((loginId: string, rawUrl: string | null, hostOpensIt: boolean) => {
    const url = signInPageUrl(rawUrl);
    if (!url || openedRef.current === loginId) return;
    openedRef.current = loginId;
    if (hostOpensIt && runsHere) return;
    openExternalUrl(url);
  }, [runsHere]);

  const applyHost = useCallback((seq: number, next: HostStatus, hostOpensIt: boolean) => {
    if (seq !== seqRef.current || !aliveRef.current) return;
    const live = next.state === "running" || next.state === "verifying";
    loginRef.current = { id: next.loginId, live };
    if (next.state === "running") openOnce(next.loginId, next.url, next.opensBrowser ?? hostOpensIt);
    setFlow({
      phase: next.state === "succeeded" ? "done"
        : next.state === "verifying" ? "verifying"
        : live ? "waiting"
        : "failed",
      url: signInPageUrl(next.url),
      deviceCode: next.deviceCode ?? null,
      awaitingCode: next.awaitingCode,
      loopback: false,
      email: next.email ?? null,
      message: next.state === "cancelled" ? null : next.message ?? (live ? null : "The sign-in did not finish. Try again."),
    });
  }, [openOnce]);

  const stopOnHost = useCallback(() => {
    const open = loginRef.current;
    loginRef.current = null;
    if (!open?.live) return;
    const p = pinRef.current;
    if (kind === "account") void pinnedProviderInstances(p)?.loginCancel?.({ loginId: open.id }).catch(() => undefined);
    else if (kind === "cli") void window.ade?.ai?.cliLoginCancel?.({ loginId: open.id }, p).catch(() => undefined);
    else if (kind === "antigravity") void window.ade?.ai?.antigravitySignInCancel?.({ flowId: open.id }, p).catch(() => undefined);
    else if (kind === "cursor") void window.ade?.ai?.cursorAuthCancel?.(p).catch(() => undefined);
  }, [kind]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // Gone mid-flow (Not now, another chat): that attempt was cancelled.
      endAttempt("cancelled");
      stopOnHost();
    };
  }, [endAttempt, stopOnHost]);

  useEffect(() => {
    if (flow.phase === "done") endAttempt("completed");
    else if (flow.phase === "failed") endAttempt("failed");
  }, [endAttempt, flow.phase]);

  const applyAntigravity = useCallback((seq: number, next: Awaited<ReturnType<NonNullable<typeof window.ade.ai.antigravitySignInStatus>>> | null) => {
    if (!next || seq !== seqRef.current || !aliveRef.current) return;
    const live = isAntigravitySignInRunning(next);
    const resolvedTransport = next.transport
      ?? (next.authorizationUrl || next.acceptsCallbackUrl ? "paste" : antigravityTransportRef.current);
    antigravityTransportRef.current = resolvedTransport;
    const loopback = resolvedTransport === "browser-loopback";
    if (next.flowId) loginRef.current = { id: next.flowId, live };
    if (!loopback && next.phase === "waiting" && next.flowId && next.authorizationUrl) {
      openOnce(next.flowId, next.authorizationUrl, false);
    }
    const pasteCodeDelivered = !loopback
      && next.phase === "waiting"
      && !next.acceptsCallbackUrl
      && Boolean(next.authorizationUrl);
    setFlow({
      phase: next.phase === "succeeded" ? "done"
        : next.phase === "verifying" || pasteCodeDelivered ? "verifying"
        : live ? "waiting"
        : next.phase === "idle" ? "idle"
        : "failed",
      url: loopback ? null : signInPageUrl(next.authorizationUrl),
      deviceCode: null,
      awaitingCode: !loopback && next.acceptsCallbackUrl,
      loopback,
      email: next.phase === "succeeded" ? next.accountEmail?.trim() || null : null,
      message: next.phase === "failed"
        ? next.message ?? "The sign-in did not finish. Try again."
        : loopback && next.phase === "waiting"
          ? next.message
          : null,
    });
  }, [openOnce]);

  const start = useCallback((options?: { kimiRegion?: KimiLoginRegion; antigravityTransport?: "browser-loopback" | "paste"; antigravityMethod?: "oauth-personal" | "gemini-api-key" }) => {
    stopOnHost();
    const seq = ++seqRef.current;
    openedRef.current = null;
    attemptOpenRef.current = true;
    const antigravityTransport = options?.antigravityTransport ?? (browserOnHost(runsHere) ? "browser-loopback" : "paste");
    antigravityTransportRef.current = antigravityTransport;
    setSubmitError(null);
    setReconnecting(false);
    setWaking(false);
    setFlow({ ...IDLE, phase: "starting", loopback: kind === "antigravity" && antigravityTransport === "browser-loopback" });
    let activePin = pinRef.current;
    const fail = (err: unknown) => {
      if (seq !== seqRef.current || !aliveRef.current) return;
      loginRef.current = null;
      setWaking(false);
      failureReasonRef.current = isUnsupportedAdeActionError(err) ? "unsupported" : "start_failed";
      setFlow({
        ...IDLE,
        phase: "failed",
        loopback: kind === "antigravity" && antigravityTransport === "browser-loopback",
        message: startFailure(err, machineName),
      });
    };
    const runStart = async (p: OpenProjectBinding | null) => {
      if (kind === "account") {
        const api = pinnedProviderInstances(p);
        if (!api?.loginStart) throw new Error(`${BRAND.NAME} on ${machineName} cannot sign in from a chat. Update ${BRAND.NAME} there.`);
        const accounts = await api.list({ provider: provider as "claude" | "codex" });
        let account = accounts.find((entry) => entry.id === instanceId) ?? accounts.find((entry) => entry.isDefault) ?? null;
        if (!account) {
          const created = await api.create({ provider: provider as "claude" | "codex" }).catch((err: unknown) => {
            if (!providerActionMessage(err, "").includes("needs a label")) throw err;
            return api.create({ provider: provider as "claude" | "codex", label: SPECS[provider]?.label ?? provider });
          });
          account = created.instance;
        }
        const next = await api.loginStart({ id: account.id });
        applyHost(seq, next, true);
        return;
      }
      if (kind === "cli") {
        const begin = window.ade?.ai?.cliLoginStart;
        if (!begin) throw new Error(`This window cannot sign in to ${SPECS[provider]?.label ?? provider}. Sign in from Settings.`);
        const next = await begin({
          provider: provider as Parameters<typeof begin>[0]["provider"],
          ...(provider === "kimi" ? { kimiRegion: options?.kimiRegion ?? "global" } : {}),
          // The card shows because the machine reads this provider as signed
          // out: a login still on disk is one the provider refused, so the
          // machine must not end the sign-in "signed in" on it (Droid).
          savedLoginRejected: true,
          ...(provider === "grok" && !browserOnHost(runsHere) ? { deviceAuth: true } : {}),
        }, p);
        applyHost(seq, next, false);
        return;
      }
      if (kind === "antigravity") {
        const begin = window.ade?.ai?.antigravitySignInStart;
        if (!begin) throw new Error(`${BRAND.NAME} on ${machineName} cannot sign in to Antigravity yet. Update ${BRAND.NAME} there.`);
        if (options?.antigravityMethod === "gemini-api-key") {
          // The account's key can reach another computer a moment after it is saved.
          for (let attempt = 1; ; attempt += 1) {
            try {
              applyAntigravity(seq, await begin({ method: "gemini-api-key" }, p));
              return;
            } catch (err) {
              if (attempt >= KEY_ARRIVAL_TRIES || !/^Save a Gemini API key\b/.test(providerActionMessage(err, ""))) throw err;
            }
            await new Promise((resolve) => window.setTimeout(resolve, KEY_ARRIVAL_WAIT_MS));
            if (seq !== seqRef.current || !aliveRef.current) return;
          }
        }
        const next = await begin({
          method: "oauth-personal",
          transport: antigravityTransport,
          timeoutMs: ANTIGRAVITY_SIGN_IN_TIMEOUT_MS,
        }, p);
        applyAntigravity(seq, next);
        return;
      }
      if (kind === "cursor") {
        const login = window.ade?.ai?.cursorAuthLogin;
        if (!login) throw new Error("This window cannot sign in to Cursor. Sign in from Settings.");
        loginRef.current = { id: `cursor:${seq}`, live: true };
        setFlow({ ...IDLE, phase: "waiting" });
        const result = await login(p);
        if (seq !== seqRef.current || !aliveRef.current) return;
        loginRef.current = null;
        if (!result.ok) {
          setFlow({ ...IDLE, phase: "failed", message: result.error || "Cursor sign-in failed." });
          return;
        }
        setFlow((prev) => ({ ...prev, phase: "verifying" }));
        const verified = await window.ade.ai.verifyApiKey("cursor", p).catch(() => null);
        if (seq !== seqRef.current || !aliveRef.current) return;
        setFlow(verified && !verified.ok
          ? { ...IDLE, phase: "failed", message: verified.message || "Cursor did not accept that sign-in." }
          : { ...IDLE, phase: "done", email: result.email ?? null });
      }
    };
    const confirmCloudWake = async (p: OpenProjectBinding | null): Promise<boolean> => {
      const machineKey = adeCloudLaneMachineKey(p);
      if (!machineKey) return true;
      const snapshot = watchedCloudMachines();
      const cloudMachine = snapshot?.state === "ok"
        ? snapshot.machines.find((candidate) => sameMachineKey(machineKey, candidate.machineKey)) ?? null
        : null;
      const needsConsent = cloudMachine == null || snapshot?.state !== "ok" || wakeUsesCredits(cloudMachine, snapshot.account);
      if (!needsConsent) return true;
      const computerName = cloudMachine?.name ?? machineName;
      return confirmDialog({
        title: `Wake ${computerName}?`,
        message: cloudMachine
          ? `${computerName} is asleep and uses credits while it's awake. It goes back to sleep by itself.`
          : `${computerName} is asleep and may use credits while it's awake. It goes back to sleep by itself.`,
        confirmLabel: "Wake it and sign in",
      });
    };
    void (async () => {
      let woke = false;
      if (isCloudPinSleeping(activePin)) {
        const confirmed = await confirmCloudWake(activePin);
        if (seq !== seqRef.current || !aliveRef.current) return;
        if (!confirmed) {
          endAttempt("cancelled");
          setFlow(IDLE);
          return;
        }
        woke = true;
        setWaking(true);
        activePin = await ensureCloudSignInComputerAwake(activePin, { forceWake: true });
        if (seq !== seqRef.current || !aliveRef.current) return;
        pinRef.current = activePin;
        setWaking(false);
      }
      try {
        await runStart(activePin);
      } catch (err) {
        if (!woke && isCloudComputerAsleepOrBackoffError(err)) {
          const confirmed = await confirmCloudWake(activePin);
          if (seq !== seqRef.current || !aliveRef.current) return;
          if (!confirmed) {
            endAttempt("cancelled");
            setFlow(IDLE);
            return;
          }
          setWaking(true);
          activePin = await ensureCloudSignInComputerAwake(activePin, { forceWake: true });
          if (seq !== seqRef.current || !aliveRef.current) return;
          pinRef.current = activePin;
          setWaking(false);
          await runStart(activePin);
          return;
        }
        throw err;
      }
    })().catch(fail);
  }, [applyAntigravity, applyHost, endAttempt, instanceId, kind, machineName, provider, runsHere, stopOnHost]);


  // Cursor reports its sign-in page through its status: show it, and open it
  // here when the chat runs on another computer (the SDK opened it there).
  const cursorWaitingForLink = kind === "cursor" && flow.phase === "waiting" && !flow.url;
  useSignInPoll({
    active: cursorWaitingForLink && Boolean(window.ade?.ai?.cursorAuthStatus),
    intervalMs: POLL_MS,
    poll: async () => {
      const read = window.ade?.ai?.cursorAuthStatus;
      if (!read) return;
      const seq = seqRef.current;
      try {
        const status = await read(pinRef.current);
        const url = signInPageUrl(status?.loginUrl);
        if (!url || seq !== seqRef.current || !aliveRef.current) return;
        openOnce(`cursor:${seq}`, url, true);
        setFlow((prev) => (prev.phase === "waiting" ? { ...prev, url } : prev));
      } catch {
        return false;
      }
    },
  });

  // Poll the machine's sign-in while it runs. Pauses while the tab is hidden
  // (e.g. approving in another browser tab) and wakes immediately on return.
  // Transient transport/reconnect errors keep the flow & paste box alive.
  const pollActive = kind !== "cursor" && (flow.phase === "waiting" || flow.phase === "verifying");
  useSignInPoll({
    active: pollActive,
    intervalMs: POLL_MS,
    onReconnecting: setReconnecting,
    onError: (err) => {
      if (!aliveRef.current) return;
      loginRef.current = null;
      setFlow({ ...IDLE, phase: "failed", message: providerActionMessage(err, "Lost track of that sign-in.") });
    },
    poll: async () => {
      const open = loginRef.current;
      if (!open?.live) return;
      const seq = seqRef.current;
      const p = pinRef.current;
      if (kind === "account") {
        const next = await pinnedProviderInstances(p)?.loginStatus?.({ loginId: open.id });
        if (next) applyHost(seq, next, true);
      } else if (kind === "cli") {
        const next = await window.ade?.ai?.cliLoginStatus?.({ loginId: open.id }, p);
        if (next) applyHost(seq, next, false);
      } else if (kind === "antigravity") {
        const next = await window.ade?.ai?.antigravitySignInStatus?.(p);
        if (next) applyAntigravity(seq, next);
        else if (seq === seqRef.current && aliveRef.current) return false;
      }
    },
  });

  const submitCode = useCallback(async (code: string): Promise<boolean> => {
    const open = loginRef.current;
    const trimmed = code.trim();
    if (!open?.live || !trimmed) return false;
    const seq = seqRef.current;
    const p = pinRef.current;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await retryTransientSignInCall(
        async () => {
          if (kind === "account") {
            const next = await pinnedProviderInstances(p)?.loginSubmitCode?.({ loginId: open.id, code: trimmed });
            if (next) applyHost(seq, next, true);
          } else if (kind === "cli") {
            const next = await window.ade?.ai?.cliLoginSubmitCode?.({ loginId: open.id, code: trimmed }, p);
            if (next) applyHost(seq, next, false);
          } else if (kind === "antigravity") {
            applyAntigravity(seq, await window.ade?.ai?.antigravitySignInComplete?.({ flowId: open.id, callbackUrl: trimmed }, p) ?? null);
          }
        },
        {
          isCancelled: () => seq !== seqRef.current || !aliveRef.current,
          onRetry: () => {
            if (seq === seqRef.current && aliveRef.current) setReconnecting(true);
          },
        },
      );
      if (seq === seqRef.current && aliveRef.current) setReconnecting(false);
      return true;
    } catch (err) {
      if (seq !== seqRef.current || !aliveRef.current) return false;
      setReconnecting(false);
      setSubmitError(providerActionMessage(err, "That code was not accepted."));
      return false;
    } finally {
      if (seq === seqRef.current && aliveRef.current) setSubmitting(false);
    }
  }, [applyAntigravity, applyHost, kind]);

  const cancel = useCallback(() => {
    endAttempt("cancelled");
    stopOnHost();
    seqRef.current += 1;
    setReconnecting(false);
    setSubmitting(false);
    setSubmitError(null);
    setFlow(IDLE);
  }, [endAttempt, stopOnHost]);

  return { flow, submitError, submitting, reconnecting, waking, start, submitCode, cancel };
}

/** The provider's flat mark: its brand logo where it has one, else ADE's. */
function brandMark(providerId: string, size: number) {
  const brand = providerBrand(SPECS[providerId]?.brandId ?? providerId);
  return brand.logo.kind === "solid" ? brand.logo.mark(size) : <ProviderLogo family={providerId} size={size} />;
}

export type ProviderSignInNeed = {
  provider: string;
  /** No login on the machine yet, or a turn that just failed on its sign-in. */
  reason: "no-login" | "failed-turn";
  /**
   * A failed turn on ADE Cloud waited for this computer to renew the sign-in,
   * and it did not (`system_notice.providerLogin` "owner_off").
   */
  ownerLabel?: string | null;
  /**
   * The provider inside the agent whose sign-in failed, when it is not the
   * agent's own: Pi's xAI after xAI refused its saved sign-in.
   */
  signInTarget?: string | null;
};

/**
 * The card in the composer's place. Enter signs in, Esc says not now.
 */
export function ProviderSignInComposer({
  need,
  pin,
  runsHere,
  machineName,
  instanceId,
  accountEmail,
  onSignedIn,
  onDismiss,
  onOpenSettings,
}: {
  need: ProviderSignInNeed;
  /** The chat's machine; null is the tab's own machine. */
  pin: OpenProjectBinding | null;
  /** The chat runs on the computer in front of the person. */
  runsHere: boolean;
  machineName: string;
  /** The Claude or Codex account the chat runs as; null is the default. */
  instanceId: string | null;
  /** The account that was signed in, when the machine still names it. */
  accountEmail: string | null;
  onSignedIn: () => void;
  onDismiss: () => void;
  onOpenSettings: () => void;
}) {
  const spec = providerSignInSpec(need.provider) ?? { label: need.provider, via: need.provider, kind: "settings" as const };
  const computerName = useCloudComputerName({ pin }, machineName);
  // The machine inside a sentence or the chip: "this computer" for the local
  // one (never its stored "This computer"), else its own name.
  const where = signInMachineWords(runsHere || machineName === THIS_MACHINE_NAME, computerName);
  const { flow, submitError, submitting, reconnecting, waking, start, submitCode, cancel } = useProviderSignInFlow({
    provider: need.provider,
    kind: spec.kind,
    pin,
    runsHere,
    machineName: where,
    instanceId,
  });
  const useRemoteTerminalSheet = (need.provider === "claude" || need.provider === "codex") && !browserOnHost(runsHere);
  const terminalProvider = need.provider === "codex" ? "codex" : "claude";
  const [keySaved, setKeySaved] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [region, setRegion] = useState<KimiLoginRegion>("global");
  const [code, setCode] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const signingIn = flow.phase === "starting" || flow.phase === "waiting" || flow.phase === "verifying";
  // The account ADE knew before the sign-in, and the one the provider names
  // after it. Only both together can say "this is the wrong account".
  const expectedAccount = accountEmail?.trim() || null;
  const [checkedAccount, setCheckedAccount] = useState<string | null>(null);
  // Antigravity can name its account a moment after the sign-in: the check does.
  const signedInAs = flow.email?.trim() || checkedAccount;
  const wrongAccount = flow.phase === "done" && signInAccountMismatch(expectedAccount, signedInAs);

  // Signed in: the machine read the login back. Run the provider's own check
  // there once (it also drops the model caches), then hand the composer back
  // after a beat, unless the account is not the one the chat runs as, or the
  // check says the provider still refuses the login: handing back then would
  // re-send, fail on that login, and bring this card back, round and round.
  const pinRef = useRef(pin);
  pinRef.current = pin;
  /** The check after "signed in": null while it runs, else whether the composer may come back. */
  const [readBack, setReadBack] = useState<{ ok: true } | { ok: false; message: string } | null>(null);
  useEffect(() => {
    if (flow.phase !== "done") return undefined;
    let alive = true;
    setReadBack(null);
    setCheckedAccount(null);
    void checkProviderSignIn(need.provider, pinRef.current).then((check) => {
      if (!alive) return;
      if (need.provider === "antigravity") setCheckedAccount(check.account?.trim() || null);
      setReadBack(check.state === "signed-out"
        ? { ok: false, message: check.reason?.trim() || `${spec.label} still refuses this sign-in on ${where}.` }
        : { ok: true });
    });
    return () => { alive = false; };
  }, [flow.phase, need.provider, spec.label, where]);
  const readBackRefused = flow.phase === "done" && readBack?.ok === false ? readBack.message : null;
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;
  useEffect(() => {
    if (flow.phase !== "done" || wrongAccount || readBack?.ok !== true) return undefined;
    const timer = window.setTimeout(() => onSignedInRef.current(), SUCCESS_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [flow.phase, readBack, wrongAccount]);

  const begin = useCallback(() => {
    if (useRemoteTerminalSheet) {
      setTerminalOpen(true);
      return;
    }
    if (spec.kind === "settings") {
      onOpenSettings();
      return;
    }
    setReadBack(null);
    setCode("");
    start(need.provider === "kimi" ? { kimiRegion: region } : undefined);
  }, [need.provider, onOpenSettings, region, spec.kind, start, useRemoteTerminalSheet]);

  const beginAntigravityPaste = useCallback(() => {
    setReadBack(null);
    setCode("");
    start({ antigravityTransport: "paste" });
  }, [start]);

  // A Claude, Codex or Gemini key goes to the account, through the sheet Settings uses.
  const key = useSignInApiKey(need.provider, spec.label, pin, (here, automatic) => {
    invalidateAiDiscoveryCache();
    if (!here) return;
    // The key is what Antigravity on that computer signs in with now, so the chat goes on.
    if (need.provider === "antigravity" && automatic) {
      setReadBack(null);
      start({ antigravityMethod: "gemini-api-key" });
    } else setKeySaved(true);
  });
  const addKey = isMachineFirstSettingsProvider(need.provider) || need.provider === "grok" ? key.actions[0] ?? null : null;

  const submit = useCallback(() => {
    const value = code;
    void submitCode(value).then((ok) => {
      if (ok) setCode((current) => (current === value ? "" : current));
    });
  }, [code, submitCode]);

  // Enter opens the sign-in page (and copies the code) while the card waits.
  useEnterOpensSignInPage(rootRef, flow.phase === "waiting" ? flow.url : null, flow.deviceCode, openExternalUrl);

  const onKeyDown = cardEscapeHandler({ signingIn: signingIn || terminalOpen, cancelSignIn: cancel, responding: terminalOpen || key.sheet !== null, onDecline: onDismiss });
  // Not now stops a running sign-in first, so one that finishes later saves
  // nothing for a card the person closed.
  const close = () => {
    if (signingIn) cancel();
    onDismiss();
  };
  const host = linkHost(flow.url);
  const brandId = spec.brandId ?? need.provider;
  const neutralBrand = providerBrand(brandId).neutral ? "true" : undefined;
  const target = need.reason === "failed-turn" ? need.signInTarget?.trim() || null : null;
  // "Again" only where a sign-in is known to have expired (a named target).
  // A failed turn is also what a computer that was never signed in reports.
  const heading = target ? `Sign in to ${target} again` : `Sign in to ${spec.label}`;
  const startLabel = spec.via ? `Continue with ${spec.via}` : `Sign in to ${spec.label}`;
  const reason = keySaved
    ? need.provider === "antigravity"
      ? "API key saved for manual use only. Choose it in Antigravity's settings to use it, or sign in to continue."
      : "API key saved. Select it in the model picker to use it, or sign in to continue with this subscription."
    : target
      ? `${spec.label}'s sign-in to ${target} expired or was revoked on ${where}. Sign in to ${target} again in ${spec.label}'s settings, then send your message again.`
      : need.reason === "failed-turn"
        ? need.ownerLabel
          ? `${need.ownerLabel} didn't renew the ${spec.label} sign-in in time. Sign in on ${where}, or pick another model. Your message sends again as soon as you're back in.`
          : `${spec.label} isn't signed in on ${where}. Your message sends as soon as you sign in.`
        : spec.kind === "settings"
          ? `${spec.label} has no sign-in on ${where} yet. Set it up there, then send.`
          : `${spec.label} isn't signed in on ${where} yet.`;
  const stage: SignInStage = flow.phase === "idle"
    ? "form"
    : flow.phase === "done"
      ? readBackRefused ? "failed" : wrongAccount ? "mismatch" : "done"
      : flow.phase === "starting" || (flow.phase === "waiting" && !flow.loopback && !flow.url && !flow.deviceCode && !flow.awaitingCode)
        ? "starting"
        : flow.phase;
  const failureTitle = flow.message || readBackRefused ? "Sign-in did not complete." : "The sign-in was stopped.";
  const failureDetail = readBackRefused ?? (flow.message ?? null);
  const report = useMemo(() => (flow.phase === "failed" && flow.message
    ? formatSignInFailureReport({
        provider: need.provider,
        providerLabel: spec.label,
        place: runsHere ? "this computer" : "another computer",
        stage: flow.url ? "after the sign-in page opened" : "before the sign-in page opened",
        title: failureTitle,
        detail: failureDetail,
        output: null,
        secrets: [flow.deviceCode, flow.url],
      })
    : null), [failureDetail, failureTitle, flow.deviceCode, flow.message, flow.phase, flow.url, need.provider, runsHere, spec.label]);
  // The sheet's words for the same box.
  const pageName = spec.kind === "antigravity" ? "Google" : host ?? "The sign-in page";
  const pasteLabel = spec.kind === "antigravity" ? "Paste the code Google shows" : "Paste the code from the sign-in page";
  const codeHint = flow.deviceCode
    ? `On ${host ?? "the sign-in page"}, check that it shows this code, then approve.`
    : flow.awaitingCode
      ? `${pageName} shows a code once you approve. Paste it below.`
      : `${host ?? "The sign-in page"} opens in your browser. Approve there.`;

  return (
    <ProviderCardFrame
      rootRef={rootRef}
      brandId={brandId}
      heading={heading}
      turn={stage === "done"}
      testId="provider-sign-in-composer"
      provider={need.provider}
      signInCard
      onKeyDown={onKeyDown}
      tools={(
        <>
          <span className="ade-psc-place">
            <span title={`This chat runs on ${where}`}>on {where}</span>
            {accountEmail ? <span title="The account this chat runs as" data-ph-mask="">{accountEmail}</span> : null}
          </span>
          <button
            type="button"
            className="ade-icc-close"
            title="Not now (Esc)"
            aria-label="Not now"
            data-testid="provider-sign-in-decline"
            onClick={close}
          >
            <X size={12} weight="bold" />
          </button>
        </>
      )}
    >
      <div className="ade-sis" data-compact="true" data-card="true">
        {stage === "form" || stage === "failed" ? <p className="ade-icc-reason">{reason}</p> : null}
        {spec.kind !== "settings" && (stage === "form" || signingIn) ? (
          <SignInAccountNote providerLabel={spec.label} expectedAccount={expectedAccount} />
        ) : null}

        {signingIn || stage === "done" ? (
          <SignInSteps stage={stage}>
            {spec.kind === "antigravity" && flow.loopback && stage === "waiting" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-start" }}>
                <span className="ade-sis-hint">
                  {flow.message || "Waiting for Google sign-in in your browser…"}
                </span>
                <button
                  type="button"
                  className="text-[12px] text-muted-fg underline-offset-2 hover:text-fg hover:underline"
                  onClick={beginAntigravityPaste}
                >
                  Use a sign-in code instead
                </button>
              </div>
            ) : (
              <>
                <SignInCodePanel
                  url={flow.url}
                  deviceCode={flow.deviceCode}
                  open={openExternalUrl}
                  hint={codeHint}
                  focusOpen={!flow.awaitingCode}
                  codeTestId="provider-sign-in-device-code"
                />
                {flow.awaitingCode ? (
                  <SignInPasteBox
                    label={pasteLabel}
                    placeholder={spec.kind === "antigravity" ? "Paste the code or address" : "Paste the code here"}
                    value={code}
                    onChange={setCode}
                    onSubmit={submit}
                    submitting={submitting}
                    submitLabel={spec.kind === "antigravity" ? "Continue" : "Submit"}
                    autoFocus
                    testId="provider-sign-in-code"
                    submitTestId="provider-sign-in-submit-code"
                  />
                ) : null}
              </>
            )}
          </SignInSteps>
        ) : null}

        {stage === "done" ? <SignInSuccess account={signedInAs} providerLabel={spec.label} /> : null}
        {stage === "mismatch" && expectedAccount && signedInAs ? (
          <SignInMismatch plain expected={expectedAccount} actual={signedInAs} />
        ) : null}
        {stage === "failed" ? (
          <SignInFailure plain title={failureTitle} detail={failureDetail} report={report} tone={failureDetail ? "crit" : "neutral"} />
        ) : null}

        {submitError && signingIn ? <SignInFailure plain title={submitError} report={null} /> : null}

        {need.provider === "kimi" && (stage === "form" || stage === "failed") ? (
          <span className="ade-icc-tabs ade-psc-tabs" role="tablist" aria-label="Kimi account region">
            {KIMI_REGIONS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={entry.id === region}
                className="ade-icc-tab"
                onClick={() => setRegion(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </span>
        ) : null}

        {stage === "form" || stage === "failed" ? (
          <div className="ade-psc-footer">
            {/* A provider set up in Settings has that as its main button. */}
            {spec.kind !== "settings" ? (
              <button
                type="button"
                className="ade-psc-ghost"
                data-edge="start"
                data-testid="provider-sign-in-settings"
                onClick={onOpenSettings}
              >
                Open settings
                <ArrowSquareOut size={12} aria-hidden />
              </button>
            ) : null}
            {stage === "failed" && spec.kind === "antigravity" && flow.loopback ? (
              <button
                type="button"
                className="ade-psc-ghost"
                data-testid="provider-sign-in-paste-fallback"
                onClick={beginAntigravityPaste}
              >
                Use a sign-in code instead
              </button>
            ) : null}
            {addKey ? (
              <button type="button" className="ade-psc-ghost" data-testid="provider-sign-in-add-key" onClick={addKey.onClick}>
                {addKey.label}
              </button>
            ) : null}
            <button
              type="button"
              className="ade-icc-primary ade-icc-primary-brand ade-psc-primary"
              data-neutral={neutralBrand}
              autoFocus
              data-testid="provider-sign-in-start"
              onClick={begin}
            >
              <span className="ade-psc-primary-label">
                {spec.kind === "settings"
                  ? target ? `Open ${spec.label}'s settings` : `Set up ${spec.label} on ${where}`
                  : stage === "failed" ? "Try again" : startLabel}
              </span>
            </button>
          </div>
        ) : stage === "mismatch" ? (
          <div className="ade-psc-footer">
            <button type="button" className="ade-psc-ghost" data-edge="start" onClick={() => onSignedInRef.current()}>
              <span>Keep {signedInAs}</span>
            </button>
            <button
              type="button"
              className="ade-icc-primary ade-icc-primary-brand ade-psc-primary"
              data-neutral={neutralBrand}
              onClick={begin}
            >
              Try again
            </button>
          </div>
        ) : signingIn ? (
          // What the card waits for on the left, Cancel on the right.
          <div className="ade-psc-footer">
            <span className="ade-sis-footer-status" role="status">
              <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" />
              {waking
                ? `Waking ${where}\u2026`
                : reconnecting
                  ? `Reconnecting to ${where}\u2026`
                  : stage === "starting"
                    ? "Starting the sign-in\u2026"
                    : stage === "verifying"
                      ? "Checking the sign-in\u2026"
                      : flow.loopback
                        ? "Waiting for Google sign-in in your browser\u2026"
                        : host ? `Waiting for ${host}\u2026` : "Waiting for the browser\u2026"}
            </span>
            <button type="button" className="ade-psc-ghost" data-edge="end" onClick={cancel}>Cancel</button>
          </div>
        ) : null}
        {key.sheet}
        {useRemoteTerminalSheet && terminalOpen && (
          <ProviderTerminalSignInSheet
            provider={terminalProvider}
            pin={pin}
            machineName={computerName}
            instanceId={instanceId}
            expectedEmail={accountEmail}
            fallbackToDefaultAccount
            onClose={(ok, savedKey) => {
              setTerminalOpen(false);
              if (savedKey) setKeySaved(true);
              if (ok) onSignedIn();
            }}
          />
        )}
      </div>
    </ProviderCardFrame>
  );
}

/**
 * The transcript's line for a turn that stopped on a signed-out provider. The
 * card itself sits in the composer; this records what happened, and turns to
 * "signed in again" once a later turn in the chat works.
 */
export function ProviderSignInReceipt({
  provider,
  displayName,
  machineName,
  sessionId,
  details,
}: {
  provider: string;
  displayName: string;
  machineName: string;
  sessionId: string | null;
  /** The provider's own words, folded away. */
  details?: string;
}) {
  const [recovered, setRecovered] = useState(false);
  useEffect(() => {
    if (!sessionId) return undefined;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string | null }>).detail;
      if (detail?.sessionId === sessionId) setRecovered(true);
    };
    window.addEventListener(CHAT_AUTH_RECOVERED_EVENT, handler);
    return () => window.removeEventListener(CHAT_AUTH_RECOVERED_EVENT, handler);
  }, [sessionId]);
  const brand = providerBrand(SPECS[provider]?.brandId ?? provider);
  const where = signInMachineWords(machineName === THIS_MACHINE_NAME, machineName);
  const logo = (
    <span className="ade-icc-receipt-logo" style={brand.banner} data-light={brand.lightBanner ? "true" : undefined} aria-hidden>
      {/* Its own box: an inline one adds the line's height and pushes the mark off centre. */}
      <span style={{ display: "grid", color: brand.logo.kind === "solid" ? brand.logo.face : brand.logo.color }}>{brandMark(provider, 11)}</span>
    </span>
  );
  return (
    <CardReceipt
      testId="provider-sign-in-receipt"
      logo={logo}
      state={recovered ? "done" : "not-done"}
      name={SPECS[provider]?.label ?? displayName}
      after={recovered ? `signed in on ${where}` : `isn't signed in on ${where}`}
      details={details}
    />
  );
}
