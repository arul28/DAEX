/**
 * An ACP provider's CLI facts on one computer, and its doctor run. Loaded when
 * a provider's page opens, because reading them spawns the CLI — see
 * `acpProviderDiagnostics` in main.
 */
import { useCallback, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { AcpProviderDiagnostics } from "../../../../shared/types/config";
import { isUnknownAdeActionMessage, isUnsupportedAdeActionError } from "../../../../shared/codedError";
import { BRAND } from "../../../../shared/brand";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { plainErrorText } from "../../../lib/plainError";
import type { AcpSettingsProviderId } from "./types";

type ByProvider<T> = Partial<Record<AcpSettingsProviderId, T>>;

function without<T>(map: ByProvider<T>, provider: AcpSettingsProviderId): ByProvider<T> {
  const next = { ...map };
  delete next[provider];
  return next;
}

/** `pin`: the computer's pin, read at each call (the section remounts per computer). */
export function useAcpDiagnostics(pin: OpenProjectBinding | null) {
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const [acpDiagnostics, setAcpDiagnostics] = useState<ByProvider<AcpProviderDiagnostics>>({});
  const [acpDiagnosticsBusy, setAcpDiagnosticsBusy] = useState<AcpSettingsProviderId | null>(null);
  const [acpDoctorBusy, setAcpDoctorBusy] = useState<AcpSettingsProviderId | null>(null);
  const [acpDiagnosticsError, setAcpDiagnosticsError] = useState<ByProvider<string>>({});

  const loadAcpDiagnostics = useCallback(async (provider: AcpSettingsProviderId) => {
    const read = window.ade.ai.acpProviderDiagnostics;
    if (!isAdeAvailable(read)) return;
    setAcpDiagnosticsBusy(provider);
    try {
      const result = await read({ provider }, pinRef.current);
      setAcpDiagnostics((prev) => ({ ...prev, [provider]: result }));
      setAcpDiagnosticsError((prev) => without(prev, provider));
    } catch (err) {
      setAcpDiagnosticsError((prev) => ({
        ...prev,
        [provider]: plainErrorText(err, `${BRAND.NAME} couldn't read the diagnostics.`),
      }));
    } finally {
      setAcpDiagnosticsBusy((current) => (current === provider ? null : current));
    }
  }, []);

  const runAcpDoctor = useCallback(async (provider: AcpSettingsProviderId) => {
    // The person's own action (`ai.runAcpProviderDoctor`): it wakes a sleeping
    // cloud computer, which the page-open read (a background write) never does.
    const runDoctor = window.ade.ai.runAcpProviderDoctor;
    const read = window.ade.ai.acpProviderDiagnostics;
    if (!isAdeAvailable(runDoctor) && !isAdeAvailable(read)) {
      setAcpDiagnosticsError((prev) => ({ ...prev, [provider]: "This window cannot run provider diagnostics." }));
      return;
    }
    setAcpDoctorBusy(provider);
    try {
      let result;
      if (isAdeAvailable(runDoctor)) {
        try {
          result = await runDoctor({ provider }, pinRef.current);
        } catch (error) {
          // A machine on an older ADE has no `runAcpProviderDoctor`: the old
          // doctor run still works there (it just doesn't wake a sleeping one).
          // Only the runtime's own "no such action" answer for this one action
          // (`Action 'ai.runAcpProviderDoctor' is not callable.`, `Unknown ADE action: …`).
          const message = error instanceof Error ? error.message : String(error);
          const unknownAction = message.includes("ai.runAcpProviderDoctor")
            && (isUnsupportedAdeActionError(error) || isUnknownAdeActionMessage(message));
          if (!isAdeAvailable(read) || !unknownAction) throw error;
          console.warn("[providers] doctor fell back to the older diagnostics action", { provider, message });
          result = await read({ provider, runDoctor: true }, pinRef.current);
        }
      } else {
        // Without the doctor action, the guard above leaves the read.
        if (!isAdeAvailable(read)) return;
        result = await read({ provider, runDoctor: true }, pinRef.current);
      }
      setAcpDiagnostics((prev) => ({ ...prev, [provider]: result }));
      setAcpDiagnosticsError((prev) => without(prev, provider));
    } catch (err) {
      setAcpDiagnosticsError((prev) => ({
        ...prev,
        [provider]: plainErrorText(err, `${BRAND.NAME} couldn't run the diagnostics.`),
      }));
    } finally {
      setAcpDoctorBusy((current) => (current === provider ? null : current));
    }
  }, []);

  return { acpDiagnostics, acpDiagnosticsBusy, acpDoctorBusy, acpDiagnosticsError, loadAcpDiagnostics, runAcpDoctor };
}
