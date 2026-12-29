/**
 * First-run questions a CLI's vendor asks on screen before its prompt is
 * usable, which no hook or OSC 7501 state reports: Claude Code's hooks have
 * no event for its "Claude in Chrome extension detected" dialog (the row read
 * Ready), and Grok's "Help improve Grok [Opt out] [Opt in]" consent shows
 * while its OSC 7501 state says done (the row read Done). DAEX never answers
 * them (the owner's rule: a vendor's consent is the person's to give); the row
 * says the CLI waits on the person. Each entry needs every phrase on screen,
 * so a reply that only mentions one does not match. Phrases seen on the live
 * pass-10 screens and read back from the pinned binaries: Claude Code 0.3.332's
 * `ChromeAutoEnableDialog` (title "Claude in Chrome extension detected", body
 * "Turn browser tools off for future sessions with /chrome", Esc "keep browser
 * tools off") and Grok 1.0.92's "Help improve Grok" with "[Opt out]" "[Opt in]".
 * Claude Code 2.1.358 can also stop on theme, API key and login choices.
 * A menu pointer looks like its ready prompt, so these screens must block
 * typed messages even after the person took over sign-in from the card.
 */
const VENDOR_FIRST_RUN_PROMPTS: Readonly<Record<string, ReadonlyArray<{ phrases: readonly string[]; message: string }>>> = {
  claude: [{
    phrases: ["claude in chrome extension detected", "browser tools"],
    message: "Claude is asking about its Chrome extension. Answer it in the terminal.",
  }],
  grok: [{
    phrases: ["help improve grok", "opt out", "opt in"],
    message: "Grok is asking whether to share data to help improve Grok. Answer it in the terminal.",
  }],
};

/** Also read from ANSI-stripped output, where cursor moves can replace spaces. */
function fullClaudeLoginMenu(compact: string): boolean {
  return compact.includes("selectloginmethod:")
    && compact.includes("1.claudeaccountwithsubscription")
    && compact.includes("2.anthropicconsoleaccount");
}

// Claude echoes typed input before Enter. A draft can mention both themes
// on one line, so a cropped menu needs two distinct option rows.
function croppedClaudeThemeMenu(screen: string): boolean {
  const rows = screen.toLowerCase().replace(/[^\S\r\n]/gu, "").split(/[\r\n]+/u);
  const choice = /^(❯)?(?:\d+\.)?✔?(auto\(matchterminal\)|darkmode|lightmode)(?:\([^)]*\))?✔?$/u;
  let previous: RegExpExecArray | null = null;
  for (const row of rows) {
    const current = choice.exec(row);
    if (current && previous && current[2] !== previous[2] && (current[1] || previous[1])) return true;
    previous = current;
  }
  return false;
}

export function claudeLoginMenuOnScreen(screen: string): boolean {
  return fullClaudeLoginMenu(screen.toLowerCase().replace(/\s+/gu, ""));
}

/** Whether `provider` has a first-run prompt DAEX looks for (`vendorFirstRunPromptOnScreen`). */
export function hasVendorFirstRunPrompts(provider: string | null | undefined): boolean {
  return Boolean(provider && VENDOR_FIRST_RUN_PROMPTS[provider]);
}

/**
 * The Work row's message for a vendor first-run prompt on `screen`, or null.
 * Case and line wrapping do not matter: a TUI wraps its dialog to the width.
 */
export function vendorFirstRunPromptOnScreen(provider: string | null | undefined, screen: string, beforeFirstTurn = true): string | null {
  const prompts = provider ? VENDOR_FIRST_RUN_PROMPTS[provider] : undefined;
  if (!prompts) return null;
  const text = screen.toLowerCase().replace(/\s+/gu, " ");
  if (provider === "claude") {
    // On a short terminal the heading can scroll off while the pointer
    // still looks like a composer. A selected setup choice blocks typing,
    // but only a full login menu can raise the sign-in card.
    const compact = text.replaceAll(" ", "");
    if (fullClaudeLoginMenu(compact)
      || (beforeFirstTurn && /❯(?:1\.claudeaccountwithsubscription|2\.anthropicconsoleaccount|3\.3rd-partyplatform)/u.test(compact))) {
      return "Choose how to sign in to Claude in the terminal.";
    }
    if (compact.includes("darkmode") && compact.includes("lightmode")
      && (compact.includes("choosethetextstylethatlooksbestwithyourterminal")
        || (beforeFirstTurn && croppedClaudeThemeMenu(screen)))) {
      return "Choose a theme in the Claude terminal.";
    }
    if ((compact.includes("detectedacustomapikeyinyourenvironment") && compact.includes("doyouwanttousethisapikey?"))
      || (beforeFirstTurn && /❯(?:yes|no\(recommended\))/u.test(compact) && compact.includes("no(recommended)"))) {
      return "Claude is asking whether to use an API key. Choose in the terminal. API usage may be billed.";
    }
    if (beforeFirstTurn && compact.includes("yes,itrustthisfolder") && compact.includes("no,exit")
      && /❯(?:[12]\.)?(?:no,exit|yes,itrustthisfolder)/u.test(compact)) {
      return "Claude is asking whether to trust this folder. Choose in the terminal.";
    }
  }
  return prompts.find((prompt) => prompt.phrases.every((phrase) => text.includes(phrase)))?.message ?? null;
}
