/**
 * Which provider runs an account's phone, and the start that fails over along
 * the route. `phones.ts` owns everything else (rows, minutes, access, routes).
 *
 * The order is fixed: NoMac first, Revyl second, and Revyl only on a paid
 * plan, as the fallback when NoMac refuses. A free plan's phone is NoMac's
 * alone; when NoMac refuses it, the person is told the phone is busy. A paid
 * plan's Revyl use stops at the plan's own price each period
 * (`revylLimitMicros`), so a paying account's phones never cost more at
 * Revyl than it pays (app builds: `deviceBuildLimitMicros`); past it, a refusal is the same busy answer with no upgrade line. A tester
 * (on the iPhone's beta list) may pick one provider for every phone of theirs
 * (`cloud_phone_beta.provider`, set from a beta app's toggle,
 * `POST /cloud/phone/provider`): only that one, never another quietly.
 *
 * A start that needs an ability (`needs`) or a model only some providers have
 * goes to one that has it (`routeForNeeds`, owner 2026-12-03, bringing back
 * #2451's routing by need): NoMac when it can, else Revyl, on a paid plan
 * only and within the same per-period Revyl limit. Free is refused with what
 * a paid plan does and what it can try instead, never a dead end.
 *
 * A start that names build tools its project needs (`builds`) leaves out a
 * provider found without one in the last day (`buildGaps`), so a Metal app
 * goes where Metal builds. When that leaves the plan nothing, it is told why
 * (`buildRefusal`): on Free, that a paid plan's iPhone can build it.
 */
import {
  CLOUD_PHONE_ABILITY_WORDS,
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_PROVIDER_DEVICES,
  CLOUD_PHONE_BUILD_GAP_MS,
  CLOUD_PHONE_BUILD_NEED_WORDS,
  CLOUD_PHONE_PROVIDER_ABILITIES,
  cloudPhoneLacks,
  isCloudPhoneProvider,
  normalizeCloudPhoneSlot,
  providersNeverBuilding,
  type CloudPhoneAbility,
  type CloudPhoneBuildNeed,
  type CloudPhoneDevice,
  type CloudPhoneProvider,
} from "./contract";
import { ACCOUNT_DELETED_MESSAGE } from "./deletedAccount";
import { fail } from "./http";
import { NOMAC_PHONE } from "./phoneNomac";
import type { PhoneProviderServer, PhoneStarted } from "./phoneProvider";
import { REVYL_MICROS_PER_SECOND, REVYL_PHONE } from "./phoneRevyl";
import { REVYL_BUILD_MAX_SECONDS } from "./phoneRevylBuild";
import { logCloud, reportCloudFailure, type CloudEnv } from "./store";

export const PHONE_PROVIDERS: Record<CloudPhoneProvider, PhoneProviderServer> = { nomac: NOMAC_PHONE, revyl: REVYL_PHONE };

/** The order a phone tries providers in: NoMac, then Revyl. */
const PROVIDER_ORDER: readonly CloudPhoneProvider[] = ["nomac", "revyl"];

/**
 * The providers a start's client says it can drive (`providers` in its body).
 * Every client drives NoMac; a brain from before Revyl sends no list, so it
 * never gets a Revyl phone it can't use (an empty token and `apiBase`).
 */
export function clientDrives(value: unknown): (provider: CloudPhoneProvider) => boolean {
  const listed = Array.isArray(value) ? value.filter(isCloudPhoneProvider) : [];
  return (provider) => provider === "nomac" || listed.includes(provider);
}

/** "run an app's tests and shake". */
export const abilityWords = (abilities: readonly CloudPhoneAbility[]): string => {
  const words = abilities.map((ability) => CLOUD_PHONE_ABILITY_WORDS[ability]);
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0] ?? "";
};

/**
 * Why a start went where it did (logs, PostHog): see `CloudPhoneEvent.route`.
 * `busy`: a refusal of the whole route is told as the busy answer, a free
 * plan's (no fallback) with the paid plans' line, a paid plan's past its
 * Revyl limit without it.
 */
export type PhoneRoute = { order: CloudPhoneProvider[]; reason: "choice" | "default" | "need"; busy: "free" | "paid" | null };

/** A phone NoMac turned away with no fallback left: on Free, with the plan that has one. */
export const phoneBusy = (plan: "free" | "paid" = "free"): Response =>
  fail(
    "phone_busy",
    plan === "free"
      ? "The DAEX Cloud iPhone is busy right now because of heavy use. Try again in a few minutes, or move to a paid plan for priority access."
      : "The DAEX Cloud iPhone is busy right now because of heavy use. Try again in a few minutes.",
    503,
  );

/**
 * What a paid account's phones may cost ADE at Revyl in one billing period:
 * the plan's own price (owner, 2026-11-25), so about 80 minutes on Plus, 330
 * on Pro and 830 on Max. Internal: never shown or named to the person.
 */
export const revylLimitMicros = (priceUsd: number): number => Math.round(priceUsd * 1_000_000);

