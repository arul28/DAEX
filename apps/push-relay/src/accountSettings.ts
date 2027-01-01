/**
 * The account settings store: the half of "sign in once and your setup follows
 * you" that is not a secret.
 *
 * It lives in this Worker rather than in the account directory for one
 * practical reason: the directory's only write route is the machine heartbeat,
 * which the brain alone may call. This Worker already accepts authenticated
 * writes from the brain, the iOS app, and the hosted web client, so a phone can
 * change a setting on the day this ships instead of after a second Worker grows
 * a client-facing write path.
 *
 * Deliberately NOT here: anything machine-scoped. A value that names a path, a
 * port, or a piece of hardware is meaningless on another computer, so it never
 * leaves the machine that owns it. The scope model's other axis — all projects
 * versus this repo — rides in `scope_key`.
 */
import {
  accountPageResult,
  accountRefusalResult,
  accountWriteResults,
  buildAccountPageQuery,
  changesOf,
  countAndGuard,
  decodePathSegment,
  isRecord,
  json,
  parseAccountScopeKey,
  parseSinceParam,
  readJsonBodyWithinLimit,
  requiredString,
  staleWriteThreshold,
  writeClock,
  type AccountItemVerdict,
  type AttentionRelayEnv,
} from "./attentionShared";

/**
 * One value's ceiling. Generous for a setting (the largest real one is a lane
 * template), small enough that no single key can crowd out an account.
 */
const MAX_SETTING_VALUE_BYTES = 16_000;

/**
 * Everything one account may keep here. Chosen against the real inventory —
 * ADE ships 64 settings, and the repo-scoped ones multiply by repositories — so
 * this is roughly a hundred repositories' worth of headroom, not a limit anyone
 * reaches by using the product.
 */
const MAX_SETTINGS_PER_ACCOUNT = 5_000;

/** One request's ceiling, so a batch cannot become an unbounded transaction. */
const MAX_SETTINGS_PER_WRITE = 200;

/** Bounds a `GET` page. Pulls ride a 30-second heartbeat, so they stay small. */
export const MAX_SETTINGS_PER_READ = 1_000;

const MAX_SETTING_KEY_LENGTH = 200;

/**
 * DAEX Scouts (`bot` in code): the most live scouts one account may have
 * (`BOTS_MAX_PER_ACCOUNT`, `apps/desktop/src/shared/types/bots.ts`; keep the
 * two the same). The registry is account settings rows in scope `all`
 * (`shared/botRegistry.ts`): a scout is `bots.bot.<id>`, and it is deleted
 * when its record carries `deletedAt` or a `bots.deleted.<id>` row exists.
 * Clients check the cap first for a quick sentence; this is the bound two
 * clients creating at once cannot both pass (`liveScoutGuardSql`).
 */
export const MAX_LIVE_SCOUTS_PER_ACCOUNT = 50;
const SCOUT_SCOPE = "all";
const SCOUT_RECORD_PREFIX = "bots.bot.";
const SCOUT_DELETED_PREFIX = "bots.deleted.";
/** The refusal a write that would add a scout past the cap gets, as an item reason and as the batch's error. */
export const SCOUTS_LIMIT_SENTENCE = `Your account has ${MAX_LIVE_SCOUTS_PER_ACCOUNT} scouts, the most it can have. Delete one to make another.`;
export const SCOUTS_LIMIT_CODE = "scouts_limit";

/**
 * A scout record deleted by its own `deletedAt`. Clients read any string with
 * a non-space character as deleted (`botRegistry.ts`); this reads one with a
 * letter or digit (a timestamp has them), never more than clients do, so a
 * record the server counts as gone is gone for every client too. Anything
 * else (a number, `true`, spaces) is a live scout.
 */
const SCOUT_DELETED_AT_MARK = /[0-9A-Za-z]/;
const scoutRecordDeletedSql = (alias: string): string =>
  // `coalesce`: with no `deletedAt` both sides are null, and `not null` would leave a live record out.
  `coalesce(json_type(${alias}.value_json, '$.deletedAt') = 'text' and json_extract(${alias}.value_json, '$.deletedAt') glob '*[0-9A-Za-z]*', 0)`;

/** A write of a live scout record: the only kind that can add a scout. */
function isLiveScoutWrite(write: ParsedWrite): boolean {
  if (write.scope !== SCOUT_SCOPE || !write.key.startsWith(SCOUT_RECORD_PREFIX)) return false;
  let value: unknown;
  try {
    value = JSON.parse(write.valueJson);
  } catch {
    return false;
  }
  const deletedAt = isRecord(value) ? value.deletedAt : undefined;
  return !(typeof deletedAt === "string" && SCOUT_DELETED_AT_MARK.test(deletedAt));
}

/** The binds of `LIVE_SCOUT_GUARD_SQL` for one write. */
const liveScoutGuardBinds = (userId: string, write: ParsedWrite): unknown[] => [
  userId, write.scope, write.key,
  userId, write.scope, `${SCOUT_DELETED_PREFIX}${write.key.slice(SCOUT_RECORD_PREFIX.length)}`,
  userId, write.scope, MAX_LIVE_SCOUTS_PER_ACCOUNT,
];

