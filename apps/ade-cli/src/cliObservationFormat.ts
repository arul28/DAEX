// Shared text renderers for the normal CLI and lane-local single actions.
// Keep this module independent of the full CLI and its runtime dependencies.
import { machineVersionsDrift } from "../../desktop/src/shared/machineVersions";
import { oneLine } from "../../desktop/src/shared/ansiStrip";
import { BRAND } from "../../desktop/src/shared/brand";
import { USER_BROWSER_TARGET_PREFIX } from "../../desktop/src/shared/userBrowserLabels";
import { IOS_SIMULATOR_ACTION_NOT_COMPARED_REASON } from "../../desktop/src/shared/types/iosSimulator";
import { httpAuthChallengeTarget } from "../../desktop/src/shared/types/builtInBrowser";
import type { LaneScreenOpenResult } from "../../desktop/src/shared/types/macDesktop";
import { proofCitationMarkdown } from "../../desktop/src/shared/proofCitation";
import { displayClusters, padDisplayEnd, terminalDisplayWidth } from "./lib/displayWidth";
import { asString } from "./lib/cliRequest";
import { unwrapActionEnvelope, isActionRecord as isRecord } from "./lib/cliActionResult";
export { asString, isRecord, unwrapActionEnvelope };
export type JsonObject = Record<string, unknown>;

// An older brain may still inline PNGs in snapshots and selected items.
// Apply this only to Apple observations, never to arbitrary file content.
export function omitIosPreview(key: string, field: unknown): unknown {
  return (key === "dataUrl" || key === "screenshotDataUrl") && typeof field === "string" && field.startsWith("data:image/")
    ? undefined : field;
}

// Budgets are TERMINAL CELLS, not code units: a CJK label ("空") occupies two
// columns while `.length` counts one, so a code-unit budget lets one row push
// every column after it out of alignment.
/**
 * The longest grapheme-boundary prefix that fits in `budget` terminal cells.
 * Never returns a partial cluster, so a two-cell glyph is dropped rather than
 * allowed to overflow the column it was measured into.
 */
function displayPrefixWithinCells(value: string, budget: number): string {
  let out = "";
  let cells = 0;
  for (const cluster of displayClusters(value)) {
    if (cells + cluster.width > budget) break;
    out += cluster.text;
    cells += cluster.width;
  }
  return out;
}

export function truncateCell(value: string, width = 42): string {
  // Another computer can send the value: nothing in it may move the cursor, color the terminal or reorder the row.
  const normalized = oneLine(value);
  if (terminalDisplayWidth(normalized) <= width) return normalized;
  if (width <= 3) return displayPrefixWithinCells(normalized, Math.max(0, width));
  return `${displayPrefixWithinCells(normalized, width - 3)}...`;
}

export function cell(value: unknown, width = 42, elementWidth = 18): string {
  if (value == null) return "";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number")
    return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "string") return truncateCell(value, width);
  if (Array.isArray(value))
    return truncateCell(
      value
        .map((entry) => cell(entry, elementWidth, elementWidth))
        .filter(Boolean)
        .join(", "),
      width,
    );
  if (isRecord(value)) {
    const id =
      asString(value.id) ?? asString(value.name) ?? asString(value.title);
    return id
      ? truncateCell(id, width)
      : truncateCell(JSON.stringify(value), width);
  }
  return truncateCell(String(value), width);
}

export function renderKeyValues(
  title: string,
  entries: Array<[string, unknown]>,
  /**
   * Labels whose values are never clipped: a citation, a command to run next,
   * or a sentence the caller must read whole. A clipped `cite` is unusable.
   */
  fullLabels: readonly string[] = [],
): string {
  const rows = entries.filter(
    ([, value]) => value !== undefined && value !== null && value !== "",
  );
  const labelWidth = Math.max(0, ...rows.map(([label]) => label.length));
  // An absolute path or a proof citation is copied rather than read, so it is
  // never clipped: a truncated artifact path or `ade-proof://` URI is unusable.
  const isAbsolutePathValue = (value: unknown): boolean =>
    typeof value === "string"
    && (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value));
  const isUnclippedProofValue = (label: string, value: unknown): boolean =>
    label === "cite"
    || label === "cites"
    || (typeof value === "string" && value.includes("ade-proof://"))
    || (Array.isArray(value) && value.some((entry) => typeof entry === "string" && entry.includes("ade-proof://")));
  return [
    title,
    ...rows.map(([label, value]) => {
      const full = isAbsolutePathValue(value) || isUnclippedProofValue(label, value) || fullLabels.includes(label);
      return `${label.padEnd(labelWidth)}  ${cell(value, full ? 4096 : 96, full ? 4096 : 18)}`;
    }),
  ].join("\n");
}

export function renderTable(
  headers: string[],
  rows: unknown[][],
  emptyMessage: string,
  options: {
    /**
     * Headers whose cells are never shortened: ids and handles an agent copies
     * into its next command. A truncated `tab-6db46434-…` is not a shorter id,
     * it is a wrong one ("Browser tab not found").
     */
    fullColumns?: readonly string[];
    /**
     * A line printed under the table when any cell was shortened, naming the
     * form that prints them whole. Nothing is printed when every cell fits.
     */
    cutNote?: string;
  } = {},
): string {
  if (rows.length === 0) return emptyMessage;
  const fullColumns = new Set(options.fullColumns ?? []);
  const cellWidth = (index: number): number =>
    fullColumns.has(headers[index] ?? "")
      ? Number.POSITIVE_INFINITY
      : index === headers.length - 1 ? 64 : 28;
  // Column widths and padding are measured in terminal cells so a wide
  // (CJK/emoji) value cannot shift the columns to its right.
  const widths = headers.map((header, index) =>
    Math.max(
      terminalDisplayWidth(header),
      ...rows.map(
        (row) =>
          terminalDisplayWidth(cell(row[index], cellWidth(index))),
      ),
    ),
  );
  const renderRow = (row: unknown[]) =>
    row
      .map((entry, index) =>
        padDisplayEnd(
          cell(entry, cellWidth(index)),
          widths[index] ?? 0,
        ),
      )
      .join("  ")
      .trimEnd();
  const cut = options.cutNote
    ? rows.some((row) => row.some((entry, index) =>
      cellWidth(index) !== Number.POSITIVE_INFINITY
        && cell(entry, cellWidth(index)) !== cell(entry, Number.POSITIVE_INFINITY)))
    : false;
  return [
    renderRow(headers),
    widths.map((width) => "-".repeat(width)).join("  "),
    ...rows.map(renderRow),
    ...(cut ? ["", options.cutNote] : []),
  ].join("\n");
}

