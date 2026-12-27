import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AccountCloudLaunchesBridge,
  CloudAccountSignIn,
  CloudAccountSignIns,
  CloudCatalogProvider,
} from "../../../../../shared/accountCloudLaunches";
import { useCloudModelCatalog } from "../../../../state/cloudModelCatalog";
import { openExternalUrl } from "../../../../lib/openExternal";
import { extractError } from "../../../../lib/format";
import { Banner } from "../../../ui/notice";
import { Dialog, confirmDialog } from "../../../ui/dialog";
import { availableProviderDescriptors } from "../descriptors";
import { providerBrand } from "../providerBrand";
import { NOT_SIGNED_IN_LABEL, SIGNED_IN_LABEL, UNKNOWN_LABEL } from "../providerSignInView";
import { ProviderTileView } from "../ProviderTileView";
import { BRAND } from "../../../../../shared/brand";
import "../../ProvidersSection.css";

/** The list, plus which providers' own sign-ins the account carries to ADE Cloud. */
type AccountSignIns = Awaited<ReturnType<AccountCloudLaunchesBridge["signIns"]>>;

/**
 * Settings › Providers in ADE Web when no computer answers for it: no computer
 * of the person's own is on, or no project is open. The same tiles as the
 * Providers page of a computer, filled from the account server
 * (`GET /cloud/models`, `GET /cloud/sign-ins`). API keys save to the account
 * vault (`PUT /cloud/sign-ins/:id`) and every later cloud computer reads them.
 * A provider that signs in on the computer does that at the first chat (the
 * setup card); one that signs in only in ADE desktop says so.
 */
