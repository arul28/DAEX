import { useEffect, useState } from "react";
import { captureError } from "../../../shared/sentry/capture";
import { cloudNothingSignedIn, cloudSignInFactsOfAccount, cloudSignInFactsOfSignIns } from "../../../shared/freeModels";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { readAdeCloudSignInParts } from "../settings/providers/cloud/adeCloudProviderSignIn";

/** Whether the account has nothing of its own to run a DAEX Cloud chat with, as a Work draft asks it. Null: not known. */
export async function readCloudNothingSignedIn(): Promise<boolean | null> {
  if (isWebClientMode()) {
    const signIns = window.ade?.cloudLaunches?.signIns;
    return signIns ? cloudNothingSignedIn(cloudSignInFactsOfSignIns(await signIns())) : null;
  }
  const { account, saved } = await readAdeCloudSignInParts();
  return account.state === "ok" ? cloudNothingSignedIn(cloudSignInFactsOfAccount(account.status, saved)) : null;
}

/**
 * The same answer for Home's box while it is bound for DAEX Cloud. It belongs
 * to the account, so another project keeps it and another account drops it.
 * `reading` is true only until the first answer, or its failure.
 */
export function useCloudNothingSignedIn(enabled: boolean): { nothingSignedIn: boolean | null; reading: boolean } {
  const scope = useAccountScope();
  const [answer, setAnswer] = useState<{ scope: string; nothing: boolean | null } | null>(null);
  useEffect(() => {
    if (!enabled || !scope) return undefined;
    let latest = 0;
    const read = () => {
      const request = ++latest;
      const stamp = accountReadStamp();
      const settle = (nothing: boolean | null) => {
        if (request !== latest || !isAccountReadCurrent(stamp)) return;
        // A later read that can't tell keeps what the last one said.
        setAnswer((last) => (last?.scope === scope && nothing == null ? last : { scope, nothing }));
      };
      void readCloudNothingSignedIn().then(settle, (error: unknown) => {
        settle(null);
        captureError(error, { level: "warning", handled: true, fingerprint: ["home-composer", "cloud-sign-ins-read"] });
      });
    };
    read();
    // Back from Settings in the browser, where no change event reaches this window.
    window.addEventListener("focus", read);
    const offLogins = window.ade?.providerLogins?.onChanged?.(read);
    const offKeys = window.ade?.cloud?.onCloudSignInChanged?.(read);
    return () => {
      latest = -1;
      window.removeEventListener("focus", read);
      offLogins?.();
      offKeys?.();
    };
  }, [enabled, scope]);
  const current = scope && answer?.scope === scope ? answer : null;
  return { nothingSignedIn: current?.nothing ?? null, reading: enabled && Boolean(scope) && !current };
}
