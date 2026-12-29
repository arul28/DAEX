/**
 * The one sheet for a Claude Code, Codex or Antigravity API key: add it, or
 * manage the one that is saved (which computers use it, whether new chats use
 * it by themselves, test, replace, delete).
 *
 * `ProviderApiKeySheet` is for any screen: it reads the key itself and needs
 * only a provider. `ApiKeySheetView` is the same sheet for a page that already
 * holds the key's state (`useAccountProviderKeys`).
 */
import { useEffect, useId, useRef, useState } from "react";
import { ArrowSquareOut } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import type { OpenProjectBinding } from "../../../../../shared/types";
import type { AccountProviderKeySummary, NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY, DEFAULT_WHERE_SCOPE, type WhereScope } from "../../../../../shared/whereScope";
import { openExternalUrl } from "../../../../lib/openExternal";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useThisMachineKeyRead } from "../../../../state/accountProjectListStore";
import { isCloudPin } from "../../../../state/cloudSavedChats";
import { useRemoteTargetMachineKey } from "../../../../state/projectMachines";
import { confirmDialog, Dialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { WhereScopePicker } from "../../integrations/WhereScopePicker";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { SettingsToggle } from "../../primitives/SettingsControls";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { providerActionMessage } from "../providerErrorMessage";
import type { MachineFirstSettingsProvider } from "../providerPageModel";
import { signInMachineWords } from "../signInSheetParts";
import { isCloudPinSleeping } from "../signInTransport";
import { KeyTestStatus, TestConnectionButton, useKeyConnectionTest } from "./KeyConnectionTest";
import {
  CLOUD_COMPUTER_PLACE, NATIVE_KEYS, ONLY_CLOUD, rejectionText, sameWhere, useAccountProviderKeys, useKeyPlace, WHOLE_CLOUD_PLACE, whereWith,
  type KeyPlace, type ProviderKeyState,
} from "./useAccountProviderKeys";
import "../signInMethods.css";

export { ONLY_CLOUD };

/** The host refuses these too; here the person reads why beside the field. */
function keyProblem(key: string, label: string): string | null {
  if (key.length < 5) return "That key is too short.";
  if (/\s/.test(key)) return "A key has no spaces. Paste it again.";
  if (label.includes(key)) return "Don't put the key in its name.";
  return null;
}

export function ApiKeySheetView({ keys, placeName, defaultWhere, startReplacing = false, onSaved, onDeleted, onClose, onCustomEndpoint }: {
  keys: ProviderKeyState;
  /** The place in a sentence: "this computer", a computer's name, DAEX Cloud. */
  placeName: string;
  /** The computers a new key starts with. Without it, the place decides. */
  defaultWhere?: WhereScope;
  /** Open on the field for a new key. */
  startReplacing?: boolean;
  /** After a key was added, replaced or changed: the key as the host saved it. */
  onSaved?: (saved: AccountProviderKeySummary) => void;
  onDeleted?: () => void;
  onClose: () => void;
  /** Claude Code and Codex on a computer: a key for a gateway, kept on that computer. */
  onCustomEndpoint?: () => void;
}) {
  const id = useId();
  const scopes = useIntegrationScopes({ enabled: keys.sharing });
  const { spec, saved, place, provider } = keys;
  // The sheet keeps what was saved when it opened: a reload under it must not move the fields.
  const [existing] = useState(saved);
  const [initialWhere] = useState<WhereScope | null>(() => {
    if (existing?.where) return existing.where;
    // This computer's own key: a new one replaces the account's too, on the computers that one is for.
    if (existing?.otherKeyWhere) return place.whereKey ? whereWith(existing.otherKeyWhere, place.whereKey) : existing.otherKeyWhere;
    return defaultWhere ?? (place.kind === "computer" ? null : ONLY_CLOUD);
  });
  const [picked, setPicked] = useState<WhereScope | null>(() => (
    // Opened from a place that does not have the key: that place is what the person came to add.
    existing?.where && !existing.here && place.whereKey ? whereWith(existing.where, place.whereKey) : null
  ));
  // A computer that is kept separate gets a key only by name.
  const placeKeptSeparate = scopes.machines.some((entry) => entry.key === place.whereKey && entry.keptSeparate);
  const where = picked ?? initialWhere ?? (!place.whereKey ? scopes.defaultWhereForNewConnection()
    : placeKeptSeparate ? { mode: "only", machines: [place.whereKey] } : DEFAULT_WHERE_SCOPE);
  const [replacing, setReplacing] = useState(existing === null || startReplacing);
  const [automatic, setAutomatic] = useState(existing?.useWhenSignedOut ?? true);
  const [label, setLabel] = useState(existing && existing.label !== spec.name ? existing.label : "");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const test = useKeyConnectionTest(keys);
  const keyRef = useRef<HTMLInputElement>(null);

  const trimmed = key.trim();
  const picksComputers = keys.sharing;
  const whereChanged = picksComputers && existing !== null && (existing.where === null ? false : !sameWhere(existing.where, where));
  // The setting is saved with the account's key. A key that is only on one computer has nowhere to keep it.
  const automaticLocked = keys.cloudOnly ? `Open ${BRAND.NAME} on one of your computers to change this.`
    : !keys.sharing ? `Sign in to the latest ${BRAND.NAME} on ${placeName} to change this.`
      : existing && existing.where === null && !replacing ? "Replace the key to change this." : null;
  const automaticChanged = !automaticLocked && existing !== null && automatic !== existing.useWhenSignedOut;
  const canSave = replacing ? trimmed.length > 0 : whereChanged || automaticChanged;
  // Read again after a test, so not from what the sheet opened with.
  const rejected = existing && saved?.rejectedAt && !test.testing && !test.result ? rejectionText(saved.rejectedReason) : null;
  const testBlocked = !existing || (saved ?? existing).testable ? null
    : existing.endpoint ? "A key with its own endpoint can't be tested here."
      : "Only a computer that uses this key can test it.";

  const run = async <T,>(kind: "save" | "delete", work: () => Promise<T>, done: ((result: T) => void) | undefined, fallback: string) => {
    setBusy(kind);
    setError(null);
    let result: T;
    try {
      result = await work();
    } catch (err) {
      setError(providerActionMessage(err, fallback));
      setBusy(null);
      return;
    }
    done?.(result);
    onClose();
  };

  const save = () => {
    if (!canSave || busy) return;
    if (!replacing) {
      void run("save", () => keys.setWhere(where, automaticChanged ? automatic : undefined), onSaved, "That change could not be saved.");
      return;
    }
    const problem = keyProblem(trimmed, label);
    if (problem) {
      setError(problem);
      keyRef.current?.focus();
      return;
    }
    void run("save", () => keys.save({ key: trimmed, label, where, useWhenSignedOut: automatic }), onSaved, "That key could not be saved.");
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete this ${spec.name}?`,
      message: existing?.otherKeyWhere
        ? `The key on ${placeName} and the different key on your account are both deleted, from every computer. Chats on these keys stop until you choose another account or key.`
        : existing?.onAccount
          ? "It is deleted from your account and from every computer that uses it. Chats on this key stop until you choose another account or key."
          : `It is deleted from ${placeName}. Chats on this key stop until you choose another account or key.`,
      confirmLabel: "Delete key",
      destructive: true,
    });
    if (ok) await run("delete", keys.remove, onDeleted, "That key could not be deleted.");
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={existing ? spec.name : `Add ${/^[AO]/.test(spec.name) ? "an" : "a"} ${spec.name}`}
      closeLabel="Close API key"
      description={provider === "antigravity"
        ? "Antigravity chats with this key are billed to your Gemini API account."
        : provider === "claude"
          ? "Claude chats with this key are billed to your Anthropic API account."
          : provider === "copilot"
            ? "Fine-grained GitHub token (Copilot Requests permission only). Uses your GitHub Copilot plan."
            : "Codex chats with this key are billed to your OpenAI API account."}
      width={480}
      dismissible={busy !== "save" && busy !== "delete"}
      initialFocusRef={replacing ? keyRef : undefined}
      tone="accent"
      footerStart={existing ? (
        <button type="button" className="kit-btn kit-btn-ghost ade-pv-keysheet-delete" data-size="sm" data-tone="crit" disabled={busy !== null} onClick={() => void remove()}>
          {busy === "delete" ? "Deleting…" : "Delete key"}
        </button>
      ) : null}
      actions={[
        { label: "Cancel", onClick: onClose, disabled: busy === "save" || busy === "delete", variant: "secondary" },
        { label: busy === "save" ? "Saving…" : replacing ? (existing ? "Replace key" : "Save key") : "Save", onClick: save, disabled: busy !== null || !canSave, variant: "solid" },
      ]}
    >
      <form className="ade-pv-keysheet" onSubmit={(event) => { event.preventDefault(); save(); }}>
        {error ?? keys.error ? <Banner layout="inline" model={{ id: "provider-key-error", tone: "error", title: (error ?? keys.error)! }} /> : null}

        {rejected ? (
          <Banner layout="inline" model={{
            id: "provider-key-rejected", tone: "warning", title: "Key rejected",
            detail: `${rejected} New chats can't use it until a test passes or you replace it.`,
          }} />
        ) : null}
        {existing ? (
          <div className="ade-pv-keysheet-saved">
            <span>
              <strong>{existing.label}</strong>
              {existing.maskedTail ? <code data-ph-mask="" data-streamer-private="">{existing.maskedTail}</code> : null}
            </span>
            <TestConnectionButton test={test} disabled={busy !== null} blockedReason={testBlocked} />
            {!replacing ? (
              <button type="button" className="kit-btn" data-size="sm" disabled={busy !== null}
                onClick={() => { setReplacing(true); window.requestAnimationFrame(() => keyRef.current?.focus()); }}>
                Replace
              </button>
            ) : null}
          </div>
        ) : null}
        {testBlocked ? <p className="ade-sif-hint">{testBlocked}</p> : <KeyTestStatus result={test.result} />}

        {replacing ? (
          <>
            <div className="ade-sif-field">
              <label className="ade-sif-label" htmlFor={`${id}-key`}>{existing ? "New key" : "Key"}</label>
              <input ref={keyRef} id={`${id}-key`} type="password" className="ade-sif-input" data-code="true" autoComplete="off" spellCheck={false}
                placeholder="Paste your key" value={key} onChange={(event) => { setKey(event.target.value); setError(null); }} />
              <button type="button" className="ade-pv-keysheet-link" onClick={() => openExternalUrl(spec.url)}>
                Get a key <ArrowSquareOut size={11} aria-hidden />
              </button>
            </div>
            {keys.cloudOnly ? null : (
              <div className="ade-sif-field">
                <label className="ade-sif-label" htmlFor={`${id}-label`}>Name<span className="ade-sif-optional">Optional</span></label>
                <input id={`${id}-label`} className="ade-sif-input" autoComplete="off" maxLength={128}
                  placeholder={spec.name} value={label} onChange={(event) => setLabel(event.target.value)} />
              </div>
            )}
          </>
        ) : null}

        {picksComputers ? (
          existing && existing.where === null && !replacing ? (
            <p className="ade-sif-hint">Only {placeName} has this key. Replace it to use it on more computers.</p>
          ) : (
            <div className="ade-sif-field">
              <span className="ade-sif-label">Use it on</span>
              <div className="ade-pv-keysheet-where">
                <WhereScopePicker
                  value={where}
                  machines={scopes.machines}
                  loading={scopes.machinesLoading}
                  error={scopes.machinesError}
                  onRetry={scopes.retryMachines}
                  disabled={busy !== null}
                  inDialog
                  menuAlign="start"
                  onChange={setPicked}
                />
              </div>
              <span className="ade-sif-hint">
                {where.mode === "only" && !where.machines.includes(DAEX_CLOUD_WHERE_KEY)
                  ? `${BRAND.CLOUD_NAME} doesn't get it. Add it to the list to use the key there.`
                  : where.mode === "only" ? "New computers don't get it." : "New computers get it."}
              </span>
            </div>
          )
        ) : keys.cloudOnly ? (
          <p className="ade-sif-hint">Saved for {BRAND.CLOUD_NAME} only. Open {BRAND.NAME} on one of your computers to use it there too.</p>
        ) : (
          <p className="ade-sif-hint">Saved on {placeName} only. To use it on more computers, sign in to {BRAND.NAME} there and install the latest version.</p>
        )}

        <div className="ade-sif-field">
          <div className="ade-pv-keysheet-auto" data-blocked={automaticLocked ? "true" : undefined}>
            <label className="ade-sif-label" htmlFor={`${id}-automatic`}>
              {provider === "copilot" ? "Use this token when no GitHub account is signed in" : "Use this key when no subscription is signed in"}
            </label>
            <SettingsToggle id={`${id}-automatic`} checked={automatic} disabled={automaticLocked !== null || busy !== null} onChange={setAutomatic} />
          </div>
          <span className="ade-sif-hint">
            {provider === "copilot"
              ? "Changes new chats only. When this is off, you can still choose the token yourself."
              : "Changes new chats only. When this is off, you can still choose the key yourself."}
          </span>
          {automaticLocked ? <span className="ade-sif-hint">{automaticLocked}</span> : null}
        </div>

        {onCustomEndpoint && !existing ? (
          <button type="button" className="ade-pv-keysheet-link" onClick={onCustomEndpoint}>Use a key with a custom endpoint instead</button>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

const PAGE_PROVIDER: Record<NativeKeyProvider, MachineFirstSettingsProvider> = {
  anthropic: "claude",
  openai: "codex",
  "antigravity-gemini": "antigravity",
  copilot: "copilot",
};

export type ProviderApiKeySheetProps = {
  provider: NativeKeyProvider;
  /** While false, nothing is mounted and no key is read. */
  open: boolean;
  /** Close it: Cancel, Escape, and after a save or a delete (then `onSaved` or `onDeleted` runs first). */
  onClose: () => void;
  /** The computer the key is for. Left out: this computer (in DAEX Web, the connected one). */
  pin?: OpenProjectBinding | null;
  /** The computers a new key starts with. `ONLY_CLOUD` without a pin makes DAEX Cloud the target. */
  defaultWhere?: WhereScope;
  /** The saved key as the caller last read it. The sheet reads it again and opens on what it finds. */
  existing?: AccountProviderKeySummary | null;
  /**
   * After an add, a replace or a change: the key as the host saved it. The
   * person may have picked other computers, or turned off automatic use, so
   * check it before you turn a route on:
   * - the target is a computer: `saved.availableHere`; DAEX Cloud: `saved.availableOnCloud`
   * - `providerKeyEligible(saved)`, or `providerKeyEligible(saved, true)` for a key the person picked
   */
  onSaved?: (saved: AccountProviderKeySummary) => void;
  /** After the key was deleted from the account and every computer. */
  onDeleted?: () => void;
};

/** Add or manage a provider's API key from any screen. */
export function ProviderApiKeySheet({ open, ...props }: ProviderApiKeySheetProps) {
  // Another provider or computer is another sheet: nothing typed for one may be saved for the other.
  return open ? <OpenSheet key={`${props.provider}:${props.pin?.key ?? ""}`} {...props} /> : null;
}

function OpenSheet({ provider, pin = null, defaultWhere, existing = null, onSaved, onDeleted, onClose }: Omit<ProviderApiKeySheetProps, "open">) {
  const scope = useSettingsMachineScope();
  const pagePlace = useKeyPlace();
  const samePin = (scope.pin?.key ?? null) === (pin?.key ?? null);
  // The key is the account's: a sleeping cloud computer is never asked (it would have to wake).
  // Decided once: a computer that wakes behind the sheet must not reload it and drop what was typed.
  const [wholeCloud] = useState(() => isCloudPinSleeping(pin) || (!pin && defaultWhere !== undefined && sameWhere(defaultWhere, ONLY_CLOUD)));
  const cloudComputer = !wholeCloud && isCloudPin(pin);
  const own = !wholeCloud && !cloudComputer;
  const remote = pin?.kind === "remote" ? pin : null;
  const thisComputer = useThisMachineKeyRead(own && !remote);
  const remoteKey = useRemoteTargetMachineKey(own && remote ? remote.targetId : null);
  const machineKey = (samePin ? pagePlace.whereKey : null) ?? (remote ? remoteKey : thisComputer.machineKey);
  const place: KeyPlace = wholeCloud ? WHOLE_CLOUD_PLACE : cloudComputer ? CLOUD_COMPUTER_PLACE : { kind: "computer", whereKey: machineKey };
  const page = PAGE_PROVIDER[provider];
  // This computer's keys are read without a pin, also when the caller has its local one.
  const keys = useAccountProviderKeys({ provider: page, pin: wholeCloud ? null : remote, place, known: existing });
  // The sheet keeps the state it opens with, so it waits for the first answer.
  if (keys.loading || (own && !remote && !thisComputer.settled)) return <ReadingSheet title={NATIVE_KEYS[page].name} onClose={onClose} />;
  const placeName = wholeCloud ? BRAND.CLOUD_NAME
    : samePin && !(scope.isThisMachine && isWebClientMode()) ? signInMachineWords(scope.isThisMachine, scope.machineName)
      : remote ? remote.runtimeName || remote.displayName : isWebClientMode() ? "the connected computer" : "this computer";
  return <ApiKeySheetView keys={keys} placeName={placeName} defaultWhere={defaultWhere} onSaved={onSaved} onDeleted={onDeleted} onClose={onClose} />;
}

/** Another computer can take seconds to answer. A quick answer shows nothing in between. */
function ReadingSheet({ title, onClose }: { title: string; onClose: () => void }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 400);
    return () => window.clearTimeout(timer);
  }, []);
  return slow ? (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={title} closeLabel="Close API key" width={480} tone="accent"
      actions={[{ label: "Cancel", onClick: onClose, variant: "secondary" }]}>
      <p className="ade-sif-hint" role="status">Reading the key…</p>
    </Dialog>
  ) : null;
}
