/**
 * The one reader of an Xcode project file (`<App>.xcodeproj/project.pbxproj`).
 *
 * Xcode writes the OpenStep property-list form (`{ isa = PBXNativeTarget; }`);
 * generators and `plutil` write the same objects as XML
 * (`<dict><key>isa</key>...`), and Xcode opens both. This reads both in plain
 * JavaScript, so a plan made on Windows and a launch on a Mac see the same
 * targets. Pure parsing: no `plutil`, no `xcodebuild`.
 */
import fs from "node:fs";
import path from "node:path";
import { isForeignUncPath } from "../shared/utils";

export type PlistValue = string | PlistValue[] | { [key: string]: PlistValue };
type PlistDict = { [key: string]: PlistValue };

export type XcodeBuildConfiguration = {
  name: string;
  /**
   * The target's settings over the project's, xcconfig files included, with
   * `$(NAME)` filled in where the project itself says what it is. A value that
   * still holds `$(` is set by something this file can't show.
   */
  settings: Record<string, string>;
  /** An `.xcconfig` this configuration (or the project's) names could not be read, so a missing setting is unknown. */
  unreadConfigFile: boolean;
};

export type XcodeTarget = {
  id: string;
  name: string;
  productName: string;
  /** `com.apple.product-type.application`, `….app-extension`, `….bundle.unit-test`, … */
  productType: string;
  configurations: XcodeBuildConfiguration[];
};

export type XcodeProjectFile = {
  targets: XcodeTarget[];
  /** Every build setting written in the project, project-level ones too, as they are written. */
  allSettings: Array<Record<string, string>>;
};

export const XCODE_APPLICATION_PRODUCT_TYPE = "com.apple.product-type.application";
const TEST_PRODUCT_TYPE = /^com\.apple\.product-type\.bundle\.(?:unit-test|ui-testing)$/;
const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_DEPTH = 64;
/**
 * Work one project file may ask for while its settings are worked out. Settings
 * name each other, so a few hundred bytes can ask for billions of steps; the
 * largest real project measured needs a small part of this.
 */
const MAX_SETTINGS_WORK = 16_000_000;
/** One setting read or replaced costs this much work, on top of its text. */
const SETTING_WORK = 16;

/* ───────────────────────── Property lists ───────────────────────── */

function emptyDict(): PlistDict {
  // No prototype: a key named `constructor` or `__proto__` is only a key.
  return Object.create(null) as PlistDict;
}