/**
 * What install links and TestFlight builds may cost DAEX at Revyl in one
 * period: the plan's price, and never under $10 (about 166 minutes), so Plus
 * gets no less than Free (owner, 2026-12-26). Internal, like the limit above.
 */
export const deviceBuildLimitMicros = (priceUsd: number): number => revylLimitMicros(Math.max(10, priceUsd));

/**
 * What the account's Revyl use cost ADE since `periodStart`: its phones, each
 * at least for the time it ran (a live one until now, an ended one until it
 * ended), since Revyl's bill fills in only after a later settle read; and its
 * builds on Revyl's runners (`cloud_phone_builds`), with a phone up or not,
 * each for what it ran (a running one until now, never past a build's
 * longest), at the same rate.
 */
async function revylUsage(env: Pick<CloudEnv, "DB">, userId: string, periodStart: number, now: number) {
  // One snapshot: a build finishing between two reads must never drop both its spend and its reservation.
  const row = await env.DB.prepare(`
    select
      (select coalesce(sum(max(cost_micros, max(0, (case when state = 'live' then ?1 else coalesce(ended_at, updated_at) end) - created_at) / 1000 * ?2)), 0)
        from cloud_phones where user_id = ?3 and provider = 'revyl' and created_at >= ?4)
      + (select coalesce(sum(case when ended_at is null then min(?5, max(0, ?1 - started_at) / 1000) else seconds end), 0) * ?2
        from cloud_phone_builds where user_id = ?3 and provider = 'revyl' and started_at >= ?4) as spent,
      (select coalesce(sum(max(0, min(?5, case when seconds > 0 then seconds else ?5 end) - max(0, ?1 - started_at) / 1000)), 0)
        from cloud_phone_builds where user_id = ?3 and provider = 'revyl' and ended_at is null) as reserved,
      (select count(*) from cloud_phones where user_id = ?3 and provider = 'revyl' and state = 'live') as phones
  `).bind(now, REVYL_MICROS_PER_SECOND, userId, periodStart, REVYL_BUILD_MAX_SECONDS)
    .first<{ spent: number; reserved: number; phones: number }>();
  if (!row) throw new Error("Missing Revyl allowance snapshot");
  return row;
}

export async function revylSpentMicros(env: Pick<CloudEnv, "DB">, userId: string, periodStart: number, now: number): Promise<number> {
  return (await revylUsage(env, userId, periodStart, now)).spent;
}

/** Uncommitted seconds, and the share available to one additional phone or runner. */
export async function revylBudget(env: Pick<CloudEnv, "DB">, userId: string, periodStart: number, now: number, limitMicros: number) {
  const { spent, reserved, phones } = await revylUsage(env, userId, periodStart, now);
  const seconds = Math.max(0, Math.floor((limitMicros - spent) / REVYL_MICROS_PER_SECOND) - reserved);
  return { seconds, reserved, phones, share: Math.floor(seconds / (phones + 1)) };
}

/** The provider a tester picked (`cloud_phone_beta.provider`), or null: the fixed order. */
export const pickedProviderOf = (provider: string | null | undefined): CloudPhoneProvider | null => (isCloudPhoneProvider(provider) ? provider : null);

/**
 * The providers the account's next phone may start on, in order: the
 * tester's pick alone, else NoMac, then Revyl on a paid plan with Revyl
 * minutes left this period (`revylOpen`). Each only where it can start
 * phones here and this client drives it.
 */
export function routeOf(
  env: CloudEnv,
  { picked, free, revylOpen = true }: { picked: CloudPhoneProvider | null; free: boolean; revylOpen?: boolean },
  drives: (provider: CloudPhoneProvider) => boolean,
): PhoneRoute | Response {
  const unavailable = (): Response => fail("phone_unavailable", "The DAEX Cloud iPhone can't start right now. Try again soon.", 503);
  if (picked) {
    if (!PHONE_PROVIDERS[picked].canStart(env)) return unavailable();
    if (!drives(picked)) return fail("phone_needs_update", "Update DAEX to use your DAEX Cloud iPhone.", 409);
    return { order: [picked], reason: "choice", busy: null };
  }
  const nomacOnly = free || !revylOpen;
  const order = (nomacOnly ? PROVIDER_ORDER.slice(0, 1) : PROVIDER_ORDER).filter((provider) => PHONE_PROVIDERS[provider].canStart(env) && drives(provider));
  const busy = free ? "free" : revylOpen ? null : "paid";
  if (!order.length) return busy ? phoneBusy(busy) : unavailable();
  return { order, reason: "default", busy };
}

/** Whether a provider's phone can do all of `needs` and be `device`. */
const canDo = (provider: CloudPhoneProvider, needs: readonly CloudPhoneAbility[], device: CloudPhoneDevice | undefined): boolean =>
  cloudPhoneLacks(provider, needs).length === 0 && (!device || CLOUD_PHONE_PROVIDER_DEVICES[provider].includes(device));

/**
 * What else to try when a cloud iPhone can't do an ability, after "Meanwhile":
 * the Mac's simulator does all of them; these name the cheaper ways.
 */
