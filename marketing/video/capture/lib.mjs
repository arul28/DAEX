/**
 * The DAEX video kit's capture layer.
 *
 * It drives the REAL DAEX desktop renderer (the browser preview on the demo
 * snapshot, `apps/desktop` `vite` + `scripts/demo/build-demo-snapshot.mjs`)
 * in headless Chrome with real pointer and keyboard input, and saves a JPEG
 * per step at 2x. Every pixel in a frame is the real app; only the state is
 * scripted (demo project "acme-shop", prepared replies on a hand-moved clock,
 * `?mock*` preview switches).
 *
 * Per shot it writes `public/captures/<shot>/NNNN.jpg` and `<shot>.json`:
 *   { name, width, height, scale, frames, cursor: [[x, y, flags]], marks: { label: { f, ...rects } } }
 * Rects are in CSS pixels of the app viewport; the Remotion side multiplies by
 * `scale` to crop panels out of the frames.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, pageTools, wait } from "../../../apps/desktop/scripts/demo/cdp.mjs";

export { wait };

const here = path.dirname(fileURLToPath(import.meta.url));
export const CAPTURES = path.resolve(here, "../public/captures");

/** Things that are true in the app but noise in a video: toasts, nudges, invite banners, stat widgets with numbers, emails. */
const DEFAULT_HIDE = [
  { text: "^Studio Mac froze", up: "fixed" },
  { text: "^Suggestion", up: "fixed" },
  { text: "^Invite friends", up: "row" },
  { text: "^Import your chats", up: "pill" },
  { text: "@example\\.com", up: "self" },
  { text: "vs last week", up: "card" },
];

/**
 * Runs in the page: hides matching UI now and whenever it appears again.
 * `up`: "fixed" walks up to the nearest fixed/absolute box; "card" to the first ancestor wider than 500px;
 * "row"/"pill" to the first ancestor with a border radius; "self" hides the element only.
 */
function hideScript(rules, extraCss) {
  return `(() => {
    const rules = ${JSON.stringify(rules)};
    const style = document.createElement("style");
    style.textContent = ${JSON.stringify(extraCss)};
    document.head.appendChild(style);
    const pick = (el, up) => {
      if (up === "self") return el;
      let node = el;
      for (let i = 0; i < 14 && node && node !== document.body; i += 1) {
        const cs = getComputedStyle(node);
        const r = node.getBoundingClientRect();
        if (up === "fixed" && (cs.position === "fixed" || cs.position === "absolute") && r.width > 200) return node;
        if (up === "card" && r.width > 500 && r.height > 120) return node;
        if ((up === "row" || up === "pill") && parseFloat(cs.borderRadius) > 4 && r.width > 120) return node;
        node = node.parentElement;
      }
      return null;
    };
    const sweep = () => {
      for (const rule of rules) {
        const re = new RegExp(rule.text);
        // Text nodes, plus leaf elements whose text is split across several nodes.
        const hits = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let t;
        while ((t = walker.nextNode())) if (re.test(t.textContent || "")) hits.push(t.parentElement);
        for (const el of document.body.querySelectorAll("*")) {
          if (el.children.length === 0 && el.childNodes.length > 1 && re.test(el.textContent || "")) hits.push(el);
        }
        for (const hit of hits) {
          const target = pick(hit, rule.up);
          if (target && target.dataset.videoHidden !== "1") {
            target.dataset.videoHidden = "1";
            // "remove" takes the line out of the layout (and out of isolated cutouts); the default keeps its space.
            if (rule.remove) target.style.setProperty("display", "none", "important");
            else target.style.setProperty("visibility", "hidden", "important");
          }
        }
      }
    };
    sweep();
    // Once per frame at most, before paint, so a hidden line never shows in a capture.
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        sweep();
      });
    };
    new MutationObserver(schedule).observe(document.body, { subtree: true, childList: true, characterData: true });
  })()`;
}

