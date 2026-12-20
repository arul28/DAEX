import type { ScreenControlInputArgs } from "../../../../shared/types/cuaScreenControl";

/**
 * Which steps wait for a countdown. It is code, not a model: the Scout's model
 * can make a step more careful, never less.
 */

/** What the operating system says about the control a step goes to. */
export type ScreenControlControl = {
  owner: string;
  pid?: number;
  windowId?: number;
  enabled?: boolean;
  editable?: boolean;
  role: string;
  subrole: string;
  label: string;
  /** The button that Return presses in the focused window. */
  defaultButton: string;
  secureInput: boolean;
};

const RISKY_WORDS = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:delete|erase|remove|discard|destroy|wipe|purge|reset|trash|uninstall|format|revoke|unsubscribe|deactivate|`
  + String.raw`charge|give access|enable access|send|submit|post|publish|reply|share|tweet|invite|call|forward|buy|pay|purchase|order|checkout|check out|place order|subscribe|upgrade|`
  + String.raw`transfer|donate|tip|bid|renew|book|allow|grant|authorize|authorise|approve|accept|agree|confirm|install|merge|deploy|release|`
  + String.raw`sign out|log out|shut down|restart|quit|empty|overwrite|replace|don.t save|close (?:my |the )?(?:account|workspace)|leave)(?![\p{L}\p{N}])`
  + String.raw`|\p{Sc}\s*\d|\d\s*(?:\p{Sc}|usd|eur|gbp|\/mo)`,
  "iu",
);

export function soundsRisky(label: string): boolean {
  return RISKY_WORDS.test(label.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[‘’]/g, "'").replace(/\s+/g, " "));
}

/** Keys that move or look, and change nothing by themselves. */
const HARMLESS_KEYS = new Set([
  "tab", "escape", "esc", "left", "right", "up", "down", "home", "end", "pageup", "pagedown",
]);
/** Shortcuts that copy, find, navigate, reload, or open a new note/tab/window. All others wait for the person. */
const HARMLESS_SHORTCUTS = new Set(["a", "c", "f", "l", "n", "t", "z", "=", "-", "0", "[", "]", "r"]);

export function isTextBox(control: ScreenControlControl): boolean {
  if (/textarea|textfield|textbox|searchbox|combobox|contenteditable|^edit$|^document$/i.test(control.role)) return true;
  if (/contenteditable|textbox|searchfield/i.test(control.subrole)) return true;
  if (control.editable === true && /^(?:AX)?(?:WebArea|Group|Text|Unknown)?$/i.test(control.role)) return true;
  return false;
}
const isSearch = (control: ScreenControlControl) => /search/i.test(control.subrole) || /\b(?:search|address|url|find|filter)\b/i.test(control.label);

/**
 * Null when the step may go at once, else the words that name it in the
 * countdown.
 */
export function riskOf(step: ScreenControlInputArgs, control: ScreenControlControl, seenText: string, drive = false): string | null {
  const cleanLabel = control.label.trim();
  const name = cleanLabel || seenText;
  // When the OS Accessibility tree gives a clean control label, do not let stray neighbor OCR poison it.
  const about = (cleanLabel ? [cleanLabel, step.intent ?? ""] : [seenText, step.intent ?? ""]).filter(Boolean).join(" \n ");
  switch (step.op) {
    case "scroll":
    case "hover":
      return null;
    case "drag":
      return soundsRisky(about) ? `Drag ${name ? `“${name}”` : "here"}` : null;
    case "click":
      // A text box is named by its hint ("Send a message"). To focus it is not to send.
      if (isTextBox(control) && !soundsRisky(step.intent ?? "")) return null;
      // Unlabelled navigation is common on web views. Never infer safety
      // from a missing label on an unknown control or a generic button.
      if (!name && drive && /^(?:AX)?(?:ScrollBar|Tab|TabItem|Splitter|ScrollArea)$/i.test(control.role) && !soundsRisky(about)) return null;
      if (!name) return "Click here";
      return soundsRisky(about) || step.button === "right" && soundsRisky(step.intent ?? "") ? `Click “${name}”` : null;
    case "type":
      // A new line sends the message in most chat apps, and runs a command in a terminal.
      if (/[\r\n]/.test(step.text ?? "")) return "Type text with a new line";
      return soundsRisky(step.intent ?? "") || !isTextBox(control) ? `Type into ${name ? `“${name}”` : "this app"}` : null;
    case "press": {
      const key = (step.key ?? "").toLowerCase();
      const held = (step.modifiers ?? []).filter((modifier) => modifier !== "shift");
      if (held.length) {
        return held.length === 1 && (held[0] === "cmd" || held[0] === "control") && HARMLESS_SHORTCUTS.has(key) && !soundsRisky(step.intent ?? "")
          ? null
          : `Press ${[...(step.modifiers ?? []), key].join("+")}`;
      }
      if (HARMLESS_KEYS.has(key)) return null;
      if (isTextBox(control) && (key === "backspace" || key === "delete" || key === "space" || key.length === 1)) return null;
      if ((key === "return" || key === "enter") && isSearch(control) && !soundsRisky(control.defaultButton)) return null;
      return control.defaultButton && (key === "return" || key === "enter") ? `Press Return: “${control.defaultButton}”` : `Press ${key}`;
    }
  }
}

/** The system's own questions. Only the person answers them. */
const SYSTEM_PROMPTS = new Set([
  "com.apple.securityagent", "com.apple.localauthentication.uiagent", "com.apple.loginwindow", "com.apple.coreservices.uiagent",
  "com.apple.usernotificationcenter", "com.apple.coreservicesuiagent", "com.apple.authkituiservice", "com.apple.passwords",
  "consent.exe", "credentialuibroker.exe", "lockapp.exe", "logonui.exe", "securityhealthsystray.exe",
  "smartscreen.exe",
]);

function normalizeOwnerId(owner: string): string {
  return owner.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
}

/** True when `owner` identifies DAEX itself (production or dev bundle ID, or helper process). */
export function isDaexOwner(owner: string): boolean {
  const id = normalizeOwnerId(owner);
  return /^(?:com|dev)\.(?:ade|daex)\./.test(id) || /^(?:ade|daex)(?:[ ._-].*)?(?:\.exe)?$/.test(id);
}

/** True when `owner` identifies DAEX's screen-control overlay / brake helper itself. */
export function isOwnOverlayHelperOwner(owner: string): boolean {
  const id = normalizeOwnerId(owner);
  return /^(?:com|dev)\.(?:ade|daex)\.(?:notch|screen-control-brake|capture-helper)$/.test(id)
    || /^ade-(?:notch-helper|screen-control-brake|capture-helper)(?:\.exe)?$/.test(id);
}

/**
 * Why a step may not go to this app at all, or null. Password managers,
 * OS security prompts, and our own overlay helper remain reserved for the person.
 */
export function refusedOwner(owner: string): string | null {
  const id = normalizeOwnerId(owner);
  if (!id) return "DAEX could not identify the app. Look again before acting.";
  if (/password|agilebits|bitwarden|keepass|dashlane|lastpass|proton[ .-]?pass|roboform|enpass|keeper|nordpass|keychain|credential|strongbox|safeincloud/.test(id)) {
    return "Only the person can use a password manager.";
  }
  if (isOwnOverlayHelperOwner(id)) {
    return "This is the screen-control overlay helper. Screen control cannot act in it.";
  }
  if (SYSTEM_PROMPTS.has(id)) return "This is a security question of the system. Only the person can answer it: ask them.";
  return null;
}

const OS_POWER_MENU_LABEL_RE = /^(?:shut\s*down|restart|log\s*out(?:\s+.+)?|lock\s*screen)(?:[….]+)?$/i;
const TERMINAL_OWNER_RE = /(?:^|\.)(?:terminal|iterm2?|warp|kitty|alacritty|ghostty|wezterm|hyper|tabby)(?:\.exe)?$/i;
const CATASTROPHIC_SHELL_RE =
  /(?:(?:^|[;&|]\s*)(?:sudo\s+)?(?:shutdown|reboot|halt|poweroff)\b|\brm\s+-[a-z]*[rf][a-z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME\b|--no-preserve-root)|(?:^|[;&|]\s*)(?:sudo\s+)?(?:mkfs\b|diskutil\s+(?:erase|zerodisk|secureerase|apfs\s+deletecontainer)|dd\s+.*\bof=\/dev\/)|:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:)/i;

/**
 * Unconditional hard safety refusals for window lifecycle ops — enforced even in
 * `drive` / `skipReview` mode so screen control can never terminate DAEX itself.
 */
export function hardRefusalForWindowOp(op: string, target: string): string | null {
  if (op === "quit" && target && isDaexOwner(target)) {
    return "Screen control cannot quit DAEX while a session is running.";
  }
  return null;
}

/**
 * Unconditional hard safety refusals for input steps — enforced even in `drive` /
 * `skipReview` mode so room pranks or hallucinations can never shut down the Mac,
 * quit DAEX via Cmd+Q, or type catastrophic disk-wipe/power commands into a terminal.
 */
export function hardRefusalForStep(step: ScreenControlInputArgs, control: ScreenControlControl, seenText: string): string | null {
  const ownerId = normalizeOwnerId(control.owner);
  if (step.op === "press") {
    const key = (step.key ?? "").trim().toLowerCase();
    const mods = new Set((step.modifiers ?? []).map((m) => m.toLowerCase()));
    if (key === "q" && mods.has("cmd") && !mods.has("shift") && !mods.has("option") && !mods.has("control") && isDaexOwner(ownerId)) {
      return "Screen control cannot quit DAEX while a session is running.";
    }
  }
  if (step.op === "click") {
    const label = (control.label.trim() || seenText.trim()).normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ");
    const isMenuOrSystemPower =
      /^(?:AX)?MenuItem$/i.test(control.role)
      || ownerId === "com.apple.windowserver"
      || ownerId === "com.apple.systempreferences"
      || ownerId === "com.apple.systemuiserver";
    if (isMenuOrSystemPower && OS_POWER_MENU_LABEL_RE.test(label)) {
      return `Only the person can perform OS power/session actions (“${label}”).`;
    }
  }
  if (step.op === "type" && TERMINAL_OWNER_RE.test(ownerId) && CATASTROPHIC_SHELL_RE.test(step.text ?? "")) {
    return "Refused catastrophic system or disk-wipe command in Terminal. Only the person can run it.";
  }
  return null;
}
