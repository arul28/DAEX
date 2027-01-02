/**
 * The one sheet for a Claude Code, Codex or Antigravity API key: add it, or
 * manage the one that is saved (whether new chats use it by themselves, test,
 * replace, delete).
 *
 * A new key goes to every computer and to DAEX Cloud, wherever it is added.
 * Only a key that already has a limit shows its list of computers, so nothing
 * widens it without the person. Having a key never bills Cloud chats: from a
 * DAEX Cloud page the person can turn it on for new Cloud chats; from a
 * computer's page the sheet says how that is set and leaves it alone.
 *
 * `ProviderApiKeySheet` is for any screen: it reads the key itself and needs
 * only a provider. `ApiKeySheetView` is the same sheet for a page that already
 * holds the key's state (`useAccountProviderKeys`).
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowSquareOut, Receipt } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { classicCopilotTokenProblem } from "../../../../../shared/cloudSignIns";
import type { OpenProjectBinding } from "../../../../../shared/types";
import type { AccountProviderKeySummary, NativeKeyProvider } from "../../../../../shared/types/apiCredentials";
import { DAEX_CLOUD_WHERE_KEY, DEFAULT_WHERE_SCOPE, type WhereScope } from "../../../../../shared/whereScope";
import { openExternalUrl } from "../../../../lib/openExternal";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useThisMachineKeyRead } from "../../../../state/accountProjectListStore";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../../../state/accountScopedStorage";
import { isCloudPin } from "../../../../state/cloudSavedChats";
import { useRemoteTargetMachineKey } from "../../../../state/projectMachines";
import { CloudLogo } from "../../../remoteTargets/cloudBrand";
import { confirmDialog, Dialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { WhereScopePicker } from "../../integrations/WhereScopePicker";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { SettingsToggle } from "../../primitives/SettingsControls";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { providerActionMessage } from "../providerErrorMessage";
import type { NativeKeySettingsProvider } from "./useAccountProviderKeys";
import { signInMachineWords } from "../signInSheetParts";
import { isCloudPinSleeping } from "../signInTransport";
import { KeyTestStatus, TestConnectionButton, useKeyConnectionTest } from "./KeyConnectionTest";
import {
  CLOUD_COMPUTER_PLACE, CloudChatsUnsupportedError, NATIVE_KEYS, ONLY_CLOUD, rejectionText, sameWhere, useAccountProviderKeys, useKeyPlace,
  WHOLE_CLOUD_PLACE, whereReachesCloud, whereWith,
  type KeyPlace, type ProviderKeyState,
} from "./useAccountProviderKeys";
import "../signInMethods.css";

export { ONLY_CLOUD };

/** The host refuses these too; here the person reads why beside the field. */
function keyProblem(provider: ProviderKeyState["provider"], key: string, label: string): string | null {
  const problem = classicCopilotTokenProblem(provider, key);
  if (problem) return problem;
  if (key.length < 5) return "That key is too short.";
  if (/\s/.test(key)) return "A key has no spaces. Paste it again.";
  if (label.includes(key)) return "Don't put the key in its name.";
  return null;
}

/**
 * Says later whether the account and `target` never changed since this render.
 * Work that goes on after a save asks it first: a change and back is a change
 * too. A dropped link changes neither, so it stays true through a reconnect.
 */
export function useSameTarget(target: string): () => boolean {
  // An account change draws the caller again, so its next click belongs to the new account.
  useAccountScope();
  const seen = useRef({ target, changes: 0 });
  if (seen.current.target !== target) seen.current = { target, changes: seen.current.changes + 1 };
  const { changes } = seen.current;
  const account = accountReadStamp();
  return () => seen.current.changes === changes && isAccountReadCurrent(account);
}

type ApiKeySheetViewProps = Omit<Parameters<typeof SharedKeySheet>[0], "sameTarget"> & {
  /** Set by a caller that replaces this sheet when its computer changes: the sheet can't see that itself. */
  sameTarget?: () => boolean;
};

