/**
 * How a saved step names its target, and how that name is checked against the
 * live screen before anything is clicked.
 *
 * Matching is strict on purpose: every recorded signal must agree and exactly
 * one element may fit. A refusal costs one model call; a wrong click can cost
 * the user's data.
 */
import { createHash } from "node:crypto";
import { containsSecretToken } from "../../../../shared/secretTokenShapes";
import { redactSecrets } from "../../../utils/redaction";
import { isRecord } from "../../shared/utils";
import type { CuaSurface } from "../../../../shared/types/cuaTelemetry";
import {
  CUA_STEP_ACTIONS,
  CUA_STEP_EXPECTATIONS,
  type CuaFingerprintResult,
  type CuaFlowStep,
  type CuaLiveElement,
  type CuaMatchOptions,
  type CuaRecordRefusal,
  type CuaStepAction,
  type CuaStepMatch,
  type CuaTargetFingerprint,
} from "../../../../shared/types/cuaMuscleMemory";

const MAX_STEPS = 40;
const MAX_NAME_CHARS = 120;
const MAX_DIALOGS = 4;

// ── Normal forms ───────────────────────────────────────────────────────────

/** Long text keeps its start and a hash of all of it, so two long names that start alike stay apart. */
function fit(text: string): string {
  if (text.length <= MAX_NAME_CHARS) return text;
  return `${text.slice(0, 100).trimEnd()}#${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}

/** A name as it is compared and stored. */
function normalizeName(value: unknown): string {
  return typeof value === "string" ? fit(value.replace(/\s+/g, " ").trim().toLowerCase()) : "";
}

/** `AXButton`, `push button` and `Button` style names without case, spaces or the AX prefix. */
function normalizeRole(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.slice(0, 60).replace(/^AX(?=[A-Z])/, "").toLowerCase().replace(/[^a-z]/g, "");
}

/** Ids a UI framework makes on each render. They differ on every load and name nothing. */
const RENDER_ID = /^(?:[a-z-]+-)?(?::r[0-9a-z]*:|«r[0-9a-z]*»|_r_[0-9a-z]+_)|^(?:radix|headlessui|mui|ember|react-aria)-?\d/i;

function normalizeIdentifier(value: unknown): string {
  if (typeof value !== "string") return "";
  const identifier = value.trim();
  return RENDER_ID.test(identifier) ? "" : fit(identifier);
}

const roleOf = (element: CuaLiveElement): string => normalizeRole(element.role || element.elementType || element.tagName);

const identifierOf = (element: CuaLiveElement): string => normalizeIdentifier(element.identifier || element.testId);

const EDITABLE_ROLE = /^(?:input|edit|entry|document|combobox|spinbutton)$|textarea|textbox|textfield|textinput|searchbox|searchfield|edittext|autocomplete|passwordtext|documenttext/;
/** Tags the browser lists with no role for `contenteditable`, but also for a plain clickable box. */
const GENERIC_TAG = /^(?:div|span|p|pre|section|article|main|li|td)$/;

/** Whether the element's text may be something the user typed. */
function mayHoldTypedText(element: CuaLiveElement, role: string): boolean {
  if (typeof element.editable === "boolean") return element.editable;
  if (EDITABLE_ROLE.test(role)) return true;
  // Plain text on Windows and Android, an editor on Linux and iOS, which alone give it a value.
  if (role === "text" || role === "textview") return element.value != null;
  return !element.role && !element.elementType && GENERIC_TAG.test(role);
}

const firstText = (...texts: Array<string | null | undefined>): string => texts.find((text) => text?.trim()) ?? "";

/**
 * The element's accessible name, as the surface wrote it. A field's own content
 * is never its name: it is what the user typed, and it changes.
 */
function nameOf(action: CuaStepAction, element: CuaLiveElement, role: string): string {
  const name = firstText(element.title, element.label, element.ariaLabel);
  if (action !== "fill" && !mayHoldTypedText(element, role)) {
    // macOS keeps the words of a plain text in its value.
    return name || firstText(element.text, role === "statictext" ? element.value : null);
  }
  const normal = normalizeName(name);
  const isContent = normal !== "" && (normal === normalizeName(element.value) || normal === normalizeName(element.text));
  return isContent ? firstText(element.placeholder) : firstText(name, element.placeholder);
}

/** Text inside an editor is what the user typed, whatever its own role says. */
function isInsideEditor(element: CuaLiveElement, role: string, elements: readonly CuaLiveElement[]): boolean {
  if (role !== "statictext" && role !== "text") return false;
  let parent = element.parentIndex == null ? undefined : elements[element.parentIndex];
  for (let depth = 0; parent && depth < 8; depth += 1) {
    if (mayHoldTypedText(parent, roleOf(parent))) return true;
    parent = parent.parentIndex == null ? undefined : elements[parent.parentIndex];
  }
  return false;
}

/** Windows lists a dialog's contents under its owner and again on its own: the same box is the same element. */
function sameBox(a: CuaLiveElement, b: CuaLiveElement): boolean {
  const first = a.frame ?? a.bounds;
  const second = b.frame ?? b.bounds;
  return !!first && !!second
    && first.x === second.x && first.y === second.y && first.width === second.width && first.height === second.height;
}

const isDisabled = (element: CuaLiveElement): boolean =>
  element.disabled === true || element.enabled === false || element.metadata?.enabled === false;

function checkedOf(element: CuaLiveElement): boolean | null {
  if (typeof element.checked === "boolean") return element.checked;
  const value = element.value?.trim().toLowerCase() ?? "";
  return /^(?:1|true|on)$/.test(value) ? true : /^(?:0|false|off)$/.test(value) ? false : null;
}

// ── Dialogs ────────────────────────────────────────────────────────────────

/** Surfaces whose element list holds the dialogs themselves. */
const LISTS_DIALOGS: ReadonlySet<CuaSurface> = new Set<CuaSurface>(["mac_desktop", "cloud_mac", "windows_desktop"]);
const DIALOG_ROLE = /^(?:dialog|alertdialog|systemdialog|sheet|alert)$/;

function isDialog(element: CuaLiveElement, role: string): boolean {
  if (DIALOG_ROLE.test(role)) return true;
  if (role !== "window") return false;
  // Windows nests a dialog's window in its owner's; macOS says so in the subrole.
  return element.parentIndex != null || DIALOG_ROLE.test(normalizeRole(element.subrole));
}

/** The name of each open dialog, or null when this surface cannot tell. */
function openDialogs(elements: readonly CuaLiveElement[], opts: CuaMatchOptions): readonly string[] | null {
  if (opts.dialogs) return opts.dialogs;
  if (!LISTS_DIALOGS.has(opts.surface)) return null;
  const dialogs: CuaLiveElement[] = [];
  for (const element of elements) {
    if (isDialog(element, roleOf(element)) && !dialogs.some((known) => sameBox(known, element))) dialogs.push(element);
  }
  return dialogs.map((dialog) => firstText(dialog.title, dialog.label, dialog.ariaLabel));
}

// ── Secrets ────────────────────────────────────────────────────────────────

const SECURE_ROLE = /secure|password/;
/** A field whose content is secret, by what it is called. */
const SENSITIVE_NAME = new RegExp([
  "pass ?(?:word|code|phrase|wd|key)", "pin ?code", "\\b(?:pwd|pin|otp|totp|mfa|2fa|cvv|cvc|csc|ssn|iban)\\d?\\b",
  "secret", "tokens?\\b", "credential", "(?:api|private|access|license|recovery|encryption) ?key", "\\bone ?time",
  "(?:verification|security|auth\\w*|login|sms|recovery|backup|sort|enter(?: the| your)?|digit|confirmation) ?code", "^code$",
  "security (?:answer|question)", "(?:seed|recovery|backup|secret) phrase", "mnemonic",
  "(?:card|\\bcc) ?(?:num|no\\b|holder|exp)", "(?:credit|debit) ?card", "(?:account|routing) ?(?:num|no\\b)",
  "social security", "passport", "\\btax ?id", "date of birth",
  "passwort", "kennwort", "mot de passe", "contrase", "senha", "пароль", "密码", "密碼", "パスワード", "비밀번호",
].join("|"), "iu");
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;
const LONG_NUMBER = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;

const spacedWords = (value: string): string => value.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.:/]+/g, " ").trim();

/** The check digit every payment card has, so an order number is not taken for one. */
function isCardNumber(text: string): boolean {
  const sum = [...text.replace(/\D/g, "")].reverse().reduce((total, digit, index) => {
    const value = Number(digit) * (index % 2 ? 2 : 1);
    return total + (value > 9 ? value - 9 : value);
  }, 0);
  return sum % 10 === 0;
}

/** Text that holds a secret itself, such as a button that shows an API key. */
function holdsSecret(text: unknown): boolean {
  if (typeof text !== "string" || !text) return false;
  return containsSecretToken(text) || redactSecrets(text) !== text || SSN.test(text)
    || (text.match(LONG_NUMBER) ?? []).some(isCardNumber);
}

/** One key of an on-screen keypad: "5", "2 ABC", "q". */
const KEYPAD_KEY = /^(?:\d(?: \p{L}{3,4})?|\p{L})$/u;
/** This many in one flow can spell a PIN. */
const KEYPAD_KEYS_REFUSED = 3;

// ── What may be stored ─────────────────────────────────────────────────────

const MODIFIER = "(?:ctrl|control|cmd|command|meta|super|win|alt|opt|option|shift)\\+";
const NAMED_KEY = new RegExp(
  `^(?:${MODIFIER})*(?:kp_)?(?:enter|return|tab|esc|escape|space|backspace|delete|insert|home|end|page[ _]?up|page[ _]?down|(?:arrow)?(?:up|down|left|right)|back|f\\d{1,2})$`, "i");
/** A character needs Ctrl, Command or Windows: alone, or with Shift or Option, it is typed text. */
const SHORTCUT_KEY = new RegExp(`^(?=.*(?:ctrl|control|cmd|command|meta|super|win)\\+)(?:${MODIFIER})+\\S$`, "i");
const PASTE_KEY = /\+(?:v|insert)$/i;

type Cleaned<T> = { ok: true; value: T } | { ok: false; reason: CuaRecordRefusal };
const refuse = (reason: CuaRecordRefusal): { ok: false; reason: CuaRecordRefusal } => ({ ok: false, reason });

/**
 * A fingerprint rebuilt from the signals this cache knows, so nothing else the
 * caller passed (a value, a whole element) reaches the disk. Secrets are looked
 * for in the text as given: lowercase hides the shape of some keys.
 */
function cleanFingerprint(action: CuaStepAction, input: unknown): Cleaned<CuaTargetFingerprint> {
  if (!isRecord(input)) return refuse("invalid_flow");
  const dialogsIn: unknown[] = Array.isArray(input.dialogs) ? input.dialogs : [];
  if (dialogsIn.length > MAX_DIALOGS) return refuse("invalid_flow");
  const names = [input.label, input.identifier, input.context];
  const role = normalizeRole(input.role);
  if (SECURE_ROLE.test(role) || [...names, ...dialogsIn].some(holdsSecret)) return refuse("sensitive_input");
  if ((action === "fill" || EDITABLE_ROLE.test(role))
    && names.some((name) => typeof name === "string" && SENSITIVE_NAME.test(spacedWords(name)))) return refuse("sensitive_input");
  const label = normalizeName(input.label);
  const identifier = normalizeIdentifier(input.identifier);
  const context = normalizeName(input.context);
  if (!label && !identifier && action !== "press") return refuse("unidentifiable_target");
  return {
    ok: true,
    value: {
      ...(role ? { role } : {}),
      ...(label ? { label } : {}),
      ...(identifier ? { identifier } : {}),
      ...(context ? { context } : {}),
      ...(dialogsIn.length ? { dialogs: dialogsIn.map(normalizeName) } : {}),
    },
  };
}

function cleanStep(input: unknown, textWasTyped: boolean): Cleaned<CuaFlowStep> {
  if (!isRecord(input)) return refuse("invalid_flow");
  const action = CUA_STEP_ACTIONS.find((known) => known === input.action);
  if (!action) return refuse("invalid_flow");
  if (input.sensitive === true) return refuse("sensitive_input");
  const target = cleanFingerprint(action, input.target);
  if (!target.ok) return target;
  const step: CuaFlowStep = { action, target: target.value };
  if (action === "toggle") {
    if (typeof input.to !== "boolean") return refuse("invalid_flow");
    step.to = input.to;
  }
  if (action === "press") {
    const key = typeof input.key === "string" ? input.key.trim() : "";
    if (!key) return refuse("invalid_flow");
    // A character typed as a key press is input, and can be one letter of a password.
    if (!NAMED_KEY.test(key) && !SHORTCUT_KEY.test(key)) return refuse("sensitive_input");
    step.key = key;
  }
  if (input.expect != null) {
    const expect = isRecord(input.expect) ? input.expect : {};
    const kind = CUA_STEP_EXPECTATIONS.find((known) => known === expect.kind);
    if (!kind) return refuse("invalid_flow");
    if (holdsSecret(expect.label)) return refuse("sensitive_input");
    const label = textWasTyped || action === "fill" ? "" : normalizeName(expect.label);
    step.expect = label ? { kind, label } : { kind };
  }
  return { ok: true, value: step };
}

/**
 * The steps as they may be stored. One that cannot be refuses the whole flow: a
 * replay with a hole in it would act on the wrong screen. A flow read back from
 * disk passes through here too.
 */
export function cleanSteps(inputs: readonly unknown[]): Cleaned<CuaFlowStep[]> {
  if (!inputs.length || inputs.length > MAX_STEPS) return refuse("invalid_flow");
  const steps: CuaFlowStep[] = [];
  let textWasTyped = false;
  for (const input of inputs) {
    const step = cleanStep(input, textWasTyped);
    if (!step.ok) return step;
    steps.push(step.value);
    textWasTyped ||= step.value.action === "fill" || PASTE_KEY.test(step.value.key ?? "");
  }
  const keypadKeys = steps.filter((step) => step.action === "click" && KEYPAD_KEY.test(step.target.label ?? ""));
  return keypadKeys.length >= KEYPAD_KEYS_REFUSED ? refuse("sensitive_input") : { ok: true, value: steps };
}

// ── Live screen ────────────────────────────────────────────────────────────

/**
 * Finds the one live element a saved step means, or refuses. Pure and in
 * memory, so it is free to call right before every action.
 */
export function matchStep<E extends CuaLiveElement>(
  step: Pick<CuaFlowStep, "action" | "target" | "to">,
  liveElements: readonly E[],
  opts: CuaMatchOptions,
): CuaStepMatch<E> {
  const { target } = step;
  const open = openDialogs(liveElements, opts);
  if (!open) return { matched: false, reason: "dialogs_unknown" };
  // Counted, not only named: a second "Confirm" is a new dialog.
  const missing = [...(target.dialogs ?? [])];
  for (const name of open.map(normalizeName)) {
    const index = missing.indexOf(name);
    if (index < 0) return { matched: false, reason: "unexpected_modal" };
    missing.splice(index, 1);
  }
  // The recorded dialog is not there, so a target with the same name is another one.
  if (missing.length) return { matched: false, reason: "missing_target" };
  if (step.action === "press" && !target.role && !target.label && !target.identifier && !target.context) {
    return { matched: true, element: null, ref: null };
  }

  let found: E | null = null;
  for (const element of liveElements) {
    const role = roleOf(element);
    if (target.role && role !== target.role) continue;
    if (target.identifier && identifierOf(element) !== target.identifier) continue;
    // A name or a row the recording did not have also means another control.
    if (normalizeName(nameOf(step.action, element, role)) !== (target.label ?? "")) continue;
    if (normalizeName(element.context) !== (target.context ?? "")) continue;
    if (found && !sameBox(found, element)) return { matched: false, reason: "ambiguous_target" };
    found ??= element;
  }
  if (!found || isDisabled(found)) return { matched: false, reason: "missing_target" };
  const match = { matched: true, element: found, ref: found.ref || found.handle || found.id || null } as const;
  if (step.action !== "toggle") return match;
  const checked = checkedOf(found);
  return { ...match, toggle: checked === null ? "unknown" : checked === step.to ? "already_set" : "needed" };
}

/**
 * The fingerprint of an element on the live screen, for `recordFlow` and
 * `recordHealedStep`. Refuses a secret field, and one that its own fingerprint
 * cannot tell from another element.
 */
export function fingerprintElement(
  action: CuaStepAction,
  element: CuaLiveElement,
  liveElements: readonly CuaLiveElement[],
  opts: CuaMatchOptions,
): CuaFingerprintResult {
  const role = roleOf(element);
  const roles = [element.subrole, element.elementType, element.metadata?.role_description].map(normalizeRole);
  if (element.password === true || roles.some((name) => SECURE_ROLE.test(name))) return refuse("sensitive_input");
  if (isInsideEditor(element, role, liveElements)) return refuse("unidentifiable_target");
  const dialogs = openDialogs(liveElements, opts);
  if (!dialogs) return refuse("dialogs_unknown");
  const cleaned = cleanFingerprint(action, {
    role,
    label: nameOf(action, element, role),
    identifier: identifierOf(element),
    context: element.context,
    dialogs,
  });
  if (!cleaned.ok) return cleaned;
  const match = matchStep({ action, target: cleaned.value }, liveElements, { ...opts, dialogs });
  if (!match.matched && match.reason === "ambiguous_target") return refuse("ambiguous_target");
  return { ok: true, fingerprint: cleaned.value };
}
