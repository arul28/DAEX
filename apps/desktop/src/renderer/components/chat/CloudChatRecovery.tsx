import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, ArrowsLeftRight, CircleNotch, Key, Laptop, TerminalWindow, WarningCircle } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { isImeComposing } from "../../lib/imeComposition";
import { useStreamerMode } from "../../lib/streamerMode";
import { ProviderLogo } from "../shared/ProviderLogos";
import { NoticeCloseButton } from "../ui/notice";
import "./cloudChatRecovery.css";

export type CloudChatRecoveryProvider = "codex" | "claude";
export type CloudChatRecoveryReason = "cli-only" | "rejected" | "sign-in" | "limit";
export type CloudChatRecoveryKeyAction = "add" | "use" | "enable" | "replace" | "review" | "manage";
export type CloudChatRecoveryAccount = { id: string; label: string; disabledReason?: string };

export type CloudChatRecoveryProps = {
  provider: CloudChatRecoveryProvider;
  reason: CloudChatRecoveryReason;
  /** What `onKey` does to the API key. `replace` and `review` mean the chat already runs on one. */
  keyAction?: CloudChatRecoveryKeyAction;
  /** Other accounts of this provider. Shown only with `onAccount`. */
  accounts?: CloudChatRecoveryAccount[];
  onAccount?: (id: string) => void;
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
  codex: { name: "Codex", cli: "Codex CLI", maker: "OpenAI", key: "OpenAI API key", plans: "ChatGPT plans" },
  claude: { name: "Claude", cli: "Claude Code CLI", maker: "Anthropic", key: "Anthropic API key", plans: "Claude plans" },
} as const;
type ProviderWords = (typeof PROVIDERS)[CloudChatRecoveryProvider];

type WayId = "cli" | "key" | "local" | "model";
/** `note`: what a small button can't say by itself, under the buttons. */
type Way = { id: WayId; label: string; hint: string; note?: string; icon: ReactNode; opensDialog?: boolean; run: () => void };

/** The best way out first. At a limit the CLI comes last: on the same account it has the same limit. */
const WAY_ORDER: Record<CloudChatRecoveryReason, readonly WayId[]> = {
  "cli-only": ["cli", "key", "local", "model"],
  rejected: ["cli", "key", "local", "model"],
  "sign-in": ["cli", "key", "local", "model"],
  limit: ["model", "key", "local", "cli"],
};

/** Without a `keyAction` the card can't tell an account from an API key, so the words name both. */
function headline(reason: CloudChatRecoveryReason, words: ProviderWords, keyAction: CloudChatRecoveryKeyAction | undefined): { title: string; body: string } {
  const onKeyNow = keyAction === "replace" || keyAction === "review";
  const credential = onKeyNow ? "API key" : keyAction ? "account" : "account or API key";
  switch (reason) {
    case "cli-only":
      return {
        title: `${words.plans} run in ${words.cli} on ${BRAND.CLOUD_NAME}`,
        body: `To stay in Chat, use an API key or choose another model.`,
      };
    case "rejected":
      return onKeyNow
        ? { title: `${words.maker} rejected the API key`, body: "Fix the key, or continue another way." }
        : { title: `${words.maker} didn't accept this chat's ${credential}`, body: "Choose another way to continue." };
    case "sign-in":
      return onKeyNow
        ? { title: `${words.name} needs a working API key`, body: "Fix the key, or continue another way." }
        : { title: `${words.name} isn't signed in for this chat`, body: "Choose how to continue." };
    case "limit":
      return {
        title: `${words.name} usage limit reached`,
        body: `This chat's ${credential} has no usage left right now.`,
      };
  }
}

