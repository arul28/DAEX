/**
 * The way back into a chat on paid OpenCode Zen or Go whose key does not work
 * any more: an old OpenCode sign-in, a removed key, or a key OpenCode refused.
 *
 * It sits above the prompt box, so the transcript and the typed text stay.
 * One line first. "Choose key" opens the account's OpenCode keys that can run
 * this chat's exact model on its computer. The person picks one, reads who
 * pays, and confirms. Nothing is picked, retried or sent for them. When the
 * computer lost OpenCode's own session, the only way on is a fork: a second,
 * separate choice that leaves this chat as it is.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { CheckCircle, X } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { openCodeHouseProviderName } from "../../../shared/opencodeProviders";
import type { AgentChatEventEnvelope, OpenCodeReconnect, OpenCodeRecovery } from "../../../shared/types/chat";
import type { OpenProjectBinding } from "../../../shared/types";
import { DAEX_CLOUD_WHERE_KEY } from "../../../shared/whereScope";
import { isImeComposing } from "../../lib/imeComposition";
import { plainErrorText } from "../../lib/plainError";
import { showToast } from "../app/toast/toastStore";
import { useAccountScope } from "../../state/accountScopedStorage";
import { isCloudChatPin } from "../../state/cloudSavedChats";
import { useRemoteTargetMachineKey } from "../../state/projectMachines";
import { useIntegrationScopes } from "../settings/integrations/useIntegrationScopes";
import { useOpenApiKeysPage } from "../settings/providers/opencode/openCodeConsoleKey";
import { consoleKeysForModel, readConsoleKeys, type ConsoleKeyList, type ConsoleKeyRow } from "../settings/providers/opencode/useConsoleKey";
import { ProviderLogo } from "../shared/ProviderLogos";
import { noticeTone } from "../ui/notice/noticeTones";
import { providerColor } from "../usage/providerColors";
import { ComposerStrip } from "./ProviderSignInSlot";
import { lastFailure } from "./useCloudChatRecovery";
import "./openCodeKeyRecovery.css";

/** Why the chat asks. `rejected` does not stop Send: the person may know better. */
export type OpenCodeKeyNeed = "reconnect" | "fork" | "rejected";

/** What the computer answered. `fork`: it has no session to reconnect, and the person must choose that way. */
export type OpenCodeKeyAnswer = { done: true } | { fork: true } | { error: string };

/** Only the chat's own computer says that a chat needs this. An older one says nothing. */
export function openCodeKeyNeed(recovery: OpenCodeRecovery, refused: boolean): OpenCodeKeyNeed | null {
  if (recovery.state === "reconnect" || recovery.state === "fork") return recovery.state;
  return recovery.state === "connected" && refused ? "rejected" : null;
}

/** When the chat's last turn failed because OpenCode refused the key. A fork copies the
 *  original's turns, and a refusal in those says nothing about the fork's own key. Nor does
 *  one from before the person confirmed the key the chat has now. */
export function openCodeKeyRefusedAt(
  events: readonly AgentChatEventEnvelope[], sessionId: string, reconnectedAt: string | undefined,
): string | null {
  const failure = lastFailure(events.slice(-80).filter((entry) => entry.provenance?.providerOrigin !== "handoff_fork"), sessionId);
  if (failure?.reason !== "rejected") return null;
  return reconnectedAt && Date.parse(failure.timestamp) <= Date.parse(reconnectedAt) ? null : failure.timestamp;
}

/** The computer runs the chat on exactly the key the person confirmed. */
export function openCodeKeyConfirmed(recovery: OpenCodeRecovery | undefined, { openCodeSelection: choice }: OpenCodeReconnect): boolean {
  return recovery?.state === "connected" && recovery.source === choice.source
    && recovery.selectionId === choice.id && recovery.keyVersion === choice.keyVersion;
}

const LINE = {
  reconnect: { long: "Choose an OpenCode key to continue this chat.", short: "Key needed", action: "Choose key" },
  fork: { long: "This chat can only continue in a new chat.", short: "Fork needed", action: "Fork chat" },
  rejected: { long: "OpenCode refused this chat's key.", short: "Key refused", action: "Replace key" },
} as const;

