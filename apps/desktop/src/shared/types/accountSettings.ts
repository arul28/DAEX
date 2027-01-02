import type { AccountStoreWriteOptions } from "./accountStore";

/**
 * The wire shapes of the account settings store, shared by main, preload and
 * the renderer.
 *
 * They live in `shared` rather than beside the main service because preload
 * must not import from `main/`, and the renderer must describe the same result
 * the handler returns. One definition, three consumers.
 */

/** One row of the per-key LWW store, as the brain returns it. */
export type AccountSettingRow = {
  /** `all`, or `repo:<normalized remote>`. */
  scope: string;
  key: string;
  value: unknown;
  /** Server stamp. The only thing newer-wins comparisons may use. */
  updatedAt: string;
  changedAt: string | null;
  writerDeviceId: string | null;
};

/**
 * Every account-settings call answers with one of these. A rejected write is
 * distinct from an unavailable runtime so callers can keep it dirty for retry.
 *
 * `ok: false` is an ordinary answer, not an error: unavailable means no brain
 * was reachable, while rejected means account ownership changed or a
 * conditional write (`ifRevision` / `expectedValue`) conflicted. Both keep the
 * local copy safe; the latter must also remain dirty or merge and retry.
 */
export type AccountSettingsResult<T> =
  | { ok: true; value: T }
  | { ok: false; unavailable: true; message: string }
  | { ok: false; rejected: true; conflict?: true; current?: AccountSettingRow | null; message: string };

/** What `accountSettings.sync` reports: the pull reached the account (`ready`), or not; null from an older brain. */
export type AccountSettingsPullState = "ready" | "unavailable" | "failed" | null;

/** `ifRevision` value meaning no live row existed when the caller read the setting. */
export const ACCOUNT_SETTINGS_REVISION_ABSENT = "absent";

/** Owner fence accepted by settings mutations crossing the desktop/runtime boundary. */
export type AccountSettingsWriteOptions = AccountStoreWriteOptions & {
  /** Refuse to replace a row changed since the caller read it. Null matches an absent row. */
  expectedValue?: unknown;
  /**
   * Server revision (`updatedAt` from a read, or `ACCOUNT_SETTINGS_REVISION_ABSENT`
   * when no live row existed) that this write expects to replace atomically on
   * the relay. Older relays ignore it and write as before.
   */
  ifRevision?: string;
};
