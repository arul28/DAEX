/**
 * The pages a person sees in the browser during the GitHub App sign-in and
 * after an install. They use the shared ADE page look (`../brandPage`): the
 * glass card over ADE's gradient, light and dark, phone width.
 *
 * The callback URL carries GitHub's `code` and `state`. The page loads
 * nothing but its own inlined logo (`img-src data:`), runs no script and
 * sends no referrer, so neither value leaves the page through a link or a
 * subresource.
 */

import { BRAND_IMG_SRC, brandDocument, escapeHtml, identityChain } from "../brandPage";

export type PageIdentity = {
  githubLogin: string;
  /** A masked address of the ADE account (`a…@example.com`), or null when Clerk could not be asked. */
  adeAccount: string | null;
};

/** No form, no frame, no subresource except the inlined logo. */
const PAGE_CSP = `default-src 'none'; style-src 'unsafe-inline'; ${BRAND_IMG_SRC}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;

function page(document: string, status: number, csp: string = PAGE_CSP): Response {
  return new Response(document, {
    status,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

/** Which sign-in a page is about: the DAEX GitHub App, DAEX Upstream, or DAEX for Copilot. */
type PageUse = "app" | "upstream" | "copilot";

const GITHUB_LABEL = "GitHub account";
const ADE_LABEL = "DAEX account";

/**
 * The question before the grant is saved: connect this GitHub login to this
 * ADE account? It names both identities, so a person who opened someone
 * else's link sees an ADE account that is not theirs and cancels.
 *
 * The form posts to this Worker's callback. Browsers apply `form-action` to
 * the redirect that answers the post, so it also lists the one place that
 * redirect can go (`returnTarget`: `ade:` for the phone, the web client's
 * origin for the web), and nothing else.
 */
export function confirmPage(input: {
  identity: PageIdentity;
  replacedLogin: string | null;
  action: string;
  use: PageUse;
  signInId: string;
  confirm: string;
  returnTarget: string | null;
  /** GitHub's install page said an organization's owners must approve the install first. */
  approvalPending?: boolean;
}): Response {
  const { identity, replacedLogin } = input;
  const replaced = replacedLogin && replacedLogin.toLowerCase() !== identity.githubLogin.toLowerCase()
    ? `<p class="note">This replaces GitHub @${escapeHtml(replacedLogin)}, which is connected to this DAEX account now.</p>`
    : "";
  const approval = input.approvalPending ? `<p class="note">${APPROVAL_PENDING_NOTE}</p>` : "";
  const formAction = ["'self'", input.returnTarget].filter(Boolean).join(" ");
  const document = brandDocument({
    title: input.use === "upstream"
      ? "Connect GitHub to DAEX Upstream?"
      : input.use === "copilot"
        ? "Connect GitHub Copilot to DAEX?"
        : "Connect GitHub to DAEX?",
    // Without a verified email the page cannot name the ADE account, so it
    // sends the person to ADE to check which account is signed in.
    card: `<p class="sub">${identity.adeAccount
      ? "Check both accounts. Connect only if you started this in DAEX."
      : "Check the GitHub account. This page cannot show the DAEX account, so check in DAEX which account is signed in. Connect only if you started this in DAEX."}</p>
${identityChain({
    github: { label: GITHUB_LABEL, value: `@${identity.githubLogin}` },
    ade: { label: ADE_LABEL, value: identity.adeAccount ?? "Not shown here. Check in DAEX.", dim: !identity.adeAccount },
    state: "pending",
  })}
