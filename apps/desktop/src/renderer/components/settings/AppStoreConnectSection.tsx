import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { ArrowSquareOut, ArrowsClockwise, CircleNotch, FileArrowUp, Key, LinkBreak, ShieldCheck } from "@phosphor-icons/react";
import {
  APP_STORE_CONNECT_KEYS_URL,
  APP_STORE_CONNECT_OFF_HERE,
  appStoreConnectSummary,
  checkAppStoreConnectInput,
  readAppStoreConnectKeyFile,
  type AppStoreConnectConnectArgs,
  type AppStoreConnectStatus,
} from "../../../shared/appStoreConnect";
import { DEFAULT_WHERE_SCOPE, formatWhereLabel, type WhereScope } from "../../../shared/whereScope";
import { relativeTimeCompact } from "../../lib/format";
import { showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";
import { confirmDialog } from "../ui/dialog";
import { SettingsTextField } from "./primitives";
import {
  IntegrationCard,
  IntegrationColumns,
  IntegrationHero,
  IntegrationPage,
  type IntegrationFact,
  type IntegrationTone,
} from "./integrations/IntegrationChrome";
import { WhereScopePicker } from "./integrations/WhereScopePicker";
import { useIntegrationScopes } from "./integrations/useIntegrationScopes";
import { settingsErrorMessage, useSettingsAction } from "./useSettingsAction";
import "./IntegrationsSettings.css";
import { BRAND } from "../../../shared/brand";

/**
 * Settings › Integrations › App Store Connect: the account's one team API
 * key. It is checked with Apple before it is saved; afterwards the page shows
 * which key it is, which computers get it, and checks it again on demand.
 * Every call goes to this computer's brain (the key is the account's).
 */

function shortIssuer(issuerId: string | null): string {
  if (!issuerId) return "—";
  return issuerId.length > 13 ? `${issuerId.slice(0, 8)}…${issuerId.slice(-4)}` : issuerId;
}

function heroStatus(status: AppStoreConnectStatus | null, loading: boolean): { tone: IntegrationTone; label: string } {
  if (!status) return loading ? { tone: "checking", label: "Checking…" } : { tone: "neutral", label: "Couldn't check" };
  const summary = appStoreConnectSummary(status);
  return { tone: status.offHere ? "off" : summary.tone, label: status.connected ? `Connected · ${summary.label}` : summary.label };
}

/** The key form: the .p8 file (picked, dropped or pasted), its Key ID and the Issuer ID. */
function AppStoreConnectKeyForm({
  busy,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  busy: boolean;
  submitLabel: string;
  onSubmit: (args: AppStoreConnectConnectArgs) => void;
  onCancel?: () => void;
}) {
  const [pem, setPem] = useState("");
  const [file, setFile] = useState<{ name: string; keyName: string | null } | null>(null);
  const [keyId, setKeyId] = useState("");
  const [issuerId, setIssuerId] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const autoKeyId = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const readFile = useCallback((picked: File | null | undefined) => {
    if (!picked) return;
    setFormError(null);
    void readAppStoreConnectKeyFile(picked).then((read) => {
      if (!read.ok) {
        setFormError(read.error);
        return;
      }
      setPem(read.pem);
      setFile({ name: picked.name, keyName: read.keyName });
      // Fill the Key ID from the file name while the person has not typed their own.
      setKeyId((current) => {
        if (read.keyId && (!current.trim() || current.trim() === autoKeyId.current)) {
          autoKeyId.current = read.keyId;
          return read.keyId;
        }
        return current;
      });
    });
  }, []);

  const submit = () => {
    if (busy) return;
    const args = { keyId, issuerId, privateKeyPem: pem, keyName: file?.keyName ?? null };
    const checked = checkAppStoreConnectInput(args);
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    setFormError(null);
    onSubmit(args);
  };

  return (
    <div
      className="ade-ig-form"
      onDragOver={(event) => {
        if (!Array.from(event.dataTransfer.types).includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDrop={(event: DragEvent) => {
        event.preventDefault();
        readFile(event.dataTransfer.files?.[0]);
      }}
    >
      <div className="ade-ig-form-row">
        <SettingsTextField
          value={file ? `${file.name} · loaded` : pem}
          onChange={(next) => {
            setFile(null);
            setPem(next);
          }}
          type="password"
          placeholder="Drop AuthKey_….p8 here, or paste its text"
          ariaLabel="App Store Connect .p8 key"
          autoComplete="new-password"
          readOnly={file != null}
          disabled={busy}
          mono
        />
        <button type="button" className="ade-modern-btn" disabled={busy} onClick={() => fileInput.current?.click()}>
          <FileArrowUp size={12} /> Choose .p8
        </button>
        {file ? (
          <button
            type="button"
            className="ade-modern-btn"
            data-variant="ghost"
            disabled={busy}
            onClick={() => {
              setFile(null);
              setPem("");
            }}
          >
            Clear
          </button>
        ) : null}
        <input
          ref={fileInput}
          type="file"
          accept=".p8"
          hidden
          onChange={(event) => {
            readFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>
      <div className="ade-ig-form-row">
        <SettingsTextField
          value={keyId}
          onChange={setKeyId}
          placeholder="Key ID (9A8B7C6D5E)"
          ariaLabel="App Store Connect Key ID"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
          mono
        />
        <SettingsTextField
          value={issuerId}
          onChange={setIssuerId}
          placeholder="Issuer ID (UUID)"
          ariaLabel="App Store Connect Issuer ID"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          disabled={busy}
          mono
          onKeyDown={(event) => {
            if (event.key === "Enter") submit();
          }}
        />
      </div>
      <div className="ade-ig-form-row">
        <button type="button" className="ade-modern-btn" data-tone="primary" disabled={busy} onClick={submit}>
          {busy ? <CircleNotch size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
          {busy ? "Verifying with Apple…" : submitLabel}
        </button>
        {onCancel ? (
          <button type="button" className="ade-modern-btn" data-variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </div>
      {formError ? <p className="ade-ig-note" data-tone="warn" role="alert">{formError}</p> : null}
    </div>
  );
}

export function AppStoreConnectSection() {
  const api = window.ade.appStoreConnect;
  const scopes = useIntegrationScopes();
  const action = useSettingsAction();
  const [status, setStatus] = useState<AppStoreConnectStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);

  const load = useCallback(async () => {
    if (!api) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      setStatus(await api.getStatus());
      setLoadError(null);
    } catch (error) {
      setLoadError(settingsErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run one change; on success show its new status and, when given, say so in a toast. */
  const run = async (key: "connect" | "verify" | "disconnect" | "where", call: () => Promise<AppStoreConnectStatus>, done?: string) => {
    if (action.busy) return;
    const next = await action.run(key, call);
    if (!next) return;
    setStatus(next);
    if (key === "connect") setRotating(false);
    if (done) showToast({ tone: "success", title: done });
  };

  if (!api) {
    return (
      <IntegrationPage id="appstore">
        <IntegrationHero id="appstore" status={{ tone: "neutral", label: "Not available here" }} accountNote={`Open ${BRAND.NAME} on a computer to connect App Store Connect.`} />
      </IntegrationPage>
    );
  }

  const busy = action.busy;
  const connected = status?.connected === true;
  const offHere = status?.offHere === true;
  const onAccount = status?.storage === "account";
  const where: WhereScope = status?.where ?? DEFAULT_WHERE_SCOPE;
  const facts: IntegrationFact[] = connected && status ? [
    { label: "Key ID", value: status.keyId ?? "—", mono: true },
    { label: "Issuer", value: shortIssuer(status.issuerId), mono: true, title: status.issuerId ?? undefined },
    { label: "Checked with Apple", value: status.verifiedAt ? relativeTimeCompact(status.verifiedAt) : "Not yet", title: status.verifiedAt ? new Date(status.verifiedAt).toLocaleString() : undefined },
    onAccount
      ? { label: "Computers", value: formatWhereLabel(where, scopes.machines) }
      : { label: "Saved", value: "This computer only", tone: "warn", title: status.storageNote ?? undefined },
  ] : [];

  return (
    <IntegrationPage id="appstore">
      <IntegrationHero
        id="appstore"
        anchor={connected ? "appstore-connection" : undefined}
        status={heroStatus(status, loading)}
        account={connected && status ? {
          avatar: <Key size={16} weight="bold" />,
          title: status.keyName ?? `Key ${status.keyId ?? ""}`,
          detail: `Team key · Issuer ${shortIssuer(status.issuerId)}`,
        } : null}
        accountNote={offHere ? APP_STORE_CONNECT_OFF_HERE : undefined}
        actions={connected ? (
          <>
            <button type="button" className="ade-modern-btn" data-size="sm" disabled={busy != null} onClick={() => void run("verify", () => api.verify(), "Apple accepted the key.")}>
              {busy === "verify" ? <CircleNotch size={12} className="animate-spin" /> : <ArrowsClockwise size={12} />}
              {busy === "verify" ? "Verifying with Apple…" : "Verify now"}
            </button>
            <button type="button" className="ade-modern-btn" data-size="sm" data-variant="ghost" disabled={busy != null} onClick={() => setRotating(true)}>
              <Key size={12} /> Rotate key
            </button>
            <button
              type="button"
              className="ade-modern-btn"
              data-size="sm"
              data-variant="ghost"
              disabled={busy != null}
              onClick={() => {
                void (async () => {
                  const ok = await confirmDialog({
                    title: "Disconnect App Store Connect?",
                    message: "This removes the key from your account. Every computer and cloud release build loses it.",
                    confirmLabel: "Disconnect",
                    destructive: true,
                  });
                  if (ok) await run("disconnect", () => api.disconnect(), "App Store Connect is disconnected.");
                })();
              }}
            >
              <LinkBreak size={12} /> Disconnect
            </button>
          </>
        ) : null}
        facts={facts}
      />

      {loadError ? (
        <Banner layout="inline" model={{ id: "appstore-load-error", tone: "error", title: "Couldn't read the App Store Connect key", detail: loadError, actions: [{ label: "Check again", onClick: () => { void load(); } }] }} />
      ) : null}
      {action.error ? (
        <Banner layout="inline" model={{ id: "appstore-action-error", tone: "error", title: "App Store Connect", detail: action.error }} />
      ) : null}
      {status?.storageNote ? (
        <Banner layout="inline" model={{ id: "appstore-storage", tone: "neutral", title: "Saved on this computer only", detail: status.storageNote }} />
      ) : null}

      <IntegrationColumns>
        {/* Only after a read: a page that could not read the key never offers to replace it. */}
        {(status && !connected && !offHere) || rotating ? (
          <IntegrationCard
            anchor="appstore-connection"
            icon={<Key size={15} />}
            title={rotating ? "Rotate the key" : "Connect App Store Connect"}
            hint={<>{BRAND.NAME} checks the key with Apple before it saves it. The key never goes into a chat: agents run <code>daex asc</code>, and {BRAND.NAME} hands the key to that run only.</>}
            actions={loading ? <CircleNotch size={14} className="animate-spin" /> : null}
            tone="focus"
          >
            <ol className="ade-ig-steps">
              <li className="ade-ig-step">
                <span className="ade-ig-step-num" aria-hidden>1</span>
                <div className="ade-ig-step-main">
                  <div className="ade-ig-step-head"><b>Make a team API key with the Admin role</b></div>
                  <p className="ade-ig-note">
                    In App Store Connect, open Users and Access › Integrations › App Store Connect API. Make a team key with
                    the Admin role (it signs builds, makes profiles, uploads and submits), then download the .p8 file. Apple lets you download it once.
                  </p>
                  <div className="ade-ig-step-actions">
                    <a className="ade-modern-btn" href={APP_STORE_CONNECT_KEYS_URL} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
                      <ArrowSquareOut size={12} /> Open App Store Connect
                    </a>
                  </div>
                </div>
              </li>
              <li className="ade-ig-step">
                <span className="ade-ig-step-num" aria-hidden>2</span>
                <div className="ade-ig-step-main">
                  <div className="ade-ig-step-head"><b>Add the key</b></div>
                  <p className="ade-ig-note">The Key ID is in the key&rsquo;s row; the Issuer ID is above the list. A file named AuthKey_&lt;Key ID&gt;.p8 fills the Key ID for you.</p>
                  <div style={{ marginTop: 6 }}>
                    <AppStoreConnectKeyForm
                      busy={busy === "connect"}
                      submitLabel={rotating ? "Verify and replace" : "Verify and connect"}
                      onSubmit={(args) => void run("connect", () => api.connect(args), rotating ? "The new key is saved." : "App Store Connect is connected.")}
                      onCancel={rotating ? () => setRotating(false) : undefined}
                    />
                  </div>
                </div>
              </li>
            </ol>
          </IntegrationCard>
        ) : null}

        {(onAccount || offHere) && status?.canChooseComputers ? (
          <IntegrationCard
            anchor="appstore-computers"
            icon={<ShieldCheck size={15} />}
            title="Computers"
            hint="Only these computers receive the key. A computer that is off never gets it and never downloads asc. Cloud release builds always use the account's key."
            actions={busy === "where" ? <CircleNotch size={14} className="animate-spin" /> : null}
          >
            <WhereScopePicker
              value={where}
              machines={scopes.machines}
              loading={scopes.machinesLoading}
              error={scopes.machinesError}
              onRetry={scopes.retryMachines}
              disabled={busy != null}
              onChange={(next) => void run("where", () => api.setWhere(next.mode === "everywhere" ? null : next))}
            />
          </IntegrationCard>
        ) : null}

        {connected && !rotating ? (
          <IntegrationCard
            anchor="appstore-use"
            icon={<Key size={15} />}
            title="How agents use it"
            hint={<>Agents run <code>daex asc …</code> for TestFlight, releases, signing and metadata. Expo apps build the same way after <code>npx expo prebuild --platform ios</code>.</>}
          />
        ) : null}
      </IntegrationColumns>
    </IntegrationPage>
  );
}