const OPENSTEP_ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
const OPENSTEP_BARE = /[A-Za-z0-9_$/:.\-+@*~%#]/;

/** Throws on anything that is not a property list (a merge conflict marker, a cut file). */
function parseOpenStep(text: string): PlistValue {
  let at = 0;
  const fail = (what: string): never => {
    throw new Error(`${what} at ${at}`);
  };
  const skip = (): void => {
    for (;;) {
      while (at < text.length && /\s/.test(text[at]!)) at += 1;
      if (text.startsWith("//", at)) {
        const end = text.indexOf("\n", at);
        at = end < 0 ? text.length : end + 1;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        if (end < 0) fail("unfinished comment");
        at = end + 2;
      } else return;
    }
  };
  const quoted = (quote: string): string => {
    let out = "";
    at += 1;
    while (at < text.length) {
      const char = text[at]!;
      if (char === quote) {
        at += 1;
        return out;
      }
      if (char !== "\\") {
        out += char;
        at += 1;
        continue;
      }
      const next = text[at + 1] ?? "";
      const octal = /^[0-7]{1,3}/.exec(text.slice(at + 1, at + 4))?.[0];
      const unicode = next === "U" ? /^[0-9A-Fa-f]{4}/.exec(text.slice(at + 2, at + 6))?.[0] : undefined;
      if (unicode) {
        out += String.fromCharCode(Number.parseInt(unicode, 16));
        at += 6;
      } else if (octal) {
        out += String.fromCharCode(Number.parseInt(octal, 8));
        at += 1 + octal.length;
      } else {
        out += OPENSTEP_ESCAPES[next] ?? next;
        at += 2;
      }
    }
    return fail("unfinished string");
  };
  const scalar = (): string => {
    const char = text[at];
    if (char === "\"" || char === "'") return quoted(char);
    if (char === "<") {
      const end = text.indexOf(">", at);
      if (end < 0 || !/^<[0-9A-Fa-f\s]*>$/.test(text.slice(at, end + 1))) fail("unexpected <");
      const data = text.slice(at, end + 1);
      at = end + 1;
      return data;
    }
    const start = at;
    while (at < text.length && OPENSTEP_BARE.test(text[at]!) && !text.startsWith("/*", at)) at += 1;
    if (at === start) fail("unexpected character");
    return text.slice(start, at);
  };
  const value = (depth: number): PlistValue => {
    if (depth > MAX_DEPTH) fail("nested too deep");
    skip();
    if (text[at] === "{") {
      at += 1;
      const dict = emptyDict();
      for (;;) {
        skip();
        if (text[at] === "}") {
          at += 1;
          return dict;
        }
        const key = scalar();
        skip();
        if (text[at] !== "=") fail("expected =");
        at += 1;
        dict[key] = value(depth + 1);
        skip();
        if (text[at] === ";") at += 1;
        else if (text[at] !== "}") fail("expected ;");
      }
    }
    if (text[at] === "(") {
      at += 1;
      const list: PlistValue[] = [];
      for (;;) {
        skip();
        if (text[at] === ")") {
          at += 1;
          return list;
        }
        list.push(value(depth + 1));
        skip();
        if (text[at] === ",") at += 1;
        else if (text[at] !== ")") fail("expected ,");
      }
    }
    return scalar();
  };
  const root = value(0);
  skip();
  if (at < text.length) fail("text after the end");
  return root;
}

function decodeXmlText(raw: string): string {
  return raw.replace(/&(?:#x([0-9A-Fa-f]{1,6})|#([0-9]{1,7})|(lt|gt|quot|apos|amp));/g, (whole, hex, dec, name) => {
    if (name) return { lt: "<", gt: ">", quot: "\"", apos: "'", amp: "&" }[name as "lt"];
    const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function withoutXmlComments(text: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = text.indexOf("<!--", at);
    if (start < 0) return out + text.slice(at);
    const end = text.indexOf("-->", start + 4);
    if (end < 0) throw new Error("unfinished comment");
    out += text.slice(at, start);
    at = end + 3;
  }
}

/** Scans forward only: a tag or a comment that never closes ends the read, so a hostile file costs one pass. */
function parseXmlPlist(source: string): PlistValue {
  const text = withoutXmlComments(source);
  let at = 0;
  const upTo = (mark: string): string => {
    const end = text.indexOf(mark, at);
    if (end < 0) throw new Error("the property list ends early");
    const passed = text.slice(at, end);
    at = end + mark.length;
    return passed;
  };
  const read = (): { name: string; closing: boolean; empty: boolean } => {
    for (;;) {
      upTo("<");
      const tag = upTo(">");
      const name = /^\/?([a-z]+)(?=[\s/]|$)/.exec(tag)?.[1];
      // `<?xml …?>` and `<!DOCTYPE …>` have no name of their own.
      if (name) return { name, closing: tag.startsWith("/"), empty: tag.endsWith("/") };
    }
  };
  const textOfLeaf = (name: string): string => {
    const raw = upTo(`</${name}`);
    upTo(">");
    return decodeXmlText(raw);
  };
  const valueOf = (tag: ReturnType<typeof read>, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new Error("nested too deep");
    if (tag.closing) throw new Error(`unexpected </${tag.name}>`);
    switch (tag.name) {
      case "true":
        return "YES";
      case "false":
        return "NO";
      case "string": case "integer": case "real": case "date": case "data":
        return tag.empty ? "" : textOfLeaf(tag.name);
      case "array": {
        const list: PlistValue[] = [];
        if (tag.empty) return list;
        for (let next = read(); !(next.closing && next.name === "array"); next = read()) list.push(valueOf(next, depth + 1));
        return list;
      }
      case "dict": {
        const dict = emptyDict();
        if (tag.empty) return dict;
        for (let next = read(); !(next.closing && next.name === "dict"); next = read()) {
          if (next.name !== "key" || next.closing) throw new Error("expected <key>");
          const key = next.empty ? "" : textOfLeaf("key");
          dict[key] = valueOf(read(), depth + 1);
        }
        return dict;
      }
      default:
        throw new Error(`unexpected <${tag.name}>`);
    }
  };
  const first = read();
  return valueOf(first.name === "plist" && !first.closing ? read() : first, 0);
}

/** An OpenStep or XML property list, or null when the text is neither. */
export function parsePropertyList(text: string): PlistValue | null {
  const source = text.replace(/^\uFEFF/, "");
  try {
    return /^\s*<(?:\?xml|!DOCTYPE|plist)/.test(source) ? parseXmlPlist(source) : parseOpenStep(source);
  } catch {
    return null;
  }
}

/* ───────────────────────── The project's objects ───────────────────────── */

function dictOf(value: PlistValue | undefined): PlistDict | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function textOf(value: PlistValue | undefined): string | null {
  return typeof value === "string" ? value : null;
}

function idsOf(value: PlistValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function settingsOf(value: PlistValue | undefined): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, setting] of Object.entries(dictOf(value) ?? {})) {
    if (typeof setting === "string") out[key] = setting;
    else if (Array.isArray(setting)) out[key] = setting.filter((item) => typeof item === "string").join(" ");
  }
  return out;
}

type Budget = { left: number };

/** Ends the read when the file has used its share; it then counts as one that can't be read. */
function spend(budget: Budget, work: number): void {
  budget.left -= work;
  if (budget.left < 0) throw new Error("the settings take too much work");
}

/** `$(NAME)` and `${NAME}` filled in from `settings`; an unknown one stays as written. */
function expand(value: string, settings: Record<string, string>, own: string, budget: Budget, depth = 0): string {
  if (depth > 8 || !value.includes("$")) return value;
  return value.replace(/\$(?:\(([A-Za-z0-9_]+)\)|\{([A-Za-z0-9_]+)\})/g, (whole, round, curly) => {
    const name = (round ?? curly) as string;
    const found = name === own ? undefined : settings[name];
    spend(budget, SETTING_WORK + (found?.length ?? 0));
    return found === undefined ? whole : expand(found, settings, own, budget, depth + 1);
  });
}

/**
 * A setting for an iPhone build: the `[sdk=iphoneos*]` form Xcode writes when a
 * platform signs on its own wins over the plain one, as it does in a build.
 */
export function iosBuildSetting(settings: Record<string, string>, name: string): string | null {
  const conditional = Object.keys(settings).find((key) => key.startsWith(`${name}[sdk=iphoneos`));
  const value = (conditional ? settings[conditional] : settings[name])?.trim();
  return value ? value : null;
}

/**
 * An `.xcconfig` file's settings, its `#include`s first. Null when it (or a
 * required include) can't be read, or names another computer: only opening
 * such a path signs in to it, and a cloned project must not choose where.
 */
function readConfigFile(file: string, projectDir: string, seen = new Set<string>()): Record<string, string> | null {
  if (isForeignUncPath(projectDir, file)) return null;
  if (seen.has(file) || seen.size >= 32) return {};
  seen.add(file);
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_FILE_BYTES) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const out: Record<string, string> = Object.create(null);
  let complete = true;
  for (const raw of text.split(/\r?\n/)) {
    // `#include "…"` or the optional `#include? "…"`.
    const include = /^#include(\?)?\s+"([^"]+)"/.exec(raw.trim());
    if (include) {
      const nested = include[2]!.includes("$") ? null : readConfigFile(path.resolve(path.dirname(file), include[2]!), projectDir, seen);
      if (nested) Object.assign(out, nested);
      else if (!include[1]) complete = false;
      continue;
    }
    const comment = raw.indexOf("//");
    const line = (comment < 0 ? raw : raw.slice(0, comment)).trim();
    const name = /^([A-Za-z0-9_]+(?:\[[^\]]*\])*)\s*=/.exec(line);
    if (name) out[name[1]!] = line.slice(name[0].length).trim().replace(/;$/, "").trim();
  }
  return complete ? out : null;
}

