/**
 * Shots for the launch ad, as isolated real components (transparent PNGs).
 * `THEME=light|dark node capture/run.mjs launch [shot ...]`; output goes to
 * public/captures/<theme>-<shot>/<part>/NNNN.png plus <theme>-<shot>.json.
 * The light look uses DAEX's built-in "Catppuccin Latte" theme (violet accent).
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { byLabel, byText, rectList, wait, CAPTURES } from "../lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCREENS = path.resolve(here, "../../public/screens");
const THEME = process.env.THEME === "light" ? "light" : "dark";
const THEME_PARAM = THEME === "light" ? { mockTheme: "catppuccin-light" } : {};
/** VIEW_W=800 films the prompt in a narrow window for the square cut (`<shot>-sq`). */
const SQ = Number(process.env.VIEW_W) > 0 && Number(process.env.VIEW_W) < 1000;
const name = (shot) => `${THEME}-${shot}${SQ ? "-sq" : ""}`;

const CLOUD = { mockCloud: "free", mockMac: "offer", mockPhone: "on" };
const HIDE = [
  { text: "has no GitHub origin", up: "row" },
  { text: "^\\d+ CPU", up: "self" },
  { text: "^\\d+ h( \\d+ min)?$", up: "self" },
  { text: "credits? an? (minute|hour)", up: "self" },
  { text: "Credits count only", up: "self", remove: true },
  { text: "^Browser preview$", up: "self", remove: true },
  { text: "sets up GitHub repositories only", up: "self", remove: true },
  { text: "^This is a prepared reply", up: "self" },
  { text: "Checks failing", up: "self", remove: true },
  { text: "^ade_lane_", up: "self", remove: true },
  { text: "^(Dirty|No tabs|No app)$", up: "self", remove: true },
];

const COMPOSER_CARD = `() => { let n = document.querySelector("textarea[placeholder^='Type to']") ?? document.querySelector("[contenteditable=true]"); for (let i = 0; i < 10 && n; i++) { const r = n.getBoundingClientRect(); if (r.width > (innerWidth < 1000 ? 400 : 650) && r.height > 80) return n; n = n.parentElement; } return null; }`;
const climb = (inner, test) => `() => { let n = (${inner})(); for (let i = 0; i < 10 && n; i++) { const r = n.getBoundingClientRect(); if (${test}) return n; n = n.parentElement; } return null; }`;
const card = (title) => climb(
  `() => [...document.querySelectorAll("body *")].find((e) => { if (e.children.length !== 0 || !new RegExp(${JSON.stringify(title)}).test((e.textContent || "").trim())) return false; const r = e.getBoundingClientRect(); return r.y > 120 && r.y < 700 && r.x > 340 && r.x < 1300; })`,
  "r.width > 270 && r.width < 460 && r.height > 50 && r.height < 120",
);
/** The sent message bubble (its gradient background is the bubble). */
const ASK = `() => { let n = [...document.querySelectorAll("body *")].find((e) => e.children.length === 0 && /write the tests\\.$/.test((e.textContent || "").trim()) && e.getBoundingClientRect().y < 400); for (let i = 0; i < 10 && n; i++) { if (getComputedStyle(n).backgroundImage.includes("gradient")) return n; n = n.parentElement; } return null; }`;
const RUN_ON = climb(`() => [...document.querySelectorAll("*")].find((e) => (e.textContent || "").trim() === "Run on")`, "r.height > 150 && r.width > 250");
const SIZE_MENU = climb(`() => [...document.querySelectorAll("*")].find((e) => /^The new computer$/i.test((e.textContent || "").trim()))`, "r.height > 120 && r.width > 300");

async function newChat(app, params = {}) {
  await app.open({ params: { ...CLOUD, ...THEME_PARAM, ...params }, hide: HIDE });
  await app.evaluate(`document.querySelector("button[aria-label='Start a new chat']").click()`);
  await wait(1400);
  await app.tools.mouse("mouseMoved", app.pointer.x, app.pointer.y);
  await wait(300);
}

