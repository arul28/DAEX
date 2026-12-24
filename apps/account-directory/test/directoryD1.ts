import type { StoredRows } from "../../worker-common/test/sqliteD1";
import { sqliteD1 } from "./sqliteD1";

/**
 * The D1 the directory suites run on: the real schema and SQL (`./sqliteD1`),
 * with the stored rows their assertions read as properties. Each property is a
 * fresh read, in insert order; a test changes a row with `write` or `insert`.
 */

export type StoredMachine = {
  user_id: string;
  machine_key: string;
  device_id: string | null;
  /** Null for every row written before the anchor shipped, and never back-filled. */
  hardware_id: string | null;
  name: string | null;
  custom_name: string | null;
  platform: string | null;
  device_type: string | null;
  pubkey: string | null;
  reachable_endpoints: string | null;
  power: string | null;
  sleep_state: string | null;
  sleep_state_at: number | null;
  update_state?: string | null;
  update_target_version?: string | null;
  update_state_at?: number | null;
  channel: string | null;
  ade_home: string | null;
  running_version?: string | null;
  chat_started?: number | null;
  last_seen_at: number | null;
  created_at: number | null;
};

export type StoredDeviceAuthorization = {
  device_code: string;
  user_code: string;
  device_secret_hash: string;
  machine_key: string | null;
  machine_name: string | null;
  status: "pending" | "approved" | "consumed" | "expired" | "error";
  code_verifier: string | null;
  oauth_state_hash: string | null;
  access_token: string | null;
  refresh_token: string | null;
  clerk_session_id: string | null;
  token_type: string | null;
  expires_in: number | null;
  error_message: string | null;
  poll_interval_seconds: number;
  last_polled_at: number | null;
  created_at: number;
  expires_at: number;
  approved_at: number | null;
  consumed_at: number | null;
};

export type StoredRevocation = {
  user_id: string;
  machine_key: string;
  device_id: string | null;
  reason?: string | null;
  revoked_at: number;
};

export type StoredPairingGrant = {
  grant_hash: string;
  user_id: string;
  machine_key: string;
  created_at: number;
  expires_at: number;
  /** Non-null while one in-flight registration holds the grant. */
  reserved_at: number | null;
};

/** One `usage_research_daily` row. */
export type StoredUsageResearchRow = {
  install_id: string;
  day: string;
  schema_version: number;
  app_version: string | null;
  platform: string | null;
  arch: string | null;
  utc_offset_minutes: number | null;
  report: string;
  bytes: number;
  received_at: number;
  updated_at: number;
};

/** One `model_registry_snapshots` row. */
export type StoredModelRegistrySnapshot = {
  id: number;
  generated_at: number;
  body: string;
  bytes: number;
  etag: string;
};

export class DirectoryD1 {
  private readonly data = sqliteD1();

  readonly insert = this.data.insert;
  /** Not named `exec`: Sentry takes an object with `prepare`, `batch` and `exec` for a D1 binding, and patches it. */
  readonly write = this.data.exec;
  readonly holdReads = this.data.holdReads;

  prepare = this.data.DB.prepare;

  /** One entry per `batch()` call, so a test can assert the deletes were not a loop. */
  readonly batchedStatementCounts: number[] = [];

  readonly batch = async (statements: D1PreparedStatement[]) => {
    const results = await this.data.DB.batch(statements);
    this.batchedStatementCounts.push(statements.length);
    return results;
  };

  /**
   * Every statement whose SQL matches throws, the way D1 does when a table is
   * missing or the database is having a bad minute. Lets a test fail exactly
   * one step of a multi-statement flow.
   */
  set failingStatements(match: RegExp | null) {
    this.data.injectFault(match && ((sql) => match.test(sql)));
  }

  /** The SQL of every write, in order, so a test can prove a path wrote nothing. */
  get ranStatements(): string[] {
    return this.data.writes.map(({ sql }) => sql);
  }

  get rows() {
    return this.stored<StoredMachine>("machines");
  }

  get revocations() {
    return this.stored<StoredRevocation>("revoked_machines");
  }

  get deviceRows() {
    return this.stored<StoredDeviceAuthorization>("device_authorizations");
  }

  get pairingGrants() {
    return this.stored<StoredPairingGrant>("machine_pairing_grants");
  }

  get approvalRateLimits(): ReadonlyMap<string, { window_started_at: number; attempts: number }> {
    return new Map(this.stored<{ client_hash: string; window_started_at: number; attempts: number }>("device_approval_rate_limits")
      .map(({ client_hash, ...record }) => [client_hash, record]));
  }

  /** `model_registry_snapshots`, in insert order. */
  get modelRegistrySnapshots() {
    return this.stored<StoredModelRegistrySnapshot>("model_registry_snapshots");
  }

  /** The single `model_registry_refresh_claim` row, or undefined before the first claim. */
  get modelRegistryClaim() {
    return this.stored<{ claimed_at: number; expires_at: number; failures: number }>("model_registry_refresh_claim")[0];
  }

  /** `diagnostics_upload_days`: the fleet-wide diagnostics budget, one row per UTC day. */
  get diagnosticsUploadDays(): ReadonlyMap<string, number> {
    return new Map(this.stored<{ day: string; count: number }>("diagnostics_upload_days").map((row) => [row.day, row.count]));
  }

  /** `usage_research_daily`, keyed `${install_id}|${day}`: the table's primary key. */
  get usageResearchRows(): ReadonlyMap<string, Readonly<StoredUsageResearchRow>> {
    return new Map(this.data.rows<StoredUsageResearchRow>("select * from usage_research_daily")
      .map((row) => [`${row.install_id}|${row.day}`, row]));
  }

  /** `usage_research_days`: the fleet write budget, one row per UTC day of receipt. */
  get usageResearchDays(): ReadonlyMap<string, number> {
    return new Map(this.stored<{ day: string; writes: number }>("usage_research_days").map((row) => [row.day, row.writes]));
  }

  /** `usage_research_identity_days`, keyed `${day}|${identity}`. */
  get usageResearchIdentityDays(): ReadonlyMap<string, number> {
    return new Map(this.data.rows<{ day: string; identity: string; writes: number }>("select * from usage_research_identity_days")
      .map((row) => [`${row.day}|${row.identity}`, row.writes]));
  }

  /** `usage_research_totals.bytes`. The migration seeds it at 0. */
  get usageResearchTotalBytes(): number {
    return this.data.row("select bytes from usage_research_totals").bytes as number;
  }

  /** Sweep rewrites of the totals row, so a test can see an idle sweep write nothing. */
  get usageResearchTotalsWrites(): number {
    return this.data.writes.filter(({ sql, changes }) => changes > 0 && /update usage_research_totals[^]*sum\(bytes\)/.test(sql)).length;
  }

  private stored<T>(table: string): StoredRows<T> {
    return this.data.rows<T>(`select * from ${table} order by rowid`);
  }
}
