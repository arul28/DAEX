import { CLOUD_FREE_MODELS_TERMS_VERSION, type CloudSponsoredConsent } from "./contract";
import type { GravityEnv } from "./gravity";
import { countryCodesOf, gpcOptsOut, startsOnFor, type SponsoredConsentEnv, type SponsoredRequester } from "./sponsoredConsent";
import { logCloud, type CloudDb } from "./store";

// ADE Free Models' consent and country rules, shared by the proxy
// (`freeModels.ts`) and the cards in these chats (`gravity.ts` `handleAd`).
// Separate from the Free plan's sponsored-card answer: a paid account agrees
// here only to cards in the chats that use these models.

/** Gravity Inference countries as of 2026-12-27. */
const DEFAULT_INFERENCE_COUNTRIES = ["US", "CA", "GB", "AU"];
/** A new cloud chat may use the launching device's stand-in until its first call. */
export const LAUNCH_CLAIM_MS = 30 * 60_000;

function inferenceCountriesOf(env: GravityEnv): string[] {
  const list = countryCodesOf(env.GRAVITY_INFERENCE_COUNTRIES);
  return list.length ? list : DEFAULT_INFERENCE_COUNTRIES;
}

/** Whether a country is outside `GRAVITY_INFERENCE_COUNTRIES`. An unknown one (no Cloudflare data, a local run) is inside. */
export function outsideInferenceCountries(env: GravityEnv, country: string | null | undefined): boolean {
  return Boolean(country) && !inferenceCountriesOf(env).includes(country!);
}

/**
 * The account's answer to the ADE Free Models sheet. `gpc` 1: a yes given
 * from a US browser that sends Global Privacy Control (it holds there).
 * `terms_version`: the terms the person's own answer was given for, or
 * `FREE_MODELS_UNASKED_VERSION` for a row nobody was asked for.
 */
export type FreeConsentRow = {
  consent: CloudSponsoredConsent;
  email_hash: string | null;
  decided_at: number;
  country: string | null;
  region: string | null;
  gpc: number;
  terms_version: number;
};

/** Statement for the stored consent row (`readFreeConsent` and batched callers). */
export function freeConsentStatement(env: CloudDb, userId: string): D1PreparedStatement {
  return env.DB.prepare("select consent, email_hash, decided_at, country, region, gpc, terms_version from cloud_free_model_consent where user_id = ?")
    .bind(userId);
}

/** The stored answer, whatever terms it was given for. */
export async function readFreeConsent(env: CloudDb, userId: string): Promise<FreeConsentRow | null> {
  return freeConsentStatement(env, userId).first<FreeConsentRow>();
}

/**
 * The oldest terms version whose answer still counts: a yes to it runs DAEX
 * Free Models on Gravity. An answer given for older terms is no answer: the
 * person is asked again.
 */
export const FREE_MODELS_OLDEST_ANSWER_VERSION = 1;

/**
 * The terms version of a row saved with nobody asked, since no terms were
 * shown. A yes is the one saved at the person's first use where these models
 * start on, and holds only there. A no is the one a browser's Global Privacy
 * Control made for a person who never answered: nothing starts on after it,
 * and they are asked. A server from before these rows reads either as no
 * answer and asks, so a rollback never takes one for the person's own yes.
 */
export const FREE_MODELS_UNASKED_VERSION = 0;

/**
 * The first terms version that names other model providers: only a yes at or
 * above it lets a call go to the paid fallback (`freeModelsFallback.ts`).
 * Version 3's sheet names them only through the Privacy page, and counts too.
 */
export const FREE_MODELS_OTHER_PROVIDERS_VERSION = 2;

/** The terms an app released before version 2 showed (version 1, Gravity only): a yes that states no version gave it. */
export const LEGACY_SHEET_TERMS_VERSION = 1;

/**
 * The terms version a yes is stored with: the one the app states it showed,
 * held to `CLOUD_FREE_MODELS_TERMS_VERSION` (an app can show newer terms than
 * this server knows, never fewer than it states). Missing, or not a whole
 * number of at least 1: `LEGACY_SHEET_TERMS_VERSION`.
 */
export function statedTermsVersion(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, CLOUD_FREE_MODELS_TERMS_VERSION) : LEGACY_SHEET_TERMS_VERSION;
}

/** Whether the row was saved with nobody asked (`FREE_MODELS_UNASKED_VERSION`). */
const unasked = (row: FreeConsentRow): boolean => row.terms_version === FREE_MODELS_UNASKED_VERSION;

/** Whether the account's yes covers other model providers: its terms name them, or it was saved with nobody asked (the Privacy page names them). */
export const yesNamesOtherProviders = (row: FreeConsentRow): boolean =>
  row.consent === "granted" && (unasked(row) || row.terms_version >= FREE_MODELS_OTHER_PROVIDERS_VERSION);

const current = (row: FreeConsentRow | null): row is FreeConsentRow => row != null && row.terms_version >= FREE_MODELS_OLDEST_ANSWER_VERSION;

/** Global Privacy Control from the US turns a yes into a no, unless the yes was given from such a browser. */
const gpcOverrides = (row: FreeConsentRow | null, who: SponsoredRequester): boolean =>
  gpcOptsOut(who) && row?.consent === "granted" && !row.gpc;

/** Whether a yes is stored, wherever it holds: `freeYesHolds` decides that for a place. */
export const storedFreeYes = (row: FreeConsentRow | null): row is FreeConsentRow =>
  row?.consent === "granted" && (unasked(row) || current(row));