/** The prompt typed with @ model chips, sent; then the three subagent cards run to done. */
export async function prompt(app) {
  await newChat(app);
  const c0 = await app.need("composer", COMPOSER_CARD);
  const p = app.shot(name("prompt"), { parts: [{ name: "composer", finder: COMPOSER_CARD, box: [c0.x - 20, c0.y - 150, c0.w + 40, c0.h + 190] }] });
  await p.start();
  await p.frames(2, 0);
  p.mark("idle", { composer: rectList(c0) });
  const box = await app.need("textarea", `() => document.querySelector("textarea[placeholder^='Type to']") ?? document.querySelector("[contenteditable=true]")`);
  await p.moveTo(box.x + 180, box.cy, 10);
  await p.click();
  await wait(80);
  await p.frame();
  // After the model and its level, Tab opens the chip's permission list; `permDown` steps to the
  // provider's hands-off mode (Codex "Full auto", Claude "Auto"; OpenCode models start on Full auto).
  async function mention(query, { down = 0, effortDown = 1, permDown = 0 } = {}) {
    await p.type(query, { perFrame: 2 });
    await wait(250);
    await p.frames(1, 40);
    for (let i = 0; i < down; i += 1) await p.key("ArrowDown", 0);
    await p.key("Enter", 1);
    for (let i = 0; i < effortDown; i += 1) await p.key("ArrowDown", 0);
    if (permDown > 0) {
      await p.key("Tab", 1);
      for (let i = 0; i < permDown; i += 1) await p.key("ArrowDown", 0);
    }
    await p.key("Enter", 1);
  }
  p.mark("typing");
  await mention("@luna", { down: 1, permDown: 4 });
  await p.type(" fix the checkout, ", { perFrame: 3 });
  await mention("@haiku", { permDown: 1 });
  await p.type(" review the app, ", { perFrame: 3 });
  await mention("@deepseek");
  await p.type(" write the tests.", { perFrame: 3 });
  p.mark("typed", { composer: rectList(await app.need("composer", COMPOSER_CARD)) });
  await p.hold(3);
  const send = await app.need("send", `() => { const bs = [...document.querySelectorAll("button")].filter((b) => b.getAttribute("aria-label") === "Send"); return bs[bs.length - 1] ?? null; }`);
  await p.moveTo(send.cx, send.cy, 8);
  p.mark("send", { send: rectList(send) });
  await p.click();
  await p.frame();
  await p.save();

  // The subagent cards in the chat that opens.
  await wait(500);
  // The sent message (the lead's thread) and the three subagent cards: a row in the wide window, a stack in the narrow one.
  const cardBox = (i) => (SQ ? [342, 333 + i * 77, 446, 92] : [336 + i * 311, 200, 334, 250]);
  const parts = ["^Fix the checkout( total)?$", "^Review the app$", "^Write the tests$"].map((t, i) => ({ name: `card${i}`, finder: card(t), box: cardBox(i) }));
  parts.push({ name: "ask", finder: ASK, box: SQ ? [400, 66, 392, 176] : [500, 76, 790, 116] });
  const a = app.shot(name("agents"), { parts });
  await a.start();
  app.pointer.visible = false;
  await a.play({ stepMs: 120 });
  await a.frames(3, 60);
  await a.save();
}

