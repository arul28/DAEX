/**
 * Reads of the provider key store for one provider page.
 *
 * A page can care about more than one store id: the OpenCode page lists both
 * its own keys and the key behind every custom provider block, each filed under
 * its own id. So this takes a list and filters one read rather than firing a
 * request per id.
 *
 * A missing bridge is a first-class state, not an error. The Vite-only preview
 * and older hosts have no `apiCredentials` at all, and a settings page that
 * throws there is worse than a page with one panel missing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ApiCredentialStoreArgs,
  ApiCredentialSummary,
} from "../../../../../shared/types/apiCredentials";
import { providerActionMessage } from "../providerErrorMessage";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { isAdeAvailable } from "../../../../lib/adeAvailability";

function bridge() {
  const api = window.ade?.apiCredentials ?? null;
  return isAdeAvailable(api) && isAdeAvailable(api?.list) ? api : null;
}

/**
 * The pin for the key store. This computer's keys are read through desktop IPC
 * (null); any other machine's through its own runtime. The
 * two are different stores, so This computer must not switch paths just because
 * the page happens to carry a local pin.
 */
export function useApiCredentialsPin(): OpenProjectBinding | null {
  const { pin, isThisMachine } = useSettingsMachineScope();
  return isThisMachine ? null : pin;
}

export type ApiCredentialsState = {
  credentials: ApiCredentialSummary[];
  /** True while the first read is in flight. Later reloads keep the rows up. */
  loading: boolean;
  /** Host is too old, or this window has no bridge. The panel stays hidden. */
  bridgeMissing: boolean;
  error: string | null;
  reload: () => Promise<void>;
  store: (args: ApiCredentialStoreArgs) => Promise<void>;
  remove: (provider: string, credentialId: string) => Promise<void>;
};

export function useApiCredentials(providers: readonly string[]): ApiCredentialsState {
  const pin = useApiCredentialsPin();
  const pinKey = pin?.key ?? null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [credentials, setCredentials] = useState<ApiCredentialSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const aliveRef = useRef(true);

  // The caller usually builds this array inline, so identity is not stable.
  // Joining it is what keeps the effect below from reloading on every render.
  const key = providers.join(",");
  const wanted = useMemo(() => new Set(key.split(",").filter(Boolean)), [key]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Web may add, but never overwrite a stored key. Claude and Codex expose summaries.
  const webProviderKey = isWebClientMode() && (key === "anthropic" || key === "openai") ? key : null;
  const reload = useCallback(async () => {
    const api = bridge();
    const list = webProviderKey === "anthropic"
      ? window.ade.ai.listClaudeApiKeys
      : webProviderKey === "openai"
        ? (window.ade.ai.listProviderApiKeys
            ? (target: OpenProjectBinding | null) => window.ade.ai.listProviderApiKeys!("openai", target)
            : undefined)
        : api ? (target: OpenProjectBinding | null) => api.list({}, target) : undefined;
    if (!list) {
      setBridgeMissing(true);
      setLoading(false);
      return;
    }
    try {
      const rows = await list(pinRef.current);
      if (!aliveRef.current) return;
      setCredentials(rows.filter((row) => wanted.has(row.provider)));
      setError(null);
    } catch (err) {
      if (!aliveRef.current) return;
      setError(providerActionMessage(err, "Could not read this provider's saved keys."));
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [pinKey, wanted, webProviderKey]);

  useEffect(() => {
    setLoading(true);
    void reload();
  }, [reload]);

  const store = useCallback(async (args: ApiCredentialStoreArgs) => {
    const api = bridge();
    if (webProviderKey && window.ade.ai.addProviderApiKey) await window.ade.ai.addProviderApiKey(args, pin);
    else if (api) await api.store(args, pin);
    else throw new Error("This window cannot save API keys.");
    await reload();
  }, [pin, reload, webProviderKey]);

  const remove = useCallback(async (provider: string, credentialId: string) => {
    const api = bridge();
    if (!api) throw new Error("This window cannot remove API keys.");
    await api.remove({ provider, credentialId }, pin);
    await reload();
  }, [pin, reload]);

  return { credentials, loading, bridgeMissing, error, reload, store, remove };
}
