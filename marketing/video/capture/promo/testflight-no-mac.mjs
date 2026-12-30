/**
 * Captures the TestFlight, no Mac promo as isolated real components:
 * the composer, the chat lines, the cloud build row, Send to TestFlight,
 * the receipt, and the App Store Connect card.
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
  { text: "^Draft #", up: "self" },
  { text: "^This computer$", up: "self" },
];

const SESSION = "demo-chat-receipt";
const LANE = "lane-ios-receipt";
const LINE = "The receipt screen is fixed. Send the iPhone app to TestFlight.";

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

async function nameStory(app) {
  await app.evaluate(`(() => {
    const swap = (root) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const next = (node.textContent || "")
          .replaceAll("acme-shop", "harbor")
          .replaceAll("Acme Shop", "Harbor")
          .replaceAll("com.acme.shop", "com.harbor.receipts");
        if (next !== node.textContent) node.textContent = next;
      }
    };
    swap(document.body);
  })()`);
}

async function hideComputer(app) {
  await app.evaluate(`(() => {
    for (const el of document.querySelectorAll("span, button, div")) {
      if ((el.textContent || "").trim() === "This computer") el.style.setProperty("visibility", "hidden", "important");
    }
  })()`);
}

async function hideCredits(app) {
  await app.evaluate(`(() => {
    for (const el of document.querySelectorAll("span, div")) {
      if ((el.textContent || "").trim() === "No credits") el.style.setProperty("display", "none", "important");
    }
  })()`);
}

async function cropShot(app, finder, file, pad = 10) {
  const r = await app.rect(finder);
  if (!r) throw new Error(`crop missing for ${file}`);
  const clip = { x: Math.max(0, r.x - pad), y: Math.max(0, r.y - pad), width: r.w + pad * 2, height: r.h + pad * 2, scale: 1 };
  const { data } = await app.client.send("Page.captureScreenshot", { format: "png", clip });
  await fs.writeFile(file, Buffer.from(data, "base64"));
  return [Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)];
}

const composerFinder = `() => document.querySelector("[data-chat-composer-mode]")`;
const userFinder = `() => {
  const hit = [...document.querySelectorAll("div")].find((el) => (el.textContent || "").trim() === ${JSON.stringify(LINE)} && el.className.includes("whitespace-pre-wrap"));
  return hit?.closest(".ade-liquid-glass") || hit;
}`;
const agentFinder = (needle) => `() => [...document.querySelectorAll("p")].find((el) => (el.textContent || "").includes(${JSON.stringify(needle)}))`;
const rowFinder = `() => document.querySelector(".ade-apple-plan-list")`;
const sendFinder = `() => [...document.querySelectorAll("button")].find((b) => (b.textContent || "").includes("Send to TestFlight"))`;
const receiptFinder = `() => document.querySelector('[data-testid="apple-plan-receipt"]')`;
const ascFinder = `() => [...document.querySelectorAll("article.ade-asch-app")].find((el) => el.querySelector("h3")?.textContent === "Harbor")`;

await fs.mkdir(out, { recursive: true });
const parts = {};

const chat = await startSession({ width: 1180, height: 820, scale: 2 });
try {
  await chat.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION },
    hide: HIDE,
    film: false,
    settleMs: 900,
  });
  await ready(chat, "Cache the receipt fetch");
  await nameStory(chat);

  const box = await chat.rect(composerFinder);
  if (!box) throw new Error("composer missing");
  await chat.clickAt(box.cx, box.cy);
  await chat.evaluate(`(() => { const el = document.querySelector("[data-chat-composer-text]") || document.querySelector("textarea"); if (el) { el.spellcheck = false; el.setAttribute("spellcheck", "false"); } })()`);
  await hideComputer(chat);
  for (let i = 1; i <= LINE.length; i += 1) {
    await chat.evaluate(`(() => {
      const el = document.querySelector("[data-chat-composer-text]") || document.querySelector("textarea");
      if (!el) return;
      el.focus();
      const text = ${JSON.stringify(LINE)}.slice(0, ${i});
      if (el.tagName === "TEXTAREA") {
        const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        proto.set.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
      }
    })()`);
    if (i % 4 === 0 || i === LINE.length) {
      await wait(60);
      await hideComputer(chat);
      const rect = await cropShot(chat, composerFinder, path.join(out, `type-${i}.png`), 2);
      if (i === LINE.length) parts.composer = { w: rect[2], h: rect[3], file: "type-63.png" };
    }
  }

  await emit(chat, { type: "user_message", text: LINE, turnId: "turn-ship-1", messageId: "ship-user" });
  await emit(chat, { type: "status", turnStatus: "started", turnId: "turn-ship-1" });
  await emit(chat, {
    type: "text",
    text: "The receipt screen caches each order. The iPhone build is green. DAEX can build it and send it to TestFlight. No Mac needed.",
    messageId: "ship-ready",
    turnId: "turn-ship-1",
  });
  await wait(500);
  await nameStory(chat);
  await ready(chat, "The receipt screen is fixed");
  const user = await chat.isoStill(userFinder, path.join(out, "bubble.png"), 6);
  const reply = await chat.isoStill(agentFinder("No Mac needed"), path.join(out, "reply.png"), 4);
  parts.bubble = { w: user[2], h: user[3], file: "bubble.png" };
  parts.reply = { w: reply[2], h: reply[3], file: "reply.png" };
  console.log("chat", parts.composer, parts.bubble, parts.reply);
} finally {
  await chat.close();
}

const ship = await startSession({ width: 1180, height: 900, scale: 2 });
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
  await nameStory(ship);
  await hideCredits(ship);
  await ship.evaluate(`(() => {
    for (const row of document.querySelectorAll(".ade-apple-plan-row")) {
      if (row.getAttribute("data-testid") !== "apple-plan-option-release-cloud") row.style.setProperty("display", "none", "important");
    }
  })()`);
  await wait(300);
  const row = await ship.isoStill(rowFinder, path.join(out, "row.png"), 14);
  const send = await ship.isoStill(sendFinder, path.join(out, "send.png"), 10);
  parts.row = { w: row[2], h: row[3], file: "row.png" };
  parts.send = { w: send[2], h: send[3], file: "send.png" };
  console.log("ship", parts.row, parts.send);

  await ship.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(SESSION)}, { type: "pending_input_resolved", itemId: "mock-question-blocking", resolution: "accepted", answers: { apple_plan_option: ["release-cloud"] }, turnId: "mock-question-turn" }, true)`);
  await ready(ship, "DAEX builds it for you");
  await nameStory(ship);
  await wait(400);
  const receipt = await ship.isoStill(receiptFinder, path.join(out, "receipt-chip.png"), 8);
  parts.receipt = { w: receipt[2], h: receipt[3], file: "receipt-chip.png" };

  await emit(ship, {
    type: "text",
    text: "The signed release is building. Usually under 30 minutes. No Mac needed.",
    messageId: "ship-build",
    turnId: "turn-ship-2",
  });
  await wait(500);
  await nameStory(ship);
  await ready(ship, "The signed release is building");
  const building = await ship.isoStill(agentFinder("The signed release is building"), path.join(out, "building.png"), 4);
  parts.building = { w: building[2], h: building[3], file: "building.png" };

  await emit(ship, {
    type: "text",
    text: "Sent the build to App Store Connect. TestFlight shows it once Apple has processed it, often 5 to 30 minutes.",
    messageId: "ship-sent",
    turnId: "turn-ship-2",
  });
  await emit(ship, { type: "status", turnStatus: "completed", turnId: "turn-ship-2" });
  await wait(400);
  await nameStory(ship);
  await ready(ship, "TestFlight shows it once Apple has processed it");
  const sent = await ship.isoStill(agentFinder("Sent the build to App Store Connect"), path.join(out, "sent.png"), 4);
  parts.sent = { w: sent[2], h: sent[3], file: "sent.png" };
  console.log("after", parts.receipt, parts.building, parts.sent);
} finally {
  await ship.close();
}

// Narrower chat columns wrap the long lines, so the square cut can keep the type large.
const narrow = await startSession({ width: 900, height: 780, scale: 2 });
try {
  await narrow.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION },
    hide: HIDE,
    film: false,
    settleMs: 900,
  });
  await ready(narrow, "Cache the receipt fetch");
  await emit(narrow, { type: "user_message", text: LINE, turnId: "turn-ship-1", messageId: "ship-user" });
  await emit(narrow, {
    type: "text",
    text: "The receipt screen caches each order. The iPhone build is green. DAEX can build it and send it to TestFlight. No Mac needed.",
    messageId: "ship-ready",
    turnId: "turn-ship-1",
  });
  await wait(400);
  await nameStory(narrow);
  const reply = await narrow.isoStill(agentFinder("No Mac needed"), path.join(out, "reply.png"), 4);
  parts.reply = { w: reply[2], h: reply[3], file: "reply.png" };

  await narrow.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION, adePendingInputMode: "slow", adeApplePlanCard: "ship-ready" },
    hide: HIDE,
    film: false,
    settleMs: 800,
  });
  await ready(narrow, "DAEX builds it for you");
  await narrow.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(SESSION)}, { type: "pending_input_resolved", itemId: "mock-question-blocking", resolution: "accepted", answers: { apple_plan_option: ["release-cloud"] }, turnId: "mock-question-turn" }, true)`);
  await ready(narrow, "DAEX builds it for you");
  await emit(narrow, {
    type: "text",
    text: "The signed release is building. Usually under 30 minutes. No Mac needed.",
    messageId: "ship-build",
    turnId: "turn-ship-2",
  });
  await wait(400);
  await nameStory(narrow);
  const building = await narrow.isoStill(agentFinder("The signed release is building"), path.join(out, "building.png"), 4);
  await emit(narrow, {
    type: "text",
    text: "Sent the build to App Store Connect. TestFlight shows it once Apple has processed it, often 5 to 30 minutes.",
    messageId: "ship-sent",
    turnId: "turn-ship-2",
  });
  await wait(400);
  await nameStory(narrow);
  const sent = await narrow.isoStill(agentFinder("Sent the build to App Store Connect"), path.join(out, "sent.png"), 4);
  parts.building = { w: building[2], h: building[3], file: "building.png" };
  parts.sent = { w: sent[2], h: sent[3], file: "sent.png" };
  console.log("narrow", parts.reply, parts.building, parts.sent);
} finally {
  await narrow.close();
}

const lines = await startSession({ width: 900, height: 780, scale: 2 });
try {
  await lines.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION, adePendingInputMode: "slow", adeApplePlanCard: "ship-ready" },
    hide: HIDE,
    film: false,
    settleMs: 800,
  });
  await ready(lines, "DAEX builds it for you");
  await lines.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(SESSION)}, { type: "pending_input_resolved", itemId: "mock-question-blocking", resolution: "accepted", answers: { apple_plan_option: ["release-cloud"] }, turnId: "mock-question-turn" }, true)`);
  await ready(lines, "DAEX builds it for you");
  await emit(lines, {
    type: "text",
    text: "The signed release is building. Usually under 30 minutes. No Mac needed.",
    messageId: "ship-build",
    turnId: "turn-ship-2",
  });
  await wait(400);
  await nameStory(lines);
  const building = await lines.isoStill(agentFinder("The signed release is building"), path.join(out, "building.png"), 6);
  await emit(lines, {
    type: "text",
    text: "Sent the build to App Store Connect. TestFlight shows it once Apple has processed it, often 5 to 30 minutes.",
    messageId: "ship-sent",
    turnId: "turn-ship-2",
  });
  await wait(400);
  await nameStory(lines);
  const sent = await lines.isoStill(agentFinder("Sent the build to App Store Connect"), path.join(out, "sent.png"), 6);
  parts.building = { w: building[2], h: building[3], file: "building.png" };
  parts.sent = { w: sent[2], h: sent[3], file: "sent.png" };
  console.log("lines", parts.building, parts.sent);
} finally {
  await lines.close();
}

const square = await startSession({ width: 860, height: 760, scale: 2 });
try {
  await square.open({
    route: "/work",
    params: { laneId: LANE, sessionId: SESSION },
    hide: HIDE,
    film: false,
    settleMs: 800,
  });
  await ready(square, "Cache the receipt fetch");
  const box = await square.rect(composerFinder);
  if (!box) throw new Error("square composer missing");
  await square.clickAt(box.cx, box.cy);
  await square.evaluate(`(() => { const el = document.querySelector("[data-chat-composer-text]") || document.querySelector("textarea"); if (el) { el.spellcheck = false; el.setAttribute("spellcheck", "false"); } })()`);
  for (let i = 1; i <= LINE.length; i += 1) {
    await square.evaluate(`(() => {
      const el = document.querySelector("[data-chat-composer-text]") || document.querySelector("textarea");
      if (!el) return;
      el.focus();
      const text = ${JSON.stringify(LINE)}.slice(0, ${i});
      if (el.tagName === "TEXTAREA") {
        const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        proto.set.call(el, text);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        el.textContent = text;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
      }
    })()`);
    if (i % 4 === 0 || i === LINE.length) {
      await wait(50);
      const rect = await cropShot(square, composerFinder, path.join(out, `typeq-${i}.png`), 2);
      if (i === LINE.length) parts.composerSquare = { w: rect[2], h: rect[3], file: "typeq-63.png" };
    }
  }
  console.log("square composer", parts.composerSquare);
} finally {
  await square.close();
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
  await ready(asc, "Acme Shop");
  await ready(asc, "Testing");
  await wait(500);
  await nameStory(asc);
  await asc.evaluate(`(() => { const el = [...document.querySelectorAll("article.ade-asch-app")].find((n) => n.querySelector("h3")?.textContent === "Harbor"); el?.scrollIntoView({ block: "center" }); })()`);
  await wait(300);
  // Same real card, staged from Apple's check to TestFlight. The demo snapshot keeps those states on two apps.
  await asc.evaluate(`(() => {
    const el = [...document.querySelectorAll("article.ade-asch-app")].find((n) => n.querySelector("h3")?.textContent === "Harbor");
    if (!el) return;
    const health = el.querySelector(".ade-asch-health");
    if (health) {
      health.dataset.tone = "warn";
      health.lastChild.textContent = "Next step";
    }
    const rows = [...el.querySelectorAll(".ade-asch-state")];
    const set = (label, detail, pill, tone) => {
      const row = rows.find((r) => (r.querySelector(".ade-asch-state-label")?.textContent || "").includes(label));
      if (!row) return;
      const d = row.querySelector(".ade-asch-state-detail");
      const p = row.querySelector(".ade-asch-pill");
      if (d && detail) d.textContent = detail;
      if (p) {
        p.textContent = pill;
        p.dataset.tone = tone;
      }
    };
    set("TestFlight", null, "Processing", "info");
    set("Latest build", "just now", "Processing", "info");
  })()`);
  await wait(200);
  const processing = await asc.isoStill(ascFinder, path.join(out, "asc-processing.png"), 8);
  await asc.evaluate(`(() => {
    const el = [...document.querySelectorAll("article.ade-asch-app")].find((n) => n.querySelector("h3")?.textContent === "Harbor");
    if (!el) return;
    const health = el.querySelector(".ade-asch-health");
    if (health) {
      health.dataset.tone = "ok";
      health.lastChild.textContent = "All good";
    }
    const rows = [...el.querySelectorAll(".ade-asch-state")];
    const set = (label, detail, pill, tone) => {
      const row = rows.find((r) => (r.querySelector(".ade-asch-state-label")?.textContent || "").includes(label));
      if (!row) return;
      const d = row.querySelector(".ade-asch-state-detail");
      const p = row.querySelector(".ade-asch-pill");
      if (d && detail) d.textContent = detail;
      if (p) {
        p.textContent = pill;
        p.dataset.tone = tone;
      }
    };
    set("TestFlight", null, "Testing", "ok");
    set("Latest build", "just now", "Ready", "ok");
  })()`);
  await wait(200);
  const testing = await asc.isoStill(ascFinder, path.join(out, "asc-testing.png"), 8);
  parts.processing = { w: processing[2], h: processing[3], file: "asc-processing.png" };
  parts.testing = { w: testing[2], h: testing[3], file: "asc-testing.png" };
  console.log("asc", processing, testing);
} finally {
  await asc.close();
}

await fs.writeFile(path.join(out, "parts.json"), JSON.stringify(parts, null, 2));

await fs.writeFile(path.resolve(here, "../../src/promo/videos/testflight-no-mac/parts.json"), JSON.stringify(parts, null, 2));
console.log("testflight-no-mac capture done");
