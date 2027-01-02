import { useEffect, useState } from "react";
import { captureError } from "../../../shared/sentry/capture";
import { cloudNothingSignedIn, cloudSignInFactsOfAccount, cloudSignInFactsOfSignIns } from "../../../shared/freeModels";
import { isWebClientMode } from "../../lib/webClientMode";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { readAdeCloudSignInParts } from "../settings/providers/cloud/adeCloudProviderSignIn";

async function readNow(): Promise<boolean | null> {
  if (isWebClientMode()) {
    const signIns = window.ade?.cloudLaunches?.signIns;
    return signIns ? cloudNothingSignedIn(cloudSignInFactsOfSignIns(await signIns())) : null;
  }
  const { account, saved } = await readAdeCloudSignInParts();
  return account.state === "ok" ? cloudNothingSignedIn(cloudSignInFactsOfAccount(account.status, saved)) : null;
}

/** The prompt box and the setup list ask at the same moments (Home opens, the window is used again): one read answers both. */
const SHARED_READ_MS = 5_000;
let shared: { at: number; answer: Promise<boolean | null>; changed: boolean } | null = null;
registerAccountOwnedCache("home: cloud sign-ins read", () => {
  shared = null;
});

/**
 * Whether the account has nothing of its own to run a DAEX Cloud chat with, as a Work draft asks it. Null: not known.
 * `changed`: a sign-in or key just changed, so an earlier read can't answer.
 */
export function readCloudNothingSignedIn(changed = false): Promise<boolean | null> {
  if (shared && (changed ? shared.changed : Date.now() - shared.at < SHARED_READ_MS)) return shared.answer;
  const read = { at: Date.now(), answer: readNow(), changed };
  shared = read;
  // Everyone who hears of the one change does so in the same moment.
  if (changed) queueMicrotask(() => { read.changed = false; });
  read.answer.catch(() => { if (shared === read) shared = null; });
  return read.answer;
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
    const read = (changed: boolean) => {
      const request = ++latest;
      const stamp = accountReadStamp();
      const settle = (nothing: boolean | null) => {
        if (request !== latest || !isAccountReadCurrent(stamp)) return;
        // A later read that can't tell keeps what the last one said.
        setAnswer((last) => (last?.scope === scope && nothing == null ? last : { scope, nothing }));
      };
      void readCloudNothingSignedIn(changed).then(settle, (error: unknown) => {
        settle(null);
        captureError(error, { level: "warning", handled: true, fingerprint: ["home-composer", "cloud-sign-ins-read"] });
      });
    };
    const again = () => read(false);
    const onChange = () => read(true);
    again();
    // Back from Settings in the browser, where no change event reaches this window.
    window.addEventListener("focus", again);
    const offLogins = window.ade?.providerLogins?.onChanged?.(onChange);
    const offKeys = window.ade?.cloud?.onCloudSignInChanged?.(onChange);
    return () => {
      latest = -1;
      window.removeEventListener("focus", again);
      offLogins?.();
      offKeys?.();
    };
  }, [enabled, scope]);
  const current = scope && answer?.scope === scope ? answer : null;
  return { nothingSignedIn: current?.nothing ?? null, reading: enabled && Boolean(scope) && !current };
}