/** `storedFreeYes` in SQL, for a write that must only land while the yes is still there. */
export const FREE_YES_STORED_SQL = `consent = 'granted' and (terms_version = ${FREE_MODELS_UNASKED_VERSION} or terms_version >= ${FREE_MODELS_OLDEST_ANSWER_VERSION})`;

/**
 * Whether the account's yes lets these models run and their cards go to
 * Gravity for this person now. Their own yes does anywhere; the one saved
 * without asking only where these models start on, so a person who
 * travels to California or the UK is asked there.
 */
export const freeYesHolds = (env: SponsoredConsentEnv, row: FreeConsentRow | null, who: SponsoredRequester): row is FreeConsentRow =>
  storedFreeYes(row) && (!unasked(row) || startsOnFor(env, who)) && !gpcOverrides(row, who);

/**
 * Whether these models start on for this person with nobody asked: they never
 * answered on any device, and they are where the law lets them opt out
 * (`startsOnFor`: the US outside California, no Global Privacy Control). The
 * yes is saved at their first use (`freeModels.ts` `startFreeModels`).
 */
export const freeStartsOn = (env: SponsoredConsentEnv, row: FreeConsentRow | null, who: SponsoredRequester): boolean =>
  row == null && startsOnFor(env, who);

/**
 * The answer clients see, and the one switch for their sheet at Send:
 * `granted` where these models start on too, so no app, older ones included,
 * asks there; null when the person is to be asked (never answered, asked for
 * older terms, or a yes that doesn't hold here).
 */
export function shownFreeConsent(env: SponsoredConsentEnv, row: FreeConsentRow | null, who: SponsoredRequester): CloudSponsoredConsent | null {
  if (freeStartsOn(env, row, who)) return "granted";
  if (current(row) && row.consent === "declined") return "declined";
  return freeYesHolds(env, row, who) ? "granted" : null;
}

/** Deletes where the person watched these chats from, in the same transaction as the no it follows. */
export const clearFreeViewers = (env: CloudDb, userId: string): D1PreparedStatement =>
  env.DB.prepare("delete from cloud_free_model_viewers where user_id = ?").bind(userId);

/**
 * Global Privacy Control from the US, on every device at once. Over a yes not
 * given from such a browser (`gpcOverrides`) it is a no, with the viewer rows
 * cleared in the same transaction, saved only over the answer it read. Over
 * no answer it is kept too, or another device of the same person would start
 * these models on. Where the person never answered themselves the no says so
 * (`FREE_MODELS_UNASKED_VERSION`), and they are still asked. Returns the answer as it now is.
 */
export async function honorFreeGpc(env: CloudDb, userId: string, read: FreeConsentRow | null, who: SponsoredRequester, now: number): Promise<FreeConsentRow | null> {
  if (read == null && gpcOptsOut(who)) {
    const saved = await env.DB.prepare(`
      insert into cloud_free_model_consent (user_id, consent, email_hash, decided_at, country, region, gpc, terms_version)
      values (?, 'declined', null, ?, ?, ?, 0, ?) on conflict (user_id) do nothing
    `).bind(userId, now, who.country, who.region, FREE_MODELS_UNASKED_VERSION).run();
    if (saved.meta?.changes) logCloud("cloud.free_models.consent", { consent: "declined", source: "gpc" });
    const latest = await readFreeConsent(env, userId);
    // An answer saved meanwhile, on another screen: the signal reads that one.
    return saved.meta?.changes || latest == null ? latest : honorFreeGpc(env, userId, latest, who, now);
  }
  if (!gpcOverrides(read, who)) return read;
  const [saved] = await env.DB.batch([
    env.DB.prepare(`
      update cloud_free_model_consent set consent = 'declined', email_hash = null, decided_at = ?, country = ?, region = ?, gpc = 0
      where user_id = ? and consent = 'granted' and decided_at = ?
    `).bind(now, who.country, who.region, userId, read!.decided_at),
    env.DB.prepare(`
      delete from cloud_free_model_viewers where user_id = ?
        and exists (select 1 from cloud_free_model_consent where user_id = ? and consent = 'declined' and decided_at = ?)
    `).bind(userId, userId, now),
  ]);
  if (!saved?.meta?.changes) return readFreeConsent(env, userId);
  logCloud("cloud.free_models.consent", { consent: "declined", source: "gpc" });
  return { ...read!, consent: "declined", email_hash: null, decided_at: now, country: who.country, region: who.region, gpc: 0 };
}

/** Whether the yes holds for this person now, read again: what a request that waited checks before it goes. */
export const freeYesNow = async (env: SponsoredConsentEnv & CloudDb, userId: string, who: SponsoredRequester, now: number): Promise<boolean> =>
  freeYesHolds(env, await honorFreeGpc(env, userId, await readFreeConsent(env, userId), who, now), who);

/** A chat the proxy served, with the last model call's usage and verified server-side request count. */
export type FreeModelChatRow = { last_at: number; last_usage_json: string | null; requests: number };

/** The chat, when the proxy served it at or after `since`. */
export async function readFreeModelChat(env: CloudDb, userId: string, chatId: string, since: number): Promise<FreeModelChatRow | null> {
  return env.DB.prepare("select last_at, last_usage_json, requests from cloud_free_model_chats where user_id = ? and chat_id = ? and last_at >= ?")
    .bind(userId, chatId, since).first<FreeModelChatRow>();
}
