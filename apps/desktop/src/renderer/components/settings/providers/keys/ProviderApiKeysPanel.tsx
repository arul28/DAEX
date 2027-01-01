/**
 * Settings → Agents & Models → <provider> → API keys.
 *
 * Every provider whose harness can run on a key gets this panel, and it is the
 * only place those keys are visible: what each one is, which variable it is
 * exported as, where it came from, and — for the ones ADE actually holds — how
 * to replace or delete it.
 *
 * Two rules the old single-key field broke. A key ADE did not write is shown
 * but never offered a Delete, because deleting it is not something ADE can do:
 * an environment variable is cleared where it was set. And Verify is offered
 * only where a probe exists — a button that always answers "this provider does
 * not support verification" teaches people to stop pressing buttons.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "@phosphor-icons/react";
import { COLORS, MONO_FONT, SANS_FONT, outlineButton } from "../../../lanes/laneDesignTokens";
import { ProviderPanel } from "../../providerSectionPrimitives";
import { confirmDialog } from "../../../ui/dialog";
import { Banner } from "../../../ui/notice/Banner";
import { ProviderErrorRow, SourceBadge } from "../providerUi";
import {
  DEFAULT_API_CREDENTIAL_ID,
  nativeKeyProvider,
  type ApiCredentialSummary,
} from "../../../../../shared/types/apiCredentials";
import { useThisMachineKeyRead } from "../../../../state/accountProjectListStore";
import {
  AddApiKeyButton,
  ApiKeyAccountCard,
  ApiKeySuggestionCard,
  EnvironmentKeyCard,
  ExtraKeyCards,
  useApiKeySheet,
  useKeySuggestion,
} from "../accounts/ApiKeyAccountCard";
import { signInMachineWords } from "../signInSheetParts";
import {
  CLOUD_COMPUTER_PLACE,
  useAccountProviderKeys,
  useKeyPlace,
  type KeyPlace,
} from "./useAccountProviderKeys";
import type { SettingsProviderId } from "../types";
import { AddApiKeySheet, type ApiKeyDraft } from "./AddApiKeySheet";
import { useApiCredentials } from "./useApiCredentials";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import {
  endpointHost,
  providerKeySpec,
  resolveKeyEnvVar,
  type ProviderKeySpec,
} from "./providerKeySpecs";
import { providerActionMessage } from "../providerErrorMessage";
import { accountKeyNameOf, useAccountProviderKeyNames } from "./useAccountProviderKeyNames";
import { BRAND } from "../../../../../shared/brand";

export type ProviderApiKeysPanelProps = {
  provider: SettingsProviderId;
  providerLabel: string;
  /**
   * Extra store ids whose keys belong on this page — OpenCode's custom provider
   * blocks, each of which files its key under its own provider id.
   */
  additionalProviders?: readonly string[];
  /** Run after a successful write, for a page that mirrors the key elsewhere. */
  onAfterSave?: (draft: ApiKeyDraft) => Promise<void>;
  /** Run after a successful delete, for the same reason. */
  onAfterRemove?: (credential: ApiCredentialSummary) => Promise<void>;
  /** Run after an account-backed native key (such as xAI for Grok Build) is saved, updated, or deleted. */
  onAccountKeyChanged?: () => void;
};

const READ_ONLY_LINE = `Managed outside ${BRAND.NAME} — clear the env/config value to remove.`;
const COMPUTER_ONLY_HINT = `Your ${BRAND.NAME} account doesn't hold this key, so other computers and ${BRAND.CLOUD_NAME} can't use it. Save it again while signed in to keep it in your account.`;