function keyWords(action: CloudChatRecoveryKeyAction | undefined, words: ProviderWords): { label: string; hint: string } {
  const billing = `${words.maker} bills API keys for what you use, apart from your plan.`;
  switch (action) {
    case "manage":
      return { label: `Manage ${words.key}`, hint: billing };
    case "add":
      return { label: `Add ${words.key}`, hint: billing };
    case "enable":
      return { label: `Manage ${words.key}`, hint: `This key isn't enabled for ${BRAND.CLOUD_NAME}. ${billing}` };
    case "replace":
      return { label: `Replace ${words.key}`, hint: "Swap in a key that works." };
    case "review":
      return { label: `Manage ${words.key}`, hint: "Test or replace the saved key." };
    default:
      return { label: `Use ${words.key}`, hint: billing };
  }
}

/**
 * Above the prompt box of a DAEX Cloud chat that can't go on as it is: what
 * stopped it, then each way to continue that the caller can run. The best way
 * for the reason is the wide row; the rest are buttons under it. When another
 * account can take over, the accounts are the wide rows instead.
 *
 * It only draws and calls back. The caller says what is possible (a way
 * without a callback does not show), places it, and removes it.
 */
export function CloudChatRecovery({
  provider,
  reason,
  keyAction,
  accounts = [],
  onAccount,
  onCli,
  onKey,
  onLocal,
  onSwitchModel,
  onDismiss,
  busy = false,
  error = null,
}: CloudChatRecoveryProps) {
  const id = useId();
  const streamerMode = useStreamerMode();
  // The way that was pressed keeps the spinner while the caller is busy.
  const [pressed, setPressed] = useState<string | null>(null);
  useEffect(() => {
    if (!busy) setPressed(null);
  }, [busy]);

  const words = PROVIDERS[provider];
  const onKeyNow = keyAction === "replace" || keyAction === "review";
  const { title, body } = headline(reason, words, keyAction);
  const press = (key: string, run: () => void) => {
    if (busy) return;
    setPressed(key);
    run();
  };

  const ways: Partial<Record<WayId, Way>> = {
    model: {
      id: "model",
      label: "Switch model",
      hint: `Opens the model picker.${reason === "limit" ? " Other providers have their own limits." : ""}`,
      icon: <ArrowsLeftRight weight="bold" />,
      opensDialog: true,
      run: onSwitchModel,
    },
  };
  if (onCli) {
    const sameLimit = reason === "limit" && !onKeyNow ? " The same account has the same limit there." : "";
    ways.cli = {
      id: "cli",
      label: `Continue this thread in ${words.cli}`,
      hint: `Opens a new CLI in this lane with recent messages and a link back here.${sameLimit}`,
      note: `${words.cli} opens as a new CLI in this lane with recent messages and a link back here.${sameLimit}`,
      icon: <TerminalWindow weight="bold" />,
      opensDialog: true,
      run: onCli,
    };
  }
  if (onKey) {
    const key = keyWords(keyAction, words);
    ways.key = { id: "key", ...key, opensDialog: keyAction !== "use", note: onKeyNow ? undefined : key.hint, icon: <Key weight="bold" />, run: onKey };
  }
  if (onLocal) {
    ways.local = {
      id: "local",
      label: "Move chat to a local computer…",
      hint: "Choose one of your own computers.",
      icon: <Laptop weight="bold" />,
      opensDialog: true,
      run: onLocal,
    };
  }

  // A chat on an API key that failed is fixed at the key.
  const order = onKeyNow && (reason === "rejected" || reason === "sign-in")
    ? (["key", "cli", "local", "model"] as const)
    : WAY_ORDER[reason];
  const shown = order.flatMap((way) => ways[way] ?? []);
  const accountRows = onAccount ? accounts : [];
  const accountsLead = reason !== "cli-only" && accountRows.some((account) => !account.disabledReason);
  const lead = accountsLead ? null : shown[0] ?? null;
  const rest = shown.filter((way) => way !== lead);
  const notes = rest.filter((way) => way.note);

  const accountList = onAccount && accountRows.length > 0 ? (
    <div className="ade-ccr-accounts" role="group" aria-labelledby={`${id}-accounts`}>
      <p id={`${id}-accounts`} className="ade-ccr-label">{accountsLead ? "Continue with another account" : "Other accounts"}</p>
      <ul>
        {accountRows.map((account, index) => {
          const key = `account:${account.id}`;
          const off = Boolean(account.disabledReason);
          const name = streamerMode ? `Account ${index + 1}` : account.label;
          return (
            <li key={account.id}>
              <button
                type="button"
                className="ade-ccr-account"
                aria-disabled={busy || off || undefined}
                data-off={off || undefined}
                onClick={() => { if (!off) press(key, () => onAccount(account.id)); }}
              >
                <span className="ade-ccr-account-name" title={name}>{name}</span>
                {account.disabledReason
                  ? <span className="ade-ccr-account-reason" title={account.disabledReason}>{account.disabledReason}</span>
                  : <WayMark busy={busy && pressed === key} />}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;

  return (
    <section
      className="ade-ccr"
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
      data-provider={provider}
      data-reason={reason}
      data-testid="cloud-chat-recovery"
      onKeyDown={onDismiss ? (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "Escape" || isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      } : undefined}
    >
      <div className="ade-ccr-in">
        <header className="ade-ccr-head">
          <span className="ade-ccr-mark" aria-hidden><ProviderLogo family={provider} size={20} /></span>
          <div className="ade-ccr-words" role="status">
            <p id={`${id}-title`} className="ade-ccr-title">{title}</p>
            <p className="ade-ccr-body">{body}</p>
          </div>
          {onDismiss ? <NoticeCloseButton onClick={() => onDismiss()} label="Dismiss" size={26} /> : null}
        </header>

        {accountsLead ? accountList : null}
        {lead ? (
          <button
            type="button"
            className="ade-ccr-lead"
            data-testid={`cloud-chat-recovery-${lead.id}`}
            aria-label={lead.label}
            aria-describedby={`${id}-lead`}
            aria-haspopup={lead.opensDialog ? "dialog" : undefined}
            aria-disabled={busy || undefined}
            onClick={() => press(lead.id, lead.run)}
          >
            <span className="ade-ccr-lead-icon" aria-hidden>{lead.icon}</span>
            <span className="ade-ccr-lead-words">
              <span className="ade-ccr-lead-label">{lead.label}</span>
              <span id={`${id}-lead`} className="ade-ccr-lead-hint">{lead.hint}</span>
            </span>
            <WayMark busy={busy && pressed === lead.id} filled />
          </button>
        ) : null}
        {accountsLead ? null : accountList}

        {rest.length > 0 ? (
          <div className="ade-ccr-rest">
            {rest.map((way) => (
              <button
                key={way.id}
                type="button"
                className="kit-btn ade-ccr-way"
                data-testid={`cloud-chat-recovery-${way.id}`}
                aria-describedby={way.note ? `${id}-${way.id}` : undefined}
                aria-haspopup={way.opensDialog ? "dialog" : undefined}
                aria-disabled={busy || undefined}
                onClick={() => press(way.id, way.run)}
              >
                <span className="ade-ccr-way-icon" aria-hidden>
                  {busy && pressed === way.id ? <CircleNotch weight="bold" className="ade-ccr-spin" /> : way.icon}
                </span>
                <span className="ade-ccr-way-label">{way.label}</span>
              </button>
            ))}
          </div>
        ) : null}
        {notes.length > 0 ? (
          <div className="ade-ccr-notes">
            {notes.map((way) => (
              <p key={way.id} id={`${id}-${way.id}`}>{way.note}</p>
            ))}
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="ade-ccr-error">
            <WarningCircle weight="fill" aria-hidden />
            <span>{error}</span>
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** The end of a wide row: where it goes, or that it is on its way. */
function WayMark({ busy, filled = false }: { busy: boolean; filled?: boolean }) {
  return (
    <span className="ade-ccr-go" data-filled={filled || undefined} aria-hidden>
      {busy ? <CircleNotch weight="bold" className="ade-ccr-spin" /> : <ArrowRight weight="bold" />}
    </span>
  );
}
