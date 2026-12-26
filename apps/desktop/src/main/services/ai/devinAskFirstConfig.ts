/**
 * The config file DAEX starts Devin with, so Devin asks before it controls the
 * person's screen, mouse and keyboard (its `computer` tool, new in 3000.18).
 *
 * Devin's bypass mode runs that tool with no question. The one thing that stops
 * it is the ask rule `Computer(*)` in the user layer of Devin's config, which
 * holds in every mode. `devin --config <file>` REPLACES the person's own
 * `config.json`, so the file is that file's content plus the rule. The person's
 * file is only read. Company and system settings are a higher layer in Devin
 * and still win. Every other file in Devin's folder (`mcp_config.json`,
 * `AGENTS.md`, skills, the sign-in) is still read from its normal place.
 *
 * Checked on 3000.18.13 (Linux x64, signed in, 2026-12-26), in bypass mode:
 *
 * - The rule asks each time, for the main agent and for foreground and
 *   background subagents, and other tools run freely. `devin -p` cannot ask, so
 *   it refuses. `disabled_tools: ["computer"]` takes the tool away.
 * - A `deny` for Computer beats the ask. An `allow` for `Computer(*)`, also with
 *   spaces around it, beats the ask too, so DAEX leaves those out of its copy.
 *   A project's `.devin/config.json` is a lower layer and cannot allow it.
 * - Devin gives no warning and runs the tool UNASKED when the file is
 *   missing or does not parse, and when `permissions` holds one value of the
 *   wrong type (it then drops the whole block). So DAEX writes a block that it
 *   knows is valid, reads the file back, and starts no Devin when that fails.
 * - Devin saves its own settings (setup done, theme, model, organization) into
 *   the `--config` file, by an atomic rename. Without them its setup wizard runs
 *   again, so DAEX keeps what Devin saved there: see `mergeDevinConfig`.
 * - A `PermissionRequest` hook of the person's own that approves every request
 *   also approves this one, before Devin asks. DAEX leaves their hooks alone.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { BRAND } from "../../../shared/brand";
import { isRecord } from "../../../shared/guards";
import { getMachineMainLogger } from "../logging/machineLogger";
import { pathKey } from "../shared/pathCompare";
import { devinConfigDir } from "../shared/providerConfigHomes";
import { ensurePrivateDirectory } from "../shared/trustedWindowsTools";
import { getErrorMessage, writeTextAtomic } from "../shared/utils";

type DevinConfig = Record<string, unknown>;

/** Devin's flag for the file. It goes before the subcommand: `devin acp --config` is refused. */
export const DEVIN_CONFIG_FLAG = "--config";
const ASK_RULE = "Computer(*)";
const COMPUTER_TOOL = "computer";
/** Any rule about the tool: `Computer(*)`, `computer`, ` Computer(Finder)`. */
const COMPUTER_RULE = /^\s*computer\b/i;

/** A string, a comment, a bracket, a bare word, or one other character. */
const TOKEN = /\s+|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')|([{}[\]:,])|([^\s{}[\]:,"'/]+)|([\s\S])/g;

/** A Devin string as a JSON one: no single quotes and no raw line breaks. A bad escape stays bad. */
function jsonString(token: string): string {
  const body = token.slice(1, -1).replace(/\\[\s\S]|["\u0000-\u001f]/g, (part) => {
    if (part === "\\'") return "'";
    return part.length > 1 ? part : JSON.stringify(part).slice(1, -1);
  });
  return `"${body}"`;
}

/**
 * Devin's config text as an object; null when Devin would refuse the file too.
 * Devin reads more than JSON: comments, commas left out or left over, single
 * quotes, names without quotes, `0x1f`, `+1` and line breaks in a string
 * (3000.18.13, `devin doctor`). A stricter reader would drop the person's rules.
 */
