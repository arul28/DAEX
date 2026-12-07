/**
 * One lifecycle email's page and plain-text copy, in the day-2 welcome
 * email's look (`welcomeEmail.ts` renders the frame). Pure: everything it
 * shows comes in. Copy rules for every campaign: say DAEX, no em dashes, and
 * never say a Windows cloud computer is live.
 *
 * Two forms: the card (heading, button, small print) most campaigns use, and
 * the plain letter (`LifecycleLetterContent`) for a note from the founder,
 * whose text part is the copy word for word.
 */

import { escapeHtml, FONT } from "../cloud/email";
import { button, COLORS, renderHtml, rowsTable } from "../welcomeEmail";

export type RenderedLifecycleEmail = { subject: string; text: string; html: string };

/**
 * A plain letter: paragraphs (a line that is only an https link becomes a
 * link), then the signature lines. No heading, no button.
 */
export type LifecycleLetterContent = {
  kind: "letter";
  subject: string;
  /** The inbox preview line (hidden in the page). */
  preheader: string;
  paragraphs: string[];
  signature: string[];
  footer: string;
  unsubscribeUrl: string;
  homeUrl: string;
};

export type LifecycleEmailContent = {
  kind?: "card";
  subject: string;
  heading: string;
  /** The line under the heading; also the inbox preview. */
  intro: string;
  paragraphs: string[];
  /** Label and value rows, as a small table (the weekly digest's numbers). */
  facts?: Array<{ label: string; value: string }>;
  /** A short list under the paragraphs ("what's new"). */
  bullets?: string[];
  primary: { label: string; url: string };
  /** A text link under the button. */
  secondary?: { label: string; url: string };
  /** Small print under the secondary link. */
  note?: string;
  /** Why the person got it, above the unsubscribe link. */
  footer: string;
  unsubscribeUrl: string;
  /** The logo's link, with the campaign's UTM. */
  homeUrl: string;
};

const SIGNATURE = "DAEX Support";

const paragraph = (text: string, color = COLORS.body): string =>
  `<p style="margin:0 0 16px;font:16px/24px ${FONT};color:${color};">${escapeHtml(text)}</p>`;

function factsTable(facts: Array<{ label: string; value: string }>): string {
  return `<div style="margin:4px 0 20px;">${rowsTable(facts.map((fact) => `<tr>
<td style="padding:8px 0;border-bottom:1px solid ${COLORS.border};font:15px/22px ${FONT};color:${COLORS.muted};">${escapeHtml(fact.label)}</td>
<td align="right" style="padding:8px 0;border-bottom:1px solid ${COLORS.border};font:600 15px/22px ${FONT};color:${COLORS.heading};">${escapeHtml(fact.value)}</td>
</tr>`))}</div>`;
}

function bulletList(bullets: string[]): string {
  return `<div style="margin:0 0 20px;">${rowsTable(bullets.map((bullet) => `<tr>
<td width="18" valign="top" style="width:18px;font:16px/24px ${FONT};color:${COLORS.accentBright};">&#8226;</td>
<td valign="top" style="padding:0 0 8px;font:15px/23px ${FONT};color:${COLORS.body};">${escapeHtml(bullet)}</td>
</tr>`))}</div>`;
}

const BARE_LINK = /^https:\/\/\S+$/;

function letterParagraph(text: string): string {
  const lines = text.split("\n").map((line) => (BARE_LINK.test(line)
    ? `<a href="${escapeHtml(line)}" style="color:${COLORS.accentBright};text-decoration:underline;word-break:break-all;">${escapeHtml(line)}</a>`
    : escapeHtml(line)));
  return `<p style="margin:0 0 16px;font:16px/24px ${FONT};color:${COLORS.body};">${lines.join("<br>")}</p>`;
}

function renderLetter(content: LifecycleLetterContent): RenderedLifecycleEmail {
  const text = [
    ...content.paragraphs.flatMap((line) => [line, ""]),
    ...content.signature,
    "",
    content.footer,
    `Unsubscribe: ${content.unsubscribeUrl}`,
  ].join("\n");
  const body = [...content.paragraphs, content.signature.join("\n")].map(letterParagraph).join("\n");
  return {
    subject: content.subject,
    text,
    html: renderHtml({
      subject: content.subject,
      intro: content.preheader,
      body,
      footer: content.footer,
      unsubscribeUrl: content.unsubscribeUrl,
      homeUrl: content.homeUrl,
    }),
  };
}

export function renderLifecycleEmail(content: LifecycleEmailContent | LifecycleLetterContent): RenderedLifecycleEmail {
  return content.kind === "letter" ? renderLetter(content) : renderCard(content);
}

function renderCard(content: LifecycleEmailContent): RenderedLifecycleEmail {
  const body = [
    ...content.paragraphs.map((text) => paragraph(text)),
    content.facts?.length ? factsTable(content.facts) : "",
    content.bullets?.length ? bulletList(content.bullets) : "",
    `<div style="margin:8px 0 0;">${button(content.primary.label, content.primary.url, true)}</div>`,
    content.secondary
      ? `<p style="margin:16px 0 0;font:15px/22px ${FONT};"><a href="${escapeHtml(content.secondary.url)}" style="color:${COLORS.accentBright};text-decoration:underline;">${escapeHtml(content.secondary.label)}</a></p>`
      : "",
    content.note ? `<p style="margin:20px 0 0;font:13px/19px ${FONT};color:${COLORS.faint};">${escapeHtml(content.note)}</p>` : "",
    `<p style="margin:24px 0 0;font:15px/22px ${FONT};color:${COLORS.muted};">${escapeHtml(SIGNATURE)}</p>`,
  ].filter(Boolean).join("\n");
  const text = [
    content.heading,
    content.intro,
    "",
    ...content.paragraphs.flatMap((line) => [line, ""]),
    ...(content.facts?.length ? [...content.facts.map((fact) => `${fact.label}: ${fact.value}`), ""] : []),
    ...(content.bullets?.length ? [...content.bullets.map((bullet) => `* ${bullet}`), ""] : []),
    `${content.primary.label}: ${content.primary.url}`,
    ...(content.secondary ? [`${content.secondary.label}: ${content.secondary.url}`] : []),
    ...(content.note ? ["", content.note] : []),
    "",
    SIGNATURE,
    "",
    content.footer,
    `Unsubscribe: ${content.unsubscribeUrl}`,
  ].join("\n");
  return {
    subject: content.subject,
    text,
    html: renderHtml({
      subject: content.subject,
      heading: content.heading,
      intro: content.intro,
      body,
      footer: content.footer,
      unsubscribeUrl: content.unsubscribeUrl,
      homeUrl: content.homeUrl,
    }),
  };
}
