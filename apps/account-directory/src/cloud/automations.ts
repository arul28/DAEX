import { hasSavedCloudSignInKey } from "./accountSignIns";
import { isAdeFreeModelId } from "../../../desktop/src/shared/adeFreeModels";
import { readBoundedBody } from "../sinkUtils";
import { constantTimeEqual, sha256Hex, toHex } from "../../../worker-common/src/crypto";
import { connectGitHubSentence, githubRepoVisibility, notifyAccount, readVaultGit, type RelayEnv, type VaultGit } from "./accountVault";
import { isTimeZone, nextFireAt, parseCron } from "./automationSchedule";
import {
  AUTOMATION_WEBHOOK_UNTRUSTED_NOTICE,
  CLOUD_AUTOMATION_DEFAULT_RUNS_PER_HOUR,
  CLOUD_AUTOMATION_HOOK_HEADERS,
  CLOUD_AUTOMATION_PROMPT_VARIABLE,
  CLOUD_AUTOMATION_RUN_STAGE,
  CLOUD_LAUNCH_MAX_PROMPT_CHARS,
  CLOUD_PATHS,
  type CloudAutomationRegistered,
  type CloudAutomationRegistration,
  type CloudAutomationRun,
  type CloudAutomationRunState,
  type CloudAutomationSpec,
  type CloudAutomationSummary,
  type CloudAutomationTrigger,
  type CloudLaunchRecord,
  type CloudTierId,
} from "./contract";
import { GIT_ORIGIN } from "../artifacts/contract";
import { launchOriginOf, UNREADABLE_REQUEST_MESSAGE, badRequest, fail, json, readJson } from "./http";
import { cloneOriginOf, projectKeysOf } from "./repositoryAddresses";
import { accountTokenStaleResponse } from "../machineGrants";
import { isCloudBlocked, newWorkRefusal } from "./blocks";
import { isFreeAccountNetworkBlocked } from "./freeNetworks";
import { startServerLaunch, type LaunchRouteDeps, type ParsedLaunchRequest } from "./launches";
import { planRunsInCloudChat } from "./planSwitch";
import { deleteThroughGate } from "./deleteGate";
import { cleanupBusy } from "./jobs";
import { askedSize, isLegacySize, launchSizeFields } from "./plans";
import { CloudProviderError, isGoneError, type CloudProvider } from "./provider";
import { logCloud, ownedComputer, reportCloudFailure } from "./store";

/**
 * Automations whose home is ADE Cloud (docs/features/ade-cloud/README.md,
 * "Automations whose home is DAEX Cloud", and docs/features/automations/README.md).
 *
 * A rule's home is one of the person's computers, or ADE Cloud. For a cloud
 * home no computer starts it (every brain reads the home as "not here"); the
 * brain that saved the home registers the rule here, compiled into a run
 * spec, and this module watches its trigger:
 *
 * - a schedule: the stored next fire time, read by the minute cron in the
 *   same one indexed statement that finds runs needing the server;
 * - a custom webhook: the webhook relay forwards each delivery here, signed
 *   with a per-hook key (`handleAutomationDelivery`);
 * - Run now.
 *
 * Each run is one server launch (`startServerLaunch`, launch id = run id,
 * made by `automation`): saving the rule was the person's yes. One run at a
 * time per rule with at most one waiting, a storm stop (`max_runs_per_hour`), and
 * after the run its computer is freed (work pushed, the lane kept as a lane
 * without a computer) unless the rule keeps it. A run that can't start fails
 * before anything is made, says why, and tells the person.
 *
 * Nothing here polls a machine: the cron reads D1 once a minute, and a
 * computer's launch reports (`noteAutomationLaunchProgress`) move a run on.
 */

const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$/;
const HOOK_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_RULES_PER_ACCOUNT = 50;
const MAX_RUNS_PER_HOUR_CAP = 60;
/**
 * History kept per rule; older ended runs go when a new one is recorded. A
 * run (not a skipped trigger) younger than `RUNS_COUNTED_MS` always stays:
 * the storm stop counts those rows.
 */
const RUNS_KEPT_PER_RULE = 50;
const RUNS_COUNTED_MS = 2 * 60 * 60_000;
const RUNS_LISTED = 20;
/** A schedule missed by less than this gets one catch-up run; older is skipped and recorded. */
const CATCH_UP_MS = 60 * 60_000;
/** A run whose computer hasn't said anything this long is stopped (its work pushed, its lane kept). */
const RUN_MAX_MS = 6 * 60 * 60_000;
/** A start the Worker never finished (its request died) is tried again after this. The launch id makes it safe. */
const START_STALE_MS = 10 * 60_000;
/** A start that keeps waiting for ADE Cloud (no provider, or it answered 503) fails after this. */
const START_GIVE_UP_MS = 60 * 60_000;
/** A finishing claim older than this was lost (the Worker died): the next tick takes it again. */
const FINISH_CLAIM_MS = 20 * 60_000;
/** A run whose computer is busy tries again after this, not every minute: the runs that can end now come first (`FINISHES_PER_TICK`). */
const FINISH_RETRY_MS = 5 * 60_000;
const CRON_ROWS = 40;
const FINISHES_PER_TICK = 3;
/** The relay signs at send time, so a forward older than this is a replay. */
const HOOK_MAX_SKEW_MS = 5 * 60_000;
const MAX_TRIGGER_BODY_CHARS = 20_000;
const EMAIL_EVERY_MS = 24 * 60 * 60_000;
const HOOK_KEY_LABEL = "ade.cloud.automation-hook.v1";

const MAX_BODY_FIELDS = 40;

type RuleRow = {
  user_id: string;
  rule_id: string;
  enabled: number;
  project_origin: string;
  name: string;
  spec_json: string;
  rule_version: string;
  spec_digest: string;
  cron: string | null;
  timezone: string | null;
  next_fire_at: number | null;
  starts_at: number;
  hook_id: string | null;
  hook_salt: string | null;
  git_ok: number | null;
  repo_visibility: string | null;
  max_runs_per_hour: number;
  keep_computer: number;
  paused_reason: string | null;
  paused_at: number | null;
  emailed_at: number | null;
  created_at: number;
  updated_at: number;
};

type RunRow = {
  run_id: string;
  user_id: string;
  rule_id: string;
  trigger_kind: CloudAutomationTrigger["kind"];
  trigger_summary: string | null;
  trigger_json: string | null;
  delivery_id: string | null;
  state: CloudAutomationRunState;
  reason: string | null;
  outcome: string | null;
  lane_id: string | null;
  instance_id: string | null;
  computer: string | null;
  claimed_at: number | null;
  not_before: number | null;
  started_at: number | null;
  ended_at: number | null;
  created_at: number;
  updated_at: number;
};

/**
 * What a run's trigger brought: the prompt reads it, and a queued run keeps
 * it. `fields` holds the values of the `{{trigger.body.*}}` paths the prompt
 * names, read from the whole body when it came (the kept `body` is cut short).
 */
type TriggerFacts = {
  kind: CloudAutomationTrigger["kind"];
  summary: string | null;
  body?: string | null;
  method?: string | null;
  fields?: Record<string, string>;
  firedAt: number;
  deliveryId?: string | null;
};

/** What a run needs from the request (or the cron) that started it. */
export type AutomationDeps = {
  provider: CloudProvider | null;
  now: number;
  createComputer: LaunchRouteDeps["createComputer"];
  /** Optional unverified-network / GitHub gate checked only when registering an enabled automation (disabling always stays allowed). */
  checkRegisterGate?: () => Promise<Response | null>;
};

const notFound = () => fail("not_found", "DAEX Cloud has no such automation.", 404);
const OPEN_STATES = "('queued', 'starting', 'running', 'finishing')";
const ACTIVE_STATES = "('starting', 'running')";

/* ---- The spec ---- */

/** Like `shortString` in http.ts, but keeps tabs and line breaks: a prompt or rule may span lines. */
function multilineShortString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

function parseTrigger(value: unknown): CloudAutomationTrigger | string {
  const raw = value && typeof value === "object" ? value as Record<string, unknown> : null;
  if (raw?.kind === "manual") return { kind: "manual" };
  if (raw?.kind === "schedule") {
    const cron = multilineShortString(raw.cron, 120);
    if (!cron || !parseCron(cron)) return "That schedule isn't one DAEX can read.";
    if (!isTimeZone(raw.timezone)) return "That schedule's time zone isn't one DAEX knows.";
    return { kind: "schedule", cron, timezone: raw.timezone };
  }
  if (raw?.kind === "webhook") {
    if (typeof raw.hookId !== "string" || !HOOK_ID.test(raw.hookId)) return "That webhook can't be used.";
    const maxAge = raw.maxAgeMinutes == null ? null : Number(raw.maxAgeMinutes);
    if (maxAge != null && (!Number.isInteger(maxAge) || maxAge < 1 || maxAge > 7 * 24 * 60)) return "That webhook's age limit can't be used.";
    return { kind: "webhook", hookId: raw.hookId, ...(maxAge ? { maxAgeMinutes: maxAge } : {}) };
  }
  // Everything else watches something on one computer, or GitHub and Linear (not on ADE Cloud yet).
  return "DAEX Cloud runs a rule on a schedule, a custom webhook or Run now. Other triggers run on one of your computers.";
}

/** Only while the provider's plan switch is off (`planRunsInCloudChat`). */
const KEY_REQUIRED = "Automations on DAEX Cloud can't use this subscription right now. Choose Use key for this automation or pick a different model.";

