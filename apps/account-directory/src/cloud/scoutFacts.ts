/**
 * What the push relay knows of an account's DAEX Scouts: it keeps the
 * account's settings, with each scout's home (`bots.home.<id>`) and deletion
 * (`bots.deleted.<id>`). Read with directory provenance
 * (`POST /directory/scouts/release-facts`), so the cron and a server move can
 * ask with no person's token. Nothing is changed there from here.
 */
import { relayFetch, type RelayEnv } from "./accountVault";
import { logCloud, reportCloudFailure, type CloudEnv } from "./store";

const RELAY_TIMEOUT_MS = 8_000;

export type ScoutFactsRelay = { base: string; fetch: typeof fetch; secret: string };
export type AccountScoutFacts = {
  deleted: Set<string>;
  cloudHomes: Array<{ botId: string; instanceId: string | null; machineKey: string | null }>;
  /** The scouts whose home is a computer by its device (`daex scouts create --home this` names a DAEX Cloud one so too); none from an older relay. */
  machineHomes: Array<{ botId: string; deviceId: string }>;
};

/** The relay the facts come from, or null where none is set up (no scouts are kept there). */
export function scoutFactsRelay(env: CloudEnv): ScoutFactsRelay | null {
  const relayEnv = env as RelayEnv;
  const relay = relayFetch(relayEnv);
  const secret = relayEnv.DIRECTORY_AUTH_SECRET?.trim();
  return relay && secret ? { ...relay, secret } : null;
}

/** The relay's answer by account, or null when it didn't answer (an older relay, a failure). */
export async function askScoutFacts(relay: ScoutFactsRelay, accounts: ReadonlyMap<string, ReadonlySet<string>>): Promise<Map<string, AccountScoutFacts> | null> {
  let deadline: AbortSignal | undefined;
  try {
    const requestBody = JSON.stringify({ accounts: [...accounts].map(([userId, botIds]) => ({ userId, botIds: [...botIds] })) });
    deadline = AbortSignal.timeout(RELAY_TIMEOUT_MS);
    const response = await relay.fetch(`${relay.base}/directory/scouts/release-facts`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", "x-ade-directory-auth": relay.secret },
      body: requestBody,
      redirect: "manual",
      signal: deadline,
    });
    const body = await response.json().catch(() => null) as { ok?: unknown; accounts?: unknown } | null;
    if (!response.ok || body?.ok !== true || !Array.isArray(body.accounts)) {
      logCloud("cloud.bot_release_check_refused", { status: response.status });
      return null;
    }
    const out = new Map<string, AccountScoutFacts>();
    for (const raw of body.accounts as Array<Record<string, unknown> | null>) {
      if (!raw || typeof raw.userId !== "string" || !Array.isArray(raw.deleted) || !Array.isArray(raw.cloudHomes)) continue;
      out.set(raw.userId, {
        deleted: new Set(raw.deleted.filter((id): id is string => typeof id === "string")),
        cloudHomes: (raw.cloudHomes as Array<Record<string, unknown> | null>).filter((home) => home && typeof home.botId === "string").map((home) => ({
          botId: home!.botId as string,
          instanceId: typeof home!.instanceId === "string" ? home!.instanceId : null,
          machineKey: typeof home!.machineKey === "string" ? home!.machineKey : null,
        })),
        machineHomes: (Array.isArray(raw.machineHomes) ? raw.machineHomes as Array<Record<string, unknown> | null> : [])
          .flatMap((home) => (typeof home?.botId === "string" && typeof home.deviceId === "string" ? [{ botId: home.botId, deviceId: home.deviceId }] : [])),
      });
    }
    return out;
  } catch (error) {
    reportCloudFailure("cloud.bot_release_check_failed", { error: error instanceof Error ? error.name : "unknown" }, "cloud", {
      scoutFactsFailure: deadline?.aborted ? "deadline_elapsed" : "other",
    });
    return null;
  }
}

/** The live scouts whose home names this computer: by its id, its account key or its device. */
export function homedOn(facts: AccountScoutFacts, computer: { instanceId: string; machineKey: string | null; deviceId: string | null }): string[] {
  const key = computer.machineKey?.trim().toLowerCase() || null;
  return [
    ...facts.cloudHomes.filter((home) => home.instanceId === computer.instanceId || (key != null && home.machineKey?.trim().toLowerCase() === key)),
    // By its device, or by its account key (`homeIsHere` in the CLI's `botHostRouter.ts`).
    ...facts.machineHomes.filter((home) => home.deviceId === computer.deviceId || (key != null && home.deviceId.trim().toLowerCase() === key)),
  ].map((home) => home.botId);
}

/** The device a computer signed in as (`BotHome.deviceId`), while its account row is there. */
export async function computerDeviceId(env: CloudEnv, userId: string, machineKey: string | null): Promise<string | null> {
  if (!machineKey) return null;
  return (await env.DB.prepare("select device_id from machines where user_id = ? and machine_key = ?").bind(userId, machineKey).first<{ device_id: string | null }>())?.device_id ?? null;
}

/**
 * The live scouts whose home names this computer (`homedOn`): its own scout,
 * and any other the person moved onto it. Null where no relay is set up.
 * Throws when the relay didn't answer: a caller that would leave a scout
 * behind must not read that as none.
 */
export async function scoutsHomedOn(env: CloudEnv, userId: string, computer: { instanceId: string; machineKey: string | null }): Promise<string[] | null> {
  const relay = scoutFactsRelay(env);
  if (!relay) return null;
  const facts = (await askScoutFacts(relay, new Map([[userId, new Set<string>()]])))?.get(userId);
  if (!facts) throw new Error("DAEX couldn't check which Scouts live on this computer.");
  return homedOn(facts, { ...computer, deviceId: await computerDeviceId(env, userId, computer.machineKey) });
}