function KeyRow({
  credential,
  spec,
  verifyState,
  computerOnly,
  computerOnlyLabel,
  onReplace,
  onDelete,
  onVerify,
}: {
  credential: ApiCredentialSummary;
  spec: ProviderKeySpec;
  verifyState: { busy: boolean; message: string | null; ok: boolean | null };
  /** A stored key your ADE account does not hold: only this computer has it. */
  computerOnly: boolean;
  /** "This computer only" here, "That computer only" for another machine's settings. */
  computerOnlyLabel: string;
  onReplace: () => void;
  onDelete: () => void;
  onVerify: () => void;
}) {
  const envVar = credential.envVar ?? resolveKeyEnvVar(spec, credential.baseUrl);
  const host = endpointHost(credential.baseUrl);
  const editable = credential.source === "store";
  // Only the default slot is reachable from the verification path — it reads
  // one key per provider — so a second key gets no button rather than a button
  // that would verify a different key than the row it sits on.
  const canVerify = spec.verifiable && editable && credential.credentialId === DEFAULT_API_CREDENTIAL_ID;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 4,
        padding: "8px 0",
        borderTop: `1px solid ${COLORS.borderMuted}`,
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
        <span style={{ fontSize: 11, fontFamily: SANS_FONT, fontWeight: 600, color: COLORS.textPrimary }}>
          {credential.label}
        </span>
        {envVar ? (
          <code style={{ fontSize: 10, fontFamily: MONO_FONT, color: COLORS.textSecondary }}>{envVar}</code>
        ) : null}
        {credential.maskedTail ? (
          <code data-ph-mask="" data-streamer-private="" style={{ fontSize: 10, fontFamily: MONO_FONT, color: COLORS.textDim, marginLeft: "auto" }}>
            {credential.maskedTail}
          </code>
        ) : null}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
        <SourceBadge source={credential.source} />
        {computerOnly ? (
          <span
            title={COMPUTER_ONLY_HINT}
            data-testid="api-key-computer-only"
            style={{
              display: "inline-flex",
              alignItems: "center",
              padding: "2px 8px",
              fontSize: 10,
              fontWeight: 600,
              fontFamily: SANS_FONT,
              color: COLORS.textSecondary,
              border: `1px solid ${COLORS.borderMuted}`,
            }}
          >
            {computerOnlyLabel}
          </span>
        ) : null}
        {host ? (
          <span style={{ fontSize: 10, fontFamily: MONO_FONT, color: COLORS.textMuted }}>{host}</span>
        ) : null}
        {credential.models?.length ? (
          <span style={{ fontSize: 10, fontFamily: SANS_FONT, color: COLORS.textMuted }}>
            {credential.models.length} model{credential.models.length === 1 ? "" : "s"}
          </span>
        ) : null}
        {credential.source === "store" ? null : (
          <span style={{ fontSize: 10, fontFamily: SANS_FONT, color: COLORS.textMuted }}>{READ_ONLY_LINE}</span>
        )}

        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
          {canVerify ? (
            <button
              type="button"
              style={outlineButton({ height: 24, padding: "0 8px", fontSize: 12 })}
              disabled={verifyState.busy}
              onClick={onVerify}
            >
              {verifyState.busy ? "Verifying…" : "Verify"}
            </button>
          ) : null}
          {editable ? (
            <>
              <button
                type="button"
                style={outlineButton({ height: 24, padding: "0 8px", fontSize: 12 })}
                onClick={onReplace}
              >
                Replace
              </button>
              <button
                type="button"
                style={outlineButton({ height: 24, padding: "0 8px", fontSize: 12, color: COLORS.danger })}
                onClick={onDelete}
              >
                Delete
              </button>
            </>
          ) : null}
        </div>
      </div>

      {verifyState.message ? (
        <div
          role="status"
          style={{
            fontSize: 10,
            fontFamily: SANS_FONT,
            color: verifyState.ok ? COLORS.success : COLORS.danger,
            overflowWrap: "anywhere",
          }}
        >
          {verifyState.message}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Account-backed xAI API key card for Grok Build on a computer's Settings page:
 * shows the saved key, its computer scope, rejection/test/replace controls,
 * cross-computer suggestion ("Use here"), environment key fallback, and opens
 * the full account API key sheet (`ProviderApiKeySheet`).
 */
function GrokAccountApiKeyPanel({ onChanged }: { onChanged?: () => void }) {
  const { pin, isThisMachine, machineName, machineId, isCloudComputer } = useSettingsMachineScope();
  const pagePlace = useKeyPlace();
  const thisKey = useThisMachineKeyRead(isThisMachine && !isCloudComputer && !pagePlace.whereKey).machineKey;
  const place = useMemo<KeyPlace>(
    () => (isCloudComputer
      ? CLOUD_COMPUTER_PLACE
      : { kind: "computer", whereKey: pagePlace.whereKey ?? (isThisMachine ? thisKey : null) }),
    [isCloudComputer, isThisMachine, pagePlace.whereKey, thisKey],
  );
  const keys = useAccountProviderKeys({ provider: "grok", pin, place });
  const where = signInMachineWords(isThisMachine, machineName);
  const sheet = useApiKeySheet(keys, where, () => onChanged?.());
  const suggestion = useKeySuggestion(keys, "grok", machineId);
  const envKey = keys.environment[0] ?? null;
  const active = Boolean(
    keys.saved?.here
      && !keys.saved.rejectedAt
      && (isCloudComputer ? keys.saved.useForCloudChats : keys.saved.useWhenSignedOut),
  );

  return (
    <ProviderPanel
      title={keys.spec.name}
      bodyStyle={{ gap: 10 }}
      actions={isCloudComputer ? null : <AddApiKeyButton keys={keys} offered={suggestion.shown} onOpen={sheet.open} />}
    >
      {keys.error ? (
        <Banner layout="inline" model={{
          id: "grok-key-read",
          tone: "warning",
          title: keys.error,
          actions: [
            keys.cloudReplacementId || keys.personalCloudAccess
              ? { label: "Cloud key settings", variant: "secondary", onClick: sheet.replace }
              : { label: "Try again", variant: "secondary", onClick: () => void keys.reload() },
          ],
        }} />
      ) : null}
      {(keys.saved?.here || (!keys.loading && envKey) || keys.extra.length > 0 || suggestion.shown) ? (
        <div className="ade-pv-signcards">
          <ApiKeyAccountCard
            keys={keys}
            inUse={active}
            onSelect={null}
            onManage={sheet.open}
            onReplace={sheet.replace}
          />
          {!keys.saved?.here && !keys.loading && envKey ? (
            <EnvironmentKeyCard
              name={keys.spec.name}
              envVar={envKey.envVar ?? (isCloudComputer ? null : "XAI_API_KEY")}
              tail={envKey.maskedTail ?? null}
              inUse={!isCloudComputer}
              detectedOnCloud={isCloudComputer}
            />
          ) : null}
          <ExtraKeyCards keys={keys} placeName={where} onChanged={onChanged} />
          {suggestion.shown ? (
            <ApiKeySuggestionCard
              keys={keys}
              onDismiss={suggestion.dismiss}
              placeName={where}
              onManage={sheet.open}
              onAdded={onChanged}
            />
          ) : null}
        </div>
      ) : null}
      {keys.loading ? (
        <p className="ade-pv-signcard-note" role="status">Checking for a saved key…</p>
      ) : !keys.error && !keys.saved?.here && !envKey && !suggestion.shown ? (
        <p className="ade-pv-signcard-note">
          {isCloudComputer
            ? `Manage your ${keys.spec.name} for all cloud computers under ${BRAND.CLOUD_NAME}.`
            : `Add an ${keys.spec.name} to run Grok Build chats and terminals when signed out. Bills your ${keys.spec.billing}.`}
        </p>
      ) : null}
      {sheet.element}
    </ProviderPanel>
  );
}

export function ProviderApiKeysPanel(props: ProviderApiKeysPanelProps) {
  if (nativeKeyProvider(props.provider) === "xai") {
    return <GrokAccountApiKeyPanel onChanged={props.onAccountKeyChanged} />;
  }
  return <LegacyProviderApiKeysPanel {...props} />;
}

function LegacyProviderApiKeysPanel({
  provider,
  providerLabel,
  additionalProviders,
  onAfterSave,
  onAfterRemove,
}: ProviderApiKeysPanelProps) {
  // Runtime-backed key calls (legacy default slot, verify) go to the page's machine.
  const { pin, isThisMachine } = useSettingsMachineScope();
  const spec = providerKeySpec(provider);
  const extraKey = (additionalProviders ?? []).join(",");
  const providers = useMemo(
    () => [spec.credentialProvider, ...extraKey.split(",").filter(Boolean)],
    [extraKey, spec.credentialProvider],
  );
  const { credentials, loading, bridgeMissing, error, reload, store, remove } = useApiCredentials(providers);
  // Which stored keys the account holds too: a save or a delete changes it.
  const accountKeys = useAccountProviderKeyNames();
  const refreshAccountKeys = accountKeys.refresh;
  const [sheet, setSheet] = useState<{ existing: ApiCredentialSummary | null } | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [verify, setVerify] = useState<Record<string, { busy: boolean; message: string | null; ok: boolean | null }>>({});
  const verifySeqRef = useRef<Record<string, number>>({});
  const prevCredentialFingerprintsRef = useRef<Map<string, string>>(new Map());

  const clearVerify = useCallback((...ids: string[]) => {
    const unique = ids.filter(Boolean);
    if (unique.length === 0) return;
    for (const id of unique) {
      verifySeqRef.current[id] = (verifySeqRef.current[id] ?? 0) + 1;
    }
    setVerify((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of unique) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  useEffect(() => {
    const nextMap = new Map<string, string>();
    for (const credential of credentials) {
      const id = `${credential.provider}#${credential.credentialId}`;
      const fingerprint = [
        credential.source,
        credential.maskedTail ?? "",
        credential.updatedAt ?? "",
        credential.baseUrl ?? "",
        credential.label,
      ].join("|");
      nextMap.set(id, fingerprint);
    }
    const prevMap = prevCredentialFingerprintsRef.current;
    const staleIds: string[] = [];
    for (const [id, prevFingerprint] of prevMap) {
      if (nextMap.get(id) !== prevFingerprint) staleIds.push(id);
    }
    for (const id of nextMap.keys()) {
      if (!prevMap.has(id)) staleIds.push(id);
    }
    prevCredentialFingerprintsRef.current = nextMap;
    if (staleIds.length > 0) clearVerify(...staleIds);
  }, [clearVerify, credentials]);

  const hasDefaultStoreRow = credentials.some(
    (row) => row.source === "store"
      && row.provider === spec.credentialProvider
      && row.credentialId === DEFAULT_API_CREDENTIAL_ID,
  );

  const persist = useCallback(async (draft: ApiKeyDraft) => {
    const writeProvider = spec.providerId ? draft.providerId : spec.credentialProvider;
    const existing = sheet?.existing ?? null;
    // The first key a provider holds claims the default slot, because that is
    // the slot every single-key consumer in the app already reads. OpenCode's
    // per-provider blocks are the same story one level down: one key per
    // provider id.
    const credentialId = existing?.credentialId
      ?? (spec.providerId || !hasDefaultStoreRow ? DEFAULT_API_CREDENTIAL_ID : undefined);

    if (spec.legacyDefaultSlot) {
      // Cursor's SDK signs in from the legacy single slot, and writing anywhere
      // else leaves it signed out while this panel claims a key is saved.
      await window.ade.ai.storeApiKey(spec.credentialProvider, draft.key, pin);
    } else {
      await store({
        provider: writeProvider,
        ...(credentialId ? { credentialId } : {}),
        label: draft.label,
        key: draft.key,
        ...(resolveKeyEnvVar(spec, draft.baseUrl) ? { envVar: resolveKeyEnvVar(spec, draft.baseUrl)! } : {}),
        ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
        ...(draft.protocol ? { protocol: draft.protocol } : {}),
        ...(draft.models.length ? { models: draft.models } : {}),
      });
    }
    clearVerify(
      `${writeProvider}#${credentialId ?? DEFAULT_API_CREDENTIAL_ID}`,
      ...(existing ? [`${existing.provider}#${existing.credentialId}`] : []),
    );
    await onAfterSave?.(draft);
    await reload();
    refreshAccountKeys();
    setSheet(null);
    setWriteError(null);
  }, [clearVerify, hasDefaultStoreRow, onAfterSave, pin, refreshAccountKeys, reload, sheet, spec, store]);

  const onDelete = useCallback(async (credential: ApiCredentialSummary) => {
    const ok = await confirmDialog({
      title: "Delete this key?",
      message: `${credential.label} is removed from this machine. Chats already using it stop working until another key is added.`,
      confirmLabel: "Delete key",
      destructive: true,
    });
    if (!ok) return;
    try {
      if (spec.legacyDefaultSlot && credential.credentialId === DEFAULT_API_CREDENTIAL_ID) {
        await window.ade.ai.deleteApiKey(credential.provider, pin);
      } else {
        await remove(credential.provider, credential.credentialId);
      }
      clearVerify(`${credential.provider}#${credential.credentialId}`);
      await onAfterRemove?.(credential);
      await reload();
      refreshAccountKeys();
      setWriteError(null);
    } catch (err) {
      setWriteError(providerActionMessage(err, "That key change did not go through."));
    }
  }, [clearVerify, onAfterRemove, pin, refreshAccountKeys, reload, remove, spec.legacyDefaultSlot]);

  const onVerify = useCallback(async (credential: ApiCredentialSummary) => {
    const id = `${credential.provider}#${credential.credentialId}`;
    const seq = (verifySeqRef.current[id] ?? 0) + 1;
    verifySeqRef.current[id] = seq;
    setVerify((prev) => ({ ...prev, [id]: { busy: true, message: null, ok: null } }));
    try {
      const result = await window.ade.ai.verifyApiKey(credential.provider, pin);
      if (verifySeqRef.current[id] !== seq) return;
      setVerify((prev) => ({ ...prev, [id]: { busy: false, message: result.message, ok: result.ok } }));
    } catch (err) {
      if (verifySeqRef.current[id] !== seq) return;
      setVerify((prev) => ({
        ...prev,
        [id]: { busy: false, message: providerActionMessage(err, "This key could not be checked."), ok: false },
      }));
    }
  }, [pin]);

  if (bridgeMissing) return null;

  return (
    <>
    <ProviderPanel
      title="API keys"
      count={credentials.length}
      // Nothing saved is nothing to read: fold to the header until a key exists.
      autoCollapsed={!loading && credentials.length === 0 && !error && !writeError}
      summary="None saved"
      actions={
        <button
          type="button"
          aria-label={`Add a ${providerLabel} API key`}
          style={outlineButton({ height: 26, padding: "0 9px", fontSize: 12 })}
          onClick={() => {
            setWriteError(null);
            setSheet({ existing: null });
          }}
        >
          <Plus size={11} weight="bold" /> Add key
        </button>
      }
    >
      {error ? <ProviderErrorRow message={error} /> : null}
      {writeError ? <ProviderErrorRow message={writeError} /> : null}

      {credentials.length === 0 ? (
        <div style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
          {loading ? "Checking…" : `No API key saved for ${providerLabel}.`}
        </div>
      ) : (
        credentials.map((credential) => (
          <KeyRow
            key={`${credential.provider}#${credential.credentialId}`}
            credential={credential}
            spec={spec}
            verifyState={
              verify[`${credential.provider}#${credential.credentialId}`]
              ?? { busy: false, message: null, ok: null }
            }
            computerOnly={credential.source === "store"
              && accountKeys.names != null
              && !accountKeys.names.has(accountKeyNameOf(credential))}
            computerOnlyLabel={isThisMachine ? "This computer only" : "That computer only"}
            onReplace={() => {
              setWriteError(null);
              setSheet({ existing: credential });
            }}
            onDelete={() => void onDelete(credential)}
            onVerify={() => void onVerify(credential)}
          />
        ))
      )}
    </ProviderPanel>
    {/* Outside the panel: a folded panel must still open its own sheet. */}
    {sheet ? (
      <AddApiKeySheet
        spec={spec}
        providerLabel={providerLabel}
        existing={sheet.existing}
        modelListPin={pin}
        onSave={persist}
        onClose={() => setSheet(null)}
      />
    ) : null}
    </>
  );
}
