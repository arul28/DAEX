/**
 * The page every DAEX email is drawn in: the app's default twilight sky with
 * the DAEX mark and a short headline, then a paper section (charcoal in dark
 * mode) for the rest.
 *
 * Two heroes:
 * - with `art`: a tall sky with the action button, and a real DAEX screen
 *   rising out of the clouds. Two images that join: `sky-top.jpg` behind the
 *   text, held to the bottom edge, and `sky-<art>.jpg` right under it. A text
 *   block taller than the sky shows `NIGHT`, the sky's own top colour.
 * - without `art`: a low band of the same sky, for letters and notices. The
 *   action button goes under the body.
 *
 * A notice's headline can be any length (it names a computer or a lane), so a
 * plain `heading` goes on the paper, clear of the clouds.
 *
 * The images are in `apps/web/public/images/email/`, cut from the app's
 * `scenes/twilight-sky.webp` and daex.dev's product shots. daex.dev keeps
 * them for a year at the edge, so a changed image needs a new name.
 *
 * Mail clients:
 * - No background images: the text sits on solid `NIGHT`. Outlook on Windows
 *   gets the sky through VML.
 * - The Gmail app on iOS inverts every colour in dark mode but not images.
 *   Gradients keep the sky's ground and the button as they are, and the two
 *   `gmail-*` blend layers turn the text on them back to light (`keepLight`). Only Gmail matches `u + .body`.
 */

export const LOGO_URL = "https://daex.dev/logo.png";
export const SITE_URL = "https://daex.dev";
export const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const IMAGE_BASE = `${SITE_URL}/images/email`;
export const BAND_IMAGE_URL = `${IMAGE_BASE}/sky-band.jpg`;

/** daex.dev's palette (`apps/web/src/styles/redesign.css`). `dark` values are set in `STYLES`. */
export const COLORS = {
  night: "#08061b",
  page: "#efede6",
  paper: "#fbfaf7",
  ink: "#14111f",
  body: "#3c3850",
  muted: "#6a6680",
  hairline: "#dedbd2",
  violet: "#6d4aff",
  lilac: "#c9b8ff",
};

const ART = {
  linux: "An agent in DAEX testing a checkout on a Linux cloud computer",
  mac: "An agent in DAEX building an iPhone app on a cloud Mac",
  phone: "A DAEX chat on an iPhone",
} as const;
export type EmailArt = keyof typeof ART;

export type EmailAction = { label: string; url: string };

/** One line of the paper section: what it is, and one short fact about it. */
export type EmailRow = { title: string; detail: string };

export type EmailBadgeTone = "violet" | "amber" | "red" | "green" | "neutral";
export type EmailBadge = { label: string; tone?: EmailBadgeTone };

export type EmailPage = {
  subject: string;
  /** The inbox preview line (hidden in the page). */
  preheader: string;
  /** The logo's link. */
  homeUrl?: string;
  art?: EmailArt;
  /** Optional status pill above a paper heading (e.g., SECURITY, ACTION NEEDED, PLAN ACTIVE). */
  badge?: EmailBadge;
  /** A pair goes on the sky as two lines, the second one lilac, as on daex.dev. A plain string goes on the paper. */
  heading?: string | readonly [string, string];
  /** One short line under the heading. */
  line?: string;
  action?: EmailAction;
  /** A text link under the action. */
  secondary?: EmailAction;
  /** The paper section's HTML (`rows`, `paragraph`, `callout`, `smallPrint`). */
  body: string;
  footer: string;
  /** The link after the footer; daex.dev when left out. */
  footerLink?: EmailAction;
};

export const escapeHtml = (value: string): string => value
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

const BADGE_PALETTE: Record<EmailBadgeTone, { bg: string; fg: string }> = {
  violet: { bg: "#efeaff", fg: "#4b2fd6" },
  amber: { bg: "#fef3c7", fg: "#92400e" },
  red: { bg: "#fee2e2", fg: "#991b1b" },
  green: { bg: "#dcfce7", fg: "#166534" },
  neutral: { bg: "#eceae2", fg: "#4b475e" },
};