export function ApiKeySheetView(props: ApiKeySheetViewProps) {
  // Pin the choice made on open. A refresh must never turn a Cloud-only
  // replacement into the ordinary account editor while a key is being typed.
  const [replacementId] = useState(props.keys.cloudReplacementId);
  const [access] = useState(props.keys.personalCloudAccess);
  const keys = useKeysOfOpenSheet(props.keys);
  // DAEX Cloud as a whole is one place, whichever computer answers for it.
  const ownTarget = useSameTarget(`${props.keys.provider}:${props.keys.place.kind === "cloud" ? "cloud" : props.keys.pin?.key ?? ""}`);
  const sameTarget = props.sameTarget ?? ownTarget;
  // Nothing of the last account's key, typed or saved, stays on screen.
  if (!keys) return (
    <Dialog open onOpenChange={(open) => { if (!open) props.onClose(); }} title={props.keys.spec.name} closeLabel="Close API key" width={480}
      actions={[{ label: "Close", onClick: props.onClose, variant: "secondary" }]}>
      <p className="ade-sif-hint" role="alert">Your account changed. Open this again to manage the key.</p>
    </Dialog>
  );
  if (replacementId || access) return <CloudKeyReplacement keys={keys} replacementId={replacementId}
    access={access} sameTarget={sameTarget} onClose={props.onClose} onRepaired={props.onRepaired} />;
  return <SharedKeySheet {...props} keys={keys} sameTarget={sameTarget} />;
}

const SHEET_MOVED = "The connected computer changed. Close this and open it again before you change the key.";

/**
 * An open sheet belongs to the account and the computer it opened on. On
 * another computer the draft stays and every change is refused. Null for
 * another account: the sheet is over.
 */
function useKeysOfOpenSheet(keys: ProviderKeyState): ProviderKeyState | null {
  // A legacy Cloud editor has no computer pin. Switching to it would save
  // the draft to a different store, even if the same computer reconnected.
  const [opened] = useState(() => ({ pin: keys.pin?.key, cloudOnly: keys.cloudOnly, sharing: keys.sharing, account: accountReadStamp() }));
  // The new account's keys can look the same here: the same computer, or none. Only the stamp tells them apart.
  useAccountScope();
  const otherAccount = !isAccountReadCurrent(opened.account);
  const moved = opened.pin !== keys.pin?.key || opened.cloudOnly !== keys.cloudOnly || opened.sharing !== keys.sharing;
  return useMemo(() => {
    if (otherAccount) return null;
    if (!moved) return keys;
    const message = keys.error ?? SHEET_MOVED;
    const refuse = () => Promise.reject(new Error(message));
    return {
      ...keys, error: message, save: refuse, setWhere: refuse, remove: refuse, removeExtra: refuse, replaceCloudKey: refuse, changePersonalAccess: refuse,
      testConnection: () => Promise.resolve({ ok: false, kind: "error", message }),
    };
  }, [keys, moved, otherAccount]);
}

