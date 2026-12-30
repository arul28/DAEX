/**
 * Captures the TestFlight, no Mac promo: the receipt chat, the ship card,
 * the chat after the send, and the App Store Connect cards.
 *   node capture/promo/testflight-no-mac.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startSession, wait } from "../lib.mjs";
import { PROMO_HIDE } from "./hide.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "../../public/promo/testflight-no-mac");

const HIDE = [
  ...PROMO_HIDE,
  { text: "^No credits$", up: "self", remove: true },
  { text: "Its CPU was overloaded", up: "fixed" },
  { text: "^Acme Studio LLC$", up: "self" },
  { text: "^Ada Lovelace$", up: "row" },
];

const SESSION = "demo-chat-receipt";
const LANE = "lane-ios-receipt";

async function ready(app, needle, tries = 40) {
  for (let i = 0; i < tries; i += 1) {
    if (await app.evaluate(`document.body.innerText.includes(${JSON.stringify(needle)})`)) return;
    await wait(200);
  }
  throw new Error(`testflight-no-mac: never saw ${needle}`);
}

async function emit(app, event) {
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(SESSION)}, ${JSON.stringify(event)}, true)`);
}

async function hideOldChat(app) {
  await app.evaluate(`(() => {
    const needles = ["The receipt screen re-fetches", "Found it:", "ReceiptView"];
    for (const el of document.querySelectorAll("p, span, div")) {
      const t = (el.textContent || "").trim();
      if (!needles.some((n) => t.startsWith(n) || t === "Thought")) continue;
      if (t.length > 280) continue;
      let row = el;
      for (let i = 0; i < 5 && row.parentElement; i += 1) {
        const parentText = (row.parentElement.textContent || "").trim();
        if (parentText.length > t.length + 40) break;
        row = row.parentElement;
      }
      row.style.setProperty("display", "none", "important");
    }
  })()`);
}

const cardFinder = `() => document.querySelector('[data-testid="apple-plan-card"]')`;
const ascFinder = (name) => `() => [...document.querySelectorAll("article.ade-asch-app")].find((el) => el.querySelector("h3")?.textContent === ${JSON.stringify(name)})`;

await fs.mkdir(out, { recursive: true });
const parts = {};

const chat = await startSession({ width: 1440, height: 900, scale: 2 });
try {
  await chat.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION },
    hide: HIDE,
    film: false,
    settleMs: 900,
  });
  await ready(chat, "Cache the receipt fetch");
  await hideOldChat(chat);

  const box = await chat.rect(`() => document.querySelector("[data-chat-composer-text]") || document.querySelector("textarea")`);
  if (!box) throw new Error("composer missing");
  await chat.clickAt(box.cx, box.cy);
  const line = "The receipt screen is fixed. Send the iPhone app to TestFlight.";
  for (let i = 1; i <= line.length; i += 1) {
    await chat.evaluate(`(() => {
      const el = document.querySelector("[data-chat-composer-text]") || document.querySelector("textarea");
      if (!el) return;
      el.focus();
      const text = ${JSON.stringify(line)}.slice(0, ${i});
      if (el.tagName === "TEXTAREA") {
        const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        proto.set.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
      }
    })()`);
    if (i % 4 === 0 || i === line.length) {
      await wait(80);
      await chat.screenshot(path.join(out, `type-${i}.png`));
    }
  }

  await emit(chat, { type: "user_message", text: line, turnId: "turn-ship-1", messageId: "ship-user" });
  await emit(chat, { type: "status", turnStatus: "started", turnId: "turn-ship-1" });
  await emit(chat, {
    type: "text",
    text: "The receipt screen caches each order. The iPhone build is green. I can send it to TestFlight from this computer.",
    messageId: "ship-ready",
    turnId: "turn-ship-1",
  });
  await wait(500);
  await hideOldChat(chat);
  await chat.evaluate(`(() => { const el = document.querySelector("textarea"); if (!el) return; const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value"); proto.set.call(el, ""); el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await ready(chat, "The receipt screen is fixed");
  await chat.screenshot(path.join(out, "chat.png"));
  parts.chat = { w: 1440, h: 900, file: "chat.png" };

  await emit(chat, { type: "status", turnStatus: "completed", turnId: "turn-ship-1" });
  await emit(chat, {
    type: "text",
    text: "The signed release is building. Usually under 30 minutes. No Mac needed.",
    messageId: "ship-build",
    turnId: "turn-ship-2",
  });
  await wait(400);
  await hideOldChat(chat);
  await chat.screenshot(path.join(out, "chat-building.png"));

  await emit(chat, {
    type: "text",
    text: "Sent build 412 to App Store Connect. TestFlight shows it once Apple has processed it, often 5 to 30 minutes.",
    messageId: "ship-sent",
    turnId: "turn-ship-2",
  });
  await emit(chat, { type: "status", turnStatus: "completed", turnId: "turn-ship-2" });
  await wait(400);
  await hideOldChat(chat);
  await ready(chat, "TestFlight shows it once Apple has processed it");
  await chat.screenshot(path.join(out, "chat-sent.png"));
} finally {
  await chat.close();
}

const ship = await startSession({ width: 1440, height: 980, scale: 2 });
try {
  await ship.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION, adePendingInputMode: "slow", adeApplePlanCard: "ship-ready" },
    hide: HIDE,
    film: false,
    settleMs: 900,
  });
  await ready(ship, "DAEX builds it for you");
  await ready(ship, "No Mac needed");
  await hideOldChat(ship);
  await wait(400);
  await ship.screenshot(path.join(out, "ship-window.png"));
  const card = await ship.isoStill(cardFinder, path.join(out, "card.png"), 10);
  parts.card = { x: card[0], y: card[1], w: card[2], h: card[3], file: "card.png" };
  const send = await ship.rect(`() => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Send to TestFlight"))`);
  parts.send = send;
  const row = await ship.rect(`() => [...document.querySelectorAll("*")].find((el) => (el.textContent || "").includes("DAEX builds it for you") && (el.textContent || "").includes("No Mac needed") && el.getBoundingClientRect().height < 90 && el.getBoundingClientRect().width > 280)`);
  parts.row = row;
  console.log("card", card, "send", send, "row", row);
} finally {
  await ship.close();
}

const asc = await startSession({ width: 1440, height: 1200, scale: 2 });
try {
  await asc.open({
    route: "/settings",
    params: { tab: "integrations", integration: "appstore" },
    hide: HIDE,
    film: false,
    settleMs: 1400,
  });
  await ready(asc, "Acme Shop Beta");
  await ready(asc, "Processing");
  await wait(500);
  await asc.screenshot(path.join(out, "asc-window.png"));
  await asc.evaluate(`(() => { const el = [...document.querySelectorAll("article.ade-asch-app")].find((n) => n.querySelector("h3")?.textContent === "Acme Shop Beta"); el?.scrollIntoView({ block: "center" }); })()`);
  await wait(300);
  const processing = await asc.isoStill(ascFinder("Acme Shop Beta"), path.join(out, "asc-processing.png"), 8);
  await asc.evaluate(`(() => { const el = [...document.querySelectorAll("article.ade-asch-app")].find((n) => n.querySelector("h3")?.textContent === "Acme Shop"); el?.scrollIntoView({ block: "center" }); })()`);
  await wait(300);
  const testing = await asc.isoStill(ascFinder("Acme Shop"), path.join(out, "asc-testing.png"), 8);
  parts.processing = { x: processing[0], y: processing[1], w: processing[2], h: processing[3], file: "asc-processing.png" };
  parts.testing = { x: testing[0], y: testing[1], w: testing[2], h: testing[3], file: "asc-testing.png" };
  console.log("asc", processing, testing);
} finally {
  await asc.close();
}

await fs.writeFile(path.join(out, "parts.json"), JSON.stringify(parts, null, 2));
console.log("testflight-no-mac capture done");