/**
 * The `where` of a live scout record's insert, in the same statement: the key
 * is a live scout already (an edit, never a new scout), the scout has a
 * `bots.deleted.<id>` row (gone for good, whatever its record says), or the
 * account's live scouts are under the cap. A deleted record written live
 * again counts as a new scout. Binds: `liveScoutGuardBinds`. The range on
 * `setting_key` is the primary key's (`bots.bot/` follows every `bots.bot.` key).
 */
const LIVE_SCOUT_GUARD_SQL = `
  exists (
    select 1 from account_settings e
    where e.user_id = ? and e.scope_key = ? and e.setting_key = ? and e.deleted = 0 and not ${scoutRecordDeletedSql("e")}
  )
  or exists (select 1 from account_settings t where t.user_id = ? and t.scope_key = ? and t.setting_key = ? and t.deleted = 0)
  or (
    select count(*) from account_settings b
    where b.user_id = ? and b.scope_key = ? and b.deleted = 0
      and b.setting_key >= '${SCOUT_RECORD_PREFIX}' and b.setting_key < 'bots.bot/'
      and not ${scoutRecordDeletedSql("b")}
      and not exists (
        select 1 from account_settings d
        where d.user_id = b.user_id and d.scope_key = b.scope_key and d.deleted = 0
          and d.setting_key = '${SCOUT_DELETED_PREFIX}' || substr(b.setting_key, ${SCOUT_RECORD_PREFIX.length + 1})
      )
  ) < ?`;

/** The tiebreak columns after `updated_at`: the rest of the primary key. */
const SETTING_KEY_COLUMNS = ["scope_key", "setting_key"];

export type AccountSettingRow = {
  scope: string;
  key: string;
  value: unknown;
  updatedAt: string;
  changedAt: string | null;
  writerDeviceId: string | null;
  deleted?: boolean;
};

/** `ifRevision` meaning no live row existed when the caller read the setting (absent or tombstoned). */
export const SETTINGS_REVISION_ABSENT = "absent";

/**
 * A client's `ifRevision`: null when omitted (legacy unconditional write),
 * `SETTINGS_REVISION_ABSENT` when expecting no live row, an ISO timestamp when
 * matching a specific live row revision, or undefined when malformed.
 */
function parseIfRevision(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (value === SETTINGS_REVISION_ABSENT) return SETTINGS_REVISION_ABSENT;
  if (typeof value !== "string" || value.length > 40 || Number.isNaN(Date.parse(value))) return undefined;
  return value;
}

type ParsedWrite = {
  scope: string;
  key: string;
  valueJson: string;
  changedAt: string | null;
  /** Client clock; see `staleWriteThreshold`. */
  writtenAt: unknown;
  /** Exact server revision this write replaces, `SETTINGS_REVISION_ABSENT`, or null for a legacy write. */
  ifRevision: string | null;
};

function parseSettingKey(value: unknown): string | null {
  const key = requiredString(value, MAX_SETTING_KEY_LENGTH);
  if (!key) return null;
  // The manifest's own vocabulary: dotted, lowercase-ish ids like
  // `lanes-git.auto-rebase`. Rejecting anything else keeps a key from carrying
  // structure the reader would have to parse.
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key) ? key : null;
}

type SettingVerdict = AccountItemVerdict<ParsedWrite>;

function checkWriteItem(value: unknown): SettingVerdict {
  if (!isRecord(value)) return { ok: false, reason: "invalid setting" };
  const scope = parseAccountScopeKey(value.scope);
  if (!scope) return { ok: false, reason: "invalid scope" };
  const key = parseSettingKey(value.key);
  if (!key) return { ok: false, reason: "invalid key" };
  // `undefined` is not a value — a caller that means "remove this" uses DELETE,
  // so that the reverse of a write is explicit rather than a special case of it.
  if (value.value === undefined) return { ok: false, reason: "no value" };
  let valueJson: string;
  try {
    valueJson = JSON.stringify(value.value);
  } catch {
    return { ok: false, reason: "invalid value" };
  }
  if (typeof valueJson !== "string") return { ok: false, reason: "invalid value" };
  if (valueJson.length > MAX_SETTING_VALUE_BYTES) return { ok: false, reason: "value too large" };
  const changedAtRaw = typeof value.changedAt === "string" ? value.changedAt.trim() : "";
  const changedAt = changedAtRaw && !Number.isNaN(Date.parse(changedAtRaw))
    ? new Date(changedAtRaw).toISOString()
    : null;
  const ifRevision = parseIfRevision(value.ifRevision);
  if (ifRevision === undefined) return { ok: false, reason: "invalid revision" };
  return { ok: true, write: { scope, key, valueJson, changedAt, writtenAt: value.writtenAt, ifRevision } };
}

