import { createHash } from "node:crypto";

import { stringOrNull } from "../../../shared/agentObservationNormalizers";
import { BRAND } from "../../../shared/brand";
import { AdeExpectedError } from "../../../shared/expectedError";
import { passwordFillTarget } from "../../../shared/passwordFillTarget";
import type { BuiltInBrowserAgentActionResult, BuiltInBrowserSigninArgs } from "../../../shared/types/builtInBrowser";
import type { BuiltInBrowserPasswordsAccess } from "../builtInBrowser/builtInBrowserService";
import { generateSitePassword } from "../shared/generateSitePassword";

/**
 * Saved logins typed into a web page: one set of rules for DAEX's browser and
 * for the Chromium on a lane's or a scout's own screen. Each browser gives a
 * `PasswordFillPage`; the site check, the choice of the login, the fields and
 * the checks after typing are here.
 */

/** The top frame of one tab, as a fill needs it. */
export type PasswordFillPage = {
  /** The top frame's address now, or "" when the page is gone. */
  url(): string | Promise<string>;
  /** Runs code in a world of the top frame that the page's own scripts cannot reach. */
  evaluate(code: string): Promise<unknown>;
  /**
   * Focuses the field, empties it, and types the text. An empty text only
   * empties it. `perCharacter` is for a code: a row of one-digit boxes moves
   * the focus after each digit.
   */
  type(selector: string, text: string, options?: { perCharacter?: boolean }): Promise<void>;
};

/** What a fill needs from Passwords. */
export type PasswordFillAccess = Pick<BuiltInBrowserPasswordsAccess, "loginsForPage" | "resolveForFill" | "sync" | "enabled" | "saveLogin">;

export type PasswordFillResult = NonNullable<BuiltInBrowserAgentActionResult["signin"]>;

type PasswordFillWarn = (event: string, data: Record<string, unknown>) => void;

/**
 * Finds the page's login fields and marks them, in an isolated world of the
 * top frame only (a cross-origin iframe is never searched, never filled): the
 * first visible password field, and the visible text/email field before it.
 * A username-only step (the password comes on the next page) marks just that.
 * Every field it marks also carries `data-ade-vault-filled`, which agent
 * observations always mask, and the password stays drawn as dots.
 */
const LOGIN_FIELD_FINDER = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !el.disabled && !el.readOnly;
  };
  for (const el of document.querySelectorAll("[data-ade-fill-target]")) el.removeAttribute("data-ade-fill-target");
  const inputs = Array.from(document.querySelectorAll("input")).filter(visible);
  const password = inputs.find((el) => el.type === "password" && el.autocomplete !== "new-password")
    || inputs.find((el) => el.type === "password");
  const userish = (el) => ["text", "email", "tel", ""].includes(el.type)
    && /user|email|login|account|name|phone|identifier/i.test([el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute("aria-label")].join(" "));
  let username = null;
  if (password) {
    const before = inputs.slice(0, inputs.indexOf(password)).reverse();
    username = before.find((el) => el.autocomplete === "username" || el.type === "email") || before.find(userish) || null;
  } else {
    username = inputs.find((el) => el.autocomplete === "username") || inputs.find((el) => el.type === "email") || inputs.find(userish) || null;
  }
  // The authenticator step: a one-time-code field, or a row of one-digit boxes
  // (typing the code into the first moves along them). Only with no password
  // on the page, so a login form's other fields are never mistaken for it.
  let code = null;
  if (!password) {
    const codeish = (el) => ["text", "tel", "number", ""].includes(el.type)
      && (el.autocomplete === "one-time-code"
        || /otp|one.?time|2fa|mfa|totp|verif|auth.*code|security.?code|^code$/i.test([el.name, el.id, el.placeholder, el.getAttribute("aria-label")].join(" ")));
    code = inputs.find((el) => el.autocomplete === "one-time-code") || inputs.find(codeish) || null;
    if (!code) {
      const boxes = inputs.filter((el) => el.maxLength === 1 && ["text", "tel", "number", ""].includes(el.type));
      if (boxes.length >= 6 && boxes.length <= 8) code = boxes[0];
    }
    if (code) username = null;
  }
  for (const [el, role] of [[username, "username"], [password, "password"], [code, "code"]]) {
    if (!el) continue;
    el.setAttribute("data-ade-fill-target", role);
    el.setAttribute("data-ade-vault-filled", "");
  }
  // Drawn as dots even after the page's own "show password" switch turns it
  // into a text field, so a screenshot an agent takes never shows it.
  if (password) password.style.setProperty("-webkit-text-security", "disc", "important");
  return { username: Boolean(username), password: Boolean(password), code: Boolean(code) };
})()`;
/**
 * The sign-up form's fields, in the same isolated world: every visible
 * new-password field (the password and its "confirm" box), and the
 * username/email field before the first one, whose value the agent typed.
 * The password fields are marked, masked from observations and drawn as dots.
 */
const SIGNUP_FIELD_FINDER = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !el.disabled && !el.readOnly;
  };
  for (const el of document.querySelectorAll("[data-ade-fill-target]")) el.removeAttribute("data-ade-fill-target");
  const inputs = Array.from(document.querySelectorAll("input")).filter(visible);
  const all = inputs.filter((el) => el.type === "password");
  const fresh = all.filter((el) => el.autocomplete === "new-password");
  const passwords = (fresh.length ? fresh : all).slice(0, 2);
  let maxLength = 0;
  passwords.forEach((el, index) => {
    el.setAttribute("data-ade-fill-target", "new-password-" + index);
    el.setAttribute("data-ade-vault-filled", "");
    el.style.setProperty("-webkit-text-security", "disc", "important");
    if (el.maxLength > 0) maxLength = maxLength ? Math.min(maxLength, el.maxLength) : el.maxLength;
  });
  let username = null;
  if (passwords.length) {
    const before = inputs.slice(0, inputs.indexOf(passwords[0])).reverse();
    const userish = (el) => ["text", "email", "tel", ""].includes(el.type)
      && /user|email|login|account|name|phone|identifier/i.test([el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute("aria-label")].join(" "));
    const field = before.find((el) => el.autocomplete === "username" || el.autocomplete === "email" || el.type === "email") || before.find(userish) || null;
    username = field && field.value.trim() ? field.value.trim().slice(0, 256) : null;
  }
  return { passwords: passwords.length, maxLength, username };
})()`;