export async function startSession({ base = "http://127.0.0.1:5191", width = 1600, height = 1000, scale = 2 } = {}) {
  const chrome = await launchChrome({ width, height });
  const { client } = chrome;
  const tools = pageTools(client);
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
  const pointer = { x: width * 0.72, y: height * 0.82, visible: false, click: false };

  /*
   * Device screens: the iPhone and Mac panes are real DAEX components fed by
   * the preview's stream (a test picture drawn on an OffscreenCanvas, then
   * WebCodecs). This wraps \`VideoFrame\` so each frame first gets a demo-app
   * picture drawn on that canvas; the real decoder, phone frame and pane
   * draw the rest. Portrait canvases are the iPhone, landscape the Mac.
   */
  await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    const S = window.__videoScreens = { imgs: {}, ios: null, mac: null };
    const Orig = window.VideoFrame;
    if (!Orig) return;
    window.VideoFrame = new Proxy(Orig, { construct(T, args) {
      try {
        const src = args[0];
        if (typeof OffscreenCanvas !== "undefined" && src instanceof OffscreenCanvas) {
          const im = S.imgs[S[src.width > src.height ? "mac" : "ios"]];
          if (im) src.getContext("2d").drawImage(im, 0, 0, src.width, src.height);
        }
      } catch {}
      return Reflect.construct(T, args);
    } });
  })()` });

  /**
   * Opens the app. `params`: preview switches (`mockIosLive: 1`). `route`: "/work".
   * `scene`: the window picture mode ("plain" | "gradient" | "image"). `hide`: extra hide rules.
   */
  async function open({ route = "/work", params = {}, scene = "plain", hide = [], css = "", film = true, settleMs = 1500 } = {}) {
    const url = new URL(route, base);
    if (film) url.searchParams.set("demoFilm", "1");
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    await client.send("Page.navigate", { url: url.toString() });
    for (let i = 0; i < 150; i += 1) {
      await wait(200);
      const ready = await tools.evaluate(route.startsWith("/settings")
        ? `Boolean(document.querySelector("button[aria-label='Settings']"))`
        : `Boolean(document.querySelector("button[aria-label='Start a new chat']")) && !document.body.innerText.includes("Loading chats")`).catch(() => false);
      if (ready) break;
    }
    await tools.evaluate(`(async () => {
      const m = await import("/state/appStore.ts");
      const sp = await import("/scene/scenePreferences.ts");
      m.useAppStore.getState().setInterfacePreferences({ scene: { ...sp.DEFAULT_SCENE_PREFERENCES, mode: ${JSON.stringify(scene)}, texture: "none", choiceMade: true } });
    })()`).catch(() => {});
    await tools.evaluate(hideScript([...DEFAULT_HIDE, ...hide], css));
    await tools.mouse("mouseMoved", pointer.x, pointer.y);
    await wait(settleMs);
  }

  const evaluate = (js) => tools.evaluate(js);

  /** Loads demo-app pictures (name -> png path) for the device panes. */
  async function loadScreens(map) {
    for (const [name, file] of Object.entries(map)) {
      const b64 = (await fs.readFile(file)).toString("base64");
      await tools.evaluate(`(async () => { const b = await (await fetch("data:image/png;base64,${b64}")).blob(); window.__videoScreens.imgs[${JSON.stringify(name)}] = await createImageBitmap(b); })()`);
    }
  }
  /** Shows a loaded picture on the iPhone ("ios") or Mac ("mac") stream from the next frame on. */
  const setScreen = (kind, name) => tools.evaluate(`window.__videoScreens[${JSON.stringify(kind)}] = ${JSON.stringify(name)}`);

  async function rect(finder) {
    return tools.evaluate(`(() => { const el = (${finder})(); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; })()`);
  }

  async function need(label, finder, tries = 60) {
    for (let i = 0; i < tries; i += 1) {
      const r = await rect(finder);
      if (r && r.w > 0) return r;
      await wait(100);
    }
    throw new Error(`not found: ${label}`);
  }

  /*
   * Isolated parts: a part is one real component cut out of the page with a
   * transparent background (everything else is made invisible for the
   * screenshot), so it can float on any stage with its own rounded corners.
   * `box` is a fixed clip rect in CSS px, so frames of a part line up.
   */
  const ISO_CSS = `html.video-iso, html.video-iso body, html.video-iso #root { background: transparent !important; }
    html.video-iso * { visibility: hidden !important; transition: none !important; }
    html.video-iso [data-video-iso], html.video-iso [data-video-iso] *:not([data-video-hidden="1"]):not([data-video-hidden="1"] *) { visibility: visible !important; }
    html.video-iso [data-video-iso] { box-shadow: none !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }`;
  let isoReady = false;
  async function isoCapture(finder, box, file) {
    if (!isoReady) {
      await tools.evaluate(`(() => { const st = document.createElement("style"); st.textContent = ${JSON.stringify(ISO_CSS)}; document.head.appendChild(st); })()`);
      await client.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
      isoReady = true;
    }
    const rect = await tools.evaluate(`(() => {
      document.querySelectorAll("[data-video-iso]").forEach((e) => e.removeAttribute("data-video-iso"));
      const found = (${finder})();
      const list = found ? (Array.isArray(found) ? found : [found]) : [];
      list.forEach((el) => el.setAttribute("data-video-iso", "1"));
      document.documentElement.classList.add("video-iso");
      if (!list.length) return null;
      const r = list[0].getBoundingClientRect();
      return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
    })()`);
    const { data: b64 } = await client.send("Page.captureScreenshot", { format: "png", clip: { x: box[0], y: box[1], width: box[2], height: box[3], scale: 1 } });
    await tools.evaluate(`document.documentElement.classList.remove("video-iso")`);
    await fs.writeFile(file, Buffer.from(b64, "base64"));
    return rect;
  }

  /** A shot: a folder of frames plus its JSON. With `parts`, each frame saves one transparent PNG per part instead of the page. */
  function shot(name, { parts = null } = {}) {
    const dir = path.join(CAPTURES, name);
    const data = { name, width, height, scale, frames: 0, cursor: [], marks: {}, ...(parts ? { parts: Object.fromEntries(parts.map((p) => [p.name, { box: p.box, rects: [] }])) } : {}) };
    let lastFile = null;
    const record = () => {
      data.cursor.push([Math.round(pointer.x), Math.round(pointer.y), (pointer.visible ? 1 : 0) | (pointer.click ? 2 : 0)]);
      pointer.click = false;
      data.frames += 1;
    };
    const s = {
      data,
      async start() {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.mkdir(dir, { recursive: true });
        for (const p of parts ?? []) await fs.mkdir(path.join(dir, p.name), { recursive: true });
      },
      async frame() {
        const n = String(data.frames).padStart(4, "0");
        if (parts) {
          for (const p of parts) {
            const rect = await isoCapture(p.finder, p.box, path.join(dir, p.name, `${n}.png`));
            data.parts[p.name].rects.push(rect);
          }
          lastFile = n;
          record();
          return;
        }
        const { data: b64 } = await client.send("Page.captureScreenshot", { format: "jpeg", quality: 93, optimizeForSpeed: true });
        const file = path.join(dir, `${n}.jpg`);
        await fs.writeFile(file, Buffer.from(b64, "base64"));
        lastFile = file;
        record();
      },
      async hold(count) {
        for (let i = 0; i < count; i += 1) {
          const n = String(data.frames).padStart(4, "0");
          if (parts) {
            for (const p of parts) {
              await fs.copyFile(path.join(dir, p.name, `${lastFile}.png`), path.join(dir, p.name, `${n}.png`));
              const rects = data.parts[p.name].rects;
              rects.push(rects[rects.length - 1]);
            }
          } else {
            await fs.copyFile(lastFile, path.join(dir, `${n}.jpg`));
          }
          record();
        }
      },
      async frames(count, gapMs = 40) {
        for (let i = 0; i < count; i += 1) {
          await s.frame();
          if (gapMs) await wait(gapMs);
        }
      },
      /** A named moment; extra values (rects as [x, y, w, h]) let the composition line things up with the app. */
      mark(label, extra = {}) {
        data.marks[label] = { f: data.frames, ...extra };
      },
      /** Glides the pointer; the app gets one real move at the end so menus on the way do not open. */
      async moveTo(x, y, steps = 10) {
        pointer.visible = true;
        const from = { x: pointer.x, y: pointer.y };
        for (let i = 1; i <= steps; i += 1) {
          const t = i / steps;
          const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
          pointer.x = from.x + (x - from.x) * e;
          pointer.y = from.y + (y - from.y) * e;
          if (i < steps && lastFile) {
            await s.hold(1);
            continue;
          }
          await tools.mouse("mouseMoved", pointer.x, pointer.y);
          await wait(40);
          await s.frame();
        }
      },
      async click() {
        await tools.mouse("mousePressed", pointer.x, pointer.y, { button: "left", clickCount: 1 });
        await tools.mouse("mouseReleased", pointer.x, pointer.y, { button: "left", clickCount: 1 });
        pointer.click = true;
      },
      async type(text, { perFrame = 1 } = {}) {
        let n = 0;
        for (const char of text) {
          await tools.typeChar(char);
          n += 1;
          if (n % perFrame === 0) {
            await wait(16);
            await s.frame();
          }
        }
        await wait(30);
        await s.frame();
      },
      async key(name, settle = 2) {
        await tools.press(name);
        await wait(60);
        await s.frames(settle, 30);
      },
      /** Moves the prepared reply clock one step per frame until done (or `until` says stop). */
      async play({ stepMs = 140, max = 400, until = null, onFrame = null } = {}) {
        let steps = 0;
        let pending = await tools.evaluate("window.__adeDemoFilm ? window.__adeDemoFilm.pending() : 0");
        while (pending > 0 && steps < max) {
          pending = await tools.evaluate(`window.__adeDemoFilm.advance(${stepMs})`);
          await wait(70);
          await s.frame();
          steps += 1;
          if (onFrame) await onFrame(steps);
          if (until && (await until(steps))) break;
        }
        return pending;
      },
      hidePointer() {
        pointer.visible = false;
      },
      async save() {
        await fs.writeFile(path.join(CAPTURES, `${name}.json`), JSON.stringify(data) + "\n");
        console.log(`[capture] ${name}: ${data.frames} frames`);
      },
    };
    return s;
  }

  /** One transparent PNG of a component (logos, static cards). Returns its rect. */
  async function isoStill(finder, file, pad = 24) {
    const r = await tools.evaluate(`(() => { const f = (${finder})(); const el = Array.isArray(f) ? f[0] : f; if (!el) return null; const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
    if (!r) throw new Error(`isoStill: not found for ${file}`);
    const box = [r[0] - pad, r[1] - pad, r[2] + pad * 2, r[3] + pad * 2];
    await fs.mkdir(path.dirname(file), { recursive: true });
    await isoCapture(finder, box, file);
    return r.map(Math.round);
  }

  async function screenshot(file) {
    const { data } = await client.send("Page.captureScreenshot", { format: "png" });
    await fs.writeFile(file, Buffer.from(data, "base64"));
  }

  /** Clicks in the page without recording (setup steps between shots). */
  async function clickAt(x, y) {
    await tools.mouse("mouseMoved", x, y);
    await tools.mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
    await tools.mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
    pointer.x = x;
    pointer.y = y;
  }

  return { client, tools, pointer, open, evaluate, loadScreens, setScreen, isoStill, rect, need, shot, screenshot, clickAt, close: () => chrome.close() };
}

/* ── Finders (strings evaluated in the page) ─────────────────────────── */

export const byLabel = (label, { prefix = false, last = false } = {}) => `() => {
  const all = [...document.querySelectorAll("[aria-label]")].filter((el) => {
    const a = el.getAttribute("aria-label") || "";
    const r = el.getBoundingClientRect();
    return (${prefix} ? a.startsWith(${JSON.stringify(label)}) : a === ${JSON.stringify(label)}) && r.width > 0 && r.height > 0;
  });
  return ${last ? "all[all.length - 1]" : "all[0]"} ?? null;
}`;

export const byText = (selector, pattern, { last = false, maxLen = 80 } = {}) => `() => {
  const re = new RegExp(${JSON.stringify(pattern)});
  const all = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((el) => {
    const t = (el.textContent || "").trim();
    const r = el.getBoundingClientRect();
    return re.test(t) && t.length <= ${maxLen} && r.width > 0 && r.height > 0 && el.dataset.videoHidden !== "1";
  });
  return ${last ? "all[all.length - 1]" : "all[0]"} ?? null;
}`;

export const rectList = (r) => [Math.round(r.x), Math.round(r.y), Math.round(r.w), Math.round(r.h)];