type SettingRowRecord = {
  scope_key: string;
  setting_key: string;
  value_json: string;
  updated_at: string;
  changed_at: string | null;
  writer_device_id: string | null;
  deleted: number;
};

async function readSettingRow(
  env: AttentionRelayEnv,
  userId: string,
  scope: string,
  key: string,
): Promise<SettingRowRecord | null> {
  return await env.DB.prepare(`
    select scope_key, setting_key, value_json, updated_at, changed_at, writer_device_id, deleted
    from account_settings
    where user_id = ? and scope_key = ? and setting_key = ?
  `).bind(userId, scope, key).first<SettingRowRecord>();
}

function rowToSetting(row: SettingRowRecord): AccountSettingRow {
  let value: unknown = null;
  try {
    value = JSON.parse(row.value_json);
  } catch {
    // A row we cannot parse is reported as null rather than dropped. Dropping
    // it would make a corrupted value indistinguishable from a setting the user
    // never set, and the client would then helpfully "restore" its own default
    // over the top.
    value = null;
  }
  return {
    scope: row.scope_key,
    key: row.setting_key,
    value,
    updatedAt: row.updated_at,
    changedAt: row.changed_at,
    writerDeviceId: row.writer_device_id,
    ...(row.deleted ? { deleted: true } : {}),
  };
}

const isMcpSetting = (key: string) => key === "mcp.servers" || key === "mcp.access" || key === "mcp.off"
  || key.startsWith("mcp.access.") || (key.startsWith("device.") && key.endsWith(".mcp.off"));
const localMcpAccessKey = /^mcp\.access\.[a-z0-9_-]+\.project_[a-z0-9_-]+$/;
const MCP_SETTING_KEYS = "(setting_key in ('mcp.servers', 'mcp.access', 'mcp.off') or setting_key glob 'mcp.access.*' or setting_key glob 'device.*.mcp.off')";
// Every write and delete allocates an account-wide monotonic timestamp at
// commit time via the (user_id, updated_at) index. This guarantees two
// concurrent writes to the same key in one millisecond always get distinct
// revisions AND a later-committing write to another key can never land behind
// an already-issued incremental pull cursor.
const ACCOUNT_NEXT_UPDATED_AT =
  "coalesce((select strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds') from account_settings where user_id = ? order by updated_at desc limit 1), '')";

async function handleRead(
  env: AttentionRelayEnv,
  userId: string,
  url: URL,
): Promise<Response> {
  const cursor = parseSinceParam(url);
  const scope = url.searchParams.get("scope")?.trim()
    ? parseAccountScopeKey(url.searchParams.get("scope"))
    : null;
  if (url.searchParams.has("scope") && !scope) {
    return json({ ok: false, error: "invalid scope" }, { status: 400 });
  }
  const keyParam = url.searchParams.get("key");
  const settingKey = keyParam?.trim() ? parseSettingKey(keyParam) : null;
  if (keyParam != null && !settingKey) {
    return json({ ok: false, error: "invalid key" }, { status: 400 });
  }

  const query = buildAccountPageQuery({
    userId,
    cursor,
    scope,
    keyColumns: SETTING_KEY_COLUMNS,
    limit: MAX_SETTINGS_PER_READ,
  });
  const bindings = settingKey
    ? [...query.bindings.slice(0, -1), settingKey, query.bindings[query.bindings.length - 1]]
    : query.bindings;
  const rows = await env.DB.prepare(`
    select scope_key, setting_key, value_json, updated_at, changed_at, writer_device_id, deleted
    from account_settings
    where ${query.where}
      ${settingKey ? "and setting_key = ?" : ""}
      ${url.searchParams.get("mcp") === "1" ? "and " + MCP_SETTING_KEYS : ""}
    order by ${query.orderBy}
    limit ?
  `).bind(...bindings).all<{
    scope_key: string;
    setting_key: string;
    value_json: string;
    updated_at: string;
    changed_at: string | null;
    writer_device_id: string | null;
    deleted: number;
  }>();

  const paged = accountPageResult(rows.results, {
    limit: MAX_SETTINGS_PER_READ,
    keyColumns: SETTING_KEY_COLUMNS,
    cursor,
  });
  return json({
    ok: true,
    settings: paged.page.map(rowToSetting),
    ...(url.searchParams.get("mcp") === "1" ? { conditionalMcpWrites: true } : {}),
    truncated: paged.truncated,
    cursor: paged.cursor,
  });
}

const MAX_SETTINGS_BODY_BYTES = 256 * 1024;

async function settingsAtCapacity(env: AttentionRelayEnv, userId: string, adding: number): Promise<Response | null> {
  if (await countAndGuard({
    env,
    table: "account_settings",
    userId,
    adding,
    ceiling: MAX_SETTINGS_PER_ACCOUNT + MAX_SETTINGS_PER_WRITE,
    extraWhere: " and deleted = 0",
  })) {
    return json(
      { ok: false, error: "account settings limit reached" },
      { status: 507 },
    );
  }
  return null;
}