const INSTEAD: Readonly<Record<CloudPhoneAbility, string>> = {
  tests: "run the tests on a Mac (daex apple test there) or in CI",
  perf: "profile on a Mac with Instruments",
  uninstall: "install a fresh build over it, or start a new phone (each starts clean)",
  storekit: "test purchases on a Mac with the .storekit file",
  locale: "launch the app with -AppleLanguages (en) -AppleLocale en_US after -- to read it in another language",
  timezone: "pass the time zone to the app as a launch argument it reads",
  statusBar: "crop the status bar out of the screenshot",
  launchEnv: "pass the values as launch arguments after -- (the app reads them from UserDefaults)",
  shake: "call the shake handler from a debug launch argument",
  orientation: "check the landscape layout in a SwiftUI preview (#Preview(traits: .landscapeLeft)) or on an iPad",
  pinch: "use the app's own zoom buttons or a double tap",
  foldBook: "fold it open (daex apple fold open) for the inner screen flat",
  tunnel: "use a development server the app can already reach",
  network: "inspect network traffic through the app's logs or a local proxy",
  a11yAudit: "audit accessibility on a Mac with Accessibility Inspector",
  a11ySettings: "change accessibility settings on a Mac simulator",
  deviceState: "inspect UserDefaults and SQLite files on a Mac simulator",
};

/** "a Mac's simulator ...; or ...": what to try instead of `lacking`, with its limits. */
function insteadWords(lacking: readonly CloudPhoneAbility[]): string {
  const ways = [...new Set(lacking.map((ability) => INSTEAD[ability]))];
  return `Meanwhile: a Mac's simulator does all of it (daex devices use ios@<Mac> when the account has a Mac; daex machines list --projects --text lists them); or ${ways.join("; or ")}.`;
}

/**
 * The route for a start that needs abilities or a model: only providers that
 * can do the whole start, NoMac first. A paid plan reaches Revyl for what only
 * it does while its Revyl limit lasts (`revylOpen`); Free never does, and is
 * told what a paid plan's iPhone does and what it can try instead
 * (402 `phone_needs_paid`). A tester's pick is theirs: refused when it can't.
 * Never names a provider.
 */
export function routeForNeeds(
  env: CloudEnv,
  route: PhoneRoute,
  { needs, device, free, revylOpen, drives, strict = false }: {
    needs: readonly CloudPhoneAbility[];
    device?: CloudPhoneDevice;
    free: boolean;
    revylOpen: boolean;
    drives: (provider: CloudPhoneProvider) => boolean;
    strict?: boolean;
  },
): PhoneRoute | Response {
  if (!needs.length && !device) return route;
  const what = needs.length ? abilityWords(needs) : "";
  const model = device ? `be an ${device}` : "";
  const asked = [what, model].filter(Boolean).join(" and ");
  if (route.reason === "choice") {
    const picked = route.order[0]!;
    if (canDo(picked, needs, device)) return route;
    if (strict) {
      return fail("phone_lacks", `The cloud iPhone you picked for testing can't ${asked}. Pick Auto (daex cloud phone-provider auto) to get one that can.`, 409);
    }
    // Soft preference fallback: when the tester's preferred provider genuinely lacks the requested capability,
    // fall back cleanly to another startable provider that supports it (still honoring plan gating).
  } else if (route.order.every((provider) => canDo(provider, needs, device)) && route.order.length) {
    return route;
  }
  const startable = PROVIDER_ORDER.filter((provider) => PHONE_PROVIDERS[provider].canStart(env) && drives(provider));
  const capable = startable.filter((provider) => canDo(provider, needs, device));
  if (!capable.length) {
    // No one phone does it all: each part on its own phone.
    const parts = startable.map((provider) => cloudPhoneLacks(provider, needs)).filter((lacking) => lacking.length);
    const lacking = parts.length ? parts.reduce((least, next) => (next.length < least.length ? next : least)) : needs;
    return fail("phone_lacks", `No DAEX Cloud iPhone can ${asked} at once. Do it in two goes: leave out what needs ${abilityWords(lacking)}, and do that on its own phone (daex apple stop, then run it again). ${insteadWords(lacking)}`, 409);
  }
  if (free) {
    if (capable.includes("nomac")) return { ...route, order: ["nomac"], reason: route.reason === "choice" ? "need" : route.reason };
    const lacking = cloudPhoneLacks("nomac", needs);
    return fail(
      "phone_needs_paid",
      `This needs a cloud iPhone that can ${asked}. On the Free plan the DAEX Cloud iPhone can't; the paid plans' can (pick one in Settings › DAEX Cloud). ${insteadWords(lacking)} The Free plan's iPhone still does everything else (daex apple status lists it).`,
      402,
    );
  }
  const order = capable.filter((provider) => provider !== "revyl" || revylOpen);
  if (!order.length) {
    // People read this busy answer in chat and on the phone: plain words, no commands. A caller that wants a hint keys it off the code.
    return fail("phone_busy", `The DAEX Cloud iPhone that can ${asked} is busy for this account right now. Try again later.`, 503);
  }
  // A paid start that goes past the preferred/default provider for a need: a refusal there is the provider's own answer, never the busy one.
  return { order, reason: order[0] === route.order[0] ? route.reason : "need", busy: order.includes("nomac") ? route.busy : null };
}

