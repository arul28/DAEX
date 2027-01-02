import { useEffect, useId, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import { ArrowsLeftRight, ArrowSquareOut, CaretDown, CircleNotch, Key, Laptop, Question, TerminalWindow, UserSwitch } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { isImeComposing } from "../../lib/imeComposition";
import { openExternalUrl } from "../../lib/openExternal";
import { useStreamerMode } from "../../lib/streamerMode";
import { ProviderLogo } from "../shared/ProviderLogos";
import { cn } from "../ui/cn";
import { NoticeCloseButton } from "../ui/notice";
import { MENU_CONTENT_CLASS, POPOVER_SURFACE_CLASS } from "../ui/paneMenuTokens";
import { usePortalContainer } from "../ui/portalContainer";
import { SmartTooltip } from "../ui/SmartTooltip";
import { Z_LAYERS } from "../ui/zLayers";
import { providerColor } from "../usage/providerColors";
import "./providerSignInSlot.css";
import "./cloudChatRecovery.css";

export type CloudChatRecoveryProvider = "codex" | "claude";
export type CloudChatRecoveryReason = "cli-only" | "rejected" | "sign-in";
export type CloudChatRecoveryKeyAction = "add" | "use" | "enable" | "replace" | "review" | "manage" | "off";
export type CloudChatRecoveryAccount = { id: string; label: string; disabledReason?: string };

export type CloudChatRecoveryProps = {
  provider: CloudChatRecoveryProvider;
  reason: CloudChatRecoveryReason;
  /** What `onKey` does to the API key. `replace` and `review` mean the chat already runs on one. */
  keyAction?: CloudChatRecoveryKeyAction;
  /** Other accounts of this provider. Shown only with `onAccount`. */
  accounts?: CloudChatRecoveryAccount[];
  onAccount?: (id: string) => void;
  /** Goes on here with the plan instead of the key. Only while the plan runs in Cloud Chat. */
  onPlan?: () => void;
  /** In place of `onPlan` while no plan is signed in for this chat: opens where it is connected. */
  onConnectPlan?: () => void;
  /** Opens the CLI choices (resume, fork or handoff). It starts nothing by itself. */
  onCli?: () => void;
  onKey?: () => void;
  onLocal?: () => void;
  onSwitchModel: () => void;
  onDismiss?: () => void;
  /** One of the ways is running: the rest wait, the close button does not. */
  busy?: boolean;
  error?: string | null;
};

const PROVIDERS = {
  codex: { name: "Codex", cli: "Codex CLI", maker: "OpenAI", plan: "ChatGPT" },
  claude: { name: "Claude", cli: "Claude Code CLI", maker: "Anthropic", plan: "Claude" },
} as const;

/** The same words for a new draft and an open chat. They never bring up an API key. */
function cliOnlyWords(provider: CloudChatRecoveryProvider): { title: string; why: string } {
  const { plan, cli } = PROVIDERS[provider];
  return {
    title: `${plan} sign-in runs in ${cli} on ${BRAND.CLOUD_NAME}`,
    why: "To stay in Chat, use an API key or switch models.",
  };
}

function planWay(provider: CloudChatRecoveryProvider, run: (() => void) | undefined, connect?: () => void): CloudWay | null {
  const { plan } = PROVIDERS[provider];
  if (run) return { id: "plan", label: "Use subscription", hint: `Stay in this chat with your ${plan} plan.`, icon: <UserSwitch aria-hidden />, run };
  return connect ? {
    id: "plan", label: "Connect subscription", hint: `Connect your ${plan} plan for every Cloud computer, then use it in this chat.`,
    icon: <UserSwitch aria-hidden />, run: connect,
  } : null;
}

const keyBilling = (provider: CloudChatRecoveryProvider) => `${PROVIDERS[provider].maker} bills API use separately from your plan.`;

/** `hint`: what a small button can't say by itself. */
export type CloudWay = { id: string; label: string; hint: string; icon: ReactNode; opensDialog?: boolean; run: () => void };

/**
 * The one strip for a DAEX Cloud chat that can't go on as it is: a tab on the
 * prompt box like the other composer strips. What stopped it and why, then the
 * ways to continue, best first. Few ways sit on the sentence's own line.
 */
export function CloudWaysStrip({
  provider, title, why, help, ways, accounts, busy = false, error, onDismiss, testId, dataAttributes,
}: {
  provider: CloudChatRecoveryProvider | "antigravity" | "grok";
  title: string;
  /** One short sentence. A narrow box hides it. */
  why: string;
  /** Behind the question mark. */
  help?: ReactNode;
  ways: CloudWay[];
  accounts?: { rows: CloudChatRecoveryAccount[]; onPick: (id: string) => void };
  busy?: boolean;
  error?: string | null;
  onDismiss?: () => void;
  testId: string;
  dataAttributes?: Record<`data-${string}`, string>;
}) {
  const id = useId();
  const streamerMode = useStreamerMode();
  const portalContainer = usePortalContainer();
  const [explaining, setExplaining] = useState(false);
  // The way that was pressed keeps the spinner while the caller is busy.
  const [pressed, setPressed] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) setPressed(null);
  }, [busy]);
  const press = (key: string, run: () => void) => {
    if (busy) return;
    setPressed(key);
    run();
  };

  const rows = (accounts?.rows ?? []).map((account, index) => ({
    ...account, name: streamerMode ? `Account ${index + 1}` : account.label,
  }));
  const only = rows.length === 1 && !rows[0]!.disabledReason ? rows[0]! : null;
  const accountLeads = rows.some((row) => !row.disabledReason);
  const accountIcon = busy && pressed === "account"
    ? <CircleNotch weight="bold" className="ade-cws-spin" aria-hidden /> : <UserSwitch aria-hidden />;
  const accountControl = !accounts || rows.length === 0 ? null : only ? (
    <button type="button" className="ade-psi-action" data-primary aria-disabled={busy || undefined} title={only.name}
      onClick={() => press("account", () => accounts.onPick(only.id))}>
      {accountIcon}<span className="ade-cws-account">Use {only.name}</span>
    </button>
  ) : (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild disabled={busy}>
        <button type="button" className="ade-psi-action" data-primary={accountLeads || undefined}>
          {accountIcon}Switch account<CaretDown aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={portalContainer ?? undefined}>
        <DropdownMenu.Content side="top" align="start" sideOffset={6} collisionPadding={10}
          style={{ zIndex: Z_LAYERS.dialogPopover }} className={MENU_CONTENT_CLASS}>
          {rows.map((row) => (
            <DropdownMenu.Item key={row.id} disabled={Boolean(row.disabledReason)} className="ade-cws-item"
              onSelect={() => press("account", () => accounts.onPick(row.id))}>
              <span className="ade-cws-item-name">{row.name}</span>
              {row.disabledReason ? <span className="ade-cws-item-why">{row.disabledReason}</span> : null}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );

  return (
    <section
      className="ade-psi-strip ade-cws"
      style={{ "--psi-accent": providerColor(provider) } as CSSProperties}
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
      data-testid={testId}
      {...dataAttributes}
      onKeyDown={onDismiss ? (event: KeyboardEvent<HTMLElement>) => {
        // An open menu or explanation closes first: its keys bubble here through the portal.
        if (event.key !== "Escape" || isImeComposing(event) || event.defaultPrevented
          || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      } : undefined}
    >
      <div className="ade-cws-in" data-few={ways.length + (accountControl ? 1 : 0) <= 2 || undefined}>
        <span className="ade-psi-logo ade-cws-logo" aria-hidden><ProviderLogo family={provider} size={13} /></span>
        <div className="ade-cws-words">
          <p role="status">
            <span id={`${id}-title`} className="ade-cws-title">{title}</span>
            <span className="ade-cws-why"> · {why}</span>
          </p>
          {help ? (
            <Popover.Root open={explaining} onOpenChange={setExplaining}>
              <Popover.Trigger asChild>
                <button type="button" aria-label="Why, and what each choice does" className="ade-psi-dismiss ade-cws-help"><Question size={13} /></button>
              </Popover.Trigger>
              <Popover.Portal container={portalContainer ?? undefined}>
                <Popover.Content side="top" sideOffset={6} collisionPadding={10} style={{ zIndex: Z_LAYERS.dialogPopover }}
                  className={cn(POPOVER_SURFACE_CLASS, "max-w-80 p-3 text-xs leading-relaxed text-fg")}>
                  {help}
                  <ul className="ade-cws-hints">
                    {ways.map((way) => <li key={way.id}><strong>{way.label}</strong> {way.hint}</li>)}
                  </ul>
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          ) : null}
        </div>
        <div className="ade-cws-ways">
          {accountControl}
          {ways.map((way, index) => (
            <SmartTooltip key={way.id} content={{ label: way.label, description: way.hint }} wrapperClassName="flex shrink-0">
              <button
                type="button"
                className="ade-psi-action"
                data-primary={(index === 0 && !accountLeads) || undefined}
                data-testid={`${testId}-${way.id}`}
                aria-describedby={`${id}-${way.id}`}
                aria-haspopup={way.opensDialog ? "dialog" : undefined}
                aria-disabled={busy || undefined}
                onClick={() => press(way.id, way.run)}
              >
                {busy && pressed === way.id ? <CircleNotch weight="bold" className="ade-cws-spin" aria-hidden /> : way.icon}
                {way.label}
                <span id={`${id}-${way.id}`} hidden>{way.hint}</span>
              </button>
            </SmartTooltip>
          ))}
        </div>
        {onDismiss ? <span className="ade-cws-close"><NoticeCloseButton onClick={onDismiss} label="Dismiss" size={24} /></span> : null}
        {error ? <p role="alert" className="ade-cws-error">{error}</p> : null}
      </div>
    </section>
  );
}

function CliOnlyHelp({ provider }: { provider: CloudChatRecoveryProvider }) {
  const { plan, cli } = PROVIDERS[provider];
  return (
    <>
      <p>Your {plan} plan works in {cli} on {BRAND.CLOUD_NAME}. Chat on {BRAND.CLOUD_NAME} can’t use that sign-in, so it needs one of these.</p>
      {provider === "claude" ? (
        <button type="button" className="mt-1 flex items-center gap-1 font-medium text-accent hover:underline"
          onClick={() => void openExternalUrl("https://code.claude.com/docs/en/legal-and-compliance")}>
          Anthropic’s sign-in rules <ArrowSquareOut size={12} />
        </button>
      ) : null}
    </>
  );
}

function recoveryWords(
  provider: CloudChatRecoveryProvider,
  reason: CloudChatRecoveryReason,
  onKeyNow: boolean,
): { title: string; why: string } {
  const { name, maker } = PROVIDERS[provider];
  switch (reason) {
    case "cli-only":
      return cliOnlyWords(provider);
    case "rejected":
      return { title: `${maker} rejected the API key`, why: "Test or replace it, or continue another way." };
    case "sign-in":
      return onKeyNow
        ? { title: "This chat’s API key isn’t working", why: "Test or replace it, or continue another way." }
        : { title: `${name} isn’t signed in for this chat`, why: "Choose how to continue." };
  }
}

const KEY_LABEL: Record<CloudChatRecoveryKeyAction, string> = {
  add: "Add API key",
  use: "Use API key",
  off: "Turn on key in Settings",
  enable: "Manage API key",
  replace: "Replace API key",
  review: "Manage API key",
  manage: "Manage API key",
};

/**
 * An open DAEX Cloud chat that can't go on as it is, above its prompt box.
 *
 * It only draws and calls back. The caller says what is possible (a way
 * without a callback does not show), places it, and removes it.
 */
export function CloudChatRecovery({
  provider, reason, keyAction, accounts, onAccount, onPlan, onConnectPlan, onCli, onKey, onLocal, onSwitchModel, onDismiss, busy = false, error = null,
}: CloudChatRecoveryProps) {
  const { cli } = PROVIDERS[provider];
  const onKeyNow = keyAction === "replace" || keyAction === "review";
  const cliWay: CloudWay | null = onCli ? {
    id: "cli",
    label: "Open CLI options",
    hint: `Choose how ${cli} continues: resume or fork this chat, or hand off recent messages to a new session.`,
    icon: <TerminalWindow aria-hidden />,
    opensDialog: true,
    run: onCli,
  } : null;
  const keyWay: CloudWay | null = onKey ? {
    id: "key",
    label: KEY_LABEL[keyAction ?? "use"],
    hint: keyAction === "off"
      ? `Turn on this key for ${BRAND.CLOUD_NAME} in Providers before switching to it.`
      : `${keyAction === "enable" ? `Your saved key isn’t on for ${BRAND.CLOUD_NAME}. ` : ""}${keyBilling(provider)}`,
    icon: <Key aria-hidden />,
    opensDialog: keyAction !== undefined && keyAction !== "use" && keyAction !== "off",
    run: onKey,
  } : null;
  const localWay: CloudWay | null = onLocal ? {
    id: "local",
    label: "Move to my computer",
    hint: "Choose one of your own computers to continue on.",
    icon: <Laptop aria-hidden />,
    opensDialog: true,
    run: onLocal,
  } : null;
  const modelWay: CloudWay = {
    id: "model",
    label: "Switch model",
    hint: "Stay in this chat with another model.",
    icon: <ArrowsLeftRight aria-hidden />,
    opensDialog: true,
    run: onSwitchModel,
  };
  // With the plan in Chat, the CLI is no way out of a bad key.
  const plan = planWay(provider, onPlan, onConnectPlan) ?? cliWay;
  // A chat on an API key that failed is fixed at the key.
  const ways = (onKeyNow && reason !== "cli-only" ? [keyWay, plan, localWay, modelWay]
    : [plan, keyWay, localWay, modelWay]).filter((way) => way !== null);

  return (
    <CloudWaysStrip
      {...recoveryWords(provider, reason, onKeyNow)}
      provider={provider}
      help={reason === "cli-only" ? <CliOnlyHelp provider={provider} /> : undefined}
      ways={ways}
      accounts={onAccount && accounts ? { rows: accounts, onPick: onAccount } : undefined}
      busy={busy}
      error={error}
      onDismiss={onDismiss}
      testId="cloud-chat-recovery"
      dataAttributes={{ "data-provider": provider, "data-reason": reason }}
    />
  );
}

/**
 * A new DAEX Cloud chat that can't start as picked: its plan runs only in the
 * CLI, or (with `onPlan`, when the plan runs in Chat) its API key can't be used.
 */
export function CloudDraftSignInStrip({ provider, paused, keyStatus, onPlan, onCli, onOffload, onSwitchModel, onKey }: {
  provider: CloudChatRecoveryProvider;
  paused: boolean;
  keyStatus?: import("../../lib/readCloudKeys").CloudKeyStatus;
  onPlan?: () => void;
  onCli: () => void;
  onOffload: () => void;
  onSwitchModel: () => void;
  onKey?: () => void;
}) {
  const { plan, cli, maker } = PROVIDERS[provider];
  const hasKey = keyStatus === "manual" || keyStatus === "saved";
  const rejected = keyStatus === "rejected";
  const cliWay: CloudWay | null = planWay(provider, onPlan) ?? (paused ? {
    id: "cli",
    label: "Switch to CLI",
    hint: `Start this in ${cli} on ${BRAND.CLOUD_NAME} with your ${plan} plan.`,
    icon: <TerminalWindow aria-hidden />,
    run: onCli,
  } : null);
  const keyWay: CloudWay | null = onKey ? {
    id: "key",
    label: hasKey ? "Use API key" : keyStatus === "absent" ? "Add API key" : "Manage API key",
    hint: `${keyStatus === "elsewhere" ? `Your saved key isn’t on for ${BRAND.CLOUD_NAME}. ` : keyStatus === "unknown" ? "Couldn’t check for a saved key. " : ""}${keyBilling(provider)}`,
    icon: <Key aria-hidden />,
    opensDialog: !hasKey,
    run: onKey,
  } : null;
  const rest: CloudWay[] = [{
    id: "local",
    label: "Run locally + Cloud",
    hint: `Chat on this computer and send work to ${BRAND.CLOUD_NAME}.`,
    icon: <Laptop aria-hidden />,
    run: onOffload,
  }, {
    id: "model",
    label: "Switch model",
    hint: `Stay in Chat on ${BRAND.CLOUD_NAME} with another model.`,
    icon: <ArrowsLeftRight aria-hidden />,
    opensDialog: true,
    run: onSwitchModel,
  }];
  const words = rejected
    ? { title: `${maker} rejected the saved API key`, why: "Test or replace it, or continue another way." }
    : onPlan ? { title: keyStatus === "unknown" ? `Couldn’t check your ${maker} API key` : `Check the selected ${maker} key`, why: "Choose how to continue." }
    : cliOnlyWords(provider);
  return (
    <CloudWaysStrip
      {...words}
      provider={provider}
      help={onPlan ? undefined : <CliOnlyHelp provider={provider} />}
      ways={[...(rejected ? [keyWay, cliWay] : [cliWay, keyWay]), ...rest].filter((way) => way !== null)}
      testId={`${provider}-cloud-cli`}
      dataAttributes={{ "data-cloud-cli": paused ? "paused" : "active" }}
    />
  );
}

export function GeminiCloudKeyRecovery({ title, onKey, onSwitchModel }: {
  title: string;
  onKey: () => void;
  onSwitchModel: () => void;
}) {
  return (
    <CloudWaysStrip
      provider="antigravity"
      title={title}
      why="Test or replace the key, or choose another model."
      testId="gemini-cloud-key-recovery"
      ways={[
        { id: "key", label: "Manage API key", icon: <Key aria-hidden />, opensDialog: true,
          hint: "Check the Gemini key this Cloud chat uses.", run: onKey },
        { id: "model", label: "Switch model", icon: <ArrowsLeftRight aria-hidden />, opensDialog: true,
          hint: "Stay in this chat with another model.", run: onSwitchModel },
      ]}
    />
  );
}

export function GrokCloudKeyRecovery({ title, onKey, onSwitchModel, onUseSignIn }: {
  title: string;
  onKey: () => void;
  onSwitchModel: () => void;
  onUseSignIn?: () => void;
}) {
  return (
    <CloudWaysStrip
      provider="grok"
      title={title}
      why="Test or replace the key, switch to Grok Build sign-in, or choose another model."
      testId="grok-cloud-key-recovery"
      ways={[
        { id: "key", label: "Manage API key", icon: <Key aria-hidden />, opensDialog: true,
          hint: "Check the xAI API key this Cloud chat uses.", run: onKey },
        ...(onUseSignIn ? [{ id: "signin", label: "Use Grok Build sign-in", icon: <UserSwitch aria-hidden />,
          hint: "Continue this chat with your Grok Build sign-in instead of the API key.", run: onUseSignIn }] : []),
        { id: "model", label: "Switch model", icon: <ArrowsLeftRight aria-hidden />, opensDialog: true,
          hint: "Stay in this chat with another model.", run: onSwitchModel },
      ]}
    />
  );
}

/** Payment route visible before Send, including when a provider default is on. */
export function CloudDraftBilling({
  provider, usingKey, onChange, planInChat = false, blocked, onReview, canUseKey,
}: {
  provider: CloudChatRecoveryProvider | "antigravity" | "grok";
  usingKey: boolean;
  onChange?: () => void;
  /** Claude and Codex: the plan runs in Cloud Chat, so leaving the key keeps the draft a chat. */
  planInChat?: boolean;
  blocked?: boolean;
  canUseKey?: boolean;
  onReview?: () => void;
}) {
  const google = provider === "antigravity";
  const grok = provider === "grok";
  const nativeSignIn = google || grok;
  const vendor = google ? "Gemini" : grok ? "xAI" : provider === "codex" ? "OpenAI" : "Anthropic";
  const signInName = google ? "Google sign-in" : "Grok Build sign-in";
  const label = usingKey || blocked ? (nativeSignIn ? `Use ${signInName}` : planInChat ? "Use subscription" : "Switch to CLI") : `Use ${vendor} API key`;
  return (
    <CloudWaysStrip
      provider={provider}
      testId="cloud-draft-billing"
      title={blocked ? `Check the selected ${vendor} key` : usingKey ? `${vendor} API key · Billed separately` : `Chat uses ${signInName}`}
      why={blocked ? "Choose how to continue" : usingKey ? "For this Cloud chat" : "API usage is billed separately"}
      ways={[...(onReview ? [{
        id: "manage", label: canUseKey ? "Use current key" : "Manage key", icon: <Key aria-hidden />,
        opensDialog: !canUseKey, hint: canUseKey ? `Use the current ${vendor} API key, billed separately.` : "Test or replace the saved key.", run: onReview,
      }] : []), ...(onChange ? [{
        id: "billing", label, icon: !usingKey && !blocked ? <Key aria-hidden /> : nativeSignIn || planInChat ? <UserSwitch aria-hidden /> : <TerminalWindow aria-hidden />,
        hint: usingKey || blocked ? "Use your subscription for this draft." : `Use a separately billed ${vendor} key for this chat only.`,
        run: onChange,
      }] : [])]}
    />
  );
}