/** Each file reference's group. */
function groupParents(objects: PlistDict): Map<string, string> {
  const parents = new Map<string, string>();
  for (const [groupId, object] of Object.entries(objects)) {
    for (const child of idsOf(dictOf(object)?.children)) parents.set(child, groupId);
  }
  return parents;
}

/** Where a file reference is on disk, from its groups' paths; null for one Xcode places itself (a build product, the SDK). */
function fileReferencePath(objects: PlistDict, parents: Map<string, string>, id: string, projectDir: string): string | null {
  const parts: string[] = [];
  let current: string | undefined = id;
  for (let hops = 0; current && hops < MAX_DEPTH; hops += 1) {
    const object: PlistDict | null = dictOf(objects[current]);
    if (!object) return null;
    const own = textOf(object.path);
    if (own) parts.unshift(own);
    const tree = textOf(object.sourceTree) ?? "<group>";
    if (tree === "<absolute>") return own ? path.join(...parts) : null;
    if (tree === "SOURCE_ROOT") break;
    if (tree !== "<group>") return null;
    current = parents.get(current);
  }
  return parts.length ? path.resolve(projectDir, ...parts) : null;
}

const INHERITED = /\$(?:\(inherited\)|\{inherited\})/g;

/**
 * `over` on top of `base`, as Xcode stacks its levels: `$(inherited)` is the
 * value below, and a plain setting also hides the lower level's per-SDK forms.
 * With no value below, `$(inherited)` stays: a level further down may have one.
 */