/**
 * With no phone running, what a new phone can do on this plan beyond the
 * route's first when a start needs it (`onRequest`), and what only a paid
 * plan's can (`paidOnly`). With soft preference fallback, even a tester's pick
 * reaches the other provider's abilities on request.
 */
export function abilitiesByRequest(env: CloudEnv, picked: CloudPhoneProvider | null, free: boolean): { onRequest: CloudPhoneAbility[]; paidOnly: CloudPhoneAbility[] } {
  const first = nextAbilities(env, picked);
  const startable = PROVIDER_ORDER.filter((provider) => PHONE_PROVIDERS[provider].canStart(env));
  const beyond = (providers: readonly CloudPhoneProvider[]): CloudPhoneAbility[] =>
    [...new Set(providers.flatMap((provider) => CLOUD_PHONE_PROVIDER_ABILITIES[provider]))].filter((ability) => !first.includes(ability));
  const paid = beyond(startable);
  return free ? { onRequest: beyond(startable.filter((provider) => provider === "nomac")), paidOnly: paid } : { onRequest: paid, paidOnly: [] };
}

/** What the account's next phone can do beyond the basics: the first provider its route tries. */
export function nextAbilities(env: CloudEnv, picked: CloudPhoneProvider | null): CloudPhoneAbility[] {
  const first = picked ?? PROVIDER_ORDER.find((provider) => PHONE_PROVIDERS[provider].canStart(env)) ?? "nomac";
  return [...CLOUD_PHONE_PROVIDER_ABILITIES[first]];
}

/**
 * How long a start whose answer was lost (`definitelyRefused` false) holds the
 * account's next starts to its provider. Its phone may be coming up there with
 * no row: a start on that provider finds it (each answers the account's running
 * phone) and saves it; one elsewhere would bill a second. Past this, a phone
 * nobody drove has ended on its idle limit (a start's few minutes plus
 * `CLOUD_PHONE_IDLE_SECONDS`).
 */
export const UNSURE_START_MS = 15 * 60_000;

/** The account's lost start (migration 0057): the provider (and optional `:slot`) and when. */
type UnsureStart = { phone_start_unsure?: string | null; phone_start_unsure_at?: number | null };

export function encodeUnsureStart(provider: CloudPhoneProvider, slot: string): string {
  return slot === CLOUD_PHONE_DEFAULT_SLOT ? provider : `${provider}:${slot}`;
}

function parseUnsureStart(raw: string | null | undefined): { provider: CloudPhoneProvider; slot: string } | null {
  if (typeof raw !== "string" || !raw) return null;
  const colon = raw.indexOf(":");
  if (colon === -1) return isCloudPhoneProvider(raw) ? { provider: raw, slot: CLOUD_PHONE_DEFAULT_SLOT } : null;
  const provider = raw.slice(0, colon);
  const slot = normalizeCloudPhoneSlot(raw.slice(colon + 1));
  return isCloudPhoneProvider(provider) && slot ? { provider, slot } : null;
}

/** Active lost start (`provider` + `slot`) still within its recovery window, or null. */
export function unsureStartOf(account: UnsureStart, now: number): { provider: CloudPhoneProvider; slot: string } | null {
  if ((account.phone_start_unsure_at ?? 0) <= now - UNSURE_START_MS) return null;
  return parseUnsureStart(account.phone_start_unsure);
}

/** The route held to the provider a lost start may have made a phone at (for the same slot), or refused when it can't go there. */
export function heldToUnsureStart(route: PhoneRoute, account: UnsureStart, now: number, slot: string = CLOUD_PHONE_DEFAULT_SLOT): PhoneRoute | Response {
  const unsure = unsureStartOf(account, now);
  if (!unsure || unsure.slot !== slot) return route;
  if (route.order.includes(unsure.provider)) return { ...route, order: [unsure.provider] };
  return fail("phone_unavailable", "Your last DAEX Cloud iPhone start didn't finish answering, and that phone may still be coming up. Try again in a few minutes.", 503);
}

type StartInput = Parameters<PhoneProviderServer["start"]>[1];

/**
 * A start's answer that says no phone was made (refused: a bad key, no
 * credit, full, busy), so the next provider may try. A 502/504 (timeout/5xx)
 * or 409 (already running/starting/conflict) may mean a phone is ALREADY running
 * or coming up; failing over to a second provider there would bill both, so it is final.
 */
export const definitelyRefused = (answer: Response): boolean => answer.status !== 502 && answer.status !== 504 && answer.status !== 409;