/** Run on: the machine menu, then DAEX Cloud. Then the new computer's size menu: Linux Small "Unlimited", then the Mac tab. */
export async function cloud(app) {
  await newChat(app);
  const pc = await app.need("This computer", byText("button", "^This computer", { maxLen: 20 }));
  await app.clickAt(pc.cx, pc.cy);
  await app.tools.mouse("mouseMoved", pc.cx + 200, pc.cy + 300);
  await wait(700);
  const m = await app.need("run on", RUN_ON);
  const r = app.shot(name("runon"), { parts: [{ name: "menu", finder: RUN_ON, box: [m.x - 10, m.y - 10, m.w + 20, m.h + 20] }] });
  await r.start();
  app.pointer.x = m.x + m.w + 160;
  app.pointer.y = m.y + m.h + 120;
  await r.frames(3, 30);
  r.mark("menu", { menu: rectList(m) });
  const cl = await app.need("cloud row", byText("button,[role=menuitem],[role=option],[role=menuitemradio]", "^DAEX Cloud.*unlimited", { maxLen: 40, last: true }));
  r.mark("row", { row: rectList(cl) });
  await r.moveTo(cl.x + 70, cl.cy, 12);
  await r.hold(4);
  await r.click();
  await r.frame();
  r.mark("clicked");
  await r.save();

  await wait(1300);
  const size = await app.need("size chip", byText("button", "^Linux · Small", { maxLen: 20 }));
  await app.clickAt(size.cx, size.cy);
  await app.tools.mouse("mouseMoved", size.cx + 400, size.cy + 400);
  await wait(700);
  const sm = await app.need("size menu", SIZE_MENU);
  const z = app.shot(name("sizes"), { parts: [{ name: "menu", finder: SIZE_MENU, box: [sm.x - 10, sm.y - 10, sm.w + 20, sm.h + 20] }] });
  await z.start();
  app.pointer.x = sm.x + sm.w + 120;
  app.pointer.y = sm.y + sm.h + 80;
  await z.frames(2, 30);
  z.mark("menu", { menu: rectList(sm) });
  const small = await app.need("small row", `() => { const sp = [...document.querySelectorAll("span")].find((e) => (e.textContent || "").trim() === "Small"); let n = sp; for (let i = 0; i < 6 && n; i++) { const r = n.getBoundingClientRect(); if (r.width > 250 && r.height < 90) return n; n = n.parentElement; } return sp; }`);
  z.mark("small", { row: rectList(small) });
  await z.moveTo(small.x + small.w - 50, small.cy, 10);
  await z.hold(10);
  const mac = await app.need("mac tab", `() => [...document.querySelectorAll("button,[role=tab],[role=radio]")].find((e) => /(^|\\s)Mac$/.test((e.textContent || "").trim()) && e.getBoundingClientRect().width > 40)`);
  z.mark("mac-tab", { tab: rectList(mac) });
  await z.moveTo(mac.cx, mac.cy, 9);
  await z.click();
  await wait(250);
  await z.frames(3, 40);
  z.mark("mac");
  await z.hold(8);
  await z.save();
}

async function toolsPane(app, tab) {
  await app.open({ params: { mockIosLive: 1, mockMacScreen: 1, mockHostPlatform: "darwin", sessionId: "demo-chat-checkout", ...THEME_PARAM }, film: false, hide: HIDE });
  await app.loadScreens({ i1: `${SCREENS}/ios-1.png`, i2: `${SCREENS}/ios-2.png`, i3: `${SCREENS}/ios-3.png`, mac: `${SCREENS}/mac.png` });
  await app.setScreen("ios", "i1");
  await app.setScreen("mac", "mac");
  const tp = await app.need("tools", byLabel("Open Tools pane"));
  await app.clickAt(tp.cx, tp.cy);
  await wait(1500);
  const t = await app.need(tab, byLabel(`Switch to ${tab}`, { prefix: true }));
  await app.clickAt(t.cx, t.cy);
  await app.tools.mouse("mouseMoved", 1590, 995);
  await wait(3500);
}

