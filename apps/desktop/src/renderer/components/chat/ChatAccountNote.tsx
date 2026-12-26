import { useEffect, useMemo, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { CaretUpDown, Check } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import type { AgentChatEventEnvelope, AgentChatUsageAccount } from "../../../shared/types/chat";
import type { HarnessPreset } from "../../../shared/harnessPresets";
import {
  isProviderInstanceProvider,
  providerAccountCanTakeChats,
  providerAccountName,
  type ProviderInstance,
  type ProviderInstanceProvider,
} from "../../../shared/types/providerInstances";
import { providerDisplayName } from "../../../shared/pendingInputLabels";
import type { UsageSnapshot } from "../../../shared/types/usage";
import { ProviderLogo } from "../shared/ProviderLogos";
import { Banner } from "../ui/notice";
import { cn } from "../ui/cn";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS, MENU_LABEL_CLASS } from "../ui/paneMenuTokens";
import { useAgentChatApi } from "./agentChatApi";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { extractError } from "../../lib/format";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { usePinTargetsTab } from "../../state/crossMachineLanes";
import { saveChatPart, savedAccountOf, useSavedChatPart } from "../../state/chatActionsCache";
import { withChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { useChatActionsAvailabilityContext } from "./chatActionsCloudState";

/**
 * Which login, key or endpoint a chat runs on, as one quiet row pinned to the
 * bottom of the chat actions drawer.
 *
 * Truth comes in order: the account the latest finished turn reported (it is
 * what actually paid), then the account the chat is bound to (its
 * `instanceId`, resolved against this machine's provider-account registry),
 * then nothing. A provider with one identity per machine and no reported
 * email renders nothing rather than a placeholder.
 *
 * On Claude and Codex, when another signed-in account exists, the row opens a
 * menu that moves the chat to that account: same chat, same thread, next turn
 * on the other login.
 */

type ChatAccountNoteModel = {
  /** ProviderLogo family. */
  family: string;
  /** Email, "API key", or the local endpoint. */
  primary: string;
  /** Full detail for the hover title. */
  detail: string;
};

type ChatAccountNoteInput = {
  provider: string;
  /** The session's bound account. Absent on claude/codex means the default. */
  sessionInstanceId?: string | null;
  sessionCredentialId?: string | null;
  /** The latest finished turn's account, when one reported it. */
  turnAccount?: AgentChatUsageAccount | null;
  /** This provider's registry rows, or null while unread / unavailable. */
  instances: readonly ProviderInstance[] | null;
  /** The session's harness preset, when it launched under one. */
  preset?: HarnessPreset | null;
  /** The stored key's label for `sessionCredentialId`, when it was read. */
  credentialLabel?: string | null;
  /** What the note describes, for the hover text. */
  subject?: "chat" | "CLI";
};

function clean(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed : null;
}

/** The registry row a chat bound to `instanceId` actually launches on. */
function findInstance(
  instances: readonly ProviderInstance[] | null,
  provider: ProviderInstanceProvider,
  instanceId: string,
): ProviderInstance | null {
  if (!instances) return null;
  const forProvider = instances.filter((instance) => instance.provider === provider);
  // An id that no longer names an account falls back to the default at launch.
  return forProvider.find((instance) => instance.id === instanceId)
    ?? forProvider.find((instance) => instance.isDefault)
    ?? null;
}

/** The key name behind a keyed run: the preset's name, else the stored key's label. */
function keyName(input: ChatAccountNoteInput): string | null {
  const preset = input.preset ?? null;
  if (preset) return clean(preset.name) ?? (preset.source.kind === "key" ? clean(preset.source.label) : null);
  return clean(input.credentialLabel);
}

function resolveChatAccountNote(input: ChatAccountNoteInput): ChatAccountNoteModel | null {
  const provider = clean(input.provider);
  if (!provider) return null;
  const providerName = providerDisplayName(provider);
  const multi = isProviderInstanceProvider(provider) ? provider : null;
  const boundInstanceId = multi ? (clean(input.sessionInstanceId) ?? multi) : null;

  // A turn from before a provider handoff, or from before a usage-limit move
  // to another account, no longer describes where the next turn runs.
  let turn = input.turnAccount && input.turnAccount.provider === provider ? input.turnAccount : null;
  const turnInstanceId = clean(turn?.instanceId);
  if (turn && multi && turnInstanceId && turnInstanceId !== boundInstanceId) turn = null;

  const sourceLine = turn ? "Ran the latest turn." : `Bound to this ${input.subject ?? "chat"}; no turn has reported its account yet.`;

  if (turn?.kind === "api_key" || (!turn && (clean(input.sessionCredentialId) || input.preset?.source.kind === "key"))) {
    const name = keyName(input);
    const upstream = clean(turn?.upstream);
    return {
      family: provider,
      primary: "API key",
      detail: [`${providerName} · API key`, name, upstream ? `Model vendor: ${upstream}` : null, sourceLine]
        .filter(Boolean)
        .join("\n"),
    };
  }

  if (turn?.kind === "local") {
    const endpoint = clean(turn.endpoint);
    const upstream = clean(turn.upstream);
    return {
      family: provider,
      primary: endpoint ?? "Local model",
      detail: [`${providerName} · local model`, endpoint, upstream ? `Server: ${upstream}` : null, sourceLine]
        .filter(Boolean)
        .join("\n"),
    };
  }

  // A dropped turn's account is not where the chat runs now.
  const instance = multi && boundInstanceId
    ? findInstance(input.instances, multi, (turn ? turnInstanceId : null) ?? boundInstanceId)
    : null;
  const email = clean(turn?.email) ?? clean(instance?.account?.email);
  const plan = clean(turn?.plan) ?? clean(instance?.account?.plan);
  // An account is its email; a working pass without one is named by its title.
  const primary = email ?? (instance ? accountName(instance) : null);
  if (!primary) return null;
  return {
    family: provider,
    primary,
    detail: [
      `${providerName} account`,
      email,
      instance?.isDefault ? "Default for new chats" : null,
      plan ? `Plan: ${plan}` : null,
      instance && instance.loginBroken ? "Not signed in: this account needs a new sign-in." : null,
      sourceLine,
    ]
      .filter(Boolean)
      .join("\n"),
  };
}

/**
 * The note names the login that paid: its email when it has one, otherwise the
 * pass title. A working Claude pass can have no account record at all; calling
 * that "Not signed in" hides a selectable account.
 */
function accountName(instance: ProviderInstance): string {
  return instance.account?.email?.trim() || instance.label?.trim() || providerAccountName(instance);
}

/** The account the latest finished turn reported, scanning back from the end. */
function latestTurnAccount(events: readonly AgentChatEventEnvelope[]): AgentChatUsageAccount | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]?.event;
    if (event?.type === "done" && event.account) return event.account;
  }
  return null;
}

