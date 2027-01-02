/**
 * An API key in the Accounts box, drawn like an account: the key new chats can
 * use, a key that is on the account but not on this computer yet, and a key
 * the computer's environment supplies.
 */
import { useId, useState, type ReactNode } from "react";
import { Key, Plus, X } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { NoticeBadge } from "../../../ui/notice/NoticeParts";
import type { NoticeTone } from "../../../ui/notice/noticeTones";
import { useIntegrationScopes } from "../../integrations/useIntegrationScopes";
import { AddApiKeySheet, type ApiKeyDraft } from "../keys/AddApiKeySheet";
import { KeyTestStatus, TestConnectionButton, useKeyConnectionTest } from "../keys/KeyConnectionTest";
import { ApiKeySheetView, useSameTarget } from "../keys/ProviderApiKeySheet";
import { endpointHost, providerKeySpec, resolveKeyEnvVar } from "../keys/providerKeySpecs";
import { keyStartsChats, keyWhereLabel, ONLY_CLOUD, rejectionText, sameWhere, savedKeyIsHere, useKeySuggestionDismissed, whereWith, type NativeKeySettingsProvider, type ProviderKeyState } from "../keys/useAccountProviderKeys";
import { providerActionMessage } from "../providerErrorMessage";
import { defaultNeedsConfirm, keyConnectionId } from "./connectionChoices";
import { ConnectionOffNote, ConnectionSwitch } from "./connectionParts";
import type { HarnessConnections } from "./useHarnessConnections";

/**
 * The shared frame of a way to sign in that is not one of the registry's
 * accounts. A row by default: a key has no quota to draw, and beside a tall
 * account card it would only be an empty box. `layout="card"` has room for meters.
 */
