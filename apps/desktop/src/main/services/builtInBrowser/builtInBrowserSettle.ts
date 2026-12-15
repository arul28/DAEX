// Shared by the two CDP surfaces. Keep all page code constant: no agent
// input is interpolated into either expression.
export const QUIET_WINDOW = `new Promise(resolve => {
  let quiet, frame, painted = false, elapsed = false;
  const finish = () => {
    observer.disconnect();
    clearTimeout(quiet);
    clearTimeout(deadline);
    cancelAnimationFrame(frame);
    resolve(true);
  };
  const arm = () => {
    clearTimeout(quiet);
    cancelAnimationFrame(frame);
    painted = elapsed = false;
    frame = requestAnimationFrame(() => { painted = true; if (elapsed) finish(); });
    quiet = setTimeout(() => { elapsed = true; if (painted || document.hidden) finish(); }, 40);
  };
  const observer = new MutationObserver(records => {
    if (records.some(record => {
      if (record.type !== 'attributes') return true;
      const node = record.target;
      if (node.matches('dialog,[role=dialog],[role=alert],[role=alertdialog],[aria-modal=true]')) return true;
      const box = node.getBoundingClientRect();
      return box.width > 32 || box.height > 32;
    })) arm();
  });
  const deadline = setTimeout(finish, 500);
  observer.observe(document, {subtree:true, attributes:true, childList:true, characterData:true});
  arm();
})`;

type Evaluate = (source: string) => Promise<unknown>;

// The host deadline also covers torn-down execution contexts and paused JS.
export async function settlePage(evaluate: Evaluate): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      evaluate(QUIET_WINDOW),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 550); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const PAGE_GUARD = `(() => {
  const dialogs = [];
  const popover = CSS.supports('selector(:popover-open)') ? ',:popover-open' : '';
  const selector = 'dialog[open],[role=dialog],[role=alert],[role=alertdialog],[aria-modal=true]' + popover;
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
  if (typeof value !== "string" || value.length > 16_384) throw new Error("Batch page guard unavailable.");
  if ((expected != null && expected !== value) || (typeof input.batchGuard === "string" && input.batchGuard !== value)) {
    throw new Error("Batch page changed before dispatch.");
  }
  return value;
}
