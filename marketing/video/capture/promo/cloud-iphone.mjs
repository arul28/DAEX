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

const chatFinder = (minW = 280) => `() => {
  const pane = document.querySelector("[data-testid='cloud-iphone-panel']");
  const roots = [...document.querySelectorAll("[data-chat-appearance-root]")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.height > 360 && r.width > ${minW} && (!pane || !el.contains(pane));
  });
  roots.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
  return roots[0] || null;
}`;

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
  .ade-tool-tile-name { white-space: nowrap !important; }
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
    for (const screen of ["home", "fern", "refresh", "fern-refresh"]) {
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
    window.ade = window.ade || {};
    const phone = window.ade.cloudPhone || (window.ade.cloudPhone = {});
    phone.view = async () => ({ url: window.__mossUrl || "http://127.0.0.1:5192/moss?screen=home", expiresAt: Date.now() + 3_600_000, control: true });
    phone.start = async () => ({});
    phone.record = async () => ({ failed: false, text: "", artifactId: null });
    phone.screenshot = async () => ({ artifactId: null });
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
        if (text.replace(/\s+/g, "") === "Working") {
          let row = el;
          for (let i = 0; i < 4 && row; i += 1) {
            if (row.getBoundingClientRect().height > 0 && row.getBoundingClientRect().height < 56) {
              row.style.display = "none";
              break;
            }
            row = row.parentElement;
          }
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

/** Walk up from the textarea until the glass card that holds the send buttons. */
const composerCardFrom = (minW) => `(() => {
  const area = [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > ${minW} && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
  let card = area;
  while (card && card.parentElement && !(card.querySelector("button") && card.getBoundingClientRect().height >= 80 && card.getBoundingClientRect().width > ${minW})) card = card.parentElement;
  return card;
})()`;

/** Narrow chat and composer cutouts so body type stays at least 28px when scaled onto the card. */
async function captureReadable(width = 480, prefix = "square", chatWidth = 0) {
  const app = await startSession({ width: chatWidth ? 800 : width, height: 1100, scale: 2 });
  const parts = {};
  const finder = chatFinder(chatWidth ? 160 : Math.min(280, width - 40));
  const minComposer = chatWidth ? 120 : Math.min(160, width - 80);
  const composerW = chatWidth ? 420 : 0;
  const composerFont = chatWidth ? 32 : 28;
  const narrowCss = `
        ${chatWidth ? `
        [data-chat-appearance-root][class*="min-w-"] {
          width: ${chatWidth}px !important;
          max-width: ${chatWidth}px !important;
          min-width: 0 !important;
          flex: 0 0 ${chatWidth}px !important;
        }` : ""}
        ${composerW ? `
        section.relative.flex.w-full.max-w-full {
          width: ${composerW}px !important;
          max-width: ${composerW}px !important;
          overflow: visible !important;
        }` : ""}
        section.relative.flex.w-full.max-w-full textarea {
          font-size: ${composerFont}px !important;
          line-height: 1.28 !important;
        }
        [data-chat-appearance-root] {
          --chat-font-size: 18px !important;
        }
        [data-chat-appearance-root] .whitespace-pre-wrap,
        [data-chat-appearance-root] p {
          font-size: 18px !important;
          line-height: 1.42 !important;
        }
      `;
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
      css: `${CSS}
        [data-testid="cloud-iphone-panel"] { display: none !important; }
        ${narrowCss}
      `,
      film: false,
      settleMs: 1800,
    });
    await dress(app);
    await wait(500);
    await dress(app);
    await app.isoStill(finder, path.join(out, `${prefix}-chat-live.png`), 0);
    await app.isoStill(finder, path.join(out, `${prefix}-chat-fern.png`), 0);
    parts.chat = await app.rect(finder);
    if (!parts.chat || parts.chat.w > (chatWidth ? chatWidth + 40 : width + 8)) throw new Error(`readable chat width ${parts.chat && parts.chat.w}`);
    const box = await app.need("composer", `() => [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > ${minComposer} && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0]`);
    parts.composer = box;
    parts.composerCard = await app.evaluate(`(() => {
      const card = ${composerCardFrom(minComposer)};
      if (!card) return null;
      const r = card.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    })()`);
    const cardFinder = `() => ${composerCardFrom(minComposer)}`;
    await app.isoStill(cardFinder, path.join(out, `${prefix}-composer.png`), 8);
    await app.clickAt(box.cx, box.cy);
    await app.evaluate(`(() => {
      const area = [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > ${minComposer} && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
      if (area) area.focus();
    })()`);
    const typed = "Move the watering reminder to 8am.";
    const marks = [8, 16, 24, typed.length];
    let shot = 0;
    for (let i = 1; i <= typed.length; i += 1) {
      await app.tools.typeChar(typed[i - 1]);
      await wait(12);
      if (i === marks[shot]) {
        await app.isoStill(cardFinder, path.join(out, `${prefix}-type-${shot}.png`), 8);
        const typedCard = await app.evaluate(`(() => {
          const card = ${composerCardFrom(minComposer)};
          return card ? card.getBoundingClientRect().height : null;
        })()`);
        parts.typeH = parts.typeH || [];
        parts.typeH[shot] = typedCard;
        const typedW = await app.evaluate(`(() => {
          const card = ${composerCardFrom(minComposer)};
          return card ? card.getBoundingClientRect().width : null;
        })()`);
        parts.typeW = parts.typeW || [];
        parts.typeW[shot] = typedW;
        await app.isoStill(finder, path.join(out, `${prefix}-chat-type-${shot}.png`), 0);
        await app.clickAt(box.cx, box.cy);
        await app.evaluate(`(() => {
          const area = [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > ${minComposer} && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
          if (!area) return;
          area.focus();
          const end = area.value.length;
          area.setSelectionRange(end, end);
        })()`);
        shot += 1;
      }
    }
    const typedValue = await app.evaluate(`(() => {
      const area = [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > ${minComposer} && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
      return area ? area.value : "";
    })()`);
    if (typedValue !== typed) throw new Error(`readable composer typed "${typedValue}"`);
    await app.evaluate(`(() => {
      const emit = window.__adeMockEmitChatEvent;
      const turnId = "turn-moss-2";
      emit(${JSON.stringify(SESSION)}, { type: "user_message", text: "Move the watering reminder to 8am.", turnId }, true);
    })()`);
    await wait(400);
    await dress(app);
    await app.isoStill(finder, path.join(out, `${prefix}-chat-sent.png`), 0);
    await app.evaluate(`(() => {
      const emit = window.__adeMockEmitChatEvent;
      const turnId = "turn-moss-2";
      emit(${JSON.stringify(SESSION)}, { type: "text", text: "Saved. Fast Refresh put 8:00 am on the Cloud iPhone.", messageId: "moss-2", itemId: "moss-2", turnId }, true);
      emit(${JSON.stringify(SESSION)}, { type: "done", turnId, status: "completed" }, true);
    })()`);
    await wait(500);
    await dress(app);
    await app.isoStill(finder, path.join(out, `${prefix}-chat-refresh.png`), 0);
    return parts;
  } finally {
    await app.close();
  }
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
    const toolsPane = await app.rect(`() => document.querySelector("[data-work-tools-pane]")`);
    parts.toolsPane = toolsPane;
    if (!toolsPane) throw new Error("tools pane missing");
    await app.isoStill(`() => document.querySelector("[data-work-tools-pane]")`, path.join(out, `${tag}-tools-pane.png`), 0);
    const tile = await app.isoStill(byText("button", "^Apple Simulators$", { maxLen: 40 }), path.join(out, `${tag}-tile-name.png`), 18);
    parts.tileName = tile;
    const tileCard = await app.evaluate(`(() => {
      const pane = document.querySelector("[data-work-tools-pane]");
      const el = [...document.querySelectorAll(".ade-tool-tile")].find((node) => (node.textContent || "").includes("Apple Simulators"));
      if (!pane || !el) return null;
      const p = pane.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return { x: r.x - p.x, y: r.y - p.y, w: r.width, h: r.height, cx: r.x - p.x + r.width / 2, cy: r.y - p.y + r.height / 2, absX: r.x + r.width / 2, absY: r.y + r.height / 2 };
    })()`);
    parts.tile = tileCard;
    if (!tileCard) throw new Error("Apple Simulators tile missing");
    await dress(app);
    await app.clickAt(tileCard.absX, tileCard.absY);
    await wait(2200);
    await dress(app);
    await app.evaluate(`window.__mossUrl = "http://127.0.0.1:5192/moss?screen=home"`);
    await wait(400);
    await app.screenshot(path.join(out, `${tag}-phone.png`));

    const pane = await app.rect(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`);
    parts.pane = pane;
    if (!pane) throw new Error("cloud iPhone pane missing");
    await dress(app);
    await app.isoStill(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`, path.join(out, `${tag}-pane.png`), 0);
    await app.isoStill(chatFinder(), path.join(out, `${tag}-chat-live.png`), 0);
    parts.chat = await app.rect(chatFinder());
    const frame = await app.rect(`() => document.querySelector("[data-testid='cloud-iphone-flat']")`);
    parts.screen = frame && pane ? { x: frame.x - pane.x, y: frame.y - pane.y, w: frame.w, h: frame.h, cx: frame.cx - pane.x, cy: frame.cy - pane.y } : frame;
    parts.fernTap = parts.screen ? { x: parts.screen.x + parts.screen.w * 0.5, y: parts.screen.y + parts.screen.h * 0.34 } : null;

    await app.evaluate(`(() => {
      window.__mossUrl = "http://127.0.0.1:5192/moss?screen=fern";
      const iframe = document.querySelector("[data-testid='cloud-iphone-flat'] iframe");
      if (iframe) iframe.src = window.__mossUrl;
    })()`);
    await wait(500);
    await app.screenshot(path.join(out, `${tag}-phone-fern.png`));
    await dress(app);
    await app.isoStill(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`, path.join(out, `${tag}-pane-fern.png`), 0);
    await app.isoStill(chatFinder(), path.join(out, `${tag}-chat-fern.png`), 0);
    parts.reminder = await app.evaluate(`(() => {
      const pane = document.querySelector("[data-testid='cloud-iphone-panel']");
      const iframe = document.querySelector("[data-testid='cloud-iphone-flat'] iframe");
      const doc = iframe && iframe.contentDocument;
      const line = doc && doc.getElementById("fern-reminder");
      if (!pane || !iframe || !line) return null;
      const p = pane.getBoundingClientRect();
      const f = iframe.getBoundingClientRect();
      const r = line.getBoundingClientRect();
      const sx = f.width / iframe.clientWidth;
      const sy = f.height / iframe.clientHeight;
      return { x: f.x - p.x + r.x * sx, y: f.y - p.y + r.y * sy, w: r.width * sx, h: r.height * sy };
    })()`);

    const box = await app.need("composer", `() => [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > 200 && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0]`);
    parts.composer = box;
    const composerCard = await app.evaluate(`(() => {
      const card = ${composerCardFrom(200)};
      if (!card) return null;
      const r = card.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    })()`);
    parts.composerCard = composerCard;
    await app.isoStill(`() => ${composerCardFrom(200)}`, path.join(out, `${tag}-composer.png`), 8);
    await app.isoStill(chatFinder(), path.join(out, `${tag}-chat-composer.png`), 0);
    await app.clickAt(box.cx, box.cy);
    const typed = "Move the watering reminder to 8am.";
    const marks = [8, 16, 24, typed.length];
    let shot = 0;
    for (let i = 1; i <= typed.length; i += 1) {
      await app.tools.typeChar(typed[i - 1]);
      await wait(12);
      if (i === marks[shot]) {
        await app.isoStill(`() => ${composerCardFrom(200)}`, path.join(out, `${tag}-type-${shot}.png`), 8);
        await app.isoStill(chatFinder(), path.join(out, `${tag}-chat-type-${shot}.png`), 0);
        await app.clickAt(box.cx, box.cy);
        await app.evaluate(`(() => {
          const area = [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > 200 && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
          if (!area) return;
          area.focus();
          const end = area.value.length;
          area.setSelectionRange(end, end);
        })()`);
        shot += 1;
      }
    }
    await wait(200);
    const typedValue = await app.evaluate(`(() => {
      const area = [...document.querySelectorAll("textarea")].filter((el) => el.getBoundingClientRect().width > 200 && /Steer/.test(el.placeholder || "")).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y)[0];
      return area ? area.value : "";
    })()`);
    if (typedValue !== typed) throw new Error(`${tag} composer typed "${typedValue}"`);
    await app.screenshot(path.join(out, `${tag}-typed.png`));

    await app.evaluate(`(() => {
      const emit = window.__adeMockEmitChatEvent;
      const turnId = "turn-moss-2";
      emit(${JSON.stringify(SESSION)}, { type: "user_message", text: "Move the watering reminder to 8am.", turnId }, true);
    })()`);
    await wait(400);
    await dress(app);
    await app.isoStill(chatFinder(), path.join(out, `${tag}-chat-sent.png`), 0);

    await app.evaluate(`(() => {
      const emit = window.__adeMockEmitChatEvent;
      const turnId = "turn-moss-2";
      emit(${JSON.stringify(SESSION)}, { type: "text", text: "Saved. Fast Refresh put 8:00 am on the Cloud iPhone.", messageId: "moss-2", itemId: "moss-2", turnId }, true);
      emit(${JSON.stringify(SESSION)}, { type: "done", turnId, status: "completed" }, true);
      window.__mossUrl = "http://127.0.0.1:5192/moss?screen=fern-refresh";
      const iframe = document.querySelector("[data-testid='cloud-iphone-flat'] iframe");
      if (iframe) iframe.src = window.__mossUrl;
    })()`);
    await wait(600);
    await dress(app);
    await app.screenshot(path.join(out, `${tag}-refresh.png`));
    await dress(app);
    await app.isoStill(`() => document.querySelector("[data-testid='cloud-iphone-panel']")`, path.join(out, `${tag}-pane-refresh.png`), 0);
    await app.isoStill(chatFinder(), path.join(out, `${tag}-chat-refresh.png`), 0);
    parts.reminderAfter = await app.evaluate(`(() => {
      const pane = document.querySelector("[data-testid='cloud-iphone-panel']");
      const iframe = document.querySelector("[data-testid='cloud-iphone-flat'] iframe");
      const doc = iframe && iframe.contentDocument;
      const line = doc && doc.getElementById("fern-reminder");
      if (!pane || !iframe || !line) return null;
      const p = pane.getBoundingClientRect();
      const f = iframe.getBoundingClientRect();
      const r = line.getBoundingClientRect();
      const sx = f.width / iframe.clientWidth;
      const sy = f.height / iframe.clientHeight;
      return { x: f.x - p.x + r.x * sx, y: f.y - p.y + r.y * sy, w: r.width * sx, h: r.height * sy, text: line.textContent };
    })()`);
    return parts;
  } finally {
    await app.close();
  }
}

await fs.mkdir(out, { recursive: true });
const server = await renderMoss();
try {
  const onlyRead = process.env.ONLY_READ === "1";
  const prev = onlyRead ? JSON.parse(await fs.readFile(path.join(out, "parts.json"), "utf8")) : null;
  const wide = onlyRead ? prev.wide : await captureWindow(1600, 1000, "wide");
  const square = onlyRead ? prev.square : await captureWindow(980, 1100, "square");
  const read = await captureReadable(480, "square");
  const sqread = await captureReadable(480, "sq", 210);
  const manifest = { wide, square, read, sqread };
  await fs.writeFile(path.join(out, "parts.json"), JSON.stringify(manifest, null, 2));
  await fs.writeFile(path.resolve(here, "../../src/promo/videos/cloud-iphone/parts.json"), JSON.stringify(manifest, null, 2));
  console.log("cloud-iphone capture done", { wide, square, read, sqread });
} finally {
  server.close();
}