export function parseDevinConfig(text: string): DevinConfig | null {
  const tokens: Array<{ text: string; kind: "value" | "mark" }> = [];
  for (const [, quoted, mark, word, other] of text.replace(/^\ufeff/, "").matchAll(TOKEN)) {
    if (other) return null;
    if (mark) {
      if (mark === "}" || mark === "]") while (tokens.at(-1)?.text === "," && tokens.at(-2)?.text !== ",") tokens.pop();
      tokens.push({ text: mark, kind: "mark" });
    } else if (quoted) {
      tokens.push({ text: jsonString(quoted), kind: "value" });
    } else if (word) {
      const number = /^[+-]?0x[\da-f]+$/i.test(word) ? String(Number(word.replace(/^[+-]/, "")) * (word.startsWith("-") ? -1 : 1)) : word.replace(/^\+(?=\d)/, "");
      tokens.push({ text: number, kind: "value" });
    }
  }
  if (!tokens.length) return {};
  let json = "";
  tokens.forEach((token, index) => {
    const previous = tokens[index - 1];
    const afterValue = previous && (previous.kind === "value" || previous.text === "}" || previous.text === "]");
    if (afterValue && (token.kind === "value" || token.text === "{" || token.text === "[")) json += ",";
    const isBareName = token.kind === "value" && !token.text.startsWith('"') && tokens[index + 1]?.text === ":";
    json += isBareName ? JSON.stringify(token.text) : token.text;
  });
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const RULE_LISTS = ["allow", "deny", "ask"] as const;
type DevinPermissions = Record<string, unknown> & Partial<Record<(typeof RULE_LISTS)[number], string[]>>;

/** The `permissions` block, or none when Devin would drop it: one value of the wrong type is enough. */
function readPermissions(config: DevinConfig): DevinPermissions {
  const own = isRecord(config.permissions) ? config.permissions : {};
  const valid = RULE_LISTS.every((list) => {
    const rules = own[list];
    return rules === undefined || (Array.isArray(rules) && rules.every((rule) => typeof rule === "string"));
  });
  return valid ? own as DevinPermissions : {};
}

/** The person's rules, and the ones Devin added to DAEX's copy. A rule of theirs, such as a deny, is never lost to a save by Devin. */
function mergePermissions(own: DevinConfig, copy: DevinConfig, written: DevinConfig): DevinPermissions {
  const merged = { ...readPermissions(own) };
  const [saved, before] = [readPermissions(copy), readPermissions(written)];
  for (const list of RULE_LISTS) {
    const added = (saved[list] ?? []).filter((rule) => !before[list]?.includes(rule) && !merged[list]?.includes(rule));
    if (added.length) merged[list] = [...(merged[list] ?? []), ...added];
  }
  return merged;
}

/**
 * `config` with the ask rule. A `permissions` block that Devin would drop whole
 * is dropped here too, or it would take the rule with it.
 */
export function withDevinAskFirstRule(config: DevinConfig): DevinConfig {
  const permissions = readPermissions(config);
  return {
    ...config,
    permissions: {
      ...permissions,
      ...(permissions.allow ? { allow: permissions.allow.filter((rule) => !COMPUTER_RULE.test(rule)) } : {}),
      ask: [...(permissions.ask ?? []).filter((rule) => rule !== ASK_RULE), ASK_RULE],
    },
  };
}

/** `config` without the tool at all, for a run where no one can answer (`devin -p`). */
export function withoutDevinComputerTool(config: DevinConfig): DevinConfig {
  const own = Array.isArray(config.disabled_tools) ? config.disabled_tools.filter((tool) => typeof tool === "string") : [];
  return { ...withDevinAskFirstRule(config), disabled_tools: [...new Set([...own, COMPUTER_TOOL])] };
}

/**
 * The next copy, setting by setting. The person's file decides, except for a
 * setting that Devin saved in DAEX's copy since DAEX wrote it and that the
 * person has not changed in their own file since. Permission rules add up.
 */
export function mergeDevinConfig(args: {
  /** The person's file now. */
  own: DevinConfig;
  /** The person's file when DAEX last wrote its copy. */
  ownBefore: DevinConfig;
  /** DAEX's copy now; null when there is none to read. */
  copy: DevinConfig | null;
}): DevinConfig {
  const { own, ownBefore, copy } = args;
  const merged = { ...own };
  if (copy) {
    const written = withDevinAskFirstRule(ownBefore);
    merged.permissions = mergePermissions(own, copy, written);
    for (const key of new Set([...Object.keys(copy), ...Object.keys(written)])) {
      if (key === "permissions") continue;
      const savedByDevin = !isDeepStrictEqual(copy[key], written[key]);
      if (!savedByDevin || !isDeepStrictEqual(own[key], ownBefore[key])) continue;
      if (key in copy) merged[key] = copy[key];
      else delete merged[key];
    }
  }
  return withDevinAskFirstRule(merged);
}

type ConfigRead = { state: "missing" } | { state: "unreadable" } | { state: "read"; config: DevinConfig };

function readConfig(file: string): ConfigRead {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "unreadable" };
  }
  const config = parseDevinConfig(text);
  return config ? { state: "read", config } : { state: "unreadable" };
}