const STYLES = `<style>
@media (max-width:620px){
.page{padding:0 0 28px!important}
.sheet{border-radius:0!important}
.hero-text{padding-left:24px!important;padding-right:24px!important}
.heading{font-size:32px!important;line-height:36px!important}
.line{font-size:16px!important;line-height:24px!important}
.paper{padding:24px 24px 28px!important}
}
@media (max-width:480px){
.row-title,.row-detail{display:block!important;width:auto!important;text-align:left!important}
.row-title{padding:13px 0 0!important;border-bottom:0!important}
.row-detail{padding:1px 0 13px!important}
}
</style>
<style>
@media (prefers-color-scheme:dark){
.body,.page{background:#0b0919!important}
.track{background:#322d40!important}
.paper{background:#18151f!important}
.ink{color:#f4f2fb!important}
.body-text{color:#c8c4d6!important}
.muted{color:#9a95ad!important}
.hairline{border-color:#322d40!important}
.text-link{color:#c9b8ff!important}
.callout{background:#221e2e!important;border-color:#322d40!important}
.callout-amber{background:#2b2315!important;border-color:#543e19!important}
.badge-violet{background:#2a2052!important;color:#c9b8ff!important}
.badge-amber{background:#3b2c12!important;color:#fcd34d!important}
.badge-red{background:#3b181b!important;color:#fca5a5!important}
.badge-green{background:#143324!important;color:#86efac!important}
.badge-neutral{background:#262333!important;color:#c8c4d6!important}
}
</style>
<style>
u + .body .gmail-screen{background:#000;mix-blend-mode:screen}
u + .body .gmail-difference{background:#000;mix-blend-mode:difference}
</style>`;

/** Text that stays light on the sky and the button when the Gmail app on iOS inverts the email. */
const keepLight = (html: string, tag: "div" | "span"): string =>
  `<${tag} class="gmail-screen"><${tag} class="gmail-difference">${html}</${tag}></${tag}>`;

export function badge(item: EmailBadge): string {
  const tone = item.tone ?? "violet";
  const colors = BADGE_PALETTE[tone];
  return `<div style="margin:0 0 12px;"><span class="badge-${tone}" style="display:inline-block;padding:4px 10px;border-radius:999px;background:${colors.bg};color:${colors.fg};font:700 11px/14px ${FONT};letter-spacing:0.06em;text-transform:uppercase;">${escapeHtml(item.label)}</span></div>`;
}

export function button(action: EmailAction, align: "left" | "center" = "center"): string {
  // Outlook ignores a link's padding, so there the cell carries it (`mso-padding-alt`).
  // No `align="left"`: Outlook would float the text after it beside the button.
  const place = align === "center" ? ` align="center" style="margin:0 auto;"` : "";
  return `<table role="presentation"${place} cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="${COLORS.violet}" style="background-color:${COLORS.violet};background-image:linear-gradient(${COLORS.violet},${COLORS.violet});border-radius:12px;mso-padding-alt:14px 28px;"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:14px 28px;mso-padding-alt:0;font:600 16px/20px ${FONT};color:#ffffff;text-decoration:none;">${keepLight(escapeHtml(action.label), "span")}</a></td></tr></table>`;
}

export function textLink(label: string, url: string): string {
  return `<a class="text-link" href="${escapeHtml(url)}" style="color:#4b2fd6;text-decoration:underline;">${escapeHtml(label)}</a>`;
}

/** `html` is already escaped. */
export function paragraph(html: string): string {
  return `<p class="body-text" style="margin:0 0 16px;font:16px/25px ${FONT};color:${COLORS.body};">${html}</p>`;
}

export function smallPrint(text: string): string {
  return `<p class="muted" style="margin:18px 0 0;font:12px/18px ${FONT};color:${COLORS.muted};text-wrap:pretty;">${escapeHtml(text)}</p>`;
}

