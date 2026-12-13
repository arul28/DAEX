/**
 * The ADE Cloud iPhone on Revyl (`cloudPhoneDriver.ts` has the shape).
 *
 * Revyl has no token for one phone, so every call goes through ADE's server
 * (`CloudProvider.phoneCall`, `/cloud/phone/call`), which holds Revyl's key,
 * names the account's live phone, and allows only the calls listed in
 * `phoneRevyl.ts`. Revyl answers the raw accessibility tree and plain device
 * actions; this driver turns them into the same screen text and `act` steps
 * NoMac answers (`cloudPhoneScreenText.ts`), and a build (the account's,
 * `cloudPhoneRevylBuilds.ts`) into an install and a launch. It never calls
 * Revyl's AI-billed steps: an element is found in the tree, here.
 */

import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import { withoutPhoneProviderNames } from "../../../../../account-directory/src/cloud/contract";
import { isPathInside } from "../shared/pathCompare";
import { CloudProviderError } from "./cloudProvider";
import {
  CloudPhoneError,
  CloudPhoneGoneError,
  envValues,
  sleep,
  textAnswer,
  type CloudPhoneDriver,
  type CloudPhoneDriverContext,
  type CloudPhoneHeld,
  type CloudPhoneToolAnswer,
} from "./cloudPhoneDriver";
import { findElement, readTarget, screenOf, screenText, stepWords, swipeOnPanel, targetWords, toPanel, type Screen, type StepTarget, type Turn } from "./cloudPhoneScreenText";
import { BRAND } from "../../../shared/brand";
import { CONNECT_WAIT_MS, createRevylBuilds, parseJson, refusalOf, refusedError, SAFE_TO_REPEAT, SLOW_CALL_MS, type Raw } from "./cloudPhoneRevylBuilds";

/** One command's calls: its first finding no live phone means the phone ended before it (`CloudPhoneGoneError`). */
type Command = { first: boolean };
const command = (): Command => ({ first: true });

/** `wait` and `gone` read the screen this often, for at most this long. */
const WAIT_POLL_MS = 700;
const WAIT_LIMIT_S = 30;
/** After an app launches, its first screen is read after this. */
const LAUNCH_SETTLE_MS = 1_500;
/** Reads of a just-launched app's screen before its empty answer is shown as it is. */
const LAUNCH_SETTLE_READS = 4;
const LOG_LINES = 200;
const ASYNC_INSTALL_TIMEOUT_MS = 10 * 60_000;
const ASYNC_INSTALL_POLL_BASE_MS = 500;
const ASYNC_INSTALL_POLL_MAX_MS = 2_000;
const ASYNC_INSTALL_POLL_CALL_CAP_MS = 30_000;
const INSTALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOREKIT_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Safely reads a local `.storekit` file from a single verified handle: rejects symlinks
 * (both on the file itself and any escaping parent link when `authorizedRoot` is provided),
 * validates size and regular-file type on the opened handle, and reads directly from it.
 */
async function readVerifiedStoreKitFile(
  rawPath: string,
  authorizedRoot?: string,
): Promise<{ filename: string; bytes: Buffer } | { error: string }> {
  if (!rawPath || rawPath.includes("\0")) {
    return { error: "storekit takes a .storekit file path, disable, clear, or status." };
  }
  if (!authorizedRoot) {
    return { error: "StoreKit file upload requires an authorized workspace directory." };
  }
  const absRoot = path.resolve(authorizedRoot);
  const resolved = path.resolve(absRoot, rawPath);
  if (!resolved.toLowerCase().endsWith(".storekit")) {
    return { error: "storekit takes a .storekit file path, disable, clear, or status." };
  }
  // Reject lexical escapes before touching the filesystem (`isPathInside(candidate, parent)`).
  if (!isPathInside(resolved, absRoot)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(absRoot);
  } catch {
    return { error: "StoreKit source directory could not be verified." };
  }
  // Reject any intermediate symlink or Windows junction inside the authorized root BEFORE opening.
  const relFromRoot = path.relative(absRoot, resolved);
  if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  let cur = absRoot;
  for (const segment of relFromRoot.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, segment);
    const segStat = await fs.promises.lstat(cur).catch(() => null);
    if (!segStat) {
      return { error: `Could not read ${resolved}.` };
    }
    if (segStat.isSymbolicLink()) {
      return { error: "StoreKit configuration path cannot traverse symbolic links." };
    }
  }
  let lstat: fs.Stats;
  try {
    lstat = await fs.promises.lstat(resolved);
  } catch {
    return { error: `Could not read ${resolved}.` };
  }
  if (lstat.isSymbolicLink()) {
    return { error: "StoreKit configuration cannot be a symbolic link." };
  }
  if (!lstat.isFile()) {
    return { error: "StoreKit configuration must be a regular .storekit file." };
  }
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(resolved);
  } catch {
    return { error: `Could not read ${resolved}.` };
  }
  // Verify canonical containment (`isPathInside(candidate, parent)`).
  if (!isPathInside(realPath, realRoot)) {
    return { error: "StoreKit configuration path escapes the authorized workspace directory." };
  }
  const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolved, flags);
  } catch {
    return { error: `Could not safely open ${resolved}.` };
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > STOREKIT_MAX_BYTES) {
      return { error: "StoreKit configuration must be a non-empty .storekit file under 10 MB." };
    }
    // Verify opened handle matches lstat on ALL platforms (Windows Node 22.13 may report stat.dev === 0).
    const devMismatch = fdStat.dev !== 0 && lstat.dev !== 0 && fdStat.dev !== lstat.dev;
    if (fdStat.ino !== lstat.ino || devMismatch) {
      return { error: "StoreKit configuration changed while being read." };
    }
    const bytes = await handle.readFile();
    if (bytes.length <= 0 || bytes.length > STOREKIT_MAX_BYTES) {
      return { error: "StoreKit configuration must be a non-empty .storekit file under 10 MB." };
    }
    return { filename: path.basename(resolved), bytes };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * `key` step names as Revyl's keys (its CLI's `ParseDeviceKey`): a bare
 * Return and Delete go as `ENTER` and `BACKSPACE`, every other key and any
 * chord by its own name (`Escape`, `ArrowLeft`, `Meta+K` as key `k` with
 * modifier `meta`).
 */
const KEYS: Record<string, string> = {
  return: "Enter", enter: "Enter", escape: "Escape", esc: "Escape", delete: "Backspace", backspace: "Backspace", tab: "Tab", space: "Space",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight", home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown",
};
const MODIFIERS: Record<string, string> = { cmd: "meta", command: "meta", meta: "meta", shift: "shift", alt: "alt", option: "alt", opt: "alt", ctrl: "ctrl", control: "ctrl" };

/** `return`, `left`, `cmd+k`, `shift+tab` as Revyl's key call, or why not. */
function keyCall(words: string): { key: string; modifiers?: string[] } | string {
  const parts = words.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean);
  const last = parts.pop() ?? "";
  const modifiers = [...new Set(parts.map((part) => MODIFIERS[part] ?? ""))];
  if (modifiers.includes("") ) return `${words} has a modifier this phone doesn't know (cmd, shift, alt, ctrl)`;
  const named = KEYS[last] ?? (modifiers.length && /^[a-z0-9]$/.test(last) ? last : null);
  if (!named) return "key is return, escape, delete, tab, space, up, down, left, right, home, end, pageup or pagedown, or a chord such as cmd+k";
  if (!modifiers.length) return { key: named === "Enter" ? "ENTER" : named === "Backspace" ? "BACKSPACE" : named };
  return { key: named, modifiers };
}
/** `scroll down` shows what is below: the finger moves up. */
const SCROLL_SWIPE: Record<string, string> = { down: "up", up: "down", left: "right", right: "left" };
const DIRECTIONS = new Set(["up", "down", "left", "right"]);

/** The `orientation` control's values (Revyl refuses its exact landscape sides on an iPhone). */
const ORIENTATIONS = new Set(["portrait", "landscape"]);
/** A Duo's postures as Revyl folds them; it has no half-open book. */
const FOLDS: Readonly<Record<string, "folded" | "unfolded">> = { closed: "folded", open: "unfolded" };

/**
 * A screenshot of a landscape phone that came back as its portrait frame with
 * the page turned inside it (Revyl's, seen 2026-12-03: 1206x2622 for an
 * 874x402 screen), turned upright: the page's top is the frame's right edge,
 * so the frame turns a quarter counterclockwise. Any other picture is as it is.
 */