export function SignInCard({ layout = "row", name, mask = false, tail, inUse = false, badge, badgeTone = "accent", tags, muted = false, icon, onSelect, selectLabel = "Make default", blockedReason, reasonSaid = false, busy = false, actions, children }: {
  layout?: "row" | "card";
  name: ReactNode;
  /** The name is an email. */
  mask?: boolean;
  tail?: string | null;
  inUse?: boolean;
  /** "Default" when new chats start here. */
  badge?: string | null;
  badgeTone?: NoticeTone;
  tags?: ReactNode;
  muted?: boolean;
  icon?: ReactNode;
  /** The card is a choice: a click anywhere on it, or its button. */
  onSelect?: (() => void) | null;
  selectLabel?: string;
  /** Why it can't be chosen now. The card stays, dimmed. */
  blockedReason?: string | null;
  /** The card's own text says it, so the reason is only for a screen reader and the tooltip. */
  reasonSaid?: boolean;
  busy?: boolean;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const reasonId = useId();
  const choose = onSelect && !blockedReason && !busy ? onSelect : null;
  const tagLine = tags ? <div className="ade-pv-signcard-tags">{tags}</div> : null;
  return (
    <div
      role="group"
      className="ade-pv-signcard"
      data-layout={layout}
      data-in-use={inUse || undefined}
      data-muted={muted || undefined}
      data-blocked={blockedReason ? "true" : undefined}
      data-tone={badge && badgeTone === "warning" ? "warning" : undefined}
      data-choice={choose ? "true" : undefined}
      aria-describedby={blockedReason ? reasonId : undefined}
      title={blockedReason ?? undefined}
      onClick={choose ? (event) => {
        if (!(event.target as HTMLElement).closest("button, input, a, [role='menu']")) choose();
      } : undefined}
    >
      <div className="ade-pv-signcard-head">
        <span className="ade-pv-signcard-id">
          {icon}
          <strong data-ph-mask={mask ? "" : undefined}>{name}</strong>
          {tail ? <code data-ph-mask="" data-streamer-private="">{tail}</code> : null}
          {badge ? <NoticeBadge tone={badgeTone}>{badge}</NoticeBadge> : null}
        </span>
        {layout === "row" ? tagLine : null}
        <span className="ade-pv-signcard-acts">
          {onSelect ? (
            <button type="button" className="kit-btn" data-size="sm" aria-disabled={choose ? undefined : true}
              aria-describedby={blockedReason ? reasonId : undefined} title={blockedReason ?? undefined}
              onClick={() => choose?.()}>
              {busy ? "Switching…" : selectLabel}
            </button>
          ) : null}
          {actions}
        </span>
      </div>
      {layout === "card" ? tagLine : null}
      {children}
      {blockedReason ? <span id={reasonId} className={reasonSaid ? "sr-only" : "ade-pv-signcard-reason"}>{blockedReason}</span> : null}
    </div>
  );
}

/**
 * Opens the key sheet from a header, a card or a sign-in. `placeName`: the
 * place in a sentence. `onSaved`: whether the place has the key now, and
 * whether new chats start on it without a person picking it.
 */
export function useApiKeySheet(keys: ProviderKeyState | null, placeName: string, onSaved?: (here: boolean, automatic: boolean) => void) {
  const [open, setOpen] = useState<{ view: "key" | "replace" | "endpoint"; sameTarget: () => boolean } | null>(null);
  const sameTarget = useSameTarget(`${keys?.provider}:${keys?.pin?.key ?? ""}`);
  if (!keys) return { open: () => undefined, replace: () => undefined, element: null };
  const spec = providerKeySpec(keys.provider);
  // A gateway key belongs to one computer; the account's key has no endpoint.
  const endpoints = spec.endpoint !== null && keys.place.kind !== "cloud";
  const saveEndpointKey = async (draft: ApiKeyDraft) => {
    const envVar = resolveKeyEnvVar(spec, draft.baseUrl);
    await window.ade.apiCredentials.store({
      provider: spec.credentialProvider, label: draft.label, key: draft.key,
      ...(envVar ? { envVar } : {}),
      ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
      ...(draft.models.length ? { models: draft.models } : {}),
      // A gateway's key stays on this computer: it never goes to the account's vault.
      deviceOnly: true,
    }, keys.pin);
    if (!sameTarget()) return;
    await keys.reload();
    if (!sameTarget()) return;
    // New chats never start by themselves on a key with its own endpoint, so nothing switches to it.
    onSaved?.(false, false);
    setOpen(null);
  };
  return {
    open: () => setOpen({ view: "key", sameTarget }),
    /** Opens on the field for a new key. */
    replace: () => setOpen({ view: "replace", sameTarget }),
    element: open?.view === "key" || open?.view === "replace" ? (
      <ApiKeySheetView keys={keys} placeName={placeName} startReplacing={open.view === "replace"} onClose={() => setOpen(null)}
        onSaved={(saved) => onSaved?.(savedKeyIsHere(keys.place, saved), keyStartsChats(keys.place, saved))}
        onDeleted={() => onSaved?.(false, false)}
        onCustomEndpoint={endpoints ? () => setOpen({ view: "endpoint", sameTarget }) : undefined} />
    ) : open?.view === "endpoint" && open.sameTarget() ? ( // What was typed never goes to another computer or account.
      <AddApiKeySheet spec={spec} providerLabel={keys.spec.name.replace(/ API key$/, "")} modelListPin={keys.pin} onSave={saveEndpointKey} onClose={() => setOpen(null)} />
    ) : null,
  };
}

/** "Add API key" in the header. Copilot has it in its "Add account" dialog. Gone once the place has the key (its row has Manage), or while a saved one is offered (`offered`: "Use here"). */
export function AddApiKeyButton({ keys, offered = false, onOpen }: { keys: ProviderKeyState; offered?: boolean; onOpen: () => void }) {
  if (keys.loading || keys.error || keys.saved?.here || offered) return null;
  return (
    <button type="button" className="kit-btn" data-size="sm" onClick={onOpen}>
      <Plus size={11} weight="bold" /> Add API key
    </button>
  );
}

/** The key the place has: whether new chats use it, where else it is, and Manage. A key the provider refused is never the one in use. */
export function ApiKeyAccountCard({ keys, connections, inUse, blockedReason = null, busy = false, onSelect, onManage, onReplace, note }: {
  keys: ProviderKeyState;
  connections?: HarnessConnections;
  inUse: boolean;
  blockedReason?: string | null;
  busy?: boolean;
  /** Null where there is nothing to choose: the key is in use, or on DAEX Cloud, where Manage has the setting. */
  onSelect: (() => void) | null;
  onManage: () => void;
  onReplace: () => void;
  note?: string;
}) {
  const { machines } = useIntegrationScopes({ enabled: keys.saved?.where != null });
  const test = useKeyConnectionTest(keys);
  const { saved, place } = keys;
  // The GitHub token belongs to Copilot sign-in, separate from its billable API keys.
  // Grok Build uses its xAI key directly rather than through harness connections.
  const copilot = keys.provider === "copilot";
  const grok = keys.provider === "grok";
  const standalone = copilot || grok;
  if (!saved?.here || (!standalone && !connections)) return null;
  const rejected = saved.rejectedAt !== null;
  const id = keyConnectionId(keys.spec.store);
  const on = standalone || !!connections?.enabled(id);
  const chosen = inUse && !rejected;
  const onCloud = place.kind !== "computer";
  // On DAEX Cloud the key's own setting is the consent, and it has its own version check.
  const savedDefault = standalone ? null : connections?.savedDefault;
  const unconfirmed = !onCloud && chosen && savedDefault?.id === id && defaultNeedsConfirm(savedDefault, keys.storedKeyVersion);
  const conflict = !onCloud && chosen && !!savedDefault && savedDefault.id !== id;
  const active = chosen && on && !unconfirmed && !conflict;
  const confirm = (unconfirmed || conflict) && on && !!keys.storedKeyVersion;
  const select = onCloud || standalone ? null : confirm && connections ? () => void connections.makeDefault({
    source: keys.spec.store, id, keyVersion: keys.storedKeyVersion!,
  }) : chosen ? null : onSelect;
  const manual = !standalone && !onCloud && !rejected && !chosen && on && !saved.useWhenSignedOut && !saved.endpoint;
  const line = copilot ? ((onCloud ? saved.useForCloudChats : saved.useWhenSignedOut) ? note ?? "Uses your Copilot plan" : "Used only when you choose it")
    : grok ? (onCloud
      ? (chosen ? "Bills xAI API credit" : "New Cloud chats don't start on it")
      : (saved.useWhenSignedOut ? note ?? "Bills xAI API credit" : "Automatic use is off"))
    : manual ? "Used only when you choose it"
    : !onCloud ? note ?? "Billed per use"
      : chosen ? `Billed per use to your ${keys.spec.billing}` : "New Cloud chats don't start on it";
  return (
    <SignInCard
      name={saved.label}
      tail={saved.maskedTail}
      icon={<Key size={14} aria-hidden />}
      inUse={active}
      muted={!on}
      badge={rejected ? (copilot ? "Token rejected" : "Key rejected")
        : copilot ? (active ? "New chats" : null)
        : grok ? (onCloud ? (active ? "New Cloud chats" : "Available") : (saved.useWhenSignedOut ? "When signed out" : "Off"))
        : active ? (onCloud ? "New Cloud chats" : "Default") : chosen ? (on ? "Confirm default" : "Default is off") : manual ? "Manual only" : onCloud && on ? "Available" : null}
      badgeTone={rejected || (chosen && !active) ? "warning" : active ? "accent" : "neutral"}
      busy={busy || connections?.saving}
      selectLabel={confirm ? "Confirm default" : "Make default"}
      onSelect={select}
      blockedReason={!select ? null
        : rejected ? "Test or replace this key before you use it for new chats."
          : saved.endpoint ? "A key with its own endpoint can't be the one new chats use."
            : connections?.signedIn && !keys.storedKeyVersion ? "Update DAEX and save the key again to confirm its version."
            : confirm && connections?.lockedReason ? connections.lockedReason
            : !on ? "Turn it on to make it the default." : blockedReason}
      reasonSaid={rejected || !on}
      tags={(
        <>
          {/* A key for every computer is the normal case. Only a limit is worth a tag. */}
          {saved.where?.mode === "everywhere" || (onCloud && saved.where && sameWhere(saved.where, ONLY_CLOUD)) ? null : (
            <span className="kit-tag" data-ph-mask="">{saved.where ? keyWhereLabel(saved.where, machines) : onCloud ? "Only this cloud computer" : "Only this computer"}</span>
          )}
          {saved.endpoint ? <span className="kit-tag">{endpointHost(saved.endpoint)}</span> : null}
          {rejected ? null : <span className="ade-pv-signcard-note">{line}</span>}
          {saved.otherKeyWhere ? <span className="ade-pv-signcard-note">Your account has a different key.</span> : null}
        </>
      )}
      actions={(
        <>
          {!standalone && connections ? <ConnectionSwitch connections={connections} id={id} name={saved.label} /> : null}
          <button type="button" className="kit-btn" data-size="sm" aria-label={`Manage ${saved.label}`} onClick={onManage}>Manage</button>
        </>
      )}
    >
      {on || !connections ? null : <ConnectionOffNote connections={connections} id={id} />}
      {rejected ? (
        <div className="ade-pv-signcard-rejected">
          {test.result ? null : <span className="ade-pv-signcard-note">{rejectionText(saved.rejectedReason, copilot)} New chats can't use it until a test passes or you replace it.</span>}
          <TestConnectionButton test={test} blockedReason={saved.testable ? null : "Only a computer that uses this key can test it."} />
          <button type="button" className="kit-btn" data-size="sm" onClick={onReplace}>{copilot ? "Replace token" : "Replace key"}</button>
        </div>
      ) : null}
      <KeyTestStatus result={test.result} />
    </SignInCard>
  );
}

/** Whether a place offers the account's key: it doesn't have it, and nobody hid the offer. `placeId`: a machine id, or the cloud. */
export function useKeySuggestion(keys: ProviderKeyState | null, provider: NativeKeySettingsProvider, placeId: string) {
  const { dismissed, dismiss } = useKeySuggestionDismissed(provider, placeId);
  const saved = keys?.saved;
  return { shown: Boolean(saved && !saved.here && saved.where) && !dismissed && keys?.place.kind !== "cloud-computer", dismiss };
}

/** A key on the account that this place does not have: one click adds the place, × hides the offer here. */
export function ApiKeySuggestionCard({ keys, onDismiss, placeName, onManage, onAdded }: {
  keys: ProviderKeyState;
  onDismiss: () => void;
  placeName: string;
  onManage: () => void;
  onAdded?: () => void;
}) {
  const { machines } = useIntegrationScopes({ enabled: keys.saved?.where != null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sameTarget = useSameTarget(`${keys.provider}:${keys.place.kind === "cloud" ? "cloud" : keys.pin?.key ?? ""}`);
  const { saved, place } = keys;
  if (!saved?.where) return null;
  const rejected = saved.rejectedAt !== null;
  // "All computers" never reaches a computer that is kept separate; the list has to name it.
  const byNameOnly = saved.where.mode !== "only" && machines.some((entry) => entry.key === place.whereKey && entry.keptSeparate);
  const addHere = async () => {
    // With no name for this computer yet, the list of computers is the way to add it.
    if (!place.whereKey) return onManage();
    setBusy(true);
    setError(null);
    try {
      await keys.setWhere(whereWith(saved.where!, place.whereKey), place.kind === "computer" ? {} : { useForCloudChats: false });
      if (sameTarget()) onAdded?.();
    } catch (err) {
      if (sameTarget()) setError(providerActionMessage(err, `The key could not be added to ${placeName}.`));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SignInCard
      muted
      name={saved.label}
      tail={saved.maskedTail}
      icon={<Key size={14} aria-hidden />}
      badge={rejected ? (keys.provider === "copilot" ? "Token rejected" : "Key rejected") : null}
      badgeTone="warning"
      tags={<span className="ade-pv-signcard-note" data-ph-mask="">Saved for: {keyWhereLabel(saved.where, machines)}</span>}
      actions={(
        <>
          {byNameOnly || rejected
            ? <button type="button" className="kit-btn" data-size="sm" onClick={onManage}>Manage</button>
            : <button type="button" className="kit-btn" data-size="sm" disabled={busy} onClick={() => void addHere()}>{busy ? "Adding…" : "Use here"}</button>}
          <button type="button" className="kit-icon-btn" aria-label={`Hide ${saved.label} on ${placeName}`} title="Hide" onClick={onDismiss}><X size={12} weight="bold" /></button>
        </>
      )}
    >
      {rejected ? <span className="ade-pv-signcard-note">{rejectionText(saved.rejectedReason, keys.provider === "copilot")} Replace it before you use it here.</span> : byNameOnly ? <span className="ade-pv-signcard-note">{`You keep ${placeName} separate. To use the key here, set it to Only and pick this computer.`}</span> : null}
      {error ? <Banner layout="inline" model={{ id: "provider-key-use-here", tone: "error", title: error }} /> : null}
    </SignInCard>
  );
}

/** A key or token the computer's environment supplies. DAEX shows it and can't change it. */
export function EnvironmentKeyCard({ name, envVar, tail, inUse, off = false, control, note, detectedOnCloud = false, fromAccount = false, onSelect = null, blockedReason = null }: {
  name: string;
  envVar?: string | null;
  tail?: string | null;
  inUse: boolean;
  /** A key seen on a Cloud computer cannot be selected as a provider account. */
  detectedOnCloud?: boolean;
  /** A setup token saved on the DAEX account, for every Cloud computer. */
  fromAccount?: boolean;
  /** Turned off for new chats. `control` is its switch, `note` what off means. */
  off?: boolean;
  control?: ReactNode;
  note?: ReactNode;
  onSelect?: (() => void) | null;
  blockedReason?: string | null;
}) {
  const chosen = inUse && !detectedOnCloud;
  return (
    <SignInCard name={name} tail={tail} icon={<Key size={14} aria-hidden />} inUse={chosen && !off} muted={off}
      badge={chosen ? (off ? "Default is off" : "Default") : null} badgeTone={off ? "warning" : "accent"}
      onSelect={chosen || detectedOnCloud ? null : onSelect}
      blockedReason={chosen || detectedOnCloud ? null : off ? "Turn it on to make it the default." : blockedReason} reasonSaid={off}
      actions={control}
      tags={(
        <>
          <span className="kit-tag">{fromAccount ? "All Cloud computers" : detectedOnCloud ? "Detected on this computer" : `Set outside ${BRAND.NAME}`}</span>
          {envVar ? <code className="ade-pv-signcard-note">{envVar}</code> : null}
          {detectedOnCloud ? <span className="ade-pv-signcard-note">To use a key by default for new chats, enable it under {BRAND.CLOUD_NAME} API key.</span> : null}
        </>
      )}
    >
      {off ? note : null}
    </SignInCard>
  );
}

/** Another key this computer holds: one with its own endpoint, or a second key from an earlier version. */
export function ExtraKeyCards({ keys, connections, placeName, onChanged }: { keys: ProviderKeyState; connections?: HarnessConnections; placeName: string; onChanged?: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const standalone = keys.provider === "copilot" || keys.provider === "grok";
  if (!standalone && !connections) return null;
  return (
    <>
      {keys.extra.map((entry) => {
        const id = keyConnectionId(keys.spec.store, entry.credentialId);
        const on = standalone || !!connections?.enabled(id);
        return (
        <SignInCard key={entry.credentialId} name={entry.label} tail={entry.maskedTail} icon={<Key size={14} aria-hidden />} muted={!on}
          badge={entry.rejectedAt ? "Key rejected" : null} badgeTone="warning"
          tags={(
            <>
              <span className="kit-tag">Extra key</span>
              {entry.baseUrl ? <span className="kit-tag">{endpointHost(entry.baseUrl)}</span> : null}
            </>
          )}
          actions={(
            <>
            {!standalone && connections ? <ConnectionSwitch connections={connections} id={id} name={entry.label} /> : null}
            <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" data-tone="crit" aria-label={`Delete ${entry.label}`}
              onClick={() => void confirmDialog({
                title: "Delete this key?",
                message: `${entry.label} is deleted from ${placeName}. Chats that use it stop until you choose another account or key.`,
                confirmLabel: "Delete key",
                destructive: true,
              }).then(async (ok) => {
                if (!ok) return;
                setError(null);
                await keys.removeExtra(entry);
                onChanged?.();
              }).catch((err: unknown) => setError(providerActionMessage(err, "That key could not be deleted.")))}>
              Delete
            </button>
            </>
          )}
        >
          {on || !connections ? null : <ConnectionOffNote connections={connections} id={id} />}
        </SignInCard>
        );
      })}
      {error ? <Banner layout="inline" model={{ id: "provider-extra-key-error", tone: "error", title: error }} /> : null}
    </>
  );
}