/** The real 3D iPhone: the agent walks the demo app while the phone turns (a real orbit drag on its body). */
export async function phone(app) {
  await toolsPane(app, "Apple Development");
  const PHONE = `() => document.querySelector("canvas.touch-none")`;
  const c = await app.need("phone", PHONE);
  const s = app.shot(name("phone"), { parts: [{ name: "phone", finder: PHONE, box: [c.x, c.y, c.w, c.h] }] });
  await s.start();
  app.pointer.visible = false;
  const drag = async (dx, steps) => {
    const x0 = c.x + 14;
    const y0 = c.y + c.h * 0.5;
    await app.tools.mouse("mouseMoved", x0, y0);
    await app.client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", clickCount: 1, buttons: 1 });
    for (let i = 1; i <= steps; i += 1) {
      await app.client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0 + (dx * i) / steps, y: y0 + (i / steps) * 6, button: "left", buttons: 1 });
      await wait(20);
      await s.frame();
    }
    await app.client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x0 + dx, y: y0 + 6, button: "left", clickCount: 1, buttons: 0 });
  };
  await s.frames(6, 33);
  s.mark("turn1");
  await drag(-70, 16);
  await s.frames(8, 33);
  s.mark("tap1");
  await app.setScreen("ios", "i2");
  await s.frames(12, 33);
  await drag(110, 18);
  s.mark("tap2");
  await app.setScreen("ios", "i3");
  await s.frames(16, 33);
  await drag(-50, 12);
  await s.frames(12, 33);
  await s.save();
}

/** The Mac Desktop pane's screen, streaming the cloud Mac. */
export async function mac(app) {
  await toolsPane(app, "Mac Desktop");
  const SCREEN = `() => [...document.querySelectorAll("canvas")].filter((e) => e.getBoundingClientRect().width > 380 && e.getBoundingClientRect().x > 1000)[0] ?? null`;
  const c = await app.need("screen", SCREEN);
  const s = app.shot(name("mac"), { parts: [{ name: "screen", finder: SCREEN, box: [c.x, c.y, c.w, c.h] }] });
  await s.start();
  app.pointer.visible = false;
  await s.frames(4, 60);
  await s.save();
}

/** The Tools pane's real tool tiles, each its own cutout (the composition lays them out per aspect). */
export const TOOL_TILES = ["^Apple Sim", "^Android$", "^Screen$", "^App Control$", "^Terminal$", "^Browser$", "^Git$", "^Pull request$", "^Issues$", "^Files$"];
const tile = (title) => climb(
  `() => [...document.querySelectorAll("body *")].find((e) => e.children.length === 0 && new RegExp(${JSON.stringify(title)}).test((e.textContent || "").trim()) && e.getBoundingClientRect().x > 1150 && e.getBoundingClientRect().y > 80)`,
  "r.width > 180 && r.width < 260 && r.height > 110 && r.height < 170",
);
export async function tools(app) {
  await app.open({ params: { mockIosLive: 1, mockMacScreen: 1, mockHostPlatform: "darwin", mockAndroid: "live", mockToolsPane: "live", sessionId: "demo-chat-checkout", ...THEME_PARAM }, film: false, hide: HIDE });
  const tp = await app.need("tools", byLabel("Open Tools pane"));
  await app.clickAt(tp.cx, tp.cy);
  await app.tools.mouse("mouseMoved", 700, 990);
  await wait(2500);
  const parts = [];
  for (const [i, t] of TOOL_TILES.entries()) {
    const r = await app.need(t, tile(t));
    parts.push({ name: `tile${i}`, finder: tile(t), box: [Math.floor(r.x) - 6, Math.floor(r.y) - 6, Math.ceil(r.w) + 12, Math.ceil(r.h) + 12] });
  }
  const s = app.shot(name("tools"), { parts });
  await s.start();
  app.pointer.visible = false;
  await s.frames(3, 300);
  await s.save();
}

/* ── v8: the real chat with a cloud machine live in the Screen pane ───────── */

const FRAMES_DIR = path.resolve(here, "../../.scratch/screen-frames");
const MACHINE_HIDE = [
  { text: "^(TextEdit|Notes)$", up: "row", remove: true },
  { text: "^This computer$", up: "self" },
  { text: "^Apps$", up: "self" },
];
const MACHINE_CSS = "[aria-label='Add an app to this desktop'],[aria-label^='Add an app'],[aria-label^='Screen on this computer']{visibility:hidden!important}";
const PANE_SCREEN = `() => [...document.querySelectorAll("canvas,video")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 500 && r.x > 500; })[0] ?? null`;

/**
 * A new chat whose agent works on a cloud machine, with that machine's real
 * recording playing in DAEX's own Screen pane: the frames in
 * .scratch/screen-frames/<kind> (scripts/cut-footage.sh) are fed into the
 * pane's stream, one per captured frame, while the prepared reply streams.
 */
