import { useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { providerAccountCanTakeChats, providerAccountDisplayName, type ProviderInstanceProvider } from "../../../shared/types/providerInstances";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { CloudChatRecovery, type CloudChatRecoveryAccount } from "./CloudChatRecovery";

/** Only offer accounts on the chat's own computer. Never change the machine
 * default or replay a message after switching a single thread. */
export function ChatAccountRecovery({ provider, pin, currentId, limit, onPick, onSwitchModel }: {
  provider: ProviderInstanceProvider;
  pin: OpenProjectBinding;
  currentId: string | null;
  limit: boolean;
  onPick: (id: string) => Promise<string | null>;
  onSwitchModel: () => void;
}) {
  const account = useAccountScope();
  const [choices, setChoices] = useState<CloudChatRecoveryAccount[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const sending = useRef(false);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  useEffect(() => {
    setChoices([]);
    if (account === undefined || !isAdeAvailable(window.ade.providerInstances?.list)) return;
    let disposed = false;
    const stamp = accountReadStamp();
    void window.ade.providerInstances.list({ provider }, pinRef.current).then(rows => {
      if (disposed || !isAccountReadCurrent(stamp)) return;
      const active = rows.find(row => currentId ? row.id === currentId : row.isDefault);
      if (!active) return;
      setChoices(rows.filter(row => row.provider === provider && providerAccountCanTakeChats(row)
        && !row.ownLoginRemoved && row.id !== active.id && row.id !== active.sameLoginAs)
        .map(row => ({ id: row.id, label: providerAccountDisplayName(row) })));
    }).catch(() => { /* Existing sign-in and limit actions stay available. */ });
    return () => { disposed = true; };
  }, [account, provider, pin.key, currentId]);

  if (done || !choices.length) return null;
  return (
    <CloudChatRecovery
      provider={provider}
      reason={limit ? "limit" : "sign-in"}
      accounts={choices}
      busy={busy}
      error={error}
      onAccount={async id => {
        if (sending.current) return;
        sending.current = true;
        setBusy(true);
        try {
          const message = await onPick(id);
          if (!message) setDone(true);
          setError(message);
        } catch {
          setError("Couldn’t switch accounts on this computer. Check the connection and try again.");
        } finally {
          sending.current = false;
          setBusy(false);
        }
      }}
      onSwitchModel={onSwitchModel}
      onDismiss={() => setDone(true)}
    />
  );
}