/** A subtle boxed list for reasons, details, or alert items so notices never look like a slab of text. */
export function callout(args: { title?: string; items: readonly string[]; tone?: "neutral" | "amber" }): string {
  const items = args.items.map((item) => item.trim()).filter(Boolean);
  if (!items.length) return "";
  const amber = args.tone === "amber";
  const cls = amber ? "callout-amber" : "callout";
  const bg = amber ? "#fdf8ec" : "#f3f1ea";
  const border = amber ? "#ecdcb6" : COLORS.hairline;
  const titleHtml = args.title
    ? `<p class="ink" style="margin:0 0 8px;font:600 14px/20px ${FONT};color:${COLORS.ink};">${escapeHtml(args.title)}</p>`
    : "";
  const listHtml = items.length === 1
    ? `<p class="body-text" style="margin:0;font:14px/22px ${FONT};color:${COLORS.body};">${escapeHtml(items[0]!)}</p>`
    : `<ul style="margin:0;padding:0 0 0 18px;font:14px/22px ${FONT};color:${COLORS.body};">${items.map((item, idx) =>
      `<li class="body-text" style="margin:${idx === items.length - 1 ? "0" : "0 0 6px"};color:${COLORS.body};">${escapeHtml(item)}</li>`,
    ).join("")}</ul>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 18px;"><tr><td class="${cls}" bgcolor="${bg}" style="background:${bg};border:1px solid ${border};border-radius:14px;padding:16px 18px;">${titleHtml}${listHtml}</td></tr></table>`;
}

/** Title left, detail right, a hairline between rows; a phone stacks the two. */
export function rows(items: readonly EmailRow[]): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;">
${items.map((item, index) => {
    const line = index === items.length - 1 ? "" : `border-bottom:1px solid ${COLORS.hairline};`;
    return `<tr><td class="row-title ink hairline" valign="top" style="padding:12px 16px 12px 0;${line}font:600 15px/22px ${FONT};color:${COLORS.ink};">${escapeHtml(item.title)}</td>
<td class="row-detail body-text hairline" valign="top" align="right" style="padding:12px 0;${line}font:15px/22px ${FONT};color:${COLORS.body};">${escapeHtml(item.detail)}</td></tr>`;
  }).join("\n")}
</table>`;
}

function heroText(page: EmailPage): string {
  const size = page.art ? "font-size:40px;line-height:44px;" : "font-size:30px;line-height:36px;";
  const heading = Array.isArray(page.heading)
    ? `${escapeHtml(page.heading[0])}<br><span style="color:${COLORS.lilac};">${escapeHtml(page.heading[1])}</span>`
    : "";
  return [
    heading ? `<h1 class="heading" style="margin:28px 0 0;font-family:${FONT};font-weight:600;${size}letter-spacing:-0.03em;color:#ffffff;">${heading}</h1>` : "",
    page.line ? `<p class="line" style="margin:14px 0 0;font:17px/25px ${FONT};color:#e8e4f6;">${escapeHtml(page.line)}</p>` : "",
  ].filter(Boolean).join("\n");
}

function hero(page: EmailPage): string {
  const image = page.art ? `${IMAGE_BASE}/sky-top.jpg` : BAND_IMAGE_URL;
  const text = heroText(page);
  const action = page.art && page.action ? `<div style="padding:26px 0 0;">${button(page.action)}</div>` : "";
  const secondary = page.art && page.secondary
    ? `<p style="margin:16px 0 0;font:15px/22px ${FONT};"><a href="${escapeHtml(page.secondary.url)}" style="color:${COLORS.lilac};text-decoration:underline;">${keepLight(escapeHtml(page.secondary.label), "span")}</a></p>`
    : "";
  return `<tr><td bgcolor="${COLORS.night}" style="background-color:${COLORS.night};background-image:linear-gradient(${COLORS.night},${COLORS.night});">
