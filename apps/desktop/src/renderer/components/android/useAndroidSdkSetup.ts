import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import type {
  AndroidSdkConsentSurface,
  AndroidSdkInstallState,
  AndroidSdkSetupPlan,
} from "../../../shared/types/androidEmulator";
import { isWebClientMode } from "../../lib/webClientMode";
import { describeAndroidError, type AndroidErrorDescription } from "./androidDeviceState";

/**
 * The setup card's data: the install plan from the lane's machine, the folder
 * and CLI choices, and the install's progress.
 *
 * Progress arrives as `android.sdk.install` events. While an install runs, a
 * state read every few seconds covers a lost event (a relay hiccup); nothing
 * polls while the card is idle.
 */

const RUNNING_STATE_READ_MS = 3_000;

export type AndroidSdkSetup = {
  plan: AndroidSdkSetupPlan | null;
  loading: boolean;
  error: AndroidErrorDescription | null;
  install: AndroidSdkInstallState;
  chosenRoot: string | null;
  includeAndroidCli: boolean;
  /** The last install or "Use mine…" refusal, shown on the card. */
  actionError: AndroidErrorDescription | null;
  starting: boolean;
  setChosenRoot: (root: string | null) => void;
  setIncludeAndroidCli: (on: boolean) => void;
  refresh: () => void;
  startInstall: (acceptedLicenseIds: string[]) => Promise<boolean>;
  cancelInstall: () => void;
  useExistingSdk: (sdkPath: string) => Promise<boolean>;
  clearActionError: () => void;
};