async function needsKeyChoice(env: Parameters<typeof planRunsInCloudChat>[0], userId: string, spec: CloudAutomationSpec, now: number): Promise<boolean> {
  const { provider, credentialId } = spec.chat;
  return (provider === "claude" || provider === "codex") && credentialId !== "default" && !await planRunsInCloudChat(env, userId, provider, now);
}

async function parseRegistration(env: Parameters<typeof planRunsInCloudChat>[0], userId: string, body: Record<string, unknown>, now: number): Promise<CloudAutomationRegistration | string> {
  const registration = parseRule(body);
  if (typeof registration === "string") return registration;
  return registration.enabled && await needsKeyChoice(env, userId, registration.spec, now) ? KEY_REQUIRED : registration;
}

// Rules saved before Cloud required an explicit key, or while plans ran there, can still be read.
// Check permission to run separately, including for manual and queued starts.
function parseRule(body: Record<string, unknown>): CloudAutomationRegistration | string {
  const ruleVersion = multilineShortString(body.ruleVersion, 64);
  if (!ruleVersion) return "A registration needs the rule's version.";
  if (typeof body.enabled !== "boolean") return "A registration says whether the rule is on.";
  const startsAt = body.startsAt == null ? null : Number(body.startsAt);
  if (startsAt != null && !Number.isFinite(startsAt)) return UNREADABLE_REQUEST_MESSAGE;
  const spec = body.spec && typeof body.spec === "object" ? body.spec as Record<string, unknown> : null;
  const name = multilineShortString(spec?.name, 200);
  if (!spec || !name) return "A registration needs the rule's name.";
  const project = spec.project && typeof spec.project === "object" ? spec.project as Record<string, unknown> : null;
  const origin = launchOriginOf(project?.origin);
  if (!origin) return "Choose a DAEX or GitHub repository to run this rule.";
  if (!Array.isArray(spec.triggers) || spec.triggers.length === 0 || spec.triggers.length > 8) return "A rule on DAEX Cloud needs a trigger.";
  const triggers: CloudAutomationTrigger[] = [];
  for (const entry of spec.triggers) {
    const trigger = parseTrigger(entry);
    if (typeof trigger === "string") return trigger;
    triggers.push(trigger);
  }
  if (triggers.filter((trigger) => trigger.kind === "schedule").length > 1) return "A rule on DAEX Cloud takes one schedule.";
  if (triggers.filter((trigger) => trigger.kind === "webhook").length > 1) return "A rule on DAEX Cloud takes one webhook.";
  const size = askedSize(spec);
  if (!size || size.type === "mac" || isLegacySize(size)) return "That size isn't one DAEX Cloud offers.";
  const chat = spec.chat && typeof spec.chat === "object" ? spec.chat as Record<string, unknown> : null;
  const provider = typeof chat?.provider === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(chat.provider) ? chat.provider : null;
  const modelId = typeof chat?.modelId === "string" && /^[A-Za-z0-9_.:/-]{1,200}$/.test(chat.modelId) ? chat.modelId : null;
  const permissions = typeof chat?.permissions === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(chat.permissions) ? chat.permissions : null;
  const effort = chat?.effort == null ? null : typeof chat.effort === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(chat.effort) ? chat.effort : undefined;
  const prompt = typeof chat?.prompt === "string" ? chat.prompt : null;
  if (!provider || !modelId || !permissions || effort === undefined || !prompt?.trim()) return "A rule on DAEX Cloud needs its model, permissions and prompt.";
  if (chat?.credentialId != null && (chat.credentialId !== "default" || !["claude", "codex", "antigravity", "grok"].includes(provider))) {
    return "Choose a supported Cloud API key for this automation.";
  }
  // Room for the trigger's own text the server adds.
  if (prompt.length > CLOUD_LAUNCH_MAX_PROMPT_CHARS - MAX_TRIGGER_BODY_CHARS - 2_000) return "This rule's prompt is too long for DAEX Cloud.";
  const lane = spec.lane && typeof spec.lane === "object" ? spec.lane as Record<string, unknown> : null;
  const from = lane?.from == null ? null : typeof lane.from === "string" && /^[A-Za-z0-9._/@+-]{1,250}$/.test(lane.from) ? lane.from : undefined;
  if (from === undefined) return "That branch name can't be used.";
  const limits = spec.limits && typeof spec.limits === "object" ? spec.limits as Record<string, unknown> : null;
  const perHour = limits?.maxRunsPerHour == null ? null : Number(limits.maxRunsPerHour);
  if (perHour != null && (!Number.isInteger(perHour) || perHour < 1 || perHour > MAX_RUNS_PER_HOUR_CAP)) return `A rule runs at most ${MAX_RUNS_PER_HOUR_CAP} times an hour.`;
  if (spec.timezone != null && !isTimeZone(spec.timezone)) return "That rule's time zone isn't one DAEX knows.";
  // Only `trigger.*` and `run.*` (and the clock) are variables on a computer; other braces are the prompt's own text.
  const unknown = promptVariables(prompt).find((variable) => /^(?:trigger|run)\./.test(variable) && !CLOUD_AUTOMATION_PROMPT_VARIABLE.test(variable));
  if (unknown) return `DAEX Cloud can't fill {{${unknown}}} in this rule's prompt.`;
  return {
    ruleVersion,
    enabled: body.enabled,
    startsAt,
    spec: {
      name,
      project: { origin },
      triggers,
      ...launchSizeFields(size),
      chat: { provider, modelId, ...(chat?.credentialId === "default" ? { credentialId: "default" as const } : {}), ...(effort ? { effort } : {}), permissions, ...(chat?.fast === true ? { fast: true } : {}), prompt },
      lane: { from },
      limits: { maxRunsPerHour: perHour, keepComputer: limits?.keepComputer === true },
      ...(typeof spec.timezone === "string" ? { timezone: spec.timezone } : {}),
      ...(spec.channel === "beta" ? { channel: "beta" as const } : {}),
    },
  };
}

/**
 * ADE Free Models run only while a person has the chat open (`freeModels.ts`),
 * so an unattended run can't use one: refused when the rule is saved, and a
 * run of a rule saved before is failed before anything is made.
 */
const FREE_MODEL_AUTOMATION_REFUSAL = "DAEX Free Models run only while you have the chat open, so a DAEX Cloud automation can't use one. Pick another model for this rule.";

/** The stored spec, put through the registration's own checks; null (logged) when it isn't one. */
function specOf(row: RuleRow): CloudAutomationSpec | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.spec_json);
  } catch (error) {
    reportCloudFailure("cloud.automation_spec_unreadable", { ruleId: row.rule_id, error: error instanceof Error ? error.name : "unknown" });
    return null;
  }
  const checked = parsed && typeof parsed === "object"
    ? parseRule({ ruleVersion: row.rule_version, enabled: row.enabled === 1, spec: parsed })
    : "not an object";
  if (typeof checked === "string") {
    reportCloudFailure("cloud.automation_spec_unreadable", { ruleId: row.rule_id, error: "shape" });
    return null;
  }
  return checked.spec;
}

const PROMPT_VARIABLE = /\{\{\s*([^}\s]+)\s*\}\}/g;

/** Every `{{variable}}` a prompt names. */
function promptVariables(prompt: string): string[] {
  return [...prompt.matchAll(PROMPT_VARIABLE)].map((match) => match[1]!);
}

/** A JSON body's value at a dotted path, as the desktop templates it: a string as is, anything else as JSON, missing as "". */
function bodyField(parsed: unknown, path: string): string {
  let cursor: unknown = parsed;
  for (const segment of path.split(".").filter(Boolean)) {
    if (cursor == null || typeof cursor !== "object") return "";
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (cursor == null) return "";
  if (typeof cursor === "string") return cursor;
  try {
    return JSON.stringify(cursor) ?? "";
  } catch {
    return String(cursor);
  }
}

/** The body as JSON, or undefined when it isn't JSON. */
function parsedBody(body: string | null | undefined): unknown {
  if (!body) return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

/** The `{{trigger.body.*}}` values a prompt names, read from the whole body. */
function bodyFieldsFor(prompt: string, body: string): Record<string, string> {
  const paths = [...new Set(promptVariables(prompt).filter((variable) => variable.startsWith("trigger.body.")).map((variable) => variable.slice("trigger.body.".length)))];
  if (paths.length === 0) return {};
  const parsed = parsedBody(body);
  const fields: Record<string, string> = {};
  for (const path of paths.slice(0, MAX_BODY_FIELDS)) fields[path] = bodyField(parsed, path).slice(0, MAX_TRIGGER_BODY_CHARS);
  return fields;
}

/** `{{date}}` and `{{time}}` as the desktop writes them (`2026-11-11`, `09:05`), on the clock of `zone`. */
function clockIn(at: number, zone: string): { date: string; time: string } {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at));
  } catch {
    parts = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(at));
  }
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "00";
  return { date: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}

/**
 * The prompt of one run: the rule's, with the trigger's facts filled in the
 * way a computer fills them (`resolvePlaceholders`), or added below it when
 * the prompt names none. `{{date}}` and `{{time}}` read the scheduled time for
 * a schedule, else `now`, in the rule's zone.
 */