/** The top frame's origin now; null when the page is gone or has no real address. */
async function originNow(page: PasswordFillPage): Promise<string | null> {
  try {
    return new URL(await page.url()).origin;
  } catch {
    return null;
  }
}

/** The page's site, or why Passwords may not act on it. `--site` only checks that the tab is where the caller thinks. */
async function fillSite(
  page: PasswordFillPage,
  input: BuiltInBrowserSigninArgs,
  words: { command: "signin" | "signup"; insecure: string; noPage: string },
): Promise<{ pageUrl: string; origin: string; site: string }> {
  const pageUrl = await page.url();
  const target = passwordFillTarget(pageUrl);
  if (!target) throw new AdeExpectedError(/^https?:/i.test(pageUrl) ? words.insecure : words.noPage, "user");
  const expectedSite = stringOrNull(input.expectedSite)?.toLowerCase() ?? null;
  // `www.` is the same site: saucedemo.com opens as www.saucedemo.com.
  const withoutWww = (host: string) => host.replace(/^www\./, "");
  if (expectedSite && withoutWww(expectedSite) !== withoutWww(target.host)) {
    throw new AdeExpectedError(`browser ${words.command} --site ${expectedSite} does not match the tab's page (${target.host}). The site is always the tab's own page; drop --site or open ${expectedSite} in the tab.`, "user");
  }
  return { pageUrl, origin: target.origin, site: target.host };
}

/** Types a saved login into the page's sign-in fields. `needsLogin` when Passwords has none for it. */
export async function fillSavedLogin(
  page: PasswordFillPage,
  passwords: Omit<PasswordFillAccess, "enabled" | "saveLogin">,
  input: BuiltInBrowserSigninArgs,
): Promise<PasswordFillResult> {
  const { pageUrl, origin: pageOrigin, site } = await fillSite(page, input, {
    command: "signin",
    insecure: "Saved logins are only filled on https pages.",
    noPage: "Open the site's sign-in page first.",
  });
  const wanted = stringOrNull(input.username);
  // An agent's sign-in (`passwords.signin`) asks for the login's exact
  // saved address; the person's key button matches the whole site.
  const exactOrigin = input.exactOrigin === true;
  const askedItemId = stringOrNull(input.itemId);
  // A login saved a moment ago on another computer (the sign-in card
  // saves on the chat's machine) reaches this one on its next sync, so a
  // miss syncs once before it says there is none.
  const pick = async () => {
    if (askedItemId) {
      const values = await passwords.resolveForFill({ itemId: askedItemId, pageUrl, exactOrigin });
      return values ? { values, username: null as string | null, itemId: askedItemId } : null;
    }
    const logins = await passwords.loginsForPage(pageUrl, { exactOrigin });
    const chosen = (wanted ? logins.find((login) => login.username === wanted) : null) ?? (wanted ? null : logins[0] ?? null);
    if (!chosen) return null;
    const values = await passwords.resolveForFill({ itemId: chosen.id, pageUrl, exactOrigin });
    return values ? { values, username: chosen.username, itemId: chosen.id } : null;
  };
  let picked = await pick();
  if (!picked) {
    await passwords.sync();
    picked = await pick();
  }
  if (!picked) return { site, username: wanted, filled: [], needsLogin: true, pageUrl };
  const { values } = picked;
  // The page must still be the one the login was picked for: a redirect
  // mid-fill must not receive the password.
  const assertSamePage = async () => {
    if (await originNow(page) !== pageOrigin) throw new AdeExpectedError(`The page left ${site} before ${BRAND.NAME} could sign in. Nothing was filled.`, "user");
  };
  const fields = await page.evaluate(LOGIN_FIELD_FINDER) as { username: boolean; password: boolean; code?: boolean } | null;
  const filled: string[] = [];
  if (fields?.username && values.username) {
    await assertSamePage();
    await page.type('[data-ade-fill-target="username"]', values.username);
    filled.push("username");
  }
  if (fields?.password) {
    await assertSamePage();
    await page.type('[data-ade-fill-target="password"]', values.password);
    filled.push("password");
  }
  if (fields?.code && values.code) {
    await assertSamePage();
    await page.type('[data-ade-fill-target="code"]', values.code, { perCharacter: true });
    filled.push("code");
  }
  if (filled.length === 0) {
    throw new AdeExpectedError(fields?.code
      ? `${site} asks for a code, and the saved login has no authenticator. Read the code from Messages or email (\`${BRAND.CLI} code wait\`), then type it.`
      : `No sign-in fields were found on ${site}.`, "user");
  }
  return { site, username: picked.username ?? values.username, filled, itemId: picked.itemId };
}

