import { useCallback, useEffect, useSyncExternalStore } from "react";
import { ACCOUNT_SCOPE_ALL } from "../../shared/accountSettingsScope";
import {
  MACHINE_CHECKS_SETTING_PREFIX,
  machineChecksKeyFromSetting,
  machineChecksSettingKey,
  readMachineChecksSetting,
  type MachineChecksSettingRecord,
} from "../../shared/machineChecksTrust";
import { forwardSignalToSentry } from "../../shared/sentry/logBridge";

/**
 * Per-computer automatic checks trust (`machine.checks-allowed.<machineKey>` in
 * scope `all`). Account value ONLY — never persisted in localStorage, because
 * security/approval behavior belongs strictly to the signed-in account.
 */

type ChecksState = {
  loaded: boolean;
  signedIn: boolean;
  failed: boolean;
  error: string | null;
  accountId: string | null;
  records: Record<string, MachineChecksSettingRecord>;
};

let state: ChecksState = { loaded: false, signedIn: false, failed: false, error: null, accountId: null, records: {} };
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let generation = 0;
let stopSettingsWatch: (() => void) | null = null;
let stopAccountWatch: (() => void) | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function readAccount(): Promise<void> {
  const settingsApi = typeof window === "undefined" ? undefined : window.ade?.accountSettings;
  const accountApi = typeof window === "undefined" ? undefined : window.ade?.account;
  if (!settingsApi?.list) {
    state = { loaded: true, signedIn: false, failed: false, error: null, accountId: null, records: {} };
    emit();
    return Promise.resolve();
  }
  const reqGeneration = ++generation;
  inFlight = Promise.all([
    settingsApi.list({ scope: ACCOUNT_SCOPE_ALL }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn("[machineChecks] account settings list failed", message);
      forwardSignalToSentry("renderer.machine_checks_list_failed", {}, "renderer_machine_checks_list_failed", "warn");
      return { ok: false as const, unavailable: true as const, message };
    }),
    typeof accountApi?.status === "function"
      ? accountApi.status().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.warn("[machineChecks] account status failed", message);
          forwardSignalToSentry("renderer.machine_checks_status_failed", {}, "renderer_machine_checks_status_failed", "warn");
          return null;
        })
      : Promise.resolve({ signedIn: true, userId: null as string | null }),
  ])
    .then(([result, status]) => {
      // Discard stale in-flight reads superseded by a newer write or account switch.
      if (reqGeneration !== generation) return;
      if (status == null) {
        state = {
          loaded: true,
          signedIn: false,
          failed: true,
          error: "Couldn't verify your signed-in account right now.",
          accountId: null,
          records: {},
        };
        emit();
        return;
      }
      const signedIn = Boolean(status.signedIn);
      const accountId = typeof status === "object" && "userId" in status && typeof status.userId === "string"
        ? status.userId
        : null;
      if (!signedIn) {
        state = { loaded: true, signedIn: false, failed: false, error: null, accountId: null, records: {} };
        emit();
        return;
      }
      const switched = accountId !== null && state.accountId !== null && accountId !== state.accountId;
      if (!result.ok) {
        state = {
          loaded: true,
          signedIn: true,
          failed: true,
          error: result.message || "Couldn't load your account setting.",
          accountId: accountId ?? state.accountId,
          records: switched ? {} : state.records,
        };
        emit();
        return;
      }
      const next: Record<string, MachineChecksSettingRecord> = {};
      for (const row of result.value) {
        if (!row.key.startsWith(MACHINE_CHECKS_SETTING_PREFIX)) continue;
        const machineKey = machineChecksKeyFromSetting(row.key);
        if (!machineKey) continue;
        const parsed = readMachineChecksSetting(row.value, row.updatedAt);
        if (parsed.explicit) {
          const updatedAt = parsed.updatedAtMs != null
            ? new Date(parsed.updatedAtMs).toISOString()
            : (row.updatedAt || new Date(0).toISOString());
          next[machineKey] = { allowed: parsed.allowed, updatedAt };
        }
      }
      state = { loaded: true, signedIn: true, failed: false, error: null, accountId, records: next };
      emit();
    })
    .finally(() => {
      if (reqGeneration === generation) inFlight = null;
    });
  return inFlight;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stopSettingsWatch) {
    const onChanged = typeof window === "undefined" ? undefined : window.ade?.accountSettings?.onChanged;
    if (typeof onChanged === "function") stopSettingsWatch = onChanged(() => void readAccount());
  }
  if (!stopAccountWatch) {
    const onAccountChanged = typeof window === "undefined"
      ? undefined
      : (window.ade?.account as { onStatusChanged?: (cb: () => void) => () => void; onChanged?: (cb: () => void) => () => void } | undefined)?.onStatusChanged
        ?? (window.ade?.account as { onChanged?: (cb: () => void) => () => void } | undefined)?.onChanged;
    if (typeof onAccountChanged === "function") {
      stopAccountWatch = onAccountChanged(() => {
        generation += 1;
        state = { loaded: false, signedIn: false, failed: false, error: null, accountId: null, records: {} };
        emit();
        void readAccount();
      });
    }
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopSettingsWatch?.();
      stopSettingsWatch = null;
      stopAccountWatch?.();
      stopAccountWatch = null;
    }
  };
}

function snapshot(): ChecksState {
  return state;
}

export function useMachineChecksAllowed() {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  useEffect(() => {
    void readAccount();
  }, []);

  const isAllowed = useCallback((machineKey: string | null | undefined): boolean => {
    if (current.failed || !current.loaded || !current.signedIn) return false;
    const key = machineKey?.trim();
    if (!key) return false;
    const record = current.records[key];
    return record ? record.allowed : true;
  }, [current.failed, current.loaded, current.signedIn, current.records]);

  const setAllowed = useCallback(async (machineKey: string, allowed: boolean): Promise<void> => {
    const settingKey = machineChecksSettingKey(machineKey);
    if (!settingKey) throw new Error("This computer cannot store an account-wide checks setting.");
    const api = typeof window === "undefined" ? undefined : window.ade?.accountSettings;
    if (!api?.set) throw new Error("Account settings are unavailable right now.");
    const writeGen = ++generation;
    const writeAccountId = state.accountId;
    const nextRecord: MachineChecksSettingRecord = { allowed, updatedAt: new Date().toISOString() };
    const result = await api.set({
      scope: ACCOUNT_SCOPE_ALL,
      key: settingKey,
      value: nextRecord,
      ...(writeAccountId ? { expectedAccountUserId: writeAccountId } : {}),
    });
    if (!result.ok) throw new Error(result.message || "Couldn't save the computer checks setting.");
    // Only commit optimistic state if account didn't switch while saving.
    if (writeGen === generation && writeAccountId === state.accountId) {
      state = {
        ...state,
        loaded: true,
        signedIn: true,
        failed: false,
        error: null,
        records: { ...state.records, [machineKey]: nextRecord },
      };
      emit();
    }
  }, []);

  return {
    loaded: current.loaded,
    signedIn: current.signedIn,
    failed: current.failed,
    error: current.error,
    isAllowed,
    setAllowed,
  };
}
