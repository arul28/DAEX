(() => {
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
  const emit = (event) => { window.__pollenEmits = (window.__pollenEmits || 0) + 1; window.__pollenListeners = listeners.size; for (const listener of listeners) listener(event); };
  const push = () => emit({ type: "status", status: status() });

  const bloom = (kind) => {
    if (kind === "rose") {
      return `<svg viewBox="0 0 88 88" width="72" height="72" aria-hidden="true"><circle cx="44" cy="44" r="40" fill="#f3d5d0"/><circle cx="44" cy="46" r="22" fill="#d4536a"/><circle cx="44" cy="46" r="13" fill="#f08aa0"/><circle cx="44" cy="46" r="6" fill="#8f2d45"/><path d="M44 68c-8 8-18 10-24 8 8-2 14-8 16-16" fill="#3f7a45"/><path d="M46 68c8 7 18 9 24 6-8-1-14-7-16-15" fill="#2f6438"/></svg>`;
    }
    if (kind === "ranunculus") {
      return `<svg viewBox="0 0 88 88" width="72" height="72" aria-hidden="true"><circle cx="44" cy="44" r="40" fill="#f7efe4"/><circle cx="44" cy="44" r="24" fill="#fff"/><circle cx="44" cy="44" r="16" fill="#f4e4c8"/><circle cx="44" cy="44" r="8" fill="#e2b15a"/><path d="M30 62c6 10 16 14 28 12-8-4-12-10-14-18" fill="#4d8a4a"/></svg>`;
    }
    return `<svg viewBox="0 0 88 88" width="72" height="72" aria-hidden="true"><circle cx="44" cy="44" r="40" fill="#e4eed8"/><path d="M28 58c8-22 18-34 32-40-6 14-8 28-4 42" fill="none" stroke="#3f6b38" stroke-width="3"/><ellipse cx="34" cy="40" rx="10" ry="5" transform="rotate(-30 34 40)" fill="#6a9a4e"/><ellipse cx="50" cy="32" rx="10" ry="5" transform="rotate(18 50 32)" fill="#7eae58"/><ellipse cx="42" cy="50" rx="11" ry="5" transform="rotate(-8 42 50)" fill="#5b8a42"/><circle cx="56" cy="48" r="4" fill="#3d4a28"/><circle cx="48" cy="56" r="3.5" fill="#2f3a1e"/></svg>`;
  };

  const pageHtml = () => {
    const after = state.look === "after";
    const viewW = viewport()?.getBoundingClientRect().width || 0;
    const narrow = Boolean(state.emulation && state.emulation.mobile) || (viewW > 0 && viewW < 760);
    const cards = [
      { name: "Garden roses", kind: "rose", note: "Hand-tied, market fresh" },
      { name: "White ranunculus", kind: "ranunculus", note: "Soft petals, pale stems" },
      { name: "Olive branches", kind: "olive", note: "Cut this morning" },
    ];
    return `<div data-pollen-page style="height:100%;overflow:auto;background:#f4f1ea;color:#1c1915;font-family:Geist,ui-sans-serif,system-ui,sans-serif;">
      <div style="display:flex;align-items:center;justify-content:space-between;padding:${narrow ? "16px 18px" : "18px 28px"};border-bottom:1px solid rgba(28,25,21,.08);">
        <div data-pick="brand" style="font-weight:650;letter-spacing:-.03em;font-size:${narrow ? "22px" : "24px"};">Pollen</div>
        <div style="display:flex;gap:${narrow ? "12px" : "14px"};font-size:${narrow ? "15px" : "14px"};color:#6b645c;flex-wrap:wrap;justify-content:flex-end;"><span>Bouquets</span><span>Plants</span><span>Visit</span></div>
      </div>
      <div style="padding:${narrow ? "22px 18px 28px" : "32px 28px 36px"};">
        <div data-pick="kicker" style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#8a8178;">Neighborhood flowers</div>
        <h1 data-pick="hero" style="margin:10px 0 12px;font-size:${narrow ? "34px" : "42px"};line-height:1.04;letter-spacing:-.04em;font-weight:650;">Flowers for the week.</h1>
        <p data-pick="lede" style="margin:0 0 20px;max-width:42ch;font-size:${narrow ? "16px" : "17px"};line-height:1.45;color:#5c564e;">Hand-tied bunches from the morning market. Walk in, or order ahead.</p>
        <button data-pick="order" style="appearance:none;border:0;border-radius:999px;padding:${narrow ? "13px 20px" : "14px 22px"};font:650 ${narrow ? "16px" : "17px"} Geist,sans-serif;cursor:pointer;background:${after ? "#e25b2a" : "#2c2926"};color:#fff;">${after ? "Order flowers" : "Buy"}</button>
        <div style="display:grid;grid-template-columns:1fr;gap:10px;margin-top:22px;">
          ${cards.map((card, i) => `<div data-pick="card-${i}" style="display:flex;align-items:center;gap:14px;border-radius:18px;padding:10px 14px;background:#fff;box-shadow:inset 0 0 0 1px rgba(28,25,21,.08);">${bloom(card.kind)}<div><div style="font-weight:650;font-size:${narrow ? "16px" : "17px"};">${card.name}</div><div style="margin-top:3px;font-size:13px;color:#6b645c;">${card.note}</div></div></div>`).join("")}
        </div>
      </div>
    </div>`;
  };

  const viewport = () => {
    const toolbar = document.querySelector('[data-testid="browser-toolbar-row"]');
    if (!toolbar) return null;
    let node = toolbar.parentElement;
    for (let i = 0; i < 10 && node; i += 1) {
      const views = [...node.querySelectorAll("div")].filter((el) => {
        const cls = String(el.className);
        const r = el.getBoundingClientRect();
        return el.getAttribute("aria-hidden") === "true" && cls.includes("pointer-events-none") && cls.includes("absolute") && cls.includes("overflow-hidden") && r.height > 80 && r.width > 80;
      });
      views.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
      if (views[0]) {
        views[0].setAttribute("data-pollen-viewport", "1");
        return views[0];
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
    view.style.opacity = "1";
    view.style.overflow = "hidden";
    const vr = view.getBoundingClientRect();
    const scale = view.offsetWidth ? vr.width / view.offsetWidth : 1;
    const limit = window.innerWidth - 12;
    if (vr.right > limit && scale > 0) {
      const next = Math.max(240, view.offsetWidth - (vr.right - limit) / scale);
      view.style.setProperty("width", next + "px", "important");
    }
    let page = view.querySelector("[data-pollen-page]");
    if (!page) {
      view.innerHTML = pageHtml();
      page = view.querySelector("[data-pollen-page]");
    } else if (page.dataset.look !== state.look || page.dataset.narrow !== String(Boolean(state.emulation?.mobile) || view.getBoundingClientRect().width < 760)) {
      view.innerHTML = pageHtml();
      page = view.querySelector("[data-pollen-page]");
    }
    if (page) {
      page.dataset.look = state.look;
      page.dataset.narrow = String(Boolean(state.emulation?.mobile) || view.getBoundingClientRect().width < 760);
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
})()