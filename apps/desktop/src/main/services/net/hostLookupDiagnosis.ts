/**
 * Why an agent CLI could not look a host up, read by asking twice: once the way
 * the CLI does (the OS resolver, `getaddrinfo`, which on macOS goes through
 * mDNSResponder and its cache), once straight to the DNS servers (c-ares,
 * which skips that cache). The OS failing while the servers answer is a stuck
 * local entry: macOS's mDNSResponder can keep one for a single name (seen for
 * `chatgpt.com`) until its cache is flushed, while browsers, which resolve on
 * their own path, keep working. Both failing is no network or no DNS at all.
 */
import dns from "node:dns";
import net from "node:net";
import { withTimeout } from "../shared/withTimeout";

export type HostLookupDiagnosis = "ok" | "system_cache" | "unresolvable";

/** The words a failed name lookup carries, across reqwest, Node and the three OSes. */
export const HOST_LOOKUP_FAILURE =
  /failed to lookup address information|nodename nor servname|\bdns error\b|getaddrinfo|\bENOTFOUND\b|\bEAI_AGAIN\b|name or service not known|temporary failure in name resolution|no such host is known/i;

/** Whether an error's text says a host name could not be looked up. */
export function isHostLookupFailureText(text: string): boolean {
  return HOST_LOOKUP_FAILURE.test(text);
}

/** A stuck lookup answers only after mDNSResponder's own ~30 s wait; ours is shorter. */
const PROBE_TIMEOUT_MS = 5_000;
/** A diagnosis holds this long, so a retry loop asks once, not on every attempt. */
const DIAGNOSIS_TTL_MS = 60_000;

/**
 * Whether the DNS servers answer `host` with an address. The first family to
 * answer settles it, so a slow AAAA query cannot hide a working A record.
 * c-ares doubles its wait per try: 1.5 s + 3 s stays inside `PROBE_TIMEOUT_MS`.
 */
async function resolvesDirectly(host: string): Promise<boolean> {
  const resolver = new dns.promises.Resolver({ timeout: 1_500, tries: 2 });
  const answered = (query: Promise<string[]>) => query.then((addresses) => {
    if (addresses.length === 0) throw new Error("no addresses");
    return true;
  });
  try {
    return await Promise.any([answered(resolver.resolve4(host)), answered(resolver.resolve6(host))]);
  } catch {
    // Every family failed or came back empty: the servers do not know the host.
    return false;
  } finally {
    resolver.cancel();
  }
}

async function probeHost(host: string): Promise<HostLookupDiagnosis> {
  if ((await withTimeout(dns.promises.lookup(host), PROBE_TIMEOUT_MS)) !== null) return "ok";
  return (await withTimeout(resolvesDirectly(host), PROBE_TIMEOUT_MS)) ? "system_cache" : "unresolvable";
}

const diagnosisCache = new Map<string, { at: number; diagnosis: HostLookupDiagnosis }>();
const inflight = new Map<string, Promise<HostLookupDiagnosis>>();

function cacheKey(host: string): string {
  return host.trim().toLowerCase();
}

/** A diagnosis still fresh in the cache, without probing. */
export function cachedHostLookupDiagnosis(host: string): HostLookupDiagnosis | null {
  const cached = diagnosisCache.get(cacheKey(host));
  return cached && Date.now() - cached.at < DIAGNOSIS_TTL_MS ? cached.diagnosis : null;
}

/**
 * Diagnoses `host`, one probe per host at a time, cached for a minute. A stuck
 * OS lookup holds a libuv worker until the OS gives up (~30 s), past our 5 s
 * wait; the cache keeps a retry loop from starting another one meanwhile.
 * IP literals are always `ok`.
 */
export function diagnoseHostLookup(host: string): Promise<HostLookupDiagnosis> {
  const key = cacheKey(host);
  if (!key || net.isIP(key)) return Promise.resolve("ok");
  const cached = cachedHostLookupDiagnosis(key);
  if (cached) return Promise.resolve(cached);
  const running = inflight.get(key);
  if (running) return running;
  const run = probeHost(key)
    .then((diagnosis) => {
      diagnosisCache.set(key, { at: Date.now(), diagnosis });
      return diagnosis;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}
