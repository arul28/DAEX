// The Linear pane and the new-issue form, click to paint, against a fake Linear.
//   1. cd apps/ade-cli && npx tsx ../../scripts/perf/ui/linear-fake-brain.mts
//   2. cd apps/desktop && npx vite --port 5899 --strictPort --host 127.0.0.1
//   3. headless Chrome with --remote-debugging-port=9377 --window-size=1600,1000
//   4. node scripts/perf/ui/linear-pane.mjs [--runs 5] [--lag 0] [--hover 0]
// `--lag` adds that many ms to every brain call (a machine on a far link).
// Each run is a fresh page and a fresh brain. The modules load before the first
// click, so dev-server transforms are not in the numbers.
import { connect } from "./cdp-client.mjs";

const flag = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const runs = Number(flag("--runs", "5"));
if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs needs a whole number of 1 or more, not ${flag("--runs", "")}`);
const lag = Number(flag("--lag", "0"));
const app = flag("--app", "http://127.0.0.1:5899/");
const brain = Number(flag("--brain-port", "4599"));
const cdp = flag("--cdp", "http://127.0.0.1:9377");

const target = (await (await fetch(`${cdp}/json`)).json()).find((entry) => entry.type === "page");
const client = await connect(target.webSocketDebuggerUrl);
await client.send("Page.enable");

async function evaluate(fn, ...args) {
  const answer = await client.send("Runtime.evaluate", {
    expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
  });
  if (answer.exceptionDetails) throw new Error(answer.exceptionDetails.exception?.description ?? "page error");
  return answer.result.value;
}

/** Runs before the app's own scripts: a first launch, and the browser mock's Linear calls go to the fake brain instead. */
function install(brainPort, lagMs, hoverMs) {
  let calls = 0;
  // Nothing remembered from an earlier run: drafts, filters, open issue tabs.
  if (location.protocol.startsWith("http")) localStorage.clear();
  const call = async (action, ...args) => {
    if (lagMs) await new Promise((resolve) => setTimeout(resolve, lagMs));
    calls += 1;
    const response = await fetch(`http://127.0.0.1:${brainPort + (calls % 6)}`, { method: "POST", body: JSON.stringify({ action, args }) });
    const { result, error } = await response.json();
    if (error) throw new Error(error);
    return result;
  };
  window.__linearBenchCall = call;
  window.__linearBenchHover = hoverMs;
  let ade;
  Object.defineProperty(window, "ade", {
    configurable: true,
    get: () => ade,
    set: (value) => {
      ade = value;
      Object.assign(ade.cto, {
        getLinearConnectionStatus: () => call("getConnectionStatus"),
        getLinearQuickView: () => call("getQuickView"),
        getLinearIssuePickerData: () => call("getIssuePickerData"),
        searchLinearIssues: (args) => call("searchIssues", args),
        countLinearIssues: (args) => call("countIssues", args),
        getLinearCustomViews: () => call("listCustomViews"),
        getLinearViewPreferences: (args) => call("getViewPreferences", args),
        getLinearRailData: (args) => call("getRailData", args),
        getLinearInbox: (args) => call("listNotifications", args),
        getLinearIssue: ({ issueId }) => call("fetchIssueById", issueId),
        getLinearIssueComments: ({ issueId }) => call("fetchIssueComments", issueId),
        getLinearIssueCreateOptions: ({ teamKey }) => call("getIssueCreateOptions", teamKey),
        createLinearIssue: (args) => call("createIssue", args),
      });
    },
  });
}