/**
 * A phone writes directly to the relay. A new account and its project rule
 * must both land or neither can land, even when another device saves in the
 * interval between reviewing the latest registry and finishing the vault write.
 * The dedicated route makes older relays refuse, never ignore the condition.
 */
async function writeMcpSettings(
  env: AttentionRelayEnv, userId: string, writer: string | null,
  writes: ParsedWrite[], expected: unknown,
): Promise<Response> {
  const invalid = () => json({ ok: false, error: "invalid MCP settings comparison" }, { status: 400 });
  if (!writes.length || writes.length > 2 || !Array.isArray(expected) || expected.length > MAX_SETTINGS_PER_WRITE) return invalid();
  const guards = [];
  const seen = new Set<string>();
  for (const entry of expected) {
    if (!isRecord(entry)) return invalid();
    const scope = parseAccountScopeKey(entry.scope);
    const key = parseSettingKey(entry.key);
    const revision = requiredString(entry.revision, 64);
    if (!scope || !key || !isMcpSetting(key) || (entry.revision !== null && !revision)) return invalid();
    const id = `${scope}\0${key}`;
    if (seen.has(id)) return invalid();
    seen.add(id);
    guards.push({ scope, key, revision });
  }
  if (!seen.has("all\0mcp.servers")) return invalid();
  for (const { scope, key } of writes) {
    const allowed = scope === "all"
      ? key === "mcp.servers" || localMcpAccessKey.test(key)
      : key === "mcp.access";
    if (!allowed || !seen.delete(`${scope}\0${key}`)) return invalid();
  }
  const refusal = await settingsAtCapacity(env, userId, writes.length);
  if (refusal) return refusal;
  const updatedAt = new Date().toISOString();
  // Materialize the precondition and commit-time monotonic stamp once, before
  // either upsert. A tombstone is absent, as in GET. Alias rows can be guarded
  // without being rewritten.
  const result = await env.DB.prepare(`
    with changed(already) as materialized (
      select exists(
        select 1 from json_each(?) as expected
        left join account_settings old on old.user_id = ?
          and old.scope_key = json_extract(expected.value, '$.scope')
          and old.setting_key = json_extract(expected.value, '$.key') and old.deleted = 0
        where old.updated_at is not json_extract(expected.value, '$.revision')
      )
    ),
    stamp(ts) as materialized (
      select max(?, ${ACCOUNT_NEXT_UPDATED_AT})
    )
    insert into account_settings(
      user_id, scope_key, setting_key, value_json, updated_at, changed_at, writer_device_id, deleted
    )
    select ?, json_extract(item.value, '$.scope'), json_extract(item.value, '$.key'),
      json_extract(item.value, '$.valueJson'), (select ts from stamp), json_extract(item.value, '$.changedAt'), ?, 0
    from json_each(?) as item where (select already from changed) = 0
    on conflict(user_id, scope_key, setting_key) do update set
      value_json = excluded.value_json, updated_at = excluded.updated_at,
      changed_at = excluded.changed_at, writer_device_id = excluded.writer_device_id, deleted = 0
    returning updated_at
  `).bind(JSON.stringify(guards), userId, updatedAt, userId, userId, writer, JSON.stringify(writes)).all<{ updated_at: string }>();
  if (result.results.length !== writes.length) {
    return json({ ok: false, error: "Connections changed on another device. Reload and review them before saving." }, { status: 409 });
  }
  const revision = result.results.reduce((stamp, row) => row.updated_at > stamp ? row.updated_at : stamp, updatedAt);
  return json({ ok: true, written: writes.length, updatedAt: revision });
}

/**
 * The SQL statement for one account-settings write.
 *
 * - `ifRevision === SETTINGS_REVISION_ABSENT`: succeed only when no live row
 *   exists (either absent or a tombstone with `deleted = 1`).
 * - `ifRevision` is a revision string: succeed only when a live row (`deleted = 0`)
 *   still carries that exact `updated_at`. No same-device bypass — multiple
 *   browser tabs or devices on hosted web share `deviceId: "ade-web"`.
 * - `ifRevision === null`: legacy unconditional write (still guarded by optional
 *   `writtenAt` when `itemResults` is true) that still advances `updated_at`
 *   monotonically so concurrent conditional writers always detect it.
 */