export type StartReservationRow = {
  user_id: string;
  slot: string;
  provider: string;
  device: string | null;
  idempotency_key: string;
  label?: string | null;
  provider_phone_id?: string | null;
  requested_minutes?: number | null;
  rate_milli?: number | null;
  deleted_tombstone?: number;
  attempts?: number;
  next_attempt_at?: number;
  claim_token?: string | null;
  claim_until?: number | null;
  created_at: number;
  updated_at: number;
};

/**
 * Starts the phone on the first provider of the route that starts one. One
 * that definitely refused hands the start to the next; the last answer is
 * the reply. `reason` is `failover` when the phone started past the route's
 * first provider.
 *
 * Persists a durable provider-specific start reservation + `phone_start_unsure`
 * BEFORE dispatching to the provider, reads back the persisted reservation as the
 * single authoritative dispatch identity (provider, device, minutes, idempotency_key),
 * and leaves it in place on success so `phones.ts` clears it atomically with `savePhone`.
 */
export async function startOnRoute(
  env: CloudEnv,
  route: PhoneRoute,
  userId: string,
  input: StartInput & { rateMilli?: number | null },
  options: { priorUnsure?: { provider: CloudPhoneProvider; slot: string } | null; existingReservation?: StartReservationRow | null } = {},
): Promise<
  { started: PhoneStarted; provider: CloudPhoneProvider; reason: PhoneRoute["reason"] | "failover"; reservation: StartReservationRow } | Response
> {
  const answer = await startAlongRoute(env, route, userId, input, options);
  // A phone with no fallback left: a refusal (never a lost answer, which may hide a phone) reads as busy.
  if (answer instanceof Response && route.busy && definitelyRefused(answer)) {
    logCloud("cloud.phone_start_busy", { userId, status: answer.status, plan: route.busy });
    return phoneBusy(route.busy);
  }
  return answer;
}

async function startAlongRoute(
  env: CloudEnv,
  route: PhoneRoute,
  userId: string,
  input: StartInput & { rateMilli?: number | null },
  options: { priorUnsure?: { provider: CloudPhoneProvider; slot: string } | null; existingReservation?: StartReservationRow | null } = {},
): Promise<
  { started: PhoneStarted; provider: CloudPhoneProvider; reason: PhoneRoute["reason"] | "failover"; reservation: StartReservationRow } | Response