${replaced}
${approval}
<form method="post" action="${escapeHtml(input.action)}">
<input type="hidden" name="signIn" value="${escapeHtml(input.signInId)}">
<input type="hidden" name="confirm" value="${escapeHtml(input.confirm)}">
<button class="primary" type="submit" name="choice" value="connect">Connect GitHub</button>
<button class="quiet" type="submit" name="choice" value="cancel">Cancel</button>
</form>
<p class="stop"><strong>Not you, or not your DAEX account?</strong> Close this page. Nothing connects until you press Connect GitHub.</p>`,
    foot: "This page works for 10 minutes.",
  });
  return page(document, 200,
    `default-src 'none'; style-src 'unsafe-inline'; ${BRAND_IMG_SRC}; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`);
}

/** The organization's owners approve an install a member asked for; until then DAEX sees none of its repositories. */
const APPROVAL_PENDING_NOTE = "Your organization's owners need to approve DAEX for GitHub. Its repositories show up in DAEX once they do.";
/** The same request with no grant saved (GitHub sent no code): nothing connected, so the person connects again after. */
const REQUEST_SENT_NOTE = "Your organization's owners need to approve DAEX for GitHub. Nothing is connected yet: once they approve, connect GitHub again in DAEX.";

/** Desktop and CLI: the grant is saved. `replacedLogin`: the account was connected to another GitHub user before. */
export function connectedPage(
  identity: PageIdentity,
  replacedLogin: string | null,
  approvalPending = false,
  use: PageUse = "app",
  freePlanNote: string | null = null,
): Response {
  const disconnect = use === "upstream"
    ? "disconnect GitHub on any Upstream issue in DAEX"
    : use === "copilot"
      ? "disconnect this Copilot account in DAEX Settings"
      : "disconnect GitHub in DAEX Settings";
  const replaced = replacedLogin && replacedLogin.toLowerCase() !== identity.githubLogin.toLowerCase()
    ? `<p class="note">This replaced GitHub @${escapeHtml(replacedLogin)}. If you did not want that, ${disconnect} and connect again.</p>`
    : "";
  const approval = approvalPending ? `<p class="note">${APPROVAL_PENDING_NOTE}</p>` : "";
  const freePlan = freePlanNote ? `<p class="note">${escapeHtml(freePlanNote)}</p>` : "";
  const document = brandDocument({
    title: use === "copilot" ? "GitHub Copilot is connected" : "GitHub is connected",
    card: `<p class="sub">${use === "upstream"
      ? "Your agent can now open Upstream pull requests from your GitHub account."
      : use === "copilot"
        ? "DAEX can now use this GitHub account for Copilot across your computers and DAEX Cloud."
        : "DAEX can use GitHub for you on every device where you use this DAEX account."}</p>
${identityChain({
    github: { label: GITHUB_LABEL, value: `@${identity.githubLogin}` },
    ade: { label: ADE_LABEL, value: identity.adeAccount ?? "Your DAEX account", dim: !identity.adeAccount },
    state: "linked",
  })}
${freePlan}
${replaced}
${approval}
<p class="stop"><strong>Not you?</strong> ${disconnect[0]!.toUpperCase()}${disconnect.slice(1)}.</p>`,
    foot: "You can close this page and go back to DAEX.",
  });
  return page(document, 200);
}

/**
 * `error`: ADE could not finish the sign-in on its side (an unreadable row, a
 * callback that is not ours). `refused`: GitHub said no, by name (its short
 * error code). `github_busy`: GitHub did not answer, or would not yet confirm
 * the new token's account after retries; nothing was refused. Clients hear
 * `error` for all three (`clientReturn`).
 */
export type FailureKind = "denied" | "error" | "refused" | "github_busy" | "expired" | "used" | "unknown" | "not_configured";

/** `connectionKnown: false`: the link may have connected GitHub already, so the page shows no "Not connected" chain. */
const FAILURES: Record<FailureKind, { title: string; lead: string; next: string; status: number; connectionKnown?: false }> = {
  denied: {
    title: "GitHub was not connected",
    lead: "You cancelled, so nothing changed.",
    next: "To connect GitHub, start again in DAEX.",
    status: 200,
  },
  error: {
    title: "GitHub was not connected",
    lead: "DAEX could not finish this sign-in.",
    next: "Start again in DAEX.",
    status: 500,
  },
  refused: {
    title: "GitHub was not connected",
    lead: "GitHub refused this sign-in.",
    next: "Start again in DAEX. If GitHub refuses it again, wait a few minutes, then try once more.",
    status: 502,
  },
  github_busy: {
    title: "GitHub was not connected",
    lead: "GitHub did not finish the sign-in. It did not refuse it.",
    next: "Wait a minute, then start again in DAEX.",
    status: 503,
  },
  expired: {
    title: "This link has expired",
    lead: "A GitHub sign-in link works for an hour, and its confirm page for 10 minutes.",
    next: "Start again in DAEX to get a new link.",
    status: 410,
  },
  used: {
    title: "This link was already used",
    lead: "A GitHub sign-in link works only once.",
    next: "If DAEX shows GitHub as connected, you are done. If not, start again in DAEX.",
    status: 410,
    connectionKnown: false,
  },
  unknown: {
    title: "This link does not work",
    lead: "DAEX does not know this sign-in link.",
    next: "Start again in DAEX to get a new link.",
    status: 400,
  },
  not_configured: {
    title: "GitHub sign-in is not available",
    lead: "DAEX cannot connect GitHub here right now.",
    next: "Try again later, or add a GitHub token in DAEX Settings.",
    status: 503,
  },
};

/** `githubCode`: GitHub's short error code (`bad_verification_code`), shown so a person can quote it. */
export function failurePage(kind: FailureKind, githubCode?: string | null): Response {
  const copy = FAILURES[kind];
  const code = githubCode && /^[a-z0-9_]{1,64}$/i.test(githubCode) ? githubCode : null;
  const document = brandDocument({
    title: copy.title,
    card: `<p class="sub">${escapeHtml(copy.lead)}${code ? ` GitHub's reason: <code>${escapeHtml(code)}</code>.` : ""}</p>
