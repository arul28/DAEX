/**
 * "A scout asks before it buys anything."
 *
 * The brain stamps `purchaseGuard` on each click and key press of a scout
 * (`purchaseQuestions.ts`). The browser or screen that would send the input
 * reads what the target is, and when it commits money it does not send the
 * input: it answers with `purchase`, and the brain asks the person on a card.
 *
 * It stops a scout's mistake. It is no wall against a page that names its buy
 * button "Next", or a program the scout writes itself.
 */

import { isLoopbackHost } from "./passwordFillTarget";

/** The argument the brain stamps. A caller's own copy is always dropped. */
export const PURCHASE_GUARD_PARAM = "purchaseGuard";

/** `approved`: the purchases the person said yes to, by key. */
export type PurchaseGuard = { approved: string[] };

/**
 * Marks the "Buy this?" card in its `providerMetadata`: only the person may
 * answer it (`isUserOnlyConsentCard`), and it waits after the scout's turn ends.
 */
export const PURCHASE_CARD_METADATA_KEY = "purchaseCard";

export type PurchaseStep = {
  /** The site, the button and the total: a total that changed is a new question. */
  key: string;
  label: string;
  /** The page's host, or the window's title on a screen. */
  where: string | null;
  total: string | null;
  /** Set when the input was sent because the person had said yes to this key. */
  approved?: boolean;
};

export function readPurchaseGuard(input: unknown): PurchaseGuard | null {
  const guard = input && typeof input === "object" ? (input as Record<string, unknown>)[PURCHASE_GUARD_PARAM] : null;
  if (!guard || typeof guard !== "object") return null;
  const approved = (guard as Record<string, unknown>).approved;
  return { approved: Array.isArray(approved) ? approved.filter((key): key is string => typeof key === "string") : [] };
}

export function readPurchaseStep(result: unknown): PurchaseStep | null {
  const step = result && typeof result === "object" ? (result as Record<string, unknown>).purchase : null;
  return step && typeof step === "object" && typeof (step as Record<string, unknown>).key === "string" ? step as PurchaseStep : null;
}

const MONEY = String.raw`(?:\p{Sc}\s?\d[\d.,]*|\d[\d.,]*\s?(?:\p{Sc}|(?:usd|eur|gbp|cad|aud|inr|jpy|chf)\b))`;
/** Words that commit money on their own. */
const BUYS = new RegExp([
  String.raw`\bbuy (?:it |this )?now\b`, String.raw`^buy$`, String.raw`\bbuy (?:with|for)\b`,
  String.raw`\b(?:place|submit|complete|confirm|finish|send) (?:and pay |(?:my|your|the|this) )?(?:order|purchase|payment|booking|reservation|donation|bid|transaction|transfer)\b`,
  String.raw`\border now\b`, String.raw`^purchase\b`, String.raw`\bpurchase now\b`,
  String.raw`^pay$`, String.raw`^pay (?:now|with|securely|in full|by|\p{Sc}|\d)`, String.raw`(?:\band\b|&|\+) pay\b`, String.raw`^donate now\b`,
  // "Send $20", "Upgrade to Pro - $20/month": the word starts the label. In a
  // listing's link it is part of a title ("The Book Thief $12.99"), a date
  // ("Order by 5pm") or a lowest price ("Rent from $900").
  String.raw`^\P{L}*(?:buy|pay|purchase|order|subscribe|donate|book|reserve|renew|upgrade|rent|send)\b(?! (?:by|before|within|in|of|from)\b)(?!.*\bfrom\s?${MONEY}).*${MONEY}`,
  // The usual buy buttons of German, French, Spanish, Portuguese, Italian, Dutch and Japanese shops.
  String.raw`\bjetzt (?:kaufen|bezahlen|bestellen)\b`, String.raw`\b(?:zahlungs|kosten)pflichtig\b`, String.raw`^acheter(?: maintenant)?$`,
  String.raw`\b(?:passer|confirmer|valider) (?:la|ma|votre|le) (?:commande|paiement)\b`, String.raw`\b(?:comprar|pagar|compra|paga) (?:ahora|agora|ya|ora)\b`,
  String.raw`\b(?:realizar|confirmar|finalizar) (?:el |la |o |a )?(?:pedido|compra|pago|pagamento)\b`, String.raw`\bacquista ora\b`,
  String.raw`\b(?:conferma|completa|invia) (?:il |l['’])?(?:ordine|acquisto|pagamento)\b`, String.raw`\bnu (?:kopen|betalen)\b`, String.raw`\bbestelling plaatsen\b`,
  "今すぐ買う", "注文を確定", "購入を確定", "購入する",
].join("|"), "iu");
/** Words that commit money only on a page that takes a payment. */
const BUYS_ON_PAYMENT_PAGE = /^(?:confirm|submit|finish|complete|subscribe|book|reserve|upgrade|renew|order|rent|agree|authorize|authorise|join|donate|place|check ?out|kaufen|bestellen|bezahlen|acheter|payer|commander|comprar|pagar|acquista|paga|ordina|kopen|betalen|afrekenen|start (?:my |your )?(?:free )?(?:trial|membership|subscription|plan))\b/iu;
/** A link that only shows or changes something, or goes to the next step. */
const ONLY_LOOKS = /\b(?:history|details|status|track|tracking|cancel|returns?|edit|change|view|learn|how to|guide|later|terms|policy|again|coupon|promo|gift card|add to|proceed to|continue to|go to|review)\b/iu;

