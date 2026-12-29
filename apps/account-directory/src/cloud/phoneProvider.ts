/**
 * What every ADE Cloud iPhone provider gives `phones.ts`: one record per
 * provider (`NOMAC_PHONE` in `phoneNomac.ts`, `REVYL_PHONE` in
 * `phoneRevyl.ts`), and the phone shape both answer in (NoMac's session
 * shape). `phones.ts` keeps the rows, minutes, access and routes, the same for
 * both, and never asks which provider it has.
 */

import type { CloudPhoneDevice, CloudPhoneProvider, CloudPhoneStart, CloudPhoneView } from "./contract";
import type { ArtifactPhone, ResolvedArtifact } from "./phoneArtifacts";
import type { CloudEnv } from "./store";

/** The token a brain drives the phone with. */
export const TOKEN_MINUTES = 120;
/** A view link's life. */
export const VIEW_MINUTES = 120;

export const LIVE_STATES = new Set(["queued", "provisioning", "ready"]);

/** One phone as a provider answers it, in NoMac's session shape. */
export type PhoneSession = {
  id: string;
  state: string;
  device?: string;
  label?: string | null;
  ready_at?: string | null;
  created_at?: string;
  shutdown_at?: string | null;
  queue_expires_at?: string | null;
  end_reason?: string | null;
  failure_code?: string | null;
  ended?: { reason?: string | null; at?: string | null } | null;
  cost?: { billed_seconds?: number; accrued_microunits?: string };
  /** Who runs it (absent: NoMac), and the provider's own second id for it (Revyl's workflow run). */
  provider?: CloudPhoneProvider;
  ref?: string | null;
};

/** One phone as its provider answers it now. */
export type PhoneRead = { session: PhoneSession; stopNotice: unknown };

/** Where a known phone runs: its row's provider, its second id and its model. */
export type PhoneWhere = { provider: CloudPhoneProvider; ref: string | null; device: string | null };

/** A stop's answer: refused (it is tried again later), or taken, with the phone as read just after (null: unread). */
export type PhoneStopped =
  | { ok: false; status: number; code: string }
  | { ok: true; status: number; after: PhoneRead | null };

/** A provider's stop answer it refused (a phone already gone, 404, is stopped). */
export const stopRefused = (status: number): boolean => status >= 400 && status !== 404;

export const isoMs = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** A provider's code as a Sentry event name part: its own closed codes, or `http_<status>`. */
export const sentryCode = (code: string): string => code.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "unknown";

/** One app install as its provider answers it. `linkFailed`: the provider could not download from the link, so a new link may work. */
export type ProviderInstall = {
  /** The provider's own id for this install. */
  id: string;
  status: "pending" | "installed" | "failed";
  bundleId: string | null;
  error?: string;
  linkFailed?: boolean;
};

/** A provider's words that say it could not download the app (a link that ran out, a refused or cut download). */
export const saysLinkFailed = (text: string): boolean => /\b(?:url|link|download(?:ed|ing)?|fetch(?:ed|ing)?|expired|unreachable|http[ _]?(?:401|403|404|410|5\d\d))\b|_url_|download_|fetch_/i.test(text);

/** A rejected post-start session must still be saved for billing and stop retries. `install`: the app this start already puts on the phone. */
export type PhoneStarted = { session: PhoneSession; reused: boolean; rejection?: Response; install?: ProviderInstall };

export type PhoneProviderServer = {
  /** It may start new phones here: its key set (and for Revyl, its switch on: `revylEnabled`). */
  canStart(env: CloudEnv): boolean;
  /** Its key is set: phones already running there are still read, held to their minutes and stopped. */
  hasKey(env: CloudEnv): boolean;
  /**
   * The phone stops by itself at what the account may use (NoMac's time limit
   * and spend cap). False (Revyl): the phone's `stop_at`, written at its start,
   * is its limit.
   */
  ownsTimeLimit: boolean;
  /** The Sentry event a refused stop is reported as, before the provider's code. */
  stopFailedEvent: string;
  /**
   * Starts the account's phone, or answers the one already running there. A
   * refusal answers 502 (or 504) whenever the provider may have made a phone
   * anyway: a 5xx or a timeout to the start itself, or a success it couldn't
   * read. Any other status says no phone was made (`definitelyRefused`).
   */
  start(
    env: CloudEnv,
    input: {
      userId: string;
      label: string | null;
      slot: string;
      device: CloudPhoneDevice | undefined;
      minutes: number;
      lastPhoneId: string | null;
      now: number;
      idempotencyKey?: string;
      reservationDevice?: CloudPhoneDevice | null;
      recovering?: boolean;
      appPackage?: string;
      buildVersion?: string;
      initialLocale?: string;
      /** An app to put on the phone as it starts, where the provider can (NoMac). Never sent for a start that may have run before. */
      app?: ResolvedArtifact;
    },
  ): Promise<PhoneStarted | Response>;
  /** Puts an app on a live phone from its link (`app.install_artifact`). A phone whose install failed at once answers `failed`, not a refusal. */
  installApp(env: CloudEnv, input: { userId: string; phone: ArtifactPhone; app: ResolvedArtifact }): Promise<ProviderInstall | Response>;
  /** How an install goes now. */
  installStatus(env: CloudEnv, input: { userId: string; phone: ArtifactPhone; installId: string }): Promise<ProviderInstall | Response>;
  /** Extends a running phone session by `minutes` (NoMac's `/extend`); absent when the server owns the time limit directly. */
  extend?(env: CloudEnv, userId: string, phoneId: string, minutes: number, idempotencyKey?: string): Promise<{ ok: true; session?: PhoneSession | null } | { ok: false; atLongest?: boolean; status: number; code: string }>;
  /** One phone as the provider answers it now, or null when it can't be read. */
  read(env: CloudEnv, userId: string, phoneId: string, where: PhoneWhere): Promise<PhoneRead | null>;
  /**
   * True only when the provider answers that it has no such phone (a 404 or 410): a phone it forgot, never one it
   * failed to read. A failure or a timeout answers false.
   */
  gone(env: CloudEnv, userId: string, phoneId: string, where: PhoneWhere): Promise<boolean>;
  /** Stops one phone, then reads it. */
  stop(env: CloudEnv, userId: string, phoneId: string, where: PhoneWhere): Promise<PhoneStopped>;
  /** What a brain drives the started phone with (`CloudPhoneStart`'s `token` and `apiBase`). */
  startAnswer(env: CloudEnv, session: PhoneSession, userId: string, now: number): Promise<Pick<CloudPhoneStart, "token" | "apiBase"> | Response>;
  /** A view link for the live phone. */
  view(env: CloudEnv, input: { userId: string; phone: { id: string; ref: string | null }; label: string | null; control: boolean; origin: string; now: number }): Promise<CloudPhoneView | Response>;
  /** `POST /cloud/phone/call` for a provider with no per-phone token (Revyl); absent: the phone takes its calls directly. */
  call?: (
    env: CloudEnv,
    userId: string,
    phone: {
      id: string;
      ref: string | null;
      workspace?: { user_id: string; external_id: string; app_id: string | null } | null;
      recordingRef?: string | null;
    },
    body: Record<string, unknown>,
    now: number,
  ) => Promise<Response>;
  /**
   * What its builds use: the Xcode and iOS SDK, and whether a build runs
   * before any phone starts (on build runners of its own, so a failed build
   * costs no phone minutes) or on the phone itself.
   */
  toolchain(env: CloudEnv): { xcode: string; sdk: string; buildsBeforePhone: boolean };
};