> {
  let refused: Response | null = null;
  const freshThreshold = input.now - UNSURE_START_MS;
  for (const [index, provider] of route.order.entries()) {
    const existing = options.existingReservation
      && options.existingReservation.provider === provider
      && (options.existingReservation.deleted_tombstone ?? 0) === 0
      && options.existingReservation.updated_at > freshThreshold
      ? options.existingReservation
      : null;
    const hadPriorUnsure = options.priorUnsure?.provider === provider && options.priorUnsure.slot === input.slot;
    const effectiveRequestedDevice: CloudPhoneDevice = input.device ?? "iphone";
    const proposedKey = existing?.idempotency_key ?? `ade-phone-${userId}-${input.slot}-${input.lastPhoneId ?? "first"}-${crypto.randomUUID()}`;
    const encodedUnsure = encodeUnsureStart(provider, input.slot);
    // Persist the pending start reservation atomically fenced on:
    // 1. Live account (`deleted_at is null`),
    // 2. Absence of any active StoreKit mutation lock for Revyl starts (#25 — eliminates check-then-insert TOCTOU!),
    // 3. Absence of an active cron reconciliation claim (`claim_until <= now`) (#6),
    // 4. Never overwriting an unresolved reservation that already recorded a `provider_phone_id` (age alone must not erase billable history!),
    // and read back the persisted reservation in the SAME D1 batch as the single authoritative dispatch identity (#5).
    const isRevyl = provider === "revyl" ? 1 : 0;
    const nextAttemptDelayMs = 6 * 60_000;
    const [resInsert, accountFence, persistedRes, activeLockRes] = await env.DB.batch([
      env.DB.prepare(`
        insert into cloud_phone_start_reservations (
          user_id, slot, provider, device, idempotency_key, label, provider_phone_id, requested_minutes, rate_milli,
          deleted_tombstone, attempts, next_attempt_at, created_at, updated_at
        )
        select ?, ?, ?, ?, ?, ?, null, ?, ?, 0, 0, ?, ?, ?
        where exists (select 1 from cloud_accounts where user_id = ? and deleted_at is null)
          and (? = 0 or not exists (select 1 from cloud_phone_storekit_locks where user_id = ? and locked_until > ?))
        on conflict(user_id, slot) do update set
          provider = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and cloud_phone_start_reservations.provider_phone_id is not null
              then cloud_phone_start_reservations.provider
            else excluded.provider
          end,
          device = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then coalesce(cloud_phone_start_reservations.device, excluded.device)
            else excluded.device
          end,
          idempotency_key = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then cloud_phone_start_reservations.idempotency_key
            else excluded.idempotency_key
          end,
          label = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then coalesce(cloud_phone_start_reservations.label, excluded.label)
            else excluded.label
          end,
          provider_phone_id = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then cloud_phone_start_reservations.provider_phone_id
            else null
          end,
          requested_minutes = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then coalesce(cloud_phone_start_reservations.requested_minutes, excluded.requested_minutes)
            else excluded.requested_minutes
          end,
          rate_milli = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then coalesce(cloud_phone_start_reservations.rate_milli, excluded.rate_milli)
            else excluded.rate_milli
          end,
          deleted_tombstone = 0,
          next_attempt_at = max(cloud_phone_start_reservations.next_attempt_at, excluded.next_attempt_at),
          created_at = case
            when cloud_phone_start_reservations.deleted_tombstone = 0
              and (
                cloud_phone_start_reservations.provider_phone_id is not null
                or (cloud_phone_start_reservations.provider = excluded.provider and cloud_phone_start_reservations.updated_at > ?)
              )
              then cloud_phone_start_reservations.created_at
            else excluded.created_at
          end,
          updated_at = excluded.updated_at
        where (cloud_phone_start_reservations.claim_until is null or cloud_phone_start_reservations.claim_until <= ?)
          and (? = 0 or not exists (select 1 from cloud_phone_storekit_locks where user_id = ? and locked_until > ?))
      `).bind(
        userId, input.slot, provider, effectiveRequestedDevice, proposedKey, provider === "nomac" ? input.label : null,
        input.minutes, input.rateMilli ?? null, input.now + nextAttemptDelayMs, input.now, input.now,
        userId, isRevyl, userId, input.now,
        freshThreshold, freshThreshold, freshThreshold, freshThreshold, freshThreshold, freshThreshold, freshThreshold,
        input.now, isRevyl, userId, input.now,
      ),
      env.DB.prepare(`
        update cloud_accounts set phone_start_unsure = ?, phone_start_unsure_at = ?
        where user_id = ? and deleted_at is null
          and (? = 0 or not exists (select 1 from cloud_phone_storekit_locks where user_id = ? and locked_until > ?))
          and not exists (
            select 1 from cloud_phone_start_reservations
            where user_id = ? and slot = ? and claim_until is not null and claim_until > ?
          )
      `).bind(encodedUnsure, input.now, userId, isRevyl, userId, input.now, userId, input.slot, input.now),
      env.DB.prepare("select * from cloud_phone_start_reservations where user_id = ? and slot = ?").bind(userId, input.slot),
      env.DB.prepare("select 1 as locked from cloud_phone_storekit_locks where user_id = ? and locked_until > ?").bind(userId, input.now),
    ]);
    if (provider === "revyl" && (activeLockRes?.results?.length ?? 0) > 0) {
      return fail("phone_storekit_conflict", "StoreKit configuration is currently being updated on another cloud iPhone slot. Try again in a moment.", 409);
    }
    const persisted = (persistedRes?.results?.[0] as StartReservationRow | undefined) ?? null;
    if ((resInsert?.meta?.changes ?? 0) !== 1) {
      if (persisted && persisted.claim_until != null && persisted.claim_until > input.now) {
        return fail("phone_starting", "Your DAEX Cloud iPhone start is being reconciled. Try again in a moment.", 409);
      }
      if ((accountFence?.meta?.changes ?? 0) !== 1) {
        return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
      }
      return fail("phone_starting", "Your DAEX Cloud iPhone is already starting. Try again in a moment.", 409);
    }
    if (!persisted || persisted.deleted_tombstone === 1) {
      return fail("not_found", ACCOUNT_DELETED_MESSAGE, 404);
    }
    const effectiveProvider: CloudPhoneProvider = isCloudPhoneProvider(persisted.provider) ? persisted.provider : provider;
    const authIdempotencyKey = persisted.idempotency_key;
    const authDevice: CloudPhoneDevice = persisted.device && (["iphone", "iphone-pro-max", "iphone-duo", "ipad"] as readonly string[]).includes(persisted.device)
      ? persisted.device as CloudPhoneDevice
      : "iphone";
    // If an unresolved reservation already recorded a provider_phone_id, resolve THAT exact session first
    // before discovery or starting anything new so completed sessions are never discarded unbilled (#6).
    if (persisted.provider_phone_id) {
      const readRecorded = await PHONE_PROVIDERS[effectiveProvider].read(env, userId, persisted.provider_phone_id, {
        provider: effectiveProvider,
        ref: null,
        device: authDevice,
      }).catch(() => null);
      if (readRecorded) {
        return {
          started: { session: readRecorded.session, reused: true },
          provider: effectiveProvider,
          reason: index === 0 ? route.reason : "failover",
          reservation: persisted,
        };
      }
      return fail("phone_unavailable", "Your previous DAEX Cloud iPhone start is still settling. Try again in a moment.", 502);
    }
    // Prohibit mutating the device on an active in-flight reservation retry (#5).
    if (input.device && input.device !== authDevice) {
      return fail("phone_running", `A DAEX Cloud ${authDevice} start is already in progress on this slot. Try again once it settles or stop it first.`, 409);
    }
    const authMinutes = persisted.requested_minutes != null && persisted.requested_minutes > 0
      ? persisted.requested_minutes
      : input.minutes;
    const reusedExisting = Boolean(existing || hadPriorUnsure || authIdempotencyKey !== proposedKey);

    const started = await PHONE_PROVIDERS[effectiveProvider].start(env, {
      ...input,
      device: authDevice,
      minutes: authMinutes,
      idempotencyKey: authIdempotencyKey,
      reservationDevice: reusedExisting ? authDevice : null,
      recovering: reusedExisting,
    }).catch((error: unknown) => {
      reportCloudFailure("cloud.phone_start_threw", { userId, provider: effectiveProvider, message: error instanceof Error ? error.message : "unknown" }, "cloud-phone");
      return fail("phone_unavailable", "The DAEX Cloud iPhone isn't answering right now. Try again in a moment.", 502);
    });
    if (!(started instanceof Response)) {
      // Persist provider_phone_id immediately on the reservation so any post-start D1 failure can still
      // read & bill the session by exact ID even after it idles out (#6).
      await env.DB.prepare(
        "update cloud_phone_start_reservations set provider_phone_id = coalesce(provider_phone_id, ?) where user_id = ? and slot = ? and idempotency_key = ?",
      ).bind(started.session.id, userId, input.slot, authIdempotencyKey).run().catch(() => undefined);
      // Leave the reservation + unsure marker in place until `phones.ts` atomically commits `cloud_phones` + deadline + clear.
      return { started, provider: effectiveProvider, reason: index === 0 ? route.reason : "failover", reservation: { ...persisted, provider_phone_id: persisted.provider_phone_id ?? started.session.id } };
    }
    refused = started;
    if (!definitelyRefused(started)) {
      // Unknown outcome (502/504/throw): keep the persisted reservation and unsure marker for recovery.
      break;
    }
    // Definite refusal: clear the reservation we freshly wrote unless an earlier uncertain start was already holding this slot.
    if (!reusedExisting) {
      await env.DB.batch([
        env.DB.prepare("delete from cloud_phone_start_reservations where user_id = ? and slot = ? and provider = ? and idempotency_key = ? and deleted_tombstone = 0")
          .bind(userId, input.slot, provider, authIdempotencyKey),
        env.DB.prepare("update cloud_accounts set phone_start_unsure = null, phone_start_unsure_at = null where user_id = ? and phone_start_unsure = ? and phone_start_unsure_at = ?")
          .bind(userId, encodedUnsure, input.now),
      ]);
    }
    const next = route.order[index + 1];
    if (!next) break;
    logCloud("cloud.phone_start_failover", { userId, from: provider, to: next, status: started.status });
  }
  return refused ?? fail("phone_unavailable", "The DAEX Cloud iPhone can't start right now. Try again soon.", 503);
}