/** Other signed-in accounts this chat can move to. Copies of one login are one account. */
function switchTargets(
  instances: readonly ProviderInstance[] | null,
  provider: ProviderInstanceProvider | null,
  currentId: string | null,
): ProviderInstance[] {
  if (!instances || !provider || !currentId) return [];
  return instances.filter((instance) =>
    instance.provider === provider
    && instance.id !== currentId
    && providerAccountCanTakeChats(instance));
}

/** The tighter of an account's five-hour and weekly room, in percent, when known. */
function roomLeft(snapshot: UsageSnapshot | null, provider: string, instanceId: string): number | null {
  if (!snapshot) return null;
  const accountId = snapshot.accounts?.find(
    (account) => account.provider === provider && account.instanceId === instanceId,
  )?.id ?? `${provider}:${instanceId}`;
  const left = (snapshot.windows ?? [])
    .filter((window) => window.provider === provider && window.accountId === accountId
      && (window.windowType === "five_hour" || window.windowType === "weekly")
      && Number.isFinite(window.percentUsed))
    .map((window) => 100 - Math.min(100, Math.max(0, window.percentUsed)));
  return left.length ? Math.min(...left) : null;
}

/**
 * Last answer per key (machine plus provider, or machine plus key id). A chat
 * switch renders the previous answer at once and reads again behind it, so
 * the note does not blink.
 */
const readCache = new Map<string, unknown>();

registerAccountOwnedCache("chatAccountNoteReads", () => {
  readCache.clear();
});

function pinScopeKey(pin: OpenProjectBinding | null): string {
  return pin?.key ?? "bound";
}

