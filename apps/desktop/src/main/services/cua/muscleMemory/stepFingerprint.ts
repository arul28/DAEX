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
  type CuaMatchRefusal,
  type CuaRecordRefusal,
  type CuaStepAction,
  type CuaStepMatch,
  type CuaTargetFingerprint,
  type CuaTypedText,
} from "../../../../shared/types/cuaMuscleMemory";

const MAX_STEPS = 40;
const MAX_NAME_CHARS = 120;
const MAX_TEXT_CHARS = 2_000;
const MAX_DIALOGS = 4;

// ── Normal forms ───────────────────────────────────────────────────────────

/** A whole document is no name: it is never saved, never matches, and is not worth the time. */
const isTooLong = (value: unknown): boolean => typeof value === "string" && value.length > MAX_TEXT_CHARS;

/** Text as it is compared. */
const plain = (value: unknown): string =>
  typeof value === "string" && !isTooLong(value) ? value.replace(/\s+/g, " ").trim().toLowerCase() : "";

const startOf = (text: string): string => `${text.slice(0, 100).trimEnd()}#`;

/** Long text keeps its start and a hash of all of it, so two long names that start alike stay apart. */
function fit(text: string): string {
  if (text.length <= MAX_NAME_CHARS) return text;
  return startOf(text) + createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** A name as it is stored. */
const normalizeName = (value: unknown): string => fit(plain(value));

/** `normalizeName(value) === stored`, without a hash for each long text on the screen. */
function isNamed(value: unknown, stored: string): boolean {
  if (isTooLong(value)) return false;
  const text = plain(value);
  return text.length <= MAX_NAME_CHARS ? text === stored : stored.startsWith(startOf(text)) && fit(text) === stored;
}

/** `AXButton`, `push button` and `Button` style names without case, spaces or the AX prefix. */
function normalizeRole(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.slice(0, 60).replace(/^AX(?=[A-Z])/, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Ids a UI framework makes on each render. They differ on every load and name nothing. */
const RENDER_ID = /^(?:[a-z-]+-)?(?::r[0-9a-z]*:|«r[0-9a-z]*»|_r_[0-9a-z]+_)|^(?:radix|headlessui|mui|ember|react-aria)-?\d/i;

function normalizeIdentifier(value: unknown): string {
  if (typeof value !== "string" || isTooLong(value)) return "";
  const identifier = value.trim();
  return RENDER_ID.test(identifier) ? "" : fit(identifier);
}

const roleOf = (element: CuaLiveElement): string => normalizeRole(element.role || element.elementType || element.tagName);

const identifierOf = (element: CuaLiveElement): string => normalizeIdentifier(element.identifier || element.testId);

const EDITABLE_ROLE = /^(?:input|edit|entry|document|combobox|spinbutton)$|textarea|textbox|textfield|textinput|searchbox|searchfield|edittext|autocomplete|passwordtext|documenttext/;
/** What a web page lists that is surely not `contenteditable`, by tag or role. */
const WEB_CONTROL = /^(?:a|button|summary|select|label|img|link|tab|switch|radio|checkbox|option|treeitem|menuitem(?:checkbox|radio)?)$/;

/** Whether the element's text may be something the user typed. */
function mayHoldTypedText(element: CuaLiveElement, role: string): boolean {
  if (typeof element.editable === "boolean") return element.editable;
  if (EDITABLE_ROLE.test(role)) return true;
  // Plain text on Windows and Android, an editor on Linux and iOS, which alone give it a value.
  if (role === "text" || role === "textview") return element.value != null;
  // A web element does not say that it is `contenteditable`, and any tag can be.
  return !!element.tagName && !WEB_CONTROL.test(role);
}

const firstText = (...texts: Array<string | null | undefined>): string => texts.find((text) => text?.trim()) ?? "";

/** Whether a field's name repeats what is in the field. The start is enough: surfaces cut long text. */
function repeatsContent(name: string, content: string | null | undefined): boolean {
  const start = plain(content?.slice(0, 200)).slice(0, 40).trimEnd();
  const text = plain(name.slice(0, MAX_TEXT_CHARS));
  return start.length < 3 ? start !== "" && text === start : text.includes(start);
}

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
  const isContent = repeatsContent(name, element.value) || repeatsContent(name, element.text);
  return isContent ? firstText(element.placeholder) : firstText(name, element.placeholder);
}

/** Editors whose children are their content. A combo box's are its choices, and a document can be a whole web page. */
const RICH_EDITOR_ROLE = /^(?:edit|entry|textview)$|textarea|textbox|textfield|edittext|documenttext/;

/** The element's parents, nearest first. */
function* parentsOf(element: CuaLiveElement, elements: readonly CuaLiveElement[]): Generator<CuaLiveElement> {
  let index = element.parentIndex;
  while (index != null) {
    const parent = elements[index];
    if (!parent) return;
    yield parent;
    // A parent comes before its children; anything else is a damaged list.
    index = parent.parentIndex != null && parent.parentIndex < index ? parent.parentIndex : null;
  }
}

/** What sits inside an editor is what the user typed, whatever its own role says. A button there is the app's. */
function isInsideEditor(element: CuaLiveElement, role: string, elements: readonly CuaLiveElement[]): boolean {
  if (role === "button") return false;
  const isText = role === "statictext" || role === "text";
  for (const parent of parentsOf(element, elements)) {
    const parentRole = roleOf(parent);
    if (mayHoldTypedText(parent, parentRole) && (isText || RICH_EDITOR_ROLE.test(parentRole))) return true;
  }
  return false;
}

function sameBox(a: CuaLiveElement, b: CuaLiveElement): boolean {
  const first = a.frame ?? a.bounds;
  const second = b.frame ?? b.bounds;
  // macOS gives an element it cannot place a box of zeros.
  return !!first && !!second && first.width > 0 && first.height > 0
    && first.x === second.x && first.y === second.y && first.width === second.width && first.height === second.height;
}

/** Windows lists an owned dialog twice: nested in its owner, and on its own. Whether these are the two entries of one. */
const isDialogTwice = (a: CuaLiveElement, b: CuaLiveElement): boolean =>
  (a.parentIndex == null) !== (b.parentIndex == null) && sameBox(a, b) && roleOf(a) === roleOf(b)
  && plain(firstText(a.title, a.label)) === plain(firstText(b.title, b.label));

/**
 * Whether two elements that fit are one control in a dialog that is listed
 * twice. The same box is not enough: two maximized windows fill the same one.
 */
function isListedTwice(a: CuaLiveElement, b: CuaLiveElement, elements: readonly CuaLiveElement[]): boolean {
  if (!sameBox(a, b)) return false;
  const others = [...parentsOf(b, elements)];
  return [...parentsOf(a, elements)].some((parent) => others.some((other) => isDialogTwice(parent, other)));
}

/** What iOS says about an element: in its metadata, or one level down when two sources were merged. */
function metadataOf(element: CuaLiveElement, key: string): unknown[] {
  const merged = element.metadata?.accessibility;
  return [element.metadata?.[key], isRecord(merged) ? merged[key] : undefined];
}

export const isDisabled = (element: CuaLiveElement): boolean =>
  element.disabled === true || element.enabled === false || metadataOf(element, "enabled").includes(false);

export function checkedOf(element: CuaLiveElement): boolean | null {
  if (typeof element.checked === "boolean") return element.checked;
  // A web checkbox's value is what its form sends, "on" even when it is off.
  if (element.tagName) return null;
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
  const doubled = new Set<CuaLiveElement>();
  for (const element of elements) {
    if (!isDialog(element, roleOf(element))) continue;
    // One copy under the owner, one on its own. Two of a kind are two dialogs.
    const copy = dialogs.find((known) => !doubled.has(known) && isDialogTwice(known, element));
    if (copy) doubled.add(copy);
    else dialogs.push(element);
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
export function holdsSecret(text: unknown): boolean {
  if (typeof text !== "string" || !text || isTooLong(text)) return false;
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

/** Letters and digits only, without the hash of a name `fit` cut: "(555) 123-4567" is still the number typed. */
const squash = (text: string): string => text.replace(/#[0-9a-f]{16}$/, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** A name this long that is part of the typed text is a cut copy of it. "Save" in a typed sentence is not. */
const MIN_COPY_CHARS = 12;

/** Whether a name repeats typed text, whole or cut. Very short text counts only as the whole name. */
export function repeatsTyped(name: unknown, typed: readonly string[]): boolean {
  if (typeof name !== "string" || !typed.length) return false;
  const copy = squash(name);
  return typed.map(squash).some((text) => text !== "" && (
    text === copy || (text.length >= 3 && copy.includes(text)) || (copy.length >= MIN_COPY_CHARS && text.includes(copy))
  ));
}

/**
 * A fingerprint rebuilt from the signals this cache knows, so nothing else the
 * caller passed (a value, a whole element) reaches the disk. Secrets are looked
 * for in the text as given: lowercase hides the shape of some keys.
 */
function cleanFingerprint(action: CuaStepAction, input: unknown, typed: readonly string[]): Cleaned<CuaTargetFingerprint> {
  if (!isRecord(input)) return refuse("invalid_flow");
  const dialogsIn: unknown[] = Array.isArray(input.dialogs) ? input.dialogs : [];
  if (dialogsIn.length > MAX_DIALOGS) return refuse("invalid_flow");
  const names = [input.label, input.identifier, input.context];
  if ([...names, ...dialogsIn].some(isTooLong)) return refuse("unidentifiable_target");
  const role = normalizeRole(input.role);
  const isSecret = (text: unknown): boolean => holdsSecret(text) || repeatsTyped(text, typed);
  if (SECURE_ROLE.test(role) || [...names, ...dialogsIn].some(isSecret)) return refuse("sensitive_input");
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

function cleanStep(input: unknown, textWasTyped: boolean, typed: readonly string[]): Cleaned<CuaFlowStep> {
  if (!isRecord(input)) return refuse("invalid_flow");
  const action = CUA_STEP_ACTIONS.find((known) => known === input.action);
  if (!action) return refuse("invalid_flow");
  if (input.sensitive === true) return refuse("sensitive_input");
  const target = cleanFingerprint(action, input.target, typed);
  if (!target.ok) return target;
  let expect: CuaFlowStep["expect"];
  if (input.expect != null) {
    const { kind: expected, label: text } = isRecord(input.expect) ? input.expect : {};
    const kind = CUA_STEP_EXPECTATIONS.find((known) => known === expected);
    if (!kind) return refuse("invalid_flow");
    if (holdsSecret(text) || repeatsTyped(text, typed)) return refuse("sensitive_input");
    const label = textWasTyped || action === "fill" ? "" : normalizeName(text);
    const stateHash = isRecord(input.expect) ? input.expect.stateHash : undefined;
    if (stateHash != null && (typeof stateHash !== "string" || !/^[a-f0-9]{64}$/.test(stateHash))) return refuse("invalid_flow");
    expect = { kind, ...(label ? { label } : {}), ...(stateHash ? { stateHash } : {}) };
  }
  const { risky } = input;
  if (risky != null && (typeof risky !== "number" || !(risky >= 0 && risky <= 1))) return refuse("invalid_flow");
  const step = { ...(typeof risky === "number" ? { risky } : {}), target: target.value, ...(expect ? { expect } : {}) };
  if (action === "toggle") {
    return typeof input.to === "boolean" ? { ok: true, value: { ...step, action, to: input.to } } : refuse("invalid_flow");
  }
  if (action === "press") {
    const key = typeof input.key === "string" ? input.key.trim() : "";
    if (!key) return refuse("invalid_flow");
    // A character typed as a key press is input, and can be one letter of a password.
    const isTypedText = !NAMED_KEY.test(key) && !SHORTCUT_KEY.test(key);
    return isTypedText ? refuse("sensitive_input") : { ok: true, value: { ...step, action, key } };
  }
  return { ok: true, value: { ...step, action } };
}

/**
 * The steps as they may be stored. One that cannot be refuses the whole flow: a
 * replay with a hole in it would act on the wrong screen. A flow read back from
 * disk passes through here too.
 */
export function cleanSteps(inputs: readonly unknown[], typed: readonly string[] = []): Cleaned<CuaFlowStep[]> {
  if (!inputs.length || inputs.length > MAX_STEPS) return refuse("invalid_flow");
  const steps: CuaFlowStep[] = [];
  let textWasTyped = false;
  for (const input of inputs) {
    const step = cleanStep(input, textWasTyped, typed);
    if (!step.ok) return step;
    const { value } = step;
    steps.push(value);
    textWasTyped ||= value.action === "fill" || (value.action === "press" && PASTE_KEY.test(value.key));
  }
  const keypadKeys = steps.filter((step) => step.action === "click" && KEYPAD_KEY.test(step.target.label ?? ""));
  return keypadKeys.length >= KEYPAD_KEYS_REFUSED ? refuse("sensitive_input") : { ok: true, value: steps };
}

// ── Live screen ────────────────────────────────────────────────────────────

type Found<E> = { ok: true; element: E | null } | { ok: false; reason: CuaMatchRefusal };

function findTarget<E extends CuaLiveElement>(
  action: CuaStepAction,
  target: CuaTargetFingerprint,
  liveElements: readonly E[],
  open: readonly string[],
): Found<E> {
  // Counted, not only named: a second "Confirm" is a new dialog.
  const missing = [...(target.dialogs ?? [])];
  for (const name of open) {
    const index = missing.findIndex((expected) => isNamed(name, expected));
    if (index < 0) return { ok: false, reason: "unexpected_modal" };
    missing.splice(index, 1);
  }
  // The recorded dialog is not there, so a target with the same name is another one.
  if (missing.length) return { ok: false, reason: "missing_target" };
  if (action === "press" && !target.role && !target.label && !target.identifier && !target.context) return { ok: true, element: null };

  let found: E | null = null;
  let sawContextMismatch = false;
  for (const element of liveElements) {
    const role = roleOf(element);
    if (target.role && role !== target.role) continue;
    if (target.identifier && identifierOf(element) !== target.identifier) continue;
    // A name or a row the recording did not have also means another control.
    if (!isNamed(nameOf(action, element, role), target.label ?? "")) continue;
    if (!isNamed(element.context, target.context ?? "")) {
      if (target.identifier && target.context) sawContextMismatch = true;
      continue;
    }
    if (found && !isListedTwice(found, element, liveElements)) return { ok: false, reason: "ambiguous_target" };
    found ??= element;
  }
  if (!found) return { ok: false, reason: sawContextMismatch ? "context_changed" : "missing_target" };
  return !isDisabled(found) ? { ok: true, element: found } : { ok: false, reason: "missing_target" };
}

/**
 * Finds the one live element a saved step means, or refuses. Pure and in
 * memory, so it is free to call right before every action.
 */
export function matchStep<E extends CuaLiveElement>(
  step: CuaFlowStep,
  liveElements: readonly E[],
  opts: CuaMatchOptions,
): CuaStepMatch<E> {
  if (
    typeof opts.expectedTimeOrigin === "number"
    && Number.isFinite(opts.expectedTimeOrigin)
    && typeof opts.timeOrigin === "number"
    && Number.isFinite(opts.timeOrigin)
    && opts.expectedTimeOrigin !== opts.timeOrigin
  ) {
    return { matched: false, reason: "document_reloaded" };
  }
  const open = openDialogs(liveElements, opts);
  if (!open) return { matched: false, reason: "dialogs_unknown" };
  const found = findTarget(step.action, step.target, liveElements, open);
  if (!found.ok) {
    // A truncated/stalled tree read must never claim the target is absent:
    // keep the refusal as `incomplete_tree` so callers do not count it as a replay miss strike.
    if (opts.incompleteTree && found.reason === "missing_target") {
      return { matched: false, reason: "incomplete_tree" };
    }
    return { matched: false, reason: found.reason };
  }
  const { element } = found;
  const match = { matched: true, element, ref: element?.ref || element?.handle || element?.id || null } as const;
  if (step.action !== "toggle" || !element) return match;
  const checked = checkedOf(element);
  return { ...match, toggle: checked === null ? "unknown" : checked === step.to ? "already_set" : "needed" };
}

/**
 * Live-screen sensitive/password check used by parameterized replay to fail
 * closed whenever a matched control has become a password/secret field.
 */
export function isSensitiveLiveElement(element: CuaLiveElement, action: CuaStepAction): boolean {
  const role = roleOf(element);
  const roles = [role, element.subrole, element.elementType, ...metadataOf(element, "role_description")].map(normalizeRole);
  if (element.password === true || roles.some((name) => SECURE_ROLE.test(name))) return true;
  const fields = [element.title, element.label, element.ariaLabel, element.text, element.identifier, element.testId, element.context];
  if (fields.some(holdsSecret)) return true;
  if (action === "fill" || mayHoldTypedText(element, role)) {
    const names = [element.title, element.label, element.ariaLabel, element.placeholder, element.identifier, element.testId];
    if (names.some((name) => typeof name === "string" && SENSITIVE_NAME.test(spacedWords(name)))) return true;
  }
  return false;
}

/** Accessible label of a live element as compared by `matchStep`. */
export function liveElementLabel(element: CuaLiveElement, action: CuaStepAction): string {
  return nameOf(action, element, roleOf(element));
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
  opts: CuaMatchOptions & CuaTypedText,
): CuaFingerprintResult {
  const role = roleOf(element);
  const roles = [element.subrole, element.elementType, ...metadataOf(element, "role_description")].map(normalizeRole);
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
  }, opts.typed ?? []);
  if (!cleaned.ok) return cleaned;
  const found = findTarget(action, cleaned.value, liveElements, dialogs);
  if (!found.ok && found.reason === "ambiguous_target") return refuse("ambiguous_target");
  return { ok: true, fingerprint: cleaned.value };
}