/** Runs in the page: takes the timings. */
async function scenario() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const call = window.__linearBenchCall;
  /** Click (or any act) to the first painted frame where `done()` holds. */
  const until = async (act, done, limit = 15000) => {
    const start = performance.now();
    act();
    while (!done()) {
      if (performance.now() - start > limit) return null;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return Math.round(performance.now() - start);
  };
  const $ = (selector) => document.querySelector(selector);
  const byText = (selector, text) => [...document.querySelectorAll(selector)].find((node) => node.textContent.trim().startsWith(text));
  const waitFor = async (done) => { if (await until(() => undefined, done, 40000) === null) throw new Error(`timed out: ${done}`); };

  await waitFor(() => window.ade?.cto && ($('[aria-label="Linear quick view"]') || byText("button", "Skip setup")));
  byText("button", "Skip setup")?.click();
  await waitFor(() => $('[aria-label="Linear quick view"]'));
  await call("reset");
  await Promise.all([
    "/components/app/LinearPaneModal.tsx", "/components/app/LinearIssueBrowser.tsx", "/components/app/LinearIssueDetailPane.tsx",
    "/components/issues/IssueCreateDialog.tsx", "/components/issues/IssueViewer.tsx", "/components/issues/IssueSheetHost.tsx",
  ].map((path) => import(path)));
  const { requestIssueCreate } = await import("/lib/issueCreateRequests.ts");
  await sleep(500);

  const out = {};
  const rows = () => document.querySelectorAll("[data-linear-issue-row]").length;
  const type = (element, value) => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const teamChip = () => byText('[data-testid="issue-create"] button, [role="dialog"] button', "ADE");
  const dialogTitle = () => $('[aria-label="Issue title"]');

  // The form first, as from a chat: nothing about Linear is read yet.
  out.newIssueFormReady = await until(() => requestIssueCreate({ provider: "linear" }), () => dialogTitle() && teamChip());
  await sleep(1200);
  type(dialogTitle(), "Zebra quartz");
  await sleep(1200);
  const createButton = () => byText("button", "Create issue");
  // The issue itself on screen (its title as a heading in the viewer), not the toast.
  out.createToIssueShown = await until(() => createButton().click(), () => !dialogTitle()
    && [...document.querySelectorAll("button, h1, h2, [role=heading], textarea, p, div")].some((node) => node.childElementCount === 0
      && node.textContent.trim() === "Zebra quartz" && !node.closest("[data-sonner-toast], .ade-toast, [role=status], [role=alert]")
      && parseFloat(getComputedStyle(node).fontSize) >= 15));
  await sleep(800);
  for (const close of document.querySelectorAll('[role="dialog"] [aria-label^="Close"]')) close.click();
  await sleep(500);

  const opener = $('[aria-label="Linear quick view"]');
  const before = (await call("sent")).length;
  // `--hover`: the pointer rests on the button this long before the click.
  if (window.__linearBenchHover) {
    opener.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    await sleep(window.__linearBenchHover);
  }
  out.paneFirstRows = await until(() => opener.click(), () => rows() > 0);
  await sleep(2500);
  const ops = (await call("sent")).slice(before).map((entry) => entry.op);
  out.paneRequests = ops.length;
  out.paneListReads = ops.filter((op) => op.startsWith("SearchIssues")).length;

  const listKey = () => $('[data-linear-pane="issues"]')?.innerText.split("\n")[0];
  const shown = listKey();
  out.tabSwitch = await until(() => byText('[role="tab"]', "Backlog").click(), () => rows() > 0 && listKey() !== shown && listKey().startsWith("Backlog"));
  await sleep(1500);
  const row = () => document.querySelectorAll("[data-linear-issue-row]")[4];
  const title = row().textContent.match(/Bench issue \d+/)[0];
  out.openIssue = await until(() => row().click(), () => [...document.querySelectorAll("aside")].some((node) => node.textContent.includes(title)));
  await sleep(500);

  $('[aria-label="Close Linear"], [title^="Close Linear"]').click();
  await waitFor(() => rows() === 0);
  out.paneReopen = await until(() => opener.click(), () => rows() > 0);
  await sleep(800);

  await until(() => byText("button", "New").click(), () => dialogTitle() && teamChip());
  await sleep(1000);
  type(dialogTitle(), "Yellow quince");
  await sleep(800);
  out.paneCreate = await until(() => createButton().click(), () => !dialogTitle());
  return out;
}

await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${install})(...${JSON.stringify([brain, lag, Number(flag("--hover", "0"))])})` });

/** A fresh page again: the pane first, then its "New", as a person who browses and then files an issue. */
async function paneThenNew() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const find = (selector, text) => [...document.querySelectorAll(selector)].find((node) => node.textContent.trim().startsWith(text));
  const until = async (done, limit = 40000) => {
    const start = performance.now();
    while (!done()) {
      if (performance.now() - start > limit) throw new Error(`timed out: ${done}`);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  };
  await until(() => document.querySelector('[aria-label="Linear quick view"]') || find("button", "Skip setup"));
  find("button", "Skip setup")?.click();
  await until(() => document.querySelector('[aria-label="Linear quick view"]'));
  await Promise.all([import("/components/app/LinearIssueBrowser.tsx"), import("/components/issues/IssueCreateDialog.tsx")]);
  document.querySelector('[aria-label="Linear quick view"]').click();
  await until(() => document.querySelector("[data-linear-issue-row]"));
  await sleep(1500);
  const start = performance.now();
  find("button", "New").click();
  await until(() => document.querySelector('[aria-label="Issue title"]') && find('[data-testid="issue-create"] button, [role="dialog"] button', "ADE"));
  return Math.round(performance.now() - start);
}

const results = [];
for (let run = 0; run <= runs; run += 1) {
  await client.send("Page.navigate", { url: "about:blank" });
  await client.send("Page.navigate", { url: app });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const result = await evaluate(scenario);
  await client.send("Page.navigate", { url: "about:blank" });
  await client.send("Page.navigate", { url: app });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  result.browseThenNewFormReady = await evaluate(paneThenNew);
  // A measured step that timed out fails the run instead of dropping out of the medians.
  const missed = Object.entries(result).filter(([, value]) => value === null).map(([key]) => key);
  if (missed.length > 0) throw new Error(`run ${run}: timed out on ${missed.join(", ")}`);
  // Run 0 warms the dev server and the JIT; it does not count.
  if (run > 0) results.push(result);
  console.error(run, JSON.stringify(result));
}
const median = (values) => {
  const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};
console.log(JSON.stringify(Object.fromEntries(Object.keys(results[0]).map((key) => [key, median(results.map((entry) => entry[key]))])), null, 1));
client.close();
