/**
 * Captures the lumen-lanterns automations promo: templates, builder, PR review,
 * and the agent chat. Wide and square windows are filmed separately.
 *
 *   node ../../apps/desktop/scripts/demo/build-demo-snapshot.mjs
 *   node capture/promo/lumen-snapshot.mjs
 *   node capture/promo/automations.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startSession, wait } from "../lib.mjs";
import { PROMO_HIDE } from "./hide.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../public/promo/automations");

const HIDE = [
  ...PROMO_HIDE,
  { text: "Usage limit reached", up: "self" },
  { text: "no longer tracked", up: "fixed" },
  { text: "Restored your unsaved", up: "fixed" },
  { text: "IN\\d+/OUT\\d+", up: "self" },
];

const CSS = `
  [aria-label^="Usage"],
  [aria-label="Connections and usage"],
  [aria-label^="Connections and usage"],
  [aria-label^="Connections"] { visibility: hidden !important; }
  [role="tooltip"],
  [data-radix-popper-content-wrapper] { display: none !important; }
`;

const cutName = process.env.CUT === "square" ? "square" : "wide";
// Narrow windows keep each component small enough to scale past 28px body text.
const width = cutName === "square" ? 800 : 1100;
const height = 1100;
const out = path.join(root, cutName);

const smallest = (test, maxH = 900) => `() => {
  const hits = [...document.querySelectorAll("*")].filter((el) => {
    const t = el.textContent || "";
    const r = el.getBoundingClientRect();
    return (${test})(t, r) && r.width > 40 && r.height > 24 && r.height < ${maxH} && r.width < 1400;
  });
  hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
  return hits[0] || null;
}`;

async function waitFor(app, text, tries = 80) {
  for (let i = 0; i < tries; i += 1) {
    const ok = await app.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
    if (ok) return;
    await wait(250);
  }
  throw new Error(`missing text: ${text}`);
}

async function sidebarOpen(app) {
  return app.evaluate(`(() => {
    const rail = [...document.querySelectorAll("aside, nav, div")].find((el) => {
      const t = (el.textContent || "").replace(/\\s+/g, " ");
      const r = el.getBoundingClientRect();
      return r.x < 8 && r.width > 180 && r.width < 520 && r.height > 280 && (/Active waits/.test(t) || /Price the paper shades/.test(t) || /Search, or label/.test(t) || /Merged/.test(t));
    });
    return Boolean(rail);
  })()`);
}

async function setSidebar(app, open) {
  for (let i = 0; i < 3; i += 1) {
    const isOpen = await sidebarOpen(app);
    if (isOpen === open) return;
    await app.evaluate(`(() => {
      const close = document.querySelector('button[aria-label="Close sidebar"]');
      const toggle = document.querySelector('button[aria-label="Toggle sidebar"]');
      (close || toggle)?.click();
    })()`);
    await wait(320);
  }
}

async function hidePrRail(app) {
  await app.evaluate(`(() => {
    for (const label of ["Close panel", "Merge status", "Comment", "Add reaction"]) {
      const btn = document.querySelector('[aria-label="' + label + '"]');
      let node = btn;
      for (let i = 0; i < 5 && node; i += 1) {
        const r = node.getBoundingClientRect();
        if (r.width > 36 && r.width < 90 && r.height > 180) {
          node.style.setProperty("visibility", "hidden", "important");
          break;
        }
        node = node.parentElement;
      }
    }
  })()`);
}

async function hideNoise(app) {
  await app.evaluate(`(() => {
    const bad = /no longer tracked|Restored your unsaved|when a model runs out|Usage limit reached|Keep going when a model|Fork or brief|IN\\s*\\d+\\s*\\/\\s*OUT\\s*\\d+|\\bIN\\d+\\b|\\bOUT\\d+\\b/i;
    for (const el of document.body.querySelectorAll("*")) {
      const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
      const r = el.getBoundingClientRect();
      if (!bad.test(t) || r.width < 8 || r.height < 8) continue;
      if (t.length > 180 && r.height > 90) continue;
      const banner = /no longer tracked|unsaved/i.test(t);
      let node = el;
      if (banner) {
        for (let i = 0; i < 6 && node.parentElement; i += 1) {
          const r2 = node.parentElement.getBoundingClientRect();
          if (r2.height > 180 || r2.width < 280) break;
          node = node.parentElement;
        }
      }
      node.style.setProperty("visibility", "hidden", "important");
      if (banner) node.style.setProperty("display", "none", "important");
    }
    for (const btn of document.querySelectorAll("button")) {
      const card = btn.parentElement;
      if (!card || !/Use template/.test(btn.textContent || "")) continue;
      const visible = (card.textContent || "").replace(/Use template/g, "").trim();
      if (visible.length < 8) card.style.setProperty("display", "none", "important");
    }
    for (const el of document.querySelectorAll('[aria-label^="Usage"], [aria-label^="Connections"]')) {
      const box = el.closest("div") || el;
      box.style.setProperty("visibility", "hidden", "important");
      el.style.setProperty("visibility", "hidden", "important");
    }
    for (const el of document.querySelectorAll("button, a, span, div")) {
      const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || r.height > 48 || r.width > 280) continue;
      if (t === "via relay" || t === "GitHub via relay" || /^Scouts\\s*\\d+$/.test(t)) {
        el.style.setProperty("visibility", "hidden", "important");
      }
    }
    for (const el of document.querySelectorAll('[aria-label="Claude"], [aria-label="Cursor"], [aria-label="GithubCopilot"], [aria-label="opencode"], [aria-label="OpenAI"]')) {
      const row = el.parentElement;
      if (row) row.style.setProperty("visibility", "hidden", "important");
    }
  })()`);
}

async function saveShot(app, name, finder, pad = 10) {
  const file = path.join(out, `${name}.png`);
  const rect = await app.isoStill(finder, file, pad);
  return { file: `${cutName}/${name}.png`, x: rect[0], y: rect[1], w: rect[2], h: rect[3] };
}

const boxOf = (rect, pad = 8) => {
  if (!rect) return null;
  const x = Math.max(0, Math.round(rect.x - pad));
  const y = Math.max(0, Math.round(rect.y - pad));
  return { x, y, w: Math.round(rect.w + pad * 2), h: Math.round(rect.h + pad * 2) };
};

async function measure(app, source) {
  return app.evaluate(source);
}

async function closeReviewPopups(app) {
  await app.evaluate(`(() => {
    const dialog = [...document.querySelectorAll("div")].find((el) => {
      const t = el.textContent || "";
      const r = el.getBoundingClientRect();
      return t.includes("Changes requested") && t.includes("Address in chat") && r.width > 180 && r.width < 520 && r.height > 140 && r.height < 520;
    });
    const close = dialog && [...dialog.querySelectorAll("button")].find((el) => /close/i.test((el.getAttribute("aria-label") || "") + (el.textContent || "")));
    close?.click();
  })()`);
  await wait(200);
}

async function clickText(app, pattern, maxLen = 48) {
  const hit = await app.evaluate(`(() => {
    const re = new RegExp(${JSON.stringify(pattern)});
    const hits = [...document.querySelectorAll("button, a, [role=button], input, textarea")].filter((el) => {
      const t = ((el.getAttribute("aria-label") || "") + " " + (el.textContent || "") + " " + (el.value || "")).trim();
      const r = el.getBoundingClientRect();
      return re.test(t) && t.length <= ${maxLen} && r.width > 8 && r.height > 8;
    });
    hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    const el = hits[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!hit) throw new Error(`click missed ${pattern}`);
  await app.clickAt(hit.x, hit.y);
  return hit;
}

async function liveContentCrop(app) {
  const bits = await measure(app, `(() => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const composer = [...document.querySelectorAll("textarea, [contenteditable=true]")].map((el) => el.getBoundingClientRect()).sort((a, b) => b.y - a.y)[0];
    const limit = composer ? composer.y - 16 : window.innerHeight - 24;
    const nodes = [...document.querySelectorAll("div, p, span, li, button")].filter((el) => {
      const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 12 || r.height > 190 || r.bottom > limit || r.top < 48) return false;
      if (r.x < 200) return false;
      return /A review was submitted on PR|paper glow|Thought|Working|catalog\\/lanterns|dusk line|dusk card|previous tool/.test(t) && t.length < 640;
    });
    if (!nodes.length) return null;
    let x1 = Infinity, y1 = Infinity, x2 = 0, y2 = 0;
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      x1 = Math.min(x1, r.x);
      y1 = Math.min(y1, r.y);
      x2 = Math.max(x2, r.right);
      y2 = Math.max(y2, r.bottom);
    }
    return { x: x1, y: y1, w: x2 - x1, h: y2 - y1, composerY: limit };
  })()`);
  if (!bits) return null;
  return boxOf({ x: bits.x, y: bits.y, w: bits.w, h: bits.h }, 18);
}

const app = await startSession({ width, height, scale: 2 });
const manifest = { cut: cutName, width, height, scale: 2, parts: {}, frames: {} };

try {
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });

  await app.open({ route: "/automations/templates", hide: HIDE, css: CSS, film: false, settleMs: 1800 });
  await waitFor(app, "Fix review comments");
  if (cutName === "square") await setSidebar(app, false);
  await app.evaluate(`(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => (el.textContent || "").includes("Fix review comments"));
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    if (r.top < 72 || r.bottom > window.innerHeight - 24) btn.scrollIntoView({ block: "center", inline: "nearest" });
  })()`);
  await wait(400);
  await hideNoise(app);
  await app.screenshot(path.join(out, "templates.png"));
  manifest.parts.template = await saveShot(
    app,
    "template",
    smallest(`(t, r) => t.includes("Fix review comments") && t.includes("Use template") && r.width > 160 && r.width < 720 && r.height > 120 && r.height < 460`, 480),
    8,
  );
  manifest.crops = {
    template: boxOf(manifest.parts.template, 10),
  };
  const reviewUse = await app.evaluate(`(() => {
    const btn = [...document.querySelectorAll("button")].find((el) => {
      const t = el.textContent || "";
      const r = el.getBoundingClientRect();
      return t.includes("Fix review comments") && t.includes("Use template") && r.width > 180 && r.height > 80;
    });
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.x + r.width * 0.72, y: r.y + r.height * 0.82 };
  })()`);
  if (!reviewUse) throw new Error("Fix review comments template button missing");
  manifest.clicks = { useTemplate: reviewUse };
  await app.screenshot(path.join(out, "templates-before.png"));
  await app.clickAt(reviewUse.x, reviewUse.y);
  await wait(900);
  await waitFor(app, "PR review submitted");
  await setSidebar(app, true);
  await hideNoise(app);
  await app.screenshot(path.join(out, "builder.png"));
  manifest.crops.details = boxOf(await measure(app, `(() => {
    const hits = [...document.querySelectorAll("section, div")].filter((el) => {
      const t = el.textContent || "";
      const r = el.getBoundingClientRect();
      return t.includes("Name and describe") && t.includes("Enabled") && r.width > 220 && r.height > 160 && r.height < 520;
    });
    hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
    const el = hits[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })()`), 10);
  if (!manifest.crops.details) throw new Error("details card missing");

  const nameBox = await app.evaluate(`(() => {
    const inputs = [...document.querySelectorAll("input, textarea")].filter((el) => (el.value || "") === "Fix review comments");
    const el = inputs[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + 24, y: r.y + r.height / 2 };
  })()`);
  if (!nameBox) throw new Error("template name field missing");
  manifest.clicks.name = nameBox;
  await app.clickAt(nameBox.x, nameBox.y);
  await app.evaluate(`(() => {
    const el = [...document.querySelectorAll("input, textarea")].find((node) => (node.value || "") === "Fix review comments");
    if (!el) return;
    el.focus();
    el.select();
  })()`);
  const typed = "Fix lantern reviews";
  const typeDir = path.join(out, "type");
  await fs.mkdir(typeDir, { recursive: true });
  for (let i = 0; i <= typed.length; i += 1) {
    if (i > 0) await app.tools.typeChar(typed[i - 1]);
    await wait(28);
    await hideNoise(app);
    await app.screenshot(path.join(typeDir, `${String(i).padStart(4, "0")}.png`));
  }
  manifest.frames.type = typed.length + 1;
  await wait(300);
  await hideNoise(app);
  await app.screenshot(path.join(out, "builder-named.png"));
  await app.evaluate(`(() => {
    const sec = [...document.querySelectorAll("section")].find((el) => {
      const t = el.textContent || "";
      const r = el.getBoundingClientRect();
      return t.includes("Trigger") && t.includes("PR review submitted") && r.width > 360 && r.height > 280;
    });
    sec?.scrollIntoView({ block: "center", inline: "nearest" });
  })()`);
  await wait(400);
  await hideNoise(app);
  await app.screenshot(path.join(out, "builder-ready.png"));
  manifest.crops.trigger = boxOf(await measure(app, `(() => {
    const section = [...document.querySelectorAll("section")].find((el) => {
      const t = el.textContent || "";
      const r = el.getBoundingClientRect();
      return t.includes("Trigger") && t.includes("PR review submitted") && t.includes("GitHub") && r.width > 220 && r.height > 180;
    });
    if (!section) return null;
    const label = [...section.querySelectorAll("*")].find((el) => {
      const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
      const r = el.getBoundingClientRect();
      return /^event$/i.test(t) && r.height > 8 && r.height < 28 && r.width > 24 && r.width < 120;
    });
    const select = [...section.querySelectorAll("select")].find((el) => /review submitted/i.test(el.selectedOptions[0]?.textContent || el.value || ""));
    const sr = section.getBoundingClientRect();
    const bottom = select ? select.getBoundingClientRect().bottom : label ? label.getBoundingClientRect().bottom + 52 : null;
    if (bottom == null) return null;
    return { x: sr.x, y: sr.y, w: sr.width, h: bottom - sr.y };
  })()`), 8);
  if (!manifest.crops.trigger) throw new Error("trigger crop missing");
  manifest.parts.trigger = await saveShot(
    app,
    "trigger",
    smallest(`(t, r) => t.includes("Trigger") && t.includes("PR review submitted") && t.includes("GitHub") && t.includes("Run on DAEX Cloud") && r.width > 360 && r.height > 280`, 820),
    6,
  );

  await app.open({ route: "/prs", hide: HIDE, css: CSS, film: false, settleMs: 1600 });
  await waitFor(app, "Warm the lantern catalog");
  await waitFor(app, "Merged");
  const prRow = await app.evaluate(`(() => {
    const hits = [...document.querySelectorAll("button, a, [role=button], div")].filter((el) => {
      const t = (el.textContent || "").trim();
      const r = el.getBoundingClientRect();
      return t.includes("Warm the lantern catalog") && r.width > 80 && r.height > 18 && r.height < 140;
    });
    hits.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
    const el = hits[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!prRow) throw new Error("lantern PR row missing");
  await app.clickAt(prRow.x, prRow.y);
  await wait(1200);
  await waitFor(app, "Requested changes");
  await closeReviewPopups(app);
  await hideNoise(app);
  await hidePrRail(app);
  await app.screenshot(path.join(out, "pr.png"));
  const prBits = await measure(app, `(() => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const smallest = (pred, maxH) => {
      const hits = [...document.querySelectorAll("*")].filter((el) => {
        const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
        const r = el.getBoundingClientRect();
        return pred(t, r) && r.width > 40 && r.height > 12 && r.height < maxH;
      });
      hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      return hits[0] || null;
    };
    const title = smallest((t, r) => t === "Warm the lantern catalog" && r.height < 48, 48);
    const meta = smallest((t, r) => t.includes("lantern-catalog") && t.includes("main") && r.height < 40 && r.width > 120, 40);
    const review = smallest((t, r) => t.includes("Requested changes") && t.includes("paper glow") && r.width > 180 && r.height > 40 && r.height < 280, 300);
    const reply = smallest((t, r) => t.includes("Reply") && t.includes("View file diff") && r.height < 70 && r.width > 140, 80);
    return { title: box(title), meta: box(meta), review: box(review), reply: box(reply) };
  })()`);
  if (!prBits.title || !prBits.review) throw new Error("PR title or review missing");
  const titleTop = Math.min(prBits.title.y, prBits.meta?.y ?? prBits.title.y);
  const titleBottom = Math.max(prBits.title.y + prBits.title.h, (prBits.meta?.y ?? 0) + (prBits.meta?.h ?? 0));
  const reviewBottom = Math.max(prBits.review.y + prBits.review.h, (prBits.reply?.y ?? 0) + (prBits.reply?.h ?? 0));
  manifest.crops.title = boxOf({ x: prBits.review.x, y: titleTop, w: prBits.review.w, h: Math.max(prBits.title.h, titleBottom - titleTop) }, 12);
  manifest.crops.review = boxOf(prBits.review, 12);
  manifest.parts.review = await saveShot(
    app,
    "review",
    smallest(`(t, r) => t.includes("mira") && t.includes("Requested changes") && t.includes("paper glow") && r.width > 280 && r.height > 70 && r.height < 280`, 300),
    8,
  );

  await app.open({
    route: "/work",
    params: { laneId: "lane-checkout", sessionId: "demo-chat-lantern-live" },
    hide: HIDE,
    css: CSS,
    film: false,
    settleMs: 1800,
  });
  await waitFor(app, "paper glow");
  await setSidebar(app, true);
  await app.tools.mouse("mouseMoved", Math.round(width * 0.72), Math.round(height * 0.42));
  await wait(200);
  const liveDir = path.join(out, "live");
  await fs.mkdir(liveDir, { recursive: true });
  const turnId = "turn-live-1";
  const steps = [
    { type: "reasoning", text: "Mira asked for warmer dusk copy and a mention of the paper glow.", turnId, itemId: `${turnId}:r1` },
    { type: "tool_call", tool: "Read", args: { file_path: "catalog/lanterns.md", path: "catalog/lanterns.md" }, itemId: `${turnId}:read`, logicalItemId: `${turnId}:read`, turnId },
    { type: "tool_result", tool: "Read", result: "Dusk lantern. Folded paper shade. Warm LED.", itemId: `${turnId}:read`, logicalItemId: `${turnId}:read`, status: "completed", turnId },
    { type: "text", text: "The dusk line is still a spec. I'll rewrite it around the paper glow.", messageId: "live-m1", turnId },
    { type: "tool_call", tool: "Edit", args: { file_path: "catalog/lanterns.md", path: "catalog/lanterns.md" }, itemId: `${turnId}:edit`, logicalItemId: `${turnId}:edit`, turnId },
    { type: "tool_result", tool: "Edit", result: "Updated the dusk lantern line.", itemId: `${turnId}:edit`, logicalItemId: `${turnId}:edit`, status: "completed", turnId },
    { type: "text", text: "The dusk card now reads: \"Hand-folded paper, lit from inside, so the dusk lantern glows warm through the shade.\" I replied on Mira's thread with that change.", messageId: "live-m2", turnId },
  ];
  let frame = 0;
  const liveCrops = [];
  const snapLive = async (hold = 3) => {
    for (let i = 0; i < hold; i += 1) {
      await hideNoise(app);
      await app.screenshot(path.join(liveDir, `${String(frame).padStart(4, "0")}.png`));
      const crop = await liveContentCrop(app);
      if (!crop) throw new Error(`live crop missing at frame ${frame}`);
      liveCrops.push(crop);
      frame += 1;
      await wait(60);
    }
  };
  await snapLive(4);
  let openedActivity = false;
  for (const event of steps) {
    await app.evaluate(`window.__adeMockEmitChatEvent("demo-chat-lantern-live", ${JSON.stringify(event)})`);
    await wait(280);
    if (!openedActivity && event.type === "tool_call") {
      const activity = await app.evaluate(`(() => {
        const btn = [...document.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") || "").includes("activity from the active turn"));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, open: btn.getAttribute("aria-expanded") === "true" };
      })()`);
      if (activity && !activity.open) await app.clickAt(activity.x, activity.y);
      openedActivity = true;
      await wait(240);
    }
    await snapLive(event.type === "tool_call" || event.type === "tool_result" ? 6 : 4);
  }
  manifest.frames.live = frame;
  manifest.liveCrops = liveCrops;
  await app.screenshot(path.join(out, "live-end.png"));
  const liveBits = await measure(app, `(() => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const smallest = (pred, maxH) => {
      const hits = [...document.querySelectorAll("*")].filter((el) => {
        const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
        const r = el.getBoundingClientRect();
        return pred(t, r) && r.width > 40 && r.height > 12 && r.height < maxH;
      });
      hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      return hits[0] || null;
    };
    const bubble = smallest((t, r) => t.includes("A review was submitted on PR") && t.length < 520 && r.x > 200 && r.width < 980, 320);
    const last = smallest((t, r) => t.includes("glows warm through the shade") && t.length < 420 && r.x > 200 && r.width < 980, 280);
    const composer = [...document.querySelectorAll("textarea, [contenteditable=true]")].map((el) => el.getBoundingClientRect()).sort((a, b) => b.y - a.y)[0];
    return { bubble: box(bubble), last: box(last), composerY: composer ? composer.y : window.innerHeight - 80 };
  })()`);
  if (!liveBits.bubble) throw new Error("live bubble missing");
  const liveLeft = Math.min(liveBits.bubble.x, liveBits.last?.x ?? liveBits.bubble.x);
  const liveRight = Math.max(liveBits.bubble.x + liveBits.bubble.w, (liveBits.last?.x ?? 0) + (liveBits.last?.w ?? 0));
  const liveBottom = Math.min(liveBits.composerY - 12, Math.max(liveBits.bubble.y + liveBits.bubble.h, (liveBits.last?.y ?? 0) + (liveBits.last?.h ?? 0)) + 28);
  const liveCrop = liveCrops[liveCrops.length - 1] || boxOf({ x: liveLeft, y: liveBits.bubble.y, w: liveRight - liveLeft, h: Math.max(180, liveBottom - liveBits.bubble.y) }, 16);
  manifest.crops.thread = liveCrops[0] || liveCrop;
  manifest.crops.threadLate = liveCrop;

  await app.open({
    route: "/work",
    params: { laneId: "lane-checkout", sessionId: "demo-chat-lantern-review" },
    hide: HIDE,
    css: CSS,
    film: false,
    settleMs: 1800,
  });
  await waitFor(app, "glows warm through the shade");
  await setSidebar(app, true);
  await app.tools.mouse("mouseMoved", Math.round(width * 0.72), Math.round(height * 0.42));
  await wait(250);
  await hideNoise(app);
  await app.screenshot(path.join(out, "chat.png"));
  const payBits = await measure(app, `(() => {
    const box = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    };
    const smallest = (pred, maxH) => {
      const hits = [...document.querySelectorAll("*")].filter((el) => {
        const t = (el.textContent || "").replace(/\\s+/g, " ").trim();
        const r = el.getBoundingClientRect();
        return pred(t, r) && r.width > 40 && r.height > 12 && r.height < maxH;
      });
      hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      return hits[0] || null;
    };
    const bubble = smallest((t, r) => t.includes("A review was submitted on PR") && t.length < 520 && r.x > 200 && r.width < 980, 320);
    const reply = smallest((t, r) => t.includes("glows warm through the shade") && t.length < 420 && r.x > 200 && r.width < 980, 260);
    return { bubble: box(bubble), reply: box(reply) };
  })()`);
  if (!payBits.bubble || !payBits.reply) throw new Error("payoff chat missing");
  const payLeft = Math.min(payBits.bubble.x, payBits.reply.x);
  const payRight = Math.max(payBits.bubble.x + payBits.bubble.w, payBits.reply.x + payBits.reply.w);
  manifest.crops.payoff = boxOf({
    x: payLeft,
    y: payBits.bubble.y,
    w: payRight - payLeft,
    h: payBits.reply.y + payBits.reply.h - payBits.bubble.y,
  }, 18);
  manifest.parts.reply = await saveShot(
    app,
    "reply",
    smallest(`(t, r) => t.includes("glows warm through the shade") && t.includes("Mira") && r.width > 280 && r.height > 36 && r.height < 220`, 240),
    10,
  );

  const encoded = JSON.stringify(manifest, null, 2) + "\n";
  await fs.writeFile(path.join(root, `${cutName}.json`), encoded);
  await fs.writeFile(path.resolve(here, `../../src/promo/videos/automations/${cutName}.json`), encoded);
  console.log("automations capture", cutName, JSON.stringify(manifest.crops), manifest.frames);
} finally {
  await app.close();
}
