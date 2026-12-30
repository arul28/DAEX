/**
 * Captures the Cloud iPhone promo: real DAEX Tools pane and Cloud iPhone,
 * with the Moss plant-care demo on the live picture.
 *   node capture/promo/cloud-iphone.mjs
 */
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, pageTools, wait } from "../../../../apps/desktop/scripts/demo/cdp.mjs";
import { startSession, byLabel, byText } from "../lib.mjs";
import { PROMO_HIDE } from "./hide.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const mossFile = path.join(here, "cloud-iphone/moss.html");
const out = path.resolve(here, "../../public/promo/cloud-iphone");
const SESSION = "demo-chat-receipt";

const HIDE = [
  ...PROMO_HIDE,
  { text: "Draft #", up: "self" },
  { text: "Connections", up: "self" },
  { text: "credits", up: "self" },
  { text: "/min", up: "self" },
  { text: "Idle stop", up: "self" },
  { text: "Using", up: "self" },
  { text: "working for", up: "self" },
  { text: "ran <", up: "self" },
  { text: "^Working$", up: "row" },
];

const CSS = `
  .ade-project-sidebar { display: none !important; }
  [aria-label="Project tabs"] { display: none !important; }
  .ade-tool-tile-machine { display: none !important; }
  .ade-tool-tile-name { overflow: visible !important; text-overflow: clip !important; }
  [data-testid="cloud-iphone-status"] span.whitespace-nowrap { display: none !important; }
`;

async function renderMoss() {
  const html = await fs.readFile(mossFile);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(5192, "127.0.0.1", resolve));
  const chrome = await launchChrome({ width: 402, height: 874 });
  try {
    const { client } = chrome;
    const tools = pageTools(client);
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Emulation.setDeviceMetricsOverride", { width: 402, height: 874, deviceScaleFactor: 3, mobile: true });
    for (const screen of ["home", "fern", "refresh"]) {
      await client.send("Page.navigate", { url: `http://127.0.0.1:5192/moss?screen=${screen}` });
      await wait(400);
      const { data } = await client.send("Page.captureScreenshot", { format: "png" });
      await fs.writeFile(path.join(out, `moss-${screen}.png`), Buffer.from(data, "base64"));
    }
    void tools;
  } finally {
    await chrome.close();
  }
  return server;
}

async function dress(app) {
  await app.evaluate(`(() => {
    const phone = window.ade.cloudPhone;
    if (phone) {
      phone.view = async () => ({ url: window.__mossUrl || "http://127.0.0.1:5192/moss?screen=home", expiresAt: Date.now() + 3_600_000, control: true });
      phone.start = async () => ({});
      phone.record = async () => ({ failed: false, text: "", artifactId: null });
      phone.screenshot = async () => ({ artifactId: null });
    }
    const replace = (from, to) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if ((node.textContent || "").includes(from)) node.textContent = node.textContent.replaceAll(from, to);
      }
    };
    replace("Cache the receipt fetch", "Test Moss on the Cloud iPhone");
    replace("acme-shop", "moss");
    replace("ios-receipt", "moss");
    const scrub = () => {
      document.querySelectorAll('[data-testid="cloud-iphone-status"] span').forEach((el) => {
        if (/on for/.test(el.textContent || "")) el.style.display = "none";
      });
      document.querySelectorAll("div, span, p").forEach((el) => {
        const text = (el.textContent || "").replace(/\\s+/g, " ").trim();
        if (text === "Working" || text === "Wo rking") {
          const row = el.parentElement;
          if (row && (row.textContent || "").trim().length < 24) row.style.visibility = "hidden";
        }
      });
    };
    scrub();
    if (!window.__mossScrub) {
      window.__mossScrub = new MutationObserver(scrub);
      window.__mossScrub.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    const swaps = [
      ["The receipt screen re-fetches the order on every render. Cache it per order id and keep the iOS build green.", "Open Moss on the Cloud iPhone and tap through today's watering."],
      ["ReceiptView calls useOrder inside a render path that runs on every tick of the timer. Hoist the fetch and key it on the order id.", "Moss is an Expo app. Open the Cloud iPhone and check Fern's watering reminder."],
      ["Found it: ", ""],
      ["ReceiptView", "Moss"],
      ["refetches inside the timer's render. Moving the fetch into a cached hook keyed on the order id, then I'll build for the iPhone 17 simulator.", "is live on the Cloud iPhone. Tap Fern to check the watering reminder."],
    ];
    for (const [from, to] of swaps) replace(from, to);
  })()`);
}

async function emitStory(app) {
  await app.evaluate(`(() => {
    const emit = window.__adeMockEmitChatEvent;
    if (!emit) return;
    const turnId = "turn-moss-1";
    emit(${JSON.stringify(SESSION)}, { type: "user_message", text: "Open Moss on the Cloud iPhone and tap through today's watering.", turnId }, true);
    emit(${JSON.stringify(SESSION)}, { type: "text", text: "Moss is live on the Cloud iPhone. Tap Fern to check the watering reminder.", messageId: "moss-1", itemId: "moss-1", turnId }, true);
    emit(${JSON.stringify(SESSION)}, { type: "done", turnId, status: "completed" }, true);
  })()`);
}