export function AccountCloudProvidersPanel() {
  const { catalog, error: catalogError, loading, retry } = useCloudModelCatalog(true);
  const [signIns, setSignIns] = useState<AccountSignIns | null>(null);
  const [signInsError, setSignInsError] = useState<string | null>(null);
  // A change that settles makes reads still out stale: their list predates it.
  const readGeneration = useRef(0);
  const reload = useCallback(() => {
    const api = window.ade?.cloudLaunches;
    if (!api) return;
    const generation = readGeneration.current;
    setSignInsError(null);
    void api.signIns().then(
      (list) => { if (generation === readGeneration.current) setSignIns(list); },
      (error: unknown) => { if (generation === readGeneration.current) setSignInsError(extractError(error)); },
    );
  }, []);
  useEffect(() => reload(), [reload]);
  // Each answer is the whole list as the server had it then, and two rows can
  // save at once: answers can arrive out of order. One change alone applies its
  // answer; when changes overlapped, the list is read again after the last one.
  const changesInFlight = useRef(0);
  const changesOverlapped = useRef(false);
  const beginChange = useCallback(() => {
    changesInFlight.current += 1;
    if (changesInFlight.current > 1) changesOverlapped.current = true;
    let settled = false;
    return (next: CloudAccountSignIns | null) => {
      if (settled) return;
      settled = true;
      readGeneration.current += 1;
      changesInFlight.current -= 1;
      if (changesInFlight.current > 0) return;
      // Overlapped, or this change failed (its list is unknown): read the list again.
      if (changesOverlapped.current || !next) {
        changesOverlapped.current = false;
        reload();
      } else if (next) {
        // A change answers with the keys alone: the carried sign-ins stay as last read.
        setSignIns((last) => ({ ...last, ...next }));
      }
    };
  }, [reload]);

  const [editing, setEditing] = useState<string | null>(null);
  const signInFor = (provider: string): CloudAccountSignIn | null =>
    signIns?.signIns.find((entry) => entry.providers.includes(provider)) ?? null;
  const carried = (provider: string): boolean => {
    if (signIns?.carried?.[provider] !== true) return false;
    const on = signIns.carriedOn;
    return !on || (on.enabled && on.providers[provider] === true);
  };
  const tiles = availableProviderDescriptors().flatMap((descriptor) => {
    const provider = catalog?.providers.find((entry) => entry.provider === descriptor.id);
    if (!provider) return [];
    const signIn = signInFor(provider.provider);
    return [{ descriptor, signIn, tile: accountTile(provider, { signIn, carried: carried(provider.provider), read: signIns !== null, vaultUnknown: signIns?.unknown === true }) }];
  });
  const edited = tiles.find(({ descriptor }) => descriptor.id === editing);

  return (
    <div className="ade-pv-page">
      <section className="ade-pvl" id="ai-providers" data-settings-anchor="ai-providers" data-place="ade-cloud">
        <header className="ade-pvl-head">
          <span className="ade-pvl-summary">
            Pick any of these when you start a chat. {BRAND.NAME} asks you to sign in the first time.
          </span>
        </header>
        {catalogError ? (
          <Banner
            layout="inline"
            model={{
              id: "account-cloud-providers-models",
              tone: "error",
              title: "Couldn't load the providers",
              actions: [{ label: "Try again", onClick: retry }],
              report: { surface: "settings_providers_account_cloud", code: "cloud_models_unavailable", technicalDetail: catalogError },
            }}
          />
        ) : null}
        {signInsError ? (
          <Banner
            layout="inline"
            model={{
              id: "account-cloud-providers-sign-ins",
              tone: "error",
              title: "Couldn't read your saved keys",
              actions: [{ label: "Try again", onClick: reload }],
              report: { surface: "settings_providers_account_cloud", code: "cloud_sign_ins_unavailable", technicalDetail: signInsError },
            }}
          />
        ) : null}
        {!catalog && loading ? <p className="ade-pvl-summary m-0">Loading…</p> : null}
        <div className="ade-pvl-grid">
          {tiles.map(({ descriptor, signIn, tile }) => {
            const brand = providerBrand(descriptor.id);
            const edit = tile.key && signIn ? () => setEditing(descriptor.id) : undefined;
            return (
              <ProviderTileView
                key={descriptor.id}
                descriptor={descriptor}
                state={tile.state}
                chipLabel={tile.chipLabel}
                chipTone={tile.chipTone}
                facts={[{ text: tile.fact }]}
                accent={brand.neutral ? "var(--color-fg)" : brand.accent}
                action={edit && !signIn?.saved ? { kind: "button", label: "Add key", aria: `Add your ${descriptor.label} key`, run: edit } : null}
                onOpen={edit}
                wrapFacts
              />
            );
          })}
        </div>
      </section>
      {edited?.signIn ? (
        <ProviderKeyDialog
          key={edited.descriptor.id}
          label={edited.descriptor.label}
          signIn={edited.signIn}
          beginChange={beginChange}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

type AccountTile = { state: string; chipLabel: string | null; chipTone: "ok" | "warn" | undefined; fact: string; key: boolean };

/** What a provider's tile says, for how it signs in on ADE Cloud. `key`: it takes an API key here. */
function accountTile(
  provider: CloudCatalogProvider,
  facts: { signIn: CloudAccountSignIn | null; carried: boolean; read: boolean; vaultUnknown: boolean },
): AccountTile {
  const kind = provider.remoteSignIn;
  const key = kind === "api_key";
  if (facts.signIn?.saved) {
    return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: key ? `${facts.signIn.keyName} saved` : "Sign-in saved to your account", key };
  }
  if (facts.carried) return { state: "connected", chipLabel: SIGNED_IN_LABEL, chipTone: "ok", fact: "Uses the sign-in from your computer", key };
  if (kind === "desktop") return { state: "sign-in", chipLabel: null, chipTone: undefined, fact: `Sign in from the ${BRAND.NAME} desktop app`, key };
  if (!key) return { state: "sign-in", chipLabel: null, chipTone: undefined, fact: "Sign in at your first chat", key };
  const fact = facts.signIn ? `Uses your ${facts.signIn.keyName}` : "Uses an API key";
  if (!facts.read) return { state: "checking", chipLabel: null, chipTone: undefined, fact, key };
  return facts.vaultUnknown
    ? { state: "unknown", chipLabel: UNKNOWN_LABEL, chipTone: undefined, fact, key }
    : { state: "sign-in", chipLabel: NOT_SIGNED_IN_LABEL, chipTone: "warn", fact, key };
}

/** Add, replace or remove one provider's key in the account vault. */
function ProviderKeyDialog({
  label,
  signIn,
  beginChange,
  onClose,
}: {
  label: string;
  signIn: CloudAccountSignIn;
  /** Starts a change; call what it returns once, with the list the server sent back (null: the change failed). */
  beginChange: () => (next: CloudAccountSignIns | null) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const change = async (title: string, write: (api: AccountCloudLaunchesBridge) => Promise<CloudAccountSignIns>) => {
    const api = window.ade?.cloudLaunches;
    if (!api || busy) return;
    setBusy(true);
    setError(null);
    const apply = beginChange();
    try {
      apply(await write(api));
      onClose();
    } catch (failure) {
      apply(null);
      setError({ title, detail: extractError(failure) });
      setBusy(false);
    }
  };
  const save = () => {
    const key = value.trim();
    if (key) void change(`Couldn't save the key for ${label}`, (api) => api.saveSignIn(signIn.id, key));
  };
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Remove your ${label} key?`,
      message: `${BRAND.CLOUD_NAME} chats can't use this provider until you add a key again.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (ok) await change(`Couldn't remove the key for ${label}`, (api) => api.removeSignIn(signIn.id));
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={signIn.saved ? `${label} key` : `Add your ${label} key`}
      description={`It saves to your account, so every cloud computer can use ${label}.`}
      size="sm"
      initialFocusRef={inputRef}
      footerStart={signIn.saved
        ? <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" data-tone="crit" disabled={busy} onClick={() => void remove()}>Remove</button>
        : signIn.keyUrl
          ? <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => openExternalUrl(signIn.keyUrl)}>Get a key</button>
          : undefined}
      actions={[
        { label: busy ? "Saving…" : signIn.saved ? "Replace key" : "Save key", onClick: save, disabled: busy || !value.trim() },
        { label: "Cancel", onClick: onClose, disabled: busy },
      ]}
    >
      <input
        ref={inputRef}
        className="kit-input w-full"
        type="password"
        disabled={busy}
        autoComplete="off"
        spellCheck={false}
        placeholder={signIn.keyName}
        aria-label={`${signIn.keyName} for ${label}`}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Enter") save(); }}
      />
      {error ? (
        <Banner
          layout="inline"
          style={{ marginTop: 10 }}
          model={{
            id: "account-cloud-provider-key",
            tone: "error",
            title: error.title,
            detail: error.detail,
            report: { surface: "settings_providers_account_cloud", code: "cloud_sign_in_write_failed", technicalDetail: error.detail },
          }}
        />
      ) : null}
    </Dialog>
  );
}