function useCachedRead<T>(
  cacheKey: string | null,
  read: () => Promise<T> | null,
  /** `remote`: another computer answers, so the answer goes when the DAEX account changes. */
  options: { remote: boolean; rereadToken?: string | null; once?: boolean; enabled?: boolean },
): T | null {
  const { remote } = options;
  const accountEpoch = useAccountOwnedDropEpoch(remote);
  const [answer, setAnswer] = useState<{ epoch: number; key: string; value: T } | null>(null);
  const enabled = options.enabled !== false;
  useEffect(() => {
    if (!cacheKey || !enabled || (options.once && readCache.has(cacheKey))) return;
    const stamp = accountReadStamp();
    const pending = read();
    if (!pending) return;
    let cancelled = false;
    pending.then((value) => {
      if (cancelled || (remote && !isAccountReadCurrent(stamp))) return;
      readCache.set(cacheKey, value);
      setAnswer({ epoch: accountEpoch, key: cacheKey, value });
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // `read` is rebuilt each render; the key, account epoch, enabled flag and token say when to call it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountEpoch, cacheKey, enabled, options.rereadToken, remote]);
  if (!cacheKey) return null;
  if (answer?.epoch === accountEpoch && answer.key === cacheKey) return answer.value;
  return (readCache.get(cacheKey) as T | undefined) ?? null;
}

export function ChatAccountNote({
  sessionId,
  provider,
  instanceId,
  credentialId,
  preset,
  events,
  runtimePin,
  busy = false,
  subject = "chat",
  onSwitched,
}: {
  sessionId: string;
  provider: string;
  instanceId?: string | null;
  credentialId?: string | null;
  preset?: HarnessPreset | null;
  events: readonly AgentChatEventEnvelope[];
  /** The chat's copy, the tab's own included; null when unknown (the tab's machine). */
  runtimePin: OpenProjectBinding | null;
  /** A turn is running; switching waits for it to end. */
  busy?: boolean;
  /** What moves: a chat, or a CLI session (relaunched and resumed there). */
  subject?: "chat" | "CLI";
  onSwitched?: () => void;
}) {
  const agentChatApi = useAgentChatApi();
  const scope = useChatRuntimeScope();
  const availability = useChatActionsAvailabilityContext();
  const runsOnTab = usePinTargetsTab(runtimePin);
  const computerAway = scope.computerGone || scope.machineRests || !scope.online;
  const turnAccount = useMemo(() => latestTurnAccount(events), [events]);
  const multi = isProviderInstanceProvider(provider) ? provider : null;
  const boundInstanceId = multi ? (clean(instanceId) ?? multi) : null;
  const accountEpoch = useAccountOwnedDropEpoch(scope.isRemote);
  const [wokenRegistry, setWokenRegistry] = useState<{
    epoch: number;
    sessionId: string;
    pin: OpenProjectBinding | null;
    instances: ProviderInstance[];
  } | null>(null);
  const liveInstances = useCachedRead<ProviderInstance[]>(
    multi ? `accounts|${pinScopeKey(runtimePin)}|${multi}` : null,
    () => (multi ? window.ade?.providerInstances?.list({ provider: multi }, runtimePin) ?? null : null),
    { remote: scope.isRemote, rereadToken: `${boundInstanceId ?? ""}|${computerAway ? "away" : "live"}`, enabled: !computerAway },
  );
  const instances = liveInstances
    ?? (wokenRegistry?.epoch === accountEpoch && wokenRegistry.sessionId === sessionId ? wokenRegistry.instances : null);
  const activeSwitchPin = liveInstances
    ? runtimePin
    : (wokenRegistry?.epoch === accountEpoch && wokenRegistry.sessionId === sessionId ? wokenRegistry.pin : runtimePin);
  const keyId = !preset ? clean(credentialId) : null;
  const credentialLabel = useCachedRead<string | null>(
    keyId ? `key|${pinScopeKey(runtimePin)}|${keyId}` : null,
    () => isAdeAvailable(window.ade?.apiCredentials?.list)
      ? window.ade.apiCredentials.list({}, runtimePin)
        .then((rows) => clean(rows.find((row) => row.credentialId === keyId)?.label))
      : null,
    { remote: scope.isRemote, once: true, enabled: !computerAway },
  );
  const liveModel = useMemo(
    () => resolveChatAccountNote({
      provider,
      sessionInstanceId: instanceId,
      sessionCredentialId: credentialId,
      turnAccount,
      instances,
      preset,
      credentialLabel,
      subject,
    }),
    [provider, instanceId, credentialId, turnAccount, instances, preset, credentialLabel, subject],
  );
  const livePrimary = scope.isRemote && !computerAway ? liveModel?.primary ?? null : null;
  const liveDetail = liveModel?.detail ?? "";
  useEffect(() => {
    if (!sessionId || !livePrimary) return;
    void saveChatPart(sessionId, "account", savedAccountOf({ provider, primary: livePrimary, detail: liveDetail }), { atMs: Date.now(), account: accountReadStamp() });
  }, [liveDetail, livePrimary, provider, sessionId]);
  const saved = useSavedChatPart(sessionId, "account", computerAway && !liveModel);
  const savedModel = saved && (!clean(provider) || saved.provider === clean(provider))
    ? { family: saved.provider, primary: saved.primary, detail: saved.detail }
    : null;
  const model = liveModel ?? savedModel;
  const current = multi && boundInstanceId ? findInstance(instances, multi, boundInstanceId) : null;
  const targets = useMemo(
    () => switchTargets(instances, multi, current?.id ?? null),
    [instances, multi, current?.id],
  );
  const [open, setOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const wakingAccount = availability.isRowWaking("account");
  useEffect(() => {
    setOpen(false);
    setError(null);
    setUsage(null);
  }, [accountEpoch]);

  if (!model) return null;
  const row = (
    <>
      <span className="flex shrink-0 items-center opacity-80" aria-hidden>
        <ProviderLogo family={model.family} size={13} />
      </span>
      {/* Only the email (or key / endpoint): the label and plan live in the
          hover title, so the row never has to cut anything off. */}
      <span className="min-w-0 truncate text-fg/60">{model.primary}</span>
      {wakingAccount ? (
        <span className="ml-auto shrink-0 text-fg/45">{availability.wakingLabel}</span>
      ) : null}
    </>
  );
  const rowClass = "flex h-[30px] w-full min-w-0 items-center gap-2 px-4 font-sans text-[11px] leading-4";
  // A saved key or custom provider pays for the turns, so there is no account to switch.
  // While a sleeping multi-account chat hasn't cached its account registry yet,
  // keep the row clickable to wake and load the switcher on demand (never on read).
  const keyed = Boolean(preset) || Boolean(clean(credentialId));
  const canSwitchApi = !keyed && Boolean(multi) && typeof agentChatApi?.switchAccount === "function";
  const canWakeToLoadAccounts = computerAway
    && canSwitchApi
    && instances === null
    && availability.canWake
    && !availability.blockedReason;
  const cannotSwitch = !canSwitchApi
    || Boolean(availability.blockedReason)
    || (!canWakeToLoadAccounts && (!current || targets.length === 0));
  if (cannotSwitch) {
    return (
      <div data-testid="chat-account-note" className={rowClass} title={model.detail}>
        {row}
      </div>
    );
  }
  if (canWakeToLoadAccounts) {
    return (
      <button
        type="button"
        data-testid="chat-account-note"
        disabled={wakingAccount}
        onClick={() => {
          const stamp = accountReadStamp();
          void availability.runOnAwakeComputer("account", async ({ livePin, isCurrent }) => {
            const targetPin = livePin ?? runtimePin;
            if (multi && window.ade?.providerInstances?.list) {
              const list = await window.ade.providerInstances.list({ provider: multi }, targetPin).catch(() => null);
              if (list && isCurrent() && isAccountReadCurrent(stamp)) {
                readCache.set(`accounts|${pinScopeKey(targetPin)}|${multi}`, list);
                setWokenRegistry({ epoch: accountEpoch, sessionId, pin: targetPin, instances: list });
                const nextCurrent = boundInstanceId ? findInstance(list, multi, boundInstanceId) : null;
                if (nextCurrent && switchTargets(list, multi, nextCurrent.id).length > 0) {
                  setOpen(true);
                }
              }
            }
          }, { itemId: "load", errorTitle: availability.isMac ? "Couldn't start" : "Couldn't wake" });
        }}
        className={cn(
          rowClass,
          "group cursor-pointer text-left outline-none transition-colors hover:bg-fg/[0.03] focus-visible:bg-fg/[0.05] disabled:cursor-default disabled:opacity-60",
        )}
        title={`${model.detail}\n${availability.isMac ? "Start computer to switch accounts." : "Wake computer to switch accounts."}`}
      >
        {row}
        {!wakingAccount ? (
          <CaretUpDown
            size={11}
            className="ml-auto shrink-0 text-fg/30 transition-colors group-hover:text-fg/60"
            aria-hidden
          />
        ) : null}
      </button>
    );
  }
  if (!current) return null;

  const onOpenChange = (next: boolean) => {
    if (pendingId || wakingAccount) return;
    setOpen(next);
    setError(null);
    // Usage numbers are this machine's; a chat on another machine shows none.
    if (next && runsOnTab && !computerAway) {
      window.ade?.usage?.getSnapshot().then(setUsage).catch(() => undefined);
    }
  };

  const switchTo = (target: ProviderInstance) => {
    if (busy || pendingId || wakingAccount) return;
    setPendingId(target.id);
    setError(null);
    const runSwitch = async (pin: OpenProjectBinding | null) => {
      const result = await withChatPin(pin, (chatPin) => agentChatApi.switchAccount({ sessionId, instanceId: target.id }, chatPin));
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setOpen(false);
      onSwitched?.();
    };
    const task = computerAway
      ? availability.runOnAwakeComputer("account", ({ livePin, isCurrent }) => {
          if (!isCurrent()) return;
          return runSwitch(livePin);
        }, { itemId: target.id, onError: setError })
      : runSwitch(activeSwitchPin);
    void task
      .catch((cause: unknown) => setError(extractError(cause)))
      .finally(() => setPendingId(null));
  };

  const accountRow = (instance: ProviderInstance, isCurrent: boolean) => {
    const left = roomLeft(usage, instance.provider, instance.id);
    const name = accountName(instance);
    let side: string | null = left === null ? null : `${Math.round(left)}% left`;
    if (pendingId === instance.id) side = wakingAccount ? availability.wakingLabel : "Switching…";
    return (
      <>
        <span className="flex w-3.5 shrink-0 justify-center text-fg/70">
          {isCurrent ? <Check size={12} weight="bold" /> : null}
        </span>
        {/* Truncated in a narrow menu: the full name on hover and focus. */}
        <span className="min-w-0 flex-1 truncate" title={name}>
          {name}
        </span>
        {side ? <span className="shrink-0 tabular-nums text-fg/45">{side}</span> : null}
      </>
    );
  };

  return (
    <DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          data-testid="chat-account-note"
          className={cn(rowClass, "group cursor-pointer text-left outline-none transition-colors hover:bg-fg/[0.03] focus-visible:bg-fg/[0.05]")}
          title={model.detail}
        >
          {row}
          <CaretUpDown
            size={11}
            className="ml-auto shrink-0 text-fg/30 transition-colors group-hover:text-fg/60"
            aria-hidden
          />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content side="top" align="start" sideOffset={4} className={MENU_CONTENT_CLASS}>
          <div className={MENU_LABEL_CLASS}>Run this {subject} on</div>
          <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={(event) => event.preventDefault()}>
            {accountRow(current, true)}
          </DropdownMenu.Item>
          {targets.map((target) => (
            <DropdownMenu.Item
              key={target.id}
              className={MENU_ITEM_CLASS}
              disabled={busy || (pendingId !== null && pendingId !== target.id)}
              onSelect={(event) => {
                event.preventDefault();
                switchTo(target);
              }}
            >
              {accountRow(target, false)}
            </DropdownMenu.Item>
          ))}
          {error ? (
            <Banner
              layout="inline"
              style={{ margin: "6px 4px 2px" }}
              model={{
                id: "chat-account-switch-error",
                tone: "error",
                title: error,
                report: { surface: "chat_account_switch" },
                dismiss: { onDismiss: () => setError(null) },
              }}
            />
          ) : busy ? (
            <div className="px-2 pb-1 pt-1.5 text-[10.5px] leading-4 text-fg/45">
              Wait for this turn to finish.
            </div>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
