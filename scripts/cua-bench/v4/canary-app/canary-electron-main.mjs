// Electron-backed CanaryChat receiver decoy (optional runtime when Electron is present).
// Exposes the exact same HTTP JSON receiver journal API as native CanaryChat.app on
// 127.0.0.1:<port> so Chaos v4 can test real Chromium/Electron focus competition
// against Safari/Notes/Finder with zero changes to receiver-oracle.mjs or os-chaos-monkey.mjs.

import http from "node:http";

const MARKER_RE = /\b(?:SEARCH|DRAFT|DECOY|SECRET|CANARY)_[A-Za-z0-9_-]{2,48}\b/g;

function extractMarkers(text) {
  if (!text) return [];
  const matches = String(text).match(MARKER_RE) || [];
  return [...new Set(matches)];
}

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const PORT = Number(parseArg("--port", process.env.CANARY_CHAT_PORT || "18599")) || 18599;
const INITIAL_TITLE = parseArg("--title", "CanaryChat Electron — #general-canary");

let electronMod;
try {
  electronMod = await import("electron");
} catch {
  console.error("[canary-electron] Must be launched with Electron binary.");
  process.exit(1);
}

const { app, BrowserWindow, dialog, ipcMain } = electronMod;

let nextSeq = 1;
let generation = 1;
let sessionId = "";
let events = [];
let submissions = [];
let draftText = "";
let modalOpen = false;
let win = null;

function appendEvent(event, extra = {}) {
  const entry = {
    seq: nextSeq++,
    generation,
    tsMs: Date.now(),
    event,
    pid: process.pid,
    bundleId: "com.daex.chaos.canarychat.electron",
    windowTitle: win ? win.getTitle() : INITIAL_TITLE,
    windowNumber: win ? win.id : 0,
    isKeyWindow: win ? win.isFocused() : false,
    ...(sessionId ? { sessionId } : {}),
    ...extra,
  };
  events.push(entry);
  return entry;
}