export function uprightScreenshot(png: Buffer, landscape: boolean): Buffer {
  if (!landscape) return png;
  const source = PNG.sync.read(png);
  if (source.width >= source.height) return png;
  const { width, height, data } = source;
  const out = new PNG({ width: height, height: width });
  // Out (x, y) is source (width - 1 - y, x).
  for (let y = 0; y < width; y += 1) {
    const from = width - 1 - y;
    for (let x = 0; x < height; x += 1) {
      const src = (x * width + from) * 4;
      const dst = (y * height + x) * 4;
      out.data[dst] = data[src]!;
      out.data[dst + 1] = data[src + 1]!;
      out.data[dst + 2] = data[src + 2]!;
      out.data[dst + 3] = data[src + 3]!;
    }
  }
  return PNG.sync.write(out);
}
/** `perf` samples for this long by default. */
const PERF_SECONDS = 5;
/** One read of the performance capture takes this many samples at most (two a second). */
const PERF_READ_LIMIT = 5_000;
/** Pages read to reach the capture's end: a phone's longest run fits in 3. */
const PERF_PAGES_MAX = 4;

/** A device action's own answer: `{ success, error }`. */
function actionFailure(raw: Raw): string | null {
  if (raw.status >= 400) return refusalOf(raw).message || `the phone answered ${raw.status}`;
  const body = parseJson(raw);
  if (body && body.success === false) return typeof body.error === "string" && body.error ? withoutPhoneProviderNames(body.error) : "the phone refused it";
  return null;
}

/** The Dynamic Type names `simctl ui content_size` takes, as Revyl's `set_font_size` codes. */
const CONTENT_SIZE_CODES: Readonly<Record<string, string>> = {
  "extra-small": "xs", small: "s", medium: "m", large: "l", "extra-large": "xl", "extra-extra-large": "xxl", "extra-extra-extra-large": "xxxl",
  "accessibility-medium": "ax-m", "accessibility-large": "ax-l", "accessibility-extra-large": "ax-xl",
  "accessibility-extra-extra-large": "ax-xxl", "accessibility-extra-extra-extra-large": "ax-xxxl",
};

const videoExtension = (bytes: Buffer): "mp4" | "mov" => (bytes.toString("latin1", 4, 10) === "ftypqt" ? "mov" : "mp4");

/** `30s`, `5m`, `2h` as milliseconds, or null. */
function sinceMs(value: string | undefined): number | null {
  const match = value ? /^(\d+)\s*([smh])$/i.exec(value.trim()) : null;
  if (!match) return null;
  return Number(match[1]) * ({ s: 1_000, m: 60_000, h: 3_600_000 } as const)[match[2]!.toLowerCase() as "s" | "m" | "h"];
}

/** The samples' summary: average and peak CPU, memory, and the frame rate. */
function perfText(body: Record<string, unknown>, seconds: number): string {
  const items = Array.isArray(body.items) ? body.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : [];
  const nums = (read: (item: Record<string, unknown>) => unknown): number[] => items.map(read).map(Number).filter(Number.isFinite);
  const cpu = nums((item) => (item.cpu as Record<string, unknown> | undefined)?.app_percent);
  const rssMb = nums((item) => (item.memory_app as Record<string, unknown> | undefined)?.rss_kb).map((kb) => kb / 1024);
  const fps = nums((item) => item.fps);
  if (!items.length || (!cpu.length && !rssMb.length && !fps.length)) {
    return `No samples in ${seconds} s. They come from the app ${BRAND.NAME} launched last while it runs: launch your app (${BRAND.CLI} apple relaunch --bundle-id <id>), then run this again.`;
  }
  const avg = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / values.length;
  const lines = [
    `${items.length} samples over ${seconds} s, for the app ${BRAND.NAME} launched last:`,
    cpu.length ? `CPU: ${avg(cpu).toFixed(1)}% average, ${Math.max(...cpu).toFixed(1)}% peak` : null,
    rssMb.length ? `Memory: ${avg(rssMb).toFixed(0)} MB average, ${Math.max(...rssMb).toFixed(0)} MB peak` : null,
    fps.length ? `Frame rate: ${avg(fps).toFixed(1)} fps average, ${Math.min(...fps).toFixed(1)} fps lowest` : "Frame rate: none drawn (the screen didn't change)",
  ];
  return lines.filter(Boolean).join("\n");
}

/**
 * Which way a landscape screen lies on the phone's panel: an open Duo's inner
 * panel turns clockwise, a rotated iPhone counterclockwise (both seen
 * 2026-12-03 against the screenshots).
 */
const landscapeOf = (phone: CloudPhoneHeld): Turn["direction"] => (phone.fold === "open" && !phone.rotated ? "cw" : "ccw");

/**
 * Whether a landscape screen takes its touches in the panel's portrait space.
 * A rotated iPhone does (a tap at a system alert's landscape point missed, its
 * panel point hit); an open Duo takes them in the screen's own points (a tap
 * at a panel point landed on what the screenshot shows there).
 */
const touchesOnPanel = (phone: CloudPhoneHeld): boolean => landscapeOf(phone) === "ccw";