function settingWriteStatement(
  env: AttentionRelayEnv,
  userId: string,
  write: ParsedWrite,
  scoutGuarded: boolean,
  updatedAt: string,
  writerDeviceId: string | null,
  itemResults: boolean,
  clock: ReturnType<typeof writeClock>,
): D1PreparedStatement {
  if (write.ifRevision === SETTINGS_REVISION_ABSENT) {
    return env.DB.prepare(`
      insert into account_settings(
        user_id, scope_key, setting_key, value_json, updated_at, changed_at, writer_device_id, deleted
      )
      select ?, ?, ?, ?, max(?, ${ACCOUNT_NEXT_UPDATED_AT}), ?, ?, 0
      where ${scoutGuarded ? LIVE_SCOUT_GUARD_SQL : "1"}
      on conflict(user_id, scope_key, setting_key) do update set
        value_json = excluded.value_json,
        updated_at = excluded.updated_at,
        changed_at = excluded.changed_at,
        writer_device_id = excluded.writer_device_id,
        deleted = 0
      where account_settings.deleted = 1
      returning updated_at
    `).bind(
      userId,
      write.scope,
      write.key,
      write.valueJson,
      updatedAt,
      userId,
      write.changedAt,
      writerDeviceId,
      ...(scoutGuarded ? liveScoutGuardBinds(userId, write) : []),
    );
  }
  if (write.ifRevision !== null) {
    return env.DB.prepare(`
      update account_settings
      set value_json = ?,
        updated_at = max(?, ${ACCOUNT_NEXT_UPDATED_AT}),
        changed_at = ?,
        writer_device_id = ?,
        deleted = 0
      where user_id = ? and scope_key = ? and setting_key = ?
        and deleted = 0
        and updated_at = ?
        ${scoutGuarded ? `and (${LIVE_SCOUT_GUARD_SQL})` : ""}
      returning updated_at
    `).bind(
      write.valueJson,
      updatedAt,
      userId,
      write.changedAt,
      writerDeviceId,
      userId,
      write.scope,
      write.key,
      write.ifRevision,
      ...(scoutGuarded ? liveScoutGuardBinds(userId, write) : []),
    );
  }
  return env.DB.prepare(`
    insert into account_settings(
      user_id, scope_key, setting_key, value_json, updated_at, changed_at, writer_device_id, deleted
    )
    select ?, ?, ?, ?, max(?, ${ACCOUNT_NEXT_UPDATED_AT}), ?, ?, 0
    where ${scoutGuarded ? LIVE_SCOUT_GUARD_SQL : "1"}
    on conflict(user_id, scope_key, setting_key) do update set
      value_json = excluded.value_json,
      updated_at = excluded.updated_at,
      changed_at = excluded.changed_at,
      writer_device_id = excluded.writer_device_id,
      deleted = 0
    where account_settings.updated_at <= ? or account_settings.writer_device_id = ?
    returning updated_at
  `).bind(
    userId,
    write.scope,
    write.key,
    write.valueJson,
    updatedAt,
    userId,
    write.changedAt,
    writerDeviceId,
    ...(scoutGuarded ? liveScoutGuardBinds(userId, write) : []),
    staleWriteThreshold(clock, itemResults ? write.writtenAt : null),
    writerDeviceId,
  );
}

