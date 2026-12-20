import {
  POST_ACTION_QUIET_WINDOW,
  POST_ACTION_SETTLE_TIMEOUT_MS,
  settleDomPage,
  type DomSettleOptions,
  type DomSettleResult,
} from "../cua/watch/domSettle";

// Shared by the two CDP surfaces. Keep all page code constant: no agent
// input is interpolated into either expression.
export const QUIET_WINDOW = POST_ACTION_QUIET_WINDOW;

type Evaluate = (source: string) => Promise<unknown>;

export { settleDomPage, type DomSettleOptions, type DomSettleResult };

// The host deadline also covers torn-down execution contexts and paused JS.
export async function settlePage(evaluate: Evaluate): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      evaluate(QUIET_WINDOW),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, POST_ACTION_SETTLE_TIMEOUT_MS + 50); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const PAGE_GUARD = `(() => {
  const dialogs = [];
  const popover = CSS.supports('selector(:popover-open)') ? ',:popover-open' : '';
  // Non-modal live regions ([role=alert], e.g. Next.js <next-route-announcer>,
  // validation banners, toasts) must not block actions as modal dialogs.
  const selector = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]' + popover;
  const roots = [document];
  for (const root of roots) {
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) roots.push(node.shadowRoot);
      if (!node.matches(selector) || !node.getClientRects().length || getComputedStyle(node).visibility === 'hidden') continue;
      dialogs.push([node.getAttribute('role') || node.tagName, node.id.slice(0,80),
        (node.getAttribute('aria-label') || node.innerText || '').trim().slice(0,160)]);
      if (dialogs.length > 16) return null;
    }
  }
  return JSON.stringify([performance.timeOrigin, location.href, dialogs]);
})()`;

/** Check again at dispatch, after routing, consent and tab wakeup. */
export async function pageGuard(input: object, evaluate: Evaluate, expected?: string): Promise<string | undefined> {
  if (!("batchGuard" in input)) return;
  const value = await evaluate(PAGE_GUARD);
  return validatePageGuardValue(input, value, expected);
}

/** Validate a `pageGuard` payload computed either standalone or coalesced into the DOM collector. */
export function validatePageGuardValue(input: object, value: unknown, expected?: string): string | undefined {
  if (!("batchGuard" in input)) return;
  if (typeof value !== "string" || value.length > 16_384) throw new Error("Batch page guard unavailable.");
  if ((expected != null && expected !== value) || (typeof input.batchGuard === "string" && input.batchGuard !== value)) {
    throw new Error("Batch page changed before dispatch.");
  }
  return value;
}
