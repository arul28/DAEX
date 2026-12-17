/**
 * One lifecycle email's page and plain-text copy, drawn in the shared frame
 * (`emailFrame.ts`). Pure: everything it shows comes in. Copy rules for every
 * campaign: one headline, one line, at most three rows, one button; say DAEX,
 * no em dashes, and never say a Windows cloud computer is live.
 *
 * Two forms: the card (headline, button, rows) most campaigns use, and the
 * letter (`LifecycleLetterContent`) for a note from the founder.
 */

import { button, escapeHtml, paragraph, renderEmailPage, rows, smallPrint, textLink, type EmailAction, type EmailArt, type EmailRow } from "../emailFrame";

export type RenderedLifecycleEmail = { subject: string; text: string; html: string };

/** A short letter: paragraphs (a line that is only an https link becomes a link), an optional button, then the signature. */
export type LifecycleLetterContent = {
  kind: "letter";
  subject: string;
  /** The inbox preview line (hidden in the page). */
  preheader: string;
  paragraphs: string[];
  action?: EmailAction;
  /** A text link under the button. */
  secondary?: EmailAction;
  /** Paragraphs after the button. */
  closing?: string[];
  signature: string[];
  footer: string;
  unsubscribeUrl: string;
  homeUrl: string;
};

export type LifecycleEmailContent = {
  kind?: "card";
  subject: string;
  /** The inbox preview line; `line` when left out. */
  preheader?: string;
  heading: readonly [string, string];
  line?: string;
  /** The screen under the headline; without one the hero is a low band. */
  art?: EmailArt;
  rows?: EmailRow[];
  primary: EmailAction;
  /** A text link under the button (only with `art`). */
  secondary?: EmailAction;
  /** Small print under the rows. */
  note?: string;
  /** Why the person got it, before the unsubscribe link. */
  footer: string;
  unsubscribeUrl: string;
  /** The logo's link, with the campaign's UTM. */
  homeUrl: string;
};

const BARE_LINK = /^https:\/\/\S+$/;

/** A link's text: the address without its scheme and query. */
const linkText = (url: string): string => url.replace(/^https:\/\//, "").replace(/[?#].*$/, "").replace(/\/$/, "");

const letterParagraph = (text: string): string => paragraph(text.split("\n")
  .map((line) => (BARE_LINK.test(line) ? textLink(linkText(line), line) : escapeHtml(line)))
  .join("<br>"));

const actionText = (action: EmailAction): string => `${action.label}: ${action.url}`;

function renderLetter(content: LifecycleLetterContent): RenderedLifecycleEmail {
  const { subject, action, secondary, closing = [] } = content;
  const text = [
    ...content.paragraphs.flatMap((line) => [line, ""]),
    ...(action ? [actionText(action)] : []),
    ...(secondary ? [actionText(secondary)] : []),
    ...(action || secondary ? [""] : []),
    ...closing.flatMap((line) => [line, ""]),
    ...content.signature,
    "",
    content.footer,
    `Unsubscribe: ${content.unsubscribeUrl}`,
  ].join("\n");
  const body = [
    ...content.paragraphs.map(letterParagraph),
    action ? `<div style="padding:8px 0 24px;">${button(action, "left")}</div>` : "",
    secondary ? paragraph(textLink(secondary.label, secondary.url)) : "",
    ...closing.map(letterParagraph),
    letterParagraph(content.signature.join("\n")),
  ].filter(Boolean).join("\n");
  return {
    subject,
    text,
    html: renderEmailPage({
      subject,
      preheader: content.preheader,
      homeUrl: content.homeUrl,
      body,
      footer: content.footer,
      footerLink: { label: "Unsubscribe", url: content.unsubscribeUrl },
    }),
  };
}

export function renderLifecycleEmail(content: LifecycleEmailContent | LifecycleLetterContent): RenderedLifecycleEmail {
  return content.kind === "letter" ? renderLetter(content) : renderCard(content);
}

function renderCard(content: LifecycleEmailContent): RenderedLifecycleEmail {
  const { subject, heading, line, art, primary, secondary, note } = content;
  const items = content.rows ?? [];
  const text = [
    heading.join(" "),
    ...(line ? [line] : []),
    "",
    ...(items.length ? [...items.map((item) => `${item.title}: ${item.detail}`), ""] : []),
    actionText(primary),
    ...(secondary ? [actionText(secondary)] : []),
    "",
    ...(note ? [note, ""] : []),
    content.footer,
    `Unsubscribe: ${content.unsubscribeUrl}`,
  ].join("\n");
  return {
    subject,
    text,
    html: renderEmailPage({
      subject,
      preheader: content.preheader ?? line ?? heading.join(" "),
      homeUrl: content.homeUrl,
      art,
      heading,
      line,
      action: primary,
      secondary,
      body: [items.length ? rows(items) : "", note ? smallPrint(note) : ""].filter(Boolean).join("\n"),
      footer: content.footer,
      footerLink: { label: "Unsubscribe", url: content.unsubscribeUrl },
    }),
  };
}