function CloudKeyReplacement({ keys, replacementId, access, sameTarget, onClose, onRepaired }: {
  keys: ProviderKeyState; replacementId?: string; access?: ProviderKeyState["personalCloudAccess"]; sameTarget: () => boolean; onClose: () => void;
  onRepaired?: (keyVersion: string) => void;
}) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const keyRef = useRef<HTMLInputElement>(null);
  const save = async () => {
    if (busy || !replacementId) return;
    const problem = keyProblem(keys.provider, key.trim(), "");
    if (problem) return setError(problem);
    setBusy(true);
    try {
      const saved = await keys.replaceCloudKey(key.trim(), replacementId);
      if (!sameTarget()) return setBusy(false);
      if (saved.keyVersion) onRepaired?.(saved.keyVersion);
      onClose();
    } catch (err) {
      if (!sameTarget()) return setBusy(false);
      setError(providerActionMessage(err, "Couldn't replace the Cloud key. Reopen its settings to check it."));
      setBusy(false);
    }
  };
  const changeAccess = async () => {
    if (busy || !access) return;
    const confirmed = await confirmDialog({
      title: access.allowed ? "Remove Cloud access?" : "Share your personal key with Cloud?",
      message: access.allowed
        ? "Both keys will stop working on Cloud computers. Your other computers keep their current access."
        : "All your Cloud computers will receive your personal key. The separate Cloud key takes priority. Automatic use of that key will be off.",
      confirmLabel: access.allowed ? "Remove access" : "Share personal key",
    });
    if (!confirmed || !sameTarget()) return;
    setBusy(true);
    try {
      await keys.changePersonalAccess(access.id, !access.allowed);
      if (!sameTarget()) return setBusy(false);
      onClose();
    } catch (err) {
      if (!sameTarget()) return setBusy(false);
      setError(providerActionMessage(err, "Couldn't change Cloud access. Reopen Providers to check the key."));
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={`${BRAND.CLOUD_NAME} key settings`}
      closeLabel="Close API key" width={480} initialFocusRef={keyRef} dismissible={!busy}
      actions={[
        { label: "Cancel", onClick: onClose, disabled: busy, variant: "secondary" },
        ...(replacementId ? [{ label: "Replace Cloud key", onClick: () => void save(), disabled: busy || !key.trim(), variant: "solid" as const }] : []),
      ]}>
      <div className="ade-pv-keysheet">
        {access ? <>
          <p className="ade-sif-hint">{access.allowed ? "Your personal key allows Cloud access. Removing access also disables the separate Cloud key."
            : "Your personal key excludes Cloud. To use the separate Cloud key, you must also allow Cloud computers to receive your personal key."}</p>
          <button type="button" className="kit-btn" disabled={busy || !!key} onClick={() => void changeAccess()}>
            {access.allowed ? "Remove Cloud access" : "Review personal key sharing"}
          </button>
        </> : null}
        {replacementId ? <>
          <p className="ade-sif-hint">Replacing the separate key changes it on all your Cloud computers. Your personal key stays unchanged. Automatic use for new Cloud chats will be off.</p>
          <label className="ade-sif-field">
            <span className="ade-sif-label">New {keys.spec.name}</span>
            <input ref={keyRef} type="password" className="ade-sif-input" data-code="true" data-ph-mask="" autoComplete="off" spellCheck={false}
              placeholder="Paste your key" disabled={busy} value={key} onChange={(event) => { setKey(event.target.value); setError(null); }} />
          </label>
        </> : null}
        {error ? <p role="alert" className="ade-sif-hint">{error}</p> : null}
      </div>
    </Dialog>
  );
}

