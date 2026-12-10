/**
 * Configure a push webhook once per connected app (Settings → DAEX MCP).
 * Any `follow` the app creates then pushes turn ends, questions, proof and PR
 * changes directly to this URL with zero cron polling and no secret exposed to
 * the model.
 */
import { useRef, useState } from "react";
import { BellRinging } from "@phosphor-icons/react";
import type { RemoteMcpConnectionSummary, RemoteMcpWebhookAuthMode } from "../../../../shared/types/remoteMcp";
import { Dialog } from "../../ui/dialog";
import { Banner } from "../../ui/notice";
import { SettingsSegmented } from "../primitives";
import { ipcErrorMessage } from "../../../lib/format";
import { ADE_MCP_DIALOG_VARS } from "./adeMcpApps";
import { BRAND } from "../../../../shared/brand";

const AUTH_OPTIONS: readonly { value: RemoteMcpWebhookAuthMode; label: string }[] = [
  { value: "bearer", label: "Bearer key" },
  { value: "standard_webhooks", label: "Signed (whsec_)" },
  { value: "none", label: "No header" },
];

export function WebhookDialog({
  connection,
  saveWebhook,
  onClose,
}: {
  connection: RemoteMcpConnectionSummary;
  saveWebhook: (input: { url: string | null; secret?: string; authMode?: RemoteMcpWebhookAuthMode }) => Promise<void>;
  onClose: () => void;
}) {
  const existing = connection.webhook ?? null;
  const [url, setUrl] = useState(existing?.url ?? "");
  const [authMode, setAuthMode] = useState<RemoteMcpWebhookAuthMode>(existing?.authMode ?? "bearer");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; reportable: boolean } | null>(null);
  const urlRef = useRef<HTMLInputElement | null>(null);
  const keepingSavedSecret = Boolean(existing?.hasSecret && url.trim() === existing.url);

  const submit = async () => {
    if (busy) return;
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setError({ message: "Enter a public https webhook URL, or click Remove webhook.", reportable: false });
      return;
    }
    if (!/^https:\/\//i.test(trimmedUrl)) {
      setError({ message: "Webhook URL must use https.", reportable: false });
      return;
    }
    const trimmedSecret = secret.trim();
    if (authMode === "bearer" && !trimmedSecret && !keepingSavedSecret) {
      setError({ message: "Enter the Bearer token/secret, or choose No header.", reportable: false });
      return;
    }
    if (authMode === "standard_webhooks" && !trimmedSecret && !keepingSavedSecret) {
      setError({ message: "Enter a `whsec_…` signing secret, or choose Bearer key / No header.", reportable: false });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await saveWebhook({
        url: trimmedUrl,
        authMode,
        ...(trimmedSecret ? { secret: trimmedSecret } : {}),
      });
      onClose();
    } catch (err) {
      setError({ message: ipcErrorMessage(err) || `${BRAND.NAME} couldn't save the webhook.`, reportable: true });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await saveWebhook({ url: null });
      onClose();
    } catch (err) {
      setError({ message: ipcErrorMessage(err) || `${BRAND.NAME} couldn't remove the webhook.`, reportable: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={`Push webhook for ${connection.label}`}
      description={`When ${connection.label} follows a chat, ${BRAND.NAME} immediately POSTs turn ends, questions, proof and PR changes to this URL — no polling needed.`}
      icon={<BellRinging size={16} weight="duotone" />}
      tone="accent"
      size="md"
      panelClassName="ade-amcp-dialog"
      panelStyle={ADE_MCP_DIALOG_VARS}
      initialFocusRef={urlRef}
      dismissible={!busy}
      footerStart={existing ? (
        <button
          type="button"
          className="ade-modern-btn ade-amcp-remove"
          data-size="sm"
          data-variant="ghost"
          disabled={busy}
          onClick={() => void remove()}
        >
          Remove webhook
        </button>
      ) : null}
      actions={[
        { label: busy ? "Saving…" : "Save webhook", variant: "solid", onClick: () => void submit(), disabled: !url.trim(), busy },
        { label: "Cancel", variant: "secondary", onClick: onClose, disabled: busy },
      ]}
    >
      <form
        className="ade-amcp-token-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="ade-amcp-field">
          <span>Webhook URL</span>
          <input
            ref={urlRef}
            className="kit-input"
            type="url"
            value={url}
            placeholder="https://…"
            onChange={(event) => setUrl(event.target.value)}
            disabled={busy}
          />
        </label>

        <div className="ade-amcp-field">
          <span>Authentication</span>
          <SettingsSegmented
            value={authMode}
            options={AUTH_OPTIONS}
            onChange={setAuthMode}
            ariaLabel="Webhook authentication"
            disabled={busy}
          />
        </div>

        {authMode !== "none" ? (
          <label className="ade-amcp-field">
            <span>{authMode === "standard_webhooks" ? "Signing secret (whsec_…)" : "Secret / Bearer token"}</span>
            <input
              className="kit-input"
              type="password"
              value={secret}
              placeholder={keepingSavedSecret ? "Leave blank to keep saved secret" : authMode === "standard_webhooks" ? "whsec_…" : "Paste your bot's webhook secret"}
              onChange={(event) => setSecret(event.target.value)}
              disabled={busy}
            />
          </label>
        ) : null}

        {error ? (
          <Banner
            layout="inline"
            model={{
              id: "ade-mcp-webhook-error",
              tone: "error",
              title: error.message,
              report: error.reportable ? { surface: "ade_mcp_webhook" } : false,
              dismiss: { onDismiss: () => setError(null) },
            }}
          />
        ) : null}
        {/* Return in the URL or secret field submits. */}
        <button type="submit" hidden aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}