export function runPrompt(spec: CloudAutomationSpec, trigger: TriggerFacts, now: number): string {
  const body = parsedBody(trigger.body);
  const wholeBody = body !== undefined && typeof body === "object" && body !== null ? JSON.stringify(body) : trigger.body ?? "";
  const scheduleZone = spec.triggers.find((entry): entry is Extract<CloudAutomationTrigger, { kind: "schedule" }> => entry.kind === "schedule")?.timezone;
  const clock = clockIn(trigger.kind === "schedule" ? trigger.firedAt : now, spec.timezone ?? scheduleZone ?? "UTC");
  let used = false;
  const filled = spec.chat.prompt.replace(PROMPT_VARIABLE, (match, variable: string) => {
    if (variable === "date") return clock.date;
    if (variable === "time") return clock.time;
    if (!variable.startsWith("trigger.")) return match;
    used = true;
    if (variable === "trigger.type") return trigger.kind;
    if (variable === "trigger.method") return trigger.method ?? "";
    if (variable === "trigger.body") return wholeBody;
    if (variable.startsWith("trigger.body.")) {
      const path = variable.slice("trigger.body.".length);
      return trigger.fields?.[path] ?? bodyField(body, path);
    }
    return match;
  });
  const firedAt = new Date(trigger.firedAt).toISOString();
  const lines = trigger.kind === "webhook" ? [AUTOMATION_WEBHOOK_UNTRUSTED_NOTICE, "", filled] : [filled];
  if (!used) {
    lines.push("", `Trigger: ${trigger.kind}`, `Fired at: ${firedAt}`);
    if (trigger.summary) lines.push(`Summary: ${trigger.summary}`);
    if (trigger.body) lines.push("", "Delivery body:", trigger.body);
  }
  return lines.join("\n").slice(0, CLOUD_LAUNCH_MAX_PROMPT_CHARS);
}

/* ---- Reads ---- */

async function readRule(env: RelayEnv, userId: string, ruleId: string): Promise<RuleRow | null> {
  return await env.DB.prepare("select * from cloud_automations where user_id = ? and rule_id = ?").bind(userId, ruleId).first<RuleRow>();
}

async function readRun(env: RelayEnv, runId: string): Promise<RunRow | null> {
  return await env.DB.prepare("select * from cloud_automation_runs where run_id = ?").bind(runId).first<RunRow>();
}

function runOf(row: RunRow): CloudAutomationRun {
  return {
    runId: row.run_id,
    ruleId: row.rule_id,
    trigger: { kind: row.trigger_kind, summary: row.trigger_summary },
    state: row.state,
    reason: row.reason,
    laneId: row.lane_id,
    instanceId: row.instance_id,
    computer: row.computer === "freed" || row.computer === "kept" ? row.computer : null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
  };
}

function summaryOf(row: RuleRow, runs: RunRow[]): CloudAutomationSummary {
  return {
    ruleId: row.rule_id,
    name: row.name,
    projectOrigin: row.project_origin,
    enabled: row.enabled === 1,
    pausedReason: row.paused_reason === "storm" ? "storm" : null,
    ruleVersion: row.rule_version,
    nextFireAt: row.enabled === 1 ? row.next_fire_at : null,
    runs: runs.map(runOf),
  };
}

/* ---- The webhook forward's key ---- */

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function hmacHex(key: Uint8Array<ArrayBuffer>, message: string): Promise<string> {
  const imported = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(message)));
}

/** The directory's `CLOUD_CHAT_MASTER_KEY` as its 32 bytes, or null (reported) when it is missing or isn't one. */
function masterKey(env: RelayEnv): Uint8Array<ArrayBuffer> | null {
  const raw = env.CLOUD_CHAT_MASTER_KEY?.trim();
  if (!raw) return null;
  let master: Uint8Array<ArrayBuffer>;
  try {
    master = fromBase64(raw);
  } catch {
    reportCloudFailure("cloud.automation_master_key_invalid", { reason: "base64" });
    return null;
  }
  if (master.length !== 32) {
    reportCloudFailure("cloud.automation_master_key_invalid", { reason: "length" });
    return null;
  }
  return master;
}

/**
 * A hook's signing key, derived from the directory's own `CLOUD_CHAT_MASTER_KEY`
 * (no new secret) and the hook's random salt. The directory's D1 holds only
 * the salt, so a copy of it can't sign a delivery; the webhook relay keeps the
 * derived key (its `forward_secret`) to sign with. Null when the master key
 * is missing or invalid.
 */
async function hookKey(env: RelayEnv, row: Pick<RuleRow, "user_id" | "rule_id" | "hook_id" | "hook_salt">): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!row.hook_id || !row.hook_salt) return null;
  const master = masterKey(env);
  if (!master) return null;
  const hex = await hmacHex(master, [HOOK_KEY_LABEL, row.user_id, row.rule_id, row.hook_id, row.hook_salt].join("\n"));
  const key = new Uint8Array(new ArrayBuffer(32));
  for (let index = 0; index < 32; index += 1) key[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return key;
}

/** The forward the relay needs, for a rule with a webhook trigger. */
async function forwardOf(env: RelayEnv, row: RuleRow, origin: string): Promise<CloudAutomationRegistered["forward"]> {
  const key = await hookKey(env, row);
  if (!key || !row.hook_id) return null;
  return {
    hookId: row.hook_id,
    // The owner is in the path, so a delivery finds its one row by the primary key
    // (the signature, keyed with the owner's id, still proves it).
    url: `${origin}${CLOUD_PATHS.automations}/${encodeURIComponent(row.rule_id)}/deliveries/${encodeURIComponent(row.user_id)}`,
    secret: toHex(key.buffer),
  };
}

/* ---- Registration ---- */

/**
 * What the vault says now, read with the registering brain's own token, as
 * the row's columns. A read that isn't answered keeps what was known.
 */
async function vaultColumns(git: VaultGit, origin: string, existing: RuleRow | null): Promise<Pick<RuleRow, "git_ok" | "repo_visibility">> {
  const gitOk = git === "ok" ? 1 : git === "none" ? 0 : existing?.git_ok ?? null;
  // Never send a private hosted slug to GitHub or inherit another repository's visibility.
  let visibility = existing?.project_origin === origin ? existing.repo_visibility : null;
  if (GIT_ORIGIN.test(origin)) visibility = null;
  else if (gitOk === 0) {
    const checked = await githubRepoVisibility(origin);
    if (checked !== "unknown") visibility = checked;
  }
  return { git_ok: gitOk, repo_visibility: visibility };
}

