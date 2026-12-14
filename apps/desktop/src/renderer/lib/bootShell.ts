import { displayZoomToLevel, getStoredZoomLevel } from "./zoomLevel";
import { COMPOSER_DRAFT_STORAGE_KEY_PREFIX, storedDraftHasContent } from "./storedComposerDraft";

// Runs in the renderer entry, before loading React. Use only native controls,
// plain text and measured geometry here. Cached markup is never interpreted.
const STORAGE_KEY = "ade.bootShell.v1";

export function rememberBootShell(projectRoot: string, field: HTMLTextAreaElement) {
  const { x, y, width, height } = field.getBoundingClientRect();
  const text = getComputedStyle(field);
  const root = getComputedStyle(document.documentElement);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    projectRoot, x, y, width, height, viewport: [innerWidth, innerHeight, devicePixelRatio],
    background: root.getPropertyValue("--color-bg"), color: text.color, font: text.font,
    padding: text.padding, placeholder: field.placeholder,
  }));
}

let owner: string | undefined;
let pendingKey: { metaKey: boolean; ctrlKey: boolean } | null = null;
let composing = false;
const compositionListeners = new Set<() => void>();

export function isBootComposing() {
  return composing;
}

export function subscribeBootComposition(listener: () => void) {
  compositionListeners.add(listener);
  return () => { compositionListeners.delete(listener); };
}

function setBootComposing(value: boolean) {
  composing = value;
  for (const listener of compositionListeners) listener();
}

let committed = false;

export function showBootShell() {
  const shell = document.getElementById("boot-shell");
  const field = document.getElementById("boot-input");
  const app = window.ade.app;
  if (!shell || !(field instanceof HTMLTextAreaElement) || app.originMigrationPending) return;
  if (location.hash && location.hash !== "#/" && location.hash !== "#/work") return;
  shell.hidden = false;
  performance.mark("ade:boot:shell");
  if (!app.initialLaunchGateResolved) {
    app.notifyRendererReady?.();
    return;
  }
  // AppShell applies this zoom after mount. Match it before comparing
  // the recorded CSS viewport and devicePixelRatio on a fresh webFrame.
  try {
    window.ade.zoom.setLevel(displayZoomToLevel(getStoredZoomLevel()));
  } catch {
    return;
  }
  // Main owns the active repository and gate. A remembered layout alone
  // must never restore a closed project, a remote tab or a signed-out chat.
  void app.getBootWindowSession?.().then(({ binding, repositoryTabs }) => {
    if (committed || binding?.kind === "remote") return;
    const tab = repositoryTabs?.tabs.find(item => item.id === repositoryTabs.activeId);
    // Home has no active tab, even when a local project is still bound.
    if (repositoryTabs && (!tab || tab.copy?.kind !== "local")) return;
    if (binding && tab && (tab.copy?.kind !== "local" || tab.copy.rootPath !== binding.rootPath)) return;
    const project = binding?.rootPath ?? (tab?.copy?.kind === "local" ? tab.copy.rootPath : null);
    if (!project) {
      app.notifyRendererReady?.();
      return;
    }
    if (localStorage.getItem("ade:project-route:" + project) !== "/work") return;
    const view = JSON.parse(localStorage.getItem("ade.workViewState.v1") || "null")?.workViewByProject?.[project];
    if (!view || view.activeItemId || view.activeGridSetId || view.draftKind !== "chat" || view.draftCloudTarget || view.draftMachineId) return;
    const layout = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (layout?.projectRoot !== project || layout.viewport.join() !== [innerWidth, innerHeight, devicePixelRatio].join()) return;
    const prefix = COMPOSER_DRAFT_STORAGE_KEY_PREFIX + ":" + encodeURIComponent(project) + ":draft";
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix) && storedDraftHasContent(localStorage.getItem(key))) return;
    }
    if (![layout.x, layout.y, layout.width, layout.height].every(Number.isFinite)
      || layout.width <= 0 || layout.height <= 0 || layout.x < 0 || layout.y < 0
      || layout.x + layout.width > innerWidth || layout.y + layout.height > innerHeight) return;
    shell.querySelector("strong")?.remove();
    shell.style.backgroundColor = layout.background;
    shell.style.color = layout.color;
    const label = document.getElementById("boot-tab")!;
    label.textContent = tab?.displayName ?? project.split(/[\\/]/).pop() ?? "";
    label.hidden = false;
    field.style.left = layout.x + "px";
    field.style.top = layout.y + "px";
    field.style.width = layout.width + "px";
    field.style.height = layout.height + "px";
    field.style.padding = layout.padding;
    field.style.font = layout.font;
    field.placeholder = layout.placeholder;
    let compositionEnd: number | undefined;
    field.addEventListener("compositionstart", () => {
      window.clearTimeout(compositionEnd);
      setBootComposing(true);
    });
    field.addEventListener("compositionend", () => {
      // Let the browser commit its final input before React swaps fields.
      compositionEnd = window.setTimeout(() => setBootComposing(false), 0);
    });
    field.onkeydown = event => {
      if (event.key !== "Enter" || event.shiftKey || event.altKey || event.isComposing || composing || event.keyCode === 229) return;
      event.preventDefault();
      pendingKey ??= { metaKey: event.metaKey, ctrlKey: event.ctrlKey };
    };
    field.onbeforeinput = event => { if (pendingKey) event.preventDefault(); };
    owner = project;
    field.hidden = false;
    field.focus({ preventScroll: true });
    performance.mark("ade:boot:shell-interactive");
    app.notifyRendererReady?.();
  }).catch(() => { /* Storage or IPC unavailable. React owns the normal reveal. */ });
}

export function commitBootShell() {
  committed = true;
  const shell = document.getElementById("boot-shell");
  if (owner) shell?.classList.add("committed");
  else shell?.remove();
}

export function takeBootInput(projectRoot: string | null) {
  if (composing || !owner || owner !== projectRoot) return null;
  const field = document.getElementById("boot-input");
  if (!(field instanceof HTMLTextAreaElement)) return null;
  const input = {
    text: field.value, selectionStart: field.selectionStart, selectionEnd: field.selectionEnd,
    focus: document.activeElement === field, pendingKey,
  };
  owner = undefined;
  document.getElementById("boot-shell")?.remove();
  return input;
}

// A failed restore or a changed tab may never mount this project's draft.
// Never send its input elsewhere. Leave typed text available to copy.
export function releaseBootShell() {
  if (!owner) return;
  if (composing) {
    const unsubscribe = subscribeBootComposition(() => {
      if (composing) return;
      unsubscribe();
      window.setTimeout(releaseBootShell, 0);
    });
    return;
  }
  const shell = document.getElementById("boot-shell");
  const field = document.getElementById("boot-input");
  if (!shell || !(field instanceof HTMLTextAreaElement)) return;
  if (!field.value) {
    owner = undefined;
    shell.remove();
    return;
  }
  owner = undefined;
  pendingKey = null;
  field.onkeydown = null;
  field.onbeforeinput = null;
  shell.classList.add("unclaimed");
  const dismiss = document.createElement("button");
  dismiss.textContent = "Discard unsent draft";
  dismiss.onclick = () => shell.remove();
  shell.appendChild(dismiss);
}