/* ---- Build tools a provider's hosts lack (`cloud_phone_build_gaps`) ---- */

/**
 * The providers found without any of `needs` in the last day, and those
 * whose builds never meet one (`CLOUD_PHONE_PROVIDER_BUILD_LACKS`): a start
 * that needs them goes elsewhere. `ownOnly` (a free plan, whose start can only be
 * refused, never moved): only the account's own reports, on its own phones'
 * rows, so another account's report can't block it; any account's report
 * only ever moves a paid plan's start to a provider that builds it.
 */
export async function buildGaps(env: Pick<CloudEnv, "DB">, needs: readonly CloudPhoneBuildNeed[], now: number, ownOnly: string | null = null): Promise<Set<CloudPhoneProvider>> {
  if (!needs.length) return new Set();
  // A need a provider's builds never meet (`expo` on an Xcode-only build) is a gap with no report to read.
  const always = providersNeverBuilding(needs);
  const listed = needs.map(() => "?").join(", ");
  const rows = ownOnly
    ? await env.DB.prepare(`select distinct coalesce(provider, 'nomac') as provider from cloud_phones where user_id = ? and build_gap_at > ? and build_gap in (${listed})`)
      .bind(ownOnly, now - CLOUD_PHONE_BUILD_GAP_MS, ...needs).all<{ provider: string }>()
    : await env.DB.prepare(`select provider from cloud_phone_build_gaps where seen_at > ? and need in (${listed})`)
      .bind(now - CLOUD_PHONE_BUILD_GAP_MS, ...needs).all<{ provider: string }>();
  return new Set([...always, ...(rows.results ?? []).map((row) => row.provider).filter(isCloudPhoneProvider)]);
}

/**
 * A brain's report that a build on `phoneId` failed for want of `need`. Only
 * for a phone of this account's from the last few hours, and the provider is
 * the phone row's, never the brain's word. One row per provider and need,
 * for every account: its day starts again with each report.
 */
