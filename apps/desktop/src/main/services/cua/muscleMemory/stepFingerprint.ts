/**
 * How a saved step names its target, and how that name is checked against the
 * live screen before anything is clicked.
 *
 * Matching is strict on purpose: every recorded signal must agree and exactly
 * one element may fit. A refusal costs one model call; a wrong click can cost
 * the user's data.
 */
import { containsSecretToken } from "../../../../shared/secretTokenShapes";
import { redactSecrets } from "../../../utils/redaction";
import { isRecord } from "../../shared/utils";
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

const MAX_LABEL_CHARS = 120;
const MAX_DIALOGS = 4;

// ── Normal forms ───────────────────────────────────────────────────────────

/** A name as it is compared and stored. */
function normalizeName(value: unknown): string {
  if (typeof value !== "string") return "";
  // Cut before the regex: a label can be a whole document.
  return value.slice(0, MAX_LABEL_CHARS * 4).replace(/\s+/g, " ").trim().toLowerCase().slice(0, MAX_LABEL_CHARS).trimEnd();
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
  return identifier.length > MAX_LABEL_CHARS || RENDER_ID.test(identifier) ? "" : identifier;
}

const EDITABLE_ROLES = new Set([
  "input", "textarea", "textbox", "searchbox", "textfield", "securetextfield", "searchfield", "textview", "edit",
  "edittext", "entry", "passwordtext", "document", "documenttext", "combobox", "spinbutton",
]);

const roleOf = (element: CuaLiveElement): string => normalizeRole(element.role || element.elementType || element.tagName);

const identifierOf = (element: CuaLiveElement): string => normalizeIdentifier(element.identifier || element.testId);

/**
 * The element's accessible name. A field's own content is never its name: it
 * is what the user typed, and it changes.
 */
function nameOf(element: CuaLiveElement, editable: boolean): string {
  const name = normalizeName(element.title || element.label || element.ariaLabel);
  if (!editable) return name || normalizeName(element.text);
  const isContent = name !== "" && (name === normalizeName(element.value) || name === normalizeName(element.text));
  return (isContent ? "" : name) || normalizeName(element.placeholder);
}

const isEditable = (action: CuaStepAction, role: string): boolean => action === "fill" || EDITABLE_ROLES.has(role);

// ── Dialogs ────────────────────────────────────────────────────────────────

const DIALOG_ROLES = new Set([
  "dialog", "alertdialog", "systemdialog", "sheet", "alert", "filechooser", "colorchooser", "fontchooser",
]);

function isDialog(element: CuaLiveElement, role: string): boolean {
  if (DIALOG_ROLES.has(role)) return true;
  if (role !== "window") return false;
  // Windows nests a dialog's window in its owner's; macOS says so in the subrole.
  return element.parentIndex != null || DIALOG_ROLES.has(normalizeRole(element.subrole));
}

function openDialogs(elements: readonly CuaLiveElement[]): string[] {
  const names = new Set<string>();
  for (const element of elements) {
    if (isDialog(element, roleOf(element))) names.add(nameOf(element, false));
  }
  return [...names];
}

// ── Secrets ────────────────────────────────────────────────────────────────

const SECURE_ROLE = /secure|password/;
/** A field whose content is secret, by what it is called. */
const SENSITIVE_NAME = new RegExp([
  "pass ?(?:word|code|phrase|wd|key)", "\\b(?:pwd|pin|otp|totp|mfa|2fa|cvv|cvc|csc|ssn|iban)\\b", "secret", "token",
  "credential", "(?:api|private|access|license|recovery|encryption) ?key", "one ?time",
  "(?:verification|security|auth\\w*|login|sms|recovery|backup|sort) ?code", "security (?:answer|question)",
  "seed phrase", "mnemonic", "(?:card|cc) ?(?:num|no\\b|holder|exp)", "(?:credit|debit) ?card",
  "(?:account|routing) ?(?:num|no\\b)", "social security", "passport", "tax ?id", "date of birth",
  "passwort", "kennwort", "mot de passe", "contrase", "senha", "пароль", "密码", "密碼", "パスワード", "비밀번호",
].join("|"), "iu");
const CARD_OR_SSN = /(?:\d[ -]?){13,19}|\b\d{3}-\d{2}-\d{4}\b/;

const spacedWords = (value: string): string => value.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.:/]+/g, " ");

/** Text that holds a secret itself, such as a button that shows an API key. */
function holdsSecret(text: string): boolean {
  return containsSecretToken(text) || redactSecrets(text) !== text || CARD_OR_SSN.test(text);
}

function isSensitiveTarget(action: CuaStepAction, target: CuaTargetFingerprint): boolean {
  const role = target.role ?? "";
  if (SECURE_ROLE.test(role)) return true;
  if (!isEditable(action, role)) return false;
  return [target.label, target.identifier, target.context].some((name) => name && SENSITIVE_NAME.test(spacedWords(name)));
}

// ── What may be stored ─────────────────────────────────────────────────────

/** `key` without the modifiers that type a character: Shift and, on a Mac, Option. */
const NAMED_KEY = /^(?:(?:ctrl|control|cmd|command|meta|super|win|alt|option|shift)\+)*(?:enter|return|tab|esc|escape|space|backspace|delete|insert|home|end|page ?up|page ?down|(?:arrow)?(?:up|down|left|right)|back|f\d{1,2})$/i;
const SHORTCUT_KEY = /^(?:(?:alt|option|shift)\+)*(?:ctrl|control|cmd|command|meta|super|win)\+(?:(?:ctrl|control|cmd|command|meta|super|win|alt|option|shift)\+)*\S$/i;

