/**
 * Captures the browser-point promo: real DAEX browser chrome, a local Pollen
 * shop page painted into the pane (the preview has no native WebContentsView),
 * inspect, the ask, and the page update.
 *
 *   CUT=wide node capture/promo/browser-point.mjs
 *   CUT=square node capture/promo/browser-point.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startSession, wait, byLabel, byText } from "../lib.mjs";
import { PROMO_HIDE } from "./hide.mjs";

const POLYFILL_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "browser-point-polyfill.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const cut = process.env.CUT === "square" ? "square" : "wide";
const view = cut === "square" ? { width: 1280, height: 1280 } : { width: 1920, height: 1080 };
const out = path.resolve(here, "../../public/promo/browser-point", cut);

const HIDE = [
  ...PROMO_HIDE,
  { text: "inputTokens|outputTokens|contextTokens", up: "self" },
  { text: "^[0-9.]+k$", up: "self" },
  { text: "deleted lanes", up: "fixed" },
  { text: "Review in Disk space", up: "fixed" },
  { text: "Remind me in", up: "fixed" },
];

const POLYFILL = `(() => {
  if (window.__pollenBrowser) return;
  const listeners = new Set();
  const state = {
    tabId: "tab-pollen",
    url: null,
    title: null,
    launchpad: true,
    loading: false,
    inspecting: false,
    selected: null,
    visible: false,
    bounds: { x: 0, y: 0, width: 0, height: 0 },
    emulation: null,
    look: "before",
    hover: null,
  };
  const presets = {
    "iphone-17": { presetId: "iphone-17", label: "iPhone 17", width: 393, height: 852, deviceScaleFactor: 3, mobile: true, hasTouch: true, userAgent: null },
    "iphone-17-pro": { presetId: "iphone-17-pro", label: "iPhone 17 Pro", width: 402, height: 874, deviceScaleFactor: 3, mobile: true, hasTouch: true, userAgent: null },
    ipad: { presetId: "ipad", label: "iPad", width: 820, height: 1180, deviceScaleFactor: 2, mobile: true, hasTouch: true, userAgent: null },
    pixel: { presetId: "pixel", label: "Pixel", width: 412, height: 915, deviceScaleFactor: 2.6, mobile: true, hasTouch: true, userAgent: null },
  };
  const tab = () => ({
    id: state.tabId,
    url: state.url,
    title: state.title,
    isLaunchpad: state.launchpad,
    faviconUrl: null,
    isLoading: state.loading,
    canGoBack: false,
    canGoForward: false,
    ownerLaneId: null,
    ownerChatSessionId: null,
    ownerClaimedAt: null,
    ownerLastActiveAt: null,
    ownerLeaseExpiresAt: null,
    openedBy: "human",
    openedByChatSessionId: null,
    openedByLaneId: null,
    keptByPerson: true,
    createdAt: new Date().toISOString(),
    zoomFactor: 1,
    devToolsOpen: false,
    emulation: state.emulation,
    handoff: null,
  });
  const status = () => ({
    attached: true,
    supported: true,
    partition: "persist:ade-browser",
    storageProfileKey: "global",
    collectionKey: "personal",
    collectionProjectRoot: null,
    persistentProfile: true,
    visible: state.visible,
    bounds: state.bounds,
    activeTabId: state.launchpad && !state.url ? state.tabId : state.tabId,
    tabs: [tab()],
    tabCount: 1,
    tabLimit: 12,
    url: state.url,
    title: state.title,
    isLoading: state.loading,
    loading: state.loading,
    canGoBack: false,
    canGoForward: false,
    isInspecting: state.inspecting,
    inspecting: state.inspecting,
    hasSelection: Boolean(state.selected),
    selectedItem: state.selected,
    ownerLaneId: null,
    ownerChatSessionId: null,
    ownerClaimedAt: null,
    ownerLastActiveAt: null,
    ownerLeaseExpiresAt: null,
  });
  const emit = (event) => { for (const listener of listeners) listener(event); };
  const push = () => emit({ type: "status", status: status() });

  const pageHtml = () => {
    const after = state.look === "after";
    const narrow = Boolean(state.emulation && state.emulation.mobile);
    return \`<div data-pollen-page style="height:100%;overflow:auto;background:\${after ? "#fff6ee" : "#f4f1ea"};color:#1c1915;font-family:Geist,ui-sans-serif,system-ui,sans-serif;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:\${narrow ? "14px 16px" : "18px 28px"};border-bottom:1px solid rgba(28,25,21,.08);">
        <div data-pick="brand" style="font-weight:650;letter-spacing:-.03em;font-size:\${narrow ? "18px" : "22px"};">Pollen</div>
        <div style="display:flex;gap:14px;font-size:13px;color:#6b645c;"><span>Bouquets</span><span>Plants</span><span>Visit</span></div>
      </div>
      <div style="padding:\${narrow ? "22px 16px 28px" : "36px 32px 40px"};">
        <div data-pick="kicker" style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:\${after ? "#c45c26" : "#8a8178"};">\${after ? "Same day, before 6" : "Neighborhood flowers"}</div>
        <h1 data-pick="hero" style="margin:10px 0 12px;font-size:\${narrow ? "32px" : "46px"};line-height:1.02;letter-spacing:-.04em;font-weight:650;">\${after ? "Same-day bouquets, ready by noon." : "Flowers for the week."}</h1>
        <p data-pick="lede" style="margin:0 0 22px;max-width:42ch;font-size:\${narrow ? "14px" : "16px"};line-height:1.45;color:#5c564e;">\${after ? "Cut this morning. Order before noon and it is ready for pickup, or at the door." : "Hand-tied bunches from the morning market. Walk in, or order ahead."}</p>
        <button data-pick="order" style="appearance:none;border:0;border-radius:999px;padding:\${narrow ? "12px 18px" : "14px 22px"};font:650 15px Geist,sans-serif;cursor:pointer;background:\${after ? "#e25b2a" : "#2c2926"};color:#fff;">\${after ? "Order flowers" : "Buy"}</button>
        <div style="display:grid;grid-template-columns:\${narrow ? "1fr" : "1fr 1fr 1fr"};gap:12px;margin-top:28px;">
          \${["Garden roses","White ranunculus","Olive branches"].map((name, i) => \`<div data-pick="card-\${i}" style="border-radius:16px;padding:14px;background:\${after ? "#ffe8d6" : "#fff"};box-shadow:inset 0 0 0 1px rgba(28,25,21,.08);"><div style="height:\${narrow ? "54px" : "72px"};border-radius:12px;background:\${after ? ["#f0a36a","#f6d7c3","#d7e3c4"][i] : ["#e7e1d6","#ddd6c8","#d3cbbd"][i]};"></div><div style="margin-top:10px;font-weight:600;font-size:14px;">\${name}</div></div>\`).join("")}
        </div>
      </div>
    </div>\`;
  };

  const viewport = () => {
    const toolbar = document.querySelector('[data-testid="browser-toolbar-row"]');
    if (!toolbar) return null;
    let node = toolbar.parentElement;
    for (let i = 0; i < 8 && node; i += 1) {
      const marked = node.querySelector("[data-pollen-viewport]");
      if (marked) return marked;
      const view = [...node.querySelectorAll("div")].find((el) => el.getAttribute("aria-hidden") === "true" && String(el.className).includes("pointer-events-none") && String(el.className).includes("absolute"));
      if (view) {
        view.setAttribute("data-pollen-viewport", "1");
        return view;
      }
      node = node.parentElement;
    }
    return null;
  };

  const paint = () => {
    const view = viewport();
    if (!view) return;
    if (state.launchpad || !state.url) {
      view.querySelector("[data-pollen-page]")?.remove();
      return;
    }
    view.style.pointerEvents = "auto";
    let page = view.querySelector("[data-pollen-page]");
    if (!page) {
      view.innerHTML = pageHtml();
      page = view.querySelector("[data-pollen-page]");
    } else if (page.dataset.look !== state.look || page.dataset.narrow !== String(Boolean(state.emulation?.mobile))) {
      view.innerHTML = pageHtml();
      page = view.querySelector("[data-pollen-page]");
    }
    if (page) {
      page.dataset.look = state.look;
      page.dataset.narrow = String(Boolean(state.emulation?.mobile));
    }
    view.querySelectorAll("[data-pick]").forEach((el) => {
      const on = state.selected && state.selected.componentId === el.getAttribute("data-pick");
      const hot = state.inspecting && state.hover === el.getAttribute("data-pick");
      el.style.outline = on ? "2px solid #7c5cff" : hot ? "2px solid rgba(124,92,255,.7)" : "none";
      el.style.outlineOffset = "3px";
      el.style.cursor = state.inspecting ? "crosshair" : "";
    });
  };

  const pickFrom = (target) => {
    const el = target instanceof Element ? target.closest("[data-pick]") : null;
    return el;
  };

  document.addEventListener("mousemove", (event) => {
    if (!state.inspecting) return;
    const el = pickFrom(event.target);
    const id = el ? el.getAttribute("data-pick") : null;
    if (id !== state.hover) {
      state.hover = id;
      paint();
    }
  }, true);

  document.addEventListener("click", (event) => {
    if (!state.inspecting) return;
    const el = pickFrom(event.target);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    const r = el.getBoundingClientRect();
    const view = viewport()?.getBoundingClientRect();
    const frame = {
      x: Math.round(r.x - (view?.x ?? 0)),
      y: Math.round(r.y - (view?.y ?? 0)),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    const label = (el.textContent || "").trim().slice(0, 80);
    state.selected = {
      kind: "built_in_browser_element",
      id: "sel-" + el.getAttribute("data-pick"),
      provider: "cdp",
      componentId: el.getAttribute("data-pick"),
      url: state.url,
      title: state.title,
      sourceFile: null,
      sourceLine: null,
      frame,
      pixelFrame: frame,
      metadata: { label, text: label, selector: "[data-pick=" + el.getAttribute("data-pick") + "]", tagName: el.tagName, role: el.tagName === "BUTTON" ? "button" : "text" },
      screenshotDataUrl: null,
      selectedAt: new Date().toISOString(),
      label,
      text: label,
      selector: "[data-pick=" + el.getAttribute("data-pick") + "]",
      tagName: el.tagName,
      role: el.tagName === "BUTTON" ? "button" : "text",
    };
    state.inspecting = false;
    state.hover = null;
    paint();
    push();
    emit({ type: "selection", item: state.selected, status: status() });
  }, true);

  const ensureTab = () => {
    if (!state.tabId) state.tabId = "tab-pollen";
  };

  const navigate = (raw) => {
    const url = typeof raw === "string" ? raw : raw?.url;
    if (!url) return status();
    ensureTab();
    state.loading = true;
    state.url = url;
    state.title = "Pollen";
    state.launchpad = false;
    state.selected = null;
    push();
    state.loading = false;
    paint();
    push();
    return status();
  };

  const api = window.ade.builtInBrowser;
  api.getStatus = async () => status();
  api.onEvent = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  api.showPanel = async () => { state.visible = true; ensureTab(); push(); paint(); return {}; };
  api.setBounds = async (args = {}) => {
    state.bounds = { x: args.x ?? 0, y: args.y ?? 0, width: args.width ?? 0, height: args.height ?? 0 };
    state.visible = Boolean(args.visible);
    paint();
    return {};
  };
  api.createTab = async () => { ensureTab(); state.launchpad = !state.url; push(); return status(); };
  api.navigate = async (args) => navigate(args);
  api.reload = async () => { paint(); push(); return status(); };
  api.startInspect = async () => { state.inspecting = true; push(); paint(); return status(); };
  api.stopInspect = async () => { state.inspecting = false; state.hover = null; push(); paint(); return status(); };
  api.clearSelection = async () => { state.selected = null; paint(); push(); emit({ type: "selection-cleared", item: null, clearedAt: new Date().toISOString() }); return { ok: true }; };
  api.selectCurrent = async () => ({ item: state.selected });
  api.captureScreenshot = async () => ({ ok: false, reason: "unavailable" });
  api.setEmulation = async (args = {}) => {
    const preset = args.preset && args.preset !== "off" && args.preset !== "none" ? presets[args.preset] : null;
    if (!args.preset || args.preset === "off" || args.preset === "desktop" || args.preset === "none") state.emulation = null;
    else if (preset) state.emulation = { ...preset };
    else if (args.width && args.height) state.emulation = { presetId: "responsive", label: args.width + "×" + args.height, width: args.width, height: args.height, deviceScaleFactor: 1, mobile: Boolean(args.mobile), hasTouch: Boolean(args.mobile), userAgent: null };
    paint();
    push();
    return { tabId: state.tabId, emulation: state.emulation, presets: Object.values(presets), status: status() };
  };
  window.__pollenBrowser = {
    apply(look) { state.look = look; const view = viewport(); if (view) view.innerHTML = ""; paint(); },
    rect(id) {
      const el = document.querySelector('[data-pick="' + id + '"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    },
    state: () => ({ ...state, selected: state.selected }),
  };
  const tick = () => { paint(); requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
})()`;

async function clampPage(app) {
  await app.evaluate(`(() => {
    const page = document.querySelector("[data-pollen-page]");
    const view = page?.parentElement;
    if (!view) return;
    const rect = view.getBoundingClientRect();
    const scale = view.offsetWidth ? rect.width / view.offsetWidth : 1;
    const limit = window.innerWidth - 12;
    if (rect.right > limit && scale > 0) {
      const next = Math.max(240, view.offsetWidth - (rect.right - limit) / scale);
      view.style.setProperty("width", next + "px", "important");
    }
    view.style.setProperty("overflow", "hidden", "important");
  })()`);
}

async function shot(app, name) {
  await clampPage(app);
  await app.tools.mouse("mouseMoved", 40, 40);
  await wait(80);
  await app.screenshot(path.join(out, name));
}

const burstAt = {};
async function burst(app, name, count, gap = 70) {
  const dir = path.join(out, name);
  await fs.mkdir(dir, { recursive: true });
  for (let i = 0; i < count; i += 1) {
    const n = burstAt[name] ?? 0;
    burstAt[name] = n + 1;
    await clampPage(app);
    const { data } = await app.client.send("Page.captureScreenshot", { format: "jpeg", quality: 86 });
    await fs.writeFile(path.join(dir, `${String(n).padStart(3, "0")}.jpg`), Buffer.from(data, "base64"));
    if (gap) await wait(gap);
  }
}

async function clickRect(app, r) {
  await app.clickAt(r.cx, r.cy);
}

async function typeInto(app, text) {
  for (const char of text) {
    await app.tools.typeChar(char);
    await wait(28);
  }
}

const app = await startSession({ ...view, scale: 2 });
const marks = { cut, width: view.width, height: view.height, scale: 2, frames: {} };
try {
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });
  await app.open({
    route: "/work",
    params: { laneId: "lane-main", sessionId: "demo-chat-search" },
    hide: HIDE,
    film: true,
    settleMs: 600,
  });
  let ready = false;
  for (let i = 0; i < 50; i += 1) {
    ready = await app.evaluate(`Boolean(document.querySelector("button[aria-label='Start a new chat']")) && document.body.innerText.includes("Speed up product search")`);
    if (ready) break;
    await wait(250);
  }
  if (!ready) throw new Error("Work did not finish loading");
  await app.evaluate(await fs.readFile(POLYFILL_FILE, "utf8"));
  await app.evaluate(`(() => {
    const style = document.createElement("style");
    style.textContent = "[data-pollen-banner]{display:none !important}";
    document.head.appendChild(style);
    const sweep = () => {
      for (const el of document.body.querySelectorAll("*")) {
        const t = (el.textContent || "").trim();
        if (!t.includes("deleted lanes") || t.length > 180) continue;
        let node = el;
        for (let i = 0; i < 8 && node; i += 1) {
          const r = node.getBoundingClientRect();
          if (r.width > 400 && r.height > 24 && r.height < 80) { node.setAttribute("data-pollen-banner", "1"); break; }
          node = node.parentElement;
        }
      }
    };
    sweep();
    new MutationObserver(sweep).observe(document.body, { subtree: true, childList: true });
  })()`);
  // The search chat is only the boot path. Hide its transcript and title so the
  // story is the Pollen page, typed into this chat's real composer.
  await app.evaluate(`(() => {
    const style = document.createElement("style");
    style.textContent = "[data-pollen-hide]{visibility:hidden !important}";
    document.head.appendChild(style);
    const hide = () => {
      const needles = ["Speed up product search", "Can it forgive typos", "Product search takes", "Words now match", "Search now debounces", "workflow pane shows", "files changed", "file changed", "Inserted browser inspect context"];
      for (const el of document.body.querySelectorAll("*")) {
        if (el.closest("[data-testid='browser-toolbar-row']") || el.closest("[data-pollen-page]")) continue;
        const t = (el.textContent || "").trim();
        if (/^Working/.test(t) && t.length < 28 && !window.__pollenShowWorking) {
          el.setAttribute("data-pollen-hide", "1");
          continue;
        }
        const usage = /\\bran\\s+\\d/.test(t) || /\\b\\d{4,}\\b/.test(t) && t.length < 80;
        if (!needles.some((n) => t.includes(n)) && !usage) continue;
        if (t.includes("Make this button orange") || t.includes("The button is orange") || t.includes("Open the Pollen shop") || t.includes("beside this chat") || t.includes("localhost:5173")) continue;
        if (el.children.length > 4) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 10 || r.height > 320) continue;
        el.setAttribute("data-pollen-hide", "1");
      }
    };
    hide();
    new MutationObserver(hide).observe(document.body, { subtree: true, childList: true, characterData: true });
  })()`);
  await wait(200);
  await app.evaluate(`(() => {
    const hideToast = () => {
      for (const el of document.body.querySelectorAll("*")) {
        const t = (el.textContent || "").trim();
        if (t !== "Inserted browser inspect context." && !t.startsWith("Inserted browser inspect context.")) continue;
        if (t.length > 80) continue;
        let node = el;
        for (let i = 0; i < 5 && node; i += 1) {
          const r = node.getBoundingClientRect();
          if (r.width > 180 && r.height > 20 && r.height < 72) {
            node.style.setProperty("display", "none", "important");
            break;
          }
          node = node.parentElement;
        }
      }
    };
    hideToast();
    new MutationObserver(hideToast).observe(document.body, { subtree: true, childList: true, characterData: true });
  })()`);
  await app.evaluate(`(() => {
    const rename = () => {
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node = walk.nextNode();
      while (node) {
        if (node.nodeValue && node.nodeValue.includes("acme-shop")) node.nodeValue = node.nodeValue.split("acme-shop").join("Pollen");
        node = walk.nextNode();
      }
    };
    rename();
    new MutationObserver(rename).observe(document.body, { subtree: true, childList: true, characterData: true });
  })()`);

  const seedComposer = await app.need("seed composer", `() => [...document.querySelectorAll('textarea, [contenteditable="true"]')].find((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 80 && r.height > 20 && cs.visibility !== "hidden" && cs.display !== "none";
  }) || null`);
  await clickRect(app, seedComposer);
  await wait(120);
  await typeInto(app, "Open the Pollen shop page.");
  const seedSend = await app.rect(byLabel("Send", { prefix: true })) || await app.rect(byLabel("Send message", { prefix: true }));
  if (seedSend) await clickRect(app, seedSend);
  else await app.tools.press("Enter");
  await wait(350);
  const seedSession = await app.evaluate(`new URLSearchParams(location.search).get("sessionId") || "demo-chat-search"`);
  const seedReply = "The shop page can open beside this chat.";
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(seedSession)}, { type: "status", turnStatus: "started", turnId: "pollen-open" })`);
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(seedSession)}, { type: "text", text: ${JSON.stringify(seedReply)}, messageId: "pollen-open:m1", turnId: "pollen-open" })`);
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(seedSession)}, { type: "status", turnStatus: "completed", turnId: "pollen-open" })`);
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(seedSession)}, { type: "done", turnId: "pollen-open", status: "completed" })`);
  await wait(400);
  const seeded = await app.evaluate(`document.body.innerText.includes("Open the Pollen shop page") && document.body.innerText.includes("beside this chat")`);
  if (!seeded) {
    await shot(app, "debug-seed.png");
    throw new Error("Pollen chat seed did not appear");
  }

  const toolsBtn = await app.need("tools", byLabel("Open Tools pane"));
  console.log("tools button", toolsBtn);
  await clickRect(app, toolsBtn);
  await wait(500);
  let toolsOpen = await app.evaluate(`Boolean(document.querySelector('[aria-label="Close Tools pane"]'))`);
  if (!toolsOpen) {
    await app.evaluate(`document.querySelector('[aria-label="Open Tools pane"]')?.click()`);
    await wait(600);
    toolsOpen = await app.evaluate(`Boolean(document.querySelector('[aria-label="Close Tools pane"]'))`);
  }
  console.log("tools open", toolsOpen);
  await shot(app, "debug-tools.png");
  const browserTile = await app.need("browser tile", `() => {
    const hits = [...document.querySelectorAll("button, [role=button], div")].filter((el) => {
      const t = (el.textContent || "").trim();
      const r = el.getBoundingClientRect();
      return t === "Browser" && r.width > 40 && r.height > 20 && r.width < 280;
    });
    hits.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    return hits[0] || null;
  }`);
  await clickRect(app, browserTile);
  await wait(700);
  await shot(app, "browser-empty.png");

  // Widen the tools pane so the inspect control stays on the toolbar.
  const pane = await app.evaluate(`(() => {
    const row = document.querySelector('[data-testid="browser-toolbar-row"]');
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`);
  const inspectReady = await app.rect(byLabel("Select an element in the DAEX browser"));
  if (!inspectReady && pane && pane.x > (cut === "square" ? 460 : 700)) {
    const y = pane.y + 40;
    await app.tools.mouse("mouseMoved", pane.x + 2, y);
    await app.tools.mouse("mousePressed", pane.x + 2, y, { button: "left", clickCount: 1 });
    const target = cut === "square" ? 430 : 680;
    for (let x = pane.x; x > target; x -= 24) {
      await app.tools.mouse("mouseMoved", x, y);
      await wait(16);
    }
    await app.tools.mouse("mouseReleased", target, y, { button: "left", clickCount: 1 });
    await wait(400);
  }

  const urlBox = await app.need("url", `() => {
    const row = document.querySelector('[data-testid="browser-toolbar-row"]');
    return row ? row.querySelector("input") : null;
  }`);
  await clickRect(app, urlBox);
  await wait(120);
  await burst(app, "url", 1, 0);
  const urlText = "localhost:5173";
  for (let i = 0; i < urlText.length; i += 1) {
    await app.tools.typeChar(urlText[i]);
    await wait(40);
    await burst(app, "url", 1, 0);
  }
  await wait(80);
  await burst(app, "url", 1, 0);
  await app.tools.press("Enter");
  await wait(500);
  for (let i = 0; i < 20; i += 1) {
    const shown = await app.evaluate(`Boolean(document.querySelector("[data-pollen-page]"))`);
    if (shown) break;
    await wait(150);
  }
  const pageUp = await app.evaluate(`(() => { const el = document.querySelector("[data-pollen-page]"); if (!el) return false; const r = el.getBoundingClientRect(); return r.height > 120 && (el.textContent || "").includes("Pollen"); })()`);
  if (!pageUp) {
    await shot(app, "debug-no-page.png");
    throw new Error("Pollen page did not paint into the browser pane");
  }
  const readFit = () => app.evaluate(`(() => {
    const page = document.querySelector("[data-pollen-page]");
    const visit = [...(page?.querySelectorAll("span") || [])].find((el) => el.textContent === "Visit");
    const r = visit?.getBoundingClientRect();
    const handle = [...document.querySelectorAll('[role="separator"][aria-orientation="vertical"]')]
      .map((el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height, cx: b.x + b.width / 2, cy: b.y + b.height / 2 }; })
      .sort((a, b) => b.x - a.x)[0] || null;
    return { visitRight: r ? r.right : null, win: window.innerWidth, pageRight: page ? page.getBoundingClientRect().right : null, handle };
  })()`);
  await clampPage(app);
  await wait(120);
  const pageFit = await readFit();
  console.log("page fit", pageFit);
  if (!pageFit.visitRight || pageFit.visitRight > pageFit.win - 8) {
    await shot(app, "debug-clip.png");
    throw new Error("Pollen page is clipped: " + JSON.stringify(pageFit));
  }
  await shot(app, "page-before.png");
  await burst(app, "open", 6, 60);

  // Device size, then back to the desktop layout for the selection.
  const device = await app.rect(byLabel("Browser device preset", { prefix: true }));
  if (device) {
    marks.device = device;
    await clickRect(app, device);
    await wait(350);
    const phone = await app.rect(byText("[role=menuitem], [role=option], button, div", "^iPhone 17$", { maxLen: 16 }));
    if (phone) {
      await clickRect(app, phone);
      await wait(500);
      await shot(app, "page-phone.png");
      await clickRect(app, device);
      await wait(300);
      const desktop = await app.rect(byText("[role=menuitem], [role=option], button, div", "^Desktop$", { maxLen: 16 }));
      if (desktop) await clickRect(app, desktop);
      await wait(400);
    } else {
      const menu = await app.evaluate(`document.body.innerText.slice(0, 400)`);
      console.log("device menu missing phone", menu.includes("iPhone"), menu.includes("Desktop"));
      await app.tools.press("Escape");
    }
  }
  await shot(app, "page-desktop.png");

  const inspect = await app.need("inspect", byLabel("Select an element in the DAEX browser"));
  marks.inspect = inspect;
  await clickRect(app, inspect);
  await wait(300);
  const inspecting = await app.evaluate(`Boolean(document.querySelector('[aria-label="Stop selecting elements"]'))`);
  if (!inspecting) {
    await shot(app, "debug-inspect.png");
    throw new Error("Inspect mode did not turn on");
  }
  await burst(app, "inspect", 4, 50);

  let order = null;
  for (let i = 0; i < 20; i += 1) {
    order = await app.evaluate(`window.__pollenBrowser.rect("order")`);
    if (order) break;
    await wait(100);
  }
  if (!order) throw new Error("Order button missing");
  marks.order = order;
  await app.tools.mouse("mouseMoved", order.cx, order.cy);
  await wait(180);
  await burst(app, "hover", 4, 50);
  await app.clickAt(order.cx, order.cy);
  await wait(500);
  let selected = await app.evaluate(`window.__pollenBrowser.state().selected`);
  if (!selected) {
    await app.evaluate(`document.querySelector('[data-pick="order"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))`);
    await wait(400);
    selected = await app.evaluate(`window.__pollenBrowser.state().selected`);
  }
  if (!selected) {
    await shot(app, "debug-select.png");
    throw new Error("Buy button was not selected");
  }
  await wait(400);
  const attached = await app.evaluate(`Boolean(document.querySelector("[data-built-in-browser-context-id]")) || document.body.innerText.includes("Inserted browser inspect context")`);
  if (!attached) {
    await shot(app, "debug-chip.png");
    throw new Error("Selected element did not attach to the composer");
  }
  const chip = await app.evaluate(`Boolean(document.querySelector("[data-built-in-browser-context-id]")) || /Buy/.test(document.querySelector("textarea")?.parentElement?.innerText || "")`);
  await shot(app, "selected.png");
  await burst(app, "select", 6, 60);
  marks.chipSeen = chip;

  const composer = await app.need("composer", `() => [...document.querySelectorAll('textarea, [contenteditable="true"]')].find((el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 80 && r.height > 20 && cs.visibility !== "hidden" && cs.display !== "none";
  }) || null`);
  marks.composer = composer;
  await clickRect(app, composer);
  await wait(150);
  const ask = "Make this button orange and say Order flowers";
  await burst(app, "ask", 1, 0);
  for (let i = 0; i < ask.length; i += 1) {
    await app.tools.typeChar(ask[i]);
    if (i % 2 === 0) await burst(app, "ask", 1, 0);
  }
  await shot(app, "asked.png");

  const send = await app.rect(byLabel("Send", { prefix: true })) || await app.rect(byLabel("Send message", { prefix: true }));
  if (send) {
    marks.send = send;
    await clickRect(app, send);
  } else {
    await app.tools.press("Enter");
  }
  await wait(400);
  const sessionId = await app.evaluate(`new URLSearchParams(location.search).get("sessionId") || "demo-chat-search"`);
  marks.sessionId = sessionId;
  const turnId = "pollen-turn";
  const reply = "The button is orange and says Order flowers.";
  await app.evaluate(`window.__pollenShowWorking = true`);
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(sessionId)}, { type: "status", turnStatus: "started", turnId: ${JSON.stringify(turnId)} })`);
  await app.evaluate(`document.querySelectorAll("[data-pollen-hide]").forEach((el) => { if (/^Working/.test((el.textContent || "").trim())) el.removeAttribute("data-pollen-hide"); })`);
  await wait(280);
  await shot(app, "working.png");
  await burst(app, "work", 8, 70);
  await burst(app, "reply", 1, 0);
  for (let i = 0; i < reply.length; i += 8) {
    const piece = reply.slice(i, i + 8);
    await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(sessionId)}, { type: "text", text: ${JSON.stringify(piece)}, messageId: "pollen-turn:m1", turnId: "pollen-turn" })`);
    await burst(app, "reply", 1, 0);
    await wait(40);
  }
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(sessionId)}, { type: "status", turnStatus: "completed", turnId: "pollen-turn" })`);
  await app.evaluate(`window.__adeMockEmitChatEvent(${JSON.stringify(sessionId)}, { type: "done", turnId: "pollen-turn", status: "completed" })`);
  await wait(400);
  const replyShown = await app.evaluate(`document.body.innerText.includes("The button is orange and says Order flowers")`);
  if (!replyShown) {
    await shot(app, "debug-reply.png");
    throw new Error("Reply did not appear in the chat");
  }
  await shot(app, "replied.png");

  await app.evaluate(`window.__pollenBrowser.apply("after")`);
  await wait(250);
  const updated = await app.evaluate(`(() => { const el = document.querySelector('[data-pick="order"]'); const r = el?.getBoundingClientRect(); const hero = document.querySelector('[data-pick="hero"]')?.textContent || ""; return { text: el?.textContent || "", h: r?.height || 0, hero, bg: el ? getComputedStyle(el).backgroundColor : "" }; })()`);
  if (!updated.text.includes("Order flowers") || updated.h < 20 || !updated.hero.includes("Flowers for the week")) {
    await shot(app, "debug-update.png");
    throw new Error("Page did not update: " + JSON.stringify(updated));
  }
  await burst(app, "update", 8, 70);
  await shot(app, "page-after.png");

  const crop = await app.evaluate(`(() => {
    const tools = document.querySelector('[aria-label="Close Tools pane"], [aria-label="Open Tools pane"]');
    const chat = document.querySelector('[placeholder*="vibecode"], textarea, [contenteditable="true"]');
    const side = [...document.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") || "") === "Start a new chat");
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  })()`);
  marks.crop = crop;
  marks.inspectOn = inspecting;
  marks.pane = await app.evaluate(`(() => {
    const row = document.querySelector('[data-testid="browser-toolbar-row"]');
    if (!row) return null;
    let node = row;
    for (let n = 0; n < 8 && node; n += 1) {
      const r = node.getBoundingClientRect();
      if (r.width > 280 && r.height > 400) return { x: r.x, y: r.y, w: r.width, h: r.height };
      node = node.parentElement;
    }
    return null;
  })()`);
  await fs.writeFile(path.join(out, "marks.json"), JSON.stringify(marks, null, 2));
  console.log("browser-point capture", cut, marks.crop, "chip", marks.chipSeen);
} finally {
  await app.close();
}