async function handleRegister(
  request: Request,
  env: RelayEnv,
  userId: string,
  ruleId: string,
  now: number,
  checkRegisterGate?: () => Promise<Response | null>,
): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const registration = await parseRegistration(env, userId, body, now);
  if (typeof registration === "string") return badRequest(registration);
  if (isAdeFreeModelId(registration.spec.chat.modelId)) return badRequest(FREE_MODEL_AUTOMATION_REFUSAL);
  if (registration.enabled && checkRegisterGate) {
    const refusal = await checkRegisterGate();
    if (refusal) return refusal;
  }
  const selected = registration.spec.chat;
  if (registration.enabled && selected.credentialId && (selected.provider === "claude" || selected.provider === "codex" || selected.provider === "antigravity" || selected.provider === "grok")
    && !await hasSavedCloudSignInKey(env, request.headers.get("authorization"), selected.provider, true).catch(() => false)) {
    return fail("key_unavailable", "Make this automation’s API key available on DAEX Cloud and check it in Providers.", 400);
  }
  const origin = new URL(request.url).origin;
  const existing = await readRule(env, userId, ruleId);
  // A brain that hasn't synced the newest rule must not put back an older one.
  if (existing && existing.rule_version > registration.ruleVersion) {
    return json({ ruleId, changed: false, current: false, nextFireAt: existing.next_fire_at, forward: await forwardOf(env, existing, origin) } satisfies CloudAutomationRegistered);
  }
  // The same rule registered under another address of its repository: one row fires, never two.
  const twins = await rowsUnderOtherAddresses(env, userId, ruleId, registration.spec.project.origin);
  const newerTwin = twins.find((twin) => twin.rule_version > registration.ruleVersion);
  if (newerTwin) {
    logCloud("cloud.automation_alias_twin_kept", { userId, ruleId, kept: newerTwin.rule_id });
    return json({ ruleId, changed: false, current: false, nextFireAt: newerTwin.next_fire_at, forward: await forwardOf(env, newerTwin, origin) } satisfies CloudAutomationRegistered);
  }
  // Read on every registration (each version a brain sends, and each brain start), so a change of the
  // GitHub sign-in reaches rules that didn't change.
  const git = await readVaultGit(env, request.headers.get("authorization"));
  // The vault wants a renewed token: asked for before anything is written, so the retry registers the rule with what the vault says.
  if (env.relayCaller?.tokenStale) return accountTokenStaleResponse();
  for (const twin of twins) await dropRule(env, userId, twin.rule_id);
  if (twins.length) logCloud("cloud.automation_alias_twin_dropped", { userId, ruleId, dropped: twins.length });
  // The update track only moves up within one version: a Stable (or older) brain sending the
  // version a Beta brain sent never takes the rule back to the Stable image, which can't run it.
  const sameVersion = existing != null && registration.ruleVersion === existing.rule_version;
  const spec: CloudAutomationSpec = sameVersion && existing && specOf(existing)?.channel === "beta" && registration.spec.channel !== "beta"
    ? { ...registration.spec, channel: "beta" }
    : registration.spec;
  const vault = await vaultColumns(git, spec.project.origin, existing);
  // The update track is not part of what the rule is: a track change alone is never an edit
  // (that would reschedule it), and it is stored on its own below.
  const { channel: _channel, ...specWithoutTrack } = spec;
  const digest = await sha256Hex(JSON.stringify({ enabled: registration.enabled, startsAt: registration.startsAt ?? 0, spec: specWithoutTrack }));
  // Only a real save (a newer version) turns a storm-paused rule back on; a brain's restart sends the same one.
  const newer = !existing || registration.ruleVersion > existing.rule_version;
  const unpausing = Boolean(existing?.paused_reason) && registration.enabled && newer;
  if (existing && existing.spec_digest === digest && !unpausing) {
    // A Beta brain sending a rule a Stable brain registered moves it to the Beta image; never back.
    if (spec.channel === "beta" && specOf(existing)?.channel !== "beta") {
      // Only the version this registration read: a newer save made meanwhile chose its own track.
      await env.DB.prepare("update cloud_automations set spec_json = json_set(spec_json, '$.channel', 'beta'), updated_at = ? where user_id = ? and rule_id = ? and rule_version = ?")
        .bind(now, userId, ruleId, existing.rule_version).run();
      logCloud("cloud.automation_track_beta", { userId, ruleId });
    }
    // Nothing of the rule changed. A newer version is still recorded, so the same version sent again
    // later (a brain's restart) never reads as a save that lifts a storm pause.
    if (newer || vault.git_ok !== existing.git_ok || vault.repo_visibility !== existing.repo_visibility) {
      await env.DB.prepare(`
        update cloud_automations set git_ok = ?, repo_visibility = ?, rule_version = max(rule_version, ?), updated_at = ?
        where user_id = ? and rule_id = ?
      `).bind(vault.git_ok, vault.repo_visibility, registration.ruleVersion, now, userId, ruleId).run();
      logCloud("cloud.automation_facts_updated", { userId, ruleId });
    }
    return json({ ruleId, changed: false, current: true, nextFireAt: existing.next_fire_at, forward: await forwardOf(env, existing, origin) } satisfies CloudAutomationRegistered);
  }
  if (!existing) {
    const count = await env.DB.prepare("select count(*) as count from cloud_automations where user_id = ?").bind(userId).first<{ count: number }>();
    if ((count?.count ?? 0) >= MAX_RULES_PER_ACCOUNT) return fail("automation_limit", `DAEX Cloud runs at most ${MAX_RULES_PER_ACCOUNT} automations for one account.`, 403);
  }
  const hook = spec.triggers.find((trigger): trigger is Extract<CloudAutomationTrigger, { kind: "webhook" }> => trigger.kind === "webhook") ?? null;
  if (hook && !masterKey(env)) return fail("unavailable", "DAEX Cloud can't take webhooks right now. Try again soon.", 503);

  const schedule = spec.triggers.find((trigger): trigger is Extract<CloudAutomationTrigger, { kind: "schedule" }> => trigger.kind === "schedule") ?? null;
  const startsAt = Math.max(0, Math.round(registration.startsAt ?? 0));
  const nextFire = schedule && registration.enabled ? nextFireAt(schedule.cron, schedule.timezone, Math.max(now, startsAt)) : null;
  const hookSalt = hook ? (existing?.hook_id === hook.hookId && existing.hook_salt ? existing.hook_salt : crypto.randomUUID()) : null;
  const perHour = spec.limits?.maxRunsPerHour ?? CLOUD_AUTOMATION_DEFAULT_RUNS_PER_HOUR;
  try {
    await env.DB.prepare(`
      insert into cloud_automations (user_id, rule_id, enabled, project_origin, name, spec_json, rule_version, spec_digest, cron, timezone, next_fire_at,
        starts_at, hook_id, hook_salt, git_ok, repo_visibility, max_runs_per_hour, keep_computer, paused_reason, paused_at, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, ?, ?)
      on conflict (user_id, rule_id) do update set project_origin = excluded.project_origin, name = excluded.name,
        -- Within one version the track only moves up: a Stable brain's write racing a Beta brain's keeps Beta (same rule above, in the read).
        spec_json = case
          when excluded.rule_version = cloud_automations.rule_version
            and json_extract(cloud_automations.spec_json, '$.channel') = 'beta'
            and coalesce(json_extract(excluded.spec_json, '$.channel'), '') <> 'beta'
          then json_set(excluded.spec_json, '$.channel', 'beta')
          else excluded.spec_json end,
        rule_version = excluded.rule_version, spec_digest = excluded.spec_digest, cron = excluded.cron,
        timezone = excluded.timezone, next_fire_at = excluded.next_fire_at, starts_at = excluded.starts_at, hook_id = excluded.hook_id,
        hook_salt = excluded.hook_salt, git_ok = excluded.git_ok, repo_visibility = excluded.repo_visibility,
        max_runs_per_hour = excluded.max_runs_per_hour, keep_computer = excluded.keep_computer,
        -- A storm pause holds until a newer version (a real save) comes.
        enabled = case when cloud_automations.paused_reason is not null and excluded.rule_version <= cloud_automations.rule_version then 0 else excluded.enabled end,
        paused_reason = case when excluded.rule_version > cloud_automations.rule_version then null else cloud_automations.paused_reason end,
        paused_at = case when excluded.rule_version > cloud_automations.rule_version then null else cloud_automations.paused_at end,
        updated_at = excluded.updated_at
      where cloud_automations.rule_version <= excluded.rule_version
    `).bind(
      userId, ruleId, registration.enabled ? 1 : 0, spec.project.origin, spec.name, JSON.stringify(spec), registration.ruleVersion, digest,
      schedule?.cron ?? null, schedule?.timezone ?? null, nextFire, startsAt, hook?.hookId ?? null, hookSalt, vault.git_ok, vault.repo_visibility,
      perHour, spec.limits?.keepComputer ? 1 : 0, now, now,
    ).run();
  } catch (error) {
    // The one unique index besides the key: another of this account's rules holds this hook.
    if (error instanceof Error && /unique/i.test(error.message)) return fail("hook_taken", "Another of your automations on DAEX Cloud already uses that webhook.", 409);
    throw error;
  }
  const saved = await readRule(env, userId, ruleId);
  // Deleted between the write and this read (an unregister at the same moment).
  if (!saved) return notFound();
  logCloud("cloud.automation_registered", { userId, ruleId, enabled: registration.enabled, schedule: Boolean(schedule), webhook: Boolean(hook) });
  return json({
    ruleId,
    changed: true,
    current: saved.rule_version === registration.ruleVersion,
    nextFireAt: saved.next_fire_at,
    forward: await forwardOf(env, saved, origin),
  } satisfies CloudAutomationRegistered);
}

/**
 * A rule's server id carries the address of its repository (`<rule>.r<12 hex of sha256(repo:host/owner/name)>`,
 * `automationRuleCloudId` on the desktop), so one rule seen by two machines that read two addresses of one
 * repository (a rename) registers two rows, and every trigger would fire twice: two computers, twice the credits.
 * These are the rule's rows under the repository's other addresses, by its id (`projectKeysOf`); a rule of another
 * repository, even with a similar name, never matches. A hashed id (`h.…`) carries no rule part to compare.
 */
async function rowsUnderOtherAddresses(env: RelayEnv, userId: string, ruleId: string, origin: string): Promise<RuleRow[]> {
  const rule = /^(?!h\.)(.+)\.r[0-9a-f]{12}$/.exec(ruleId)?.[1];
  if (!rule) return [];
  const addresses = await projectKeysOf(env.DB, userId, origin);
  if (addresses.length < 2) return [];
  const ids = (await Promise.all(addresses.map(async (address) => `${rule}.r${(await sha256Hex(`repo:${address}`)).slice(0, 12)}`)))
    .filter((id) => id !== ruleId);
  return (await env.DB.prepare("select * from cloud_automations where user_id = ? and rule_id in (select value from json_each(?))")
    .bind(userId, JSON.stringify(ids)).all<RuleRow>()).results ?? [];
}

/** A rule off the server, with its ended and queued runs (a run still going ends on its own). */
async function dropRule(env: RelayEnv, userId: string, ruleId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from cloud_automations where user_id = ? and rule_id = ?").bind(userId, ruleId),
    env.DB.prepare(`delete from cloud_automation_runs where user_id = ? and rule_id = ? and (state not in ${OPEN_STATES} or state = 'queued')`).bind(userId, ruleId),
  ]);
}

/* ---- Runs ---- */

async function pruneRuns(env: RelayEnv, userId: string, ruleId: string, now: number): Promise<void> {
  // A run younger than `RUNS_COUNTED_MS` stays whatever the history cap says: the storm stop counts it.
  // Skipped triggers (a storm makes many) don't count, so they can go.
  await env.DB.prepare(`
    delete from cloud_automation_runs where user_id = ? and rule_id = ? and state not in ${OPEN_STATES}
      and (state = 'skipped' or created_at < ?)
      and run_id not in (select run_id from cloud_automation_runs where user_id = ? and rule_id = ? order by created_at desc limit ?)
  `).bind(userId, ruleId, now - RUNS_COUNTED_MS, userId, ruleId, RUNS_KEPT_PER_RULE).run();
}

/** Tells the person, by push every time and by email at most once a day per rule. */
async function tell(env: RelayEnv, rule: RuleRow, title: string, body: string, now: number, email: boolean): Promise<void> {
  let sendEmail = false;
  if (email) {
    const claimed = await env.DB.prepare("update cloud_automations set emailed_at = ? where user_id = ? and rule_id = ? and (emailed_at is null or emailed_at < ?)")
      .bind(now, rule.user_id, rule.rule_id, now - EMAIL_EVERY_MS).run();
    sendEmail = (claimed.meta?.changes ?? 0) === 1;
  }
  await notifyAccount(env, rule.user_id, { title, body, email: sendEmail });
}