export function firstArray(value: unknown, keys: string[]): JsonObject[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (!isRecord(value)) return [];
  for (const key of keys) {
    const entry = value[key];
    if (Array.isArray(entry)) return entry.filter(isRecord);
  }
  return [];
}

export function firstRecord(value: unknown, keys: string[]): JsonObject | null {
  if (!isRecord(value)) return null;
  for (const key of keys) {
    const entry = value[key];
    if (isRecord(entry)) return entry;
  }
  return null;
}

/** The accessibility identifier that the label cell prints: one that only repeats the label says nothing new. */
function iosSnapshotIdentifier(element: JsonObject): string | null {
  const identifier = asString(element.identifier);
  return identifier && identifier !== asString(element.label) ? identifier : null;
}

/**
 * The snapshot table's label cell. Only a real label is printed bare. The
 * accessibility identifier follows it as `#name`, because a query by
 * identifier survives a change of text or language. An element with neither
 * shows its component id as `component:name`, or its value as `value:text`,
 * so the reader knows which query flag finds it.
 */
function iosSnapshotLabelCell(element: JsonObject): string {
  const identifier = iosSnapshotIdentifier(element);
  const named = [asString(element.label), identifier ? `#${identifier}` : null].filter(Boolean).join("  ");
  if (named) return named;
  const componentId = asString(element.componentId);
  if (componentId) return `component:${componentId}`;
  const value = asString(element.value);
  return value ? `value:${value}` : "";
}