export async function recordBuildGap(env: Pick<CloudEnv, "DB">, userId: string, phoneId: string, need: CloudPhoneBuildNeed, now: number): Promise<CloudPhoneProvider | null> {
  // A need some provider never meets is known, never reported: a report could only keep the one that builds it away.
  if (providersNeverBuilding([need]).length) return null;
  const row = await env.DB.prepare("select provider from cloud_phones where phone_id = ? and user_id = ? and created_at > ?")
    .bind(phoneId, userId, now - BUILD_REPORT_MS).first<{ provider: string | null }>();
  const provider = row ? (isCloudPhoneProvider(row.provider) ? row.provider : "nomac") : null;
  if (!provider) return null;
  await env.DB.batch([
    env.DB.prepare("insert into cloud_phone_build_gaps (provider, need, seen_at) values (?, ?, ?) on conflict(provider, need) do update set seen_at = excluded.seen_at")
      .bind(provider, need, now),
    // The account's own record, on its phone's row (a free plan's refusals read only these).
    env.DB.prepare("update cloud_phones set build_gap = ?, build_gap_at = ? where phone_id = ? and user_id = ?").bind(need, now, phoneId, userId),
  ]);
  logCloud("cloud.phone_build_gap", { userId, phoneId, provider, need });
  return provider;
}

/** A report names a phone this old at most: a build runs on a phone that is up (one runs two hours at most). */
const BUILD_REPORT_MS = 3 * 60 * 60_000;

/** "build apps with Metal shaders". */
const buildWords = (needs: readonly CloudPhoneBuildNeed[]): string => needs.map((need) => CLOUD_PHONE_BUILD_NEED_WORDS[need]).join(" and ");

/**
 * The route without the providers that lack a build tool the start needs (or
 * an ability it needs), or why there is none: on Free, when a paid plan's
 * iPhone could build it, that (402 `phone_needs_paid`); when one could build
 * it but can't do an ability asked for too, that; otherwise that no cloud
 * iPhone builds it right now (409 `phone_build_unavailable`). A tester's
 * pick is theirs and never filtered. Never names a provider.
 */
export function routeForBuilds(
  env: CloudEnv,
  route: PhoneRoute,
  { builds, gapped, needs, device, free, revylOpen = route.busy !== "paid", drives, strict = false }: {
    builds: readonly CloudPhoneBuildNeed[];
    gapped: ReadonlySet<CloudPhoneProvider>;
    needs: readonly CloudPhoneAbility[];
    device?: CloudPhoneDevice;
    free: boolean;
    revylOpen?: boolean;
    drives: (provider: CloudPhoneProvider) => boolean;
    strict?: boolean;
  },
): PhoneRoute | Response {
  if (!builds.length || !gapped.size || (route.reason === "choice" && strict)) return route;
  // Abilities and device too: with a gap in play the order is picked by what can do the whole start, so the answer names what's missing.
  const order = route.order.filter((provider) => !gapped.has(provider) && canDo(provider, needs, device));
  if (order.length) return { ...route, order };
  const what = buildWords(builds);
  const elsewhere = PROVIDER_ORDER.filter((provider) => !gapped.has(provider) && PHONE_PROVIDERS[provider].canStart(env) && drives(provider));
  const elsewhereCapable = elsewhere.filter((provider) => canDo(provider, needs, device));
  // Soft preference fallback: if the tester's picked provider lacks this build tool (e.g. Expo on NoMac),
  // fall back to an available provider that can build it (honoring Free plan gating and Revyl period limits).
  if (route.reason === "choice" && !strict && elsewhereCapable.length) {
    if (!free) {
      const open = elsewhereCapable.filter((provider) => provider !== "revyl" || revylOpen);
      if (open.length) return { ...route, order: open, reason: "need", busy: open.includes("nomac") ? route.busy : null };
    } else if (elsewhereCapable.includes("nomac")) {
      return { ...route, order: ["nomac"], reason: "need" };
    }
  }
  if (elsewhere.length && free && elsewhereCapable.length) {
    return fail("phone_needs_paid", `This app needs a cloud iPhone that can ${what}, and right now only the paid plans' iPhones can. Pick a plan in Settings › DAEX Cloud, or build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 402);
  }
  if (!free && elsewhereCapable.length && !revylOpen && elsewhereCapable.every((provider) => provider === "revyl")) {
    return fail("phone_busy", `The DAEX Cloud iPhone that can ${what} is busy for this account right now. Try again later.`, 503);
  }
  const lacking = elsewhere.length && elsewhere.every((provider) => cloudPhoneLacks(provider, needs).length > 0) ? cloudPhoneLacks(elsewhere[0]!, needs) : [];
  if (lacking.length) {
    return fail("phone_lacks", `The DAEX Cloud iPhone can't ${what} and ${abilityWords(lacking)} at once right now. Leave out what needs the second, or build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 409);
  }
  if (device && elsewhere.length && elsewhere.every((provider) => !CLOUD_PHONE_PROVIDER_DEVICES[provider].includes(device))) {
    return fail("phone_lacks", `The DAEX Cloud iPhone can't ${what} on an ${device} right now. Leave out the device model, or build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 409);
  }
  return fail("phone_build_unavailable", `The DAEX Cloud iPhone can't ${what} right now. Build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 409);
}