/**
 * Ends a run that is still open as failed, and says why. Given the rule, the
 * person hears (push, and an email at most once a day when `email`); given
 * only the run, the failure is only recorded (a rule deleted meanwhile, a cancel).
 */
async function failRun(
  env: RelayEnv,
  owner: { rule: RuleRow } | { run: Pick<RunRow, "user_id" | "rule_id"> },
  runId: string,
  reason: string,
  now: number,
  options: { email?: boolean; states?: string } = {},
): Promise<void> {
  const { user_id: userId, rule_id: ruleId } = "rule" in owner ? owner.rule : owner.run;
  // With no computer the run never started, whatever its claim said.
  await env.DB.prepare(`update cloud_automation_runs set state = 'failed', reason = ?, started_at = case when instance_id is null then null else started_at end, ended_at = ?, updated_at = ? where run_id = ? and state in ${options.states ?? OPEN_STATES}`)
    .bind(reason, now, now, runId).run();
  logCloud("cloud.automation_run_failed", { userId, ruleId, runId });
  if ("rule" in owner) await tell(env, owner.rule, `"${owner.rule.name}" didn't run on DAEX Cloud`, reason, now, options.email === true);
}

/**
 * Records a trigger that won't run, once per delivery: a repeat of a
 * delivery answers the row it made the first time.
 */
async function recordSkipped(env: RelayEnv, rule: RuleRow, trigger: TriggerFacts, reason: string, now: number): Promise<RunRow> {
  const runId = crypto.randomUUID();
  await env.DB.prepare(`
    insert or ignore into cloud_automation_runs (run_id, user_id, rule_id, trigger_kind, trigger_summary, trigger_json, delivery_id, state, reason, ended_at, created_at, updated_at)
    values (?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?, ?, ?)
  `).bind(runId, rule.user_id, rule.rule_id, trigger.kind, trigger.summary, null, trigger.deliveryId ?? null, reason, now, now, now).run();
  // No body or fields kept: a skipped trigger never starts. And pruned here too:
  // a rule that is off or paused still takes deliveries, and only these come in then.
  await pruneRuns(env, rule.user_id, rule.rule_id, now);
  const row = (await readRun(env, runId)) ?? (trigger.deliveryId ? await readDelivery(env, rule, trigger.deliveryId) : null);
  if (!row) throw new Error("A skipped trigger's row was not written.");
  return row;
}

async function readDelivery(env: RelayEnv, rule: RuleRow, deliveryId: string): Promise<RunRow | null> {
  return await env.DB.prepare("select * from cloud_automation_runs where user_id = ? and rule_id = ? and delivery_id = ?")
    .bind(rule.user_id, rule.rule_id, deliveryId).first<RunRow>();
}

/** The trigger's facts a queued run starts with, or null when the row says enough. */
function triggerJsonOf(trigger: TriggerFacts): string | null {
  const fields = trigger.fields && Object.keys(trigger.fields).length ? trigger.fields : undefined;
  if (!trigger.body && !trigger.method && !fields) return null;
  return JSON.stringify({ body: trigger.body ?? null, method: trigger.method ?? null, ...(fields ? { fields } : {}), firedAt: trigger.firedAt });
}

const TRIGGER_WORDS: Record<CloudAutomationTrigger["kind"], string> = { schedule: "Schedule", webhook: "Webhook", manual: "Run now" };

/**
 * Makes a run's computer. The person said yes when they saved the rule, so
 * only the launcher's own checks answer (hours, computers, disk). A refusal fails
 * the run before anything is made and tells the person. ADE Cloud being
 * briefly unable to make computers (no provider, a 503) leaves the run
 * `starting` for the cron to try again, for up to `START_GIVE_UP_MS`.
 */