export function createRevylDriver(ctx: CloudPhoneDriverContext): CloudPhoneDriver {
  /**
   * One call to the phone through the server. The first call of a command
   * that finds no live phone answers `CloudPhoneGoneError` (the service tries
   * a fresh one); a phone still connecting is waited for briefly.
   */
  async function call(
    phone: CloudPhoneHeld,
    action: string,
    body?: Record<string, unknown>,
    options: { query?: Record<string, string>; timeoutMs?: number; maxWaitMs?: number; deadlineMs?: number; cmd?: Command } = {},
  ): Promise<Raw> {
    const first = options.cmd?.first === true;
    if (options.cmd) options.cmd.first = false;
    const hardDeadline = options.deadlineMs;
    const waitLimitMs = options.maxWaitMs !== undefined ? Math.min(CONNECT_WAIT_MS, Math.max(0, options.maxWaitMs)) : CONNECT_WAIT_MS;
    const by = hardDeadline !== undefined ? Math.min(hardDeadline, Date.now() + waitLimitMs) : Date.now() + waitLimitMs;
    for (;;) {
      if (hardDeadline !== undefined && Date.now() >= hardDeadline) {
        return { status: 504, type: "application/json", body: Buffer.from(JSON.stringify({ code: "install_timeout", message: "The cloud iPhone request timed out." })) };
      }
      // Checked before every dispatch, a retry too: the call carries the token signed in now, and
      // after a switch that is another account's, never this command's next step.
      // Bound provider acquisition itself by `hardDeadline` so access refresh cannot exceed the install budget (#21).
      const client = hardDeadline !== undefined
        ? await (async () => {
            const rem = hardDeadline - Date.now();
            if (rem <= 0) return null;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                ctx.client(),
                new Promise<null>((resolve) => {
                  timer = setTimeout(() => resolve(null), rem);
                  timer.unref?.();
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          })()
        : await ctx.client();
      if (!client) {
        return { status: 504, type: "application/json", body: Buffer.from(JSON.stringify({ code: "install_timeout", message: "The cloud iPhone request timed out." })) };
      }
      if (!client.phoneCall) throw new CloudPhoneError(`Update ${BRAND.NAME} to drive this cloud iPhone.`, "no_account");
      if ((client.account ?? null) !== phone.account) throw new CloudPhoneError(`The ${BRAND.NAME} account changed while the cloud iPhone was in use. Try again.`, "no_account");
      const reqTimeout = hardDeadline !== undefined
        ? Math.min(options.timeoutMs ?? SLOW_CALL_MS, hardDeadline - Date.now())
        : options.timeoutMs;
      if (hardDeadline !== undefined && (reqTimeout ?? 0) <= 0) {
        return { status: 504, type: "application/json", body: Buffer.from(JSON.stringify({ code: "install_timeout", message: "The cloud iPhone request timed out." })) };
      }
      // `phoneId`: the held phone. A replacement (another chat stopped and started one) is refused
      // `phone_not_running`, so a command never goes on on a phone it didn't start on.
      const raw = await client.phoneCall({ action, phoneId: phone.phoneId, ...(phone.slot ? { slot: phone.slot } : {}), ...(body ? { body } : {}), ...(options.query ? { query: options.query } : {}) }, { timeoutMs: reqTimeout });
      const { code } = raw.status === 409 || raw.status >= 500 ? refusalOf(raw) : { code: "" };
      if (raw.status === 409 && code === "phone_not_running") {
        if (first) throw new CloudPhoneGoneError();
        throw new CloudPhoneError("The cloud iPhone ended.", "phone_ended");
      }
      // Ready on the server, still connecting at the phone: a moment more. A gateway error is
      // tried again only for a read: a tap or a build may have happened before the 502.
      const isSafeRead = SAFE_TO_REPEAT.has(action) || action.startsWith("proxy.install_status/");
      const connecting = (raw.status === 409 && code === "phone_starting") || (isSafeRead && (raw.status === 502 || raw.status === 503));
      const sleepMs = Math.min(1_000, Math.max(0, by - Date.now()));
      if (connecting && sleepMs > 0) {
        await sleep(sleepMs);
        continue;
      }
      if (raw.status < 400) ctx.touched(phone);
      return raw;
    }
  }

  /** The account's builds: a phone up beside one is touched (`proxy.health`) so its idle stop doesn't come first. */
  const builds = createRevylBuilds(ctx, (phone) => call(phone, "proxy.health"));
  const { buildOnRunner, buildApp } = builds;

  async function callJson(phone: CloudPhoneHeld, action: string, body?: Record<string, unknown>, options: { query?: Record<string, string>; timeoutMs?: number; cmd?: Command } = {}): Promise<Record<string, unknown>> {
    const raw = await call(phone, action, body, options);
    if (raw.status >= 400) throw refusedError(raw);
    return parseJson(raw) ?? {};
  }

  /**
   * The screen's size in points now: the panel's portrait size from Revyl's
   * `health` (read once per fold), on its side while the screen is landscape.
   * Landscape is this brain's own state (a rotation it made, a Duo it folded
   * open, not both), since neither `health` nor a tree's root says it.
   */
  async function screenSize(phone: CloudPhoneHeld, cmd?: Command): Promise<{ width: number; height: number } | null> {
    if (phone.panel === undefined) {
      const raw = await call(phone, "proxy.health", undefined, { cmd });
      const body = raw.status < 400 ? parseJson(raw) : null;
      const width = Number(body?.screen_width);
      const height = Number(body?.screen_height);
      phone.panel = width > 0 && height > 0 ? { width: Math.min(width, height), height: Math.max(width, height) } : null;
    }
    if (!phone.panel) return null;
    const landscape = Boolean(phone.rotated) !== (phone.fold === "open");
    return landscape ? { width: phone.panel.height, height: phone.panel.width } : phone.panel;
  }

  async function readScreen(phone: CloudPhoneHeld, cmd?: Command, full = false): Promise<Screen> {
    const size = await screenSize(phone, cmd).catch((error: unknown) => {
      if (error instanceof CloudPhoneGoneError) throw error;
      return null;
    });
    const raw = await call(phone, "proxy.hierarchy", undefined, { cmd });
    if (raw.status >= 400) {
      const { code, message } = refusalOf(raw);
      throw new CloudPhoneError(`Reading the screen: ${message || `the phone answered ${raw.status}`}.`, code);
    }
    // An unreadable tree is an error, never an empty screen: a `gone` would pass on it.
    const unreadable = (): CloudPhoneError => new CloudPhoneError(`Reading the screen: the cloud iPhone answered a screen ${BRAND.NAME} couldn't read.`, "screen_unreadable");
    let tree: unknown;
    try {
      tree = JSON.parse(raw.body.toString("utf8"));
    } catch {
      throw unreadable();
    }
    // Revyl answers the tree itself, or wrapped (`{ hierarchy: … }`).
    const unwrapped = tree && typeof tree === "object" && !Array.isArray(tree) && "hierarchy" in tree ? (tree as { hierarchy: unknown }).hierarchy : tree;
    let parsed: unknown = unwrapped;
    if (typeof unwrapped === "string") {
      try {
        parsed = JSON.parse(unwrapped);
      } catch {
        throw unreadable();
      }
    }
    if (!parsed || typeof parsed !== "object") throw unreadable();
    const screen = screenOf(parsed, phone.points, { full, screen: size, landscape: landscapeOf(phone) });
    // The size a read reports is the size now (a rotation or a fold changes it): later gestures aim by it.
    if (screen.width && screen.height) phone.points = { width: screen.width, height: screen.height };
    return screen;
  }

  async function screenshotPng(phone: CloudPhoneHeld, cmd?: Command): Promise<Buffer> {
    const raw = await call(phone, "proxy.screenshot", undefined, { cmd });
    if (raw.status >= 400) throw new CloudPhoneError(`Taking a screenshot: ${refusalOf(raw).message || `the phone answered ${raw.status}`}.`, refusalOf(raw).code);
    const body = raw.type?.includes("json") ? parseJson(raw) : null;
    // A JSON answer carries the PNG as base64.
    const encoded = body ? [body.screenshot, body.image, body.data, body.png].find((value): value is string => typeof value === "string") : null;
    const bytes = encoded ? Buffer.from(encoded.replace(/^data:image\/\w+;base64,/, ""), "base64") : raw.body;
    if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47) throw new CloudPhoneError("The cloud iPhone did not answer with a screenshot.", "no_screenshot");
    // Landscape (the screen's size now): the picture upright, as the screen's points are.
    const size = await screenSize(phone).catch(() => null) ?? phone.points;
    try {
      return uprightScreenshot(bytes, Boolean(size && size.width > size.height));
    } catch (error) {
      ctx.logger?.warn?.("cloud_phone.screenshot_turn_failed", { error: error instanceof Error ? error.message : String(error) });
      return bytes;
    }
  }

  /**
   * A device action; its own failure is a sentence, never a throw. Points and
   * a swipe's direction are the screen's own (as a read shows them): on a
   * landscape phone whose input is in its portrait space they are turned
   * there first, read once when not known yet.
   */
  async function act(phone: CloudPhoneHeld, name: string, body: Record<string, unknown> = {}, cmd?: Command): Promise<string | null> {
    const aimed = "x" in body || "start_x" in body;
    const size = aimed && touchesOnPanel(phone) ? await screenSize(phone, cmd).catch((error: unknown) => {
      if (error instanceof CloudPhoneGoneError) throw error;
      return null;
    }) : null;
    const turn: Turn | null = size && size.width > size.height ? { direction: landscapeOf(phone), screen: size } : null;
    let sent = body;
    if (turn) {
      sent = { ...body };
      for (const [x, y] of [["x", "y"], ["start_x", "start_y"], ["end_x", "end_y"]] as const) {
        if (typeof body[x] !== "number" || typeof body[y] !== "number") continue;
        const point = toPanel({ x: body[x] as number, y: body[y] as number }, turn);
        sent[x] = point.x;
        sent[y] = point.y;
      }
      if (typeof body.direction === "string") sent.direction = swipeOnPanel(body.direction, turn);
    }
    const slow = name === "install" || name === "set_fold_state" || name === "uninstall_app";
    return actionFailure(await call(phone, `proxy.${name}`, sent, { cmd, timeoutMs: slow ? SLOW_CALL_MS : undefined }));
  }

  /** Where a step's element is: a point, or the element found on the screen. */
  async function locate(phone: CloudPhoneHeld, target: StepTarget, cmd: Command): Promise<{ x: number; y: number; frame?: { x: number; y: number; width: number; height: number } } | string> {
    if (target.by === "point") return { x: target.x, y: target.y };
    const found = findElement(await readScreen(phone, cmd), target);
    return found ? { x: found.x, y: found.y, frame: found.frame } : `nothing on the screen is ${targetWords(target)}`;
  }

  /** Waits for an element to show (`gone`: to go), up to `seconds`. */
  async function waitFor(phone: CloudPhoneHeld, target: StepTarget, seconds: number, gone: boolean, cmd: Command): Promise<string | null> {
    const by = Date.now() + Math.min(WAIT_LIMIT_S, Math.max(0.5, seconds)) * 1_000;
    for (;;) {
      const present = findElement(await readScreen(phone, cmd), target) != null;
      if (present !== gone) return null;
      if (Date.now() >= by) return gone ? `${targetWords(target)} was still on the screen after ${seconds} s` : `${targetWords(target)} didn't show within ${seconds} s`;
      await sleep(WAIT_POLL_MS);
    }
  }

  /** One `act` step, in NoMac's words; answers why it failed, or null. */
  async function step(phone: CloudPhoneHeld, raw: string, cmd: Command): Promise<string | null> {
    const words = stepWords(raw.trim());
    const verb = words[0]?.word.toLowerCase() ?? "";
    const rest = words.slice(1);
    const textOf = (from: number): string => rest.slice(from).map((word) => word.word).join(" ");
    const needTarget = (): StepTarget | string => (rest[0] ? readTarget(rest[0]) : `${verb} needs an element: "Label", #id or @x,y`);
    /** The first word's element on the screen now, or why not. */
    const targetPoint = async (): Promise<Awaited<ReturnType<typeof locate>>> => {
      const target = needTarget();
      return typeof target === "string" ? target : locate(phone, target, cmd);
    };
    switch (verb) {
      case "tap":
      case "double-tap": {
        const at = await targetPoint();
        if (typeof at === "string") return at;
        return act(phone, verb === "tap" ? "tap" : "double_tap", { x: at.x, y: at.y }, cmd);
      }
      case "hold": {
        const at = await targetPoint();
        if (typeof at === "string") return at;
        const seconds = Number(rest[1]?.word ?? 1);
        return act(phone, "longpress", { x: at.x, y: at.y, duration_ms: Math.round(Math.min(10, Math.max(0.1, Number.isFinite(seconds) ? seconds : 1)) * 1_000) }, cmd);
      }
      case "type": {
        const value = textOf(0);
        if (!value) return "type needs the text to type";
        // Revyl types at a point: the field that has the keyboard, untapped.
        const focused = (await readScreen(phone, cmd)).elements.find((element) => element.state.includes("focused"));
        if (!focused) return "nothing has the keyboard: tap a field first, or use fill";
        return act(phone, "input", { x: focused.x, y: focused.y, text: value, clear_first: false, skip_tap: true }, cmd);
      }
      case "fill": {
        const at = await targetPoint();
        if (typeof at === "string") return at;
        return act(phone, "input", { x: at.x, y: at.y, text: textOf(1), clear_first: true }, cmd);
      }
      case "key": {
        const key = keyCall(rest[0]?.word ?? "");
        return typeof key === "string" ? key : act(phone, "key", key, cmd);
      }
      case "pinch": {
        // `pinch "Map" 2`, `pinch @200,400 0.5`: above 1 zooms in, below 1 out.
        const at = await targetPoint();
        if (typeof at === "string") return at;
        const scale = Number(rest[1]?.word);
        if (!Number.isFinite(scale) || scale <= 0 || scale > 10) return "pinch takes an element or @x,y and a scale (2 zooms in, 0.5 out)";
        return act(phone, "pinch", { x: at.x, y: at.y, scale, duration_ms: 300 }, cmd);
      }
      case "swipe":
      case "scroll": {
        const direction = (rest[0]?.word ?? "").toLowerCase();
        if (!DIRECTIONS.has(direction)) return `${verb} is up, down, left or right`;
        // No known size (the phone just turned): one read learns it. A gone phone still throws (its retry).
        const size = phone.points ?? await readScreen(phone, cmd).catch((error: unknown) => {
          if (error instanceof CloudPhoneGoneError) throw error;
          return null;
        });
        const width = size?.width || 400;
        const height = size?.height || 870;
        let at: { x: number; y: number } = { x: Math.round(width / 2), y: Math.round(height / 2) };
        if (rest[1]) {
          const found = await locate(phone, readTarget(rest[1]), cmd);
          if (typeof found === "string") return found;
          at = found;
        }
        return act(phone, "swipe", { direction: verb === "scroll" ? SCROLL_SWIPE[direction] : direction, x: at.x, y: at.y, duration_ms: 500 }, cmd);
      }
      case "set": {
        const at = await targetPoint();
        if (typeof at === "string") return at;
        const value = Number(rest[1]?.word);
        if (!Number.isFinite(value) || !at.frame) return "set takes a slider and a value from 0 to 100";
        const toX = Math.round(at.frame.x + (Math.min(100, Math.max(0, value)) / 100) * at.frame.width);
        return act(phone, "drag", { start_x: at.x, start_y: at.y, end_x: toX, end_y: at.y }, cmd);
      }
      case "back": {
        const current = await readScreen(phone, cmd);
        const back = current.elements.find((element) => element.traits.includes("BackButton") || element.id === "BackButton")
          ?? findElement(current, { by: "label", label: "Back" });
        if (back) return act(phone, "tap", { x: back.x, y: back.y }, cmd);
        // No back button: the edge swipe.
        const height = current.height || phone.points?.height || 870;
        const width = current.width || phone.points?.width || 400;
        return act(phone, "drag", { start_x: 2, start_y: Math.round(height / 2), end_x: Math.round(width * 0.7), end_y: Math.round(height / 2) }, cmd);
      }
      case "home":
        return act(phone, "go_home", {}, cmd);
      case "wait":
      case "gone": {
        const target = needTarget();
        if (typeof target === "string") return target;
        const seconds = Number(rest[1]?.word ?? 10);
        return waitFor(phone, target, Number.isFinite(seconds) ? seconds : 10, verb === "gone", cmd);
      }
      default:
        return `${JSON.stringify(verb)} isn't a step (tap, hold, type, fill, key, swipe, scroll, set, pinch, back, home, wait, gone)`;
    }
  }

  /**
   * The app's first screen, after it launched. A just-launched app often has
   * no accessibility tree yet (an empty screen): read again, up to
   * `LAUNCH_SETTLE_READS` times. The app already launched: a screen that can't
   * be read is a note, never a failure (a gone phone too: a retry would build
   * and install all over again on a new one).
   */
  async function settledScreen(phone: CloudPhoneHeld): Promise<string> {
    for (let read = 1; ; read += 1) {
      await sleep(LAUNCH_SETTLE_MS);
      try {
        const screen = await readScreen(phone);
        if (screen.elements.length || read >= LAUNCH_SETTLE_READS) return screenText(screen);
      } catch (error) {
        if (error instanceof CloudPhoneGoneError) return "The cloud iPhone stopped right after the launch.";
        return `The screen couldn't be read just now (${error instanceof Error ? withoutPhoneProviderNames(error.message) : "no answer"}). Run daex apple snapshot to look again.`;
      }
    }
  }

  const FAILED_INSTALL_STATES = new Set(["failed", "error", "cancelled", "canceled", "timed_out", "timeout"]);
  const SUCCEEDED_INSTALL_STATES = new Set(["completed", "succeeded", "success", "installed", "ok", "done"]);
  const PENDING_INSTALL_STATES = new Set(["accepted", "queued", "pending", "running", "in_progress", "installing", "started"]);

  /**
   * Single strict install-response validator matching server semantics (#20):
   * explicit failures ALWAYS win over `bundle_id` or nested fields, and a bare `bundle_id` never proves success.
   */
  function classifyInstallBody(body: Record<string, unknown> | null): { verdict: "succeeded" | "failed" | "pending" | "invalid"; bundleId: string | null; error: string | null } {
    if (!body) return { verdict: "invalid", bundleId: null, error: null };
    const containers: Array<Record<string, unknown>> = [body];
    for (const key of ["result", "data"] as const) {
      const candidate = body[key];
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        containers.push(candidate as Record<string, unknown>);
      }
    }
    const nested = containers[1] ?? null;
    const bundleId = typeof nested?.bundle_id === "string"
      ? nested.bundle_id
      : typeof body.bundle_id === "string" ? body.bundle_id : null;
    const states: string[] = [];
    let rawErr: string | null = null;
    let hasFailure = false;
    for (const obj of containers) {
      if (obj.success === false || obj.ok === false || obj.installed === false || obj.error === true) hasFailure = true;
      if (typeof obj.error === "string" && obj.error.trim()) {
        rawErr ??= obj.error.trim();
        hasFailure = true;
      } else if (obj.error != null && typeof obj.error === "object") {
        hasFailure = true;
      }
      for (const field of ["status", "state"] as const) {
        if (typeof obj[field] === "string" && obj[field].trim()) {
          const normalized = obj[field].trim().toLowerCase();
          if (FAILED_INSTALL_STATES.has(normalized)) hasFailure = true;
          states.push(normalized);
        }
      }
    }
    if (hasFailure) {
      const msg = rawErr
        ? withoutPhoneProviderNames(rawErr)
        : states.some((s) => s === "cancelled" || s === "canceled")
          ? "install was cancelled"
          : "the phone refused it";
      return { verdict: "failed", bundleId, error: msg };
    }
    if (states.some((s) => PENDING_INSTALL_STATES.has(s))) {
      return { verdict: "pending", bundleId, error: null };
    }
    for (const obj of containers) {
      if (obj.success === true || obj.installed === true) {
        return { verdict: "succeeded", bundleId, error: null };
      }
    }
    if (states.some((s) => SUCCEEDED_INSTALL_STATES.has(s))) {
      return { verdict: "succeeded", bundleId, error: null };
    }
    return { verdict: "invalid", bundleId, error: null };
  }

  /** Installs a built version into the live phone (using async install + install_status polling when available); its bundle id, or why not. */
  async function installVersion(phone: CloudPhoneHeld, version: string, cmd?: Command): Promise<{ bundleId: string | null; failure: string | null }> {
    const deadline = Date.now() + ASYNC_INSTALL_TIMEOUT_MS;
    const remainingMs = (): number => Math.max(0, deadline - Date.now());
    const initialBudget = Math.min(SLOW_CALL_MS, remainingMs());
    if (initialBudget <= 0) return { bundleId: null, failure: "installing the app timed out" };
    const raw = await call(phone, "build.install", { version_id: version, async: true }, { timeoutMs: initialBudget, maxWaitMs: initialBudget, deadlineMs: deadline, cmd });
    const body = parseJson(raw);
    const classified = classifyInstallBody(body);
    const bundleId = classified.bundleId;
    if (raw.status >= 400) {
      return { bundleId, failure: actionFailure(raw) ?? `the phone answered ${raw.status}` };
    }
    if (classified.verdict === "failed") {
      return { bundleId, failure: classified.error ?? "the phone refused it" };
    }
    const installId = typeof body?.install_id === "string" ? body.install_id.trim() : "";
    if (raw.status === 202) {
      if (classified.verdict !== "pending" || body?.status !== "accepted" || !INSTALL_ID_PATTERN.test(installId)) {
        return { bundleId, failure: "the cloud iPhone returned an invalid async install acknowledgment" };
      }
      let delayMs = ASYNC_INSTALL_POLL_BASE_MS;
      let consecutiveErrors = 0;
      for (;;) {
        const rem = remainingMs();
        if (rem <= 0) {
          return { bundleId, failure: "installing the app timed out" };
        }
        const pollBudget = Math.min(ASYNC_INSTALL_POLL_CALL_CAP_MS, rem);
        let pollRaw: Raw | null = null;
        let transportError: string | null = null;
        try {
          pollRaw = await call(phone, `proxy.install_status/${installId}`, undefined, { timeoutMs: pollBudget, maxWaitMs: pollBudget, deadlineMs: deadline });
        } catch (error) {
          if (error instanceof CloudPhoneGoneError) throw error;
          if (error instanceof CloudPhoneError && (error.code === "no_account" || error.code === "phone_ended")) throw error;
          const isTransient = error instanceof CloudProviderError && error.code === "network";
          if (!isTransient) throw error;
          transportError = error.message;
        }
        if (!pollRaw || pollRaw.status >= 400) {
          consecutiveErrors += 1;
          const fatalClientError = pollRaw != null && pollRaw.status >= 400 && pollRaw.status < 500 && pollRaw.status !== 408 && pollRaw.status !== 429;
          if (fatalClientError || consecutiveErrors > 5 || remainingMs() <= 0) {
            return {
              bundleId,
              failure: pollRaw ? (actionFailure(pollRaw) ?? `the phone answered ${pollRaw.status}`) : (transportError ?? "installing the app lost connection"),
            };
          }
        } else {
          consecutiveErrors = 0;
          const pollClassified = classifyInstallBody(parseJson(pollRaw));
          const resolvedBundle = pollClassified.bundleId ?? bundleId;
          if (pollClassified.verdict === "succeeded") {
            return { bundleId: resolvedBundle, failure: null };
          }
          if (pollClassified.verdict === "failed") {
            return { bundleId: resolvedBundle, failure: pollClassified.error ?? "the phone refused it" };
          }
          if (pollClassified.verdict === "invalid") {
            return { bundleId: resolvedBundle, failure: "the cloud iPhone returned an invalid install status response" };
          }
        }
        const sleepMs = Math.min(delayMs, remainingMs());
        if (sleepMs <= 0) {
          return { bundleId, failure: "installing the app timed out" };
        }
        await sleep(sleepMs);
        delayMs = Math.min(ASYNC_INSTALL_POLL_MAX_MS, delayMs * 2);
      }
    }
    // Synchronous 200 fallback (older workers): require explicit completion verdict (never bare bundle_id).
    if (raw.status === 200 && classified.verdict === "succeeded") {
      return { bundleId, failure: null };
    }
    return {
      bundleId,
      failure: actionFailure(raw) ?? "the cloud iPhone returned an invalid install response",
    };
  }

  /** A launch's own values: its argument tokens and env values, as Revyl's launch takes them. */
  function launchValues(input: { args?: string[]; value?: string; env?: string }): Record<string, unknown> {
    const args = input.args?.length ? input.args : (input.value?.trim() ? input.value.trim().split(/\s+/) : []);
    const env = envValues(input.env);
    return { ...(args.length ? { launch_arguments: args } : {}), ...(Object.keys(env).length ? { launch_env_vars: env } : {}) };
  }

  /** Installs a build into the phone and, unless told not to, launches it: the answer, and its first screen. */
  async function installBuilt(
    phone: CloudPhoneHeld,
    built: { version: string; seconds: number | null; reusedFingerprint?: boolean },
    input: { env?: string; launch: boolean; prebuilt?: boolean },
  ): Promise<{ answer: CloudPhoneToolAnswer; bundleId: string | null }> {
    const done = built.seconds == null
      ? "Used the last build that worked (the source hasn't changed since)"
      : built.reusedFingerprint
        ? `Reused a matching native build in ${built.seconds} s`
        : `Built in ${built.seconds} s`;
    const installed = await installVersion(phone, built.version, command());
    if (installed.failure) {
      return { answer: textAnswer(input.prebuilt ? `Installing the app failed: ${installed.failure}.` : `${done}, but installing it failed: ${installed.failure}.`, true), bundleId: installed.bundleId };
    }
    if (!input.launch) {
      return { answer: textAnswer(input.prebuilt ? `Installed ${installed.bundleId ?? "the app"}.` : `${done} and installed ${installed.bundleId ?? "the app"}.`), bundleId: installed.bundleId };
    }
    if (!installed.bundleId) return { answer: textAnswer(`${done} and installed. Launch it with ${BRAND.CLI} apple relaunch --bundle-id <id>.`), bundleId: null };
    const launched = await act(phone, "launch", { bundle_id: installed.bundleId, ...launchValues({ env: input.env }) });
    if (launched) return { answer: textAnswer(`${done} and installed ${installed.bundleId}, but launching it failed: ${launched}.`, true), bundleId: installed.bundleId };
    return { answer: textAnswer(`${done}, installed ${installed.bundleId} and launched it.\n\n${await settledScreen(phone)}`), bundleId: installed.bundleId };
  }

  return {
    async read(phone) {
      const client = await ctx.client();
      const state = await client.phoneState!(phone.slot ? { slot: phone.slot } : undefined);
      const live = state.phone?.id === phone.phoneId ? state.phone : null;
      if (!live) return { state: "gone", code: "phone_gone" };
      if (live.state === "ended") return { state: "ended", end: { why: live.endReason, at: null } };
      return { state: live.state };
    },

    async keepAlive(phone) {
      const raw = await call(phone, "proxy.hierarchy", undefined, { cmd: command() }).catch((error: unknown) => {
        if (error instanceof CloudPhoneGoneError) return null;
        throw error;
      });
      if (!raw || raw.status === 404 || raw.status === 409) return "gone";
      if (raw.status >= 400) throw new CloudPhoneError(`Keeping the cloud iPhone awake failed (${raw.status}).`, refusalOf(raw).code);
      return "alive";
    },

    async look(phone, input) {
      const screen = await readScreen(phone, command(), input.full === true);
      const answer = textAnswer(screenText(screen, input.find));
      if (input.screenshot) answer.images.push({ mimeType: "image/png", data: (await screenshotPng(phone)).toString("base64") });
      return answer;
    },

    async act(phone, steps) {
      const started = Date.now();
      const lines: string[] = [];
      let failedAt: number | null = null;
      const cmd = command();
      for (let index = 0; index < steps.length; index += 1) {
        const why = await step(phone, steps[index]!, cmd);
        if (why) {
          lines.push(`✗ ${steps[index]}: ${why}.`);
          failedAt = index;
          break;
        }
        lines.push(`✓ ${steps[index]}`);
      }
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      const done = failedAt ?? steps.length;
      lines.push(failedAt == null
        ? `${done} step${done === 1 ? "" : "s"} done in ${seconds} s.`
        : `Stopped at step ${failedAt + 1} of ${steps.length} (${done} done in ${seconds} s).`);
      // What the steps left on the screen, so a `snapshot` after is rarely needed.
      await sleep(400);
      const after = await readScreen(phone).then((screen) => screenText(screen)).catch(() => null);
      return textAnswer([...lines, ...(after ? ["", after] : [])].join("\n"), failedAt != null);
    },

    async screenshot(phone) {
      return { bytes: await screenshotPng(phone, command()), link: "" };
    },

    async run(phone, input) {
      // A build belongs to the account: with this phone up it runs as one with none, then goes on it.
      const built = await buildOnRunner(phone.account, input, undefined, phone, phone.slot);
      if (built === "phone_builds") throw new CloudPhoneError("This cloud iPhone couldn't start the build. Try again.", "build_failed");
      if (!built.ok) return built.answer;
      return (await installBuilt(phone, built, { ...(input.env ? { env: input.env } : {}), launch: true })).answer;
    },

    async install(phone, input) {
      // A build belongs to the account: with this phone up the app becomes one (by its contents, else through a runner), then goes on it.
      const built = await buildApp(phone.account, input.app, undefined, phone, phone.slot);
      if (built === "phone_builds") throw new CloudPhoneError("This cloud iPhone couldn't take the app. Try again.", "build_failed");
      if (!built.ok) return { answer: built.answer, bundleId: null };
      // A call stopped meanwhile (an Expo preview closed) installs nothing.
      input.app.stillWanted?.();
      return installBuilt(phone, built, { launch: false, prebuilt: true });
    },

    buildOnRunner,
    buildApp,
    buildLog: builds.buildLog,
    releaseOnRunner: builds.releaseOnRunner,
    unsignedIpaOnRunner: builds.unsignedIpaOnRunner,
    installBuilt,

    async control(phone, input) {
      const { action, value, app } = input;
      // Saved states are NoMac's: this phone keeps nothing for the next one.
      if (action === "save_state" || action === "restore_state" || action === "list_states" || action === "delete_state") {
        return textAnswer(`Saved states are on the other kind of ${BRAND.CLOUD_NAME} iPhone; this one can't keep its apps for the next phone. Install and sign in again instead.`, true);
      }
      const needApp = (): string | null => app ?? null;
      const done = (failure: string | null, words: string): CloudPhoneToolAnswer => textAnswer(failure ? `${words} failed: ${failure}.` : `${words}.`, failure != null);
      switch (action) {
        case "launch": {
          const id = needApp();
          if (!id) return textAnswer("launch needs the app's bundle id (--app).", true);
          // Its launch arguments and env values are for this launch only: the app restarts with them.
          const failure = await act(phone, "launch", { bundle_id: id, ...launchValues(input) }, command());
          if (failure) return done(failure, `Launching ${id}`);
          if (input.skipSettle) return textAnswer(`Launched ${id}.`);
          return textAnswer(`Launched ${id}.\n\n${await settledScreen(phone)}`);
        }
        case "terminate": {
          const id = needApp();
          if (!id) return textAnswer("terminate needs the app's bundle id (--app).", true);
          return done(await act(phone, "kill_app", { bundle_id: id }, command()), `Terminated ${id}`);
        }
        case "open_url": {
          if (!value) return textAnswer("open_url needs the URL.", true);
          return done(await act(phone, "open_url", { url: value }, command()), `Opened ${value}`);
        }
        case "location": {
          const [lat, lon] = (value ?? "").split(/[,\s]+/).map(Number);
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) return textAnswer("location is \"<latitude>,<longitude>\".", true);
          return done(await act(phone, "set_location", { latitude: lat, longitude: lon }, command()), `Moved the phone to ${lat},${lon}`);
        }
        case "appearance": {
          const mode = (value ?? "").toLowerCase();
          if (mode !== "dark" && mode !== "light") return textAnswer("appearance is dark or light.", true);
          return done(await act(phone, "set_appearance", { appearance: mode }, command()), `Appearance is ${mode}`);
        }
        case "text_size": {
          // An iPhone takes a content size code alone (Revyl: "Each platform refuses the other's form"); the Mac's
          // names (`simctl ui content_size`, as `daex apple content-size` documents) map onto them.
          const size = (value ?? "").toLowerCase();
          const code = CONTENT_SIZE_CODES[size] ?? (Object.values(CONTENT_SIZE_CODES).includes(size) ? size : null);
          if (!code) return textAnswer("text_size on this cloud iPhone is a content size code: xs, s, m, l (the default), xl, xxl, xxxl, ax-m, ax-l, ax-xl, ax-xxl or ax-xxxl (or the Mac's names, such as accessibility-large). No code is exactly 200%: ax-l is about 194% for body text, ax-xl about 235%.", true);
          return done(await act(phone, "set_font_size", { scale: code }, command()), `Text size is ${code}`);
        }
        case "push": {
          const id = needApp();
          if (!id) return textAnswer("push needs the app's bundle id (--app).", true);
          let payload: unknown = null;
          try {
            payload = value ? JSON.parse(value) : null;
          } catch {
            payload = null;
          }
          const aps = payload && typeof payload === "object" ? payload : { aps: { alert: { body: value ?? "" } } };
          return done(await act(phone, "push_notification", { bundle_id: id, payload: aps }, command()), `Sent a notification to ${id}`);
        }
        case "grant":
        case "revoke":
        case "reset_permissions": {
          const id = needApp();
          if (!id) return textAnswer(`${action} needs the app's bundle id (--app).`, true);
          const names = (value ?? "").split(/[,\s]+/).filter(Boolean);
          if (!names.length) return textAnswer(`${action} needs the permission (location, camera, photos, microphone, contacts, …).`, true);
          const setting = action === "grant" ? "allow" : action === "revoke" ? "deny" : "reset";
          return done(await act(phone, "set_permissions", { bundle_id: id, permissions: Object.fromEntries(names.map((name) => [name, setting])) }, command()), `${names.join(", ")} ${setting === "allow" ? "allowed" : setting === "deny" ? "denied" : "reset"} for ${id}`);
        }
        case "shake":
          return done(await act(phone, "shake", {}, command()), "Shook the phone");
        case "orientation": {
          const turn = (value ?? "").toLowerCase();
          if (!ORIENTATIONS.has(turn)) return textAnswer("orientation is portrait or landscape.", true);
          // An open Duo's inner screen is landscape already; turning it too is a pose no read here can place.
          if (phone.fold === "open" && turn === "landscape") return textAnswer("An open iPhone Duo's inner screen is landscape already. To rotate, daex apple fold closed first.", true);
          const turned = await act(phone, "set_orientation", { orientation: turn }, command());
          // The screen's width and height swap: the next gesture (and screenshot) reads them again.
          phone.points = null;
          if (!turned) phone.rotated = turn === "landscape";
          return done(turned, `The phone is ${turn}`);
        }
        case "fold": {
          const pose = (value ?? "").toLowerCase();
          if (pose === "book") return textAnswer("This cloud iPhone folds closed or open only (no half-open book posture). daex apple fold open shows the inner screen.", true);
          const state = FOLDS[pose];
          if (!state) return textAnswer("fold is closed or open.", true);
          if (phone.device !== "iphone-duo") return textAnswer(`Only an iPhone Duo folds, and this cloud iPhone is ${phone.device}. daex apple stop, then daex apple start --device iphone-duo.`, true);
          // A turned Duo goes back upright first, so a fold never lands in a pose the reads can't place.
          if (phone.rotated) {
            const upright = await act(phone, "set_orientation", { orientation: "portrait" }, command());
            if (upright) return done(upright, "Turning the phone upright before the fold");
            phone.rotated = false;
          }
          // Never repeated: Revyl answers once the device confirmed it, and an unconfirmed fold is read, not sent again.
          const failure = await act(phone, "set_fold_state", { fold_state: state }, command());
          phone.points = null;
          phone.panel = undefined;
          if (failure) return done(failure, `Folding the phone ${pose}`);
          phone.fold = pose as "closed" | "open";
          const screen = await readScreen(phone).catch(() => null);
          const size = screen ? ` The screen is ${screen.width}x${screen.height} points now: read it again before you tap by points.` : "";
          return textAnswer(`The iPhone Duo is ${pose}: the ${pose === "closed" ? "outer" : "inner"} screen is in use.${size}`);
        }
        case "uninstall": {
          const id = needApp();
          if (!id) return textAnswer("uninstall needs the app's bundle id (--app).", true);
          return done(await act(phone, "uninstall_app", { bundle_id: id }, command()), `Uninstalled ${id}`);
        }
        case "storekit": {
          const rawValue = (value ?? "").trim();
          const lower = rawValue.toLowerCase();
          if (!rawValue || lower === "status") {
            const read = await callJson(phone, "storekit.get", undefined, { cmd: command() });
            const ref = read.result && typeof read.result === "object" ? read.result as Record<string, unknown> : null;
            if (!ref) return textAnswer("No StoreKit configuration is attached.");
            if (ref.mode === "disabled") return textAnswer("StoreKit testing is disabled.");
            return textAnswer(`StoreKit configuration attached: ${typeof ref.filename === "string" ? ref.filename : String(ref.file_id ?? "configured")}.`);
          }
          if (lower === "disable" || lower === "off" || lower === "none") {
            await callJson(phone, "storekit.set", { mode: "disabled", file_id: null }, { cmd: command() });
            return textAnswer("StoreKit testing disabled.");
          }
          if (lower === "clear" || lower === "reset" || lower === "delete") {
            await callJson(phone, "storekit.delete", undefined, { cmd: command() });
            return textAnswer("Cleared the StoreKit configuration.");
          }
          let fileId: string;
          let label = rawValue;
          if (UUID_PATTERN.test(rawValue)) {
            fileId = rawValue;
          } else {
            const verified = await readVerifiedStoreKitFile(rawValue, input.root);
            if ("error" in verified) {
              return textAnswer(verified.error, true);
            }
            const { filename, bytes } = verified;
            label = filename;
            const presign = await callJson(phone, "storekit.upload_url", { filename, file_size: bytes.length }, { cmd: command() });
            const uploadUrl = typeof presign.upload_url === "string" ? presign.upload_url : "";
            const contentType = typeof presign.content_type === "string" && presign.content_type ? presign.content_type : "application/json";
            const fileObj = presign.file && typeof presign.file === "object" ? presign.file as Record<string, unknown> : null;
            const uploadedId = typeof fileObj?.id === "string" ? fileObj.id : "";
            if (!uploadUrl.startsWith("https://") || !UUID_PATTERN.test(uploadedId)) {
              throw new CloudPhoneError("The cloud iPhone gave no upload link for the StoreKit file.", "upload_failed");
            }
            const put = await ctx.fetcher(uploadUrl, {
              method: "PUT",
              headers: { "content-type": contentType },
              body: new Uint8Array(bytes),
              signal: AbortSignal.timeout(120_000),
            });
            if (!put.ok) throw new CloudPhoneError(`Uploading the StoreKit file failed (${put.status}).`, "upload_failed");
            await callJson(phone, "storekit.complete_upload", { file_id: uploadedId });
            fileId = uploadedId;
          }
          await callJson(phone, "storekit.set", { mode: "file", file_id: fileId });
          return textAnswer(`StoreKit configuration attached (${label}). Relaunch the app to test local in-app purchases.`);
        }
        default:
          return textAnswer(`${action} isn't a control this cloud iPhone does (launch, terminate, uninstall, open_url, location, push, appearance, text_size, grant, revoke, reset_permissions, storekit, shake, orientation, fold).`, true);
      }
    },

    async logs(phone, input) {
      const pattern = input.grep ? (() => { try { return new RegExp(input.grep!, "i"); } catch { return null; } })() : null;
      const waitPattern = input.waitFor ? (() => { try { return new RegExp(input.waitFor!, "i"); } catch { return null; } })() : null;
      const since = sinceMs(input.since);
      const cutoff = since ? Date.now() - since : null;
      const keep = (line: string): boolean => {
        if (input.app && !line.toLowerCase().includes(input.app.toLowerCase()) && !line.toLowerCase().includes((input.app.split(".").pop() ?? "").toLowerCase())) return false;
        if (input.grep && !(pattern ? pattern.test(line) : line.toLowerCase().includes(input.grep.toLowerCase()))) return false;
        if (input.crashes && !/crash|EXC_|SIGABRT|SIGSEGV|Terminating app|fatal error|abort\(/i.test(line)) return false;
        if (cutoff) {
          const at = Date.parse(line.slice(0, 32).trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
          if (Number.isFinite(at) && at < cutoff) return false;
        }
        return true;
      };
      const lines: string[] = [];
      let cursor: string | undefined;
      const by = Date.now() + (input.waitFor ? WAIT_LIMIT_S * 1_000 : 0);
      const cmd = command();
      for (;;) {
        const body = await callJson(phone, "proxy.device_logs", undefined, { cmd, ...(cursor ? { query: { cursor } } : {}) });
        const items = Array.isArray(body.items) ? body.items.filter((item): item is string => typeof item === "string") : [];
        lines.push(...items.filter(keep));
        if (typeof body.next_cursor === "string") cursor = body.next_cursor;
        const seen = waitPattern ? lines.some((line) => waitPattern.test(line)) : input.waitFor ? lines.some((line) => line.includes(input.waitFor!)) : true;
        if (seen || Date.now() >= by) {
          const shown = lines.slice(-LOG_LINES);
          const missed = input.waitFor && !seen ? `\n${JSON.stringify(input.waitFor)} didn't show within ${WAIT_LIMIT_S} s.` : "";
          return textAnswer(shown.length ? `${shown.join("\n")}${missed}` : `No log lines${input.grep || input.app || input.crashes ? " match" : " yet"}.${missed}`, Boolean(missed));
        }
        await sleep(1_000);
      }
    },

    async perf(phone, input) {
      const seconds = input.seconds ?? PERF_SECONDS;
      const cmd = command();
      // The capture's cursor is an offset from the phone's start: page to its end (2 hours at 2 a second is
      // under 3 pages), then read what came in over `seconds`.
      let cursor: string | null = null;
      for (let page = 0; page < PERF_PAGES_MAX; page += 1) {
        const read = await callJson(phone, "proxy.performance_metrics", undefined, { cmd, query: { limit: String(PERF_READ_LIMIT), ...(cursor ? { cursor } : {}) } });
        const next = typeof read.next_cursor === "string" ? read.next_cursor : null;
        if (next) cursor = next;
        if (!next || !Array.isArray(read.items) || read.items.length < PERF_READ_LIMIT) break;
      }
      await sleep(seconds * 1_000);
      const body = await callJson(phone, "proxy.performance_metrics", undefined, { query: { limit: String(PERF_READ_LIMIT), ...(cursor ? { cursor } : {}) } });
      return textAnswer(perfText(body, seconds));
    },

    async record(phone, action) {
      if (action === "start") {
        const body = await callJson(phone, "proxy.start_screen_recording", {}, { cmd: command() });
        if (body.success === false || typeof body.recording_id !== "string") {
          return { answer: textAnswer(`Starting a recording failed: ${typeof body.error === "string" ? withoutPhoneProviderNames(body.error) : "the phone refused it"}.`, true), video: null };
        }
        // Revyl ends a recording by itself after 3 minutes or about 160 MiB (a busy screen reaches that in about one).
        return { answer: textAnswer("Recording. Stop it with daex apple record stop. This cloud iPhone ends a recording by itself after 3 minutes (sooner on a busy screen, at about 160 MB); record stop then saves what it has, so keep a take short."), video: null };
      }
      // The server knows the running recording's id (Revyl names it only at its start).
      const raw = await call(phone, "proxy.stop_screen_recording", {}, { cmd: command(), timeoutMs: SLOW_CALL_MS });
      if (raw.status === 404 && refusalOf(raw).code === "not_recording") return { answer: textAnswer("No recording is running on this cloud iPhone.", true), video: null };
      if (raw.status >= 400 || raw.type?.includes("json")) {
        return { answer: textAnswer(`Stopping the recording failed: ${actionFailure(raw) ?? refusalOf(raw).message}.`, true), video: null };
      }
      return { answer: textAnswer("Recording stopped."), video: { bytes: raw.body, extension: videoExtension(raw.body) } };
    },

    async networkRequests(phone, input) {
      const query: Record<string, string> = {};
      if (input.limit && Number.isInteger(input.limit) && input.limit > 0) query.limit = String(Math.min(500, input.limit));
      if (input.cursor) query.cursor = input.cursor;
      const body = await callJson(phone, "proxy.network_requests", undefined, { cmd: command(), ...(Object.keys(query).length ? { query } : {}) });
      const items = (Array.isArray(body.items) ? body.items : Array.isArray(body.requests) ? body.requests : [])
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object");
      const pattern = input.grep ? (() => { try { return new RegExp(input.grep!, "i"); } catch { return null; } })() : null;
      const filtered = input.grep
        ? items.filter((item) => {
            const haystack = `${String(item.method ?? "")} ${String(item.url ?? "")} ${String(item.status_code ?? item.status ?? "")}`;
            return pattern ? pattern.test(haystack) : haystack.toLowerCase().includes(input.grep!.toLowerCase());
          })
        : items;
      if (!filtered.length) return textAnswer(input.grep ? `No network requests match ${JSON.stringify(input.grep)}.` : "No network requests captured yet.");
      const lines = filtered.slice(-100).map((item) => {
        const method = String(item.method ?? "GET").toUpperCase();
        const status = item.status_code ?? item.status ?? "-";
        const duration = typeof item.duration_ms === "number" ? ` ${Math.round(item.duration_ms)}ms` : "";
        const url = String(item.url ?? "");
        return `${method} ${status}${duration} ${url}`;
      });
      return textAnswer(`${filtered.length} network request${filtered.length === 1 ? "" : "s"}:\n${lines.join("\n")}`);
    },

    async a11yAudit(phone) {
      const raw = await call(phone, "proxy.accessibility_audit", undefined, { cmd: command(), timeoutMs: SLOW_CALL_MS });
      if (raw.status >= 400) throw refusedError(raw);
      const body = parseJson(raw);
      if (!body) {
        return textAnswer("Accessibility audit failed: the cloud iPhone returned malformed JSON.", true);
      }
      if (
        body.success === false
        || body.ok === false
        || (typeof body.error === "string" && body.error.trim().length > 0)
        || (body.error != null && (typeof body.error === "object" || body.error === true))
      ) {
        const err = typeof body.error === "string" && body.error.trim()
          ? withoutPhoneProviderNames(body.error.trim())
          : typeof body.message === "string" && body.message.trim()
            ? withoutPhoneProviderNames(body.message.trim())
            : "the phone reported an audit failure";
        return textAnswer(`Accessibility audit failed: ${err}.`, true);
      }
      const status = typeof body.status === "string" ? body.status : "";
      if (status !== "audited" && status !== "ok") {
        const reason = typeof body.not_audited_detail === "string"
          ? body.not_audited_detail
          : typeof body.not_audited_reason === "string"
            ? body.not_audited_reason
            : status || "missing audit status";
        return textAnswer(`Accessibility audit did not run: ${withoutPhoneProviderNames(reason).replace(/\.+$/, "")}.`, true);
      }
      if (!Array.isArray(body.findings)) {
        return textAnswer("Accessibility audit failed: the cloud iPhone returned no findings array.", true);
      }
      // Reject malformed or empty finding entries instead of silently dropping them into a clean pass (#26).
      const findings: Array<Record<string, unknown>> = [];
      for (const item of body.findings) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return textAnswer("Accessibility audit failed: the cloud iPhone returned malformed finding entries.", true);
        }
        const entry = item as Record<string, unknown>;
        const hasFindingField = ["rule", "id", "title", "message", "description", "suggestion", "severity", "type"]
          .some((field) => typeof entry[field] === "string" && (entry[field] as string).trim().length > 0);
        if (!hasFindingField) {
          return textAnswer("Accessibility audit failed: the cloud iPhone returned an incomplete finding entry.", true);
        }
        findings.push(entry);
      }
      const omittedCount = typeof body.omitted_finding_count === "number" && Number.isFinite(body.omitted_finding_count)
        ? body.omitted_finding_count
        : 0;
      const reportedTotal = typeof body.total_findings === "number" && Number.isFinite(body.total_findings)
        ? body.total_findings
        : typeof body.finding_count === "number" && Number.isFinite(body.finding_count)
          ? body.finding_count
          : null;
      const incomplete = body.truncated === true || body.incomplete === true;
      if (!findings.length) {
        if (omittedCount > 0 || incomplete || (reportedTotal !== null && reportedTotal > 0)) {
          return textAnswer("Accessibility audit failed: the cloud iPhone reported omitted or truncated findings with an empty findings list.", true);
        }
        const nodes = typeof body.node_count === "number" ? ` (${body.node_count} elements checked)` : "";
        return textAnswer(`Accessibility audit passed with 0 findings${nodes}.`);
      }
      const lines = findings.slice(0, 50).map((finding) => {
        const severity = String(finding.severity ?? "warning").toUpperCase();
        const rule = String(finding.rule ?? "rule");
        const wcag = Array.isArray(finding.wcag) && finding.wcag.length ? ` [WCAG ${(finding.wcag as unknown[]).map(String).join(", ")}]` : "";
        const element = finding.element && typeof finding.element === "object" ? finding.element as Record<string, unknown> : null;
        const target = typeof element?.label === "string" && element.label
          ? JSON.stringify(element.label)
          : typeof element?.identifier === "string" && element.identifier ? `#${element.identifier}` : String(element?.type ?? "element");
        const suggestion = typeof finding.suggestion === "string" && finding.suggestion ? ` — ${withoutPhoneProviderNames(finding.suggestion)}` : "";
        return `[${severity}] ${rule}${wcag} on ${target}${suggestion}`;
      });
      const omitted = typeof body.omitted_finding_count === "number" && body.omitted_finding_count > 0 ? `\n(${body.omitted_finding_count} additional findings omitted)` : "";
      return textAnswer(`Accessibility audit found ${findings.length} issue${findings.length === 1 ? "" : "s"}:\n${lines.join("\n")}${omitted}`);
    },

    async a11ySettings(phone, input) {
      if (input.action === "get") {
        const body = await callJson(phone, "proxy.accessibility_settings", undefined, { cmd: command() });
        const pairs = Object.entries(body)
          .filter(([key, value]) => key !== "success" && value !== null && value !== undefined)
          .map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
        return textAnswer(pairs.length ? `Accessibility settings:\n${pairs.join("\n")}` : "No accessibility settings reported.");
      }
      if (input.action === "reset") {
        const failure = await act(phone, "reset_accessibility_settings", {}, command());
        return textAnswer(failure ? `Resetting accessibility settings failed: ${failure}.` : "Accessibility settings reset to defaults.", failure != null);
      }
      const payload: Record<string, unknown> = {};
      if (typeof input.boldText === "boolean") payload.bold_text = input.boldText;
      if (typeof input.reduceMotion === "boolean") payload.reduce_motion = input.reduceMotion;
      if (typeof input.increaseContrast === "boolean") payload.increase_contrast = input.increaseContrast;
      if (typeof input.displaySize === "string" && input.displaySize.trim()) payload.display_size = input.displaySize.trim();
      if (!Object.keys(payload).length) {
        return textAnswer("Specify at least one accessibility setting (boldText, reduceMotion, increaseContrast, or displaySize).", true);
      }
      const failure = await act(phone, "set_accessibility_settings", payload, command());
      return textAnswer(
        failure
          ? `Updating accessibility settings failed: ${failure}.`
          : `Updated accessibility settings: ${Object.entries(payload).map(([k, v]) => `${k}=${String(v)}`).join(", ")}.`,
        failure != null,
      );
    },

    async deviceState(phone, input) {
      const cmd = command();
      const failureReasonOf = (body: Record<string, unknown>): string => {
        const direct = [body.error, body.detail, body.message]
          .find((value): value is string => typeof value === "string" && value.trim().length > 0);
        if (direct) return withoutPhoneProviderNames(direct.trim()).replace(/\.+$/, "");
        if (body.error && typeof body.error === "object" && !Array.isArray(body.error)) {
          const nested = (body.error as { message?: unknown; detail?: unknown }).message ?? (body.error as { detail?: unknown }).detail;
          if (typeof nested === "string" && nested.trim().length > 0) {
            return withoutPhoneProviderNames(nested.trim()).replace(/\.+$/, "");
          }
        }
        if (Array.isArray(body.detail)) {
          const msgs = body.detail
            .map((item) => (item && typeof item === "object" ? (item as { msg?: unknown }).msg : item))
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => withoutPhoneProviderNames(item.trim()));
          if (msgs.length) return msgs.join("; ").replace(/\.+$/, "");
        }
        if (Array.isArray(body.errors)) {
          const joined = body.errors
            .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            .map((item) => withoutPhoneProviderNames(item.trim()))
            .join("; ");
          if (joined) return joined.replace(/\.+$/, "");
        }
        return "the phone reported a failure";
      };
      const samplerHint = (err: string): string =>
        /sampler not running/i.test(err)
          ? " Install and launch an app on the cloud iPhone first (or restart the session if it was started before diagnostics were enabled)."
          : "";
      const formatResult = (body: Record<string, unknown>, label: string): CloudPhoneToolAnswer => {
        if (body.success === false) {
          const err = failureReasonOf(body);
          return textAnswer(`${label} failed: ${err}.${samplerHint(err)}`, true);
        }
        return textAnswer(JSON.stringify(body, null, 2));
      };
      const runDeviceState = async (fn: () => Promise<CloudPhoneToolAnswer>, label: string): Promise<CloudPhoneToolAnswer> => {
        try {
          return await fn();
        } catch (error) {
          if (error instanceof CloudPhoneError && /sampler not running/i.test(error.message)) {
            const cleaned = withoutPhoneProviderNames(error.message).replace(/\.+$/, "");
            return textAnswer(`${label} failed: ${cleaned}.${samplerHint(cleaned)}`, true);
          }
          throw error;
        }
      };
      switch (input.action) {
        case "list": {
          return runDeviceState(async () => {
            const body = await callJson(phone, "proxy.device_state/list", undefined, { cmd });
            if (body.success === false) return formatResult(body, "Listing device state");
            const defaults = Array.isArray(body.userdefaults) ? body.userdefaults : [];
            const sqlite = Array.isArray(body.sqlite) ? body.sqlite : [];
            const lines: string[] = [];
            if (defaults.length) lines.push(`UserDefaults (${defaults.length}):\n${JSON.stringify(defaults, null, 2)}`);
            if (sqlite.length) lines.push(`SQLite (${sqlite.length}):\n${JSON.stringify(sqlite, null, 2)}`);
            return textAnswer(lines.length ? lines.join("\n\n") : "No app UserDefaults or SQLite files found.");
          }, "Listing device state");
        }
        case "snapshot": {
          return runDeviceState(async () => {
            const body = await callJson(phone, "proxy.device_state/snapshot", {}, { cmd });
            if (body.success === false) return formatResult(body, "Taking state snapshot");
            const id = typeof body.snapshot_id === "string" ? body.snapshot_id : "";
            return textAnswer(id ? `Captured device state snapshot: ${id}` : JSON.stringify(body, null, 2));
          }, "Taking state snapshot");
        }
        case "diff": {
          if (!input.snapshotId) return textAnswer("diff requires snapshotId.", true);
          return runDeviceState(async () => {
            const body = await callJson(phone, "proxy.device_state/diff", { snapshot_id: input.snapshotId }, { cmd });
            return formatResult(body, "Diffing device state");
          }, "Diffing device state");
        }
        case "userdefaults": {
          if (!input.plistPath) return textAnswer("userdefaults requires plistPath.", true);
          const reqBody: Record<string, unknown> = { plist_path: input.plistPath, ...(input.key ? { key: input.key } : {}) };
          return runDeviceState(async () => {
            const body = await callJson(phone, "proxy.device_state/userdefaults", reqBody, { cmd });
            if (body.success === false) return formatResult(body, "Reading UserDefaults");
            return textAnswer(JSON.stringify(body.value ?? body, null, 2));
          }, "Reading UserDefaults");
        }
        case "sqlite": {
          if (!input.dbPath || !input.sql) return textAnswer("sqlite requires dbPath and sql.", true);
          const reqBody: Record<string, unknown> = { db_path: input.dbPath, sql: input.sql, params: input.params ?? [] };
          return runDeviceState(async () => {
            const body = await callJson(phone, "proxy.device_state/sqlite/query", reqBody, { cmd });
            return formatResult(body, "Querying SQLite");
          }, "Querying SQLite");
        }
        default:
          return textAnswer(`Unsupported device state action: ${String(input.action)}.`, true);
      }
    },
  };
}