async function handleWrite(
  request: Request,
  env: AttentionRelayEnv,
  userId: string,
  conditionalMcp = false,
): Promise<Response> {
  const parsedBody = await readJsonBodyWithinLimit(request, MAX_SETTINGS_BODY_BYTES);
  if (!parsedBody.ok) {
    return json(
      { ok: false, error: parsedBody.status === 413 ? "payload too large" : "invalid json" },
      { status: parsedBody.status },
    );
  }
  const body = parsedBody.value;
  if (!isRecord(body) || !Array.isArray(body.settings)) {
    return json({ ok: false, error: "settings array required" }, { status: 400 });
  }
  if (body.settings.length > MAX_SETTINGS_PER_WRITE) {
    return json(
      { ok: false, error: "too many settings in one write" },
      { status: 413 },
    );
  }
  const writerDeviceId = requiredString(body.deviceId, 128);
  // Per-item answers and the stale check are opt-in (see the vault): a client
  // that does not ask reads a 200 as "every setting landed".
  const itemResults = !conditionalMcp && body.itemResults === true;
  const clock = writeClock(body.sentAt);

  const verdicts = body.settings.map(checkWriteItem);
  const firstRefusal = verdicts.find((verdict) => !verdict.ok);
  if (firstRefusal && !itemResults) {
    // One bad item fails the whole batch. A partial success is the worst
    // outcome here: the caller believes its settings landed, and the one that
    // silently did not is the one it will never look at again.
    const index = verdicts.indexOf(firstRefusal);
    return json(
      { ok: false, error: "invalid setting", index, reason: (firstRefusal as { reason: string }).reason },
      { status: 400 },
    );
  }
  const parsed = verdicts.flatMap((verdict) => (verdict.ok ? [verdict.write] : []));
  if (conditionalMcp && !parsed.length) return json({ ok: false, error: "MCP settings required" }, { status: 400 });
  if (!parsed.length) {
    return json({
      ok: true,
      written: 0,
      updatedAt: null,
      ...(itemResults ? { results: verdicts.map(accountRefusalResult) } : {}),
    });
  }

  if (conditionalMcp) return writeMcpSettings(env, userId, writerDeviceId, parsed, body.expected);
  if (!itemResults && parsed.length > 1 && parsed.some((write) => write.ifRevision !== null)) {
    return json({ ok: false, error: "itemResults required for conditional batch writes" }, { status: 400 });
  }
  const refusal = await settingsAtCapacity(env, userId, parsed.length);
  if (refusal) return refusal;

  // Stamped here, never by the caller. Machine clocks disagree, and ADE has
  // already had one sync bug caused by trusting a peer's clock for ordering.
  // Last-writer-wins therefore means "last to reach the server", which is
  // well-defined and cannot be moved by a machine with a wrong date. The
  // exceptions are an explicit exact-revision CAS (`ifRevision`) and a stale
  // write check (`staleWriteThreshold`, corrected by `sentAt`).
  //
  // A live scout record that would add a scout past the cap writes nothing:
  // its count is in the insert's own `where` (one statement), so two clients
  // creating at once can't both pass it (`LIVE_SCOUT_GUARD_SQL`).
  let updatedAt = new Date(clock.nowMs).toISOString();
  const scoutGuarded = parsed.map(isLiveScoutWrite);
  const outcomes = await env.DB.batch<{ updated_at: string }>(
    parsed.map((write, index) => settingWriteStatement(
      env,
      userId,
      write,
      scoutGuarded[index]!,
      updatedAt,
      writerDeviceId,
      itemResults,
      clock,
    )),
  );

  // A guarded write that changed nothing was the cap's when no row is behind
  // it, or when the guard still fails (a stale edit of a live scout passes it).
  const overCap = new Set<number>();
  const itemStamps: Array<string | undefined> = new Array(parsed.length);
  for (const [index, write] of parsed.entries()) {
    const stamp = outcomes[index]?.results?.[0]?.updated_at;
    if (typeof stamp === "string") {
      itemStamps[index] = stamp;
      if (stamp > updatedAt) updatedAt = stamp;
    }
    if (!scoutGuarded[index] || changesOf(outcomes[index]) > 0) continue;
    const stored = await readSettingRow(env, userId, write.scope, write.key);
    // On a timestamp CAS UPDATE, a missing/deleted/moved row caused changes === 0,
    // never the live-scout cap guard.
    const isTimestampCas = write.ifRevision !== null && write.ifRevision !== SETTINGS_REVISION_ABSENT;
    if (isTimestampCas && (!stored || stored.deleted || stored.updated_at !== write.ifRevision)) continue;
    const guardHolds = stored
      ? await env.DB.prepare(`select (${LIVE_SCOUT_GUARD_SQL}) as ok`).bind(...liveScoutGuardBinds(userId, write)).first<{ ok: number }>()
      : null;
    if (!guardHolds?.ok) overCap.add(index);
  }

  if (!itemResults) {
    if (overCap.size) {
      return json(
        { ok: false, error: SCOUTS_LIMIT_SENTENCE, code: SCOUTS_LIMIT_CODE, index: [...overCap][0] },
        { status: 409 },
      );
    }
    const staleIndex = parsed.findIndex((write, index) => write.ifRevision !== null && changesOf(outcomes[index]) === 0);
    if (staleIndex !== -1) {
      const write = parsed[staleIndex]!;
      const row = await readSettingRow(env, userId, write.scope, write.key);
      return json(
        { ok: false, error: "a newer value exists", code: "stale", index: staleIndex, current: row ? rowToSetting(row) : null },
        { status: 409 },
      );
    }
    return json({ ok: true, written: parsed.length, updatedAt });
  }

  const { results, written } = await accountWriteResults(verdicts, outcomes, async (write): Promise<AccountSettingRow | null> => {
    const row = await readSettingRow(env, userId, write.scope, write.key);
    return row ? rowToSetting(row) : null;
  });
  // The cap's refusal is the item's own, never a stale row to adopt. Attach
  // each written item's actual monotonic stamp so batch callers can cache exact revisions.
  let parsedIndex = 0;
  const answered = verdicts.map((verdict, index) => {
    if (!verdict.ok) return results[index]!;
    const capped = overCap.has(parsedIndex);
    const stamp = itemStamps[parsedIndex];
    parsedIndex += 1;
    if (capped) return { status: "rejected" as const, reason: SCOUTS_LIMIT_CODE };
    const itemResult = results[index]!;
    return itemResult.status === "written" && stamp
      ? { ...itemResult, updatedAt: stamp }
      : itemResult;
  });
  return json({ ok: true, written, updatedAt: written > 0 ? updatedAt : null, results: answered });
}

/**
 * The way out. A setting you can set and never unset is a one-way door, and the
 * reset controls on every preference page need this to mean something.
 *
 * With `?writtenAt=` (and `sentAt`), a delete made before the stored row was
 * last written is refused with `409 stale` and the stored row, unless the
 * deleting device (`?deviceId=`) wrote that row itself.
 */
