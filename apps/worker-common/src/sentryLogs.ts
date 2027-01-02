// What a Worker's structured log line may carry to Sentry Logs. The Worker's
// own line (Cloudflare) also holds account and computer ids, repository names
// and error text; none of that leaves here. A field goes only when its name is
// on the list below and its value looks like a code, or when it is a count or a
// yes/no. A new text field is therefore private until someone adds its name.
//
// No SDK import, like `sentryScrub.ts`: the types are structural.

/** Text fields that hold a closed code, never an id, a name or a sentence. */
const CODE_FIELDS: ReadonlySet<string> = new Set([
  "abuse", "alert", "cause", "code", "component", "emailKind", "failure", "failureCode", "job", "look",
  "operation", "os", "outcome", "phase", "plan", "platform", "provider", "reason", "ring", "signal", "stage",
  "state", "status", "step", "surface", "toPlan", "track", "transient", "updateKind", "via",
]);
const CODE_VALUE = /^[A-Za-z][A-Za-z0-9_.:-]{0,47}$/;

/** Numbers that name something (an account, an issue, a network) instead of counting it. */
const NAMING_NUMBER = /ids?$|asn|user|login|account|issue|number|key/i;

const EVENT_NAME = /^[a-z][A-Za-z0-9_.:-]{0,79}$/;
/** `console.warn("updates.x_failed", …)`: the dotted name in front of anything else. */
const LEADING_EVENT = /^([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)(?:\s+([\s\S]*))?$/;

/** Lines about promo codes, where `code` is the promo code itself: it is worth credits. */
const PROMO_LINE = /(?:^|[._])promo(?:[._]|$)/;

/** One line per request: PostHog Logs has those (`posthogLogs.ts`), and they are 15 times the rest. */
const REQUEST_LINE = "request_completed";

// One isolate's hourly budget, so a loop can't spend the month's allowance.
const LINES_PER_HOUR = 2_000;
const HOUR_MS = 60 * 60 * 1000;
let windowStart = 0;
let lines = 0;

type SentryLog = {
  level: string;
  message: unknown;
  attributes?: Record<string, unknown>;
  severityNumber?: number;
};

function parseObject(text: string | undefined): Record<string, unknown> | null {
  if (!text?.startsWith("{")) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The event's name and its fields, or null for a line that has no event name. */
function readLine(message: string): { event: string; fields: Record<string, unknown> } | null {
  const line = parseObject(message);
  if (line) {
    const event = line.kind ?? line.event;
    return typeof event === "string" && EVENT_NAME.test(event) ? { event, fields: line } : null;
  }
  const [, event, rest] = LEADING_EVENT.exec(message) ?? [];
  return event ? { event, fields: parseObject(rest) ?? {} } : null;
}

/** `beforeSendLog`: the event's name with its safe fields only, or null to send nothing. */
export function safeWorkerLog<T extends SentryLog>(log: T, worker: string, nowMs = Date.now()): T | null {
  const line = readLine(String(log.message));
  if (!line || line.event === REQUEST_LINE) return null;
  if (nowMs - windowStart >= HOUR_MS) {
    windowStart = nowMs;
    lines = 0;
  }
  if (lines >= LINES_PER_HOUR) return null;
  lines += 1;
  const attributes: Record<string, unknown> = { worker };
  for (const key of ["sentry.release", "sentry.environment"]) {
    if (log.attributes?.[key] != null) attributes[key] = log.attributes[key];
  }
  for (const [key, value] of Object.entries(line.fields)) {
    if (key === "code" && PROMO_LINE.test(line.event)) continue;
    if (typeof value === "boolean") attributes[key] = value;
    else if (typeof value === "number" && Number.isFinite(value) && !NAMING_NUMBER.test(key)) attributes[key] = value;
    else if (typeof value === "string" && CODE_FIELDS.has(key) && CODE_VALUE.test(value)) attributes[key] = value;
  }
  // `logCloud` prints failures with console.log; a warning is what they are.
  const level = log.level === "info" && /(?:^|[._])failed(?:[._]|$)/.test(line.event) ? "warn" : log.level;
  return { ...log, level, message: line.event, attributes, severityNumber: undefined };
}