export function formatIosSimSnapshot(value: unknown): string {
  const unwrapped = unwrapActionEnvelope(value);
  const snapshot = isRecord(unwrapped) ? unwrapped : {};
  const screenshot = isRecord(snapshot.screenshot)
    ? snapshot.screenshot
    : snapshot;
  const screen = isRecord(snapshot.screen) ? snapshot.screen : {};
  const providers = Array.isArray(snapshot.providers)
    ? snapshot.providers.filter(isRecord)
    : [];
  // A plain screenshot reads no accessibility tree, so it has no element
  // list at all; printing "elements 0" there read as "the screen is empty".
  const hasElements = Array.isArray(snapshot.elements);
  const elements = hasElements
    ? (snapshot.elements as unknown[]).filter(isRecord)
    : [];
  const providerSummary = providers
    .map(
      (provider) =>
        `${provider.source}:${provider.available ? (provider.elementCount ?? "ok") : "unavailable"}`,
    )
    .join(", ");
  const filePath = asString(screenshot.filePath);
  const proofArtifactId = asString(screenshot.proofArtifactId);
  const isInferred = (element: JsonObject) => isRecord(element.metadata) && element.metadata.synthetic === true;
  // The helper caps its accessibility walk; past a cap elements are missing
  // from this table and from every query, which must not read as "not there".
  const truncatedProvider = providers.find((provider) => provider.truncated === true);
  const truncatedBy = Array.isArray(truncatedProvider?.truncatedBy)
    ? truncatedProvider.truncatedBy.filter((entry): entry is string => typeof entry === "string")
    : [];
  // The caps as the helper reports them; an older helper sends none.
  const reportedLimits = isRecord(truncatedProvider?.limits) ? truncatedProvider.limits : {};
  const walkLimit = (key: string, fallback: number) => {
    const reported = reportedLimits[key];
    return typeof reported === "number" ? reported : fallback;
  };
  const walkLimits = `${walkLimit("elements", 500)} elements, depth ${walkLimit("depth", 80)}, ${walkLimit("probe-points", 600)} probe points`;
  return [
    renderKeyValues(`${BRAND.NAME} iOS simulator snapshot`, [
      ["device", snapshot.deviceUdid],
      ["captured", snapshot.capturedAt],
      [
        "screenshot",
        screenshot.width && screenshot.height
          ? `${screenshot.width}x${screenshot.height}`
          : null,
      ],
      [
        "screen",
        screen.width && screen.height
          ? `${screen.width}x${screen.height} @${screen.scale ?? 1}x`
          : null,
      ],
      ["screenshotScale", snapshot.screenshotScale ? `${snapshot.screenshotScale}x (pixels per device point)` : null],
      ["elements", hasElements ? elements.length : null],
      ["providers", providerSummary],
      ["truncated", truncatedProvider || snapshot.truncated ? `true (showing ${elements.length} of ${snapshot.totalCount ?? "unknown"})` : null],
    ]),
    asString(snapshot.webKitError) ? `warning: ${snapshot.webKitError}` : "",
    // Printed raw rather than as a table cell: agents Read this path back,
    // and the key/value renderer truncates long values.
    filePath ? `file: ${filePath}` : "",
    // A shot filed as proof is cited from here: attaching the same file again
    // is refused as a duplicate.
    ...(proofArtifactId ? [`cite: ${proofCitationMarkdown(proofArtifactId, "Simulator screenshot")}`] : []),
    elements.length ? "" : "",
    // Said once, above the table, only when a row uses it: a bare
    // "BackButton" in the label column was an identifier, and `--label
    // BackButton` then found nothing.
    elements.some((element) => iosSnapshotIdentifier(element))
      ? "label: #name is an accessibility identifier, not a label; query it with --identifier name."
      : "",
    truncatedProvider
      ? `note: the accessibility walk stopped at its cap (${truncatedBy.join(", ") || "a cap"}; limits: ${walkLimits}), so some elements are missing here and from find and tap-element. Scroll or open the part you need, then snapshot again.`
      : "",
    providers.some((provider) => provider.unplaced === true)
      && elements.some((element) => isRecord(element.metadata) && element.metadata.ADEUnplaced === true)
      ? "note: a window could not be placed on the screen this time, so rows marked (unplaced) have frames relative to their window; snapshot again (on iPadOS, daex apple window --fill also fixes it)."
      : "",
    !elements.length && isRecord(snapshot.appHealth) && asString(snapshot.appHealth.hint)
      ? `note: ${asString(snapshot.appHealth.hint)}`
      : !elements.length && providers.some((provider) => provider.source === "accessibility" && provider.available === false)
        ? "note: accessibility was unavailable for this snapshot (this can happen briefly right after Simulator boot or app launch). Wait 2-3 seconds and snapshot again, or use tap-element / wait-for-element which retry automatically."
        : "",
    elements.some(isInferred)
      ? `note: (inferred) rows are tabs ${BRAND.NAME} placed from the source, as slices of the Tab Bar; the bar showed no tab items. Their frames are guesses and tap-element refuses them.`
      : "",
    // Every element, not the first 20: rows further down and toolbar items
    // were missing while `tap-element` could still find them. `ref` is what
    // `tap-element --ref` takes; `frame` is in device points, for `tap`.
    elements.length
      ? renderTable(
          ["ref", "role", "label", "frame", "source file"],
          elements.map((element) => {
            const frame = isRecord(element.frame) ? element.frame : null;
            const role = asString(element.role) ?? asString(element.elementType) ?? "";
            return [
              asString(element.ref) ?? element.id,
              isInferred(element)
                ? `${role} (inferred)`
                : isRecord(element.metadata) && element.metadata.ADEUnplaced === true ? `${role} (unplaced)` : role,
              iosSnapshotLabelCell(element),
              frame && typeof frame.x === "number" && typeof frame.y === "number"
                && typeof frame.width === "number" && typeof frame.height === "number"
                ? `${Math.round(frame.x)},${Math.round(frame.y)} ${Math.round(frame.width)}x${Math.round(frame.height)}`
                : "",
              element.sourceFile
                ? `${element.sourceFile}${element.sourceLine ? `:${element.sourceLine}` : ""}`
                : "",
            ];
          }),
          "",
          { fullColumns: ["ref", "label", "frame"] },
        )
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/* ── One action answer ─────────────────────────────────────────────────── */

/** Actions that land on a point when they have no element. */
const POINT_ACTIONS = new Set(["click", "tap", "long-press", "hover", "drag", "swipe", "scroll"]);

/** `button "Save" (obs-…:e:12)`: role, name, and the handle the agent can reuse. */
function actionElementLabel(element: JsonObject): string {
  const role = asString(element.role) ?? asString(element.tagName) ?? asString(element.elementType) ?? "element";
  const name = asString(element.title)
    ?? asString(element.label)
    ?? asString(element.text)
    ?? asString(element.value)
    ?? asString(element.placeholder)
    ?? asString(element.identifier);
  const ref = asString(element.handle) ?? asString(element.ref) ?? asString(element.selector);
  const shortName = name && name.length > 60 ? `${name.slice(0, 59)}…` : name;
  return `${role}${shortName ? ` ${JSON.stringify(shortName)}` : ""}${ref ? ` (${ref})` : ""}`;
}

/**
 * The two lines every acting command prints first, on every computer-use
 * surface: which element it hit, and whether anything visibly changed.
 *
 * `hit` names the resolved element, or says there was none and where the
 * input went instead. `effect` restates the result's `effect` field; an
 * `unconfirmed` one tells the agent to look before it goes on, because the
 * input was sent and nothing ADE can see changed.
 */
export function formatActionAnswerLines(
  result: JsonObject,
  options: {
    action?: string | null;
    resolved?: JsonObject | null;
    /** Overrides the no-element sentence, e.g. "no element matched" for a wait. */
    noElement?: string;
    /** Used when the result carries no `effect` (a surface that never compares). */
    fallbackEffect?: { status: string; reason: string };
  } = {},
): string[] {
  const resolved = options.resolved !== undefined ? options.resolved : firstRecord(result, ["resolved"]);
  const action = (options.action ?? asString(result.action) ?? "").toLowerCase();
  const noElement = options.noElement
    ?? (action === "wait"
      ? "no element; a wait does not act"
      : POINT_ACTIONS.has(action)
        ? "no element; acted on a point"
        : "no element; sent to whatever had focus");
  const hit = `hit: ${resolved ? actionElementLabel(resolved) : noElement}`;
  const effect = isRecord(result.effect) ? result.effect : options.fallbackEffect ?? null;
  const status = asString(effect?.status);
  const reason = asString(effect?.reason) ?? "";
  const next = isRecord(result.effect) && isRecord(result.effect.next) ? result.effect.next : null;
  const nextReason = asString(next?.reason);
  let effectLine: string;
  if (status === "observed") effectLine = `effect: observed — ${reason || "the screen changed"}`;
  else if (effect && "changed" in effect && effect.changed === false) {
    // A slow app can still answer a tap; a swipe that moved nothing is over.
    effectLine = action.includes("tap")
      ? "effect: unconfirmed — no change seen yet; take a snapshot"
      : "effect: unchanged — the screen image stayed the same";
  } else if (status === "unconfirmed") {
    // A `next:` line replaces the generic advice with the specific step.
    effectLine = `effect: unconfirmed — ${reason || "nothing on screen changed"}${nextReason ? "" : "; observe again before you continue"}`;
  } else if (status === "waiting_for_approval") {
    effectLine = `effect: waiting — ${reason || `a navigation is waiting for the user's approval in ${BRAND.NAME}`}; observe again after they answer`;
  } else if (status === "not_checked") effectLine = `effect: not checked — ${reason || "this action did not compare"}`;
  else effectLine = `effect: not checked — this ${BRAND.NAME} did not report an effect`;
  if (!nextReason) return [hit, effectLine];
  const nextCommand = asString(next?.command);
  return [hit, effectLine, `next: ${nextReason}${nextCommand ? ` — run: ${nextCommand}` : ""}`];
}

const SECRET_LINK_PARAM_RE = /(?:token|key|secret|auth|password|passwd|pwd|code|sig|signature|session|cookie|jwt)/i;

// Omit credentials and secret-bearing query params/fragments while preserving
// navigation query params and non-secret anchor/router fragments.
function linkHint(href: unknown): string | null {
  if (typeof href !== "string") return null;
  try {
    const url = new URL(href);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const safeParams: string[] = [];
    let queryLen = 0;
    for (const [key, value] of url.searchParams.entries()) {
      if (SECRET_LINK_PARAM_RE.test(key) || SECRET_LINK_PARAM_RE.test(value) || value.length > 64) continue;
      const pair = `${key}=${value}`;
      if (queryLen + pair.length > 80) break;
      safeParams.push(pair);
      queryLen += pair.length + 1;
    }
    const query = safeParams.length ? `?${safeParams.join("&")}` : "";
    const rawHash = url.hash.startsWith("#") ? url.hash.slice(1) : "";
    const safeHash = rawHash && !SECRET_LINK_PARAM_RE.test(rawHash) && rawHash.length <= 64
      ? `#${rawHash}`
      : "";
    return `${url.host}${url.pathname}${query}${safeHash}`;
  } catch {
    return null;
  }
}

function webScale(observation: JsonObject | null) {
  return observation?.screenshotScale ? `${Number(Number(observation.screenshotScale).toFixed(3))}x (pixels per CSS pixel)` : null;
}

/** The rows of a DOM element list, shared by the browser and App Control. */
function domElementTable(elements: JsonObject[]): string {
  const hasContext = elements.some((element) => Boolean(asString(element.context)));
  const rows = elements.map((element) => {
    const center = firstRecord(element, ["center"]);
    const x = typeof center?.x === "number" ? Math.round(center.x) : "";
    const y = typeof center?.y === "number" ? Math.round(center.y) : "";
    const base = [
      element.index,
      element.handle,
      element.role ?? element.tagName,
      element.label ?? element.text ?? element.value,
    ];
    if (hasContext) base.push(asString(element.context) ?? "");
    base.push(
      x === "" || y === "" ? "" : `${x},${y}${element.offscreen === true ? " (off screen)" : ""}`,
      linkHint(element.href) ?? element.selector,
    );
    return base;
  });
  return renderTable(
    hasContext
      ? ["#", "handle", "role/tag", "label", "context", "center", "href / selector"]
      : ["#", "handle", "role/tag", "label", "center", "href / selector"],
    rows,
    "(no DOM elements)",
    { fullColumns: ["handle"] },
  );
}

/** A browser acting command: the answer lines, then the post-action observation. */
export function formatBrowserAction(value: unknown): string {
  const result = isRecord(value) ? value : {};
  const trace = firstRecord(result, ["trace"]);
  const signin = firstRecord(result, ["signin"]);
  const signinFilled = Array.isArray(signin?.filled)
    ? signin.filled.filter((entry): entry is string => typeof entry === "string")
    : [];
  // The result names the site, the account and which fields were filled —
  // never a value. The password stays inside the page.
  const signinSite = asString(signin?.site) ?? "the page";
  const signinLine = !signin
    ? null
    : signin.created === true
      ? `signed up: a new password for ${signinSite}${asString(signin.username) ? ` (${asString(signin.username)})` : ""} is saved in Passwords and typed into the form (filled: ${signinFilled.join(", ") || "nothing"}). Submit the form; \`daex browser signin\` uses it from now on.`
      : signin.signInYourself === true
        ? `not signed in: the person chose to sign in to ${signinSite} themselves. Run \`${asString(result.userBrowserTarget)
          ? "daex screen handoff"
          : "daex browser handoff --tab <id>"} --reason "sign in to ${signinSite}"\` to wait for them.`
        : `signed in: ${signinSite} as ${asString(signin.username) ?? "(saved login)"} (filled: ${signinFilled.join(", ") || "nothing"})`;
  return [
    ...(signinLine ? [signinLine] : []),
    ...formatActionAnswerLines(result, {
      action: asString(trace?.action),
      // signin targets no single element: it types into whichever login fields
      // the page presented, and the `signed in` line already says which.
      ...(signin ? { noElement: "the page's login fields" } : {}),
    }),
    "",
    formatBrowserObservation(value, true),
  ].join("\n");
}

/** An App Control acting command: the answer lines, then what the app shows now. */
export function formatAppControlAction(value: unknown): string {
  const result = isRecord(value) ? value : {};
  const trace = firstRecord(result, ["trace"]);
  return [
    ...formatActionAnswerLines(result, { action: asString(trace?.action) }),
    "",
    formatAppControlObservation(result, true),
  ].join("\n");
}

export function formatAppControlObservation(value: unknown, action = false): string {
  const result = isRecord(value) ? value : {};
  const trace = firstRecord(result, ["trace"]);
  const observation = firstRecord(result, ["observation"]) ?? (action ? null : result);
  const dom = observation ? firstRecord(observation, ["dom"]) : null;
  const elements = firstArray(dom ?? {}, ["elements"]);
  const header = renderKeyValues(BRAND.NAME + (action ? " App Control action" : " App Control observation"), [
    ["ok", result.ok === false ? false : null],
    ["action", trace?.action],
    ["url", observation?.url],
    ["title", observation?.title],
    ["image", observation?.filePath ?? observation?.relativePath],
    ["screenshotScale", webScale(observation)],
    ["element map", firstRecord(observation ?? {}, ["elementMap"])?.filePath],
    ["trace", action ? null : trace?.id],
    [
      "dom elements",
      dom ? `${elements.length}/${dom.elementCount ?? elements.length}` : null,
    ],
  ]);
  const sections = [header];
  if (Array.isArray(observation?.warnings)) sections.push(...observation.warnings.map(String));
  if (elements.length) sections.push("", domElementTable(action ? elements.slice(0, 12) : elements));
  if (action && elements.length > 12) sections.push("Showing 12 elements. Run observe for the full list.");
  return sections.join("\n");
}

/** Show the match and measured input effect when available. */
export function formatAppleAction(value: unknown, action: string): string {
  const result = isRecord(value) ? value : {};
  const match = firstRecord(result, ["match"]);
  const element = match ? firstRecord(match, ["element"]) : null;
  const resolved = element ? { ...element, ref: match?.ref ?? null } : null;
  const lines = formatActionAnswerLines(result, {
    action: asString(result.action) ?? action,
    resolved,
    ...(result.ok === false && !resolved ? { noElement: "no element matched" } : {}),
    fallbackEffect: { status: "not_checked", reason: IOS_SIMULATOR_ACTION_NOT_COMPARED_REASON },
  });
  return [
    ...lines,
    "",
    renderKeyValues(`${BRAND.NAME} Apple device action`, [
      ["ok", result.ok === false ? false : null],
      ["action", asString(result.action) ?? action],
      ["matches", typeof result.matchCount === "number" && result.matchCount > 1 ? result.matchCount : null],
      ["held", typeof result.durationMs === "number" ? `${result.durationMs} ms` : null],
      // `fill-element` reads the field back: verified, not-seen or unknown.
      ["typed", result.typed],
      ["typed detail", result.typedDetail],
      // `type`: which element had keyboard focus, or that none did.
      ["focus", result.focus === "field" ? asString(result.focused) ?? "a field" : result.focus],
      ["message", result.message],
    ], ["message", "typed detail", "focus"]),
  ].join("\n");
}

function formatTabViewportSummary(
  viewportState: JsonObject | null,
  dom?: JsonObject | null,
  sleeping?: unknown,
): string | null {
  const parts: string[] = [];
  const domVp = dom ? firstRecord(dom, ["viewport"]) : null;
  const stateVp = viewportState ? firstRecord(viewportState, ["viewport"]) : null;
  const vp = domVp ?? stateVp;
  if (vp && typeof vp.width === "number" && typeof vp.height === "number") {
    parts.push(`${Math.round(vp.width)}x${Math.round(vp.height)}`);
  }
  const scroll = dom ? firstRecord(dom, ["scroll"]) : null;
  if (scroll && typeof scroll.x === "number" && typeof scroll.y === "number") {
    parts.push(`scroll ${Math.round(scroll.x)},${Math.round(scroll.y)}`);
  }
  const surface = viewportState ? asString(viewportState.surface) : null;
  if (surface) parts.push(surface);
  if (viewportState?.throttled === true) parts.push("throttled");
  if (viewportState?.keepRendering === true) parts.push("keep-rendering");
  if (sleeping === true) parts.push("sleeping");
  const visibilityState = dom ? asString(dom.visibilityState) : null;
  if (visibilityState) parts.push(visibilityState);
  const readyState = dom ? asString(dom.readyState) : null;
  if (readyState) parts.push(readyState);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function formatBrowserObservation(value: unknown, action = false): string {
  const result = isRecord(value) ? value : {};
  const observation = firstRecord(result, ["observation"]) ?? result;
  const status = firstRecord(result, ["status"]);
  const trace = firstRecord(result, ["trace"]);
  const session = firstRecord(result, ["session"]);
  const dom = firstRecord(observation, ["dom"]);
  const viewportState = firstRecord(observation, ["viewportState"]);
  const viewportSummary = formatTabViewportSummary(viewportState, dom);
  const elementMap = firstRecord(observation, ["elementMap"]);
  const diagnostics = firstRecord(observation, ["diagnostics"]);
  const consoleDiagnostics = firstArray(diagnostics ?? {}, ["console"]);
  const networkDiagnostics = firstArray(diagnostics ?? {}, ["network"]);
  const elements = firstArray(dom ?? {}, ["elements"]);
  const traceStatus = asString(trace?.status);
  const pendingRequests = typeof diagnostics?.pendingRequestCount === "number" && diagnostics.pendingRequestCount > 0
    ? diagnostics.pendingRequestCount
    : null;
  const header = renderKeyValues(`${BRAND.NAME} browser observation`, [
    ["ok", result.ok === false ? false : null],
    ["session", action ? null : session?.id ?? observation.sessionId ?? trace?.sessionId],
    ["tab", observation.tabId ?? status?.activeTabId],
    ["url", observation.url ?? status?.url],
    ["title", observation.title ?? status?.title],
    ["image", observation.filePath ?? observation.relativePath],
    ["screenshotScale", webScale(observation)],
    ["screenshot unavailable", observation.screenshotUnavailable],
    ["element map", elementMap?.filePath ?? elementMap?.relativePath],
    [
      "size",
      !action && observation.width && observation.height
        ? `${observation.width}x${observation.height}`
        : null,
    ],
    ["viewport", action ? null : viewportSummary],
    ["captured", action ? null : observation.capturedAt],
    ["tab owner lane", action ? null : observation.ownerLaneId ?? status?.ownerLaneId],
    ["tab owner chat", action ? null : observation.ownerChatSessionId ?? status?.ownerChatSessionId],
    ["trace", action ? null : trace?.id],
    ["trace status", traceStatus && traceStatus !== "ok" && traceStatus !== "completed" ? traceStatus : null],
    ["trace error", trace?.error],
    ["pending requests", pendingRequests],
    ["console issues", consoleDiagnostics.length || null],
    ["network issues", networkDiagnostics.length || null],
    [
      "dom elements",
      dom
        ? `${elements.length}/${dom.elementCount ?? elements.length}`
        : null,
    ],
    ["focus", asString(dom?.focusKey)],
  ]);
  const sections = [header];
  // A full sentence with two commands in it: its own line, where a key/value
  // row would cut it short.
  const narrowPageHint = asString(observation.narrowPageHint);
  if (narrowPageHint) sections.push("", `note: ${narrowPageHint}`);
  const screenshotWarning = asString(observation.screenshotWarning);
  if (screenshotWarning) sections.push("", `warning: ${screenshotWarning}`);
  if (elements.length) sections.push("", domElementTable(action ? elements.slice(0, 12) : elements));
  if (action && elements.length > 12) sections.push("Showing 12 elements. Run observe for the full list.");
  if (consoleDiagnostics.length) {
    sections.push(
      "",
      renderTable(
        ["level", "message", "source"],
        consoleDiagnostics.slice(-6).map((entry) => [
          entry.level,
          entry.message,
          [entry.sourceId, entry.line].filter(Boolean).join(":"),
        ]),
        "(no console diagnostics)",
      ),
    );
  }
  if (networkDiagnostics.length) {
    sections.push(
      "",
      renderTable(
        ["status", "method", "url", "error"],
        networkDiagnostics.slice(-6).map((entry) => [
          entry.statusCode,
          entry.method,
          entry.url,
          entry.error,
        ]),
        "(no network diagnostics)",
      ),
    );
  }
  return sections.join("\n");
}

/** The chat's attachment to the user's own browser, as `browser status` shows it. */
function formatUserBrowserStatus(userBrowser: JsonObject): string {
  const tab = firstRecord(userBrowser, ["tab"]);
  const available = firstArray(userBrowser, ["available"]);
  const rows: Array<[string, unknown]> = userBrowser.attached === true
    ? [
      ["attached", `${asString(userBrowser.browserLabel) ?? "browser"} on ${asString(userBrowser.machine) ?? "this computer"}`],
      ["tab", tab?.title],
      ["url", tab?.url],
      ["since", userBrowser.attachedAt],
    ]
    : [
      ["attached", `no — this chat uses ${BRAND.NAME}'s browser`],
      [
        "remote debugging on",
        available.filter((entry) => entry.remoteDebugging === true).map((entry) => entry.label).join(", ") || "none",
      ],
    ];
  return renderKeyValues("Your browser", rows);
}

/** Shared by `cli.ts` and the fast path for `browser status|tabs|open|close`. */
export function formatBrowserStatus(value: unknown, compactActionLabel?: string): string {
  const status = isRecord(value) ? value : {};
  const userBrowser = firstRecord(status, ["userBrowser"]);
  if (userBrowser) {
    const { userBrowser: _userBrowser, builtInUnavailable, ...builtIn } = status;
    const unavailable = asString(builtInUnavailable);
    const rest = unavailable
      ? `${BRAND.NAME} browser: ${unavailable}`
      : Object.keys(builtIn).length ? formatBrowserStatus(builtIn) : "";
    return [formatUserBrowserStatus(userBrowser), ...(rest ? ["", rest] : [])].join("\n");
  }
  if (status.status === "forwarded_to_desktop") {
    const desktop = asString(status.desktopLabel);
    const reason = asString(status.reason);
    const nextStep = asString(status.nextStep);
    const noLaneToPin = Boolean(nextStep && !nextStep.startsWith("Or "));
    return renderKeyValues(`${BRAND.NAME} browser`, [
      ["url", status.url],
      [
        "opened",
        status.awaitingApproval === true
          ? `waiting for approval on ${desktop ?? "the attached desktop"} — reaching this port needs a yes in ${BRAND.NAME}`
          : status.acknowledged === true
            ? `on ${desktop ?? "the attached desktop"} via tunnel`
            : noLaneToPin
              ? "no desktop is attached to this machine"
              : `no desktop is attached to this machine; open ${BRAND.NAME} Desktop with this lane pinned`,
      ],
      ["request", status.requestId],
      ["note", reason],
      ["screen", asString(status.screenError) ? `could not open it on this lane's screen: ${asString(status.screenError)}` : null],
      ...(status.acknowledged === true ? [] : [["next", nextStep] as [string, unknown]]),
    ], ["next"]);
  }
  if (status.status === "opened_on_lane_screen") {
    const opened = status as Partial<LaneScreenOpenResult>;
    const windows = Array.isArray(opened.windows) ? opened.windows.filter(isRecord) : [];
    return renderKeyValues(`${BRAND.NAME} browser`, [
      ["url", status.url],
      ["opened", `on this lane's own screen (${asString(opened.appName) ?? "browser"}); no ${BRAND.NAME} Desktop took the page`],
      ["windows", windows.map((window) => asString(window.title) ?? `#${String(window.id)}`).join(", ") || null],
      ["next", opened.browserAttached === true
        ? `${BRAND.CLI} browser observe --text, then ${BRAND.CLI} browser click / fill / type on what it lists (this chat drives that page over CDP)`
        : `${BRAND.CLI} screen observe --text, then ${BRAND.CLI} screen click / type / press on what it lists`],
    ], ["next"]);
  }
  const ownTabs = Array.isArray(status.tabs) ? status.tabs.filter(isRecord) : [];
  const otherBrowsers = Array.isArray(status.otherBrowsers) ? status.otherBrowsers.filter(isRecord) : [];
  const tabs = [
    ...ownTabs,
    ...otherBrowsers.flatMap((browser) => (Array.isArray(browser.tabs) ? browser.tabs.filter(isRecord) : [])),
  ];
  const activeTabId = asString(status.activeTabId);
  const machineLabel = (machine: unknown): string | null => {
    if (!isRecord(machine)) return null;
    const name = asString(machine.name) ?? "?";
    if (machine.userComputer === true) return `${name} (the user's)`;
    return machine.here === true ? `${name} (here)` : name;
  };
  const usage = (count: unknown, limit: unknown): string => {
    const tabCount = typeof count === "number" ? count : 0;
    if (typeof limit !== "number" || limit <= 0) return String(tabCount);
    return `${tabCount} of ${limit}${tabCount >= limit ? " (full)" : ""}`;
  };
  const ownCount = typeof status.tabCount === "number" ? status.tabCount : ownTabs.length;
  const tabUsage = otherBrowsers.length > 0 || isRecord(status.machine)
    ? [
      `${machineLabel(status.machine) ?? "this chat's browser"}: ${usage(ownCount, status.tabLimit)}`,
      ...otherBrowsers.map((browser) => `${machineLabel(browser.machine) ?? "?"}: ${usage(browser.tabCount, browser.tabLimit)}`),
    ].join("; ")
    : typeof status.tabLimit === "number"
      ? `${ownCount} of ${status.tabLimit}${ownCount >= status.tabLimit ? " — at the limit; close one of your tabs or a free one before opening another" : ""}`
      : String(ownCount);
  const idleForTab = (tab: Record<string, unknown>): string | null => {
    const last = asString(tab.ownerLastActiveAt);
    if (!last) return null;
    const elapsed = Date.now() - Date.parse(last);
    if (!Number.isFinite(elapsed) || elapsed < 60_000) return null;
    const minutes = Math.round(elapsed / 60_000);
    return minutes < 60 ? `idle ${minutes}m` : `idle ${Math.round(minutes / 60)}h`;
  };
  const callerChatSessionId = process.env.ADE_CHAT_SESSION_ID?.trim() || null;
  const ownerForTab = (tab: Record<string, unknown>): string => {
    const id = asString(tab.id) ?? "<id>";
    const lane = asString(tab.ownerLaneId);
    const chat = asString(tab.ownerChatSessionId);
    if (asString(tab.ownerChatSessionId) === callerChatSessionId && callerChatSessionId) {
      const idle = idleForTab(tab);
      return idle ? `this chat · ${idle}` : "this chat";
    }
    if (tab.claimable === true) {
      if (chat || lane) return `free (its chat went idle) — daex browser claim --tab ${id}`;
      return asString(tab.openedBy) === "human" || tab.keptByPerson === true
        ? `free (the user's tab; ask first) — daex browser claim --tab ${id}`
        : `free — daex browser claim --tab ${id}`;
    }
    const chatTitle = asString(tab.ownerChatTitle);
    const laneName = asString(tab.ownerLaneName);
    const holder = [
      chat ? (chatTitle ? `"${chatTitle}"` : `chat ${chat}`) : null,
      lane ? `lane ${laneName ?? lane}` : null,
    ].filter(Boolean).join(" · ");
    const idle = idleForTab(tab);
    const handoff = isRecord(tab.handoff) ? tab.handoff : null;
    const handoffExpiresAt = handoff ? asString(handoff.expiresAt) : null;
    const handoffText = handoff
      ? (handoffExpiresAt ? `the user (signing in, until ${handoffExpiresAt})` : "the user (signing in)")
      : null;
    const text = [holder || handoffText || "free", idle].filter(Boolean).join(" · ");
    return tab.heldByOtherChat === true ? `${text} (held)` : text;
  };
  const openedForTab = (tab: Record<string, unknown>): string => {
    const by = asString(tab.openedBy);
    if (by === "chat") {
      const chat = asString(tab.openedByChatSessionId);
      if (chat && chat === callerChatSessionId) return "this chat";
      const title = asString(tab.openedByChatTitle);
      return title ? `"${title}"` : chat ? `chat ${chat}` : "an agent";
    }
    if (by === "human") return "the user";
    return "";
  };
  const signInForTab = (tab: Record<string, unknown>): string => {
    const profile = asString(tab.isolatedProfile);
    const base = profile ? `isolated "${profile}"` : "shared";
    return isRecord(tab.pendingHttpAuth) ? `${base} (sign-in needed)` : base;
  };
  const loadFailureForTab = (tab: Record<string, unknown> | null | undefined): string | null => {
    const failure = isRecord(tab?.loadError) ? tab.loadError : null;
    return failure ? asString(failure.description) ?? "the page did not load" : null;
  };
  const httpSignInForTab = (tab: Record<string, unknown> | null | undefined): string | null => {
    const challenge = isRecord(tab?.pendingHttpAuth) ? tab.pendingHttpAuth : null;
    if (!challenge) return null;
    const target = httpAuthChallengeTarget({
      isProxy: challenge.isProxy === true,
      origin: asString(challenge.origin) ?? null,
      host: asString(challenge.host) ?? "this page",
      port: typeof challenge.port === "number" ? challenge.port : 0,
    });
    const realm = asString(challenge.realm);
    return `${target}${realm ? ` (realm "${realm}")` : ""} waits for a person to sign in; ask the user, or open another page to cancel`;
  };
  const closedTab = isRecord(status.closedTab) ? status.closedTab : null;
  const closedLine = closedTab
    ? `closed: ${asString(closedTab.id) ?? "?"}${asString(closedTab.url) ? ` ${asString(closedTab.url)}` : ""} (opened by ${openedForTab(closedTab) || "?"}; held by ${ownerForTab({ ...closedTab, claimable: undefined, heldByOtherChat: undefined }) || "nobody"})`
    : null;
  const targetTabId = asString(status.targetTabId)
    ?? (compactActionLabel ? activeTabId : null);
  const targetTab = targetTabId ? ownTabs.find((tab) => asString(tab.id) === targetTabId) ?? null : null;
  const targetVerb = compactActionLabel
    ? "tab"
    : status.targetTabCreated === true
      ? "opened"
      : "navigated";
  const targetLine = targetTabId
    ? `${targetVerb}: ${targetTabId}${
      asString(targetTab?.url) ? ` ${asString(targetTab?.url)}` : ""
    }`
    : null;
  if (closedLine && !targetLine) {
    return [
      closedLine,
      renderKeyValues(`${BRAND.NAME} browser`, [
        ["tabs", tabUsage],
        ["active tab", activeTabId],
      ]),
    ].join("\n");
  }
  if (targetLine) {
    const otherTabs = ownTabs.length - (targetTab ? 1 : 0);
    return [
      targetLine,
      "",
      renderKeyValues(`${BRAND.NAME} browser`, [
        ["title", targetTab?.title],
        ["loading", targetTab?.isLoading ?? targetTab?.loading],
        ["load failed", loadFailureForTab(targetTab)],
        ["sign-in needed", httpSignInForTab(targetTab)],
        ["owner", targetTab ? ownerForTab(targetTab) : null],
        ["sign-in", targetTab ? signInForTab(targetTab) : null],
        ["viewport", targetTab ? formatTabViewportSummary(firstRecord(targetTab, ["viewportState"]), null, targetTab.sleeping) : null],
        ["other tabs", otherTabs > 0 ? `${otherTabs} (daex browser status lists them)` : null],
      ], ["sign-in needed"]),
    ].join("\n");
  }
  const route = isRecord(status.route) ? status.route : null;
  const relevant = tabs.filter((tab) => tab.id === activeTabId || tab.pendingHttpAuth || isRecord(tab.handoff) ||
    (callerChatSessionId && tab.ownerChatSessionId === callerChatSessionId));
  const listed = tabs.length <= 3 ? tabs : relevant.length ? relevant : tabs.slice(0, 3);
  const showMachines = listed.some((tab) => isRecord(tab.machine));
  const showViewport = listed.some((tab) => isRecord(tab.viewportState));
  const activeTabRecord = ownTabs.find((tab) => asString(tab.id) === activeTabId) ?? null;
  const pendingSignInSummaries = ownTabs
    .map((tab) => {
      const note = httpSignInForTab(tab);
      if (!note) return null;
      const tabId = asString(tab.id);
      return tabId && tabId !== activeTabId ? `${tabId}: ${note}` : note;
    })
    .filter((entry): entry is string => entry !== null);
  const signInNeededSummary = pendingSignInSummaries.length > 0
    ? pendingSignInSummaries.join("; ")
    : null;
  const availability = asString(status.availability) ?? asString(route?.availability);
  return [
    ...(closedLine ? [closedLine, ""] : []),
    renderKeyValues(`${BRAND.NAME} browser`, [
      ["availability", availability && availability !== "ready" ? availability : null],
      ["route", route ? `${machineLabel(route.browser) ?? "?"} — ${asString(route.reason) ?? ""}` : null],
      ["isolated tabs", route?.isolatedTabs],
      ["--tab commands", route?.tabCommands],
      ["fallback", route?.fallback],
      ["tabs", tabUsage],
      ["visible", status.visible],
      ["attached", status.attached],
      ["active tab", activeTabId],
      ["url", status.url],
      ["title", status.title],
      ["loading", status.isLoading ?? status.loading],
      ["load failed", loadFailureForTab(activeTabRecord)],
      ["viewport", activeTabRecord ? formatTabViewportSummary(firstRecord(activeTabRecord, ["viewportState"]), null, activeTabRecord.sleeping) : null],
      ["sign-in needed", signInNeededSummary],
      ["back", status.canGoBack],
      ["forward", status.canGoForward],
      ["inspecting", status.isInspecting ?? status.inspecting],
      ["selection", status.hasSelection],
      ["active tab owner lane", status.ownerLaneId],
      ["active tab owner chat", status.ownerChatSessionId],
      ["active tab owner claimed", status.ownerClaimedAt],
    ], ["availability", "route", "isolated tabs", "--tab commands", "fallback", "tabs", "sign-in needed"]),
    "",
    renderTable(
      ["active", "tab", ...(showMachines ? ["machine"] : []), "owner", "opened by", "sign-in", ...(showViewport ? ["viewport"] : []), "title", "url"],
      listed.map((tab) => [
        asString(tab.id) === activeTabId && ownTabs.includes(tab) ? "*" : "",
        tab.id,
        ...(showMachines ? [machineLabel(tab.machine) ?? ""] : []),
        ownerForTab(tab),
        openedForTab(tab),
        signInForTab(tab),
        ...(showViewport ? [formatTabViewportSummary(firstRecord(tab, ["viewportState"]), null, tab.sleeping) ?? ""] : []),
        tab.title,
        tab.url,
      ]),
      "Browser tabs\n(no browser tabs)",
      { fullColumns: ["tab", "machine", "owner"] },
    ),
    ...(tabs.length > listed.length ? [`${tabs.length - listed.length} more tabs (browser status --json lists all).`] : []),
    ...(tabs.length > 0
      ? ["", "Close your own tabs when done. Any agent may close any tab, but check the owner first: prefer this chat's tabs and free ones, leave a tab another chat holds unless the task needs it, and never close a tab the user opened or kept without asking."]
      : []),
  ].join("\n");
}

/** The page text itself, under one line saying which slice of how much it is. */
export function formatBrowserText(value: unknown): string {
  const result = isRecord(value) ? value : {};
  const text = asString(result.text) ?? "";
  const offset = typeof result.offset === "number" ? result.offset : 0;
  const total = typeof result.totalChars === "number" ? result.totalChars : text.length;
  const nextOffset = typeof result.nextOffset === "number" ? result.nextOffset : null;
  const header = [
    asString(result.title) ?? asString(result.url) ?? `${BRAND.NAME} browser text`,
    `chars ${offset}-${offset + text.length} of ${total} (${asString(result.source) ?? "body"})`,
  ];
  const footer = nextOffset == null
    ? []
    : ["", `(more: daex browser text --offset ${nextOffset}${result.tabId ? ` --tab ${String(result.tabId)}` : ""})`];
  return [...header, "", text || "(no text on this page)", ...footer].join("\n");
}

/** `deviceNotice` / `deviceNotices` on an Apple result, as lines. */
export function deviceNoticeLines(value: unknown): string[] {
  if (!isRecord(value)) return [];
  const many = Array.isArray(value.deviceNotices) ? value.deviceNotices : [];
  return [value.deviceNotice, ...many].filter(
    (line): line is string => typeof line === "string" && line.trim().length > 0,
  );
}

/** The first line of a browser command's text output: which browser it ran in, when that needs saying. */
export function browserTargetLine(value: unknown): string {
  return userBrowserTargetLine(value) || builtInBrowserHostLine(value);
}

/**
 * `target: your Google Chrome on <machine>` — printed first by every command
 * that acted in the user's own browser (`ade browser attach`), so neither the
 * agent nor the user mistakes it for ADE's browser. Empty otherwise.
 */
function userBrowserTargetLine(value: unknown): string {
  if (!isRecord(value) || value.attached === true) return "";
  const target = asString(value.userBrowserTarget);
  return target ? `${USER_BROWSER_TARGET_PREFIX} ${target}\n` : "";
}

/**
 * Which machine's ADE browser a command ran in, when that is not simply "the
 * one beside the agent" (`BuiltInBrowserHostNote`). Printed first, so an agent
 * whose user sits at another computer knows where its tab is and can say so.
 */
function builtInBrowserHostLine(value: unknown): string {
  const host = isRecord(value) && isRecord(value.browserHost) ? value.browserHost : null;
  if (!host) return "";
  const machine = asString(host.machine) ?? "another computer";
  if (host.userComputer === true) {
    return `browser: on ${machine}, the computer the user sits at. They see this tab and it uses their sign-ins.\n`;
  }
  if (host.userElsewhere === true) {
    return "browser: on this machine. The user drives this chat from another computer, so they cannot see this browser and it has none of their tabs.\n";
  }
  if (asString(host.machine)) {
    return `browser: on ${machine}, whose browser holds this tab. The user does not send this chat's messages from there.\n`;
  }
  return "";
}

export function formatBrainStatus(value: unknown): string {
  const result = isRecord(value) ? value : {};
  const runtime = isRecord(result.runtime) ? result.runtime : result;
  const service = isRecord(result.service) ? result.service : null;
  const starting = result.starting === true || runtime.starting === true;
  // The readiness snapshot the phone's recovery card reads. Rendered here so a
  // terminal on the wedged machine is told WHY phone sync has no port, instead
  // of being shown a blank `port` row and left to guess.
  const projectHost = isRecord(result.projectHost) ? result.projectHost : null;
  const hostState = projectHost ? asString(projectHost.state) : null;
  const hostConflict = projectHost && isRecord(projectHost.conflict)
    ? projectHost.conflict
    : null;
  const hostOwner = hostConflict
    ? [asString(hostConflict.ownerLabel), asString(hostConflict.projectLabel)]
      .filter((entry): entry is string => Boolean(entry))
      .join(" \u00b7 ")
    : null;
  const rendered = renderKeyValues(`${BRAND.NAME} brain`, [
    ["ok", result.ok],
    [
      "endpoint",
      runtime.running === true
        ? "running"
        : typeof runtime.unreachableBrainPid === "number"
          ? `brain pid ${runtime.unreachableBrainPid} is running on a pipe name this daex does not know`
          : "not responding",
    ],
    ["socket", runtime.socketPath],
    ["endpoint note", runtime.endpointNote],
    ["version", runtime.version],
    // Only when it differs: one version normally, both when they drift.
    [
      "desktop app",
      machineVersionsDrift({ brainVersion: asString(runtime.version), appVersion: asString(runtime.desktopAppVersion) })
        ? asString(runtime.desktopAppVersion)
        : null,
    ],
    ["pid", runtime.pid],
    [
      "starting",
      starting
        ? "yes \u00b7 the background service is up and its brain is coming up; nothing to repair"
        : null,
    ],
    ["channel", runtime.packageChannel],
    ["build", runtime.buildHash],
    ["role", runtime.defaultRole],
    ["project", runtime.projectRoot],
    ["service", service ? service.message : null],
    ["port", result.port],
    ["connected peers", result.connectedPeers],
    [
      "project host",
      hostState
        ? `${hostState}${projectHost?.headline ? ` \u00b7 ${asString(projectHost.headline) ?? ""}` : ""}`
        : null,
    ],
    ["blocking runtime", hostOwner || null],
    [
      "recovery",
      hostConflict
        ? hostConflict.recoveryEligible === true
          ? "a paired device can stop the blocking runtime"
          : "not eligible for a one-tap stop"
        : null,
    ],
    ["last failure", result.lastFailure],
    // The endpoint note is a sentence to read whole; it already says what the
    // message would repeat when the brain sits on a name this ade cannot reach.
    ["message", starting || result.message === runtime.endpointNote ? null : result.message],
  ], ["endpoint note"]);
  // `technicalDetail` is multi-line (pid, port, socket, command line) and would
  // be truncated to one 96-column cell by the key/value renderer, so it gets
  // its own block — the same shape `formatGithubAppUserAuth` uses.
  if (!projectHost || hostState === "ready") return rendered;
  const detailLines = [
    asString(projectHost.body),
    ...(asString(hostConflict?.technicalDetail) ?? "").split(/\r?\n/),
  ]
    .map((line) => line?.trim() ?? "")
    .filter(Boolean);
  if (detailLines.length === 0) return rendered;
  return [
    rendered,
    "",
    "Project host",
    ...detailLines.map((line) => `  ${line}`),
  ].join("\n");
}