async function startRunLaunch(env: RelayEnv, rule: RuleRow, run: RunRow, deps: AutomationDeps): Promise<void> {
  const { now } = deps;
  if (await isCloudBlocked(env, rule.user_id)) {
    return failRun(env, { rule }, run.run_id, "DAEX Cloud is turned off for this account.", now);
  }
  const spec = specOf(rule);
  if (!spec) return failRun(env, { rule }, run.run_id, "DAEX Cloud can't read this rule. Change it and save it on one of your computers.", now);
  if (await needsKeyChoice(env, rule.user_id, spec, now)) return failRun(env, { rule }, run.run_id, KEY_REQUIRED, now);
  if (isAdeFreeModelId(spec.chat.modelId)) return failRun(env, { rule }, run.run_id, FREE_MODEL_AUTOMATION_REFUSAL, now, { email: true });
  const origin = await cloneOriginOf(env.DB, rule.user_id, spec.project.origin) ?? spec.project.origin;
  if (!GIT_ORIGIN.test(origin) && rule.git_ok === 0 && rule.repo_visibility === "private") {
    return failRun(env, { rule }, run.run_id, connectGitHubSentence(origin), now, { email: true });
  }
  // One conditional write claims the first start (`started_at`), so two ticks at once can't both make
  // it. A start tried again keeps its claim: the launch id finds a computer whose answer was lost.
  if (run.started_at == null) {
    const claimed = await env.DB.prepare(`
      update cloud_automation_runs set started_at = ?, updated_at = ? where run_id = ? and state = 'starting' and started_at is null
    `).bind(now, now, run.run_id).run();
    // Another tick claimed it, or the run moved on.
    if ((claimed.meta?.changes ?? 0) !== 1) return;
  }
  const waitOrGiveUp = async (why: string): Promise<void> => {
    // A queued run's clock starts when it left the queue (`not_before`).
    if (now - (run.not_before ?? run.created_at) < START_GIVE_UP_MS) {
      // Nothing was made: the cron tries this start again.
      logCloud("cloud.automation_run_start_waiting", { runId: run.run_id, why });
      return;
    }
    await failRun(env, { rule }, run.run_id, "DAEX Cloud couldn't make this run's computer for an hour, so it gave up on this run.", now);
  };
  if (!deps.provider) return waitOrGiveUp("no_provider");
  let trigger: TriggerFacts = { kind: run.trigger_kind, summary: run.trigger_summary, firedAt: run.created_at };
  if (run.trigger_json) {
    try {
      trigger = { ...trigger, ...(JSON.parse(run.trigger_json) as Partial<TriggerFacts>) };
    } catch (error) {
      // The run starts with what the row says.
      logCloud("cloud.automation_trigger_unreadable", { runId: run.run_id, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  const laneId = run.lane_id ?? crypto.randomUUID();
  const request: ParsedLaunchRequest = {
    launchId: run.run_id,
    kind: "chat",
    sizeId: spec.sizeId,
    ...(spec.shapeId ? { shapeId: spec.shapeId } : {}),
    project: { origin },
    lane: { id: laneId, name: spec.name.slice(0, 120), ...(spec.lane?.from ? { from: spec.lane.from } : {}) },
    chat: {
      provider: spec.chat.provider,
      modelId: spec.chat.modelId,
      ...(spec.chat.credentialId === "default" ? { credentialId: "default" as const } : {}),
      ...(spec.chat.effort ? { effort: spec.chat.effort } : {}),
      permissions: spec.chat.permissions,
      ...(spec.chat.fast ? { fast: true } : {}),
      prompt: runPrompt(spec, trigger, now),
      // The first message's id is the run's (the launch id), as a client that leaves it out gets.
      messageId: run.run_id,
    },
    // Preserve the run identity through boot so the receiving computer checks
    // its own credentials, including for rules saved by older clients.
    launch: { chat: { create: { automationId: rule.rule_id, automationRunId: run.run_id } } },
    madeBy: { kind: "automation", ruleId: rule.rule_id },
    // The registering ADE's track: a Beta ADE's rule runs on the Beta image, which knows the join.
    channel: spec.channel === "beta" ? "beta" : "stable",
  };
  // The lane id first: a start the Worker loses is tried again with the same lane.
  await env.DB.prepare("update cloud_automation_runs set lane_id = ?, updated_at = ? where run_id = ?").bind(laneId, now, run.run_id).run();
  const response = await startServerLaunch(env, rule.user_id, request, {
    provider: deps.provider,
    now,
    createComputer: deps.createComputer,
    refuseNewLaunch: () => newWorkRefusal(env, rule.user_id, "launch", now),
  });
  if (response.status === 201 || response.status === 200) {
    const record = await response.json() as CloudLaunchRecord;
    await env.DB.prepare(`
      update cloud_automation_runs set state = 'running', instance_id = ?, started_at = coalesce(started_at, ?), updated_at = ? where run_id = ? and state = 'starting'
    `).bind(record.instanceId, now, now, run.run_id).run();
    logCloud("cloud.automation_run_started", { userId: rule.user_id, ruleId: rule.rule_id, runId: run.run_id });
    await noteAutomationLaunchProgress(env, record, deps);
    return;
  }
  if (response.status === 409) return; // A create still in flight: the cron's retry finds it.
  if (response.status === 503) {
    // ADE Cloud can't make computers right now (no provider, no capacity): not this run's fault.
    await response.body?.cancel().catch(() => {});
    return waitOrGiveUp("unavailable");
  }
  const refusal = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
  if (response.status === 429 && refusal?.error?.code === "rate_limited") {
    // Hourly launch cap is temporary: let the cron retry once the window clears, while other 429s (unverified cap) still fail immediately.
    return waitOrGiveUp("unavailable");
  }
  const message = typeof refusal?.error?.message === "string" ? refusal.error.message : "DAEX Cloud couldn't make this run's computer.";
  await failRun(env, { rule }, run.run_id, message, now, { email: true });
}

/**
 * One trigger of a rule: a run now, a run waiting for the one before it, or a
 * skipped one, and never more than one of each. The rows are claimed in
 * single conditional writes, so two triggers at once can't both start.
 * `notBefore` (a delivery during a handover) only queues: the run waits
 * until then, and the cron starts it.
 */
async function triggerRun(env: RelayEnv, rule: RuleRow, trigger: TriggerFacts, deps: AutomationDeps, options: { notBefore?: number } = {}): Promise<RunRow> {
  const { now } = deps;
  const runId = crypto.randomUUID();
  if (trigger.deliveryId) {
    const seen = await readDelivery(env, rule, trigger.deliveryId);
    if (seen) return seen;
  }
  const notBefore = options.notBefore != null && options.notBefore > now ? options.notBefore : null;
  const insert = (state: CloudAutomationRunState, guard: string) => env.DB.prepare(`
    insert or ignore into cloud_automation_runs (run_id, user_id, rule_id, trigger_kind, trigger_summary, trigger_json, delivery_id, state, reason, not_before, ended_at, created_at, updated_at)
    select ?, ?, ?, ?, ?, ?, ?, ?, null, ?, null, ?, ? ${guard}
  `);
  const values = (state: CloudAutomationRunState) => [
    runId, rule.user_id, rule.rule_id, trigger.kind, trigger.summary, triggerJsonOf(trigger), trigger.deliveryId ?? null, state,
    state === "queued" ? notBefore : null, now, now,
  ];
  const written = async (): Promise<RunRow> => {
    const row = await readRun(env, runId);
    if (!row) throw new Error("A run's row was not written.");
    return row;
  };
  await pruneRuns(env, rule.user_id, rule.rule_id, now);

  // The storm stop: past the rule's runs an hour, the rule pauses and the person hears once.
  const hourAgo = now - 60 * 60_000;
  const stormCount = async (): Promise<number> => {
    const row = await env.DB.prepare("select count(*) as count from cloud_automation_runs where user_id = ? and rule_id = ? and created_at > ? and state <> 'skipped'")
      .bind(rule.user_id, rule.rule_id, hourAgo).first<{ count: number }>();
    return row?.count ?? 0;
  };
  const pauseOnStorm = async (): Promise<RunRow> => {
    if (trigger.deliveryId) {
      const seen = await readDelivery(env, rule, trigger.deliveryId);
      if (seen) return seen;
    }
    const paused = await env.DB.prepare(`
      update cloud_automations set enabled = 0, paused_reason = 'storm', paused_at = ?, updated_at = ?
      where user_id = ? and rule_id = ? and enabled = 1
        and (? is null or not exists (select 1 from cloud_automation_runs where user_id = ? and rule_id = ? and delivery_id = ?))
    `).bind(now, now, rule.user_id, rule.rule_id, trigger.deliveryId ?? null, rule.user_id, rule.rule_id, trigger.deliveryId ?? null).run();
    if ((paused.meta?.changes ?? 0) === 1) {
      logCloud("cloud.automation_storm_paused", { userId: rule.user_id, ruleId: rule.rule_id });
      await tell(env, rule, `"${rule.name}" is paused`, `It started ${rule.max_runs_per_hour} runs in an hour on DAEX Cloud, so DAEX paused it. Turn the rule off and on again to start it again.`, now, true);
    } else if (trigger.deliveryId) {
      const seen = await readDelivery(env, rule, trigger.deliveryId);
      if (seen) return seen;
    }
    return await recordSkipped(env, rule, trigger, `Paused: it started ${rule.max_runs_per_hour} runs in an hour.`, now);
  };
  if (await stormCount() >= rule.max_runs_per_hour) return await pauseOnStorm();

  const stormSql = "and (select count(*) from cloud_automation_runs where user_id = ? and rule_id = ? and created_at > ? and state <> 'skipped') < ?";
  const stormBinds = [rule.user_id, rule.rule_id, hourAgo, rule.max_runs_per_hour] as const;

  // One at a time: this one starts only when no run of the rule is starting or running, and the storm cap still has room.
  if (!notBefore) {
    const started = await insert("starting", `where not exists (select 1 from cloud_automation_runs where user_id = ? and rule_id = ? and state in ${ACTIVE_STATES}) ${stormSql}`)
      .bind(...values("starting"), rule.user_id, rule.rule_id, ...stormBinds).run();
    if ((started.meta?.changes ?? 0) === 1) {
      const run = await written();
      try {
        await startRunLaunch(env, rule, run, deps);
      } catch (error) {
        // Left `starting`: the cron tries the same launch id again.
        reportCloudFailure("cloud.automation_run_start_failed", { runId, code: error instanceof CloudProviderError ? error.code : "unknown" });
      }
      return await written();
    }
  }
  // One waits, the rest are recorded as skipped.
  const queued = await insert("queued", `where not exists (select 1 from cloud_automation_runs where user_id = ? and rule_id = ? and state = 'queued') ${stormSql}`)
    .bind(...values("queued"), rule.user_id, rule.rule_id, ...stormBinds).run();
  if ((queued.meta?.changes ?? 0) === 1) return await written();
  if (await stormCount() >= rule.max_runs_per_hour) return await pauseOnStorm();
  return await recordSkipped(env, rule, trigger, notBefore
    ? "Another delivery was already waiting for the rule to finish moving to DAEX Cloud."
    : "Another run of this rule was already running, and one was waiting.", now);
}

/**
 * A launch an automation's run made moved on (the computer's report, a
 * cancel, or the start itself). The run follows: running once the computer
 * exists, finishing once the chat ended or the launch failed.
 */
export async function noteAutomationLaunchProgress(env: RelayEnv, record: CloudLaunchRecord, deps: Pick<AutomationDeps, "now">): Promise<void> {
  if (record.request?.madeBy?.kind !== "automation") return;
  const run = await readRun(env, record.launchId);
  if (!run || (run.state !== "starting" && run.state !== "running")) return;
  const { now } = deps;
  if (record.state === "cancelled") {
    return failRun(env, { run }, run.run_id, "The run's launch was cancelled, and its computer deleted.", now, { states: ACTIVE_STATES });
  }
  const runStage = record.stages.find((stage) => stage.id === CLOUD_AUTOMATION_RUN_STAGE);
  const ended = record.state === "failed" || runStage?.status === "done" || runStage?.status === "failed";
  if (ended) {
    const failed = record.state === "failed" || runStage?.status === "failed";
    const reason = failed ? (record.error ?? runStage?.error ?? "The run's chat stopped with an error.") : null;
    await env.DB.prepare(`
      update cloud_automation_runs set state = 'finishing', outcome = ?, reason = coalesce(?, reason), instance_id = coalesce(instance_id, ?),
        claimed_at = null, updated_at = ? where run_id = ? and state in ('starting', 'running')
    `).bind(failed ? "failed" : "done", reason, record.instanceId, now, run.run_id).run();
    if (failed) {
      const rule = await readRule(env, run.user_id, run.rule_id);
      if (rule && reason) await tell(env, rule, `"${rule.name}" failed on DAEX Cloud`, reason, now, false);
    }
    return;
  }
  // Progress: the run's clock for `RUN_MAX_MS` restarts.
  await env.DB.prepare(`
    update cloud_automation_runs set state = 'running', instance_id = coalesce(instance_id, ?), started_at = coalesce(started_at, ?), updated_at = ?
    where run_id = ? and state in ('starting', 'running')
  `).bind(record.instanceId, now, now, run.run_id).run();
}

/**
 * After the run: its computer's chats are saved and each lane's work is
 * saved as a lane backup (`deleteGate.ts`: no wake, nothing pushed), then
 * the computer is deleted and its lane kept as a lane without a computer.
 * Anything short of "every lane saved" keeps the computer and says why. While a
 * move, a copy, a resize or an update works on it, the run waits for its end.
 */
async function finishRun(env: RelayEnv, provider: CloudProvider, run: RunRow): Promise<void> {
  const rule = await readRule(env, run.user_id, run.rule_id);
  const outcome = run.outcome === "failed" ? "failed" : "done";
  const end = async (computer: "freed" | "kept" | null, why: string | null): Promise<void> => {
    const reason = [run.reason, why].filter(Boolean).join(" ") || null;
    await env.DB.prepare(`update cloud_automation_runs set state = ?, computer = ?, reason = ?, ended_at = ?, claimed_at = null, updated_at = ? where run_id = ? and state = 'finishing'`)
      .bind(outcome, computer, reason, Date.now(), Date.now(), run.run_id).run();
    // A rule deleted meanwhile keeps no history.
    if (!rule) await env.DB.prepare("delete from cloud_automation_runs where run_id = ?").bind(run.run_id).run();
  };
  const computer = run.instance_id ? await ownedComputer(env, run.user_id, run.instance_id) : null;
  // One whose delete is owed is gone too: the sweep finishes it.
  if (!computer || computer.mac_delete_after_save_at != null) return end(null, null);
  if (rule?.keep_computer === 1) return end("kept", "This rule keeps its computer after a run.");
  // A blocked account's computer stays as it is.
  if (await isCloudBlocked(env, run.user_id)) return end("kept", "Its computer stays: DAEX Cloud is turned off for this account.");
  const wait = async (): Promise<void> => {
    await env.DB.prepare("update cloud_automation_runs set claimed_at = ? where run_id = ? and state = 'finishing'")
      .bind(Date.now() - FINISH_CLAIM_MS + FINISH_RETRY_MS, run.run_id).run();
    logCloud("cloud.automation_run_free_waits", { runId: run.run_id, instanceId: computer.instance_id });
  };
  try {
    if (await cleanupBusy(env, computer.instance_id)) return await wait();
    const gone = await deleteThroughGate(env, provider, computer, { who: "automation", reason: "automation_run_done" }, { ask: { at: Date.now(), waits: true, save: "make" }, keepLane: { reason: "freed" } });
    if (!gone.ok) return gone.code === "computer_busy" || gone.code === "computer_deleting" ? await wait() : end("kept", `Its computer stays: ${gone.reason}`);
    // Deleted already: there is no computer to keep.
    if (gone.proof === "gone") return end(null, null);
    logCloud("cloud.automation_run_freed", { runId: run.run_id, instanceId: computer.instance_id, keptLane: gone.laneKept });
    return end("freed", null);
  } catch (error) {
    // Deleted already: there is no computer to keep, and the tick that finds it gone closes its row.
    if (isGoneError(error)) return end(null, null);
    reportCloudFailure("cloud.automation_run_free_failed", { runId: run.run_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return end("kept", "Its computer stays: DAEX Cloud couldn't reach it to save its work.");
  }
}

/* ---- The minute cron ---- */

type CronRow = { what: "fire" | "run"; user_id: string; rule_id: string; run_id: string | null; state: string | null; at: number | null };

/**
 * Two indexed reads a minute: runs that need the server (one
 * waiting, a start that never finished, a run gone quiet, a computer to free),
 * and rules whose schedule is due. Each read has its own page, and the runs go
 * first, so a backlog of due schedules (after an outage) can't hold back the
 * runs whose computers are waiting to be freed. Nothing at all is read beyond
 * it when both answer no rows.
 */
export async function runCloudAutomations(env: RelayEnv, deps: Omit<AutomationDeps, "now"> & { now?: number }): Promise<void> {
  const now = deps.now ?? Date.now();
  const [runRows, fireRows] = await Promise.all([
    env.DB.prepare(`
      select 'run' as what, user_id, rule_id, run_id, state, updated_at as at
        from cloud_automation_runs where state in ${OPEN_STATES}
          and ((state = 'queued' and (not_before is null or not_before <= ?)) or (state = 'starting' and updated_at < ?) or (state = 'running' and updated_at < ?)
            or (state = 'finishing' and (claimed_at is null or claimed_at < ?)))
      limit ?
    `).bind(now, now - START_STALE_MS, now - RUN_MAX_MS, now - FINISH_CLAIM_MS, CRON_ROWS).all<CronRow>(),
    env.DB.prepare(`
      select 'fire' as what, user_id, rule_id, null as run_id, null as state, next_fire_at as at
        from cloud_automations where enabled = 1 and next_fire_at is not null and next_fire_at <= ?
      limit ?
    `).bind(now, CRON_ROWS).all<CronRow>(),
  ]);
  const rows = [...(runRows.results ?? []), ...(fireRows.results ?? [])];
  if (rows.length === 0) return;
  const runDeps: AutomationDeps = { ...deps, now };
  let finishes = 0;
  for (const row of rows) {
    try {
      if (row.what === "fire") await fireSchedule(env, row, runDeps);
      else if (row.state === "finishing") {
        if (finishes >= FINISHES_PER_TICK || !deps.provider) continue;
        const claimed = await env.DB.prepare("update cloud_automation_runs set claimed_at = ? where run_id = ? and state = 'finishing' and (claimed_at is null or claimed_at < ?)")
          .bind(now, row.run_id, now - FINISH_CLAIM_MS).run();
        if ((claimed.meta?.changes ?? 0) !== 1) continue;
        finishes += 1;
        const run = row.run_id ? await readRun(env, row.run_id) : null;
        if (run) await finishRun(env, deps.provider, run);
      } else await moveRunOn(env, row, runDeps);
    } catch (error) {
      reportCloudFailure("cloud.automation_tick_failed", { ruleId: row.rule_id, runId: row.run_id, error: error instanceof Error ? error.message : "unknown" });
    }
  }
}

async function fireSchedule(env: RelayEnv, row: CronRow, deps: AutomationDeps): Promise<void> {
  const { now } = deps;
  const rule = await readRule(env, row.user_id, row.rule_id);
  if (!rule?.cron || !rule.timezone || rule.next_fire_at == null) return;
  // Claimed by moving the fire time on, so two ticks can't both fire it.
  const next = nextFireAt(rule.cron, rule.timezone, now);
  const claimed = await env.DB.prepare("update cloud_automations set next_fire_at = ? where user_id = ? and rule_id = ? and next_fire_at = ?")
    .bind(next, rule.user_id, rule.rule_id, rule.next_fire_at).run();
  if ((claimed.meta?.changes ?? 0) !== 1) return;
  if (await isCloudBlocked(env, rule.user_id) || await isFreeAccountNetworkBlocked(env, rule.user_id, now)) return;
  const due = rule.next_fire_at;
  if (due < rule.starts_at) return;
  if (now - due >= CATCH_UP_MS) {
    // Missed (the server was down, or the rule was waiting): recorded, not run late.
    await recordSkipped(env, rule, { kind: "schedule", summary: `Due ${new Date(due).toISOString()}`, firedAt: due }, "Missed: DAEX Cloud didn't reach it within an hour of its time.", now);
    return;
  }
  await triggerRun(env, rule, { kind: "schedule", summary: `Due ${new Date(due).toISOString()}`, firedAt: due }, deps);
}

async function moveRunOn(env: RelayEnv, row: CronRow, deps: AutomationDeps): Promise<void> {
  const { now } = deps;
  const run = row.run_id ? await readRun(env, row.run_id) : null;
  if (!run) return;
  const rule = await readRule(env, run.user_id, run.rule_id);
  // A blocked account's (or owner-IP-blocked Free peer's) waiting or starting run never makes a computer.
  if ((run.state === "queued" || run.state === "starting") && (await isCloudBlocked(env, run.user_id) || await isFreeAccountNetworkBlocked(env, run.user_id, now))) {
    return failRun(env, { run }, run.run_id, "DAEX Cloud is turned off for this account.", now);
  }
  if (run.state === "queued") {
    if (!rule) {
      await env.DB.prepare("delete from cloud_automation_runs where run_id = ? and state = 'queued'").bind(run.run_id).run();
      return;
    }
    // A rule turned off (or storm-paused) since this run queued: it never starts. A Run now
    // asked for while the rule is off still runs, unless a storm paused the rule.
    if (rule.enabled !== 1 && (run.trigger_kind !== "manual" || rule.paused_reason)) {
      await env.DB.prepare(`
        update cloud_automation_runs set state = 'skipped', reason = ?, trigger_json = null, not_before = null, ended_at = ?, updated_at = ? where run_id = ? and state = 'queued'
      `).bind(rule.paused_reason === "storm" ? "The rule is paused." : "The rule is off.", now, now, run.run_id).run();
      logCloud("cloud.automation_queued_run_dropped", { userId: run.user_id, ruleId: run.rule_id, runId: run.run_id });
      return;
    }
    // The waiting run starts once nothing of its rule is starting or running.
    const claimed = await env.DB.prepare(`
      update cloud_automation_runs set state = 'starting', not_before = ?, updated_at = ? where run_id = ? and state = 'queued'
        and (not_before is null or not_before <= ?)
        and not exists (select 1 from cloud_automation_runs where user_id = ? and rule_id = ? and state in ${ACTIVE_STATES})
    `).bind(now, now, run.run_id, now, run.user_id, run.rule_id).run();
    if ((claimed.meta?.changes ?? 0) === 1) await startRunLaunch(env, rule, { ...run, state: "starting", not_before: now }, deps);
    return;
  }
  if (run.state === "starting") {
    if (!rule) return failRun(env, { run }, run.run_id, "Its rule was deleted.", now);
    // The same launch id: a computer an earlier attempt made is found, not made twice.
    await env.DB.prepare("update cloud_automation_runs set updated_at = ? where run_id = ? and state = 'starting'").bind(now, run.run_id).run();
    return await startRunLaunch(env, rule, run, deps);
  }
  if (run.state === "running") {
    // Quiet for `RUN_MAX_MS`: stopped, its work pushed and its lane kept.
    await env.DB.prepare(`
      update cloud_automation_runs set state = 'finishing', outcome = 'failed', reason = ?, claimed_at = null, updated_at = ? where run_id = ? and state = 'running' and updated_at < ?
    `).bind(`Stopped: its computer didn't report for ${RUN_MAX_MS / 3_600_000} hours.`, now, run.run_id, now - RUN_MAX_MS).run();
  }
}

/* ---- The relay's forward: no account token, the hook's signature ---- */

/** `POST /cloud/automations/:ruleId/deliveries/:userId`: answered before the account check, like a launch's join. */
export function isAutomationDeliveryRequest(path: string, method: string): boolean {
  if (method !== "POST" || !path.startsWith(`${CLOUD_PATHS.automations}/`)) return false;
  const [ruleId, action, userId, ...rest] = path.slice(CLOUD_PATHS.automations.length + 1).split("/");
  return Boolean(ruleId) && action === "deliveries" && Boolean(userId) && rest.length === 0;
}

/**
 * A custom webhook's delivery, forwarded by the webhook relay. Checked before
 * anything is read for it: the hook's own signature over the timestamp and
 * the body, and a timestamp within minutes. 2xx tells the relay to forget the
 * delivery; 410 tells it the hook no longer forwards here (the relay keeps it
 * for the rule's computer). A repeat of a delivery answers the same run.
 */
export async function handleAutomationDelivery(request: Request, env: RelayEnv, path: string, deps: AutomationDeps): Promise<Response> {
  const refused = () => fail("signature_refused", "This delivery isn't signed for this automation.", 401);
  const segments = path.slice(CLOUD_PATHS.automations.length + 1).split("/");
  const ruleId = decodedSegment(segments[0] ?? "");
  const userId = decodedSegment(segments[2] ?? "");
  const hookId = request.headers.get(CLOUD_AUTOMATION_HOOK_HEADERS.hookId)?.trim() ?? "";
  const rawTimestamp = request.headers.get(CLOUD_AUTOMATION_HOOK_HEADERS.timestamp)?.trim() ?? "";
  const timestamp = rawTimestamp ? Number(rawTimestamp) : NaN;
  const signature = request.headers.get(CLOUD_AUTOMATION_HOOK_HEADERS.signature)?.trim().toLowerCase() ?? "";
  if (!ruleId || !RULE_ID.test(ruleId) || !userId || userId.length > 200 || !HOOK_ID.test(hookId) || !/^[0-9a-f]{64}$/.test(signature) || !Number.isFinite(timestamp)) return refused();
  const { now } = deps;
  // Reject stale timestamps before buffering up to 2 MB or querying D1.
  if (Math.abs(now - timestamp) > HOOK_MAX_SKEW_MS) return fail("stale_signature", "This delivery's signature is too old. Send it again.", 401);
  const read = await readBoundedBody(request, 2_000_000);
  if (!read.ok) return fail("payload_too_large", "That delivery is too large.", 413);
  const text = read.text;
  // The owner's one row (the path names the owner), for this hook. The signature,
  // whose key is derived with the owner's id, proves the delivery is for it.
  const row = await env.DB.prepare("select * from cloud_automations where user_id = ? and rule_id = ?").bind(userId, ruleId).first<RuleRow>();
  if (!row || row.hook_id !== hookId) return fail("gone", "This webhook doesn't run on DAEX Cloud any more.", 410);
  const key = await hookKey(env, row);
  if (!key) return fail("unavailable", "DAEX Cloud can't check deliveries right now.", 503);
  const rule: RuleRow | null = constantTimeEqual(await hmacHex(key, `${timestamp}.${text}`), signature) ? row : null;
  if (!rule) {
    logCloud("cloud.automation_delivery_refused", { ruleId });
    return refused();
  }
  if (await isCloudBlocked(env, rule.user_id) || await isFreeAccountNetworkBlocked(env, rule.user_id, now)) return fail("gone", "This webhook doesn't run on DAEX Cloud any more.", 410);
  let delivery: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    delivery = parsed as Record<string, unknown>;
  } catch {
    return badRequest(UNREADABLE_REQUEST_MESSAGE);
  }
  const deliveryId = typeof delivery.eventId === "string" && UUID.test(delivery.eventId) ? delivery.eventId : null;
  if (!deliveryId) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const receivedAt = typeof delivery.receivedAt === "string" ? Date.parse(delivery.receivedAt) : now;
  const method = typeof delivery.method === "string" ? delivery.method.slice(0, 10).toUpperCase() : "POST";
  const binary = delivery.bodyEncoding === "base64";
  const fullBody = typeof delivery.body === "string" && !binary ? delivery.body : "";
  const body = binary ? "(a binary body)" : fullBody.slice(0, MAX_TRIGGER_BODY_CHARS);
  const spec = specOf(rule);
  const webhook = spec?.triggers.find((trigger): trigger is Extract<CloudAutomationTrigger, { kind: "webhook" }> => trigger.kind === "webhook");
  const facts: TriggerFacts = {
    kind: "webhook",
    summary: `${method} delivery`,
    body,
    method,
    firedAt: Number.isFinite(receivedAt) ? receivedAt : now,
    deliveryId,
  };
  const answer = (run: RunRow) => json({ runId: run.run_id, state: run.state }, 202);
  if (rule.enabled !== 1 || !spec || !webhook) {
    return answer(await recordSkipped(env, rule, facts, rule.paused_reason === "storm" ? "The rule is paused." : "The rule is off.", now));
  }
  if (webhook.maxAgeMinutes && now - facts.firedAt > webhook.maxAgeMinutes * 60_000) {
    return answer(await recordSkipped(env, rule, facts, `The relay held it longer than the rule's ${webhook.maxAgeMinutes} minutes.`, now));
  }
  // Skip before queuing so an unapproved delivery never stores its body.
  if (await needsKeyChoice(env, rule.user_id, spec, now)) return answer(await recordSkipped(env, rule, facts, KEY_REQUIRED, now));
  facts.fields = bodyFieldsFor(spec.chat.prompt, fullBody);
  // While the rule is still moving here from a computer, the delivery waits for the handover's end.
  return answer(await triggerRun(env, rule, facts, deps, rule.starts_at > now ? { notBefore: rule.starts_at } : {}));
}

/** A path segment decoded, or null when it isn't valid percent-encoding. */
function decodedSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/* ---- The account-token routes ---- */

export async function routeAutomations(request: Request, url: URL, path: string, env: RelayEnv, userId: string, deps: AutomationDeps): Promise<Response> {
  if (path === CLOUD_PATHS.automations) {
    if (request.method !== "GET") return notFound();
    const origin = launchOriginOf(url.searchParams.get("origin"));
    if (!origin && url.searchParams.has("origin")) return badRequest("Choose a DAEX or GitHub repository.");
    // Every address of the repository: rules registered before a rename, or by a machine that reads the other name.
    const origins = origin ? await projectKeysOf(env.DB, userId, origin) : null;
    const rules = (await env.DB.prepare(`select * from cloud_automations where user_id = ?${origins ? " and project_origin in (select value from json_each(?))" : ""} order by name limit ?`)
      .bind(...(origins ? [userId, JSON.stringify(origins)] : [userId]), MAX_RULES_PER_ACCOUNT).all<RuleRow>()).results ?? [];
    if (rules.length === 0) return json({ automations: [] });
    const runs = (await env.DB.prepare(`
      select * from (select r.*, row_number() over (partition by rule_id order by created_at desc) as position
        from cloud_automation_runs r where user_id = ? and rule_id in (select value from json_each(?)))
      where position <= ? order by created_at desc
    `).bind(userId, JSON.stringify(rules.map((rule) => rule.rule_id)), RUNS_LISTED).all<RunRow>()).results ?? [];
    return json({ automations: rules.map((rule) => summaryOf(rule, runs.filter((run) => run.rule_id === rule.rule_id))) });
  }
  const [rawId = "", action, ...rest] = path.slice(CLOUD_PATHS.automations.length + 1).split("/");
  const ruleId = decodedSegment(rawId);
  if (!ruleId || !RULE_ID.test(ruleId) || rest.length) return notFound();
  if (action === undefined) {
    if (request.method === "PUT") return await handleRegister(request, env, userId, ruleId, deps.now, deps.checkRegisterGate);
    if (request.method === "DELETE") {
      // `through`: a brain releasing what it saw (a rule deleted, or homed on a computer) never takes a newer save with it.
      const through = multilineShortString(url.searchParams.get("through"), 64);
      const deleted = await env.DB.prepare(`delete from cloud_automations where user_id = ? and rule_id = ?${through ? " and rule_version <= ?" : ""}`)
        .bind(...(through ? [userId, ruleId, through] : [userId, ruleId])).run();
      if (through && (deleted.meta?.changes ?? 0) === 0 && await readRule(env, userId, ruleId)) {
        logCloud("cloud.automation_unregister_newer_kept", { userId, ruleId });
        return json({ deleted: false, kept: true });
      }
      // Ended runs go with it; a run still going ends on its own and then goes too.
      await env.DB.prepare(`delete from cloud_automation_runs where user_id = ? and rule_id = ? and state not in ${OPEN_STATES}`).bind(userId, ruleId).run();
      // A run that hasn't started yet never will.
      await env.DB.prepare("delete from cloud_automation_runs where user_id = ? and rule_id = ? and state = 'queued'").bind(userId, ruleId).run();
      logCloud("cloud.automation_unregistered", { userId, ruleId });
      return json({ deleted: (deleted.meta?.changes ?? 0) > 0 });
    }
    if (request.method === "GET") {
      const rule = await readRule(env, userId, ruleId);
      if (!rule) return notFound();
      const runs = (await env.DB.prepare("select * from cloud_automation_runs where user_id = ? and rule_id = ? order by created_at desc limit ?")
        .bind(userId, ruleId, RUNS_LISTED).all<RunRow>()).results ?? [];
      return json(summaryOf(rule, runs));
    }
    return notFound();
  }
  const rule = await readRule(env, userId, ruleId);
  if (!rule) return notFound();
  if (action === "runs" && request.method === "GET") {
    const runs = (await env.DB.prepare("select * from cloud_automation_runs where user_id = ? and rule_id = ? order by created_at desc limit ?")
      .bind(userId, ruleId, RUNS_LISTED).all<RunRow>()).results ?? [];
    return json({ runs: runs.map(runOf) });
  }
  if (action === "run" && request.method === "POST") {
    const run = await triggerRun(env, rule, { kind: "manual", summary: TRIGGER_WORDS.manual, firedAt: deps.now }, deps);
    return json(runOf(run), run.state === "failed" ? 200 : 202);
  }
  return notFound();
}

/** Every rule and run of one account, for an account deletion. */
export async function deleteAccountAutomations(env: Pick<RelayEnv, "DB">, userId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from cloud_automation_runs where user_id = ?").bind(userId),
    env.DB.prepare("delete from cloud_automations where user_id = ?").bind(userId),
  ]);
}
