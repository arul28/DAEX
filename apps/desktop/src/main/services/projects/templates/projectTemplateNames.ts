import type { ProjectTemplateNames } from "./types";

const DEFAULT_BUNDLE_ID_PREFIX = "com.example";
const MAX_SLUG_LENGTH = 60;
const MAX_IDENTIFIER_LENGTH = 60;

/**
 * Names a Swift module must not take: a keyword, or a name that hides
 * the framework or the SwiftUI type the starter's own code names (`struct
 * …: App` in a module called `App` no longer finds SwiftUI's `App`).
 */
const RESERVED_SWIFT_MODULES = new Set([
  // Swift keywords a PascalCase name can spell.
  "Any",
  "Protocol",
  "Self",
  "Type",
  "App",
  "Color",
  "Combine",
  "CoreGraphics",
  "Darwin",
  "Foundation",
  "Image",
  "ObjectiveC",
  "Scene",
  "Swift",
  "SwiftUI",
  "Text",
  "UIKit",
  "View",
  "WindowGroup",
]);

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** ASCII letters and digits split into words, accents folded (`Café déjà` -> `Cafe deja`). */
function asciiWords(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

export function sanitizeDisplayName(projectName: string): string {
  const cleaned = projectName
    // C0/C1 control characters and the bidi overrides that can disguise a name.
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "My App";
}

export function sanitizeSlug(projectName: string): string {
  const slug = asciiWords(projectName).join("-").toLowerCase().slice(0, MAX_SLUG_LENGTH).replace(/-+$/, "");
  return slug || "my-app";
}

export function sanitizeSwiftModuleName(projectName: string): string {
  let name = asciiWords(projectName)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("")
    .slice(0, MAX_IDENTIFIER_LENGTH);
  if (!name) return "MyApp";
  if (/^[0-9]/.test(name)) name = `App${name}`;
  if (name === "App") return "MyApp";
  // The module name is also a folder name: Windows refuses its device names (`Con/`, `Com1/`) in any case.
  if (RESERVED_SWIFT_MODULES.has(name) || WINDOWS_DEVICE_NAME.test(name)) name = `${name}App`;
  return name;
}

/** One bundle-identifier segment: lowercase ASCII letters and digits, starting with a letter. */
function bundleSegment(value: string): string {
  const segment = asciiWords(value).join("").toLowerCase().slice(0, MAX_IDENTIFIER_LENGTH);
  if (!segment) return "";
  return /^[0-9]/.test(segment) ? `app${segment}` : segment;
}

export function sanitizeBundleIdentifier(projectName: string, prefix: string = DEFAULT_BUNDLE_ID_PREFIX): string {
  const prefixSegments = prefix.split(".").map(bundleSegment).filter(Boolean);
  const head = prefixSegments.length ? prefixSegments : DEFAULT_BUNDLE_ID_PREFIX.split(".");
  return [...head, bundleSegment(projectName) || "myapp"].join(".");
}

export function projectTemplateNames(projectName: string, bundleIdPrefix?: string): ProjectTemplateNames {
  return {
    displayName: sanitizeDisplayName(projectName),
    slug: sanitizeSlug(projectName),
    swiftModuleName: sanitizeSwiftModuleName(projectName),
    bundleIdentifier: sanitizeBundleIdentifier(projectName, bundleIdPrefix),
  };
}

/** A Swift string literal holding `value` exactly. */
export function swiftStringLiteral(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A quoted OpenStep-plist (pbxproj) string holding `value` exactly. */
export function pbxprojString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** `value` safe inside XML text or a double-quoted attribute. */
export function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** `value` safe as Markdown heading text (no leading `#` run or HTML). */
export function markdownHeading(value: string): string {
  return value.replace(/[<>]/g, "").replace(/^#+\s*/, "") || "My App";
}