${copy.connectionKnown === false ? "" : identityChain({
    github: { label: GITHUB_LABEL, value: "Not connected", dim: true },
    ade: { label: ADE_LABEL, value: "No change", dim: true },
    state: "broken",
  })}
<p class="next">${escapeHtml(copy.next)}</p>`,
    foot: "You can close this page.",
  });
  return page(document, copy.status);
}

/**
 * GitHub limits how often DAEX's server may finish a sign-in, and refused this
 * one for now. Its code still works, and so does this page's own address: the
 * button's empty `href` loads it again, so the page holds neither the code nor
 * the state. Every client kind sees it, since nothing has ended yet.
 */
export function githubBusyRetryPage(retryAfterSec: number): Response {
  const wait = retryAfterSec < 60
    ? `${retryAfterSec} ${retryAfterSec === 1 ? "second" : "seconds"}`
    : `${Math.ceil(retryAfterSec / 60)} ${retryAfterSec <= 60 ? "minute" : "minutes"}`;
  const document = brandDocument({
    title: "GitHub is temporarily busy",
    card: `<p class="sub">Your GitHub sign-in is not finished yet. Try again in ${wait}.</p>
<a class="primary" href="">Try again</a>`,
    foot: "Keep this page open. This sign-in works for 10 minutes.",
  });
  const response = page(document, 503);
  response.headers.set("retry-after", String(retryAfterSec));
  return response;
}

/**
 * Desktop and CLI, after GitHub's install page with `setup_action=request`
 * and no code: a member asked an organization's owners to install the App.
 * Nothing connected yet.
 */
export function installRequestedPage(): Response {
  const document = brandDocument({
    title: "Request sent",
    heading: "Request sent to your organization",
    card: `<p class="sub">${REQUEST_SENT_NOTE}</p>
<p class="next">To use your own repositories now, go back to DAEX and connect GitHub again with your personal account.</p>`,
    foot: "You can close this page and go back to DAEX.",
  });
  return page(document, 200);
}

/**
 * The App's Setup URL, and the callback for an install DAEX did not start
 * (GitHub's own pages). It ignores `installation_id`, which anyone can change
 * (GitHub docs).
 */
export function installedPage(): Response {
  const document = brandDocument({
    title: "DAEX GitHub App installed",
    heading: "The DAEX GitHub App is installed",
    card: `<p class="sub">Go back to DAEX to keep working with your repositories.</p>
<a class="primary" href="daex://github/installed">Open DAEX</a>`,
    foot: "On a computer, you can close this page.",
  });
  return page(document, 200);
}

/**
 * `ali…@example.com`: the full domain and the first characters of the local
 * part, enough to recognise the account. It shows no character of a
 * one-character local part, 1 of one up to 3 long, 2 up to 6, and 3 after
 * that, so at least half stays hidden.
 */
export function maskEmail(address: string | undefined): string | null {
  if (!address) return null;
  const at = address.lastIndexOf("@");
  if (at < 1) return null;
  const local = Array.from(address.slice(0, at));
  // At most half of the local part, about a third of it, and never more than 3.
  const shown = Math.min(3, Math.floor(local.length / 2), Math.ceil(local.length / 3));
  return `${local.slice(0, shown).join("")}…${address.slice(at)}`;
}