async function machine(app, { kind, prompt, stepMs }) {
  const linux = kind === "linux";
  await app.open({ params: { mockMacScreen: 1, mockHostPlatform: linux ? "linux" : "darwin", mockCloud: "free" }, hide: [...HIDE, ...MACHINE_HIDE], css: MACHINE_CSS });
  await app.evaluate(`document.querySelector("button[aria-label='Start a new chat']").click()`);
  await wait(1400);
  const box = await app.need("textarea", `() => document.querySelector("textarea[placeholder^='Type to']") ?? document.querySelector("[contenteditable=true]")`);
  await app.clickAt(box.x + 100, box.cy);
  for (const c of prompt) await app.tools.typeChar(c);
  await app.tools.press("Enter");
  await wait(1500);
  const tp = await app.need("tools", byLabel("Open Tools pane"));
  await app.clickAt(tp.cx, tp.cy);
  await wait(1500);
  const tabLabel = byLabel(`Switch to ${linux ? "Linux" : "Mac"} Desktop`, { prefix: true });
  if (!(await app.rect(tabLabel))) console.log(await app.evaluate(`[...document.querySelectorAll("[aria-label]")].map((e) => e.getAttribute("aria-label")).filter((a) => /Switch|Desktop|Screen/.test(a)).join(" | ")`));
  const tab = await app.need("desktop tab", tabLabel);
  await app.clickAt(tab.cx, tab.cy);
  await wait(1500);
  const tg = await app.need("toggle", byLabel("Toggle sidebar"));
  await app.clickAt(tg.cx, tg.cy);
  await wait(800);
  // Widen the pane: drag the chat | pane divider to x = 600.
  const sep = await app.evaluate(`(() => { const d = [...document.querySelectorAll("[role=separator],[data-panel-resize-handle-id],[data-separator]")].map((e) => e.getBoundingClientRect()).filter((r) => r.height > 500).sort((a, b) => b.x - a.x)[0]; return d ? d.x + d.width / 2 : null; })()`);
  const c = app.client;
  await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sep, y: 500 });
  await c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: sep, y: 500, button: "left", clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 20; i += 1) {
    await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sep + ((600 - sep) * i) / 20, y: 500, button: "left", buttons: 1 });
    await wait(20);
  }
  await c.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 600, y: 500, button: "left", clickCount: 1, buttons: 0 });
  await app.tools.mouse("mouseMoved", 300, 990);
  const files = (await fs.readdir(path.join(FRAMES_DIR, kind))).filter((f) => f.endsWith(".png")).sort();
  const map = Object.fromEntries(files.map((f) => [`${kind}-${f}`, path.join(FRAMES_DIR, kind, f)]));
  await app.loadScreens(map);
  await app.setScreen("mac", `${kind}-${files[0]}`);
  await wait(1200);
  const s = app.shot(name(`${kind}-chat`));
  await s.start();
  app.pointer.visible = false;
  s.mark("screen", { screen: rectList(await app.need("screen", PANE_SCREEN)) });
  for (const f of files) {
    await app.setScreen("mac", `${kind}-${f}`);
    await app.evaluate(`window.__adeDemoFilm && window.__adeDemoFilm.advance(${stepMs})`);
    await wait(120);
    await s.frame();
  }
  await s.save();
}

export const macChat = (app) => machine(app, { kind: "mac", prompt: "Build the iOS app on the cloud Mac and test it on the iPhone sim.", stepMs: 72 });
export const linuxChat = (app) => machine(app, { kind: "linux", prompt: "Open the checkout in the browser on a Linux VM and pay with the test card.", stepMs: 105 });