const words = (value: string | null | undefined, max: number): string =>
  (value ?? "").normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim().slice(0, max);

/** Does a press on a control with this name commit money? */
function soundsLikePurchase(label: string, onPaymentPage: boolean): boolean {
  const name = words(label, 160);
  if (!name || ONLY_LOOKS.test(name)) return false;
  return BUYS.test(name) || (onPaymentPage && BUYS_ON_PAYMENT_PAGE.test(name));
}

/** Words on a page or in a window that takes a payment. */
const PAYMENT_WORDS = /\b(?:payment (?:method|information|details)|card number|name on card|security code|cvv|cvc|pay with|billing address|(?:card|visa|mastercard|amex) ending|ending in \d{4})\b/iu;
const TOTAL = new RegExp(String.raw`(?<![\p{L}-])(order total|grand total|total due|amount due|total to pay|estimated total|total)\b[^\d\p{Sc}]{0,40}(${MONEY})`, "giu");

export function takesPayment(text: string): boolean {
  return PAYMENT_WORDS.test(text);
}

/** The amount a page or window names as its total; the most exact name wins, then the last one. */
function totalIn(text: string): string | null {
  let best: { exact: boolean; amount: string } | null = null;
  for (const match of text.matchAll(TOTAL)) {
    const exact = match[1]!.toLowerCase() !== "total";
    if (!best || exact || !best.exact) best = { exact, amount: words(match[2], 40).replace(/[.,]$/, "") };
  }
  return best?.amount ?? null;
}

/** The purchase a press on `label` makes, or null. */
export function purchaseStepFor(input: {
  /** Every name the control has: one that sounds like a purchase is enough. */
  labels: Array<string | null | undefined>;
  where: string | null;
  /** The text around it: the page, or the window's elements. */
  text: string;
  /** The page has card fields or a payment provider's frame. */
  paymentFields?: boolean;
}): PurchaseStep | null {
  const paying = input.paymentFields === true || takesPayment(input.text);
  const label = input.labels.map((name) => words(name, 160)).find((name) => soundsLikePurchase(name, paying));
  if (!label) return null;
  const where = words(input.where, 120) || null;
  const total = totalIn(input.text);
  return { key: [where ?? "", label.toLowerCase(), total ?? ""].join("|"), label: label.slice(0, 80), where, total };
}

/** The keys that press a button or send a form. */
export function keyMayBuy(key: string): boolean {
  return /^(?:enter|return|numpadenter|space|spacebar| )$/i.test(key.trim() || key);
}

/**
 * Reads, in the page, what a click at a viewport point or a key press would
 * press. Null point: the control with the keyboard, or its form's own button.
 */