function overlay(base: Record<string, string>, over: Record<string, string>, budget: Budget): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(base)) {
    // Every target reads every project setting again, long values included.
    spend(budget, SETTING_WORK + Math.floor(value.length / 64));
    if (key.includes("[") && key.slice(0, key.indexOf("[")) in over) continue;
    out[key] = value;
  }
  for (const [key, value] of Object.entries(over)) {
    out[key] = value.replace(INHERITED, (whole) => {
      const below = base[key];
      spend(budget, SETTING_WORK + (below?.length ?? 0));
      return below ?? whole;
    });
  }
  return out;
}

/** The targets of a project file's text, or null when it isn't a readable Xcode project. `projectDir` finds `.xcconfig` files. */
export function parseXcodeProject(text: string, projectDir: string | null = null): XcodeProjectFile | null {
  try {
    return projectOf(text, projectDir);
  } catch {
    // Out of its settings budget: no answer, like any other file this can't read.
    return null;
  }
}

function projectOf(text: string, projectDir: string | null): XcodeProjectFile | null {
  const root = dictOf(parsePropertyList(text) ?? undefined);
  const objects = dictOf(root?.objects);
  if (!objects) return null;
  const project = dictOf(objects[textOf(root?.rootObject) ?? ""]);
  const budget: Budget = { left: MAX_SETTINGS_WORK };
  let parents: Map<string, string> | null = null;
  // Read once each: every target usually names the same few.
  const configFiles = new Map<string, Record<string, string> | null>();
  const configFile = (file: string): Record<string, string> | null => {
    if (!configFiles.has(file)) configFiles.set(file, readConfigFile(file, projectDir!));
    return configFiles.get(file) ?? null;
  };

  type Level = { name: string; settings: Record<string, string>; unread: boolean };
  const levelsOf = (listId: string | null): Level[] =>
    idsOf(dictOf(objects[listId ?? ""])?.buildConfigurations).flatMap((id) => {
      const configuration = dictOf(objects[id]);
      if (!configuration) return [];
      // A folder Xcode keeps in sync names its config file by the folder and a path inside it.
      const anchor = textOf(configuration.baseConfigurationReferenceAnchor);
      const reference = textOf(configuration.baseConfigurationReference) ?? anchor;
      const place = reference && projectDir ? fileReferencePath(objects, parents ??= groupParents(objects), reference, projectDir) : null;
      const file = place && reference === anchor
        ? path.join(place, textOf(configuration.baseConfigurationReferenceRelativePath) ?? "") : place;
      const shared = file ? configFile(file) : null;
      const settings: Record<string, string> = Object.assign(Object.create(null), shared);
      return [{
        name: textOf(configuration.name) ?? "",
        settings: overlay(settings, settingsOf(configuration.buildSettings), budget),
        unread: Boolean(reference) && !shared,
      }];
    });

  const projectLevels = levelsOf(textOf(project?.buildConfigurationList));
  const targets: XcodeTarget[] = [];
  // The project's own order when it lists its targets, else the file's.
  const listed = idsOf(project?.targets);
  const targetIds = listed.length ? listed
    : Object.keys(objects).filter((id) => textOf(dictOf(objects[id])?.isa) === "PBXNativeTarget");
  for (const id of targetIds) {
    const object = dictOf(objects[id]);
    if (!object || textOf(object.isa) !== "PBXNativeTarget") continue;
    const literal = (value: string | null): string | null => value && !value.includes("$") ? value : null;
    const name = literal(textOf(object.name)) ?? literal(textOf(object.productName)) ?? id;
    targets.push({
      id,
      name,
      productName: literal(textOf(object.productName)) ?? name,
      productType: textOf(object.productType) ?? "",
      configurations: levelsOf(textOf(object.buildConfigurationList)).map((level) => {
        const base = projectLevels.find((entry) => entry.name === level.name);
        const inherited = base?.settings ?? {};
        const merged = overlay(inherited, level.settings, budget);
        const lookup: Record<string, string> = Object.assign(Object.create(null), merged);
        lookup.TARGET_NAME ??= name;
        const settings: Record<string, string> = Object.create(null);
        for (const [key, value] of Object.entries(lookup)) lookup[key] = value.replace(INHERITED, "").trim();
        for (const key of Object.keys(merged)) settings[key] = expand(lookup[key]!, lookup, key, budget);
        return { name: level.name, settings, unreadConfigFile: level.unread || Boolean(base?.unread) };
      }),
    });
  }
  const allSettings = Object.values(objects)
    .filter((object) => textOf(dictOf(object)?.isa) === "XCBuildConfiguration")
    .map((object) => settingsOf(dictOf(object)?.buildSettings));
  return { targets, allSettings };
}

