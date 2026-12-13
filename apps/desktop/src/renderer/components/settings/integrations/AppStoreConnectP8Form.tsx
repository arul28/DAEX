import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { ArrowSquareOut, CheckCircle, FileArrowUp, LockKey, SpinnerGap, WarningCircle } from "@phosphor-icons/react";
import {
  APP_STORE_CONNECT_KEYS_URL,
  checkAppStoreConnectInput,
  readAppStoreConnectKeyFile,
  type AppStoreConnectP8ConnectArgs,
} from "../../../../shared/appStoreConnect";
import { openExternalUrl } from "../../../lib/openExternal";
import type { ManualP8Prefill } from "./AppleIdSignInFlow";
import "./appleIdSignInFlow.css";

/**
 * Clean, always-labeled `.p8` API key form shared between the in-chat connect
 * card's "Use .p8 key" tab (`variant="card"`) and Settings › App Store Connect
 * (`variant="settings"`).
 */
export function AppStoreConnectP8Form({
  variant,
  busy = false,
  submitLabel = "Connect",
  busyLabel = "Verifying with Apple…",
  prefill,
  onSubmit,
  onCancel,
  showTeamName = false,
}: {
  variant: "card" | "settings";
  busy?: boolean;
  submitLabel?: string;
  busyLabel?: string;
  prefill?: ManualP8Prefill | null;
  onSubmit: (args: AppStoreConnectP8ConnectArgs) => void;
  onCancel?: () => void;
  showTeamName?: boolean;
}) {
  const [pem, setPem] = useState("");
  const [file, setFile] = useState<{ name: string; keyName: string | null } | null>(null);
  const [pasteMode, setPasteMode] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [keyId, setKeyId] = useState(prefill?.keyId ?? "");
  const [issuerId, setIssuerId] = useState(prefill?.issuerId ?? "");
  const [teamName, setTeamName] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const autoKeyId = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (prefill?.keyId && !keyId.trim()) setKeyId(prefill.keyId);
    if (prefill?.issuerId && !issuerId.trim()) setIssuerId(prefill.issuerId);
    // Only react to new prefill values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.keyId, prefill?.issuerId]);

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
      setPasteMode(false);
      setKeyId((current) => {
        if (read.keyId && (!current.trim() || current.trim() === autoKeyId.current)) {
          autoKeyId.current = read.keyId;
          return read.keyId;
        }
        return current;
      });
    });
  }, []);

  const submit = useCallback(() => {
    if (busy) return;
    const args: AppStoreConnectP8ConnectArgs = {
      keyId,
      issuerId,
      privateKeyPem: pem,
      keyName: file?.keyName ?? null,
      ...(teamName.trim() ? { teamName: teamName.trim() } : {}),
    };
    const checked = checkAppStoreConnectInput(args);
    if (!checked.ok) {
      setFormError(checked.error);
      return;
    }
    setFormError(null);
    onSubmit(args);
  }, [busy, file?.keyName, issuerId, keyId, onSubmit, pem, teamName]);

  const canSubmit = !busy && pem.trim().length > 0 && keyId.trim().length > 0 && issuerId.trim().length > 0;

  return (
    <div
      className="ade-asc-p8"
      data-variant={variant}
      data-ph-block="true"
      data-testid="asc-p8-form"
      onDragOver={(event: DragEvent) => {
        if (!Array.from(event.dataTransfer.types).includes("Files")) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event: DragEvent) => {
        event.preventDefault();
        event.stopPropagation();
        setDragging(false);
        readFile(event.dataTransfer.files?.[0]);
      }}
    >
      <div className="ade-asc-field">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <label className="ade-asc-label" htmlFor={`asc-p8-file-${variant}`}>Key file (.p8)</label>
          <button
            type="button"
            className="ade-asc-link ade-asc-link-muted"
            disabled={busy}
            onClick={() => setPasteMode((prev) => !prev)}
          >
            {pasteMode ? "Choose file instead" : "Paste text"}
          </button>
        </div>

        {pasteMode ? (
          <textarea
            id={`asc-p8-file-${variant}`}
            className="ade-asc-p8-textarea"
            placeholder="-----BEGIN PRIVATE KEY-----&#10;…&#10;-----END PRIVATE KEY-----"
            value={pem}
            disabled={busy}
            data-testid="integration-connect-field-connect_asc_private_key"
            onChange={(event) => {
              setFile(null);
              setFormError(null);
              setPem(event.target.value);
            }}
          />
        ) : (
          <div onClick={(event) => {
            if (!busy && !(event.target as Element).closest("button, input")) fileInput.current?.click();
          }} className="ade-asc-dropzone" data-loaded={file ? "true" : undefined} data-dragging={dragging ? "true" : undefined}>
            <span className="ade-asc-dropzone-left">
              {file ? (
                <>
                  <CheckCircle size={15} weight="fill" style={{ color: "#22c55e", flex: "none" }} />
                  <span className="ade-asc-dropzone-name">{file.name}</span>
                </>
              ) : (
                <>
                  <FileArrowUp size={15} style={{ flex: "none", opacity: 0.7 }} />
                  <span>Drop your .p8 file here</span>
                </>
              )}
            </span>
            <span className="ade-asc-dropzone-actions">
              {file ? (
                <button
                  type="button"
                  className="ade-asc-link ade-asc-link-muted"
                  disabled={busy}
                  onClick={() => {
                    setFile(null);
                    setPem("");
                  }}
                >
                  Clear
                </button>
              ) : null}
              <button
                type="button"
                className="ade-asc-secondary ade-asc-secondary-sm"
                disabled={busy}
                data-testid="integration-connect-file-connect_asc_private_key"
                onClick={() => fileInput.current?.click()}
              >
                {file ? "Change" : "Choose file"}
              </button>
            </span>
            <input
              ref={fileInput}
              id={`asc-p8-file-${variant}`}
              type="file"
              accept=".p8"
              hidden
              onChange={(event) => {
                readFile(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
          </div>
        )}
      </div>

      <p className="ade-asc-step-sub">Find both IDs in App Store Connect → Users and Access → Integrations.</p>
      <div className="ade-asc-p8-ids">
        <div className="ade-asc-field">
          <label className="ade-asc-label" htmlFor={`asc-key-id-${variant}`}>Key ID</label>
          <input
            id={`asc-key-id-${variant}`}
            type="text"
            className="ade-asc-input"
            style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}
            placeholder="9A8B7C6D5E"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            value={keyId}
            disabled={busy}
            data-testid="integration-connect-field-connect_asc_key_id"
            onChange={(event) => {
              setFormError(null);
              setKeyId(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>

        <div className="ade-asc-field">
          <label className="ade-asc-label" htmlFor={`asc-issuer-id-${variant}`}>Issuer ID</label>
          <input
            id={`asc-issuer-id-${variant}`}
            type="text"
            className="ade-asc-input"
            style={{ fontFamily: "var(--font-mono, ui-monospace, monospace)" }}
            placeholder="69a6de7f-…-5b8c7c11a4d1"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={issuerId}
            disabled={busy}
            data-testid="integration-connect-field-connect_asc_issuer_id"
            onChange={(event) => {
              setFormError(null);
              setIssuerId(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
      </div>

      {showTeamName ? (
        <div className="ade-asc-field">
          <label className="ade-asc-label" htmlFor={`asc-team-name-${variant}`}>Team label (optional)</label>
          <input
            id={`asc-team-name-${variant}`}
            type="text"
            className="ade-asc-input"
            placeholder="e.g. Acme Studio LLC or Personal"
            value={teamName}
            disabled={busy}
            onChange={(event) => setTeamName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit) {
                event.preventDefault();
                submit();
              }
            }}
          />
        </div>
      ) : null}

      {formError ? (
        <p className="ade-asc-error" role="alert">
          <WarningCircle size={13} weight="fill" /> {formError}
        </p>
      ) : null}

      <div className="ade-asc-p8-footer">
        <button
          type="button"
          className="ade-asc-link"
          onClick={() => openExternalUrl(APP_STORE_CONNECT_KEYS_URL)}
        >
          Get a key in App Store Connect <ArrowSquareOut size={11} weight="bold" />
        </button>

        <div className="ade-asc-actions">
          {onCancel ? (
            <button type="button" className="ade-asc-secondary" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
          ) : null}
          <button
            type="button"
            className="ade-asc-primary"
            disabled={!canSubmit}
            data-testid="integration-connect-submit"
            onClick={submit}
          >
            {busy ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : <LockKey size={12} weight="bold" />}
            {busy ? busyLabel : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
