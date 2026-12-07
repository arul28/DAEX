import dns from "node:dns";
import net from "node:net";

/**
 * Why an agent CLI could not look a host up, read by asking twice: once the way
 * the CLI does (the OS resolver, `getaddrinfo`, which on macOS goes through
 * mDNSResponder and its cache), once straight to the DNS servers (c-ares,
 * which skips that cache). The OS failing while the servers answer is a stuck
 * local entry: macOS's mDNSResponder can keep one for a single name (seen for
 * `chatgpt.com`) until its cache is flushed, while browsers, which resolve on
 * their own path, keep working. Both failing is no network or no DNS at all.
 */
export type HostLookupDiagnosis = "ok" | "system_cache" | "unresolvable";

/** The words a failed name lookup carries, across reqwest, Node and the three OSes. */
const LOOKUP_FAILURE =
  /failed to lookup address information|nodename nor servname|\bdns error\b|getaddrinfo|\bENOTFOUND\b|\bEAI_AGAIN\b|name or service not known|temporary failure in name resolution|no such host is known/i;

/** Whether an error's text says a host name could not be looked up. */
export function isHostLookupFailureText(text: string): boolean {
  return LOOKUP_FAILURE.test(text);
}

/** A stuck lookup answers only after mDNSResponder's own ~30 s wait; ours is shorter. */
const PROBE_TIMEOUT_MS = 5_000;
/** A diagnosis holds this long, so a retry loop asks once, not on every attempt. */
const RESULT_TTL_MS = 60_000;

export type HostLookupProbe = {
  /** The OS resolver, the path the agent CLI takes. */
  system(host: string): Promise<unknown>;
  /** The DNS servers directly, past the OS cache. Resolves to the addresses found. */
  direct(host: string): Promise<readonly string[]>;
};

const defaultProbe: HostLookupProbe = {
  system: (host) => dns.promises.lookup(host),
  direct: async (host) => {
    const resolver = new dns.promises.Resolver({ timeout: 2_000, tries: 2 });
    try {
      const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
      return results.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
    } finally {
      resolver.cancel();
    }
  },
};

/** Settles true when `promise` resolves to something within `ms`, false on a rejection or the time running out. */
async function succeedsWithin<T>(promise: Promise<T>, ms: number, accept: (value: T) => boolean): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(accept, () => false), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const results = new Map<string, { at: number; result: HostLookupDiagnosis }>();
const inflight = new Map<string, Promise<HostLookupDiagnosis>>();

async function probeHost(host: string, probe: HostLookupProbe): Promise<HostLookupDiagnosis> {
  if (await succeedsWithin(probe.system(host), PROBE_TIMEOUT_MS, () => true)) return "ok";
  const direct = await succeedsWithin(probe.direct(host), PROBE_TIMEOUT_MS, (addresses) => addresses.length > 0);
  return direct ? "system_cache" : "unresolvable";
}

/**
 * Diagnoses `host`, once per host at a time and cached for a minute. A stuck
 * OS lookup holds one libuv worker until the OS gives up; the single flight
 * keeps that to one. IP literals are always `ok`.
 */
export function diagnoseHostLookup(
  host: string,
  probe: HostLookupProbe = defaultProbe,
  now: () => number = Date.now,
): Promise<HostLookupDiagnosis> {
  const key = host.trim().toLowerCase();
  if (!key || net.isIP(key)) return Promise.resolve("ok");
  const cached = results.get(key);
  if (cached && now() - cached.at < RESULT_TTL_MS) return Promise.resolve(cached.result);
  const running = inflight.get(key);
  if (running) return running;
  const run = probeHost(key, probe)
    .catch((): HostLookupDiagnosis => "ok")
    .then((result) => {
      results.set(key, { at: now(), result });
      return result;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}

/** A diagnosis still fresh in the cache, without probing. */
export function cachedHostLookupDiagnosis(host: string, now: () => number = Date.now): HostLookupDiagnosis | null {
  const cached = results.get(host.trim().toLowerCase());
  return cached && now() - cached.at < RESULT_TTL_MS ? cached.result : null;
}

/** The command that clears the OS resolver's cache, for the person to run. */
export function flushDnsCacheCommand(platform: NodeJS.Platform = process.platform): string | null {
  switch (platform) {
    case "darwin":
      return "sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder";
    case "win32":
      return "ipconfig /flushdns";
    case "linux":
      return "resolvectl flush-caches";
    default:
      return null;
  }
}

/** One plain sentence pair for a failed lookup, or null when the lookup works. */
export function describeHostLookupFailure(
  host: string,
  diagnosis: HostLookupDiagnosis,
  agent: string,
  platform: NodeJS.Platform = process.platform,
): { title: string; body: string; nextAction: string } | null {
  if (diagnosis === "ok") return null;
  const computer = platform === "darwin" ? "This Mac" : "This computer";
  if (diagnosis === "unresolvable") {
    return {
      title: `Can't look up ${host}`,
      body: `${computer} can't find ${host} right now, so ${agent} can't connect.`,
      nextAction: "Check your internet connection, VPN or DNS settings, then retry.",
    };
  }
  const command = flushDnsCacheCommand(platform);
  return {
    title: `${computer} can't look up ${host}`,
    body: `${agent} can't connect because ${platform === "darwin" ? "this Mac" : "this computer"}'s DNS lookup for ${host} is failing, while DNS servers answer it fine. That is usually a stuck entry in the system's DNS cache, often after a VPN or Tailscale reconnect.`,
    nextAction: command
      ? `Run \`${command}\` in a terminal, then retry. If it comes back, check your VPN, Tailscale or DNS filter app.`
      : "Restart your network connection or computer, then retry.",
  };
}