<!--[if gte mso 9]><v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:600px;"><v:fill type="frame" src="${image}" color="${COLORS.night}"/><v:textbox style="mso-fit-shape-to-text:true" inset="0,0,0,0"><![endif]-->
<div style="background-image:url('${image}');background-position:50% 100%;background-repeat:no-repeat;background-size:100% auto;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="hero-text" align="center" style="padding:${page.art ? "36px 32px 48px" : "32px 32px 112px"};text-align:center;">
<a href="${escapeHtml(page.homeUrl ?? SITE_URL)}" style="text-decoration:none;color:#ffffff;"><img src="${LOGO_URL}" width="90" height="44" alt="DAEX" style="display:inline-block;border:0;font:700 24px ${FONT};color:#ffffff;"></a>
${text ? keepLight(text, "div") : ""}${action}${secondary}
</td></tr></table></div>
<!--[if gte mso 9]></v:textbox></v:rect><![endif]-->
</td></tr>${page.art ? `
<tr><td bgcolor="${COLORS.night}" style="background-color:${COLORS.night};font-size:0;line-height:0;">${page.action ? `<a href="${escapeHtml(page.action.url)}" style="text-decoration:none;color:#ffffff;">` : ""}<img src="${IMAGE_BASE}/sky-${page.art}.jpg" width="600" alt="${escapeHtml(ART[page.art])}" style="display:block;width:100%;height:auto;border:0;font:14px/20px ${FONT};color:#ffffff;">${page.action ? "</a>" : ""}</td></tr>` : ""}`;
}

const linkifyFooter = (footer: string): string =>
  escapeHtml(footer).replace(
    /support@daex\.dev/g,
    `<a class="muted" href="mailto:support@daex.dev" style="color:${COLORS.muted};text-decoration:underline;">support@daex.dev</a>`,
  );

export function renderEmailPage(page: EmailPage): string {
  const link = page.footerLink ?? { label: "daex.dev", url: SITE_URL };
  const pill = page.badge ? badge(page.badge) : "";
  const heading = typeof page.heading === "string"
    ? `<h1 class="ink" style="margin:0 0 16px;font-family:${FONT};font-weight:600;font-size:24px;line-height:30px;letter-spacing:-0.02em;color:${COLORS.ink};">${escapeHtml(page.heading)}</h1>`
    : "";
  const actionBlock = !page.art && page.action
    ? `<div style="padding:${heading ? "8px 0 8px" : "24px 0 4px"};">${button(page.action, heading ? "left" : "center")}</div>`
    : "";
  const secondaryBlock = !page.art && page.secondary
    ? `<p class="muted" style="margin:${actionBlock ? "10px" : "12px"} 0 4px;font:14px/20px ${FONT};color:${COLORS.muted};${heading ? "" : "text-align:center;"}">${textLink(page.secondary.label, page.secondary.url)}</p>`
    : "";
  const body = [pill, heading, page.body, actionBlock, secondaryBlock].filter(Boolean).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${escapeHtml(page.subject)}</title>
${STYLES}</head>
<body class="body" style="margin:0;padding:0;background:${COLORS.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(page.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="page" align="center" bgcolor="${COLORS.page}" style="background:${COLORS.page};padding:28px 12px 36px;">
<!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<div class="sheet" style="max-width:600px;margin:0 auto;border-radius:22px;overflow:hidden;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${hero(page)}${body ? `
<tr><td class="paper" align="left" bgcolor="${COLORS.paper}" style="background:${COLORS.paper};padding:28px 36px 32px;text-align:left;">
${body}
</td></tr>` : ""}
</table></div>
<p class="muted" style="max-width:520px;margin:18px auto 0;padding:0 24px;font:12px/18px ${FONT};color:${COLORS.muted};text-align:center;text-wrap:balance;">${linkifyFooter(page.footer)}<br>
<a class="muted" href="${escapeHtml(link.url)}" style="color:${COLORS.muted};text-decoration:underline;">${escapeHtml(link.label)}</a></p>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body></html>`;
}