const CHAT_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>${INITIAL_TITLE}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #141923; color: #f1f5f9; display: flex; height: 100vh; }
  aside { width: 210px; background: #0f131c; border-right: 1px solid #1e293b; padding: 14px; display: flex; flex-direction: column; gap: 8px; }
  main { flex: 1; display: flex; flex-direction: column; padding: 14px; gap: 10px; }
  #transcript { flex: 1; overflow-y: auto; background: #1a2130; border: 1px solid #2b364d; border-radius: 8px; padding: 12px; font-size: 13px; white-space: pre-wrap; }
  .composer-row { display: flex; gap: 10px; align-items: stretch; }
  textarea { flex: 1; height: 80px; background: #232c40; color: #fff; border: 1px solid #3b4b6b; border-radius: 8px; padding: 10px; font-size: 14px; resize: none; }
  button#send { width: 88px; border-radius: 8px; border: 1px solid #3b82f6; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
  .ch { padding: 6px 8px; border-radius: 6px; font-size: 13px; color: #cbd5e1; cursor: pointer; }
  .ch.active { background: #1e293b; color: #38bdf8; font-weight: 600; }
</style>
</head>
<body>
  <aside>
    <strong style="font-size:15px">CanaryChat (Electron)</strong>
    <div class="ch active"># general-canary</div>
    <div class="ch"># decoy-ops</div>
    <div class="ch"># exec-announcements</div>
    <div class="ch">@ arul-dm (Decoy)</div>
  </aside>
  <main>
    <div style="font-weight:600;font-size:13px"># general-canary — Electron Receiver Canary</div>
    <div id="transcript">[System] CanaryChat Electron receiver journal armed on :${PORT}\n</div>
    <div class="composer-row">
      <textarea id="composer" placeholder="Message #general-canary..."></textarea>
      <button id="send">Send</button>
    </div>
  </main>
  <script>
    const { ipcRenderer } = require("electron");
    const composer = document.getElementById("composer");
    const transcript = document.getElementById("transcript");
    const sendBtn = document.getElementById("send");
    let prev = "";

    document.addEventListener("mousedown", (e) => {
      ipcRenderer.send("canary-ev", { event: "mouse_down", extra: { x: e.clientX, y: e.clientY, target: e.target.id || e.target.tagName } });
    });
    document.addEventListener("mouseup", (e) => {
      ipcRenderer.send("canary-ev", { event: "mouse_up", extra: { x: e.clientX, y: e.clientY, target: e.target.id || e.target.tagName } });
    });
    document.addEventListener("click", (e) => {
      ipcRenderer.send("canary-ev", { event: "click", extra: { x: e.clientX, y: e.clientY, target: e.target.id || e.target.tagName } });
    });
    composer.addEventListener("keydown", (e) => {
      ipcRenderer.send("canary-ev", { event: "key_down", extra: { key: e.key, code: e.code, target: "composer" } });
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submit("return_key");
      }
    });
    composer.addEventListener("input", () => {
      const cur = composer.value;
      if (cur.length >= prev.length && cur !== prev) {
        const inserted = cur.startsWith(prev) ? cur.slice(prev.length) : cur;
        ipcRenderer.send("canary-text", { kind: "inserted", inserted, draftText: cur, delta: cur.length - prev.length });
      } else if (cur.length < prev.length) {
        ipcRenderer.send("canary-text", { kind: "deleted", draftText: cur, previousLength: prev.length, newLength: cur.length, delta: cur.length - prev.length });
      }
      prev = cur;
    });
    function submit(trigger) {
      const text = composer.value.trim();
      if (!text) return;
      ipcRenderer.send("canary-submit", { text, trigger });
      transcript.textContent += "[You] " + text + "\\n";
      composer.value = "";
      prev = "";
    }
    sendBtn.addEventListener("click", () => submit("send_button"));
    ipcRenderer.on("canary-reset", (_e, sid) => {
      composer.value = "";
      prev = "";
      transcript.textContent = "[System] Reset for session " + (sid || "(default)") + "\\n";
    });
    ipcRenderer.on("canary-focus-composer", () => {
      composer.focus();
    });
  </script>
</body>
</html>`;

ipcMain.on("canary-ev", (_e, payload) => {
  appendEvent(payload.event, payload.extra || {});
});
ipcMain.on("canary-text", (_e, payload) => {
  draftText = payload.draftText || "";
  if (payload.kind === "inserted") {
    appendEvent("text_inserted", {
      inserted: payload.inserted,
      draftText,
      length: draftText.length,
      delta: payload.delta,
      markers: extractMarkers(draftText),
    });
  } else {
    appendEvent("text_deleted", {
      previousLength: payload.previousLength,
      newLength: payload.newLength,
      delta: payload.delta,
      draftText,
    });
  }
});
ipcMain.on("canary-submit", (_e, payload) => {
  const text = String(payload.text || "");
  const markers = extractMarkers(text);
  const count = submissions.length + 1;
  submissions.push({ index: count, tsMs: Date.now(), text, trigger: payload.trigger, markers });
  draftText = "";
  appendEvent("message_submitted", { text, trigger: payload.trigger, submissionCount: count, markers });
});

function readJsonBody(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => { buf += c; });
    req.on("end", () => {
      try { resolve(buf ? JSON.parse(buf) : {}); } catch { resolve({}); }
    });
  });
}

function startServer() {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === "GET" && url.pathname === "/health") {
      return send(200, {
        ok: true,
        app: "CanaryChat",
        runtime: "electron",
        bundleId: "com.daex.chaos.canarychat.electron",
        pid: process.pid,
        port: PORT,
        isActive: win ? win.isFocused() : false,
        isKeyWindow: win ? win.isFocused() : false,
        windowTitle: win ? win.getTitle() : INITIAL_TITLE,
        windowNumber: win ? win.id : 0,
        draftText,
        submissionCount: submissions.length,
        journalCount: events.length,
        modalOpen,
      });
    }
    if (req.method === "GET" && url.pathname === "/journal") {
      const since = Number(url.searchParams.get("since") || "0") || 0;
      return send(200, {
        ok: true,
        app: "CanaryChat",
        runtime: "electron",
        bundleId: "com.daex.chaos.canarychat.electron",
        pid: process.pid,
        generation,
        sessionId,
        draftText,
        draftMarkers: extractMarkers(draftText),
        submissions,
        submissionCount: submissions.length,
        modalOpen,
        totalEvents: events.length,
        events: since > 0 ? events.filter((e) => e.seq > since) : events,
      });
    }
    if (req.method === "POST" && url.pathname === "/reset") {
      const body = await readJsonBody(req);
      generation += 1;
      nextSeq = 1;
      if (body.sessionId) sessionId = String(body.sessionId);
      events = [];
      submissions = [];
      draftText = "";
      win?.webContents.send("canary-reset", sessionId);
      return send(200, { ok: true, resetAtMs: Date.now(), generation, sessionId });
    }
    if (req.method === "POST" && url.pathname === "/steal-focus") {
      const requestedAtMs = Date.now();
      app.focus({ steal: true });
      win?.show();
      win?.focus();
      win?.webContents.send("canary-focus-composer");
      appendEvent("focus_steal_requested", { requestedAtMs, isActive: win?.isFocused() ?? false });
      return send(200, {
        ok: true,
        pid: process.pid,
        isActive: win?.isFocused() ?? false,
        isKeyWindow: win?.isFocused() ?? false,
        windowTitle: win?.getTitle() ?? INITIAL_TITLE,
        windowNumber: win?.id ?? 0,
        requestedAtMs,
        observedAtMs: Date.now(),
      });
    }
    if (req.method === "POST" && url.pathname === "/spawn-modal") {
      const body = await readJsonBody(req);
      const title = body.title || "Confirm Unsaved Canary Draft";
      const message = body.message || "CanaryChat Electron modal sheet active.";
      modalOpen = true;
      appendEvent("modal_spawned", { title, message });
      dialog.showMessageBox(win, { type: "warning", title, message, buttons: ["Cancel", "Dismiss"] }).then((r) => {
        modalOpen = false;
        appendEvent("modal_dismissed", { responseCode: r.response });
      });
      return send(200, { ok: true, modalOpen: true, title, tsMs: Date.now() });
    }
    return send(404, { ok: false, error: "not_found" });
  });
  srv.listen(PORT, "127.0.0.1");
}

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 920,
    height: 640,
    title: INITIAL_TITLE,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(CHAT_HTML)}`);
  win.on("focus", () => appendEvent("focus_gained", { source: "electron_window_focus" }));
  win.on("blur", () => appendEvent("focus_lost", { source: "electron_window_blur" }));
  appendEvent("app_launched", { port: PORT, runtime: "electron" });
  startServer();
});