async function handleDelete(
  env: AttentionRelayEnv,
  userId: string,
  url: URL,
  scopeRaw: string | null,
  keyRaw: string | null,
): Promise<Response> {
  const scope = parseAccountScopeKey(scopeRaw);
  const key = parseSettingKey(keyRaw);
  if (!scope || !key) {
    return json({ ok: false, error: "invalid setting" }, { status: 400 });
  }
  // A scout's `bots.deleted.<id>` row is its delete for good: removing it would
  // bring back a record the scouts cap no longer counts.
  if (scope === SCOUT_SCOPE && key.startsWith(SCOUT_DELETED_PREFIX)) {
    return json({ ok: false, error: "A deleted scout stays deleted.", code: "scout_deleted" }, { status: 409 });
  }
  const clock = writeClock(url.searchParams.get("sentAt"));
  const threshold = staleWriteThreshold(clock, url.searchParams.get("writtenAt"));
  const deviceId = requiredString(url.searchParams.get("deviceId"), 128);
  const updatedAt = new Date(clock.nowMs).toISOString();
  const result = await env.DB.prepare(`
    update account_settings
    set deleted = 1, value_json = 'null',
      updated_at = max(?, ${ACCOUNT_NEXT_UPDATED_AT}),
      writer_device_id = ?
    where user_id = ? and scope_key = ? and setting_key = ? and deleted = 0
      and (updated_at <= ? or writer_device_id = ?)
  `).bind(updatedAt, userId, deviceId, userId, scope, key, threshold, deviceId).run();
  const deleted = (result.meta?.changes ?? 0) > 0;
  if (!deleted && url.searchParams.has("writtenAt")) {
    const row = await readSettingRow(env, userId, scope, key);
    if (row && !row.deleted && row.updated_at > threshold) {
      return json(
        { ok: false, error: "a newer value exists", code: "stale", current: rowToSetting(row) },
        { status: 409 },
      );
    }
  }
  // Idempotent on purpose: a retry after a dropped response must not be an
  // error, or a flaky network turns a reset into a stuck one. The row stays as
  // a tombstone so a `since` pull can tell other machines to drop the key.
  return json({ ok: true, deleted });
}

/**
 * Routes under `/attention/account/settings`. Returns `null` when the path is
 * not ours, so the caller can keep matching.
 *
 * The caller has already authenticated: `userId` is the verified account, and
 * every statement here is scoped to it. There is no route that names another
 * account, so one cannot be reached by guessing a path.
 */
export async function handleAccountSettingsRoute(
  request: Request,
  env: AttentionRelayEnv,
  url: URL,
  userId: string,
  route: string[],
): Promise<Response | null> {
  if (route[0] !== "settings") return null;

  if (route.length === 1 && request.method === "GET") {
    return await handleRead(env, userId, url);
  }
  if (route.length === 2 && route[1] === "mcp" && request.method === "PUT") {
    return await handleWrite(request, env, userId, true);
  }
  if (route.length === 1 && request.method === "PUT") {
    return await handleWrite(request, env, userId);
  }
  if (route.length === 3 && request.method === "DELETE") {
    return await handleDelete(
      env,
      userId,
      url,
      decodePathSegment(route[1]),
      decodePathSegment(route[2]),
    );
  }
  return null;
}

/** A scout id (`BOT_ID_PATTERN` in `apps/desktop/src/shared/types/bots.ts`; keep the two the same). */
const SCOUT_ID_PATTERN = /^(?:cto_[a-z2-7]{20}|bot_[a-z2-7]{26})$/;
const SCOUT_HOME_PREFIX = "bots.home.";
/** Accounts one release check may name, and scouts per account (`MAX_LIVE_SCOUTS_PER_ACCOUNT` live, plus deleted ones). */
const RELEASE_FACTS_MAX_ACCOUNTS = 50;
const RELEASE_FACTS_MAX_SCOUTS = 100;

export type ScoutReleaseFacts = {
  userId: string;
  /** The named scouts that have a `bots.deleted.<id>` row: deleted for good. */
  deleted: string[];
  /** Every live scout's DAEX Cloud home (`bots.home.<id>` with `kind: "cloud"`): not deleted by its row or its record. */
  cloudHomes: Array<{ botId: string; instanceId: string | null; machineKey: string | null }>;
  /** Every live scout whose home is a computer by its device (`kind: "machine"`): the directory knows which devices are DAEX Cloud computers. */
  machineHomes: Array<{ botId: string; deviceId: string }>;
};

/**
 * `POST /directory/scouts/release-facts` from the account directory's minute
 * cron (`botComputerRelease.ts` there): for each account and the scouts whose
 * own DAEX Cloud computer rests, which of them are deleted for good, and
 * where every live scout of the account is homed. The directory
 * frees a scout's computer only when its scout is deleted and no live scout
 * names that computer; this route only answers, it changes nothing.
 * Directory provenance is the only credential (the cron has no account
 * token), so it reads nothing but those facts. A browser never reaches it.
 */