/**
 * Types a new password into the page's sign-up form (the password and its
 * confirm box), checks the form kept all of it, then saves the login.
 */
export async function fillNewLogin(
  page: PasswordFillPage,
  passwords: PasswordFillAccess,
  input: BuiltInBrowserSigninArgs,
  warn: PasswordFillWarn,
): Promise<PasswordFillResult> {
  if (!(await passwords.enabled())) {
    throw new AdeExpectedError("Passwords & Secrets is off on this computer. The person can turn it on in Settings › Passwords & Secrets.", "user");
  }
  const { pageUrl, origin, site } = await fillSite(page, input, {
    command: "signup",
    insecure: "New passwords are only made on https pages.",
    noPage: "Open the site's sign-up page first.",
  });
  const fields = await page.evaluate(SIGNUP_FIELD_FINDER) as { passwords: number; maxLength: number; username: string | null } | null;
  if (!fields?.passwords) throw new AdeExpectedError(`No new-password field was found on ${site}. Open the sign-up form first.`, "user");
  if (fields.maxLength > 0 && fields.maxLength < 12) {
    throw new AdeExpectedError(`${site}'s password box takes at most ${fields.maxLength} characters, and ${BRAND.NAME} makes passwords of at least 12. Nothing was filled; hand the tab to the person to choose one.`, "user");
  }
  const username = stringOrNull(input.username) ?? fields.username;
  if (username && (await passwords.loginsForPage(pageUrl, { exactOrigin: true })).some((login) => login.username === username)) {
    throw new AdeExpectedError(`Passwords already has a login for ${username} on ${site}. Sign in with \`${BRAND.CLI} browser signin\`; the person can change it in Settings › Passwords & Secrets.`, "user");
  }
  const password = generateSitePassword(fields.maxLength >= 12 ? Math.min(20, fields.maxLength) : 20);
  const fieldSelector = (index: number) => `[data-ade-fill-target="new-password-${index}"]`;
  const clearFields = async () => {
    for (let index = 0; index < fields.passwords; index += 1) {
      // Best effort while already failing: the error says the form is not to be sent.
      await page.type(fieldSelector(index), "")
        .catch((error: unknown) => warn("built_in_browser.signup_clear_failed", { err: error instanceof Error ? error.message : String(error) }));
    }
  };
  const filled: string[] = [];
  for (let index = 0; index < fields.passwords; index += 1) {
    if (await originNow(page) !== origin) {
      throw new AdeExpectedError(`The page left ${site} before ${BRAND.NAME} finished. Nothing was saved; open the sign-up form again.`, "user");
    }
    await page.type(fieldSelector(index), password);
    filled.push(index === 0 ? "password" : "confirm password");
  }
  // Saved only once the form holds exactly that password (a page script
  // can trim, refuse or change characters): what Passwords keeps is what
  // the site gets. Compared as SHA-256 in ADE's isolated world; neither
  // the value nor its hash comes back, only whether each box matches.
  const passwordHash = createHash("sha256").update(password, "utf8").digest("hex");
  const kept = await page.evaluate(`(async () => {
    const hex = (buffer) => Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const boxes = Array.from(document.querySelectorAll('[data-ade-fill-target^="new-password-"]'));
    const matches = [];
    for (const box of boxes) matches.push(hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(box.value))) === ${JSON.stringify(passwordHash)});
    return matches;
  })()`) as boolean[] | null;
  if (!Array.isArray(kept) || kept.length !== fields.passwords || kept.some((matches) => matches !== true)) {
    await clearFields();
    throw new AdeExpectedError(`${site}'s form changed the new password, so nothing was saved and the boxes were cleared. Hand the tab to the person to choose one.`, "user");
  }
  let itemId: string;
  try {
    const saved = await passwords.saveLogin({ origins: [origin], ...(username ? { username } : {}), password });
    if (!saved) throw new Error("Passwords did not answer.");
    itemId = saved.id;
  } catch (error) {
    await clearFields();
    throw new AdeExpectedError(`${BRAND.NAME} could not save the new password for ${site}, so the boxes were cleared; do not submit the form. ${error instanceof Error ? error.message : ""}`.trim(), "user");
  }
  return { site, username, filled, itemId, created: true };
}