async function captureWindow(width, height, tag) {
  const app = await startSession({ width, height, scale: 2 });
  const parts = {};
  try {
    await app.open({
      route: "/work",
      params: {
        laneId: "lane-ios-receipt",
        sessionId: SESSION,
        mockToolsPane: "cloud-phone",
        mockIosLive: 1,
        mockToolUse: "phone-free",
      },
      hide: HIDE,
      css: CSS,
      film: false,
      settleMs: 1800,
    });
    await dress(app);
    await wait(400);
    await dress(app);
    await app.screenshot(path.join(out, `${tag}-chat.png`));

    const tools = await app.need("tools", byLabel("Open Tools pane"));
    parts.toolsBtn = tools;
    await app.clickAt(tools.cx, tools.cy);
    await wait(900);
    await dress(app);
    await app.screenshot(path.join(out, `${tag}-tools.png`));
    const tile = await app.isoStill(byText("button", "^Apple Simulators$", { maxLen: 40 }), path.join(out, `${tag}-tile-name.png`), 18);
    parts.tileName = tile;
    const tileCard = await app.evaluate(`(() => {
      const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent || "").trim() === "Apple Simulators");
      const card = btn && btn.closest("[data-tool-id], .ade-tool-tile, div");
      const el = btn ? (btn.closest("div.group\\\\/card") || btn.parentElement?.parentElement || btn) : null;
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    })()`);
    parts.tile = tileCard;
    const apple = tileCard || (await app.need("apple", byText("button", "^Apple Simulators$", { maxLen: 40 })));
    await app.clickAt(apple.cx, apple.cy);
    await wait(2200);
    await dress(app);
    await app.evaluate(`window.__mossUrl = "http://127.0.0.1:5192/moss?screen=home"`);
    await wait(400);
    await app.screenshot(path.join(out, `${tag}-phone.png`));

    const pane = await app.rect(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`);
    parts.pane = pane;
    if (pane) {
      await dress(app);
      await app.isoStill(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`, path.join(out, `${tag}-pane.png`), 0);
    }
    const frame = await app.rect(`() => document.querySelector("[data-testid='cloud-iphone-flat']")`);
    parts.screen = frame;

    await app.evaluate(`(() => {
      window.__mossUrl = "http://127.0.0.1:5192/moss?screen=fern";
      const iframe = document.querySelector("[data-testid='cloud-iphone-flat'] iframe");
      if (iframe) iframe.src = window.__mossUrl;
    })()`);
    await wait(500);
    await app.screenshot(path.join(out, `${tag}-phone-fern.png`));
    if (pane) {
      await dress(app);
      await app.isoStill(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`, path.join(out, `${tag}-pane-fern.png`), 0);
    }

    const box = await app.need("composer", `() => [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().y > 400 && el.getBoundingClientRect().width > 200)`);
    parts.composer = box;
    const composerCard = await app.evaluate(`(() => {
      const area = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().y > 400 && el.getBoundingClientRect().width > 200);
      let card = area;
      while (card && card.getBoundingClientRect().height < 88) card = card.parentElement;
      if (!card) return null;
      const r = card.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    })()`);
    parts.composerCard = composerCard;
    await app.isoStill(`() => {
      const area = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().y > 400 && el.getBoundingClientRect().width > 200);
      let card = area;
      while (card && card.getBoundingClientRect().height < 88) card = card.parentElement;
      return card;
    }`, path.join(out, `${tag}-composer.png`), 8);
    await app.clickAt(box.cx, box.cy);
    const typed = "Move the watering reminder to 8am.";
    const marks = [8, 16, 24, typed.length];
    let shot = 0;
    for (let i = 1; i <= typed.length; i += 1) {
      await app.tools.typeChar(typed[i - 1]);
      await wait(12);
      if (i === marks[shot]) {
        await app.isoStill(`() => {
          const area = [...document.querySelectorAll("textarea")].find((el) => el.getBoundingClientRect().y > 400 && el.getBoundingClientRect().width > 200);
          let card = area;
          while (card && card.getBoundingClientRect().height < 88) card = card.parentElement;
          return card;
        }`, path.join(out, `${tag}-type-${shot}.png`), 8);
        shot += 1;
      }
    }
    await wait(200);
    await app.screenshot(path.join(out, `${tag}-typed.png`));

    await app.evaluate(`(() => {
      const emit = window.__adeMockEmitChatEvent;
      const turnId = "turn-moss-2";
      emit(${JSON.stringify(SESSION)}, { type: "user_message", text: "Move the watering reminder to 8am.", turnId }, true);
      emit(${JSON.stringify(SESSION)}, { type: "text", text: "Saved. Fast Refresh put 8:00 am on the Cloud iPhone.", messageId: "moss-2", itemId: "moss-2", turnId }, true);
      emit(${JSON.stringify(SESSION)}, { type: "done", turnId, status: "completed" }, true);
      window.__mossUrl = "http://127.0.0.1:5192/moss?screen=refresh";
      const iframe = document.querySelector("[data-testid='cloud-iphone-flat'] iframe");
      if (iframe) iframe.src = window.__mossUrl;
    })()`);
    await wait(600);
    await dress(app);
    await app.screenshot(path.join(out, `${tag}-refresh.png`));
    if (pane) {
      await dress(app);
      await app.isoStill(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`, path.join(out, `${tag}-pane-refresh.png`), 0);
    }
    return parts;
  } finally {
    await app.close();
  }
}

await fs.mkdir(out, { recursive: true });
const server = await renderMoss();
try {
  const wide = await captureWindow(1600, 1000, "wide");
  const square = await captureWindow(980, 1100, "square");
  await fs.writeFile(path.join(out, "parts.json"), JSON.stringify({ wide, square }, null, 2));
  console.log("cloud-iphone capture done", { wide, square });
} finally {
  server.close();
}