/** v8: a real chat with the Tools pane pulled out wide (the composition flies over its tiles). */
export async function toolsChat(app) {
  await app.open({ params: { mockIosLive: 1, mockMacScreen: 1, mockHostPlatform: "darwin", mockAndroid: "live", mockToolsPane: "live", sessionId: "demo-chat-checkout" }, film: false, hide: [...HIDE, { text: "^Set a goal$", up: "fixed" }], css: "[aria-label='Mac Desktop, floating']{display:none!important}" });
  const tp = await app.need("tools", byLabel("Open Tools pane"));
  await app.clickAt(tp.cx, tp.cy);
  await wait(1500);
  const tg = await app.need("toggle", byLabel("Toggle sidebar"));
  await app.clickAt(tg.cx, tg.cy);
  await wait(800);
  const sep = await app.evaluate(`(() => { const d = [...document.querySelectorAll("[role=separator],[data-panel-resize-handle-id],[data-separator]")].map((e) => e.getBoundingClientRect()).filter((r) => r.height > 500).sort((a, b) => b.x - a.x)[0]; return d ? d.x + d.width / 2 : null; })()`);
  const c = app.client;
  await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sep, y: 500 });
  await c.send("Input.dispatchMouseEvent", { type: "mousePressed", x: sep, y: 500, button: "left", clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 20; i += 1) {
    await c.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sep + ((560 - sep) * i) / 20, y: 500, button: "left", buttons: 1 });
    await wait(20);
  }
  await c.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 560, y: 500, button: "left", clickCount: 1, buttons: 0 });
  await app.tools.mouse("mouseMoved", 300, 990);
  await wait(2500);
  const s = app.shot(name("tools-chat"));
  await s.start();
  app.pointer.visible = false;
  const grid = await app.evaluate(`(() => { const t = [...document.querySelectorAll("body *")].filter((e) => e.children.length === 0 && /^(Apple Sim|Android|Files)/.test((e.textContent || "").trim())).map((e) => e.getBoundingClientRect()); if (!t.length) return null; const x = Math.min(...t.map((r) => r.x)), y = Math.min(...t.map((r) => r.y)); return [Math.round(x), Math.round(y), 0, 0]; })()`);
  s.mark("grid", { grid });
  await s.frames(2, 300);
  await s.save();
}

/* ── The macOS VM video ─────────────────────────────────────────────── */

/** The cloud Mac in Xcode, played in the Mac Desktop pane while the agent's reply streams (frames: .scratch/screen-frames/xcode). */
export const xcodeChat = (app) => machine(app, { kind: "xcode", prompt: "Build the iOS app in Xcode on my cloud Mac and run it on the iPhone sim.", stepMs: 125 });

/** "Bring your own subscriptions": the real model picker, stepping through the providers in its rail. */
export async function providers(app) {
  await newChat(app);
  const btn = await app.need("model button", `() => document.querySelector("button[aria-label^='Select model']")`);
  const c0 = await app.need("composer", COMPOSER_CARD);
  // The composer and its open model picker, cut out together.
  const PICKER = climb(`() => document.querySelector("input[placeholder^='Search models']")`, "r.width > 485 && r.height > 380");
  const PICK_PARTS = `() => [(${COMPOSER_CARD})(), (${PICKER})()].filter(Boolean)`;
  const s = app.shot(name("providers"), { parts: [{ name: "picker", finder: PICK_PARTS, box: [c0.x - 24, c0.y - 24, c0.w + 48, 640] }] });
  await s.start();
  await s.frames(2, 0);
  await s.moveTo(btn.cx, btn.cy, 8);
  await s.click();
  await wait(700);
  await s.frames(4, 60);
  for (const label of ["OpenAI", "Cursor", "Antigravity", "OpenCode", "GitHub Copilot", "Grok", "Kimi", "Qwen", "Anthropic"]) {
    const finder = `() => [...document.querySelectorAll("button,[role=tab]")].find((e) => (e.getAttribute("aria-label") || "") === ${JSON.stringify(label)})`;
    await app.evaluate(`(${finder})()?.scrollIntoView({ block: "nearest" })`);
    const r = await app.need(label, finder);
    await s.moveTo(r.cx, r.cy, 5);
    await s.click();
    await wait(250);
    await s.frames(4, 50);
  }
  await s.save();
}
