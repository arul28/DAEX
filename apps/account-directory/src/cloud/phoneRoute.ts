/**
 * Which provider runs an account's phone, and the start that fails over along
 * the route. `phones.ts` owns everything else (rows, minutes, access, routes).
 *
 * Every plan's phone does everything a cloud iPhone can. The order is fixed:
 * NoMac first, Revyl second. Two things send a start to Revyl, and they stay
 * apart:
 * - what the start needs: an ability (`needs`), a model or a build tool
 *   (`builds`) NoMac doesn't have, on every plan (`routeForNeeds`,
 *   `routeForBuilds`);
 * - no room at NoMac: paid plans only. A Free start NoMac could run, but has
 *   no room for, is told the phone is busy.
 * No plan has a limit of its own at Revyl: both providers use the account's
 * credits at one price. A tester (on the iPhone's beta list) may pick one
 * provider for every phone of theirs (`cloud_phone_beta.provider`, set from a
 * beta app's toggle, `POST /cloud/phone/provider`).
 */
import {
  CLOUD_PHONE_ABILITY_WORDS,
  CLOUD_PHONE_DEFAULT_SLOT,
  CLOUD_PHONE_PROVIDER_DEVICES,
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
import { REVYL_PHONE } from "./phoneRevyl";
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
 * `busy`: a refusal of the whole route is told as the busy answer: a free
 * plan's, which has no fallback when NoMac has no room. An empty `order` is
 * only a Free start NoMac could do but can't take now: `routeForBuilds` gives
 * it a provider when NoMac can't build the app, or answers busy.
 */
export type PhoneRoute = { order: CloudPhoneProvider[]; reason: "choice" | "default" | "need"; busy: "free" | null };

/** A Free plan's phone NoMac has no room for: told with the plans that have a fallback. */
export const phoneBusy = (): Response =>
  fail("phone_busy", "The DAEX Cloud iPhone is busy right now because of heavy use. Try again in a few minutes, or move to a paid plan for priority access.", 503);

/**
 * What install links and TestFlight builds may cost DAEX in one period: the
 * plan's price, and never under $10 (about 166 minutes), so Plus gets no less
 * than Free (owner, 2026-12-26). Only those builds draw on it
 * (`standaloneAllowance`). Internal: never shown or named to the person.
 */
export const deviceBuildLimitMicros = (priceUsd: number): number => Math.round(Math.max(10, priceUsd) * 1_000_000);

/** The provider a tester picked (`cloud_phone_beta.provider`), or null: the fixed order. */
export const pickedProviderOf = (provider: string | null | undefined): CloudPhoneProvider | null => (isCloudPhoneProvider(provider) ? provider : null);

/**
 * The providers the account's next phone may start on, in order: the
 * tester's pick alone, else NoMac, then Revyl on a paid plan for when NoMac
 * has no room. Each only where it can start phones here and this client
 * drives it. What a start needs is added after (`routeForNeeds`).
 */
export function routeOf(
  env: CloudEnv,
  { picked, free }: { picked: CloudPhoneProvider | null; free: boolean },
  drives: (provider: CloudPhoneProvider) => boolean,
): PhoneRoute | Response {
  const unavailable = (): Response => fail("phone_unavailable", "The DAEX Cloud iPhone can't start right now. Try again soon.", 503);
  if (picked) {
    if (!PHONE_PROVIDERS[picked].canStart(env)) return unavailable();
    if (!drives(picked)) return fail("phone_needs_update", "Update DAEX to use your DAEX Cloud iPhone.", 409);
    return { order: [picked], reason: "choice", busy: null };
  }
  const order = (free ? PROVIDER_ORDER.slice(0, 1) : PROVIDER_ORDER).filter((provider) => PHONE_PROVIDERS[provider].canStart(env) && drives(provider));
  if (!order.length && !free) return unavailable();
  return { order, reason: "default", busy: free ? "free" : null };
}

/** Whether a provider's phone can do all of `needs` and be `device`. */
const canDo = (provider: CloudPhoneProvider, needs: readonly CloudPhoneAbility[], device: CloudPhoneDevice | undefined): boolean =>
  cloudPhoneLacks(provider, needs).length === 0 && (!device || CLOUD_PHONE_PROVIDER_DEVICES[provider].includes(device));

/**
 * Of the providers that can do a start, the ones this plan uses. A Free start
 * NoMac could do (`nomacCould`) stays NoMac's, up or not: none is left when it
 * can't start phones now, and the start is told as busy.
 */
const planOrder = (capable: CloudPhoneProvider[], free: boolean, nomacCould: boolean): CloudPhoneProvider[] =>
  (free && nomacCould ? capable.filter((provider) => provider === "nomac") : capable);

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
 * can do the whole start, NoMac first, on every plan. Free goes to Revyl only
 * for what NoMac can't do, never for want of room. A tester's pick is theirs:
 * refused when it can't. Never names a provider.
 */
export function routeForNeeds(
  env: CloudEnv,
  route: PhoneRoute,
  { needs, device, free, drives, strict = false }: {
    needs: readonly CloudPhoneAbility[];
    device?: CloudPhoneDevice;
    free: boolean;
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
    // fall back cleanly to another startable provider that supports it.
  } else if (route.order.every((provider) => canDo(provider, needs, device)) && route.order.length) {
    return route;
  }
  const startable = PROVIDER_ORDER.filter((provider) => PHONE_PROVIDERS[provider].canStart(env) && drives(provider));
  const capable = startable.filter((provider) => canDo(provider, needs, device));
  const nomacCould = canDo("nomac", needs, device);
  if (!capable.length && !(free && nomacCould)) {
    // No one phone does it all: each part on its own phone.
    const parts = startable.map((provider) => cloudPhoneLacks(provider, needs)).filter((lacking) => lacking.length);
    const lacking = parts.length ? parts.reduce((least, next) => (next.length < least.length ? next : least)) : needs;
    return fail("phone_lacks", `No DAEX Cloud iPhone can ${asked} at once. Do it in two goes: leave out what needs ${abilityWords(lacking)}, and do that on its own phone (daex apple stop, then run it again). ${insteadWords(lacking)}`, 409);
  }
  const order = planOrder(capable, free, nomacCould);
  if (!order.length) return { order, reason: "default", busy: "free" };
  // A start that goes past the preferred/default provider for a need: a refusal there is the provider's own answer, never the busy one.
  return { order, reason: order[0] === route.order[0] ? route.reason : "need", busy: order.includes("nomac") ? route.busy : null };
}

/**
 * With no phone running, what a new phone can do beyond the route's first
 * when a start needs it (`onRequest`): the same on every plan. `paidOnly` is
 * always empty: older apps read it.
 */
export function abilitiesByRequest(env: CloudEnv, picked: CloudPhoneProvider | null): { onRequest: CloudPhoneAbility[]; paidOnly: CloudPhoneAbility[] } {
  const first = nextAbilities(env, picked);
  const startable = PROVIDER_ORDER.filter((provider) => PHONE_PROVIDERS[provider].canStart(env));
  return { onRequest: [...new Set(startable.flatMap((provider) => CLOUD_PHONE_PROVIDER_ABILITIES[provider]))].filter((ability) => !first.includes(ability)), paidOnly: [] };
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
    return phoneBusy();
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

/* ---- Build tools a provider's builds never have ---- */

/**
 * The providers whose builds never meet one of `needs`
 * (`CLOUD_PHONE_PROVIDER_BUILD_LACKS`): a start that needs it goes elsewhere.
 * NoMac's hosts have the Metal toolchain since 2026-12, so what brains
 * reported missing before (`cloud_phone_build_gaps`) is read no more.
 */
export const buildGaps = (needs: readonly CloudPhoneBuildNeed[]): Set<CloudPhoneProvider> => new Set(providersNeverBuilding(needs));

/** "build apps with Metal shaders". */
const buildWords = (needs: readonly CloudPhoneBuildNeed[]): string => needs.map((need) => CLOUD_PHONE_BUILD_NEED_WORDS[need]).join(" and ");

/**
 * The route without the providers that lack a build tool the start needs (or
 * an ability it needs), on every plan, or why there is none: when one could
 * build it but can't do an ability asked for too, that; otherwise that no
 * cloud iPhone builds it right now (409 `phone_build_unavailable`). Never
 * names a provider.
 */
export function routeForBuilds(
  env: CloudEnv,
  route: PhoneRoute,
  { builds, gapped, needs, device, free, drives, strict = false }: {
    builds: readonly CloudPhoneBuildNeed[];
    gapped: ReadonlySet<CloudPhoneProvider>;
    needs: readonly CloudPhoneAbility[];
    device?: CloudPhoneDevice;
    free: boolean;
    drives: (provider: CloudPhoneProvider) => boolean;
    strict?: boolean;
  },
): PhoneRoute | Response {
  if (!builds.length || !gapped.size || (route.reason === "choice" && strict)) return route.order.length ? route : phoneBusy();
  // Abilities and device too: with a gap in play the order is picked by what can do the whole start, so the answer names what's missing.
  const order = route.order.filter((provider) => !gapped.has(provider) && canDo(provider, needs, device));
  if (order.length) return { ...route, order };
  const what = buildWords(builds);
  const elsewhere = PROVIDER_ORDER.filter((provider) => !gapped.has(provider) && PHONE_PROVIDERS[provider].canStart(env) && drives(provider));
  // Past the route: a tester's pick or a Free plan's first provider that can't build this.
  const nomacCould = !gapped.has("nomac") && canDo("nomac", needs, device);
  const open = planOrder(elsewhere.filter((provider) => canDo(provider, needs, device)), free, nomacCould);
  if (open.length) return { ...route, order: open, reason: "need", busy: open.includes("nomac") ? route.busy : null };
  if (free && nomacCould) return phoneBusy();
  const lacking = elsewhere.length && elsewhere.every((provider) => cloudPhoneLacks(provider, needs).length > 0) ? cloudPhoneLacks(elsewhere[0]!, needs) : [];
  if (lacking.length) {
    return fail("phone_lacks", `The DAEX Cloud iPhone can't ${what} and ${abilityWords(lacking)} at once right now. Leave out what needs the second, or build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 409);
  }
  if (device && elsewhere.length && elsewhere.every((provider) => !CLOUD_PHONE_PROVIDER_DEVICES[provider].includes(device))) {
    return fail("phone_lacks", `The DAEX Cloud iPhone can't ${what} on an ${device} right now. Leave out the device model, or build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 409);
  }
  return fail("phone_build_unavailable", `The DAEX Cloud iPhone can't ${what} right now. Build the app on a Mac and send it with daex apple install --app <path to the Simulator .app>.`, 409);
}