/** The project inside an `.xcodeproj` folder; null when its file is missing or can't be read. */
export function readXcodeProject(xcodeprojPath: string): XcodeProjectFile | null {
  const file = path.join(xcodeprojPath, "project.pbxproj");
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_PROJECT_BYTES) return null;
    return parseXcodeProject(fs.readFileSync(file, "utf8"), path.dirname(path.resolve(xcodeprojPath)));
  } catch {
    return null;
  }
}

export function applicationTargets(project: XcodeProjectFile): XcodeTarget[] {
  return project.targets.filter((target) => target.productType === XCODE_APPLICATION_PRODUCT_TYPE);
}

/** The app targets that run on an iPhone or iPad: not a Mac, watch, TV or Vision app. A platform the file doesn't name counts. */
export function iphoneApplicationTargets(project: XcodeProjectFile): XcodeTarget[] {
  return applicationTargets(project).filter((target) => {
    const settings = releaseConfiguration(target)?.settings ?? {};
    const platforms = `${settings.SUPPORTED_PLATFORMS ?? ""}`;
    if (/iphone/.test(platforms)) return true;
    return !/^(?:macosx|watchos|appletvos|xros)/.test(settings.SDKROOT ?? "") && !/macosx|watchos|appletvos|xros/.test(platforms);
  });
}

export function hasTestTarget(project: XcodeProjectFile): boolean {
  return project.targets.some((target) => TEST_PRODUCT_TYPE.test(target.productType));
}

/** What a release builds: Release, or another release-like configuration, else the first one. */
export function releaseConfiguration(target: XcodeTarget): XcodeBuildConfiguration | null {
  return target.configurations.find((entry) => entry.name === "Release")
    ?? target.configurations.find((entry) => /release/i.test(entry.name))
    ?? target.configurations[0]
    ?? null;
}

/** A complete bundle ID; one still holding `$(…)` is not a name to act on. */
export function literalBundleId(value: string | null | undefined): string | null {
  const id = value?.trim() ?? "";
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(id) ? id : null;
}

/** Apple's Developer Team ID: ten capital letters and digits. */
export function literalTeamId(value: string | null | undefined): string | null {
  const id = value?.trim() ?? "";
  return /^[A-Z0-9]{10}$/.test(id) ? id : null;
}