export function useAndroidSdkSetup(
  pin: OpenProjectBinding | null,
  /** Where the person accepts the licences; kept in the consent record. */
  surface: AndroidSdkConsentSurface,
): AndroidSdkSetup {
  const api = window.ade?.androidEmulator ?? null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const pinKey = pin?.key ?? null;
  const pinKeyRef = useRef(pinKey);
  pinKeyRef.current = pinKey;
  const [plan, setPlan] = useState<AndroidSdkSetupPlan | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<AndroidErrorDescription | null>(null);
  const [install, setInstall] = useState<AndroidSdkInstallState>({ state: "idle" });
  const [machineChoices, setMachineChoices] = useState<{
    pinKey: string | null;
    chosenRoot: string | null;
    includeAndroidCli: boolean;
  }>({ pinKey, chosenRoot: null, includeAndroidCli: false });
  const chosenRoot = machineChoices.pinKey === pinKey ? machineChoices.chosenRoot : null;
  const includeAndroidCli = machineChoices.pinKey === pinKey ? machineChoices.includeAndroidCli : false;
  const [actionError, setActionError] = useState<AndroidErrorDescription | null>(null);
  const [starting, setStarting] = useState(false);
  const readSeq = useRef(0);
  const choicesRef = useRef({ chosenRoot, includeAndroidCli });
  choicesRef.current = { chosenRoot, includeAndroidCli };

  const setChosenRoot = useCallback((root: string | null) => {
    setMachineChoices((current) => ({
      pinKey: pinKeyRef.current,
      chosenRoot: root,
      includeAndroidCli: current.pinKey === pinKeyRef.current ? current.includeAndroidCli : false,
    }));
  }, []);

  const setIncludeAndroidCli = useCallback((on: boolean) => {
    setMachineChoices((current) => ({
      pinKey: pinKeyRef.current,
      chosenRoot: current.pinKey === pinKeyRef.current ? current.chosenRoot : null,
      includeAndroidCli: on,
    }));
  }, []);

  const readPlan = useCallback(async () => {
    if (!api) return;
    const seq = ++readSeq.current;
    const requestPinKey = pinKeyRef.current;
    setLoading(true);
    try {
      const next = await api.getSdkSetupPlan(
        { sdkRoot: choicesRef.current.chosenRoot, includeAndroidCli: choicesRef.current.includeAndroidCli },
        pinRef.current,
      );
      if (seq !== readSeq.current || pinKeyRef.current !== requestPinKey) return;
      setPlan(next);
      setInstall(next.install);
      setError(null);
    } catch (caught) {
      if (seq !== readSeq.current || pinKeyRef.current !== requestPinKey) return;
      setError(describeAndroidError(caught));
    } finally {
      if (seq === readSeq.current && pinKeyRef.current === requestPinKey) setLoading(false);
    }
  }, [api]);

  // Clear per-machine state whenever the targeted machine changes.
  useEffect(() => {
    readSeq.current += 1;
    setPlan(null);
    setLoading(false);
    setError(null);
    setInstall({ state: "idle" });
    setActionError(null);
    setStarting(false);
  }, [pinKey]);

  // A new machine, a new folder or the CLI box: plan again.
  useEffect(() => {
    void readPlan();
    return () => { readSeq.current += 1; };
  }, [readPlan, pinKey, chosenRoot, includeAndroidCli]);

  useEffect(() => {
    if (!api) return;
    const subscribedPinKey = pinKey;
    return api.onEvent((event) => {
      if (pinKeyRef.current !== subscribedPinKey || event.type !== "android.sdk.install") return;
      setInstall(event.install);
      // A finished, failed or cancelled install changes what is missing.
      if (event.install.state !== "running") void readPlan();
    }, pinRef.current);
  }, [api, pinKey, readPlan]);

  const running = install.state === "running";
  useEffect(() => {
    if (!api || !running) return;
    const pollPinKey = pinKey;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void api.getSdkInstallState({}, pinRef.current).then((next) => {
        if (cancelled || pinKeyRef.current !== pollPinKey) return;
        setInstall(next);
        if (next.state !== "running") void readPlan();
      }).catch(() => {
        // The next event or read answers.
      });
    }, RUNNING_STATE_READ_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, pinKey, running, readPlan]);

  const startInstall = useCallback(async (acceptedLicenseIds: string[]) => {
    if (!api) return false;
    const actionPinKey = pinKeyRef.current;
    setStarting(true);
    setActionError(null);
    try {
      const request = {
        sdkRoot: choicesRef.current.chosenRoot,
        includeAndroidCli: choicesRef.current.includeAndroidCli,
        acceptedLicenseIds,
        // Only the web client's android.invoke requires a separate consent flag.
        ...(isWebClientMode() ? { acceptedLicense: true } : {}),
        surface,
      };
      const next = await api.installSdk(request, pinRef.current);
      if (pinKeyRef.current !== actionPinKey) return false;
      setInstall(next);
      return true;
    } catch (caught) {
      if (pinKeyRef.current === actionPinKey) setActionError(describeAndroidError(caught));
      return false;
    } finally {
      if (pinKeyRef.current === actionPinKey) setStarting(false);
    }
  }, [api, surface]);

  const cancelInstall = useCallback(() => {
    if (!api) return;
    const actionPinKey = pinKeyRef.current;
    void api.cancelSdkInstall({}, pinRef.current).then((next) => {
      if (pinKeyRef.current === actionPinKey) setInstall(next);
    }).catch((caught: unknown) => {
      if (pinKeyRef.current === actionPinKey) setActionError(describeAndroidError(caught));
    });
  }, [api]);

  const useExistingSdk = useCallback(async (sdkPath: string) => {
    if (!api) return false;
    const actionPinKey = pinKeyRef.current;
    setActionError(null);
    try {
      await api.setSdkPath({ path: sdkPath }, pinRef.current);
      return pinKeyRef.current === actionPinKey;
    } catch (caught) {
      if (pinKeyRef.current === actionPinKey) setActionError(describeAndroidError(caught));
      return false;
    }
  }, [api]);

  return {
    plan,
    loading,
    error,
    install,
    chosenRoot,
    includeAndroidCli,
    actionError,
    starting,
    setChosenRoot,
    setIncludeAndroidCli,
    refresh: () => void readPlan(),
    startInstall,
    cancelInstall,
    useExistingSdk,
    clearActionError: () => setActionError(null),
  };
}
