import { useRef, useState } from "react";
import { BRAND } from "../../../../../shared/brand";
import { extractError } from "../../../../lib/format";
import { openExternalUrl } from "../../../../lib/openExternal";
import { Banner } from "../../../ui/notice";
import { Dialog, confirmDialog } from "../../../ui/dialog";

/**
 * Add, replace or remove one provider's DAEX Cloud key. Codex and Antigravity
 * use `ProviderApiKeySheet`: their key can go to every computer.
 */
export function CloudKeyDialog({
  label,
  keyName,
  keyUrl,
  saved,
  description,
  save: saveKey,
  remove: removeKey,
  onClose,
}: {
  /** Whose key it is, in the title: "OpenRouter key". */
  label: string;
  keyName: string;
  keyUrl: string | null;
  saved: boolean;
  description: string;
  save: (key: string) => Promise<void>;
  remove: () => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const change = async (title: string, write: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await write();
      onClose();
    } catch (failure) {
      setError({ title, detail: extractError(failure) });
      setBusy(false);
    }
  };
  const save = () => {
    const key = value.trim();
    if (key) void change(`Couldn't save the key for ${label}`, () => saveKey(key));
  };
  const remove = async () => {
    const ok = await confirmDialog({
      title: `Remove your ${label} key?`,
      message: `${BRAND.CLOUD_NAME} chats can't use this provider until you add a key again.`,
      confirmLabel: "Remove",
      destructive: true,
    });
    if (ok) await change(`Couldn't remove the key for ${label}`, removeKey);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open && !busy) onClose(); }}
      title={saved ? `${label} key` : `Add your ${label} key`}
      description={description}
      size="sm"
      initialFocusRef={inputRef}
      footerStart={saved
        ? <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" data-tone="crit" disabled={busy} onClick={() => void remove()}>Remove</button>
        : keyUrl
          ? <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => openExternalUrl(keyUrl)}>Get a key</button>
          : undefined}
      actions={[
        { label: busy ? "Saving…" : saved ? "Replace key" : "Save key", onClick: save, disabled: busy || !value.trim() },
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
        placeholder={keyName}
        aria-label={`${keyName} for ${label}`}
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