type Cleaned<T> = { ok: true; value: T } | { ok: false; reason: CuaRecordRefusal };
const refuse = (reason: CuaRecordRefusal): { ok: false; reason: CuaRecordRefusal } => ({ ok: false, reason });

/**
 * A fingerprint rebuilt from the signals this cache knows, so nothing else the
 * caller passed (a value, a whole element) reaches the disk. Also how a
 * fingerprint read from disk is checked.
 */
export function cleanFingerprint(action: CuaStepAction, input: unknown): Cleaned<CuaTargetFingerprint> {
  if (!isRecord(input)) return refuse("invalid_flow");
  const role = normalizeRole(input.role);
  const label = normalizeName(input.label);
  const identifier = normalizeIdentifier(input.identifier);
  const context = normalizeName(input.context);
  const dialogs = Array.isArray(input.dialogs) ? [...new Set(input.dialogs.map(normalizeName))] : [];
  if (dialogs.length > MAX_DIALOGS) return refuse("invalid_flow");
  const target: CuaTargetFingerprint = {
    ...(role ? { role } : {}),
    ...(label ? { label } : {}),
    ...(identifier ? { identifier } : {}),
    ...(context ? { context } : {}),
    ...(dialogs.length ? { dialogs } : {}),
  };
  if (isSensitiveTarget(action, target)) return refuse("sensitive_input");
  // The raw text, too: lowercase hides the shape of some keys.
  const raw = [input.label, input.identifier, input.context, ...(Array.isArray(input.dialogs) ? input.dialogs : [])];
  if (raw.some((text) => typeof text === "string" && holdsSecret(text))) return refuse("sensitive_input");
  if (!label && !identifier && action !== "press") return refuse("unidentifiable_target");
  return { ok: true, value: target };
}

export function cleanStep(input: unknown): Cleaned<CuaFlowStep> {
  if (!isRecord(input)) return refuse("invalid_flow");
  const action = CUA_STEP_ACTIONS.find((known) => known === input.action);
  if (!action) return refuse("invalid_flow");
  if (input.sensitive === true) return refuse("sensitive_input");
  const target = cleanFingerprint(action, input.target);
  if (!target.ok) return target;
  const step: CuaFlowStep = { action, target: target.value };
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
    if (typeof expect.label === "string" && holdsSecret(expect.label)) return refuse("sensitive_input");
    // After a fill, what appears is often the typed text.
    const label = action === "fill" ? "" : normalizeName(expect.label);
    step.expect = label ? { kind, label } : { kind };
  }
  return { ok: true, value: step };
}

// ── Live screen ────────────────────────────────────────────────────────────

/**
 * Finds the one live element a saved step means, or refuses. Pure and in
 * memory, so it is free to call right before every action.
 */
export function matchStep<E extends CuaLiveElement>(
  step: Pick<CuaFlowStep, "action" | "target">,
  liveElements: readonly E[],
  opts: CuaMatchOptions = {},
): CuaStepMatch<E> {
  const { target } = step;
  const expected = target.dialogs ?? [];
  const open = opts.dialogs ? opts.dialogs.map(normalizeName) : openDialogs(liveElements);
  if (open.some((name) => !expected.includes(name))) return { matched: false, reason: "unexpected_modal" };
  // The recorded dialog is not there, so a target with the same name is another one.
  if (expected.some((name) => !open.includes(name))) return { matched: false, reason: "missing_target" };
  if (!target.label && !target.identifier) {
    return step.action === "press" ? { matched: true, element: null, ref: null } : { matched: false, reason: "missing_target" };
  }

  const editable = isEditable(step.action, target.role ?? "");
  let found: E | null = null;
  for (const element of liveElements) {
    if (target.role && roleOf(element) !== target.role) continue;
    if (target.identifier && identifierOf(element) !== target.identifier) continue;
    // A target recorded without a name that has one now is not the same control.
    if (nameOf(element, editable) !== (target.label ?? "")) continue;
    if (target.context && normalizeName(element.context) !== target.context) continue;
    if (found) return { matched: false, reason: "ambiguous_target" };
    found = element;
  }
  if (!found || found.disabled === true || found.enabled === false) return { matched: false, reason: "missing_target" };
  return { matched: true, element: found, ref: found.ref || found.handle || found.id || null };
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
  opts: CuaMatchOptions = {},
): CuaFingerprintResult {
  if (element.password === true) return refuse("sensitive_input");
  if ([element.subrole, element.elementType].some((role) => SECURE_ROLE.test(normalizeRole(role)))) return refuse("sensitive_input");
  // Before the names lose their case, which is part of the shape of some keys.
  const texts = [element.title, element.label, element.ariaLabel, element.text, element.placeholder, element.context];
  if (texts.some((text) => text && holdsSecret(text))) return refuse("sensitive_input");
  const role = roleOf(element);
  const cleaned = cleanFingerprint(action, {
    role,
    label: nameOf(element, isEditable(action, role)),
    identifier: identifierOf(element),
    context: element.context,
    dialogs: opts.dialogs ?? openDialogs(liveElements),
  });
  if (!cleaned.ok) return cleaned;
  const match = matchStep({ action, target: cleaned.value }, liveElements, opts);
  if (!match.matched && match.reason === "ambiguous_target") return refuse("ambiguous_target");
  return { ok: true, fingerprint: cleaned.value };
}