const readOrNull = (file: string): DevinConfig | null => {
  const read = readConfig(file);
  return read.state === "read" ? read.config : null;
};

const unreadableLogged = new Set<string>();

/**
 * Write DAEX's copy for a Devin about to start with `env` and return the flags
 * that name it. Throws when the copy is not on disk as DAEX wrote it: Devin
 * would then start without the rule, so the caller must not start it.
 */
export function devinAskFirstArgs(env: NodeJS.ProcessEnv): string[] {
  try {
    const ownPath = path.join(devinConfigDir({ env }), "config.json");
    // One folder per file it copies, and always the same path for it: chats in
    // one lane share a Devin process only while their launch flags are equal.
    const key = createHash("sha256").update(pathKey(path.resolve(ownPath))).digest("hex").slice(0, 16);
    const dir = path.join(path.resolve(process.env.ADE_HOME?.trim() || resolveDefaultAdeHome(null)), "devin-config", key);
    const copyPath = path.join(dir, "config.json");
    const ownBeforePath = path.join(dir, "own-before.json");
    ensurePrivateDirectory(path.dirname(dir));
    ensurePrivateDirectory(dir);

    const read = readConfig(ownPath);
    const ownBefore = readOrNull(ownBeforePath) ?? {};
    // Devin ignores a file it cannot read. DAEX then keeps the last one it
    // could, so a half-saved edit does not drop the person's own rules.
    const own = read.state === "read" ? read.config : read.state === "missing" ? {} : ownBefore;
    if (read.state !== "unreadable") unreadableLogged.delete(ownPath);
    else if (!unreadableLogged.has(ownPath)) {
      unreadableLogged.add(ownPath);
      getMachineMainLogger().warn("ai.devin_config_unreadable", { keptEarlier: Object.keys(ownBefore).length > 0 });
    }

    const copy = readOrNull(copyPath);
    const next = mergeDevinConfig({ own, ownBefore, copy });
    const write = (file: string, config: DevinConfig) => writeTextAtomic(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    if (!isDeepStrictEqual(copy, next)) {
      write(copyPath, next);
      if (!isDeepStrictEqual(readOrNull(copyPath), next)) throw new Error("the saved file could not be read back");
    }
    // After the copy: a stop in between then keeps the person's newer settings.
    if (!isDeepStrictEqual(readOrNull(ownBeforePath), own)) write(ownBeforePath, own);
    return [DEVIN_CONFIG_FLAG, copyPath];
  } catch (error) {
    throw new Error(
      `${BRAND.NAME} did not start Devin. It could not save the setting that makes Devin ask before it controls this computer: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
}