export async function handleDirectoryScoutReleaseFacts(
  request: Request,
  env: AttentionRelayEnv,
  url: URL,
  checkProvenance: (request: Request, env: AttentionRelayEnv) => { ok: true } | { response: Response },
  accountKeysFor: (env: AttentionRelayEnv, clerkUserId: string) => Promise<string[]>,
): Promise<Response | null> {
  if (url.pathname !== "/directory/scouts/release-facts") return null;
  if (request.headers.get("origin")) return json({ ok: false, error: "origin not allowed" }, { status: 403 });
  if (request.method !== "POST") return json({ ok: false, error: "not found" }, { status: 404 });
  const provenance = checkProvenance(request, env);
  if ("response" in provenance) return provenance.response;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid json" }, { status: 400 });
  }
  const asked = isRecord(body) && Array.isArray(body.accounts) ? body.accounts : null;
  if (!asked || asked.length > RELEASE_FACTS_MAX_ACCOUNTS) return json({ ok: false, error: "invalid release check" }, { status: 400 });
  const accounts: Array<{ userId: string; botIds: string[] }> = [];
  for (const entry of asked) {
    const userId = isRecord(entry) ? requiredString(entry.userId, 256) : null;
    const botIds = isRecord(entry) && Array.isArray(entry.botIds) ? entry.botIds : null;
    if (!userId || !botIds || botIds.length > RELEASE_FACTS_MAX_SCOUTS || !botIds.every((id) => typeof id === "string" && SCOUT_ID_PATTERN.test(id))) {
      return json({ ok: false, error: "invalid release check" }, { status: 400 });
    }
    accounts.push({ userId, botIds: [...new Set(botIds as string[])] });
  }
  const answers: ScoutReleaseFacts[] = [];
  for (const account of accounts) {
    const facts: ScoutReleaseFacts = { userId: account.userId, deleted: [], cloudHomes: [], machineHomes: [] };
    const accountKeys = await accountKeysFor(env, account.userId);
    // Unread, never "no scout lives anywhere": a move deletes a computer on that answer.
    if (accountKeys.length === 0) return json({ ok: false, error: "account sign-in is not configured" }, { status: 503 });
    for (const accountKey of accountKeys) {
      const [deleted, homes] = await Promise.all([
        env.DB.prepare(`
          select substr(setting_key, ${SCOUT_DELETED_PREFIX.length + 1}) as bot_id from account_settings
          where user_id = ? and scope_key = ? and deleted = 0
            and setting_key in (select '${SCOUT_DELETED_PREFIX}' || value from json_each(?))
        `).bind(accountKey, SCOUT_SCOPE, JSON.stringify(account.botIds)).all<{ bot_id: unknown }>(),
        // The range on `setting_key` is the primary key's (`bots.home/` follows every `bots.home.` key).
        env.DB.prepare(`
          select substr(h.setting_key, ${SCOUT_HOME_PREFIX.length + 1}) as bot_id, json_extract(h.value_json, '$.kind') as kind,
            json_extract(h.value_json, '$.instanceId') as instance_id, json_extract(h.value_json, '$.machineKey') as machine_key,
            json_extract(h.value_json, '$.deviceId') as device_id
          from account_settings h
          where h.user_id = ? and h.scope_key = ? and h.deleted = 0
            and h.setting_key >= '${SCOUT_HOME_PREFIX}' and h.setting_key < 'bots.home/'
            and json_valid(h.value_json) and json_extract(h.value_json, '$.kind') in ('cloud', 'machine')
            and not exists (
              select 1 from account_settings t where t.user_id = h.user_id and t.scope_key = h.scope_key and t.deleted = 0
                and t.setting_key = '${SCOUT_DELETED_PREFIX}' || substr(h.setting_key, ${SCOUT_HOME_PREFIX.length + 1})
            )
            and not exists (
              select 1 from account_settings r where r.user_id = h.user_id and r.scope_key = h.scope_key and r.deleted = 0
                and r.setting_key = '${SCOUT_RECORD_PREFIX}' || substr(h.setting_key, ${SCOUT_HOME_PREFIX.length + 1})
                and ${scoutRecordDeletedSql("r")}
            )
          limit ?
        `).bind(accountKey, SCOUT_SCOPE, RELEASE_FACTS_MAX_SCOUTS).all<{ bot_id: unknown; kind: unknown; instance_id: unknown; machine_key: unknown; device_id: unknown }>(),
      ]);
      for (const row of deleted.results ?? []) {
        if (typeof row.bot_id === "string" && !facts.deleted.includes(row.bot_id)) facts.deleted.push(row.bot_id);
      }
      for (const row of homes.results ?? []) {
        if (typeof row.bot_id !== "string") continue;
        if (row.kind === "machine") {
          if (typeof row.device_id === "string") facts.machineHomes.push({ botId: row.bot_id, deviceId: row.device_id });
          continue;
        }
        facts.cloudHomes.push({
          botId: row.bot_id,
          instanceId: typeof row.instance_id === "string" ? row.instance_id : null,
          machineKey: typeof row.machine_key === "string" ? row.machine_key : null,
        });
      }
    }
    answers.push(facts);
  }
  return json({ ok: true, accounts: answers });
}