const EMPTY = {
  none: { text: () => "No OpenCode key yet.", action: "Connect OpenCode" },
  elsewhere: { text: (_model: string, where: string) => `None of your OpenCode keys is allowed on ${where}.`, action: "Manage keys" },
  "no-model": { text: (model: string) => `${model} isn't chosen on any of your OpenCode keys here.`, action: "Manage keys" },
  off: { text: (_model: string, where: string) => `Your OpenCode key for this model is off on ${where}.`, action: "Manage keys" },
} as const;

/** What the confirmed key changed, above the prompt box so that Send stays free. */
export function OpenCodeKeyConnected({ keyName }: { keyName: string }) {
  return (
    <ComposerStrip
      accent={providerColor("opencode")}
      logo={<CheckCircle size={13} weight="fill" style={{ color: noticeTone("success").color }} />}
      long={{ lead: "Connected to\u00a0", strong: keyName, end: ". Nothing sent." }}
      short="Connected. Nothing sent."
      title={`Connected to ${keyName}. Nothing sent.`}
      testId="opencode-key-connected"
      dataAttributes={{ "data-opencode-connected": "" }}
      announce
    />
  );
}

type Read = { phase: "loading" } | { phase: "error" } | { phase: "ready"; list: ConsoleKeyList };

export function OpenCodeKeyRecovery({ need, recovery, refused, binding, machineName, modelName, askedAgain, onConfirm, onDismiss, onReturnFocus }: {
  need: OpenCodeKeyNeed;
  recovery: OpenCodeRecovery;
  /** OpenCode refused the key in `recovery`. That also holds when only a new chat can go on. */
  refused: boolean;
  /** The computer the chat runs on. */
  binding: OpenProjectBinding | null;
  /** That computer in a sentence. */
  machineName: string;
  modelName: string;
  /** Goes up when the person presses Send while it is off: the choice opens, and focus stays in the box. */
  askedAgain: number;
  onConfirm: (way: "reconnect" | "fork", choice: OpenCodeReconnect, keyName: string) => Promise<OpenCodeKeyAnswer>;
  /** Only when the chat can go on without it. */
  onDismiss?: () => void;
  onReturnFocus: () => void;
}) {
  const id = useId();
  const owner = useAccountScope();
  const openApiKeys = useOpenApiKeysPage();
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<Read>({ phase: "loading" });
  const [choiceId, setChoiceId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const readId = useRef(0);
  const panel = useRef<HTMLDivElement | null>(null);
  const focusPanel = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const plan = openCodeHouseProviderName(recovery.source) ?? "OpenCode";
  const fork = need === "fork";

  // The computer as the account names it: that is what a key's scope lists.
  const { machines, machinesLoading, machinesError, retryMachines, thisMachineKey } = useIntegrationScopes({ enabled: open });
  const targetId = binding?.kind === "remote" ? binding.targetId : null;
  const cloud: boolean = isCloudChatPin(binding) || isAdeCloudBinding(binding);
  const remoteKey = useRemoteTargetMachineKey(cloud ? null : targetId);
  const machineKey = cloud ? DAEX_CLOUD_WHERE_KEY : targetId ? remoteKey : thisMachineKey;
  const machine = machines.find((entry) => entry.key === machineKey) ?? null;

  const load = useCallback(() => {
    const mine = ++readId.current;
    setRead({ phase: "loading" });
    void readConsoleKeys().then((list) => {
      if (mine === readId.current) setRead(list ? { phase: "ready", list } : { phase: "error" });
    });
  }, []);

  // A key is often added on the API keys page and back, so each open reads again, and so does another account.
  useEffect(() => {
    if (!open) return undefined;
    load();
    return () => { readId.current += 1; };
  }, [load, open, owner]);

  // Only a press while this chat shows: the count can be from another chat.
  const seenAsk = useRef(askedAgain);
  useEffect(() => {
    if (askedAgain === seenAsk.current) return;
    seenAsk.current = askedAgain;
    setOpen(true);
  }, [askedAgain]);

  useEffect(() => {
    if (!open || !focusPanel.current) return;
    focusPanel.current = false;
    panel.current?.focus({ preventScroll: true });
  }, [open]);

  // The computer reported a new state, so an older answer is about something that is gone.
  // One that is still on its way stays: it is about the press that made this change.
  useEffect(() => {
    if (!inFlight.current) setError(null);
  }, [recovery.keyVersion, recovery.modelId, recovery.selectionId, recovery.state]);

  const choices = useMemo(
    () => (read.phase === "ready" && machine ? consoleKeysForModel(read.list, machine, recovery.modelId) : null),
    [machine, read, recovery.modelId],
  );
  /** The key OpenCode just refused. A new key saved over it has another revision. */
  const isRefused = useCallback((row: ConsoleKeyRow) => refused
    && recovery.selectionId === `api:${row.id}` && recovery.keyVersion === row.revision, [recovery.keyVersion, recovery.selectionId, refused]);
  const pickable = choices?.usable.filter((row) => !isRefused(row)) ?? [];
  // One key is no choice to make. The button still names it, and nothing happens before that press.
  const chosen = pickable.find((row) => row.id === choiceId) ?? (pickable.length === 1 ? pickable[0]! : null);

  const loading = read.phase === "loading" || (read.phase === "ready" && !machine && machinesLoading);
  const failed = !loading && (read.phase === "error" || !machine);

  const close = () => {
    if (busy) return;
    const inside = panel.current?.contains(document.activeElement);
    setOpen(false);
    setError(null);
    if (inside) onReturnFocus();
  };
  /** The list reads again after the person comes back and opens it. */
  const manage = (connect?: "opencode") => {
    setOpen(false);
    setError(null);
    openApiKeys(connect);
  };
  const retry = () => {
    setError(null);
    if (machinesError || !machine) retryMachines();
    load();
  };

  /** The person can be in another chat by now, and a fork that may still appear must not go unsaid. */
  const fail = (message: string) => {
    if (mounted.current) setError(message);
    else showToast({ tone: "error", title: fork ? "Couldn't fork the chat" : "Couldn't use this key", message });
  };
  const confirm = async () => {
    if (!chosen?.revision || !machine || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      // What the person saw must still be true when they say yes to it.
      const list = await readConsoleKeys();
      if (!list) return setError("Your keys couldn't be checked, so nothing changed. Try again.");
      setRead({ phase: "ready", list });
      const now = consoleKeysForModel(list, machine, recovery.modelId).usable.find((row) => row.id === chosen.id);
      if (!now) {
        setChoiceId(null);
        return setError(`"${chosen.name}" can't be used for this chat any more. Choose another key.`);
      }
      if (now.revision !== chosen.revision) {
        setChoiceId(now.id);
        return setError(`"${chosen.name}" was just changed. Check it, then confirm again.`);
      }
      const answer = await onConfirm(fork ? "fork" : "reconnect", {
        openCodeSelection: { source: recovery.source, id: `api:${now.id}`, keyVersion: now.revision! },
        connectionKeyVersion: now.revision!,
        previousKeyVersion: recovery.keyVersion ?? null,
      }, now.name);
      // The chosen key stays marked, and the words of the fork explain the second press.
      if ("fork" in answer) setChoiceId(now.id);
      if ("done" in answer) setOpen(false);
      if ("error" in answer) fail(answer.error);
    } catch (err) {
      fail(plainErrorText(err, fork ? "The chat couldn't be forked." : "The key couldn't be changed."));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const line = LINE[need];
  if (!open) {
    return (
      <ComposerStrip
        accent={providerColor("opencode")}
        logo={<ProviderLogo family="opencode" size={13} />}
        long={line.long}
        short={line.short}
        testId="opencode-key-recovery"
        dataAttributes={{ "data-need": need }}
        announce
      >
        <button type="button" className="kit-btn ade-psi-button" data-size="sm" onClick={() => { focusPanel.current = true; setOpen(true); }}>
          {line.action}
        </button>
        {onDismiss ? (
          <button type="button" className="ade-psi-dismiss" aria-label="Dismiss" title="Dismiss" onClick={onDismiss}>
            <X size={11} weight="bold" aria-hidden />
          </button>
        ) : null}
      </ComposerStrip>
    );
  }

  const empty = choices?.empty ? EMPTY[choices.empty] : null;
  return (
    <div
      ref={panel}
      className="ade-psi-strip ade-ocr"
      role="group"
      tabIndex={-1}
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
      data-testid="opencode-key-recovery"
      data-need={need}
      style={{ "--psi-accent": providerColor("opencode") } as CSSProperties}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== "Escape" || isImeComposing(event)) return;
        event.stopPropagation();
        close();
      }}
    >
      <div className="ade-ocr-head">
        <span className="ade-psi-logo" aria-hidden><ProviderLogo family="opencode" size={14} /></span>
        <h3 id={`${id}-title`}>{fork ? "Continue in a new chat" : need === "rejected" ? "Replace this chat's key" : "Choose a key for this chat"}</h3>
        {choices && choices.usable.length > 0 ? (
          <button type="button" className="kit-btn kit-btn-ghost ade-ocr-manage" data-size="sm" aria-label="Manage keys" title="Manage keys" disabled={busy} onClick={() => manage()}>Manage</button>
        ) : null}
      </div>
      <p className="ade-ocr-why" aria-live="polite">
        {fork
          ? `The original OpenCode session isn't on ${machineName}. A new chat gets this chat's history as context. This chat stays as it is.`
          : `${modelName} on ${plan}. Your history and draft stay here.`}
      </p>

      {loading ? <p className="ade-ocr-note" role="status">Checking your keys…</p> : null}
      {failed ? (
        <p className="ade-ocr-note" role="alert">
          {read.phase === "ready" && !machinesError ? `${BRAND.NAME} couldn't find ${machineName} in your account.` : "Your keys couldn't be read."}
        </p>
      ) : null}
      {!loading && empty ? <p className="ade-ocr-note">{empty.text(modelName, machineName)}</p> : null}
      {!loading && choices && choices.usable.length > 0 ? (
        <div className="ade-ocr-keys" role="radiogroup" aria-label="OpenCode key">
          {choices.usable.map((row) => {
            const rowRefused = isRefused(row);
            return (
              <label key={row.id} className="ade-ocr-key" data-disabled={rowRefused || undefined}>
                <input
                  type="radio"
                  name={`${id}-key`}
                  checked={chosen?.id === row.id}
                  disabled={rowRefused || busy}
                  onChange={() => { setChoiceId(row.id); setError(null); }}
                />
                <span className="ade-ocr-text">
                  <span className="ade-ocr-name">{row.name}</span>
                  <span className="ade-ocr-tail">{rowRefused ? "Refused" : row.keyTail ? `Ends in ${row.keyTail}` : null}</span>
                </span>
              </label>
            );
          })}
        </div>
      ) : null}
      {!loading && choices && choices.usable.length > 0 && pickable.length === 0 ? (
        <p className="ade-ocr-note">Add another key, or save a new key over this one.</p>
      ) : null}
      {pickable.length > 0 && !loading ? (
        <p className="ade-ocr-pays">
          New messages use this account's {recovery.source === "opencode-go" ? "Go subscription" : "Zen balance"}. Nothing is sent now.
        </p>
      ) : null}
      {error ? <p className="ade-ocr-error" role="alert">{error}</p> : null}

      <div className="ade-ocr-foot">
        <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={close}>Not now</button>
        {failed ? <button type="button" className="kit-btn" data-size="sm" onClick={retry}>Try again</button> : null}
        {!loading && empty ? (
          <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => manage(choices?.empty === "none" ? "opencode" : undefined)}>
            {empty.action}
          </button>
        ) : null}
        {pickable.length > 0 && !loading ? (
          <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={!chosen || busy} onClick={() => void confirm()}>
            {busy ? (fork ? "Forking…" : "Connecting…") : fork ? "Fork with this key" : "Use this key"}
          </button>
        ) : null}
      </div>
    </div>
  );
}