function SharedKeySheet({ keys, placeName, sameTarget, startReplacing = false, showCloudChats = false, onSaved, onRepaired, onDeleted, onClose, onCustomEndpoint }: {
  keys: ProviderKeyState;
  /** Opened for a DAEX Cloud chat: the Cloud chats switch shows on a computer too. It still starts off. */
  showCloudChats?: boolean;
  /** Whether the account and the computer are still the ones of this render. */
  sameTarget: () => boolean;
  /** The place in a sentence: "this computer", a computer's name, DAEX Cloud. */
  placeName: string;
  /** Open on the field for a new key. */
  startReplacing?: boolean;
  /** After a key was added, replaced or changed: the key as the host saved it. */
  onSaved?: (saved: AccountProviderKeySummary) => void;
  onRepaired?: (keyVersion: string) => void;
  onDeleted?: () => void;
  onClose: () => void;
  /** Claude Code and Codex on a computer: a key for a gateway, kept on that computer. */
  onCustomEndpoint?: () => void;
}) {
  const id = useId();
  const scopes = useIntegrationScopes({ enabled: keys.sharing });
  const { spec, saved, place, provider } = keys;
  /** What a person calls it: GitHub gives out a token, the others a key. */
  const word = provider === "copilot" ? "token" : "key";
  const Word = provider === "copilot" ? "Token" : "Key";
  // The sheet keeps what was saved when it opened: a reload under it must not move the fields.
  const [existing] = useState(saved);
  const [initialWhere] = useState<WhereScope | null>(() => {
    if (existing?.where) return existing.where;
    // This computer's own key: a new one replaces the account's too, on the computers that one is for.
    if (existing?.otherKeyWhere) return place.whereKey ? whereWith(existing.otherKeyWhere, place.whereKey) : existing.otherKeyWhere;
    return null;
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
  // Preserve Copilot's fallback when signed out. A new billing key added from Cloud needs explicit consent on personal computers.
  const [automatic, setAutomatic] = useState(existing?.useWhenSignedOut ?? (provider === "copilot" || place.kind === "computer"));
  // Cloud billing consent belongs to the saved key, never its replacement.
  const [forCloudChats, setForCloudChats] = useState(() =>
    !startReplacing && existing?.useForCloudChats === true && existing.where !== null && whereReachesCloud(existing.where));
  const [cloudChatsUnsupported, setCloudChatsUnsupported] = useState(existing?.cloudChatsUnsupported ?? false);
  const [label, setLabel] = useState(existing && existing.label !== spec.name ? existing.label : "");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const test = useKeyConnectionTest(keys, (version) => { if (sameTarget()) onRepaired?.(version); });
  const keyRef = useRef<HTMLInputElement>(null);

  const trimmed = key.trim();
  // A key for every computer has nothing to pick. A limit that is there stays in view, and only the person changes it.
  const picksComputers = keys.sharing && (provider === "copilot" || (existing !== null
    && (existing.where === null || existing.where.mode !== "everywhere" || !existing.here)));
  // "Every computer" leaves out one that is kept separate, so the list has to be read before a new key is saved from it.
  const checkingComputers = keys.sharing && existing === null && place.kind === "computer" && scopes.machinesLoading;
  const whereChanged = picksComputers && existing !== null && existing.where !== null && !sameWhere(existing.where, where);
  // The setting is saved with the account's key. A key that is only on one computer has nowhere to keep it.
  const automaticLocked = keys.cloudOnly ? `Open ${BRAND.NAME} on one of your computers to change this.`
    : !keys.sharing ? `Sign in to the latest ${BRAND.NAME} on ${placeName} to change this.`
      : existing && existing.where === null && !replacing ? `Replace the ${word} to change this.` : null;
  const automaticChanged = !automaticLocked && existing !== null && automatic !== existing.useWhenSignedOut;
  const onCloudPage = place.kind !== "computer";
  const cloudSection = onCloudPage || showCloudChats;
  const keptSeparate = scopes.machines.filter((entry) => entry.keptSeparate && entry.key !== place.whereKey).length;
  const reachesCloud = keys.cloudOnly || (keys.sharing && whereReachesCloud(where));
  const reachesComputers = where.mode !== "only" || where.machines.some((entry) => entry !== DAEX_CLOUD_WHERE_KEY);
  const rejectedKey = !replacing && Boolean(saved?.rejectedAt);
  const cloudChatsLocked = keys.cloudOnly ? `To turn this on, open ${BRAND.NAME} on one of your computers.`
    : !keys.sharing ? `To turn this on, sign in to the latest ${BRAND.NAME} on one of your computers.`
      : cloudChatsUnsupported ? `To turn this on, update ${BRAND.NAME} on your computer.`
        : existing && existing.where === null && !replacing ? `Replace the ${word} to change this.`
          : existing && !replacing && !existing.keyVersion && !forCloudChats ? `Refresh or update the computer to confirm this ${word} before turning this on.`
          : !reachesCloud ? `To turn this on, add ${BRAND.CLOUD_NAME} to the computers above.` : null;
  // A key that leaves DAEX Cloud takes its setting along: it is off when the key comes back.
  const useForCloudChats = forCloudChats && keys.sharing && reachesCloud && !cloudChatsUnsupported;
  const cloudChatsChanged = keys.sharing && existing !== null && existing.where !== null && useForCloudChats !== existing.useForCloudChats;
  const canSave = replacing ? trimmed.length > 0 && !checkingComputers : whereChanged || automaticChanged || cloudChatsChanged;
  // Read again after a test, so not from what the sheet opened with.
  const rejected = existing && saved?.rejectedAt && !test.testing && !test.result ? rejectionText(saved.rejectedReason, provider === "copilot") : null;
  const testBlocked = !existing || (saved ?? existing).testable ? null
    : existing.endpoint ? `A ${word} with its own endpoint can't be tested here.`
      : `Only a computer that uses this ${word} can test it.`;

  const run = async <T,>(kind: "save" | "delete", work: () => Promise<T>, done: ((result: T) => void) | undefined, fallback: string) => {
    setBusy(kind);
    setError(null);
    let result: T;
    try {
      result = await work();
    } catch (err) {
      if (!sameTarget()) return setBusy(null);
      if (err instanceof CloudChatsUnsupportedError) {
        setForCloudChats(false);
        setCloudChatsUnsupported(true);
      }
      setError(providerActionMessage(err, fallback));
      setBusy(null);
      return;
    }
    // It is done where it was sent. The page is about another place now, so nothing follows.
    if (!sameTarget()) return setBusy(null);
    done?.(result);
    onClose();
  };

  const save = () => {
    if (!canSave || busy) return;
    if (!replacing) {
      void run("save", () => keys.setWhere(where, {
        ...(automaticChanged ? { useWhenSignedOut: automatic } : {}),
        ...(cloudChatsChanged ? { useForCloudChats } : {}),
        ...(cloudChatsChanged && useForCloudChats ? { expectedKeyVersion: existing?.keyVersion } : {}),
      }), onSaved, "That change could not be saved.");
      return;
    }
    const problem = keyProblem(provider, trimmed, label);
    if (problem) {
      setError(problem);
      keyRef.current?.focus();
      return;
    }
    void run("save", () => keys.save({ key: trimmed, label, where, useWhenSignedOut: automatic, useForCloudChats }), (replacement) => {
      onSaved?.(replacement);
      if (replacement.availableOnCloud && !replacement.rejectedAt && replacement.keyVersion) onRepaired?.(replacement.keyVersion);
    }, `That ${word} could not be saved.`);
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: `Delete this ${spec.name}?`,
      message: existing?.otherKeyWhere
        ? `The ${word} on ${placeName} and the different ${word} on your account are both deleted, from every computer. Chats on these ${word}s stop until you choose another account or ${word}.`
        : existing?.onAccount
          ? `It is deleted from your account and from every computer that uses it. Chats on this ${word} stop until you choose another account or ${word}.`
          : `It is deleted from ${placeName}. Chats on this ${word} stop until you choose another account or ${word}.`,
      confirmLabel: `Delete ${word}`,
      destructive: true,
    });
    if (ok) await run("delete", keys.remove, onDeleted, `That ${word} could not be deleted.`);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={existing ? spec.name : `Add ${/^[AOx]/i.test(spec.name) ? "an" : "a"} ${spec.name}`}
      closeLabel="Close API key"
      description={onCloudPage
        ? provider === "copilot" ? (existing?.here ? `This token is saved for ${BRAND.CLOUD_NAME}.` : "A fine-grained GitHub token with only the Copilot Requests permission.")
          : provider === "grok"
            ? (existing?.here || keys.cloudOnly ? `New chats on ${BRAND.CLOUD_NAME} use this key only when you turn that on below.` : `The key works on all your computers and ${BRAND.CLOUD_NAME}. New Cloud chats use it only when you turn that on.`)
          : existing?.here || keys.cloudOnly ? `Chats on ${BRAND.CLOUD_NAME} use this key only when you choose it.` : `The key works on all your computers and ${BRAND.CLOUD_NAME}. Cloud chats use it only when you choose it.`
        : provider === "antigravity"
        ? "Antigravity chats with this key are billed to your Gemini API account."
        : provider === "claude"
          ? "Claude chats with this key are billed to your Anthropic API account."
          : provider === "copilot"
            ? "A fine-grained GitHub token with only the Copilot Requests permission."
            : provider === "grok"
              ? "Grok Build chats and terminals using this key bill your xAI API account."
              : "Codex chats with this key are billed to your OpenAI API account."}
      width={480}
      dismissible={busy !== "save" && busy !== "delete"}
      initialFocusRef={replacing ? keyRef : undefined}
      tone="accent"
      footerStart={existing ? (
        <button type="button" className="kit-btn kit-btn-ghost ade-pv-keysheet-delete" data-size="sm" data-tone="crit" disabled={busy !== null} onClick={() => void remove()}>
          {busy === "delete" ? "Deleting…" : `Delete ${word}`}
        </button>
      ) : null}
      actions={[
        { label: "Cancel", onClick: onClose, disabled: busy === "save" || busy === "delete", variant: "secondary" },
        { label: busy === "save" ? "Saving…" : replacing ? `${existing ? "Replace" : "Save"} ${word}` : "Save", onClick: save, disabled: busy !== null || !canSave, variant: "solid" },
      ]}
    >
      <form className="ade-pv-keysheet" onSubmit={(event) => { event.preventDefault(); save(); }}>
        {error ?? keys.error ? <Banner layout="inline" model={{ id: "provider-key-error", tone: "error", title: (error ?? keys.error)! }} /> : null}

        {rejected ? (
          <Banner layout="inline" model={{
            id: "provider-key-rejected", tone: "warning", title: `${Word} rejected`,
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
                onClick={() => {
                  setForCloudChats(false);
                  setReplacing(true);
                  window.requestAnimationFrame(() => keyRef.current?.focus());
                }}>
                Replace
              </button>
            ) : null}
          </div>
        ) : null}
        {testBlocked ? <p className="ade-sif-hint">{testBlocked}</p> : <KeyTestStatus result={test.result} />}

        {replacing ? (
          <>
            <div className="ade-sif-field">
              <label className="ade-sif-label" htmlFor={`${id}-key`}>{existing ? `New ${word}` : Word}</label>
              <input ref={keyRef} id={`${id}-key`} type="password" className="ade-sif-input" data-code="true" autoComplete="off" spellCheck={false}
                placeholder={`Paste your ${word}`} value={key} onChange={(event) => {
                  if (trimmed && trimmed !== event.target.value.trim()) setForCloudChats(false);
                  setKey(event.target.value);
                  setError(null);
                }} />
              <button type="button" className="ade-pv-keysheet-link" onClick={() => openExternalUrl(spec.url)}>
                {provider === "copilot" ? "Create one on GitHub" : "Get a key"} <ArrowSquareOut size={11} aria-hidden />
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
            <p className="ade-sif-hint">Only {placeName} has this {word}. Replace it to use it on more computers.</p>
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
                  onChange={(next) => {
                    if (!whereReachesCloud(next)) setForCloudChats(false);
                    setPicked(next);
                  }}
                />
              </div>
              <span className="ade-sif-hint">
                {where.mode === "only" && !where.machines.includes(DAEX_CLOUD_WHERE_KEY)
                  ? `${BRAND.CLOUD_NAME} doesn't get it. Add it to the list to use the ${word} there.`
                  : where.mode === "only" ? `New personal computers won't get this ${word}.` : `New personal computers get this ${word} too.`}
              </span>
              {!cloudSection && reachesCloud ? (
                <span className="ade-sif-hint">
                  {forCloudChats
                    ? `New Cloud chats start on this ${word}. Change that on this provider's ${BRAND.CLOUD_NAME} tab.`
                    : `${BRAND.CLOUD_NAME} gets it too, but new Cloud chats don't start on it.`}
                </span>
              ) : null}
            </div>
          )
        ) : keys.cloudOnly ? (
          <p className="ade-sif-hint">Saved for {BRAND.CLOUD_NAME} only. Open {BRAND.NAME} on one of your computers to use it there too.</p>
        ) : keys.sharing ? (
          onCloudPage && !existing ? null : (
            <p className="ade-sif-hint">
              {checkingComputers ? "Checking your computers…"
                : where.mode === "only" ? `You keep ${placeName} separate, so the key is saved for it alone.`
                  : `Works on all your computers and ${BRAND.CLOUD_NAME}, also on new ones. ${cloudSection ? "" : forCloudChats
                    ? `New Cloud chats start on it. Change that on this provider's ${BRAND.CLOUD_NAME} tab.`
                    : "New Cloud chats don't start on it."}`}
              {where.mode === "everywhere" && keptSeparate > 0
                ? ` ${keptSeparate === 1 ? "The computer you keep separate doesn't" : `The ${keptSeparate} computers you keep separate don't`} get it.`
                : ""}
            </p>
          )
        ) : (
          <p className="ade-sif-hint">Saved on {placeName} only. To use it on more computers, sign in to {BRAND.NAME} there and install the latest version.</p>
        )}

        {cloudSection ? (
          <section className="ade-pv-keysheet-cloud" data-on={useForCloudChats || undefined}>
            <div className="ade-pv-keysheet-auto" data-blocked={cloudChatsLocked ? "true" : undefined}>
              <CloudLogo size={14} />
              <label className="ade-sif-label" htmlFor={`${id}-cloud-chats`}>
                {provider === "copilot" ? "Use this token for new Cloud chats when no GitHub account is available" : "Use this key for new Cloud chats"}
              </label>
              <SettingsToggle id={`${id}-cloud-chats`} checked={useForCloudChats} disabled={cloudChatsLocked !== null || busy !== null || (rejectedKey && !useForCloudChats)} onChange={setForCloudChats} />
            </div>
            <span className="ade-sif-hint">
              {rejectedKey ? `Automatic use is paused while this ${word} is rejected.`
                : !reachesCloud ? `This ${word} isn't available on Cloud.`
                : <>
                  {useForCloudChats
                    ? provider === "copilot"
                      ? `New chats you start on ${BRAND.CLOUD_NAME} use your GitHub account first, and this token when no GitHub account is available. `
                      : `New chats you start on ${BRAND.CLOUD_NAME} use this key, even when a subscription is signed in. `
                    : provider === "grok"
                      ? "New Cloud chats don't start on this key until you turn this on. "
                      : `Choose this ${word} for individual chats when you need it. `}
                  Existing chats, Scouts, Lead chats and automations keep their own choice.
                </>}
            </span>
            {cloudChatsLocked ? <span className="ade-sif-hint">{cloudChatsLocked}</span> : null}
            <span className="ade-pv-keysheet-bill">
              <Receipt size={13} aria-hidden />{" "}
              {provider === "copilot"
                ? `Chats on this token use your ${spec.billing}.`
                : provider === "grok"
                  ? "This key bills API credit, not the Grok or Grok Build plan."
                  : `Chats on this key are billed per use to your ${spec.billing}.`}
            </span>
          </section>
        ) : null}

        {!onCloudPage || (keys.sharing && reachesComputers) ? (
          <div className="ade-sif-field">
            <div className="ade-pv-keysheet-auto" data-blocked={automaticLocked ? "true" : undefined}>
              <label className="ade-sif-label" htmlFor={`${id}-automatic`}>
                {provider === "copilot"
                  ? (onCloudPage ? "On your computers, use it when no GitHub account is signed in" : "Use this token when no GitHub account is signed in")
                  : (onCloudPage ? "On your computers, use it when no subscription is signed in" : "Use this key when no subscription is signed in")}
              </label>
              <SettingsToggle id={`${id}-automatic`} checked={automatic} disabled={automaticLocked !== null || busy !== null || (rejectedKey && !automatic)} onChange={setAutomatic} />
            </div>
            <span className="ade-sif-hint">
              {rejectedKey ? `Automatic use is paused while this ${word} is rejected.` : provider === "grok"
                ? "Only new Grok Build chats and terminals on your computers are affected."
                : `Only new chats on your computers are affected. You can always choose the ${word} yourself.`}
            </span>
            {automaticLocked ? <span className="ade-sif-hint">{automaticLocked}</span> : null}
          </div>
        ) : null}

        {onCustomEndpoint && !existing ? (
          <button type="button" className="ade-pv-keysheet-link" onClick={onCustomEndpoint}>Use a key with a custom endpoint instead</button>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

const PAGE_PROVIDER: Record<NativeKeyProvider, NativeKeySettingsProvider> = {
  anthropic: "claude",
  openai: "codex",
  "antigravity-gemini": "antigravity",
  copilot: "copilot",
  xai: "grok",
};

export type ProviderApiKeySheetProps = {
  provider: NativeKeyProvider;
  /** While false, nothing is mounted and no key is read. */
  open: boolean;
  /** Close it: Cancel, Escape, and after a save or a delete (then `onSaved` or `onDeleted` runs first). */
  onClose: () => void;
  /** The computer the key is for. Left out: this computer (in DAEX Web, the connected one). */
  pin?: OpenProjectBinding | null;
  /** What the sheet is about, not where a new key goes: `ONLY_CLOUD` without a pin makes DAEX Cloud the target. */
  defaultWhere?: WhereScope;
  /** The saved key as the caller last read it. The sheet reads it again and opens on what it finds. */
  existing?: AccountProviderKeySummary | null;
  /** Opened for a DAEX Cloud chat: show the "Use this key for new Cloud chats" switch, off until the person turns it on. */
  showCloudChats?: boolean;
  /** Open directly on the replacement input when a key is already saved. */
  startReplacing?: boolean;
  /**
   * After an add, a replace or a change: the key as the host saved it. The
   * person may have picked other computers, or turned off automatic use, so
   * check it before you turn a route on:
   * - the target is a computer: `saved.availableHere`; DAEX Cloud: `saved.availableOnCloud`
   * - `keyStartsChats(place, saved)`, or `providerKeyEligible(saved, true)` for a key the person picked
   */
  onSaved?: (saved: AccountProviderKeySummary) => void;
  /** Only a successful test or a replacement clears a failed turn. Changing where the existing key is saved never does. */
  onRepaired?: (keyVersion: string) => void;
  /** After the key was deleted from the account and every computer. */
  onDeleted?: () => void;
};

/** Add or manage a provider's API key from any screen. */
export function ProviderApiKeySheet({ open, ...props }: ProviderApiKeySheetProps) {
  // Another provider or computer is another sheet: nothing typed for one may be saved for the other.
  const target = `${props.provider}:${props.pin?.key ?? ""}`;
  const sameTarget = useSameTarget(target);
  return open ? <OpenSheet key={target} {...props} sameTarget={sameTarget} /> : null;
}

function OpenSheet({ provider, pin = null, defaultWhere, existing = null, startReplacing = false, showCloudChats, sameTarget, onSaved, onRepaired, onDeleted, onClose }: Omit<ProviderApiKeySheetProps, "open"> & { sameTarget: () => boolean }) {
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
  // Once the fields show, a failed refresh stays a message in them: it must not drop what was typed.
  // Another account starts again, with an empty sheet.
  const shown = useRef(false);
  if (keys.loading) shown.current = false;
  // The sheet keeps the state it opens with, so it waits for the first answer.
  if (keys.loading || (own && !remote && !thisComputer.settled)) return <ReadingSheet title={NATIVE_KEYS[page].name} onClose={onClose} />;
  // A chat or sign-in link can open this sheet without the provider page.
  // Never initialize it as a new Cloud key when the account hasn't answered.
  if (!shown.current && keys.error && !keys.saved && !keys.cloudReplacementId && !keys.personalCloudAccess) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title={keys.spec.name} closeLabel="Close API key" width={480}
        actions={[{ label: "Cancel", onClick: onClose, variant: "secondary" }, { label: "Try again", onClick: () => void keys.reload(), variant: "solid" }]}>
        <p className="ade-sif-hint" role="alert">{keys.error}</p>
      </Dialog>
    );
  }
  shown.current = true;
  const placeName = wholeCloud ? BRAND.CLOUD_NAME
    : samePin && !(scope.isThisMachine && isWebClientMode()) ? signInMachineWords(scope.isThisMachine, scope.machineName)
      : remote ? remote.runtimeName || remote.displayName : isWebClientMode() ? "the connected computer" : "this computer";
  return <ApiKeySheetView keys={keys} placeName={placeName} startReplacing={startReplacing} sameTarget={sameTarget} showCloudChats={showCloudChats} onSaved={onSaved} onRepaired={onRepaired} onDeleted={onDeleted} onClose={onClose} />;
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