export function purchaseProbeExpression(point: { x: number; y: number } | null, key: string | null): string {
  return `(() => {
    const point = ${JSON.stringify(point)};
    const space = ${JSON.stringify(key != null && /^(?:space|spacebar| )$/i.test(key))};
    const name = (el) => {
      if (!el) return "";
      const by = (el.getAttribute("aria-labelledby") || "").split(/\\s+/).map((id) => id && el.ownerDocument.getElementById(id)?.textContent || "").join(" ").trim();
      const input = el.tagName === "INPUT" && /^(?:submit|button|image|reset)$/i.test(el.type) ? el.value || el.alt || "" : "";
      const image = el.querySelector && el.querySelector("img[alt], svg title");
      return String(el.getAttribute("aria-label") || by || input || el.innerText || el.textContent || (image && (image.alt || image.textContent)) || el.title || "").slice(0, 400);
    };
    const inner = (doc, x, y) => {
      let el = doc.elementFromPoint(x, y);
      for (let i = 0; el && i < 20; i += 1) {
        if (el.shadowRoot) { const deep = el.shadowRoot.elementFromPoint(x, y); if (!deep || deep === el) break; el = deep; continue; }
        if (/^I?FRAME$/.test(el.tagName)) {
          let child = null;
          try { child = el.contentDocument; } catch { child = null; }
          if (!child) break;
          const r = el.getBoundingClientRect();
          x -= r.left + el.clientLeft; y -= r.top + el.clientTop;
          const deep = child.elementFromPoint(x, y);
          if (!deep) break;
          el = deep; continue;
        }
        break;
      }
      return el;
    };
    const control = (el) => {
      for (let node = el; node; node = node.parentElement || (node.getRootNode && node.getRootNode().host) || null) {
        if (node.matches && node.matches('button, a[href], input, select, textarea, summary, label, [role="button"], [role="link"], [role="menuitem"]')) return node;
      }
      return el;
    };
    // A frame from another site: the caller reads what is pressed inside it.
    const foreign = (el) => { try { return /^I?FRAME$/.test(el.tagName) && !el.contentDocument; } catch { return true; } };
    const presses = (el) => el.matches('button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], input[type="submit"], input[type="button"], input[type="image"]');
    let el = null;
    if (point) {
      el = inner(document, point.x, point.y);
      if (el && !foreign(el)) el = control(el);
      if (el && el.tagName === "LABEL") el = el.control || el;
      if (el && /^(?:INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !presses(el)) el = null;
    } else {
      let active = document.activeElement;
      for (let i = 0; active && i < 20; i += 1) {
        let child = null;
        try { child = /^I?FRAME$/.test(active.tagName) ? active.contentDocument : active.shadowRoot; } catch { child = null; }
        if (!child || !child.activeElement) break;
        active = child.activeElement;
      }
      if (active && active !== active.ownerDocument.body) {
        if (presses(active) || foreign(active)) el = active;
        else if (!space && active.tagName === "INPUT" && active.form) {
          el = Array.from(active.form.elements).find((item) => /^(?:submit|image)$/i.test(item.type) && !item.disabled) || null;
        }
      }
    }
    if (!el) return null;
    const fields = document.querySelector('input[autocomplete^="cc-"], input[name*="cardnumber" i], input[name*="card_number" i], iframe[src*="js.stripe.com/v3/elements"], iframe[src*="braintreegateway"], iframe[src*="adyen"], iframe[title*="card number" i], iframe[title*="payment input" i]');
    return {
      label: foreign(el) ? "" : name(el),
      frame: foreign(el),
      host: location.host,
      paymentFields: Boolean(fields),
      text: String(document.body ? document.body.innerText : "").slice(0, 120000),
    };
  })()`;
}

const probeAnswer = (probe: unknown): Record<string, unknown> | null =>
  (probe && typeof probe === "object" ? probe as Record<string, unknown> : null);

/** Did the probe stop at a frame from another site (an embedded payment form)? */
export function probeStoppedAtFrame(probe: unknown): boolean {
  return probeAnswer(probe)?.frame === true;
}

/** `purchaseProbeExpression`'s answer as a purchase, or null. `frameProbe`: the same question asked inside that frame. */
export function purchaseStepOfProbe(probe: unknown, elementLabel: string | null | undefined, frameProbe?: unknown): PurchaseStep | null {
  const page = probeAnswer(probe);
  const frame = probeAnswer(frameProbe);
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (isLoopbackHost(text(page?.host).replace(/:\d+$/, ""))) return null;
  return purchaseStepFor({
    labels: [elementLabel, text(page?.label), text(frame?.label)],
    where: text(page?.host) || null,
    // The frame's text first: the page's own total is the last one read.
    text: [text(frame?.text), text(page?.text)].filter(Boolean).join("\n"),
    paymentFields: page?.paymentFields === true || frame?.paymentFields === true,
  });
}

/** Stops the input right before it is sent. */
class PurchaseNeedsYes extends Error {
  readonly purchase: PurchaseStep;

  constructor(purchase: PurchaseStep) {
    super(`This buys something: ${purchase.label}`);
    this.purchase = purchase;
  }
}

/** Called right before the input is sent, with a way to find what it would buy. */
export type PurchaseCheck = (find: () => PurchaseStep | null | Promise<PurchaseStep | null>) => Promise<void>;

/**
 * Runs one press under the brain's guard. Without a guard the check does
 * nothing and reads nothing. A purchase nobody said yes to is not sent: the
 * answer holds only `purchase`, which the brain turns into a question.
 */
export async function withPurchaseGuard<R extends object>(input: unknown, run: (check: PurchaseCheck) => Promise<R>): Promise<R> {
  const guard = readPurchaseGuard(input);
  if (!guard) return await run(async () => {});
  let sent: PurchaseStep | null = null;
  try {
    const result = await run(async (find) => {
      const step = await find();
      if (!step) return;
      if (!guard.approved.includes(step.key)) throw new PurchaseNeedsYes(step);
      sent = { ...step, approved: true };
    });
    return sent ? { ...result, purchase: sent } : result;
  } catch (error) {
    if (error instanceof PurchaseNeedsYes) return { ok: true, purchase: error.purchase } as unknown as R;
    throw error;
  }
}
